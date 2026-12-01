// 转发：令牌校验 → 选渠道（启用、优先级、权重随机）→ 插件 fetch → 失败换下一个 → 记日志、记用量
import { anthropicStreamToChat, anthropicToChat, chatToAnthropic } from "./anthropic";
import { allChannels, channel, db, type Channel } from "./db";
import { chatHeaders, declaredAtOnce, loaderFor, providers } from "./host";
import { markUpstream } from "./quota";
import { createHash } from "node:crypto";
import { acquire, arrange, coolDown, cooling, QueueFull, withProxyOf } from "./guard";
import { chInfo, customLoader, isCustom } from "./custom";
import { chatToResponses, responsesStreamToChat, responsesToChat } from "./responses";
import { anthropicReqToChat, chatRespToAnthropic, chatRespToResponses, chatStreamToAnthropic, chatStreamToResponses, responsesReqToChat } from "./convert";

export const SDK_CHAT = ["@ai-sdk/openai-compatible"];
export const SDK_RESPONSES = ["@ai-sdk/openai"];
export const SDK_ANTHROPIC = ["@ai-sdk/anthropic"];

export type Token = {
  id: number; name: string; key: string; enabled: number; quota_limit: number; used: number; requests: number;
  expires_at: number; models: string; ip_whitelist: string; created_at: number; last_used_at: number | null;
  daily_limit?: number; old_key?: string; old_until?: number;
};

export function json(v: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}
export function oaiError(message: string, status = 400, type = "invalid_request_error") {
  return json({ error: { message, type, code: type } }, status);
}

export function clientIP(req: Request, server?: any): string {
  const h = req.headers;
  return (h.get("cf-connecting-ip") || h.get("x-real-ip") || h.get("x-forwarded-for")?.split(",")[0] || server?.requestIP?.(req)?.address || "").trim();
}

function list(s: string) {
  return s.split(/[,\s，]+/).map((x) => x.trim()).filter(Boolean);
}

