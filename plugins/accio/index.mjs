// Accio（阿里巴巴 Accio Work）provider plugin for the kai gateway
// (OpenCode 1.x / magpie plugin shape, no npm deps).
//
// Logic re-implemented in JS from ProvidersPlugin/Agent2Providers
// crates/providers/src/providers/accio (AGPL; personal use):
//   endpoints.rs   one gateway phoenix-gw.alibaba.com for both regions; login site
//                  www.accio.com (国际版, GLOBAL) / www.accio-ai.com (国内版, CN)
//   oauth.rs       OAuth code + PKCE S256, client_id accio-work, loopback
//                  /auth/callback-accio, POST /api/oauth/token {code, codeVerifier, clientId, redirectUri}
//   auth.rs        no Authorization header: GET puts accessToken in the query,
//                  POST puts it in the JSON body
//   refresh.rs     POST /api/auth/refresh_token {accessToken, refreshToken}; 5 min
//                  margin; missing expiresAt → 1 h
//   credentials.rs utdid (deviceId) must always be sent (risk-control baseline)
//   models.rs      POST /api/llm/config {token, supportAutoModel} (v2 fallback);
//                  data = provider array → modelList; stable ids for renamed models
//   protocol.rs    OpenAI chat → Gemini-style ADK envelope (contents / system_instruction
//                  string / tools.parameters_json / tool_config string / properties)
//   stream.rs      ADK SSE frames (parts text / thought / function_call, turn_complete,
//                  usage_metadata, error_code) → OpenAI chat.completion.chunk
//   balance.rs     /api/entitlement/quota (usage %) + currentSubscription (积分)
//   No check-in upstream: this plugin has no checkin hook on purpose.

import { createServer } from "node:http"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { platform } from "node:os"

const ID = "accio"
const NAME = "Accio 阿里巴巴"
const BASE = "https://accio-adk.invalid/v1" // virtual: the loader's fetch answers it

const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const gatewayBase = () => env("ACCIO_GATEWAY_BASE", "https://phoenix-gw.alibaba.com")
const appKey = () => env("ACCIO_APP_KEY", "OneChat")
const appVersion = () => env("ACCIO_APP_VERSION", "0.34.4")
const REGIONS = {
  global: { label: "国际版", pkg: "GLOBAL", login: "https://www.accio.com" },
  cn: { label: "国内版", pkg: "CN", login: "https://www.accio-ai.com" },
}
const regionOf = (v) => {
  const s = String(v ?? "").trim().toLowerCase()
  return s === "cn" ? "cn" : "global" // "", global, intl → 国际版
}
const loginBase = (region) => env("ACCIO_LOGIN_BASE", REGIONS[region].login)

const CLIENT_ID = "accio-work"
const CALLBACK_PATH = "/auth/callback-accio"
const UA = "agent2api-accio/3.3.0"
const TIMEOUT = 15_000
const REFRESH_MARGIN = 5 * 60e3
const DEFAULT_TTL = 3600e3
const CATALOG_TTL = 3600e3
const SIGN_IN_TIMEOUT = 10 * 60e3

// [code, name, context, multimodal, efforts, isDefault, placement]
const FALLBACK = [
  ["gemini-3-flash-preview", "Gemini 3 Flash", 1_000_000, true, ["low", "high"], true, "top"],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro", 1_000_000, true, ["low", "high"], false, "top"],
  ["qwen3.6-plus", "Qwen 3.6 Plus", 991_808, false, [], false, "top"],
  ["qwen3-max-2026-01-23", "Qwen 3 Max", 262_144, false, [], false, "top"],
  ["gpt-5.4", "GPT 5.4", 1_050_000, true, ["low", "high"], false, "properties"],
  ["gpt-5.2-1211", "GPT 5.2", 400_000, true, ["low", "high"], false, "properties"],
  ["claude-sonnet-4-6", "Claude Sonnet 4.6", 1_000_000, true, ["low", "medium", "high", "max"], false, "top"],
  ["claude-opus-4-6", "Claude Opus 4.6", 1_000_000, true, ["low", "medium", "high", "max"], false, "top"],
  ["glm-5", "GLM-5", 200_000, false, [], false, "top"],
  ["MiniMax-M2.5", "MiniMax M2.5", 204_800, true, [], false, "properties"],
].map(([code, name, context, multimodal, efforts, isDefault, placement]) => ({ id: code, upstreamKey: code, name, context, multimodal, efforts, isDefault, placement }))
const STABLE_IDS = [
  ["claude-sonnet-4-6", "Claude Sonnet 4.6"],
  ["claude-opus-4-6", "Claude Opus 4.6"],
  ["gemini-3-flash-preview", "Gemini 3 Flash"],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro"],
  ["glm-5", "GLM-5"],
]
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"]

// ── small helpers ──────────────────────────────────────────────────────────

const BJ = 8 * 3600e3
const beijingMidnight = (now = Date.now()) => Math.floor((now + BJ) / 86400e3) * 86400e3 + 86400e3 - BJ
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "")
const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) ? n : null
}
const md5 = (s) => createHash("md5").update(String(s)).digest("hex")
const headerSafe = (v) => !!v && /^[\x20-\x7e]+$/.test(v)

class AccioError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    Object.assign(this, extra)
  }
}

