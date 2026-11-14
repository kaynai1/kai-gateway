// 0.6：入站协议转换，以 chat 为中转
// - Anthropic Messages 请求 → chat 请求；chat 回复（非流式 / 流式）→ Anthropic 回复
// - Responses 请求 → chat 请求；chat 回复（非流式 / 流式）→ Responses 回复
// 这样 Claude Code（/v1/messages）和新版 Codex（/v1/responses）可以用任意渠道的模型。
type Any = Record<string, any>;
const enc = new TextEncoder();
const dec = new TextDecoder();

function textOf(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  return "";
}

// 逐块读 SSE，每个 data 交给 fn（已 JSON 解析）
async function eachSSE(stream: ReadableStream<Uint8Array>, fn: (o: Any) => void) {
  const reader = stream.getReader();
  let buf = "";
  const flush = (block: string) => {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .join("");
    if (!data || data === "[DONE]") return;
    try {
      fn(JSON.parse(data));
    } catch {}
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      flush(buf.slice(0, i));
      buf = buf.slice(i + 2);
    }
  }
  if (buf.trim()) flush(buf);
}

// ================= Anthropic =================

function imgPart(src: Any): Any | null {
  if (src?.type === "base64") return { type: "image_url", image_url: { url: `data:${src.media_type};base64,${src.data}` } };
  if (src?.type === "url") return { type: "image_url", image_url: { url: src.url } };
  return null;
}

export function anthropicReqToChat(b: Any, model: string): Any {
  const messages: Any[] = [];
  const sys = typeof b.system === "string" ? b.system : textOf(b.system);
  if (sys) messages.push({ role: "system", content: sys });
  for (const m of b.messages ?? []) {
    const blocks: Any[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content ?? [];
    if (m.role === "assistant") {
      let text = "";
      const tool_calls: Any[] = [];
      for (const x of blocks) {
        if (x.type === "text") text += x.text;
        else if (x.type === "tool_use") tool_calls.push({ id: x.id, type: "function", function: { name: x.name, arguments: JSON.stringify(x.input ?? {}) } });
      }
      const msg: Any = { role: "assistant", content: text || null };
      if (tool_calls.length) msg.tool_calls = tool_calls;
      messages.push(msg);
    } else {
      // user：tool_result 先变成 tool 消息，其余内容合成一条 user
      const parts: Any[] = [];
      for (const x of blocks) {
        if (x.type === "tool_result") {
          const c = typeof x.content === "string" ? x.content : textOf(x.content);
          messages.push({ role: "tool", tool_call_id: x.tool_use_id, content: (x.is_error ? "[错误] " : "") + c });
        } else if (x.type === "text") parts.push({ type: "text", text: x.text });
        else if (x.type === "image") {
          const p = imgPart(x.source);
          if (p) parts.push(p);
        }
      }
      if (parts.length) messages.push({ role: "user", content: parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("") : parts });
    }
  }
  const out: Any = { model, messages, stream: !!b.stream };
  if (b.max_tokens) out.max_tokens = b.max_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  if (b.stop_sequences?.length) out.stop = b.stop_sequences;
  if (Array.isArray(b.tools) && b.tools.length) {
    const fns = b.tools.filter((t: Any) => t.input_schema || !t.type || t.type === "custom");
    if (fns.length) out.tools = fns.map((t: Any) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema ?? { type: "object", properties: {} } } }));
    const tc = b.tool_choice;
    if (out.tools && tc) {
      if (tc.type === "any") out.tool_choice = "required";
      else if (tc.type === "none") out.tool_choice = "none";
      else if (tc.type === "tool") out.tool_choice = { type: "function", function: { name: tc.name } };
    }
  }
  if (b.thinking?.type === "enabled") {
    const n = b.thinking.budget_tokens ?? 8192;
    out.reasoning_effort = n <= 2048 ? "low" : n <= 8192 ? "medium" : "high";
  }
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

const STOP: Any = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", function_call: "tool_use", content_filter: "end_turn" };
const aUsage = (u: Any = {}) => ({
  input_tokens: Math.max(0, (u.prompt_tokens ?? 0) - (u.prompt_tokens_details?.cached_tokens ?? 0)),
  output_tokens: u.completion_tokens ?? 0,
  cache_read_input_tokens: u.prompt_tokens_details?.cached_tokens ?? 0,
});