// 校验下游令牌，返回令牌或错误响应
export function checkToken(req: Request, ip: string): Token | Response {
  // 和 New API 一样宽松：Bearer / 不带 Bearer / x-api-key / api-key / x-goog-api-key / ?key=
  const h = (req.headers.get("authorization") ?? "").trim();
  const q = new URL(req.url).searchParams;
  let got = (/^bearer\s+/i.test(h) ? h.replace(/^bearer\s+/i, "") : h || req.headers.get("x-api-key") || req.headers.get("api-key") || req.headers.get("x-goog-api-key") || q.get("key") || q.get("api_key") || "").trim();
  got = got.replace(/^["']|["']$/g, "");
  if (!got) return oaiError("缺少 API Key（Authorization: Bearer sk-…）", 401, "authentication_error");
  // 轮换后的旧 Key 在宽限期内仍可用
  const t = (db.query("SELECT * FROM tokens WHERE key = ?").get(got) ?? db.query("SELECT * FROM tokens WHERE old_key = ? AND old_key != '' AND old_until > ?").get(got, Date.now())) as Token | null;
  if (!t) return oaiError("API Key 无效。请到「令牌管理」点复制按钮复制完整的 Key", 401, "authentication_error");
  if (!t.enabled) return oaiError("该 API Key 已停用", 403, "token_disabled");
  if (t.expires_at && t.expires_at < Date.now()) return oaiError("该 API Key 已过期", 403, "token_expired");
  if (t.quota_limit && t.used >= t.quota_limit) return oaiError("该 API Key 额度已用完", 429, "quota_exceeded");
  if (t.daily_limit) {
    const start = Date.parse(new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10) + "T00:00:00+08:00");
    const used = (db.query("SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) n FROM logs WHERE token_id = ? AND at >= ?").get(t.id, start) as any).n;
    if (used >= t.daily_limit) return oaiError(`该 API Key 今天的额度（${t.daily_limit} tokens）已用完，北京时间 0 点重置`, 429, "daily_quota_exceeded");
  }
  const ips = list(t.ip_whitelist);
  if (ips.length && !ips.some((x) => x === ip || (x.endsWith("*") && ip.startsWith(x.slice(0, -1))))) return oaiError(`IP ${ip} 不在白名单`, 403, "ip_not_allowed");
  return t;
}

export function tokenAllows(t: Token, model: string) {
  const ms = list(t.models);
  return !ms.length || ms.includes(model) || ms.some((m) => m.endsWith("/*") && model.startsWith(m.slice(0, -1)));
}

// ---- 模型目录 ----
export type ModelEntry = { id: string; provider: string; model: string; npm: string; name: string; context: number; channels: string[] };

export async function catalog(): Promise<ModelEntry[]> {
  const out = new Map<string, ModelEntry>();
  const chans = allChannels().filter((c) => c.enabled);
  const ids = new Set(providers());
  for (const c of chans) {
    if (!ids.has(c.provider) && !isCustom(c)) continue;
    const info = await chInfo(c).catch(() => null);
    if (!info) continue;
    for (const [k, m] of Object.entries<any>(info.models)) {
      const id = `${c.provider}/${k}`;
      const e = out.get(id) ?? { id, provider: c.provider, model: k, npm: m.api?.npm ?? info.npm ?? SDK_CHAT[0], name: m.name ?? k, context: m.limit?.context ?? 0, channels: [] };
      e.channels.push(c.key);
      out.set(id, e);
    }
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

type Route = { ch: Channel; modelKey: string; upstreamModel: string; npm: string; apiUrl?: string };

// 按优先级分组，组内按权重随机排序；失败多的排后
async function routesFor(model: string): Promise<Route[]> {
  const i = model.indexOf("/");
  if (i < 0) return [];
  const provider = model.slice(0, i);
  const modelKey = model.slice(i + 1);
  const chans = allChannels().filter((c) => c.provider === provider && c.enabled);
  const byPri = new Map<number, Channel[]>();
  for (const c of chans) byPri.set(c.priority, [...(byPri.get(c.priority) ?? []), c]);
  const ordered: Channel[] = [];
  for (const p of [...byPri.keys()].sort((a, b) => b - a)) {
    const group = byPri.get(p)!.map((c) => ({ c, r: Math.random() ** (1 / Math.max(1, c.weight)) * (c.fail_count >= 3 ? 0.1 : 1) }));
    group.sort((a, b) => b.r - a.r);
    ordered.push(...group.map((g) => g.c));
  }
  const routes: Route[] = [];
  for (const ch of arrange(provider, ordered, declaredAtOnce(provider))) {
    const info = await chInfo(ch).catch(() => null);
    const m = info?.models[modelKey];
    if (!m) continue;
    routes.push({ ch, modelKey, upstreamModel: m.api?.id ?? modelKey, npm: m.api?.npm ?? info.npm ?? SDK_CHAT[0], apiUrl: m.api?.url || undefined });
  }
  return routes;
}

async function send(route: Route, path: string, body: any, extra: Record<string, string>, signal: AbortSignal) {
  const l = isCustom(route.ch) ? customLoader(route.ch) : await loaderFor(route.ch.key);
  // 有的插件（WorkBuddy）不给统一 baseURL，地址写在每个模型的 api.url 里
  const base = (l.baseURL || route.apiUrl || "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("渠道没有可用的上游地址（baseURL 为空）");
  const headers: Record<string, string> = { "content-type": "application/json", ...l.headers, ...extra };
  if (l.apiKey) {
    if (path === "/messages") headers["x-api-key"] ??= l.apiKey;
    headers["authorization"] ??= `Bearer ${l.apiKey}`;
  }
  if (path === "/messages") headers["anthropic-version"] ??= "2023-06-01";
  return withProxyOf(route.ch.key, () => l.fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal }));
}

const RETRY = new Set([401, 402, 403, 404, 408, 429, 500, 502, 503, 504]);

// ---- 用量解析 ----
type Usage = { prompt: number; completion: number; cached: number };
function readUsage(obj: any, u: Usage) {
  const x = obj?.usage ?? obj?.response?.usage ?? obj?.message?.usage;
  if (!x || typeof x !== "object") return;
  const p = x.prompt_tokens ?? x.input_tokens;
  const c = x.completion_tokens ?? x.output_tokens;
  if (typeof p === "number" && p > 0) u.prompt = p + (x.cache_read_input_tokens ?? 0) + (x.cache_creation_input_tokens ?? 0);
  if (typeof c === "number" && c > 0) u.completion = c;
  const cached = x.prompt_tokens_details?.cached_tokens ?? x.input_tokens_details?.cached_tokens ?? x.cache_read_input_tokens;
  if (typeof cached === "number") u.cached = cached;
}

function watchStream(body: ReadableStream<Uint8Array>, done: (u: Usage, firstMs: number | null, err?: string) => void, started: number) {
  const [a, b] = body.tee();
  (async () => {
    const u: Usage = { prompt: 0, completion: 0, cached: 0 };
    let first: number | null = null;
    let buf = "";
    let err: string | undefined;
    const dec = new TextDecoder();
    const reader = b.getReader();
    try {
      for (;;) {
        const { done: d, value } = await reader.read();
        if (d) break;
        if (first === null) first = Date.now() - started;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const o = JSON.parse(data);
            readUsage(o, u);
            if (o.error) err = o.error.message ?? JSON.stringify(o.error);
          } catch {}
        }
      }
    } catch (e: any) {
      err = e?.message ?? String(e);
    }
    done(u, first, err);
  })();
  return a;
}