function stripBearer(v) {
  const s = str(v)
  if (/[\x00-\x1f\x7f]/.test(s)) throw new AccioError(400, "Accio 凭证包含非法控制字符")
  return s.replace(/^bearer\s+/i, "").trim()
}
// credentials.rs timestamp: seconds or ms, numeric string, or RFC3339
function timestamp(v) {
  const n = num(v)
  if (n != null && n > 0) return n < 1e11 ? n * 1000 : n
  if (typeof v === "string") {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return 0
}

// ── credentials ────────────────────────────────────────────────────────────

function credsOf(auth) {
  const a = isObj(auth) ? auth : {}
  const m = isObj(a.metadata) ? a.metadata : {}
  const pick = (...keys) => {
    for (const k of keys) {
      const v = str(a[k]) || str(m[k])
      if (v) return v
    }
    return ""
  }
  const access = pick("access", "accessToken", "access_token", "token", "key")
  return {
    region: regionOf(pick("region", "mode", "edition")),
    access,
    refresh: pick("refresh", "refreshToken", "refresh_token"),
    expires: timestamp(a.expires ?? a.expiresAt ?? m.expiresAt),
    userId: pick("userId", "user_id", "uid"),
    email: pick("email"),
    name: pick("nickname", "name"),
    deviceId: pick("deviceId", "device_id"),
    sgcookie: (() => {
      const v = pick("sgcookie", "sgCookie")
      return headerSafe(v) && v.length <= 4096 ? v : ""
    })(),
  }
}
const expiring = (c) => !!c.refresh && c.expires > 0 && c.expires <= Date.now() + REFRESH_MARGIN
function utdid(c) {
  if (headerSafe(c.deviceId)) return c.deviceId
  return `desktop-${md5(c.userId || c.access)}`
}
function displayName(c) {
  return c.name || c.email || (c.userId ? `Accio ${c.userId}` : `Accio ${REGIONS[c.region].label}账号`)
}
function authRecord(c, prev = {}) {
  const name = displayName(c).slice(0, 100)
  return {
    ...prev,
    type: "oauth",
    access: c.access,
    refresh: c.refresh,
    expires: c.expires || 0,
    name,
    accountId: `Accio ${REGIONS[c.region].label} · ${name}`,
    metadata: {
      ...(isObj(prev.metadata) ? prev.metadata : {}),
      region: c.region,
      ...(c.userId ? { userId: c.userId } : {}),
      ...(c.email ? { email: c.email } : {}),
      ...(c.name ? { nickname: c.name } : {}),
      deviceId: c.deviceId || `desktop-${randomUUID().replace(/-/g, "")}`,
      ...(c.sgcookie ? { sgcookie: c.sgcookie } : {}),
    },
  }
}

// ── business API (auth.rs) ─────────────────────────────────────────────────

function apiHeaders(region) {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "Accept-Language": "en",
    "x-language": "en",
    "x-platform": "desktop",
    "x-os": platform(),
    "x-app-version": appVersion(),
    "x-package-region": REGIONS[region].pkg,
  }
}
async function request(method, url, region, body) {
  try {
    return await fetch(url, { method, headers: apiHeaders(region), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT) })
  } catch (e) {
    if (e?.name === "TimeoutError") throw new AccioError(504, "Accio 请求超时，请检查网络后重试")
    throw new AccioError(502, `无法连接 Accio：${e?.message ?? e}`)
  }
}
// HTTP 成功不代表业务成功：先看 success / code / NOT_LOGIN，再读 data（a2p accio/auth.rs）
function redactFields(p, secrets = []) {
  if (!isObj(p)) return p
  for (const k of ["code", "message", "msg"]) {
    if (typeof p[k] !== "string") continue
    let t = p[k]
    for (const sec of secrets) if (sec) t = t.split(sec).join("[已隐藏]")
    p[k] = [...t].filter((ch) => ch >= " " && ch !== "\x7f").slice(0, 300).join("")
  }
  return p
}
async function payloadOf(res, action, secrets = res?.secrets ?? []) {
  const p = redactFields(await res.json().catch(() => null), secrets)
  const code = str(p?.code)
  const message = str(p?.message) || str(p?.msg) || str(p?.errorMessage)
  const businessFailed = p?.success === false || (code && code !== "0" && code !== "200") || message.toUpperCase() === "NOT_LOGIN"
  if (!res.ok || businessFailed) {
    const upstream = Number.parseInt(code, 10)
    const cls = res.ok && Number.isFinite(upstream) && upstream >= 0 && upstream <= 65535 ? upstream : res.status
    const kind = classifyUpstream(cls, `${code} ${message}`)
    const status = kind === "auth" ? 401 : kind === "quota" ? 429 : !res.ok ? res.status : 502
    let detail = `HTTP ${res.status}`
    if (code) detail += `，业务码 ${code}`
    if (message && message !== "0") detail += `，${message}`
    const hint = kind === "auth" ? "，登录授权不可用，请尝试刷新凭证或重新登录" : kind === "quota" ? "，请检查剩余额度或稍后重试" : ""
    throw new AccioError(status, `Accio ${action}失败（${detail}）${hint}`, { code: "accio_upstream", ...(kind === "auth" ? { signIn: "expired" } : {}) })
  }
  if (!isObj(p)) throw new AccioError(502, `Accio ${action}未返回有效 JSON 对象`)
  return p
}
const unwrapData = (p) => (isObj(p?.data) ? p.data : p)
async function getWithToken(region, path, token) {
  const u = new URL(gatewayBase() + path)
  if (token) u.searchParams.set("accessToken", token)
  const res = await request("GET", u.href, region)
  res.secrets = [token]
  return res
}
async function postJson(region, path, body) {
  const res = await request("POST", gatewayBase() + path, region, body)
  res.secrets = ["accessToken", "refreshToken", "token", "code", "codeVerifier"].map((k) => (typeof body?.[k] === "string" ? body[k] : "")).filter(Boolean)
  return res
}

async function fetchProfile(c) {
  return unwrapData(await payloadOf(await getWithToken(c.region, "/api/auth/userinfo", c.access), "用户信息查询"))
}
function applyProfile(c, p) {
  const id = str(p?.id) || str(p?.userId) || str(p?.user_id) || str(p?.uid)
  if (id) c.userId = id
  const name = str(p?.nickname) || str(p?.name) || str(p?.displayName) || str(p?.userName)
  if (name) c.name = name.slice(0, 100)
  const email = str(p?.email) || str(p?.emailAddress)
  if (email) c.email = email.slice(0, 320)
  const dev = str(p?.deviceId) || str(p?.device_id)
  if (dev && !c.deviceId) c.deviceId = dev
}

// ── login (oauth.rs + login.rs) ────────────────────────────────────────────

function page(ok, title, text) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;padding:40px"><h2 style="color:${ok ? "#16a34a" : "#dc2626"}">${title}</h2><p>${text}</p></body>`
}

