// QuWork（人人租 QurWork 桌面端 1.6.0）渠道插件：OpenAI 兼容对话、独立账号续期、公开模型目录、积分、每日奖励。
// 参考 Agent2Providers crates/providers/src/providers/quwork（AGPL Rust）用 JS 重写，只取服务器能用的部分：
//   · 登录：粘贴凭证 JSON / .credentials.yaml 文本 / 仅 llmToken（本机导入在服务器上无意义，不提供）
//   · 对话：llmToken 直连 qurwork-llm.rrzu.com/v1/chat/completions，按目录 compat 字段改写请求
//   · 续期：accessToken 临期（1 小时内）走 /api/user/refresh；仅换账号令牌，没有新 llm_token 时保留原模型凭证
//   · 积分：/api/user/self（amount 单位是百积分；points_entitlement 已是积分）
//   · 签到：/api/user/daily-reward/status → claim → 回查；结果不明时记到下次重置，只回查不重复提交
// 兑换码 / 月月送展示没有接（网关后台没有对应入口）。
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"

const ID = "quwork"
const NAME = "QuWork"
const CLIENT_VERSION = "1.6.0"
const env = (k, d) => (typeof process !== "undefined" && process.env?.[k]) || d
const accountOrigin = () => env("QUWORK_ACCOUNT_ORIGIN", "https://llm.rrzu.com")
const modelOrigin = () => env("QUWORK_MODEL_ORIGIN", "https://qurwork-llm.rrzu.com/v1")
const catalogUrl = () => env("QUWORK_CATALOG_URL", "https://img1.rrzuji.cn/qurvis-package/latest/qurvis-desktop-model-config.json")
const OFFICIAL_MODEL_ORIGIN = "https://qurwork-llm.rrzu.com/v1"
const BASE = "https://quwork.invalid/v1" // 虚拟地址：loader 的 fetch 接管
const MAX_RESPONSE = 1_048_576
const MAX_CREDENTIAL = 262_144
const REFRESH_WINDOW = 60 * 60e3
const CATALOG_TTL = 10 * 60e3

const PATHS = {
  self: "/api/user/self",
  refresh: "/api/user/refresh",
  dailyStatus: "/api/user/daily-reward/status",
  dailyClaim: "/api/user/daily-reward/claim",
}
const clientHeaders = () => ({ "X-QurWork-Env": "prod", "X-QurWork-Version": CLIENT_VERSION })

