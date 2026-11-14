// LobsterAI（网易有道「有道龙虾」）provider plugin for the kai gateway
// (OpenCode 1.x / magpie plugin shape, no npm deps).
//
// Logic re-implemented in JS from ProvidersPlugin/Agent2Providers
// crates/providers/src/providers/lobsterai (AGPL; personal use):
//   endpoints.rs   portal lobsterai.youdao.com / API lobsterai-server.youdao.com
//   oauth.rs       browser login → 127.0.0.1 loopback /auth/callback?code&state →
//                  POST /api/auth/exchange {authCode, firstKeyfrom, latestKeyfrom, uuid, version}
//                  (no Authorization); refresh POST /api/auth/refresh with the same
//                  identity fields + refreshToken; envelope code 0 + data null = expired
//   credentials.rs uuid + firstKeyfrom + latestKeyfrom are issued only at login and
//                  must be echoed on every refresh; latestKeyfrom is never updated
//   version.rs     X-LobsterAI-Client-Version from the update API (data.value.version),
//                  cached 12 h, fallback 2026.9.4
//   chat.rs        OpenAI-compatible SSE-only chat: developer→system, drop empty/none
//                  tool_choice, drop prompt_cache_key, resolve model aliases
//   models.rs      GET /api/models/available?<keyfrom query>, data is an array
//   usage.rs       GET /api/user/profile-summary (积分), not /api/user/quota
//   checkin.rs     slot → context (claimedToday + check_in action) → POST check_in
//                  with a uuid4 idempotencyKey
//   errors.rs      402 / 积分不足 → quota; 40100/40101 → session dead

import { createServer } from "node:http"
import { randomUUID } from "node:crypto"

const ID = "lobsterai"
const NAME = "有道龙虾 LobsterAI"

const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const apiBase = () => env("LOBSTERAI_API_BASE", "https://lobsterai-server.youdao.com")
const portalBase = () => env("LOBSTERAI_PORTAL_BASE", "https://lobsterai.youdao.com")
const versionUrl = () => env("LOBSTERAI_VERSION_URL", "https://api-overmind.youdao.com/openapi/get/luna/hardware/lobsterai/prod/update")

const FALLBACK_VERSION = "2026.9.4"
const UA = "LobsterAI/0.1.0" // fixed on purpose (endpoints.rs)
const CAPABILITIES = "kimi-k3-agentic-v1,thinking-level-control-v1"
const CALLBACK_PATH = "/auth/callback"
const TIMEOUT = 30_000
const VERSION_TTL = 12 * 3600e3
const SIGN_IN_TIMEOUT = 10 * 60e3
const REFRESH_WINDOW = 3600e3

const FALLBACK_MODELS = [
  "deepseek-v4-flash", "deepseek-v4-pro", "MiniMax-M3", "MiniMax-M2.7", "qwen3.7-max", "qwen3.7-plus",
  "qwen3.6-plus", "qwen3.5-plus-2026-04-20", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6",
  "kimi-k2.5", "doubao-seed-2-1-pro-260628", "doubao-seed-2-1-turbo-260628",
  "doubao-seed-2-0-code-preview-260215", "glm-5.2", "glm-5.1", "glm-5v-turbo", "glm-5",
]
const ALIASES = {
  "deepseek-v4.1-flash": "deepseek-flash",
  "glm-5.3-flash": "glm-5.3-flash",
  "glm-5.3": "glm-5.3",
  "qwen3.8-max": "qwen3.8-max",
  "qwen3.8-flash-next": "qwen3.8-flash",
  "kimi-k2.7-code": "kimi-k2.7-code",
}

// ── small helpers ──────────────────────────────────────────────────────────

const BJ = 8 * 3600e3
const pad = (n) => String(n).padStart(2, "0")
function beijingDay(now = Date.now()) {
  const d = new Date(now + BJ)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
const beijingMidnight = (now = Date.now()) => Math.floor((now + BJ) / 86400e3) * 86400e3 + 86400e3 - BJ
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : "")
const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) ? n : null
}
const amountText = (n) => (Math.round(n * 100) / 100).toString()

class LobsterError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    Object.assign(this, extra)
  }
}

// ── client version (version.rs) ────────────────────────────────────────────