async function exchangeCode(region, code, verifier, redirectUri) {
  const data = unwrapData(await payloadOf(await postJson(region, "/api/oauth/token", { code, codeVerifier: verifier, clientId: CLIENT_ID, redirectUri }), "授权码换令牌"))
  const access = stripBearer(data.accessToken ?? data.access_token ?? data.token)
  if (!access) throw new AccioError(502, "Accio 换码响应缺少 accessToken")
  const c = {
    region,
    access,
    refresh: stripBearer(data.refreshToken ?? data.refresh_token),
    expires: timestamp(data.expiresAt ?? data.expires_at),
    userId: "",
    email: "",
    name: "",
    deviceId: `desktop-${randomUUID().replace(/-/g, "")}`,
    sgcookie: headerSafe(str(data.sgcookie ?? data.sgCookie)) ? str(data.sgcookie ?? data.sgCookie) : "",
  }
  try {
    applyProfile(c, await fetchProfile(c))
  } catch {} // best-effort, as upstream
  return c
}

async function browserSignIn(region) {
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  const state = randomUUID().replace(/-/g, "")
  let over = false
  let settle
  const done = new Promise((r) => (settle = r))
  const finish = (r) => {
    if (over) return
    over = true
    settle(r)
  }
  let redirect = ""
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const html = (status, body) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
      res.end(body)
    }
    if (url.pathname !== CALLBACK_PATH) return html(404, page(false, "地址不对", "这不是 Accio 的登录回调地址。"))
    if (over) return html(200, page(false, "这次登录已结束", "请回到网关重新发起登录。"))
    const q = url.searchParams
    if (q.get("error")) {
      finish({ type: "failed", error: `授权被拒绝（${q.get("error")}）` })
      return html(200, page(false, "登录未完成", `授权被拒绝（${q.get("error")}）`))
    }
    const code = (q.get("code") ?? "").trim()
    const got = (q.get("state") ?? "").trim()
    if (!code) return html(400, page(false, "回调没有携带授权码", "请重新发起登录。"))
    if (got !== state) return html(400, page(false, "state 不匹配", "回调里的 state 与本次登录不一致，已拒绝。"))
    if (code.length > 8192) return html(400, page(false, "回调参数超长", "已拒绝。"))
    try {
      const c = await exchangeCode(region, code, verifier, redirect)
      const rec = authRecord(c)
      rec.metadata.source = "web"
      finish({ type: "success", ...rec })
      html(200, page(true, "登录成功", `Accio ${REGIONS[region].label}账号 ${rec.name} 已添加，可以关闭此页面。`))
    } catch (e) {
      finish({ type: "failed", error: e?.message ?? String(e) })
      html(200, page(false, "登录未完成", e?.message ?? String(e)))
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  redirect = `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`
  const timer = setTimeout(() => finish({ type: "failed", error: "登录超时（10 分钟内没有完成授权），请重新发起" }), SIGN_IN_TIMEOUT)
  done.then(() => {
    clearTimeout(timer)
    setTimeout(() => server.close(), 3000).unref?.()
  })
  const q = new URLSearchParams({ return_url: redirect, state, code_challenge: challenge, code_challenge_method: "S256", client_id: CLIENT_ID })
  return {
    url: `${loginBase(region)}/login?${q}`,
    method: "auto",
    instructions: `① 打开上面的链接登录 Accio ${REGIONS[region].label}；② 登录后浏览器会跳到一个打不开的 http://127.0.0.1:…/auth/callback-accio?code=… 地址，把地址栏整段复制粘贴回来即可（服务器本机有浏览器时会自动完成）。`,
    callback: () => done,
  }
}

// ── models (models.rs) ─────────────────────────────────────────────────────

function stableId(code, display) {
  const hit = STABLE_IDS.find(([, name]) => name.toLowerCase() === display.toLowerCase())
  return hit ? hit[0] : code
}
function normalizeEntry(e) {
  const code = str(e?.modelCode) || str(e?.modelName)
  const display = str(e?.modelDisplayName) || code
  const proto = str(e?.protocol).toLowerCase()
  return {
    id: stableId(code, display),
    upstreamKey: code,
    name: display,
    context: num(e?.contextWindow) ?? 0,
    multimodal: e?.multimodal === true,
    efforts: (Array.isArray(e?.reasoningEfforts) ? e.reasoningEfforts : []).filter((x) => typeof x === "string"),
    isDefault: e?.isDefault === true,
    placement: proto === "responses" || proto === "openai" ? "properties" : "top",
  }
}
const NON_CHAT = ["VIDEO_GENERATION", "IMAGE_GENERATION", "AUDIO_GENERATION"]
function parseCatalog(p) {
  const root = p?.data ?? p
  const providers = Array.isArray(root) ? root : Array.isArray(root?.providers) ? root.providers : []
  const out = []
  for (const prov of providers) {
    for (const e of Array.isArray(prov?.modelList) ? prov.modelList : []) {
      if (e?.visible === false) continue
      const ops = Array.isArray(e?.supportedOperationList) ? e.supportedOperationList : null
      if (ops && ops.some((o) => NON_CHAT.includes(String(o).toUpperCase()))) continue
      const m = normalizeEntry(e)
      if (!m.id || out.some((x) => x.id.toLowerCase() === m.id.toLowerCase())) continue
      out.push(m)
    }
  }
  return out
}
const modelEntry = (m) => ({
  name: m.name,
  limit: { context: m.context || 128000, output: 0 },
  tool_call: true,
  reasoning: m.efforts.length > 0,
  attachment: m.multimodal,
  modalities: { input: m.multimodal ? ["text", "image"] : ["text"], output: ["text"] },
})

// ── protocol (protocol.rs) ─────────────────────────────────────────────────