class QuWorkError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    Object.assign(this, extra)
  }
}
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v)
const text = (o, keys) => {
  for (const k of keys) {
    const v = o?.[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}
const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}
function timestamp(v) {
  const n = num(v)
  if (n !== undefined && n > 0) return n < 100_000_000_000 ? Math.floor(n) * 1000 : Math.floor(n)
  if (typeof v === "string") {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return undefined
}
const success = (v) => (typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : typeof v === "string" ? ["true", "1"].includes(v.trim().toLowerCase()) : false)
const fingerprint = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 16)

// ── accounts.rs ────────────────────────────────────────────────────────────

function token(value, label) {
  let v = String(value ?? "").trim()
  if (v.startsWith("Bearer ")) v = v.slice(7).trim()
  if (v.length > 16384 || /[^\x21-\x7e]/.test(v)) throw new QuWorkError(400, `QuWork ${label}格式不正确`)
  return v
}
function userView(u) {
  const out = {}
  for (const [target, keys] of [
    ["uid", ["id", "uid", "userId"]],
    ["username", ["username"]],
    ["nickname", ["display_name", "displayName", "nickname"]],
    ["phone", ["phone"]],
  ]) {
    const k = keys.find((k) => typeof u?.[k] === "string" || typeof u?.[k] === "number")
    if (k) out[target] = String(u[k])
  }
  return out
}
function jwtExpiry(t) {
  const part = String(t ?? "").split(".")[1]
  if (!part) return undefined
  try {
    return timestamp(JSON.parse(Buffer.from(part.replace(/=+$/, ""), "base64url").toString("utf8"))?.exp)
  } catch {
    return undefined
  }
}
function parseCredentials(value, depth = 0) {
  if (depth > 6) throw new QuWorkError(400, "QuWork 凭证嵌套过深")
  let input = isObj(value) ? value : {}
  for (const k of ["secret", "session", "data"]) if (isObj(input[k])) input = input[k]
  const nestedLlm = typeof input.llmToken === "string" && input.llmToken.trim().startsWith("{") ? input.llmToken : undefined
  let parsed = {}
  const inner = typeof input.credentials === "string" && input.credentials.trim() ? input.credentials : nestedLlm
  if (inner) parsed = parseText(inner, depth + 1)
  const access = token(text(input, ["accessToken", "access_token", "token"]), "登录凭证")
  const llm = nestedLlm ? "" : token(text(input, ["llmToken", "llm_token", "apiKey", "key"]), "模型凭证")
  if (access) parsed.accessToken = access
  if (llm && !llm.startsWith("{")) parsed.llmToken = llm
  if (isObj(input.user)) parsed.user = userView(input.user)
  else if (input.uid !== undefined) parsed.user = userView(input)
  const exp = timestamp(input.expiresAt) ?? timestamp(input.expire) ?? jwtExpiry(parsed.accessToken)
  if (exp) parsed.expiresAt = exp
  for (const k of ["name", "deviceIdentifier", "deviceUuid"]) {
    const v = text(input, [k])
    if (!v) continue
    if (v.length > 256 || /[\x00-\x1f\x7f]/.test(v) || (k === "deviceIdentifier" && !/^[0-9a-fA-F]{64}$/.test(v))) throw new QuWorkError(400, "QuWork 账号字段格式不正确")
    parsed[k] = v
  }
  if (!parsed.llmToken) throw new QuWorkError(400, "缺少 QuWork 模型凭证 llmToken；登录凭证不能代替模型凭证，请先在 QuWork 客户端完成登录")
  return parsed
}
function parseText(content, depth = 0) {
  if (depth > 6) throw new QuWorkError(400, "QuWork 凭证嵌套过深")
  if (String(content).length > MAX_CREDENTIAL) throw new QuWorkError(400, "QuWork 凭证内容超过大小限制")
  const c = String(content).trim().replace(/^\ufeff/, "").trim()
  if (c.startsWith("{")) {
    let v
    try {
      v = JSON.parse(c)
    } catch {
      throw new QuWorkError(400, "QuWork 凭证 JSON 格式不正确")
    }
    return parseCredentials(v, depth + 1)
  }
  // .credentials.yaml：QURIVS_LLM_API_KEY: "…"
  const line = c.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("QURIVS_LLM_API_KEY:"))
  if (line !== undefined) {
    let v = line.slice("QURIVS_LLM_API_KEY:".length).trim()
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v)
      } catch {
        throw new QuWorkError(400, "QuWork 模型凭证格式不正确")
      }
    } else v = v.replace(/^'+|'+$/g, "")
    return parseCredentials({ llmToken: v }, depth + 1)
  }
  return parseCredentials({ llmToken: c }, depth + 1)
}
// 网关存的账号：{type:"api", key: llmToken, metadata:{accessToken, expiresAt, user, deviceIdentifier, deviceUuid, updatedAt}, name}
function secretOf(auth) {
  const m = isObj(auth?.metadata) ? auth.metadata : {}
  return {
    llmToken: text(auth, ["key"]) || text(m, ["llmToken"]),
    accessToken: text(m, ["accessToken"]),
    expiresAt: num(m.expiresAt),
    user: isObj(m.user) ? m.user : {},
    deviceIdentifier: text(m, ["deviceIdentifier"]),
    deviceUuid: text(m, ["deviceUuid"]),
  }
}
function recordOf(secret, prev = {}) {
  const u = secret.user ?? {}
  const nick = text(u, ["nickname", "username", "phone", "uid"])
  const name = text(prev, ["name"]) || secret.name || nick || "QuWork"
  return {
    type: "api",
    key: secret.llmToken,
    name,
    metadata: {
      ...(isObj(prev.metadata) ? prev.metadata : {}),
      accessToken: secret.accessToken || undefined,
      expiresAt: secret.expiresAt || undefined,
      user: u,
      ...(secret.deviceIdentifier ? { deviceIdentifier: secret.deviceIdentifier } : {}),
      ...(secret.deviceUuid ? { deviceUuid: secret.deviceUuid } : {}),
      tokenTail: String(secret.llmToken).slice(-6),
      updatedAt: Date.now(),
    },
  }
}
const expiring = (s) => !!s.accessToken && s.expiresAt !== undefined && s.expiresAt <= Date.now() + REFRESH_WINDOW

