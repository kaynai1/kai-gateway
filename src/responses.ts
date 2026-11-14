// 0.5：OpenAI Chat Completions <-> Responses API 转换（请求、非流式回复、流式 SSE）
type Any = Record<string, any>;

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  return "";
}
function partsOf(content: any, role: string): Any[] {
  const t = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") return [{ type: t, text: content }];
  if (!Array.isArray(content)) return [];
  const out: Any[] = [];
  for (const p of content) {
    if (p?.type === "text") out.push({ type: t, text: p.text });
    else if (p?.type === "image_url") out.push({ type: "input_image", image_url: typeof p.image_url === "string" ? p.image_url : p.image_url?.url });
  }
  return out;
}

export function chatToResponses(body: Any, model: string): Any {
  const input: Any[] = [];
  const sys: string[] = [];
  for (const m of body.messages ?? []) {
    if (m.role === "system" || m.role === "developer") sys.push(textOf(m.content));
    else if (m.role === "user") input.push({ role: "user", content: partsOf(m.content, "user") });
    else if (m.role === "assistant") {
      const parts = partsOf(m.content, "assistant").filter((p) => p.text);
      if (parts.length) input.push({ role: "assistant", content: parts });
      for (const tc of m.tool_calls ?? []) input.push({ type: "function_call", call_id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? "{}" });
    } else if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.tool_call_id, output: textOf(m.content) });
  }
  const out: Any = { model, input, stream: !!body.stream, store: false };
  if (sys.length) out.instructions = sys.join("\n\n");
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (max) out.max_output_tokens = max;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (body.reasoning_effort) out.reasoning = { effort: body.reasoning_effort };
  if (Array.isArray(body.tools) && body.tools.length)
    out.tools = body.tools.filter((t: Any) => t.type === "function").map((t: Any) => ({ type: "function", name: t.function?.name, description: t.function?.description, parameters: t.function?.parameters ?? { type: "object", properties: {} } }));
  if (body.tool_choice) out.tool_choice = typeof body.tool_choice === "string" ? body.tool_choice : { type: "function", name: body.tool_choice.function?.name };
  if (body.response_format?.type === "json_schema") out.text = { format: { type: "json_schema", name: body.response_format.json_schema?.name ?? "out", schema: body.response_format.json_schema?.schema, strict: body.response_format.json_schema?.strict } };
  else if (body.response_format?.type === "json_object") out.text = { format: { type: "json_object" } };
  return out;
}

function usageOf(u: Any | undefined) {
  if (!u) return undefined;
  return {
    prompt_tokens: u.input_tokens ?? 0,
    completion_tokens: u.output_tokens ?? 0,
    total_tokens: u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
    ...(u.input_tokens_details?.cached_tokens ? { prompt_tokens_details: { cached_tokens: u.input_tokens_details.cached_tokens } } : {}),
  };
}

export function responsesToChat(r: Any, model: string): Any {
  let content = "", reasoning = "";
  const tools: Any[] = [];
  for (const o of r.output ?? []) {
    if (o.type === "message") for (const c of o.content ?? []) if (c.type === "output_text") content += c.text ?? "";
    if (o.type === "reasoning") for (const s of o.summary ?? []) reasoning += s.text ?? "";
    if (o.type === "function_call") tools.push({ id: o.call_id ?? o.id, type: "function", function: { name: o.name, arguments: o.arguments ?? "{}" } });
  }
  const message: Any = { role: "assistant", content: content || (tools.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.length) message.tool_calls = tools;
  const finish = tools.length ? "tool_calls" : r.status === "incomplete" ? "length" : "stop";
  return { id: "chatcmpl-" + (r.id ?? crypto.randomUUID()), object: "chat.completion", created: r.created_at ?? Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: finish }], usage: usageOf(r.usage) };
}

export function responsesStreamToChat(upstream: ReadableStream<Uint8Array>, model: string, includeUsage = true): ReadableStream<Uint8Array> {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const id = "chatcmpl-" + crypto.randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: Any, fr: string | null = null, extra: Any = {}) => enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: fr }], ...extra })}\n\n`);
  const toolIdx = new Map<string, number>();
  let tools = 0, buf = "", usage: Any | undefined, finish = "stop";
  return new ReadableStream({
    async start(ctl) {
      ctl.enqueue(chunk({ role: "assistant", content: "" }));
      const handle = (ev: Any) => {
        switch (ev.type) {
          case "response.output_text.delta":
            ctl.enqueue(chunk({ content: ev.delta ?? "" }));
            break;
          case "response.reasoning_summary_text.delta":
          case "response.reasoning_text.delta":
            ctl.enqueue(chunk({ reasoning_content: ev.delta ?? "" }));
            break;
          case "response.output_item.added":
            if (ev.item?.type === "function_call") {
              const i = tools++;
              toolIdx.set(ev.item.id ?? String(ev.output_index), i);
              ctl.enqueue(chunk({ tool_calls: [{ index: i, id: ev.item.call_id ?? ev.item.id, type: "function", function: { name: ev.item.name, arguments: "" } }] }));
              finish = "tool_calls";
            }
            break;
          case "response.function_call_arguments.delta":
            ctl.enqueue(chunk({ tool_calls: [{ index: toolIdx.get(ev.item_id ?? String(ev.output_index)) ?? 0, function: { arguments: ev.delta ?? "" } }] }));
            break;
          case "response.completed":
          case "response.incomplete":
            usage = usageOf(ev.response?.usage);
            if (ev.type === "response.incomplete" && finish === "stop") finish = "length";
            break;
          case "response.failed":
          case "error":
            ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: ev.response?.error ?? ev.error ?? { message: ev.message ?? "上游出错" } })}\n\n`));
            break;
        }
      };
      const reader = upstream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith("data:")) continue;
            const d = line.slice(5).trim();
            if (!d || d === "[DONE]") continue;
            try {
              handle(JSON.parse(d));
            } catch {}
          }
        }
      } catch (e: any) {
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: e?.message ?? String(e) } })}\n\n`));
      }
      ctl.enqueue(chunk({}, finish));
      if (includeUsage && usage) ctl.enqueue(enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`));
      ctl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctl.close();
    },
  });
}