function readClientLevel(body) {
  for (const k of ["reasoning_effort", "reasoningEffort", "effort", "reasoning", "thinking"]) {
    const v = body?.[k]
    if (typeof v === "string" && v.trim() && v.trim().length <= 32) return v.trim()
    if (k === "reasoning" && isObj(v) && typeof v.effort === "string" && v.effort.trim()) return v.effort.trim()
  }
  return null
}
const rank = (l) => EFFORT_LEVELS.findIndex((x) => x === String(l).trim().toLowerCase())
function resolveEffort(level, efforts) {
  if (!efforts.length || !level) return null
  const want = rank(level)
  if (want < 0) return null
  let best = null
  for (const e of efforts) {
    const r = rank(e)
    if (r < 0) continue
    const d = Math.abs(r - want)
    if (!best || d < best.d) best = { d, e }
  }
  return best ? best.e : efforts[0]
}

function contentToParts(content, parts) {
  if (typeof content === "string") {
    if (content) parts.push({ text: content })
    return
  }
  if (!Array.isArray(content)) return
  for (const item of content) {
    const t = item?.type
    if (t === "text" || t === "input_text" || t === "output_text") {
      if (typeof item.text === "string" && item.text) parts.push({ text: item.text })
    } else if (t === "image_url" || t === "input_image") {
      const url = String((typeof item.image_url === "string" ? item.image_url : item.image_url?.url) ?? item.url ?? "").trim()
      if (!url) continue
      if (url.startsWith("data:")) {
        const comma = url.indexOf(",")
        const meta = url.slice(5, comma)
        if (comma < 0 || !meta.includes("base64")) continue
        parts.push({ inline_data: { mime_type: meta.split(";")[0] || "image/png", data: url.slice(comma + 1) } })
      } else parts.push({ file_data: { mime_type: "image/png", file_uri: url } })
    }
  }
}

function buildUpstreamBody(body, entry, token, effort) {
  const contents = []
  const system = []
  const push = (role, parts) => {
    if (!parts.length) return
    const last = contents.at(-1)
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    const role = m?.role ?? "user"
    if (role === "system" || role === "developer") {
      const parts = []
      contentToParts(m.content, parts)
      for (const p of parts) if (p.text) system.push(p.text)
    } else if (role === "tool" || role === "function") {
      const content = typeof m.content === "string" ? m.content : m.content == null ? "" : JSON.stringify(m.content)
      push("tool", [{ function_response: { id: str(m.tool_call_id), name: str(m.name), response_json: JSON.stringify({ content, is_error: m.is_error === true }) } }])
    } else if (role === "assistant") {
      const parts = []
      contentToParts(m.content, parts)
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : [])
        parts.push({ function_call: { id: str(call?.id), name: str(call?.function?.name), args_json: typeof call?.function?.arguments === "string" ? call.function.arguments : "{}" } })
      push("model", parts)
    } else {
      const parts = []
      contentToParts(m.content, parts)
      push("user", parts)
    }
  }
  const tools = []
  for (const t of Array.isArray(body?.tools) ? body.tools : []) {
    const f = t?.function ?? t
    const name = str(f?.name)
    if (!name) continue
    tools.push({ name, description: typeof f.description === "string" ? f.description : "", parameters_json: JSON.stringify(f.parameters ?? { type: "object", properties: {} }) })
  }
  const requestId = randomUUID()
  const properties = { normalized_response: "true" }
  const out = {
    model: entry.upstreamKey,
    tenant: "accio-agent",
    iai_tag: "phoenix-desktop",
    empid: "",
    request_id: requestId,
    message_id: `msg-${requestId}`,
    token,
    contents,
    system_instruction: system.join("\n\n"),
  }
  if (tools.length) {
    out.tools = tools
    out.tool_config = JSON.stringify({ functionCallingConfig: { streamFunctionCallArguments: true } })
  }
  if (typeof body?.temperature === "number") out.temperature = body.temperature
  const maxTokens = num(body?.max_tokens ?? body?.max_completion_tokens)
  if (maxTokens && maxTokens > 0) out.max_output_tokens = Math.floor(maxTokens)
  if (typeof body?.top_p === "number") out.top_p = body.top_p
  const stop = typeof body?.stop === "string" ? [body.stop] : Array.isArray(body?.stop) ? body.stop : []
  if (stop.length) out.stop_sequences = stop
  let thinking = false
  if (effort && !/^(off|none)$/i.test(effort)) {
    thinking = true
    out.include_thoughts = true
    if (entry.placement === "properties") properties.reasoning_effort = effort
    else out.reasoning_effort = effort
  }
  out.properties = properties
  return { body: out, requestId, thinking }
}

// ── errors ─────────────────────────────────────────────────────────────────

const QUOTA_HINTS = ["积分", "余额", "额度", "quota", "insufficient", "credit", "exceeded", "limit reached", "rate limit", "too many requests"]
const AUTH_HINTS = ["unauthorized", "not logged in", "not_login", "invalid token", "token expired", "invalid_token"]
function classifyUpstream(status, message) {
  const lower = String(message ?? "").toLowerCase()
  if (status === 401) return "auth"
  if (status === 429) return "quota"
  if (AUTH_HINTS.some((h) => lower.includes(h))) return "auth"
  if (QUOTA_HINTS.some((h) => lower.includes(h))) return "quota"
  return "other"
}
const kindStatus = { quota: 429, auth: 401, other: 502 }
const errorRes = (status, message, type = "upstream_error", extra = {}) =>
  new Response(JSON.stringify({ error: { message, type, ...extra } }), { status, headers: { "content-type": "application/json" } })

// ── ADK stream (stream.rs) ─────────────────────────────────────────────────