type Ctx = { token: Token; ip: string; endpoint: string; model: string; stream: boolean; started: number; body?: any; host?: string; sid?: string };

// 0.7.4：会话 id（给插件的 chat.headers 钩子，如 x-session-id）：客户端给了就用，否则按令牌 + 首条用户消息算一个稳定值
function textOf(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p?.text ?? p?.content ?? "")).join("");
  return "";
}
export function sessionOf(req: Request | null, body: any, tokenId: number): string {
  const h = (k: string) => req?.headers.get(k) || "";
  const given = h("x-session-id") || h("session_id") || h("session-id") || h("x-claude-code-session-id") || h("conversation_id") || h("x-conversation-id") || body?.metadata?.session_id || body?.prompt_cache_key || body?.conversation_id || "";
  if (typeof given === "string" && given.trim()) return given.trim().slice(0, 120);
  const msgs = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : [];
  const first = msgs.find((m: any) => m?.role === "user");
  const seed = `${tokenId}|${body?.metadata?.user_id ?? body?.user ?? ""}|${textOf(body?.system ?? body?.instructions ?? "").slice(0, 500)}|${textOf(first?.content ?? (typeof body?.input === "string" ? body.input : "")).slice(0, 2000)}`;
  return "ses_" + createHash("sha256").update(seed).digest("hex").slice(0, 26);
}

