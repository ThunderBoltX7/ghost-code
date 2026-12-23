/**
 * Tiny scripted OpenAI-compatible SSE server for tests.
 *
 * Each request to POST /v1/chat/completions is handed to `handler(request, index, res)`.
 * The handler can return (or call helpers with) an array of scripted "turns":
 *   { text }, { reasoning }, { toolCalls: [{ id, name, args }] }, { error }
 * or write to `res` directly for full control.
 */
import http from "node:http";

/** Build chat.completion.chunk SSE events for scripted content. */
export function buildChunks(model, script = {}) {
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model };
  const chunks = [];
  const push = (delta, finish = null) => chunks.push({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });

  if (script.reasoning) {
    push({ role: "assistant", reasoning_content: "" });
    const parts = Array.isArray(script.reasoning) ? script.reasoning : [script.reasoning];
    for (const part of parts) {
      const pieces = String(part).match(/.{1,18}/gs) ?? [];
      for (const piece of pieces) push({ reasoning_content: piece });
    }
  }

  const text = Array.isArray(script.text) ? script.text.join("") : script.text;
  if (text) {
    push({ role: "assistant", content: "" });
    const pieces = script.textParts ?? (String(text).match(/.{1,16}/gs) ?? [String(text)]);
    for (const piece of pieces) push({ content: piece });
  }

  const toolCalls = script.toolCalls ?? [];
  toolCalls.forEach((call, index) => {
    const id = call.id ?? `call_${index + 1}`;
    const name = call.name;
    const args = typeof call.args === "string" ? call.args : JSON.stringify(call.args ?? {});
    const splitAt = Math.max(1, Math.floor(args.length / 2));
    push({ role: "assistant", tool_calls: [{ index, id, type: "function", function: { name, arguments: args.slice(0, splitAt) } }] });
    push({ tool_calls: [{ index, function: { arguments: args.slice(splitAt) } }] });
  });

  const finish = script.finish ?? (toolCalls.length > 0 ? "tool_calls" : "stop");
  const usage = {
    prompt_tokens: script.promptTokens ?? 120,
    completion_tokens: script.completionTokens ?? 24,
    total_tokens: (script.promptTokens ?? 120) + (script.completionTokens ?? 24),
  };
  const finalChoice = { index: 0, delta: {}, finish_reason: finish };
  if (script.nativeFinishReason) finalChoice.native_finish_reason = script.nativeFinishReason;
  chunks.push({ ...base, choices: [finalChoice], usage });
  if (script.promptTokensDetails) chunks[chunks.length - 1].usage.prompt_tokens_details = script.promptTokensDetails;
  return chunks;
}

/** Write scripted chunks as an SSE response. */
export function writeSse(res, model, script = {}) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  if (script.raw !== undefined) {
    res.write(script.raw);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  const chunks = script.chunks ?? buildChunks(model, script);
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * Start a mock server. `handler(request, index, res)` must respond via writeSse
 * (or by writing the response itself). Requests are recorded in `requests`.
 */
export async function startMockServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        parsed = {};
      }
      const index = requests.length;
      requests.push({ url: req.url, method: req.method, headers: req.headers, body: parsed });
      Promise.resolve()
        .then(() => handler(parsed, index, res, req))
        .catch((error) => {
          if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(error?.message ?? error), type: "server_error" } }));
        });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** Collect text content from recorded chat requests. */
export function requestText(request) {
  const messages = request?.body?.messages ?? [];
  return messages
    .map((m) => {
      if (typeof m.content === "string") return m.content;
      if (Array.isArray(m.content)) return m.content.map((p) => p.text ?? "").join("");
      return "";
    })
    .join("\n");
}