let versionCache = null // {value, at}
async function clientVersion() {
  if (versionCache && Date.now() - versionCache.at < VERSION_TTL) return versionCache.value || FALLBACK_VERSION
  let value = ""
  try {
    const res = await fetch(versionUrl(), { headers: { accept: "application/json", "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT) })
    if (res.ok) {
      const p = await res.json().catch(() => null)
      const v = p?.data?.value?.version
      value = typeof v === "string" ? v.trim() : v != null ? String(v) : ""
    }
  } catch {}
  versionCache = { value, at: Date.now() }
  return value || FALLBACK_VERSION
}
const versionNow = () => versionCache?.value || FALLBACK_VERSION

// ── credentials (credentials.rs) ───────────────────────────────────────────

function jwtExpMs(token) {
  try {
    const part = String(token).split(".")[1]
    if (!part) return 0
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"))
    const exp = Number(claims?.exp)
    return Number.isFinite(exp) && exp > 0 ? Math.floor(exp * 1000) : 0
  } catch {
    return 0
  }
}
const expiresAtFrom = (now, expiresIn, access) => (expiresIn > 0 ? now + expiresIn * 1000 : jwtExpMs(access))

// reads both the gateway's stored oauth shape {access, refresh, expires, metadata}
// and an imported Agent2Providers record {accessToken, refreshToken, uuid, …}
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
  const access = pick("access", "accessToken", "access_token", "key")
  let expires = num(a.expires) ?? num(a.expiresAt) ?? num(m.expiresAt) ?? 0
  if (expires > 0 && expires < 1e11) expires *= 1000
  if (!expires && access) expires = jwtExpMs(access)
  return {
    access,
    refresh: pick("refresh", "refreshToken", "refresh_token"),
    expires,
    uuid: pick("uuid", "UUID"),
    firstKeyfrom: pick("firstKeyfrom", "first_keyfrom"),
    latestKeyfrom: pick("latestKeyfrom", "latest_keyfrom"),
    uid: pick("uid", "userId", "user_id"),
    userId: pick("userId", "user_id"),
    name: pick("name", "nickname"),
  }
}
const canRefresh = (c) => !!(c.refresh && c.firstKeyfrom && c.latestKeyfrom)
const expiring = (c) => c.expires > 0 && c.expires - REFRESH_WINDOW <= Date.now()

// keyfrom fields, sorted by key (credentials.rs keyfrom_fields)
function keyfromFields(c, version) {
  const f = { firstKeyfrom: c.firstKeyfrom, latestKeyfrom: c.latestKeyfrom, version }
  if (c.uuid) f.uuid = c.uuid
  if (c.userId) f.userId = c.userId
  return Object.fromEntries(Object.entries(f).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

// the auth record the gateway stores for an account
function authRecord(bundle, ids, prev = {}) {
  const meta = {
    ...(isObj(prev.metadata) ? prev.metadata : {}),
    uuid: ids.uuid,
    firstKeyfrom: ids.firstKeyfrom,
    latestKeyfrom: ids.latestKeyfrom,
    ...(ids.uid ? { uid: ids.uid } : {}),
    ...(ids.userId ? { userId: ids.userId } : {}),
    ...(ids.name ? { name: ids.name } : {}),
  }
  const name = ids.name || ids.userId || ids.uid || "LobsterAI 账号"
  return {
    ...prev,
    type: "oauth",
    access: bundle.access,
    refresh: bundle.refresh,
    expires: bundle.expires,
    accountId: `龙虾 · ${name}`,
    name,
    metadata: meta,
  }
}

// ── envelope + anonymous POST (oauth.rs) ───────────────────────────────────

function unwrapEnvelope(p, what) {
  const code = num(p?.code) ?? -1
  const msg = str(p?.msg) || str(p?.message)
  if (code !== 0) {
    const dead = code === 40100 || code === 40101
    throw new LobsterError(dead ? 401 : 502, `LobsterAI ${what}失败：${msg || `code=${code}`}`, dead ? { signIn: "expired" } : {})
  }
  if (p?.data === null || p?.data === undefined) throw new LobsterError(401, `LobsterAI ${what}未返回数据（登录态可能已失效），请重新登录`, { signIn: "expired" })
  return p.data
}

function parseBundle(data) {
  const access = str(data?.accessToken) || str(data?.access_token)
  if (!access) throw new LobsterError(502, "LobsterAI 换码响应缺少 accessToken")
  const user = isObj(data?.user) ? data.user : {}
  const expiresIn = num(data?.expiresIn) ?? 0
  return {
    access,
    refresh: str(data?.refreshToken) || str(data?.refresh_token),
    expiresIn: expiresIn > 0 ? expiresIn : 0,
    uid: str(user.id) || str(user.yid),
    userId: str(user.userId),
    nickname: str(user.nickname),
  }
}

async function postAnonymous(path, body, what) {
  let res
  try {
    res = await fetch(apiBase() + path, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
    })
  } catch (e) {
    throw new LobsterError(502, `LobsterAI ${what}请求失败：${e?.message ?? e}`)
  }
  const p = await res.json().catch(() => null)
  if (res.status === 401 || res.status === 403) throw new LobsterError(401, `LobsterAI ${what}被拒（HTTP ${res.status}），请重新登录`, { signIn: "expired" })
  if (!res.ok) throw new LobsterError(res.status, `LobsterAI ${what}返回 HTTP ${res.status}`)
  if (!isObj(p)) throw new LobsterError(502, `LobsterAI ${what}响应不是 JSON`)
  return p
}

async function exchange(code) {
  const version = await clientVersion()
  const keyfrom = String(Date.now())
  const uuid = randomUUID()
  const data = unwrapEnvelope(await postAnonymous("/api/auth/exchange", { authCode: code, firstKeyfrom: keyfrom, latestKeyfrom: keyfrom, uuid, version }, "换码"), "换码")
  const b = parseBundle(data)
  return authRecord(
    { access: b.access, refresh: b.refresh, expires: expiresAtFrom(Date.now(), b.expiresIn, b.access) },
    { uuid, firstKeyfrom: keyfrom, latestKeyfrom: keyfrom, uid: b.uid, userId: b.userId, name: b.nickname },
  )
}

async function refreshTokens(c) {
  if (!canRefresh(c)) throw new LobsterError(401, "LobsterAI 账号缺少续期所需的 refreshToken / uuid / keyfrom，请重新网页登录", { signIn: "expired" })
  const version = await clientVersion()
  const body = { ...keyfromFields(c, version), refreshToken: c.refresh }
  const b = parseBundle(unwrapEnvelope(await postAnonymous("/api/auth/refresh", body, "续期"), "续期"))
  return { access: b.access, refresh: b.refresh || c.refresh, expires: expiresAtFrom(Date.now(), b.expiresIn, b.access) }
}

// ── the plugin ─────────────────────────────────────────────────────────────

function signedPage(ok, title, text) {
  const color = ok ? "#16a34a" : "#dc2626"
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;padding:40px"><h2 style="color:${color}">${title}</h2><p>${text}</p></body>`
}

// 浏览器登录：本机起一个 127.0.0.1 回调，门户 302 回来带 code + state
async function browserSignIn() {
  const state = randomUUID().replace(/-/g, "")
  let over = false
  let settle
  const done = new Promise((r) => (settle = r))
  const finish = (r) => {
    if (over) return
    over = true
    settle(r)
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const html = (status, body) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" })
      res.end(body)
    }
    if (url.pathname !== CALLBACK_PATH) return html(404, signedPage(false, "地址不对", "这不是 LobsterAI 的登录回调地址。"))
    if (over) return html(200, signedPage(false, "这次登录已结束", "请回到网关重新发起登录。"))
    const q = url.searchParams
    if (q.get("error")) {
      const msg = q.get("error_description") || q.get("error")
      finish({ type: "failed", error: `授权被拒绝：${msg}` })
      return html(200, signedPage(false, "登录未完成", msg))
    }
    const code = (q.get("code") ?? "").trim()
    if (!code) return html(400, signedPage(false, "回调里没有授权码", "请重新发起登录。"))
    if ((q.get("state") ?? "") !== state) return html(400, signedPage(false, "state 不匹配", "这个回调不属于本次登录，已拒绝。"))
    try {
      const rec = await exchange(code)
      finish({ type: "success", ...rec })
      html(200, signedPage(true, "登录成功", `LobsterAI 账号 ${rec.name} 已添加，可以关闭此页面。`))
    } catch (e) {
      finish({ type: "failed", error: e?.message ?? String(e) })
      html(200, signedPage(false, "登录未完成", e?.message ?? String(e)))
    }
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const redirect = `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`
  const timer = setTimeout(() => finish({ type: "failed", error: "登录超时（10 分钟内没有完成授权），请重新发起" }), SIGN_IN_TIMEOUT)
  done.then(() => {
    clearTimeout(timer)
    setTimeout(() => server.close(), 3000).unref?.()
  })
  clientVersion().catch(() => {}) // warm the version cache for the exchange
  const url = `${portalBase()}/portal#/login?source=electron&redirect_uri=${encodeURIComponent(redirect)}&state=${encodeURIComponent(state)}`
  return {
    url,
    method: "auto",
    instructions:
      "① 打开上面的链接，用手机号或微信登录有道龙虾；② 登录后浏览器会跳到一个打不开的 http://127.0.0.1:…/auth/callback?code=… 地址，把地址栏整段复制粘贴回来即可（服务器本机有浏览器时会自动完成）。",
    callback: () => done,
  }
}

// 导入：粘贴 Agent2Providers / 桌面端导出的 JSON（必须含 uuid 与 keyfrom 才能续期）
function parseImport(raw) {
  const s = String(raw ?? "").trim()
  if (!s) throw new LobsterError(400, "请粘贴凭据 JSON")
  let j
  try {
    j = JSON.parse(s)
  } catch {
    throw new LobsterError(400, "凭据不是合法 JSON（需要 accessToken / refreshToken / uuid / firstKeyfrom / latestKeyfrom）")
  }
  if (isObj(j?.secret)) j = j.secret
  if (isObj(j?.auth) && !j.accessToken) j = { ...j, ...j.auth }
  const c = credsOf(j)
  if (!c.access) throw new LobsterError(400, "JSON 里没有 accessToken")
  return c
}

export async function LobsterAIAuthPlugin(input = {}) {
  const client = input.client

  // single-flight refresh, keyed by the refresh token it renews (mod.rs)
  const flights = new Map()
  async function save(next) {
    try {
      await client?.auth?.set?.({ path: { id: ID }, body: next })
    } catch {}
  }
  async function fresh(getAuth, force = false) {
    const a = await getAuth()
    const c = credsOf(a)
    if (!c.access) throw new LobsterError(401, "LobsterAI 账号缺少访问令牌，请重新登录", { signIn: "expired" })
    if (!force && !expiring(c)) return c
    if (!canRefresh(c)) {
      if (force || (c.expires && c.expires <= Date.now())) throw new LobsterError(401, "LobsterAI 登录已过期，且账号缺少续期所需的 uuid / keyfrom，请重新网页登录", { signIn: "expired" })
      return c
    }
    let p = flights.get(c.refresh)
    if (!p) {
      p = (async () => {
        const t = await refreshTokens(c)
        const next = { ...a, type: "oauth", access: t.access, refresh: t.refresh, expires: t.expires }
        await save(next)
        return credsOf(next)
      })().finally(() => setTimeout(() => flights.delete(c.refresh), 5000))
      flights.set(c.refresh, p)
    }
    return p
  }

  const authHeaders = (c, extra = {}) => ({
    authorization: `Bearer ${c.access}`,
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": UA,
    ...extra,
  })

  async function authedJson(c, method, url, body, what) {
    let res
    try {
      res = await fetch(url, { method, headers: authHeaders(c), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT) })
    } catch (e) {
      throw new LobsterError(502, `LobsterAI ${what}请求失败：${e?.message ?? e}`)
    }
    if (res.status === 401 || res.status === 403) throw new LobsterError(401, `LobsterAI 凭据已失效（HTTP ${res.status}），请重新登录该账号`, { signIn: "expired" })
    if (!res.ok) throw new LobsterError(res.status, `LobsterAI ${what}返回 HTTP ${res.status}`)
    const p = await res.json().catch(() => null)
    if (!isObj(p)) throw new LobsterError(502, `LobsterAI ${what}响应不是 JSON`)
    return unwrapEnvelope(p, what)
  }

  // run fn with fresh credentials; one forced refresh + retry on a dead session
  async function withCreds(getAuth, fn) {
    let c = await fresh(getAuth)
    try {
      return await fn(c)
    } catch (e) {
      if (e?.status !== 401 || !canRefresh(c)) throw e
      c = await fresh(getAuth, true)
      return fn(c)
    }
  }

  // ── models (models.rs) ──
  let catalog = null // [{wire, name}] for alias resolution
  async function fetchModels(c) {
    const version = await clientVersion()
    const q = c.firstKeyfrom && c.latestKeyfrom ? new URLSearchParams(keyfromFields(c, version)).toString() : ""
    let res
    try {
      res = await fetch(`${apiBase()}/api/models/available${q ? "?" + q : ""}`, {
        headers: { authorization: `Bearer ${c.access}`, accept: "application/json", "x-lobsterai-client-capabilities": CAPABILITIES, "x-lobsterai-client-version": version, "user-agent": UA },
        signal: AbortSignal.timeout(20_000),
      })
    } catch (e) {
      throw new LobsterError(502, `LobsterAI 目录接口请求失败：${e?.message ?? e}`)
    }
    if (res.status === 401 || res.status === 403) throw new LobsterError(401, `LobsterAI 目录接口拒绝（HTTP ${res.status}），令牌可能已失效`, { signIn: "expired" })
    if (!res.ok) throw new LobsterError(res.status, `LobsterAI 目录接口返回 HTTP ${res.status}`)
    const p = await res.json().catch(() => null)
    if (!isObj(p) || num(p.code) !== 0) throw new LobsterError(502, "LobsterAI 目录响应结构不符（code != 0 或缺 data 数组）")
    const rows = Array.isArray(p.data) ? p.data : Array.isArray(p.data?.data) ? p.data.data : null
    if (!rows) throw new LobsterError(502, "LobsterAI 目录响应缺 data 数组")
    const out = []
    for (const r of rows) {
      const wire = str(r?.modelId)
      if (!wire) continue
      const opts = Array.isArray(r?.thinkingConfig?.options) ? r.thinkingConfig.options : []
      out.push({
        wire,
        name: str(r?.modelName) || wire,
        context: num(r?.contextWindow) > 0 ? num(r.contextWindow) : 0,
        output: num(r?.maxTokens) > 0 ? num(r.maxTokens) : 0,
        image: r?.supportsImage === true,
        thinking: r?.supportsThinking === true || opts.filter((o) => str(o?.openclawLevel)).length > 1,
        cost: num(r?.costMultiplier),
      })
    }
    return out
  }
  const modelEntry = (m) => ({
    name: m.cost === 0 ? `${m.name}（免费）` : m.name,
    limit: { context: m.context || 131072, output: m.output || 0 },
    tool_call: true,
    reasoning: !!m.thinking,
    attachment: !!m.image,
    modalities: { input: m.image ? ["text", "image"] : ["text"], output: ["text"] },
  })
  function wireModel(requested) {
    const t = String(requested ?? "").trim().replace(/^lobsterai\//, "")
    const hit = catalog?.find((m) => m.wire === t || m.name === t)
    if (hit) return hit.wire
    return ALIASES[t.toLowerCase()] ?? t
  }

  // ── chat (chat.rs + errors.rs) ──
  async function chat(getAuth, init, signal) {
    let body
    try {
      body = JSON.parse(init.raw)
    } catch {
      return errorRes(400, "请求不是 JSON", "invalid_request_error")
    }
    if (!isObj(body)) return errorRes(400, "请求体不是 JSON 对象", "invalid_request_error")
    if (!str(body.model)) return errorRes(400, "请求缺少 model 字段", "invalid_request_error")
    const wantStream = !!body.stream
    if (Array.isArray(body.messages))
      body.messages = body.messages.map((m) => (isObj(m) && m.role === "developer" ? { ...m, role: "system" } : m))
    if ("tool_choice" in body) {
      const t = body.tool_choice
      if (t == null || (typeof t === "string" && (!t.trim() || t.trim().toLowerCase() === "none"))) delete body.tool_choice
    }
    delete body.prompt_cache_key
    body.model = wireModel(body.model)
    body.stream = true // upstream is SSE-only: stream:false → HTTP 500
    if (!wantStream) delete body.stream_options

    const send = (c) =>
      fetch(`${apiBase()}/api/proxy/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${c.access}`,
          accept: "text/event-stream, application/json",
          "content-type": "application/json",
          "x-lobsterai-client-capabilities": CAPABILITIES,
          "x-lobsterai-client-version": versionNow(),
          "user-agent": UA,
        },
        body: JSON.stringify(body),
        signal,
      })

    let c
    try {
      c = await fresh(getAuth)
    } catch (e) {
      return errorRes(e?.status ?? 401, e?.message ?? String(e), "auth_error")
    }
    clientVersion().catch(() => {})
    let attempt = 0
    for (;;) {
      let res
      try {
        res = await send(c)
      } catch (e) {
        if (e?.name === "AbortError" || e?.name === "TimeoutError") throw e
        return errorRes(502, `LobsterAI 请求失败：${e?.message ?? e}`, "upstream_error")
      }
      const ct = res.headers.get("content-type") ?? ""
      let failure = null
      let head = null
      if (!res.ok || !ct.includes("event-stream")) {
        const raw = await res.text().catch(() => "")
        failure = classify(res.ok ? 200 : res.status, raw)
        if (res.ok && !failure) failure = { status: 502, kind: "other", message: `LobsterAI 返回了非流式响应：${raw.slice(0, 300)}` }
      } else {
        head = await peek(res)
        const err = head.events.map(eventError).find(Boolean)
        if (err) failure = classify(200, err)
      }
      if (failure?.kind === "session" && attempt === 0 && canRefresh(c)) {
        attempt++
        try {
          c = await fresh(getAuth, true)
          continue
        } catch (e) {
          return errorRes(401, e?.message ?? String(e), "auth_error")
        }
      }
      if (failure) return errorRes(failure.status, failure.message, failure.kind === "quota" ? "insufficient_quota" : failure.kind === "session" ? "auth_error" : "upstream_error")
      return wantStream ? sseResponse(head) : aggregate(head)
    }
  }

  return {
    auth: {
      provider: ID,
      methods: [
        {
          type: "oauth",
          label: "网页登录（手机号 / 微信；登录后把 127.0.0.1 回调地址粘贴回来）",
          authorize: async () => {
            try {
              return await browserSignIn()
            } catch (e) {
              return { type: "failed", error: `无法开启本机回调端口：${e?.message ?? e}` }
            }
          },
        },
        {
          type: "oauth",
          label: "导入已有凭据（JSON：accessToken / refreshToken / uuid / keyfrom）",
          prompts: [
            {
              key: "json",
              message: "凭据 JSON（Agent2Providers 等导出的 LobsterAI 账号；需含 accessToken，要自动续期还需 refreshToken、uuid、firstKeyfrom、latestKeyfrom）",
              placeholder: '{"accessToken":"…","refreshToken":"…","uuid":"…","firstKeyfrom":"…","latestKeyfrom":"…"}',
            },
          ],
          authorize: async (inputs = {}) => {
            let c
            try {
              c = parseImport(inputs.json ?? inputs.key)
              // verify the token reads the credit summary (same call as usage)
              await authedJson(c, "GET", `${apiBase()}/api/user/profile-summary`, null, "令牌校验")
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const rec = authRecord({ access: c.access, refresh: c.refresh, expires: c.expires }, c)
            rec.metadata.source = "import"
            return {
              url: "",
              method: "auto",
              instructions: canRefresh(c) ? `已验证，账号：${rec.name}` : `已验证，账号：${rec.name}（缺少续期字段，令牌到期后需重新网页登录）`,
              callback: async () => ({ type: "success", ...rec }),
            }
          },
        },
      ],
      async loader(getAuth) {
        const a = await getAuth()
        if (!credsOf(a).access) return {}
        return {
          baseURL: `${apiBase()}/api/proxy/v1`,
          apiKey: "lobsterai-oauth",
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            const method = init.method ?? (input instanceof Request ? input.method : "GET")
            if (!/\/chat\/completions$/.test(new URL(url).pathname) || method !== "POST")
              return errorRes(404, "LobsterAI 渠道只提供 chat/completions", "not_found")
            const raw = typeof init.body === "string" ? init.body : init.body != null ? await new Response(init.body).text() : input instanceof Request ? await input.text() : ""
            return chat(getAuth, { raw }, init.signal ?? (input instanceof Request ? input.signal : undefined))
          },
        }
      },
      // usage.rs: 积分 from profile-summary
      async usage(getAuth) {
        try {
          const a = await getAuth()
          const data = await withCreds(getAuth, (c) => authedJson(c, "GET", `${apiBase()}/api/user/profile-summary`, null, "积分查询"))
          const items = (Array.isArray(data?.creditItems) ? data.creditItems : [])
            .filter(isObj)
            .map((x) => ({ kind: str(x.type) || "积分包", remaining: Math.max(0, num(x.creditsRemaining) ?? 0), expiresAt: str(x.expiresAt) }))
          const total = num(data?.totalCreditsRemaining)
          const available = total != null ? Math.max(0, total) : items.length ? items.reduce((s, x) => s + x.remaining, 0) : null
          const windows = []
          if (available != null) windows.push({ name: "剩余积分", balance: Math.round(available * 100) / 100, unit: "积分", display: `${amountText(available)} 积分` })
          for (const x of items)
            windows.push({ name: x.kind, used: 0, aside: true, display: `${amountText(x.remaining)} 积分${x.expiresAt ? `（${x.expiresAt.slice(0, 10)} 到期）` : ""}` })
          const c = credsOf(await getAuth())
          return {
            plan: NAME,
            user: c.name || a?.name || a?.accountId,
            windows,
            ...(available == null ? { warnings: ["积分接口没有返回可读的余额"] } : {}),
          }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      // checkin.rs: slot → context (two pre-checks) → check_in
      async checkin(getAuth) {
        try {
          return await withCreds(getAuth, (c) => claimCheckin(c, authedJson))
        } catch (e) {
          return { outcome: "failed", message: String(e?.message ?? e) }
        }
      },
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      const models = {}
      for (const id of FALLBACK_MODELS) models[id] = { name: id, limit: { context: 131072, output: 0 }, tool_call: true }
      config.provider[ID] = { name: NAME, npm: "@ai-sdk/openai-compatible", api: `${apiBase()}/api/proxy/v1`, ...was, models: { ...models, ...(was.models ?? {}) } }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        if (!credsOf(auth).access) return p.models
        const list = await withCreds(async () => auth, fetchModels)
        if (!list.length) throw new Error("LobsterAI 目录为空（保留现有清单）")
        catalog = list
        return Object.fromEntries(list.map((m) => [m.wire, modelEntry(m)]))
      },
    },
  }
}

// ── check-in (checkin.rs) ──────────────────────────────────────────────────

async function claimCheckin(c, authedJson) {
  const version = await clientVersion()
  const slotQ = new URLSearchParams({ placement: "desktop_sidebar", clientVersion: version, containerApiVersion: "2", platform: "win32" })
  const slot = await authedJson(c, "GET", `${apiBase()}/api/client-activities/slot?${slotQ}`, null, "活动槽位查询")
  const state = str(slot?.slotState)
  const code = str(slot?.activity?.activityCode)
  const rev = slot?.activity?.configRevision
  if (state !== "available" || !code) return { outcome: "inactive", message: `今天没有可签到的活动（slotState=${state || "空"}）` }
  const revNum = num(rev) ?? 0
  const ctx = await authedJson(c, "GET", `${apiBase()}/api/client-activities/${encodeURIComponent(code)}/context?configRevision=${encodeURIComponent(String(revNum))}`, null, "活动上下文查询")
  if (ctx?.state?.claimedToday === true) return { outcome: "done", message: `今天已签到（北京时间 ${beijingDay()}）` }
  const actions = Array.isArray(ctx?.actions) ? ctx.actions : []
  if (!actions.some((x) => (typeof x === "string" ? x.trim() : str(x?.type) || str(x?.name)) === "check_in"))
    return { outcome: "inactive", message: "当前不可签到（活动未开放 check_in）" }
  const data = await authedJson(
    c,
    "POST",
    `${apiBase()}/api/client-activities/${encodeURIComponent(code)}/actions/check_in`,
    { configRevision: revNum, idempotencyKey: randomUUID(), payload: {} },
    "签到",
  )
  const result = isObj(data?.result) ? data.result : {}
  let credit = null
  for (const k of ["creditsGranted", "rewardCredits", "credits"]) {
    const v = num(result[k])
    if (v != null) {
      credit = v
      break
    }
  }
  const extra = str(result.message)
  return {
    outcome: "claimed",
    ...(credit != null && credit > 0 ? { credit: `+${amountText(credit)} 积分` } : {}),
    message: (credit != null ? `签到成功，获得 ${amountText(credit)} 积分` : "签到成功") + (extra ? `（${extra}）` : ""),
  }
}

// ── errors (errors.rs) ─────────────────────────────────────────────────────

const HARD_CREDIT = [
  "insufficient credit", "no credit", "credit exhausted", "out of credit", "quota exceeded", "quota exhaust",
  "payment required", "credit not enough", "not enough credit", "freecreditsused", "free credits used",
  "free quota", "quota used up", "upgrade your plan", "upgrade to continue",
  "积分不足", "额度不足", "余额不足", "积分用完", "额度用尽", "没有积分", "积分耗尽", "额度已用完", "升级套餐",
]
const SESSION_DEAD = ["40100", "40101", "token rejected", "refresh token was rejected"]
const hits = (text, list) => {
  const lower = String(text ?? "").toLowerCase()
  return !!lower && list.some((m) => lower.includes(m.toLowerCase()))
}
function messageOf(raw) {
  try {
    const j = JSON.parse(raw)
    const m = j?.error?.message ?? j?.message ?? j?.msg ?? (typeof j?.error === "string" ? j.error : undefined)
    if (typeof m === "string" && m.trim()) return { msg: m.trim(), code: num(j?.code ?? j?.error?.code) }
    return { msg: raw.trim().slice(0, 500) || "上游错误", code: num(j?.code) }
  } catch {
    return { msg: String(raw ?? "").trim().slice(0, 500) || "上游错误", code: null }
  }
}
// returns null for a 200 that carries no error
function classify(status, raw) {
  const { msg, code } = messageOf(raw)
  if (status === 402) return { status: 402, kind: "quota", message: `LobsterAI 积分不足（402）：${msg}` }
  if (hits(`${msg}\n${raw}`, HARD_CREDIT)) return { status: 402, kind: "quota", message: `LobsterAI 积分不足：${msg}` }
  if (code === 40100 || code === 40101 || hits(`${msg}\n${raw}`, SESSION_DEAD) || status === 401)
    return { status: 401, kind: "session", message: `LobsterAI 登录态已失效（${msg}），请重新登录` }
  if (status === 200) {
    if (code != null && code !== 0) return { status: 502, kind: "other", message: `LobsterAI 上游错误：${msg}` }
    return null
  }
  if (status === 429) return { status: 429, kind: "rate", message: `上游返回 429: ${msg}` }
  if (status === 404) return { status: 404, kind: "other", message: `LobsterAI 上游返回 404：${msg}` }
  return { status, kind: "other", message: `上游返回 ${status}: ${msg}` }
}

// ── SSE plumbing ───────────────────────────────────────────────────────────

const errorRes = (status, message, type = "upstream_error") =>
  new Response(JSON.stringify({ error: { message, type } }), { status, headers: { "content-type": "application/json" } })

// split complete SSE events off the buffer; returns [events(data strings), rest]
function splitEvents(buf) {
  const events = []
  for (;;) {
    const m = /\r?\n\r?\n/.exec(buf)
    if (!m) break
    const block = buf.slice(0, m.index)
    buf = buf.slice(m.index + m[0].length)
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
    if (data.length) events.push(data.join("\n"))
  }
  return [events, buf]
}
// a frame like {"error":{...}} (errors.rs silent_failure_in_frame)
function eventError(data) {
  const t = data.trim()
  if (!t || t === "[DONE]") return null
  try {
    const j = JSON.parse(t)
    if (j && j.error && (typeof j.error === "string" || isObj(j.error))) return t
  } catch {}
  return null
}

// read until the first content event (or end), keep the bytes for replay
async function peek(res) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const chunks = []
  let text = ""
  let events = []
  let ended = false
  for (;;) {
    const r = await reader.read()
    if (r.done) {
      ended = true
      text += dec.decode()
      ;[events] = splitEvents(text + "\n\n")
      break
    }
    chunks.push(r.value)
    text += dec.decode(r.value, { stream: true })
    ;[events] = splitEvents(text)
    if (events.some((e) => e.trim() && e.trim() !== "[DONE]")) break
  }
  return { reader, chunks, events, ended }
}

function sseResponse(head) {
  const stream = new ReadableStream({
    start(ctl) {
      for (const c of head.chunks) ctl.enqueue(c)
      if (head.ended) ctl.close()
    },
    async pull(ctl) {
      if (head.ended) return
      try {
        const r = await head.reader.read()
        if (r.done) {
          head.ended = true
          ctl.close()
        } else ctl.enqueue(r.value)
      } catch (e) {
        ctl.error(e)
      }
    },
    cancel() {
      head.reader.cancel().catch(() => {})
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
}

// SSE → one chat.completion (the client asked for stream:false)
async function aggregate(head) {
  const dec = new TextDecoder()
  let buf = ""
  for (const c of head.chunks) buf += dec.decode(c, { stream: true })
  while (!head.ended) {
    const r = await head.reader.read()
    if (r.done) head.ended = true
    else buf += dec.decode(r.value, { stream: true })
  }
  buf += dec.decode()
  const [events] = splitEvents(buf + "\n\n")
  let id = ""
  let model = ""
  let created = Math.floor(Date.now() / 1000)
  let content = ""
  let reasoning = ""
  let finish = null
  let usage
  const tools = []
  for (const e of events) {
    if (e.trim() === "[DONE]") continue
    const err = eventError(e)
    if (err) {
      const f = classify(200, err) ?? { status: 502, message: messageOf(err).msg }
      return errorRes(f.status, f.message)
    }
    let o
    try {
      o = JSON.parse(e)
    } catch {
      continue
    }
    id ||= o.id ?? ""
    model ||= o.model ?? ""
    if (o.created) created = o.created
    if (o.usage) usage = o.usage
    for (const ch of Array.isArray(o.choices) ? o.choices : []) {
      const d = ch.delta ?? ch.message ?? {}
      if (typeof d.content === "string") content += d.content
      if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content
      for (const t of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const i = Number.isInteger(t.index) ? t.index : tools.length
        tools[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } }
        if (t.id) tools[i].id = t.id
        if (t.function?.name) tools[i].function.name += t.function.name
        if (t.function?.arguments) tools[i].function.arguments += t.function.arguments
      }
      if (ch.finish_reason) finish = ch.finish_reason
    }
  }
  const calls = tools.filter(Boolean)
  const message = { role: "assistant", content: content || (calls.length ? null : "") }
  if (reasoning) message.reasoning_content = reasoning
  if (calls.length) message.tool_calls = calls.map((t, i) => ({ ...t, id: t.id || `call_${i}` }))
  const body = {
    id: id || `chatcmpl-${randomUUID().replace(/-/g, "")}`,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finish ?? (calls.length ? "tool_calls" : "stop") }],
    ...(usage ? { usage } : {}),
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}

export const _internal = { ID, NAME, beijingDay, beijingMidnight, credsOf, keyfromFields, classify, unwrapEnvelope, parseBundle, jwtExpMs, clientVersion, resetVersion: () => (versionCache = null) }