// ── client.rs ──────────────────────────────────────────────────────────────

function messageOf(body) {
  const m = body?.error?.message ?? body?.message ?? body?.msg
  return typeof m === "string" ? m.slice(0, 300) : ""
}
async function readReply(res, secrets) {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_RESPONSE) throw new QuWorkError(502, "QuWork 返回的数据过大")
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.length > MAX_RESPONSE) throw new QuWorkError(502, "QuWork 返回的数据过大")
  let body
  try {
    body = JSON.parse(new TextDecoder().decode(buf))
  } catch {
    if (res.status < 200 || res.status >= 300) body = { success: false, message: `上游返回 HTTP ${res.status}` }
    else throw new QuWorkError(502, "QuWork 未返回有效的 JSON 数据")
  }
  const scrub = (o, k) => {
    if (o && typeof o[k] === "string") {
      let m = o[k]
      for (const s of secrets) if (s) m = m.split(s).join("[已隐藏]")
      o[k] = m.slice(0, 300)
    }
  }
  scrub(body, "message")
  scrub(body, "msg")
  scrub(body?.error, "message")
  return { status: res.status, body }
}
const replyOk = (r) => r.status >= 200 && r.status < 300 && success(r.body?.success)
const replyUnauthorized = (r) => r.status === 401 || (!replyOk(r) && ["未登录", "用户未登录"].includes(messageOf(r.body)))
function replyData(r, op) {
  if (!replyOk(r)) {
    const d = messageOf(r.body)
    const st = replyUnauthorized(r) ? 401 : r.status >= 400 ? r.status : 502
    throw new QuWorkError(st, d ? `QuWork ${op}未成功：${d}` : `QuWork ${op}未成功`, st === 401 ? { signIn: "expired" } : {})
  }
  return r.body?.data ?? null
}
async function accountRequest(method, p, tok, body) {
  let res
  try {
    res = await fetch(accountOrigin() + p, {
      method,
      headers: { Accept: "application/json", "Cache-Control": "no-cache", Authorization: `Bearer ${tok}`, ...clientHeaders(), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
  } catch (e) {
    const timeout = e?.name === "TimeoutError"
    throw new QuWorkError(timeout ? 504 : 502, timeout ? "QuWork 请求超时" : "无法连接 QuWork，请检查账号代理和网络")
  }
  return readReply(res, [tok])
}

// ── models.rs ──────────────────────────────────────────────────────────────

const FALLBACK_CATALOG = {
  key: "qurvis-desktop-model-config",
  schemaVersion: 1,
  enabled: true,
  defaultModel: { providerId: "deepseek-official", modelId: "deepseek-flash" },
  providers: [
    {
      id: "qurwork",
      api: "openai-completions",
      baseURL: OFFICIAL_MODEL_ORIGIN,
      models: [
        { enabled: true, id: "kimi-k2.7-code", name: "Kimi-K2.7-Code", contextWindow: 1000000, maxTokens: 128000, supportsImage: false, sort: 6 },
        { enabled: true, id: "glm-5.2", name: "GLM-5.2", contextWindow: 1000000, maxTokens: 128000, supportsImage: false, sort: 7 },
        { enabled: true, id: "qwen3.7-plus", name: "Qwen3.7-Plus", contextWindow: 1000000, maxTokens: 128000, supportsImage: true, sort: 5 },
        { enabled: true, id: "MiniMax-M2.5", name: "MiniMax-M2.5", contextWindow: 1000000, maxTokens: 32768, supportsImage: false, sort: 5 },
        { enabled: true, id: "kimi-k2.6", name: "Kimi-K2.6", contextWindow: 1000000, maxTokens: 262144, supportsImage: true, sort: 6 },
        { enabled: true, id: "glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 1000000, maxTokens: 128000, supportsImage: true, sort: 4 },
        {
          enabled: true, id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", contextWindow: 1000000, maxTokens: 384000, supportsImage: true, sort: 1,
          reasoningEfforts: { off: "off", low: "low", high: "high", max: "max" },
          compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: "max_tokens", requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" },
        },
        {
          enabled: true, id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro 正式版", contextWindow: 1000000, maxTokens: 384000, supportsImage: false, sort: 2,
          reasoningEfforts: { off: "off", low: "low", high: "high", max: "max" },
          compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: "max_tokens", requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" },
        },
        { enabled: true, id: "qwen3.8-max", name: "Qwen3.8-Max", contextWindow: 1000000, maxTokens: 128000, supportsImage: false, sort: 8 },
        { enabled: true, id: "qwen3.8-flash", name: "Qwen3.8-Flash", contextWindow: 1000000, maxTokens: 128000, supportsImage: true, sort: 3 },
      ],
    },
  ],
}
function validateCatalog(cfg) {
  if (cfg?.key !== "qurvis-desktop-model-config" || cfg?.schemaVersion !== 1 || typeof cfg?.enabled !== "boolean") throw new Error("QuWork 模型配置格式不兼容")
  const providers = Array.isArray(cfg.providers) && cfg.providers.length <= 8 ? cfg.providers : null
  if (!providers) throw new Error("QuWork 模型提供商配置异常")
  const ids = new Set()
  for (const p of providers) {
    if (p?.id !== "qurwork") continue
    if (p.api !== "openai-completions") throw new Error("QuWork 模型接口协议已变化，请更新插件")
    if (String(p.baseURL ?? "").replace(/\/+$/, "") !== OFFICIAL_MODEL_ORIGIN) throw new Error("QuWork 模型服务地址已变化，未向未确认的地址发送凭证")
    const rows = Array.isArray(p.models) && p.models.length <= 128 ? p.models : null
    if (!rows) throw new Error("QuWork 模型清单格式异常")
    for (const r of rows) {
      const id = typeof r?.id === "string" && r.id && r.id.length <= 256 && !/[\x00-\x1f\x7f]/.test(r.id) ? r.id : null
      if (!id) throw new Error("QuWork 模型名称格式异常")
      if (ids.has(id)) throw new Error("QuWork 模型清单存在重复名称")
      ids.add(id)
      if (typeof r.enabled !== "boolean") throw new Error("QuWork 模型启用状态不明确")
    }
  }
  if (!providers.some((p) => p?.id === "qurwork")) throw new Error("QuWork 模型配置未包含模型提供商")
}
function catalogRows(cfg) {
  if (cfg?.enabled !== true) return []
  return cfg.providers
    .filter((p) => p?.id === "qurwork")
    .flatMap((p) => p.models ?? [])
    .filter((m) => m?.enabled === true)
    .sort((a, b) => (Number.isInteger(a.sort) ? a.sort : Infinity) - (Number.isInteger(b.sort) ? b.sort : Infinity))
}

// ── chat.rs ────────────────────────────────────────────────────────────────

const readLevel = (body) => {
  const v = body?.reasoning_effort ?? body?.reasoning?.effort
  return typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined
}
function buildBody(row, input) {
  const body = JSON.parse(JSON.stringify(input))
  body.model = row.id
  body.stream = !!input.stream
  if (body.stream) body.stream_options = { ...(isObj(body.stream_options) ? body.stream_options : {}), include_usage: true }
  else delete body.stream_options
  const compat = isObj(row.compat) ? row.compat : {}
  if (compat.supportsStore === false) delete body.store
  if (compat.maxTokensField === "max_tokens" && "max_completion_tokens" in body) {
    if (body.max_tokens === undefined) body.max_tokens = body.max_completion_tokens
    delete body.max_completion_tokens
  }
  if (compat.thinkingFormat === "deepseek") {
    const level = readLevel(input)
    if (level && (body.thinking === undefined || body.thinking === null)) {
      const norm = level === "none" ? "off" : level
      const wire = isObj(row.reasoningEfforts) ? row.reasoningEfforts[norm] : undefined
      if (typeof wire === "string") {
        if (norm === "off") {
          body.thinking = { type: "disabled" }
          delete body.reasoning_effort
        } else {
          body.thinking = { type: "enabled" }
          body.reasoning_effort = wire
        }
        delete body.reasoning
      }
    }
  }
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (compat.supportsDeveloperRole === false && m?.role === "developer") m.role = "system"
    if (compat.requiresReasoningContentOnAssistantMessages === true && m?.role === "assistant" && (m.reasoning_content === undefined || m.reasoning_content === null))
      m.reasoning_content = typeof m.reasoning === "string" ? m.reasoning : ""
  }
  return body
}
// 上游错误归类：内容拦截 / 凭证失效 / 额度 / 其他
function classify(status, body) {
  const msg = messageOf(body)
  const lower = msg.toLowerCase()
  const kind = typeof body?.error?.code === "string" ? body.error.code : typeof body?.error?.type === "string" ? body.error.type : ""
  if (["content_filter", "content_policy_violation"].includes(kind) || lower.includes("content policy") || msg.includes("内容安全") || msg.includes("内容审核")) return { status: 400, type: "content_filter" }
  if (status === 401 || ["invalid_api_key", "token_expired", "invalid_token"].includes(kind)) return { status: 401, type: "auth_error" }
  const balance = ["insufficient_quota", "insufficient_balance"].includes(kind) || ["余额不足", "积分不足", "额度不足", "额度已用完", "insufficient quota", "insufficient balance", "quota exceeded"].some((x) => lower.includes(x))
  if (balance || status === 429 || status === 402) return { status: 429, type: "insufficient_quota" }
  return { status: status >= 400 ? status : 502, type: "upstream_error" }
}

const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const errRes = (status, message, type = "upstream_error") => jsonRes(status, { error: { message, type } })

// ── plugin ─────────────────────────────────────────────────────────────────

export async function QuWorkPlugin(input = {}) {
  const client = input.client
  const dataDir = path.join(input.directory ?? process.cwd(), "quwork")
  const accountKey = () => {
    try {
      return input.magpie?.account?.(ID) ?? ID
    } catch {
      return ID
    }
  }
  const safe = (k) => String(k).replace(/[^A-Za-z0-9_.-]+/g, "_")
  let catalog = { cfg: FALLBACK_CATALOG, at: 0 }
  let catalogFlight = null
  const refreshFlights = new Map()

  async function loadCatalog(force = false) {
    if (!force && catalog.at && Date.now() - catalog.at < CATALOG_TTL) return catalog.cfg
    if (!catalogFlight)
      catalogFlight = (async () => {
        try {
          const res = await fetch(catalogUrl(), { headers: { Accept: "application/json", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(20_000) })
          const r = await readReply(res, [])
          if (r.status < 200 || r.status >= 300) throw new Error("QuWork 模型目录获取失败")
          validateCatalog(r.body)
          catalog = { cfg: r.body, at: Date.now() }
        } catch {
          // 拉不到公开目录就用内置目录（上次成功的目录保留在内存）
          if (!catalog.at) catalog = { cfg: catalog.cfg, at: Date.now() - CATALOG_TTL + 60e3 }
        } finally {
          catalogFlight = null
        }
        return catalog.cfg
      })()
    return catalogFlight
  }

  async function save(auth, secret) {
    const rec = recordOf(secret, auth)
    try {
      await client?.auth?.set?.({ path: { id: ID }, body: rec })
    } catch {}
    return rec
  }

  // refresh.rs：只在 accessToken 临期（或强制）时续期；同账号并发只发一次
  async function refresh(getAuth, force = false) {
    const auth = await getAuth()
    const s = secretOf(auth)
    if (!force && !expiring(s)) return s
    if (!s.accessToken) throw new QuWorkError(400, "QuWork 只提供了模型凭证，不能续期登录会话；请重新粘贴完整登录凭证")
    const fk = fingerprint(s.accessToken)
    let p = refreshFlights.get(fk)
    if (!p) {
      p = (async () => {
        const r = await accountRequest("GET", PATHS.refresh, s.accessToken)
        const data = replyData(r, "登录续期")
        const next = token(text(data, ["token"]), "登录凭证")
        if (!next) throw new QuWorkError(502, "QuWork 续期未返回登录凭证")
        const exp = timestamp(data?.expire) ?? jwtExpiry(next) ?? Date.now() + 2 * 3600e3
        if (next === s.accessToken && exp <= (s.expiresAt ?? 0)) throw new QuWorkError(502, "QuWork 续期未更新凭证或有效期，请重新登录", { signIn: "expired" })
        const out = { ...s, accessToken: next, expiresAt: exp }
        // 1.6.0 的续期只更换账号令牌；没有新的 llm_token 时保留原模型凭证
        const llm = token(text(data, ["llm_token"]), "模型凭证")
        if (llm) out.llmToken = llm
        await save(auth, out)
        return out
      })().finally(() => setTimeout(() => refreshFlights.delete(fk), 5000))
      refreshFlights.set(fk, p)
    }
    return p
  }
  async function modelToken(getAuth) {
    let s = secretOf(await getAuth())
    // 账号服务不可用不应阻断仍有效的独立模型凭证
    if (expiring(s)) s = await refresh(getAuth).catch(() => s)
    if (!s.llmToken) throw new QuWorkError(401, "QuWork 缺少模型凭证，请重新添加账号", { signIn: "expired" })
    return s.llmToken
  }
  async function protectedRequest(getAuth, method, p, body) {
    let s = secretOf(await getAuth())
    if (expiring(s)) s = await refresh(getAuth)
    if (!s.accessToken) throw new QuWorkError(400, "QuWork 未配置登录凭证 accessToken（只粘贴了模型凭证），积分和每日奖励需要完整登录凭证", { notConfigured: true })
    const r = await accountRequest(method, p, s.accessToken, body)
    if (!replyUnauthorized(r)) return r
    const s2 = await refresh(getAuth, true)
    return accountRequest(method, p, s2.accessToken, body)
  }

  // ── checkin.rs ──
  async function dailyStatus(getAuth) {
    const data = replyData(await protectedRequest(getAuth, "GET", PATHS.dailyStatus), "每日奖励查询")
    const bad = () => new QuWorkError(502, "QuWork 每日奖励状态格式异常，未提交领取")
    if (typeof data?.claimed !== "boolean" || typeof data?.can_claim !== "boolean") throw bad()
    const points = num(data.points)
    const streak = Number.isInteger(data.consecutive_days) && data.consecutive_days >= 0 ? data.consecutive_days : undefined
    const resetAt = timestamp(data.next_refresh_at)
    if (points === undefined || streak === undefined || !resetAt) throw bad()
    return { claimed: data.claimed, canClaim: data.can_claim, points, streak, resetAt }
  }
  const ledgerFile = () => path.join(dataDir, `daily-${safe(accountKey())}.json`)
  function ledgerGet() {
    try {
      return JSON.parse(fs.readFileSync(ledgerFile(), "utf8")) ?? {}
    } catch (e) {
      if (e?.code === "ENOENT") return {}
      throw new QuWorkError(500, "QuWork 领取记录读取失败，未提交领取")
    }
  }
  function ledgerPut(v, strict = true) {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(ledgerFile() + ".tmp", JSON.stringify(v))
      fs.renameSync(ledgerFile() + ".tmp", ledgerFile())
    } catch {
      if (strict) throw new QuWorkError(500, "QuWork 领取记录保存失败，未提交领取")
    }
  }
  const savedState = (st) => {
    const s = ledgerGet()
    return s.resetAt === st.resetAt && ["confirming", "claimed"].includes(s.state) ? s.state : ""
  }
  async function runCheckin(getAuth) {
    const before = await dailyStatus(getAuth)
    const saved = savedState(before)
    if (before.claimed || saved === "claimed") return { outcome: "done", streak: before.streak, message: "QuWork 今日奖励已领取" }
    if (!before.canClaim || before.resetAt <= Date.now()) return { outcome: "inactive", streak: before.streak, message: "QuWork 当前没有可领取的每日奖励" }
    if (saved === "confirming") return { outcome: "inactive", streak: before.streak, message: "QuWork 上次领取结果待确认，请稍后查询；不会重复提交领取" }
    ledgerPut({ resetAt: before.resetAt, state: "confirming", at: Date.now() })
    const s = secretOf(await getAuth())
    let reply
    try {
      reply = await accountRequest("POST", PATHS.dailyClaim, s.accessToken)
    } catch {}
    if (reply) {
      try {
        const data = replyData(reply, "每日奖励领取")
        if (data?.granted === true) {
          const streak = Number.isInteger(data.consecutive_days) ? data.consecutive_days : before.streak
          ledgerPut({ resetAt: before.resetAt, state: "claimed" }, false)
          const pts = num(data.points)
          return { outcome: "claimed", streak, ...(pts !== undefined ? { credit: `${pts} 积分` } : {}), message: "QuWork 每日奖励领取成功" }
        }
      } catch {}
    }
    try {
      const after = await dailyStatus(getAuth)
      if (after.claimed && after.resetAt === before.resetAt) {
        ledgerPut({ resetAt: before.resetAt, state: "claimed" }, false)
        return { outcome: "done", streak: after.streak, message: "QuWork 已确认今日奖励到账" }
      }
    } catch {}
    if (reply) {
      const rejected = (reply.status >= 400 && reply.status < 500 && reply.status !== 408) || (reply.status >= 200 && reply.status < 300 && reply.body?.success !== undefined && !success(reply.body.success))
      if (rejected) {
        ledgerPut({ resetAt: before.resetAt, state: "rejected" }, false)
        let msg = "QuWork 每日奖励未领取"
        try {
          replyData(reply, "每日奖励领取")
        } catch (e) {
          msg = e.message
        }
        return { outcome: /验证码|人机|captcha/i.test(msg) ? "captcha" : "failed", message: msg }
      }
    }
    return { outcome: "inactive", streak: before.streak, message: "QuWork 领取结果待确认，请稍后查询；不会重复提交领取", until: new Date(Math.min(before.resetAt, Date.now() + 30 * 60e3)).toISOString() }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[ID] ??= { name: NAME, npm: "@ai-sdk/openai-compatible", api: BASE }
      cfg.provider[ID].models ??= {}
    },
    provider: {
      id: ID,
      async models() {
        const cfg = await loadCatalog()
        const out = {}
        const def = cfg?.defaultModel?.modelId
        for (const r of catalogRows(cfg)) {
          out[r.id] = {
            name: r.name || r.id,
            limit: { context: Number(r.contextWindow) > 0 ? Number(r.contextWindow) : 128000, output: Number(r.maxTokens) > 0 ? Number(r.maxTokens) : 32768 },
            tool_call: true,
            reasoning: isObj(r.reasoningEfforts),
            attachment: r.supportsImage === true,
            modalities: { input: r.supportsImage === true ? ["text", "image"] : ["text"], output: ["text"] },
            ...(isObj(r.reasoningEfforts) ? { reasoningEffortLevels: Object.keys(r.reasoningEfforts) } : {}),
            ...(r.id === def ? { isDefault: true } : {}),
          }
        }
        return out
      },
    },
    auth: {
      provider: ID,
      methods: [
        {
          type: "api",
          label: "粘贴 QuWork 凭证（JSON 或模型凭证 llmToken）",
          prompts: [
            { key: "credentials", type: "text", message: "凭证 JSON（含 accessToken、llmToken），或 .credentials.yaml 文本，或只填模型凭证 llmToken", placeholder: '{"accessToken":"…","llmToken":"…"}' },
            { key: "accessToken", type: "text", message: "登录凭证 accessToken（选填；JSON 已包含时不用填。没有它只能对话，不能查积分、续期和领每日奖励）", placeholder: "eyJ…", required: false },
          ],
          async authorize(inputs = {}) {
            let s
            try {
              const raw = String(inputs.credentials ?? inputs.key ?? "").trim()
              if (!raw) return { type: "failed", error: "请粘贴 QuWork 凭证" }
              s = parseText(raw)
              if (inputs.accessToken && String(inputs.accessToken).trim()) {
                s.accessToken = token(inputs.accessToken, "登录凭证")
                s.expiresAt = s.expiresAt ?? jwtExpiry(s.accessToken)
              }
              if (s.accessToken) {
                const user = replyData(await accountRequest("GET", PATHS.self, s.accessToken), "账号查询")
                if (!isObj(user)) return { type: "failed", error: "QuWork 账号信息格式异常" }
                s.user = userView(user)
              }
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const rec = recordOf(s)
            return { ...rec, type: "success" }
          },
        },
      ],
      async loader(getAuth) {
        if (!secretOf(await getAuth()).llmToken) return {}
        return {
          baseURL: BASE,
          apiKey: "quwork-llm",
          async fetch(reqInput, init = {}) {
            const request = reqInput instanceof Request ? new Request(reqInput, init) : null
            const url = new URL(request ? request.url : String(reqInput))
            const method = request ? request.method : init.method ?? "GET"
            if (!url.pathname.endsWith("/chat/completions") || method !== "POST") return errRes(404, "QuWork 渠道只提供 chat/completions", "not_found")
            let body
            try {
              body = JSON.parse(request ? await request.text() : typeof init.body === "string" ? init.body : await new Response(init.body).text())
            } catch {
              return errRes(400, "请求不是 JSON", "invalid_request_error")
            }
            if (!isObj(body)) return errRes(400, "QuWork 请求体必须是 JSON 对象", "invalid_request_error")
            const cfg = await loadCatalog()
            const want = String(body.model ?? "").replace(/^quwork\//, "")
            const row = catalogRows(cfg).find((r) => r.id === want)
            if (!row) return errRes(400, `QuWork 当前目录没有这个模型：${want}，请先刷新模型列表`, "model_not_found")
            let tok
            try {
              tok = await modelToken(getAuth)
            } catch (e) {
              return errRes(e?.status ?? 401, e?.message ?? String(e), "auth_error")
            }
            const out = buildBody(row, body)
            let res
            try {
              res = await fetch(`${modelOrigin()}/chat/completions`, {
                method: "POST",
                headers: { ...clientHeaders(), Authorization: `Bearer ${tok}`, "Content-Type": "application/json", Accept: out.stream ? "text/event-stream" : "application/json" },
                body: JSON.stringify(out),
                signal: request ? request.signal : init.signal,
              })
            } catch (e) {
              if (e?.name === "AbortError") throw e
              return errRes(502, `QuWork 上游请求失败：${e?.message ?? e}`)
            }
            if (res.ok) return res
            const raw = await res.text().catch(() => "")
            let b = {}
            try {
              b = JSON.parse(raw)
            } catch {
              b = { message: raw.slice(0, 300) }
            }
            const c = classify(res.status, b)
            const msg = (messageOf(b) || `HTTP ${res.status}`).split(tok).join("[已隐藏]")
            return errRes(c.status, `QuWork：${msg}`, c.type)
          },
        }
      },
      // usage.rs
      async usage(getAuth) {
        try {
          const data = replyData(await protectedRequest(getAuth, "GET", PATHS.self), "积分查询")
          if (!isObj(data)) throw new QuWorkError(502, "QuWork 积分返回格式异常")
          const ent = isObj(data.points_entitlement) ? data.points_entitlement : {}
          // amount 单位是百积分；points_entitlement 已经是积分，不能再乘 100
          const available = num(ent.total_points) ?? (num(data.amount) !== undefined ? Math.round(num(data.amount) * 100) : undefined)
          const windows = []
          const sub = isObj(ent.active_subscription) ? ent.active_subscription : null
          const plan = typeof sub?.plan_name === "string" ? sub.plan_name : undefined
          if (available !== undefined) windows.push({ name: "账号积分", balance: available, unit: "积分", display: `${available} 积分` })
          for (const [name, field] of [["限时积分", "limited_points"], ["永久积分", "permanent_points"]]) {
            const v = num(ent[field])
            if (v !== undefined) windows.push({ name, balance: v, unit: "积分", aside: true, display: `${v} 积分` })
          }
          if (sub) {
            const remain = num(sub.remaining_points)
            const total = num(sub.total_points)
            const exp = timestamp(sub.expires_at)
            windows.push({
              name: plan || "订阅积分",
              unit: "积分",
              aside: true,
              ...(total !== undefined && remain !== undefined ? { amount: Math.max(0, total - remain), limit: total } : remain !== undefined ? { balance: remain } : {}),
              display: remain !== undefined ? (total !== undefined ? `${remain} / ${total} 积分` : `${remain} 积分`) : "—",
              ...(exp ? { runsOutAt: exp } : {}),
            })
          }
          if (available === undefined && !windows.length) throw new QuWorkError(502, "QuWork 未返回可识别的积分余额，未将未知余额当作 0")
          const a = await getAuth()
          return { plan: plan ? `${NAME} · ${plan}` : NAME, user: a?.name, windows, ...(sub && timestamp(sub.expires_at) ? { until: timestamp(sub.expires_at) } : {}) }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      async checkin(getAuth) {
        try {
          return await runCheckin(getAuth)
        } catch (e) {
          const m = e?.message ?? String(e)
          return { outcome: /验证码|人机|captcha/i.test(m) ? "captcha" : e?.notConfigured ? "ineligible" : "failed", message: m }
        }
      },
    },
  }
}

export default QuWorkPlugin
export const _internal = { ID, parseText, parseCredentials, buildBody, classify, validateCatalog, timestamp, jwtExpiry }
