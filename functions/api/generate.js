export async function onRequestPost({ request, env }) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  };

  try {
    // Require a valid registered account session before any Claude request.
    const cookieHeader = request.headers.get("Cookie") || "";
    const sessionCookie = cookieHeader.split(";").map(part => part.trim()).find(part => part.startsWith("apnaai_session="));
    const sessionToken = sessionCookie ? decodeURIComponent(sessionCookie.slice("apnaai_session=".length)) : "";
    if (!sessionToken || !env.AUTH_DB) {
      return Response.json({ error: "AI use karne ke liye pehle ApnaAI account banayein ya login karein.", code: "AUTH_REQUIRED" }, { status: 401, headers });
    }

    const tokenDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sessionToken));
    const tokenHash = [...new Uint8Array(tokenDigest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const account = await env.AUTH_DB.prepare(
      "SELECT users.id FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token_hash=? AND sessions.expires_at>?"
    ).bind(tokenHash, Date.now()).first();
    if (!account) {
      return Response.json({ error: "AI use karne ke liye pehle ApnaAI account banayein ya login karein.", code: "AUTH_REQUIRED" }, { status: 401, headers });
    }

    if (!env.ANTHROPIC_API_KEY) {
      return Response.json(
        { error: "Claude API configure nahi hui. Administrator Cloudflare mein ANTHROPIC_API_KEY secret add kare." },
        { status: 503, headers }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request. Please send valid JSON." }, { status: 400, headers });
    }

    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    const tool = typeof body?.tool === "string" && body.tool.trim() ? body.tool.trim() : "AI Assistant";

    if (!prompt || prompt.length > 3000) {
      return Response.json({ error: "Please enter text up to 3000 characters." }, { status: 400, headers });
    }

    const allowedTools = [
      "AI Assistant",
      "AI Text Writer",
      "Caption Generator",
      "CV Maker",
      "Email Writer",
      "Product Description",
      "Translator",
      "Study Assistant",
      "Bio Generator"
    ];

    if (!allowedTools.includes(tool)) {
      return Response.json({ error: "Unknown AI tool." }, { status: 400, headers });
    }

    const system = `You are ApnaAI, a helpful multilingual assistant.
Selected tool: ${tool}.
Understand the user's request and produce a useful result.
Reply in the same language as the user's request: English, Urdu, or Roman Urdu.
Be clear, helpful and accurate.`;

    const requestBody = JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 1000,
      system,
      messages: [{ role: "user", content: prompt }]
    });

    // Retry temporary provider overloads; do not repeatedly retry quota errors.
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2026-10-21"
        },
        body: requestBody
      });

      if (response.ok) break;

      const retryData = await response.clone().json().catch(() => ({}));
      const isTemporary = [500, 502, 503, 504, 529].includes(response.status);
      if (!isTemporary || attempt === 2) break;
      await new Promise(resolve => setTimeout(resolve, 600 * (attempt + 1)));
    }

    let data;
    try {
      data = await response.json();
    } catch {
      console.error("Claude returned a non-JSON response:", response.status);
      return Response.json({ error: "Claude returned an invalid response. Please try again." }, { status: 502, headers });
    }

    if (!response.ok) {
      const providerMessage = data.error?.message || "Unknown provider error";
      console.error("Claude API error:", response.status, providerMessage);

      if (response.status === 429) {
        return Response.json(
          { error: "Claude API ki usage limit ya rate limit poori ho gayi hai. Thori dair baad dobara try karein ya Anthropic Console mein billing/limits check karein." },
          { status: 429, headers }
        );
      }

      if ([500, 502, 503, 504, 529].includes(response.status)) {
        return Response.json(
          { error: "Claude abhi busy hai. 1-2 minute baad dobara try karein." },
          { status: 503, headers }
        );
      }

      return Response.json(
        { error: "Claude API error", details: providerMessage, status: response.status },
        { status: 502, headers }
      );
    }

    const answer = (data.content || [])
      .filter(block => block.type === "text")
      .map(block => block.text || "")
      .join("")
      .trim();

    if (!answer) {
      console.error("Claude response contained no text:", data.stop_reason);
      return Response.json({ error: "Claude se jawab nahi mila. Dobara try karein." }, { status: 502, headers });
    }

    return Response.json({ answer }, { headers });
  } catch (error) {
    console.error("ApnaAI Claude generate endpoint failed:", error?.stack || error);
    return Response.json({ error: "Something went wrong. Please try again." }, { status: 500, headers });
  }
}