const field = (o, camel, snake) => {
  const v = o?.[camel] ?? o?.[snake]
  return v === null ? undefined : v
}
function parseUsage(u) {
  const n = (c, s) => num(field(u, c, s)) ?? 0
  const prompt = n("promptTokenCount", "prompt_token_count")
  const completion = n("candidatesTokenCount", "candidates_token_count")
  const thoughts = n("thoughtsTokenCount", "thoughts_token_count")
  const total = n("totalTokenCount", "total_token_count") || prompt + completion + thoughts
  const cached = n("cachedContentTokenCount", "cached_content_token_count")
  return { prompt_tokens: prompt, completion_tokens: completion + thoughts, total_tokens: total, ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}) }
}
function parsePart(p) {
  const fc = p?.functionCall ?? p?.function_call
  if (fc) {
    const raw = fc.argsJson ?? fc.args_json ?? fc.args
    const args = raw == null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw)
    return { kind: "call", id: str(fc.id), name: str(fc.name), args }
  }
  if (typeof p?.text === "string") return { kind: p.thought === true ? "thought" : "text", text: p.text }
  return { kind: "other" }
}
function parseFrame(data) {
  const t = data.trim()
  if (!t || /^\[done\]$/i.test(t)) return null
  let v
  try {
    v = JSON.parse(t)
  } catch {
    return null
  }
  if (!isObj(v)) return null
  const usage = field(v, "usageMetadata", "usage_metadata")
  return {
    parts: (Array.isArray(v.content?.parts) ? v.content.parts : []).map(parsePart),
    turnComplete: field(v, "turnComplete", "turn_complete") === true,
    finishReason: str(field(v, "finishReason", "finish_reason")),
    usage: isObj(usage) ? parseUsage(usage) : null,
    errorCode: str(field(v, "errorCode", "error_code")),
    errorMessage: str(field(v, "errorMessage", "error_message")),
  }
}
const frameStatus = (f) => {
  const n = Number.parseInt(String(f.errorCode ?? ""), 10)
  return /^\d+$/.test(String(f.errorCode ?? "")) && n <= 65535 ? n : 200
}
const frameIsError = (f) => !!(f.errorCode || f.errorMessage)
const frameText = (f) => `${f.errorCode ? `[${f.errorCode}] ` : ""}${f.errorMessage}`
const frameHasOutput = (f) => f.parts.some((p) => (p.kind === "text" || p.kind === "thought" ? p.text.trim() : p.kind === "call" ? p.name : ""))

class FrameStream {
  constructor(res) {
    this.reader = res.body.getReader()
    this.dec = new TextDecoder()
    this.buf = ""
    this.pending = []
    this.ended = false
    this.status = res.status
    this.contentType = (res.headers.get("content-type") ?? "未提供").slice(0, 128)
    this.bxpunish = res.headers.get("bxpunish") === "1"
    this.bytes = 0
    this.sawEvent = false
  }
  #drain(final) {
    for (;;) {
      const m = /\r?\n\r?\n/.exec(this.buf)
      let block
      if (m) {
        block = this.buf.slice(0, m.index)
        this.buf = this.buf.slice(m.index + m[0].length)
      } else if (final && this.buf.trim()) {
        block = this.buf
        this.buf = ""
      } else break
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
      if (!data.length) continue
      this.sawEvent = true
      const joined = data.join("\n")
      if (/^\[done\]$/i.test(joined.trim())) {
        this.ended = true
        return
      }
      const f = parseFrame(joined)
      if (f) {
        this.pending.push(f)
        if (f.turnComplete || frameIsError(f)) {
          this.ended = true
          return
        }
      }
    }
  }
  async next() {
    for (;;) {
      if (this.pending.length) return this.pending.shift()
      if (this.ended) {
        this.reader.cancel().catch(() => {})
        return null
      }
      let r
      try {
        r = await this.reader.read()
      } catch (e) {
        this.ended = true
        throw new AccioError(502, `Accio 上游流式传输中断：${e?.message ?? e}`)
      }
      if (r.done) {
        this.buf += this.dec.decode()
        this.#drain(true)
        this.ended = true
        continue
      }
      this.bytes += r.value.length
      this.buf += this.dec.decode(r.value, { stream: true })
      this.#drain(false)
    }
  }
  noOutputError() {
    if (this.bytes === 0 || this.sawEvent) return new AccioError(502, "Accio 上游返回空响应（没有有效正文、思考或工具调用）")
    const mime = this.contentType.split(";")[0].trim().toLowerCase()
    const hint = this.bxpunish ? "；上游返回风控拦截页（bxpunish: 1）" : mime === "text/html" || mime === "application/xhtml+xml" ? "；上游返回 HTML 页面" : ""
    return new AccioError(502, `Accio 上游未返回 SSE 数据帧（HTTP ${this.status}，Content-Type: ${this.contentType}，已接收 ${this.bytes} 字节）${hint}`)
  }
}