function record(ctx: Ctx, ch: Channel | null, status: number, u: Usage, firstMs: number | null, error: string | undefined, retries: number) {
  db.query(
    `INSERT INTO logs (at, token_id, token_name, channel, provider, model, endpoint, stream, status, prompt_tokens, completion_tokens, cached_tokens, latency_ms, first_token_ms, ip, error, retries)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(Date.now(), ctx.token.id, ctx.token.name, ch?.key ?? null, ch?.provider ?? null, ctx.model, ctx.endpoint, ctx.stream ? 1 : 0, status, u.prompt, u.completion, u.cached, Date.now() - ctx.started, firstMs, ctx.ip, error?.slice(0, 2000) ?? null, retries);
  // 失败的请求保存原文（最多 32KB，保留 3 天），日志里可以查看和重发
  try {
    const id = (db.query("SELECT last_insert_rowid() id").get() as any).id;
    if (ctx.host) db.query("UPDATE logs SET host = ? WHERE id = ?").run(ctx.host, id);
    if ((status >= 400 || error) && ctx.body) db.query("UPDATE logs SET req_body = ? WHERE id = ?").run(JSON.stringify(ctx.body).slice(0, 32768), id);
    if (Math.random() < 0.02) db.query("UPDATE logs SET req_body = NULL WHERE req_body IS NOT NULL AND at < ?").run(Date.now() - 3 * 86400000);
  } catch {}
  const total = u.prompt + u.completion;
  db.query("UPDATE tokens SET used = used + ?, requests = requests + 1, last_used_at = ? WHERE id = ?").run(total, Date.now(), ctx.token.id);
  if (ch) {
    if (status >= 200 && status < 300 && !error) db.query("UPDATE channels SET last_used_at = ?, fail_count = 0 WHERE key = ?").run(Date.now(), ch.key);
    else db.query("UPDATE channels SET last_error = ?, last_error_at = ?, fail_count = fail_count + 1 WHERE key = ?").run((error ?? `HTTP ${status}`).slice(0, 300), Date.now(), ch.key);
  }
}

async function errText(res: Response) {
  const t = await res.text().catch(() => "");
  try {
    const j = JSON.parse(t);
    return j.error?.message ?? j.message ?? t.slice(0, 300);
  } catch {
    return t.slice(0, 300) || `HTTP ${res.status}`;
  }
}

// 统一的转发流程。build 返回要发的请求和如何把上游回复变成给客户端的回复
export async function relay(
  ctx: Ctx,
  build: (r: Route) => { path: string; body: any; headers?: Record<string, string>; transform?: (res: Response) => Promise<Response> } | Response,
  signal: AbortSignal,
): Promise<Response> {
  if (!tokenAllows(ctx.token, ctx.model)) return oaiError(`该 API Key 不允许使用模型 ${ctx.model}`, 403, "model_not_allowed");
  const routes = await routesFor(ctx.model);
  if (!routes.length) {
    const i = ctx.model.indexOf("/");
    const cooled = allChannels().filter((c) => c.enabled && c.provider === ctx.model.slice(0, i)).map((c) => cooling(c.key)).filter(Boolean) as { until: number }[];
    if (cooled.length) {
      const sec = Math.ceil((Math.min(...cooled.map((c) => c.until)) - Date.now()) / 1000);
      record(ctx, null, 429, { prompt: 0, completion: 0, cached: 0 }, null, "账号都在冷却", 0);
      return new Response(JSON.stringify({ error: { message: `该平台的账号都在 429 冷却中，约 ${sec} 秒后恢复`, type: "rate_limit_error", code: "cooling" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": String(Math.max(1, sec)) } });
    }
    record(ctx, null, 404, { prompt: 0, completion: 0, cached: 0 }, null, "没有可用渠道", 0);
    return oaiError(`模型 ${ctx.model} 不存在，或没有启用的渠道账号`, 404, "model_not_found");
  }
  let lastErr = "";
  let lastStatus = 502;
  for (let n = 0; n < routes.length; n++) {
    const r = routes[n];
    const plan = build(r);
    if (plan instanceof Response) return plan;
    let release: () => void = () => {};
    try {
      release = await acquire(r.ch, signal);
    } catch (e: any) {
      if (signal.aborted) return oaiError("客户端已断开", 499);
      lastStatus = 429;
      lastErr = e?.message ?? String(e);
      if (e instanceof QueueFull && n < routes.length - 1) continue;
      record(ctx, r.ch, 429, { prompt: 0, completion: 0, cached: 0 }, null, lastErr, n);
      return oaiError(lastErr, 429, "rate_limit_error");
    }
    try {
      const ph = isCustom(r.ch) ? {} : await chatHeaders(r.ch.key, r.modelKey, ctx.sid || sessionOf(null, ctx.body, ctx.token.id)).catch(() => ({}));
      let res = await send(r, plan.path, plan.body, { ...ph, ...(plan.headers ?? {}) }, signal);
      if (!res.ok) {
        release();
        lastStatus = res.status;
        lastErr = await errText(res);
        // 0.7.4：402 / 额度类报错 → 这个账号暂停派单到重置时间（没有就 1 小时），并在后台刷新它的额度
        if (!isCustom(r.ch) && markUpstream(r.ch.key, res.status, lastErr)) import("./scheduler").then((m) => m.refreshUsages(0, [r.ch.key])).catch(() => {});
        else if (res.status === 429) coolDown(r.ch.key, res, lastErr.slice(0, 120));
        db.query("UPDATE channels SET last_error = ?, last_error_at = ?, fail_count = fail_count + 1 WHERE key = ?").run(lastErr.slice(0, 300), Date.now(), r.ch.key);
        if (RETRY.has(res.status) && n < routes.length - 1) continue;
        record(ctx, r.ch, res.status, { prompt: 0, completion: 0, cached: 0 }, null, lastErr, n);
        return oaiError(`上游 ${r.ch.key} 返回 ${res.status}：${lastErr}`, res.status, "upstream_error");
      }
      if (plan.transform) res = await plan.transform(res);
      const ct = res.headers.get("content-type") ?? "";
      const headers = new Headers({ "content-type": ct || "application/json", "cache-control": "no-cache", "x-gateway-channel": encodeURIComponent(r.ch.key) });
      if (res.body && ct.includes("event-stream")) {
        const body = watchStream(res.body, (u, first, err) => (release(), record(ctx, r.ch, 200, u, first, err, n)), ctx.started);
        return new Response(body, { status: 200, headers });
      }
      const text = await res.text().finally(release);
      const u: Usage = { prompt: 0, completion: 0, cached: 0 };
      try {
        readUsage(JSON.parse(text), u);
      } catch {}
      record(ctx, r.ch, res.status, u, null, undefined, n);
      return new Response(text, { status: res.status, headers });
    } catch (e: any) {
      release();
      if (signal.aborted) return oaiError("客户端已断开", 499);
      lastErr = e?.message ?? String(e);
      lastStatus = 502;
      db.query("UPDATE channels SET last_error = ?, last_error_at = ?, fail_count = fail_count + 1 WHERE key = ?").run(lastErr.slice(0, 300), Date.now(), r.ch.key);
    }
  }
  record(ctx, routes[routes.length - 1].ch, lastStatus, { prompt: 0, completion: 0, cached: 0 }, null, lastErr, routes.length - 1);
  return oaiError(`所有渠道都失败了：${lastErr}`, lastStatus, "upstream_error");
}

// ---- 各接口 ----
const STREAM_ONLY = new Set(["workbuddy"]);

// 把 chat.completion.chunk 流拼成一个 chat.completion
export async function sseToChat(res: Response, model: string) {
  const text = await res.text();
  let id = "", created = Math.floor(Date.now() / 1000), finish: string | null = null, usage: any = undefined, upModel = "";
  let content = "", reasoning = "";
  const tools: any[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (!d || d === "[DONE]") continue;
    let o: any;
    try { o = JSON.parse(d); } catch { continue; }
    if (o.error) throw new Error(o.error.message ?? JSON.stringify(o.error));
    id ||= o.id ?? ""; created = o.created ?? created; upModel ||= o.model ?? "";
    if (o.usage) usage = o.usage;
    for (const c of o.choices ?? []) {
      const dl = c.delta ?? c.message ?? {};
      if (typeof dl.content === "string") content += dl.content;
      if (typeof dl.reasoning_content === "string") reasoning += dl.reasoning_content;
      for (const tc of dl.tool_calls ?? []) {
        const i = tc.index ?? tools.length;
        const t = (tools[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        if (tc.id) t.id = tc.id;
        if (tc.function?.name) t.function.name += tc.function.name;
        if (tc.function?.arguments) t.function.arguments += tc.function.arguments;
      }
      if (c.finish_reason) finish = c.finish_reason;
    }
  }
  const message: any = { role: "assistant", content: content || (tools.length ? null : "") };
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.length) message.tool_calls = tools.filter(Boolean);
  return { id: id || "chatcmpl-" + crypto.randomUUID(), object: "chat.completion", created, model: upModel || model, choices: [{ index: 0, message, finish_reason: finish ?? (tools.length ? "tool_calls" : "stop") }], ...(usage ? { usage } : {}) };
}

export async function chatCompletions(req: Request, token: Token, ip: string) {
  const body = await req.json().catch(() => null);
  if (!body?.model) return oaiError("缺少 model");
  const asked = String(body.model);
  const ctx: Ctx = { token, ip, endpoint: "/v1/chat/completions", model: asked, stream: !!body.stream, started: Date.now(), body, host: req.headers.get("x-gw-public-host") ?? undefined, sid: sessionOf(req, body, token.id) };
  return relay(ctx, (r) => {
    if (SDK_ANTHROPIC.includes(r.npm)) {
      return {
        path: "/messages",
        body: chatToAnthropic(body, r.upstreamModel),
        transform: async (res) => {
          if (body.stream && res.body) return new Response(anthropicStreamToChat(res.body, asked, true), { headers: { "content-type": "text/event-stream" } });
          return json(anthropicToChat(await res.json(), asked));
        },
      };
    }
    if (SDK_RESPONSES.includes(r.npm)) {
      // 0.5：Responses 协议的模型也能走 /v1/chat/completions，网关来回转换
      return {
        path: "/responses",
        body: chatToResponses(body, r.upstreamModel),
        transform: async (res) => {
          if (body.stream && res.body) return new Response(responsesStreamToChat(res.body, asked, true), { headers: { "content-type": "text/event-stream" } });
          return json(responsesToChat(await res.json(), asked));
        },
      };
    }
    const b = { ...body, model: r.upstreamModel };
    // 上游只支持流式（WorkBuddy）：客户端要非流式时，改成流式请求再拼回一个完整回复
    if (!b.stream && STREAM_ONLY.has(r.ch.provider)) {
      b.stream = true;
      b.stream_options = { include_usage: true };
      return { path: "/chat/completions", body: b, transform: async (res) => json(await sseToChat(res, asked)) };
    }
    if (b.stream) b.stream_options = { ...(b.stream_options ?? {}), include_usage: true };
    return { path: "/chat/completions", body: b };
  }, req.signal);
}

export async function passthrough(req: Request, token: Token, ip: string, path: "/messages" | "/responses") {
  const body = await req.json().catch(() => null);
  if (!body?.model) return oaiError("缺少 model");
  const sdk = path === "/messages" ? SDK_ANTHROPIC : SDK_RESPONSES;
  const asked = String(body.model);
  const ctx: Ctx = { token, ip, endpoint: "/v1" + path, model: asked, stream: !!body.stream, started: Date.now(), body, host: req.headers.get("x-gw-public-host") ?? undefined, sid: sessionOf(req, body, token.id) };
  const extra: Record<string, string> = {};
  for (const h of ["anthropic-version", "anthropic-beta"]) {
    const v = req.headers.get(h);
    if (v) extra[h] = v;
  }
  const sse = (s: ReadableStream<Uint8Array>) => new Response(s, { headers: { "content-type": "text/event-stream" } });
  // 0.6：上游协议不同就以 chat 为中转转换，Claude Code / 新版 Codex 能用任意渠道的模型
  const inbound = path === "/messages";
  const outStream = (s: ReadableStream<Uint8Array>) => sse(inbound ? chatStreamToAnthropic(s, asked) : chatStreamToResponses(s, asked, body));
  const outJson = (chat: any) => json(inbound ? chatRespToAnthropic(chat, asked) : chatRespToResponses(chat, asked, body));
  return relay(ctx, (r) => {
    if (sdk.includes(r.npm)) return { path, body: { ...body, model: r.upstreamModel }, headers: extra };
    const chat = inbound ? anthropicReqToChat(body, r.upstreamModel) : responsesReqToChat(body, r.upstreamModel);
    if (SDK_ANTHROPIC.includes(r.npm)) {
      return {
        path: "/messages",
        body: chatToAnthropic(chat, r.upstreamModel),
        transform: async (res) => (body.stream && res.body ? outStream(anthropicStreamToChat(res.body, asked, true)) : outJson(anthropicToChat(await res.json(), asked))),
      };
    }
    if (SDK_RESPONSES.includes(r.npm)) {
      return {
        path: "/responses",
        body: chatToResponses(chat, r.upstreamModel),
        transform: async (res) => (body.stream && res.body ? outStream(responsesStreamToChat(res.body, asked, true)) : outJson(responsesToChat(await res.json(), asked))),
      };
    }
    if (!chat.stream && STREAM_ONLY.has(r.ch.provider)) {
      chat.stream = true;
      chat.stream_options = { include_usage: true };
      return { path: "/chat/completions", body: chat, transform: async (res) => outJson(await sseToChat(res, asked)) };
    }
    return {
      path: "/chat/completions",
      body: chat,
      transform: async (res) => {
        const ct = res.headers.get("content-type") ?? "";
        if (res.body && ct.includes("event-stream")) {
          if (body.stream) return outStream(res.body);
          return outJson(await sseToChat(res, asked));
        }
        const j = await res.json();
        if (body.stream) {
          // 上游不给流式时，把整条回复包成一段流
          const one = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { ...(j.choices?.[0]?.message ?? {}), role: undefined }, finish_reason: j.choices?.[0]?.finish_reason ?? "stop" }], usage: j.usage })}\n\ndata: [DONE]\n\n`;
          return outStream(new Response(one).body!);
        }
        return outJson(j);
      },
    };
  }, req.signal);
}