export function chatRespToAnthropic(r: Any, model: string): Any {
  const msg = r.choices?.[0]?.message ?? {};
  const content: Any[] = [];
  if (msg.reasoning_content) content.push({ type: "thinking", thinking: msg.reasoning_content, signature: "" });
  if (msg.content) content.push({ type: "text", text: textOf(msg.content) });
  for (const tc of msg.tool_calls ?? []) {
    let input = {};
    try {
      input = JSON.parse(tc.function?.arguments || "{}");
    } catch {}
    content.push({ type: "tool_use", id: tc.id || "toolu_" + crypto.randomUUID().replace(/-/g, ""), name: tc.function?.name, input });
  }
  const fr = r.choices?.[0]?.finish_reason;
  return {
    id: "msg_" + crypto.randomUUID().replace(/-/g, ""),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: (msg.tool_calls?.length ? "tool_use" : STOP[fr]) ?? "end_turn",
    stop_sequence: null,
    usage: aUsage(r.usage),
  };
}

export function chatStreamToAnthropic(up: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const ev = (type: string, data: Any) => enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  return new ReadableStream({
    async start(ctl) {
      let idx = -1;
      let cur: "" | "text" | "thinking" | "tool" = "";
      const toolBlock = new Map<number, number>();
      let usage: Any = {};
      let finish = "";
      let sawTool = false;
      const close = () => {
        if (cur) ctl.enqueue(ev("content_block_stop", { index: idx }));
        cur = "";
      };
      const open = (kind: "text" | "thinking" | "tool", block: Any) => {
        close();
        idx++;
        cur = kind;
        ctl.enqueue(ev("content_block_start", { index: idx, content_block: block }));
      };
      ctl.enqueue(ev("message_start", { message: { id: "msg_" + crypto.randomUUID().replace(/-/g, ""), type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }));
      try {
        await eachSSE(up, (o) => {
          if (o.error) throw new Error(o.error.message ?? JSON.stringify(o.error));
          if (o.usage) usage = o.usage;
          for (const c of o.choices ?? []) {
            const d = c.delta ?? {};
            if (typeof d.reasoning_content === "string" && d.reasoning_content) {
              if (cur !== "thinking") open("thinking", { type: "thinking", thinking: "" });
              ctl.enqueue(ev("content_block_delta", { index: idx, delta: { type: "thinking_delta", thinking: d.reasoning_content } }));
            }
            if (typeof d.content === "string" && d.content) {
              if (cur !== "text") open("text", { type: "text", text: "" });
              ctl.enqueue(ev("content_block_delta", { index: idx, delta: { type: "text_delta", text: d.content } }));
            }
            for (const tc of d.tool_calls ?? []) {
              const ti = tc.index ?? 0;
              if (!toolBlock.has(ti)) {
                sawTool = true;
                open("tool", { type: "tool_use", id: tc.id || "toolu_" + crypto.randomUUID().replace(/-/g, ""), name: tc.function?.name ?? "", input: {} });
                toolBlock.set(ti, idx);
              }
              const a = tc.function?.arguments;
              if (a) ctl.enqueue(ev("content_block_delta", { index: toolBlock.get(ti), delta: { type: "input_json_delta", partial_json: a } }));
            }
            if (c.finish_reason) finish = c.finish_reason;
          }
        });
        close();
        ctl.enqueue(ev("message_delta", { delta: { stop_reason: (sawTool ? "tool_use" : STOP[finish]) ?? "end_turn", stop_sequence: null }, usage: aUsage(usage) }));
        ctl.enqueue(ev("message_stop", {}));
      } catch (e: any) {
        close();
        ctl.enqueue(ev("error", { error: { type: "api_error", message: e?.message ?? String(e) } }));
      }
      ctl.close();
    },
  });
}

// 粗略估算 token（Claude Code 会调 count_tokens）：中文按字，其他按 4 字符 1 token
export function roughTokens(b: Any): number {
  const s = JSON.stringify([b.system ?? "", b.messages ?? [], b.tools ?? []]);
  const cjk = (s.match(/[\u3400-\u9fff]/g) ?? []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

// ================= Responses =================

export function responsesReqToChat(b: Any, model: string): Any {
  const messages: Any[] = [];
  if (b.instructions) messages.push({ role: "system", content: b.instructions });
  const input = typeof b.input === "string" ? [{ role: "user", content: b.input }] : b.input ?? [];
  for (const it of input) {
    const type = it.type ?? "message";
    if (type === "message") {
      const role = it.role === "developer" ? "system" : it.role;
      if (typeof it.content === "string") {
        messages.push({ role, content: it.content });
        continue;
      }
      const parts: Any[] = [];
      for (const p of it.content ?? []) {
        if (p.type === "input_text" || p.type === "output_text" || p.type === "text") parts.push({ type: "text", text: p.text });
        else if (p.type === "input_image") parts.push({ type: "image_url", image_url: { url: p.image_url ?? p.url } });
      }
      const allText = parts.every((p) => p.type === "text");
      if (role === "assistant") {
        const last = messages[messages.length - 1];
        const t = parts.map((p) => p.text ?? "").join("");
        if (last?.role === "assistant" && last.content == null) last.content = t;
        else messages.push({ role: "assistant", content: t });
      } else messages.push({ role, content: allText ? parts.map((p) => p.text).join("") : parts });
    } else if (type === "function_call") {
      const call = { id: it.call_id ?? it.id, type: "function", function: { name: it.name, arguments: it.arguments ?? "{}" } };
      const last = messages[messages.length - 1];
      if (last?.role === "assistant" && !last.__closed) (last.tool_calls ??= []).push(call);
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (type === "function_call_output") {
      const last = messages[messages.length - 1];
      if (last?.role === "assistant") last.__closed = true;
      messages.push({ role: "tool", tool_call_id: it.call_id, content: typeof it.output === "string" ? it.output : JSON.stringify(it.output) });
    } else if (type === "reasoning") {
      // 推理摘要不回传
    }
  }
  for (const m of messages) delete m.__closed;
  const out: Any = { model, messages, stream: !!b.stream };
  if (b.max_output_tokens) out.max_tokens = b.max_output_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  const fns = (b.tools ?? []).filter((t: Any) => t.type === "function");
  if (fns.length) {
    out.tools = fns.map((t: Any) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } } }));
    const tc = b.tool_choice;
    if (tc === "required" || tc === "none" || tc === "auto") out.tool_choice = tc;
    else if (tc?.type === "function") out.tool_choice = { type: "function", function: { name: tc.name } };
    if (b.parallel_tool_calls !== undefined) out.parallel_tool_calls = b.parallel_tool_calls;
  }
  if (b.reasoning?.effort) out.reasoning_effort = b.reasoning.effort;
  if (b.text?.format?.type === "json_schema") out.response_format = { type: "json_schema", json_schema: { name: b.text.format.name ?? "out", schema: b.text.format.schema, strict: b.text.format.strict } };
  else if (b.text?.format?.type === "json_object") out.response_format = { type: "json_object" };
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

const rUsage = (u: Any = {}) => ({
  input_tokens: u.prompt_tokens ?? 0,
  input_tokens_details: { cached_tokens: u.prompt_tokens_details?.cached_tokens ?? 0 },
  output_tokens: u.completion_tokens ?? 0,
  output_tokens_details: { reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? 0 },
  total_tokens: u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
});
const rid = (p: string) => p + "_" + crypto.randomUUID().replace(/-/g, "");

function respShell(id: string, model: string, status: string, output: Any[], usage?: Any, b?: Any) {
  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output,
    output_text: output.filter((o) => o.type === "message").flatMap((o) => o.content.map((c: Any) => c.text)).join(""),
    parallel_tool_calls: b?.parallel_tool_calls ?? true,
    tool_choice: b?.tool_choice ?? "auto",
    tools: b?.tools ?? [],
    usage: usage ?? null,
    error: null,
    incomplete_details: null,
  };
}