const FINISH = (raw) => {
  const s = String(raw ?? "").toLowerCase()
  if (["", "stop", "end_turn", "complete"].includes(s)) return "stop"
  if (s === "max_tokens" || s === "length") return "length"
  if (["tool_calls", "tool_use", "function_call"].includes(s)) return "tool_calls"
  if (["content_filter", "safety", "blocked"].includes(s)) return "content_filter"
  return "stop"
}
const isJson = (s) => {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

class Translator {
  constructor(model) {
    this.id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
    this.created = Math.floor(Date.now() / 1000)
    this.model = model
    this.tools = []
    this.roleSent = false
    this.usage = null
    this.finish = null
    this.content = ""
    this.reasoning = ""
    this.sawTool = false
  }
  #accumulate(id, name, args) {
    const last = this.tools.at(-1)
    const canExtend =
      !!last &&
      !(id && last.id && id !== last.id) &&
      !(name && last.name && name !== last.name) &&
      !(last.args && isJson(last.args) && args && isJson(args))
    if (canExtend) {
      if (!last.id && id) last.id = id
      if (!last.name && name) last.name = name
      last.args += args
      return this.tools.length - 1
    }
    this.tools.push({ id, name, args, announced: false })
    return this.tools.length - 1
  }
  consume(f) {
    const out = []
    if (f.usage) this.usage = f.usage
    if (f.finishReason) this.finish = FINISH(f.finishReason)
    for (const p of f.parts) {
      if (p.kind === "text" && p.text) {
        this.content += p.text
        out.push({ content: p.text })
      } else if (p.kind === "thought" && p.text) {
        this.reasoning += p.text
        out.push({ reasoning: p.text })
      } else if (p.kind === "call") {
        const i = this.#accumulate(p.id, p.name, p.args)
        const e = this.tools[i]
        const announce = !e.announced
        if (announce && !e.name.trim()) continue
        e.announced = true
        if (announce || p.args) {
          this.sawTool = true
          out.push({ tool: { index: i, ...(announce && e.id ? { id: e.id } : {}), ...(announce ? { name: e.name } : {}), arguments: announce ? e.args : p.args } })
        }
      }
    }
    return out
  }
  hasOutput() {
    return !!(this.content.trim() || this.reasoning.trim() || this.tools.some((t) => t.name.trim()))
  }
  finalFinish() {
    if (this.sawTool && (!this.finish || this.finish === "stop")) return "tool_calls"
    return this.finish ?? "stop"
  }
  finalTools() {
    return this.tools
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => t.name)
      .map(({ t, i }) => ({ index: i, id: t.id || `call_${i}`, type: "function", function: { name: t.name, arguments: t.args || "{}" } }))
  }
  chunk(delta, finish = null) {
    return `data: ${JSON.stringify({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  }
  frames(deltas) {
    let s = ""
    if (deltas.length && !this.roleSent) {
      this.roleSent = true
      s += this.chunk({ role: "assistant", content: "" })
    }
    for (const d of deltas) {
      if (d.content != null) s += this.chunk({ content: d.content })
      else if (d.reasoning != null) s += this.chunk({ reasoning_content: d.reasoning })
      else if (d.tool) {
        const fn = {}
        if (d.tool.name != null) fn.name = d.tool.name
        if (d.tool.arguments != null) fn.arguments = d.tool.arguments
        const call = { index: d.tool.index, ...(d.tool.id ? { id: d.tool.id, type: "function" } : {}), function: fn }
        s += this.chunk({ tool_calls: [call] })
      }
    }
    return s
  }
  usageFrame() {
    return this.usage ? `data: ${JSON.stringify({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [], usage: this.usage })}\n\n` : ""
  }
  tail() {
    return this.chunk({}, this.finalFinish()) + this.usageFrame() + "data: [DONE]\n\n"
  }
  failure(message) {
    return this.usageFrame() + `data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n` + "data: [DONE]\n\n"
  }
  completion() {
    const message = { role: "assistant", content: this.content || null }
    if (this.reasoning) message.reasoning_content = this.reasoning
    const tools = this.finalTools()
    if (tools.length) message.tool_calls = tools
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, message, finish_reason: this.finalFinish() }],
      ...(this.usage ? { usage: this.usage } : {}),
    }
  }
}

// ── the plugin ─────────────────────────────────────────────────────────────

const REGION_PROMPT = {
  type: "select",
  key: "region",
  message: "地区（国际版 accio.com / 国内版 accio-ai.com）",
  options: [
    { value: "global", label: "国际版（www.accio.com）" },
    { value: "cn", label: "国内版（www.accio-ai.com）" },
  ],
}

export async function AccioAuthPlugin(input = {}) {
  const client = input.client
  const catalogs = { global: null, cn: null } // {at, models}
  const flights = new Map()

  async function save(next) {
    try {
      await client?.auth?.set?.({ path: { id: ID }, body: next })
    } catch {}
  }
  // refresh.rs ensure_fresh: 5 min margin; force after a 401
  async function fresh(getAuth, force = false) {
    const a = await getAuth()
    const c = credsOf(a)
    if (!c.access) throw new AccioError(401, "Accio 账号缺少 accessToken，请重新登录", { signIn: "expired" })
    if (!force && !expiring(c)) return c
    if (!c.refresh) {
      if (force) throw new AccioError(401, "Accio 凭证已失效，且账号没有 refreshToken，无法续期，请重新登录或粘贴完整凭证", { signIn: "expired" })
      return c
    }
    const fk = `${md5(c.access)}:${md5(c.refresh)}`
    let p = flights.get(fk)
    if (!p) {
      p = (async () => {
        const data = unwrapData(await payloadOf(await postJson(c.region, "/api/auth/refresh_token", { accessToken: c.access, refreshToken: c.refresh }), "凭证续期"))
        const token = stripBearer(data.accessToken ?? data.access_token ?? data.token)
        if (!token) throw new AccioError(502, "Accio 续期响应缺少 accessToken，旧凭证未被覆盖")
        const next = {
          ...a,
          type: "oauth",
          access: token,
          refresh: stripBearer(data.refreshToken ?? data.refresh_token) || c.refresh,
          expires: timestamp(data.expiresAt ?? data.expires_at) || Date.now() + DEFAULT_TTL,
        }
        const sg = str(data.sgcookie ?? data.sgCookie)
        if (headerSafe(sg) && sg.length <= 4096) next.metadata = { ...(isObj(a.metadata) ? a.metadata : {}), sgcookie: sg }
        await save(next)
        return credsOf(next)
      })().finally(() => setTimeout(() => flights.delete(fk), 5000))
      flights.set(fk, p)
    }
    return p
  }
  // 在途请求被拒时，别的请求可能已完成续期：凭证已变就直接用新的，不再消耗旧 refreshToken
  async function afterRejection(getAuth, rejected) {
    const cur = credsOf(await getAuth())
    if (cur.access && (cur.access !== rejected.access || cur.refresh !== rejected.refresh || cur.expires > rejected.expires)) return cur
    return fresh(getAuth, true)
  }
  async function withCreds(getAuth, fn) {
    let c = await fresh(getAuth)
    try {
      return await fn(c)
    } catch (e) {
      if (e?.status !== 401 || !c.refresh) throw e
      c = await afterRejection(getAuth, c)
      return fn(c)
    }
  }

  async function loadCatalog(c, force = false) {
    const cur = catalogs[c.region]
    if (!force && cur && Date.now() - cur.at < CATALOG_TTL) return cur.models
    let last = "上游目录里没有可见模型"
    for (const path of ["/api/llm/config", "/api/llm/config/v2"]) {
      let res
      try {
        res = await postJson(c.region, path, { token: c.access, supportAutoModel: true })
      } catch (e) {
        last = `目录请求失败：${e.message}`
        continue
      }
      if (res.status === 401) throw new AccioError(401, `Accio 目录返回 HTTP ${res.status}（凭证可能已失效，请重新登录）`, { signIn: "expired" })
      if (!res.ok) {
        last = `上游返回 HTTP ${res.status}（请稍后重试）`
        continue
      }
      const p = await res.json().catch(() => null)
      const models = isObj(p) ? parseCatalog(p) : []
      if (!models.length) continue
      catalogs[c.region] = { at: Date.now(), models }
      return models
    }
    throw new AccioError(502, `Accio ${REGIONS[c.region].label}模型目录刷新失败：${last}`)
  }
  function resolveModel(name, region) {
    const want = String(name ?? "").trim().replace(/^accio\//, "").toLowerCase()
    if (!want) return null
    const lists = [catalogs[region]?.models ?? [], catalogs.global?.models ?? [], catalogs.cn?.models ?? [], FALLBACK]
    for (const list of lists) {
      const hit = list.find((m) => [m.id, m.name, m.upstreamKey].some((v) => String(v).toLowerCase() === want))
      if (hit) return hit
    }
    return null
  }

  async function chat(getAuth, body, signal) {
    if (!isObj(body)) return errorRes(400, "请求体不是 JSON 对象", "invalid_request_error")
    let c
    try {
      c = await fresh(getAuth)
    } catch (e) {
      return errorRes(e?.status ?? 401, e?.message ?? String(e), "auth_error")
    }
    let entry = resolveModel(body.model, c.region)
    if (!entry && !catalogs[c.region]) {
      try {
        await loadCatalog(c)
      } catch {}
      entry = resolveModel(body.model, c.region)
    }
    if (!entry) return errorRes(400, `模型不存在：${body.model}。Accio 可用模型见 GET /v1/models`, "invalid_request_error", { code: "model_not_found" })
    const effort = resolveEffort(readClientLevel(body), entry.efforts)
    const model = String(body.model)
    for (let attempt = 0; ; attempt++) {
      const built = buildUpstreamBody(body, entry, c.access, effort)
      const headers = {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "User-Agent": UA,
        "x-language": "en",
        "x-app-version": appVersion(),
        "x-package-region": REGIONS[c.region].pkg,
        appKey: appKey(),
        utdid: utdid(c),
        ...(c.sgcookie ? { sgcookie: c.sgcookie } : {}),
        version: appVersion(),
      }
      let res
      try {
        res = await fetch(`${gatewayBase()}/api/adk/llm/generateContent?sg_k=${md5(built.requestId)}`, { method: "POST", headers, body: JSON.stringify(built.body), signal })
      } catch (e) {
        if (e?.name === "AbortError") throw e
        return errorRes(502, `Accio 上游请求失败：${e?.message ?? e}`)
      }
      let failure = null
      let source = null
      let head = []
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        const kind = classifyUpstream(res.status, text)
        failure = { kind, status: kindStatus[kind], message: `上游返回 ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}` }
      } else {
        // 首帧预读：错误帧在下发任何字节前转成带状态码的错误（网关可换号重试）
        source = new FrameStream(res)
        try {
          for (;;) {
            const f = await source.next()
            if (!f) {
              const e = source.noOutputError()
              failure = { kind: "other", status: e.status, message: e.message }
              break
            }
            if (frameIsError(f)) {
              const kind = classifyUpstream(frameStatus(f), frameText(f))
              failure = { kind, status: kindStatus[kind], message: `Accio 上游错误：${frameText(f)}` }
              break
            }
            if (frameHasOutput(f)) {
              head.push(f)
              break
            }
            const calls = f.parts.filter((p) => p.kind === "call")
            if (f.usage || calls.length) head.push({ ...f, parts: calls, turnComplete: false })
            if (f.turnComplete) {
              const e = source.noOutputError()
              failure = { kind: "other", status: e.status, message: e.message }
              if (head.some((h) => h.parts.length)) failure = null // a tool call without text is output
              break
            }
          }
        } catch (e) {
          failure = { kind: "other", status: e?.status ?? 502, message: e?.message ?? String(e) }
        }
      }
      if (failure?.kind === "auth" && attempt === 0 && c.refresh) {
        try {
          c = await afterRejection(getAuth, c)
          continue
        } catch (e) {
          return errorRes(401, e?.message ?? String(e), "auth_error")
        }
      }
      if (failure) return errorRes(failure.status, failure.message, failure.kind === "quota" ? "insufficient_quota" : failure.kind === "auth" ? "auth_error" : "upstream_error")
      const tr = new Translator(model)
      if (!body.stream) {
        try {
          for (const f of head) tr.consume(f)
          if (!source.ended || source.pending.length)
            for (;;) {
              const f = await source.next()
              if (!f) break
              if (frameIsError(f)) {
                const kind = classifyUpstream(frameStatus(f), frameText(f))
                return errorRes(kindStatus[kind], `Accio 上游错误：${frameText(f)}`)
              }
              tr.consume(f)
              if (f.turnComplete) break
            }
        } catch (e) {
          return errorRes(e?.status ?? 502, e?.message ?? String(e))
        }
        if (!tr.hasOutput()) return errorRes(502, source.noOutputError().message)
        return new Response(JSON.stringify(tr.completion()), { status: 200, headers: { "content-type": "application/json" } })
      }
      const enc = new TextEncoder()
      const stream = new ReadableStream({
        async start(ctl) {
          try {
            let done = false
            for (const f of head) {
              const s = tr.frames(tr.consume(f))
              if (s) ctl.enqueue(enc.encode(s))
              if (f.turnComplete) done = true
            }
            while (!done) {
              const f = await source.next()
              if (!f) break
              if (frameIsError(f)) {
                if (f.usage) tr.consume({ ...f, parts: [] })
                ctl.enqueue(enc.encode(tr.failure(`Accio 上游错误：${frameText(f)}`)))
                ctl.close()
                return
              }
              const s = tr.frames(tr.consume(f))
              if (s) ctl.enqueue(enc.encode(s))
              if (f.turnComplete) done = true
            }
            ctl.enqueue(enc.encode(tr.hasOutput() ? tr.tail() : tr.failure(source.noOutputError().message)))
          } catch (e) {
            ctl.enqueue(enc.encode(tr.failure(e?.message ?? String(e))))
          }
          ctl.close()
        },
        cancel() {
          source.reader.cancel().catch(() => {})
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
    }
  }

  return {
    auth: {
      provider: ID,
      methods: [
        {
          type: "oauth",
          label: "网页登录（OAuth + PKCE；登录后把 127.0.0.1 回调地址粘贴回来）",
          prompts: [REGION_PROMPT],
          authorize: async (inputs = {}) => {
            try {
              return await browserSignIn(regionOf(inputs.region))
            } catch (e) {
              return { type: "failed", error: `无法开启本机回调端口：${e?.message ?? e}` }
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴登录凭据（accessToken / refreshToken）",
          prompts: [
            REGION_PROMPT,
            { type: "password", key: "accessToken", message: "accessToken（必填）", placeholder: "Accio accessToken" },
            { type: "password", key: "refreshToken", message: "refreshToken（选填，填了才能自动续期）", placeholder: "Accio refreshToken", required: false },
          ],
          authorize: async (inputs = {}) => {
            let c
            try {
              let raw = String(inputs.accessToken ?? inputs.key ?? "").trim()
              let extra = {}
              if (raw.startsWith("{")) {
                try {
                  extra = JSON.parse(raw)
                } catch {}
              }
              c = credsOf({ ...extra, ...(extra.accessToken || extra.access ? {} : { accessToken: raw }), ...(inputs.refreshToken ? { refreshToken: inputs.refreshToken } : {}), region: inputs.region ?? extra.mode ?? extra.region })
              c.access = stripBearer(c.access)
              c.refresh = stripBearer(c.refresh)
              if (!c.access) return { type: "failed", error: "缺少 Accio accessToken" }
              try {
                applyProfile(c, await fetchProfile(c))
              } catch (e) {
                if (e?.status === 401) return { type: "failed", error: e.message }
              }
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const rec = authRecord(c)
            rec.metadata.source = "manual"
            return {
              url: "",
              method: "auto",
              instructions: `已添加 Accio ${REGIONS[c.region].label}账号：${rec.name}${c.refresh ? "" : "（没有 refreshToken，令牌过期后需重新登录）"}`,
              callback: async () => ({ type: "success", ...rec }),
            }
          },
        },
      ],
      async loader(getAuth) {
        if (!credsOf(await getAuth()).access) return {}
        return {
          baseURL: BASE,
          apiKey: "accio-oauth",
          async fetch(reqInput, init = {}) {
            const request = reqInput instanceof Request ? new Request(reqInput, init) : null
            const url = new URL(request ? request.url : String(reqInput))
            const method = request ? request.method : init.method ?? "GET"
            if (!url.pathname.endsWith("/chat/completions") || method !== "POST") return errorRes(404, "Accio 渠道只提供 chat/completions", "not_found")
            let body
            try {
              body = JSON.parse(request ? await request.text() : typeof init.body === "string" ? init.body : await new Response(init.body).text())
            } catch {
              return errorRes(400, "请求不是 JSON", "invalid_request_error")
            }
            return chat(getAuth, body, request ? request.signal : init.signal)
          },
        }
      },
      // balance.rs: usage % window + 积分 from the subscription
      async usage(getAuth) {
        try {
          const { quota, sub, c } = await withCreds(getAuth, async (c) => {
            const qres = await getWithToken(c.region, "/api/entitlement/quota", c.access)
            const quota = unwrapData(await payloadOf(qres, "额度查询"))
            let sub = null
            try {
              const sres = await getWithToken(c.region, "/api/entitlement/currentSubscription", c.access)
              sub = unwrapData(await payloadOf(sres, "订阅查询"))
            } catch (e) {
              // 免费账号可以没有订阅；鉴权失败仍要触发续期重试
              if (e?.status === 401) throw e
            }
            return { quota, sub, c }
          })
          const used = num(quota?.usagePercent ?? quota?.usage_percent)
          if (used == null || !Number.isFinite(used) || used < 0 || used > 100) throw new AccioError(502, "Accio 额度查询未返回有效用量，无法确认剩余额度")
          const countdown = num(quota?.refreshCountdownSeconds ?? quota?.refresh_countdown_seconds)
          const windows = [
            {
              name: "额度用量",
              amount: Math.round(used * 10) / 10,
              limit: 100,
              unit: "%",
              display: `已用 ${Math.round(used * 10) / 10}%，剩 ${Math.round((100 - used) * 10) / 10}%`,
              ...(countdown && countdown > 0 ? { resetsAt: Date.now() + countdown * 1000 } : {}),
            },
          ]
          const remain = num(sub?.remainQuota ?? sub?.remain ?? sub?.remaining ?? sub?.leftQuota)
          const total = num(sub?.totalQuota ?? sub?.total ?? sub?.quota)
          if (remain != null && remain >= 0) {
            windows.push(
              total && total > 0
                ? { name: "积分", amount: Math.max(0, total - remain), limit: total, unit: "积分", aside: true, display: `${remain} / ${total} 积分` }
                : { name: "积分", balance: remain, unit: "积分", aside: true, display: `${remain} 积分` },
            )
          }
          const plan = str(sub?.planName) || str(sub?.plan_name) || str(sub?.productName) || str(sub?.name)
          const a = await getAuth()
          return {
            plan: plan ? `${NAME} · ${plan}` : `${NAME}（${REGIONS[c.region].label}）`,
            user: a?.name || c.email || c.userId,
            windows,
          }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      // no checkin: Accio has no check-in activity upstream (mod.rs)
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      const models = Object.fromEntries(FALLBACK.map((m) => [m.id, modelEntry(m)]))
      config.provider[ID] = { name: NAME, npm: "@ai-sdk/openai-compatible", api: BASE, ...was, models: { ...models, ...(was.models ?? {}) } }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        if (!credsOf(auth).access) return p.models
        const list = await withCreds(async () => auth, (c) => loadCatalog(c, true))
        return Object.fromEntries(list.map((m) => [m.id, modelEntry(m)]))
      },
    },
  }
}

export const _internal = { ID, NAME, BASE, beijingMidnight, credsOf, parseCatalog, parseFrame, buildUpstreamBody, resolveEffort, readClientLevel, Translator, classifyUpstream, utdid }