export function channelOK(key: string) {
  return !!channel(key);
}

// 后台“测试”按钮：用该账号直接发一条最短的请求
export async function testChannel(key: string, model?: string) {
  const ch = channel(key);
  if (!ch) throw new Error("没有这个渠道");
  const info = await chInfo(ch, true);
  const ids = Object.keys(info.models);
  if (!ids.length) throw new Error("这个账号没有可用模型");
  const mk = model && info.models[model] ? model : ids.find((k) => (info.models[k].api?.npm ?? SDK_CHAT[0]) !== SDK_RESPONSES[0]) ?? ids[0];
  const m = info.models[mk];
  const r: Route = { ch, modelKey: mk, upstreamModel: m.api?.id ?? mk, npm: m.api?.npm ?? info.npm ?? SDK_CHAT[0], apiUrl: m.api?.url || undefined };
  const started = Date.now();
  const msg = [{ role: "user", content: "只回复两个字：在线" }];
  let res: Response;
  if (SDK_ANTHROPIC.includes(r.npm)) res = await send(r, "/messages", { model: r.upstreamModel, max_tokens: 64, messages: msg }, {}, AbortSignal.timeout(60000));
  else if (SDK_RESPONSES.includes(r.npm)) res = await send(r, "/responses", { model: r.upstreamModel, input: msg[0].content, max_output_tokens: 64 }, {}, AbortSignal.timeout(60000));
  else res = await send(r, "/chat/completions", { model: r.upstreamModel, max_tokens: 64, messages: msg, ...(STREAM_ONLY.has(ch.provider) ? { stream: true } : {}) }, {}, AbortSignal.timeout(60000));
  const ms = Date.now() - started;
  if (!res.ok) {
    const e = await errText(res);
    db.query("UPDATE channels SET last_error = ?, last_error_at = ?, fail_count = fail_count + 1 WHERE key = ?").run(e.slice(0, 300), Date.now(), key);
    return { ok: false, model: mk, ms, error: `HTTP ${res.status}：${e}` };
  }
  const text = await res.text();
  let reply = "";
  try {
    const j = JSON.parse(text);
    reply = j.choices?.[0]?.message?.content ?? j.content?.find?.((b: any) => b.type === "text")?.text ?? j.output_text ?? j.output?.flatMap?.((o: any) => o.content ?? [])?.find?.((c: any) => c.text)?.text ?? "";
  } catch {
    // 有的插件总是回流式
    for (const l of text.split("\n")) {
      if (!l.startsWith("data:")) continue;
      try {
        const o = JSON.parse(l.slice(5));
        reply += o.choices?.[0]?.delta?.content ?? o.delta?.text ?? (o.type === "response.output_text.delta" ? o.delta : "") ?? "";
      } catch {}
    }
  }
  db.query("UPDATE channels SET last_used_at = ?, fail_count = 0, last_error = NULL WHERE key = ?").run(Date.now(), key);
  return { ok: true, model: mk, ms, reply: String(reply).slice(0, 200) };
}
