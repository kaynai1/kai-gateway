// OpenAI Chat Completions <-> Anthropic Messages 转换（请求、非流式回复、流式 SSE）
type Any = Record<string, any>;

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p?.type === "text" ? p.text : "")).join("");
  return "";
}

function partsOf(content: any): Any[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: Any[] = [];
  for (const p of content) {
    if (p?.type === "text") out.push({ type: "text", text: p.text });
    else if (p?.type === "image_url") {
      const url: string = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
      const m = /^data:([^;]+);base64,(.*)$/.exec(url ?? "");
      out.push(m ? { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } } : { type: "image", source: { type: "url", url } });
    }
  }
  return out;
}

export function chatToAnthropic(body: Any, model: string): Any {
  const system: string[] = [];
  const messages: Any[] = [];
  const push = (role: string, blocks: Any[]) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const m of body.messages ?? []) {
    if (m.role === "system" || m.role === "developer") system.push(textOf(m.content));
    else if (m.role === "user") push("user", partsOf(m.content));
    else if (m.role === "assistant") {
      const blocks = partsOf(m.content);
      for (const tc of m.tool_calls ?? []) {
        let input = {};
        try {
          input = JSON.parse(tc.function?.arguments || "{}");
        } catch {}
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function?.name, input });
      }
      push("assistant", blocks);
    } else if (m.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) }]);
    }
  }
  const out: Any = {
    model,
    messages,
    max_tokens: body.max_completion_tokens ?? body.max_tokens ?? 8192,
    stream: !!body.stream,
  };
  if (system.length) out.system = system.join("\n\n");
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (body.stop) out.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t: Any) => t.type === "function")
      .map((t: Any) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters ?? { type: "object", properties: {} } }));
    const tc = body.tool_choice;
    if (tc === "required") out.tool_choice = { type: "any" };
    else if (tc === "none") out.tool_choice = { type: "none" };
    else if (tc?.type === "function") out.tool_choice = { type: "tool", name: tc.function.name };
  }
  const effort = body.reasoning_effort;
  if (effort && effort !== "none") {
    const budget = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32000 }[effort as string] ?? 8192;
    out.thinking = { type: "enabled", budget_tokens: budget };
    if (out.max_tokens <= budget) out.max_tokens = budget + 4096;
    delete out.temperature;
  }
  return out;
}

const FINISH: Any = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length", tool_use: "tool_calls" };

function usageOf(u: Any = {}) {
  const prompt = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: u.output_tokens ?? 0,
    total_tokens: prompt + (u.output_tokens ?? 0),
    prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens ?? 0 },
  };
}

export function anthropicToChat(r: Any, model: string): Any {
  let text = "";
  let reasoning = "";
  const tool_calls: Any[] = [];
  for (const b of r.content ?? []) {
    if (b.type === "text") text += b.text;
    else if (b.type === "thinking") reasoning += b.thinking ?? "";
    else if (b.type === "tool_use") tool_calls.push({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
  }
  const message: Any = { role: "assistant", content: text || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (tool_calls.length) message.tool_calls = tool_calls;
  return {
    id: r.id ?? "chatcmpl-" + crypto.randomUUID(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: FINISH[r.stop_reason] ?? "stop" }],
    usage: usageOf(r.usage),
  };
}

// 把 Anthropic 的 SSE 流转成 OpenAI chat.completion.chunk 流
export function anthropicStreamToChat(upstream: ReadableStream<Uint8Array>, model: string, includeUsage = true): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const id = "chatcmpl-" + crypto.randomUUID();
  const created = Math.floor(Date.now() / 1000);
  let buf = "";
  let usage: Any = {};
  const toolIndex = new Map<number, number>();
  let tools = 0;
  let finish: string | null = null;
  const chunk = (delta: Any, fr: string | null = null) =>
    enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: fr }] })}\n\n`);
  return new ReadableStream({
    async start(ctl) {
      const reader = upstream.getReader();
      ctl.enqueue(chunk({ role: "assistant", content: "" }));
      const handle = (ev: Any) => {
        switch (ev.type) {
          case "message_start":
            usage = { ...usage, ...(ev.message?.usage ?? {}) };
            break;
          case "content_block_start":
            if (ev.content_block?.type === "tool_use") {
              const i = tools++;
              toolIndex.set(ev.index, i);
              ctl.enqueue(chunk({ tool_calls: [{ index: i, id: ev.content_block.id, type: "function", function: { name: ev.content_block.name, arguments: "" } }] }));
            }
            break;
          case "content_block_delta": {
            const d = ev.delta ?? {};
            if (d.type === "text_delta") ctl.enqueue(chunk({ content: d.text }));
            else if (d.type === "thinking_delta") ctl.enqueue(chunk({ reasoning_content: d.thinking }));
            else if (d.type === "input_json_delta") ctl.enqueue(chunk({ tool_calls: [{ index: toolIndex.get(ev.index) ?? 0, function: { arguments: d.partial_json } }] }));
            break;
          }
          case "message_delta":
            usage = { ...usage, ...(ev.usage ?? {}) };
            if (ev.delta?.stop_reason) finish = FINISH[ev.delta.stop_reason] ?? "stop";
            break;
          case "error":
            ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: ev.error })}\n\n`));
            break;
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = block
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim())
              .join("");
            if (!data || data === "[DONE]") continue;
            try {
              handle(JSON.parse(data));
            } catch {}
          }
        }
        ctl.enqueue(chunk({}, finish ?? "stop"));
        if (includeUsage)
          ctl.enqueue(enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: usageOf(usage) })}\n\n`));
        ctl.enqueue(enc.encode("data: [DONE]\n\n"));
      } catch (e: any) {
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: e?.message ?? String(e) } })}\n\n`));
      }
      ctl.close();
    },
  });
}