export function chatRespToResponses(r: Any, model: string, b?: Any): Any {
  const msg = r.choices?.[0]?.message ?? {};
  const output: Any[] = [];
  if (msg.reasoning_content) output.push({ type: "reasoning", id: rid("rs"), summary: [{ type: "summary_text", text: msg.reasoning_content }] });
  if (msg.content) output.push({ type: "message", id: rid("msg"), status: "completed", role: "assistant", content: [{ type: "output_text", text: textOf(msg.content), annotations: [] }] });
  for (const tc of msg.tool_calls ?? []) output.push({ type: "function_call", id: rid("fc"), call_id: tc.id || rid("call"), name: tc.function?.name, arguments: tc.function?.arguments ?? "{}", status: "completed" });
  const out = respShell(rid("resp"), model, "completed", output, rUsage(r.usage), b);
  if (r.choices?.[0]?.finish_reason === "length") Object.assign(out, { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
  return out;
}

export function chatStreamToResponses(up: ReadableStream<Uint8Array>, model: string, b?: Any): ReadableStream<Uint8Array> {
  let seq = 0;
  const ev = (type: string, data: Any) => enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const id = rid("resp");
  return new ReadableStream({
    async start(ctl) {
      const output: Any[] = [];
      let msg: Any | null = null;
      let rs: Any | null = null;
      const tools = new Map<number, Any>();
      let usage: Any = {};
      let finish = "";
      const endReasoning = () => {
        if (!rs) return;
        const oi = output.indexOf(rs);
        ctl.enqueue(ev("response.reasoning_summary_text.done", { item_id: rs.id, output_index: oi, summary_index: 0, text: rs.summary[0].text }));
        ctl.enqueue(ev("response.output_item.done", { output_index: oi, item: rs }));
        rs = null;
      };
      const endMsg = () => {
        if (!msg) return;
        const oi = output.indexOf(msg);
        const part = msg.content[0];
        ctl.enqueue(ev("response.output_text.done", { item_id: msg.id, output_index: oi, content_index: 0, text: part.text }));
        ctl.enqueue(ev("response.content_part.done", { item_id: msg.id, output_index: oi, content_index: 0, part }));
        msg.status = "completed";
        ctl.enqueue(ev("response.output_item.done", { output_index: oi, item: msg }));
        msg = null;
      };
      ctl.enqueue(ev("response.created", { response: respShell(id, model, "in_progress", [], undefined, b) }));
      ctl.enqueue(ev("response.in_progress", { response: respShell(id, model, "in_progress", [], undefined, b) }));
      try {
        await eachSSE(up, (o) => {
          if (o.error) throw new Error(o.error.message ?? JSON.stringify(o.error));
          if (o.usage) usage = o.usage;
          for (const c of o.choices ?? []) {
            const d = c.delta ?? {};
            if (typeof d.reasoning_content === "string" && d.reasoning_content) {
              if (!rs) {
                rs = { type: "reasoning", id: rid("rs"), summary: [{ type: "summary_text", text: "" }] };
                output.push(rs);
                ctl.enqueue(ev("response.output_item.added", { output_index: output.length - 1, item: { ...rs, summary: [] } }));
                ctl.enqueue(ev("response.reasoning_summary_part.added", { item_id: rs.id, output_index: output.length - 1, summary_index: 0, part: { type: "summary_text", text: "" } }));
              }
              rs.summary[0].text += d.reasoning_content;
              ctl.enqueue(ev("response.reasoning_summary_text.delta", { item_id: rs.id, output_index: output.indexOf(rs), summary_index: 0, delta: d.reasoning_content }));
            }
            if (typeof d.content === "string" && d.content) {
              endReasoning();
              if (!msg) {
                msg = { type: "message", id: rid("msg"), status: "in_progress", role: "assistant", content: [{ type: "output_text", text: "", annotations: [] }] };
                output.push(msg);
                const oi = output.length - 1;
                ctl.enqueue(ev("response.output_item.added", { output_index: oi, item: { ...msg, content: [] } }));
                ctl.enqueue(ev("response.content_part.added", { item_id: msg.id, output_index: oi, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }));
              }
              msg.content[0].text += d.content;
              ctl.enqueue(ev("response.output_text.delta", { item_id: msg.id, output_index: output.indexOf(msg), content_index: 0, delta: d.content }));
            }
            for (const tc of d.tool_calls ?? []) {
              const ti = tc.index ?? 0;
              let t = tools.get(ti);
              if (!t) {
                endReasoning();
                endMsg();
                t = { type: "function_call", id: rid("fc"), call_id: tc.id || rid("call"), name: tc.function?.name ?? "", arguments: "", status: "in_progress" };
                tools.set(ti, t);
                output.push(t);
                ctl.enqueue(ev("response.output_item.added", { output_index: output.length - 1, item: t }));
              }
              const a = tc.function?.arguments;
              if (a) {
                t.arguments += a;
                ctl.enqueue(ev("response.function_call_arguments.delta", { item_id: t.id, output_index: output.indexOf(t), delta: a }));
              }
            }
            if (c.finish_reason) finish = c.finish_reason;
          }
        });
        endReasoning();
        endMsg();
        for (const t of tools.values()) {
          const oi = output.indexOf(t);
          ctl.enqueue(ev("response.function_call_arguments.done", { item_id: t.id, output_index: oi, arguments: t.arguments }));
          t.status = "completed";
          ctl.enqueue(ev("response.output_item.done", { output_index: oi, item: t }));
        }
        const final = respShell(id, model, finish === "length" ? "incomplete" : "completed", output, rUsage(usage), b);
        if (finish === "length") final.incomplete_details = { reason: "max_output_tokens" } as any;
        ctl.enqueue(ev(finish === "length" ? "response.incomplete" : "response.completed", { response: final }));
      } catch (e: any) {
        const f = respShell(id, model, "failed", output, rUsage(usage), b);
        (f as any).error = { code: "server_error", message: e?.message ?? String(e) };
        ctl.enqueue(ev("response.failed", { response: f }));
      }
      ctl.close();
    },
  });
}
