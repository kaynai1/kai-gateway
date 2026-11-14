// OfficeAce 果办（华为云 AgentArts / OfficeClaw）provider plugin for the kai gateway
// (OpenCode 1.x / magpie plugin shape, no npm deps).
//
// Logic re-implemented in JS from Agent2Providers
// crates/providers/src/providers/officeace (AGPL; personal use):
//   credentials.rs  两层凭据：网关 Basic（modelAppKey/modelAppSecret，不过期，转发用）
//                   + 控制面临时 AK/SK/securityToken/projectId（约 2 小时，额度/签到用）
//   oauth.rs        自助登录不需要桌面端：state → 浏览器登华为云 → 云端轮询取 code
//                   （回调落在云端，不回本机）→ STS 换临时凭据（PKCE + DPoP）→
//                   补 project_id → client-permission-validate 取 model_info（空则
//                   client-subscription 开通一次）→ 网关 Basic 那对；续期用同一把 DPoP 私钥
//   control.rs      控制面临期（到期前 30 分钟）自动续期，refresh token 一次性轮换、写回
//   chat.rs         上游恒流式：stream:true + include_usage；max_tokens≥16 时追加 1024 推理预算；
//                   Chat-Id / Session-Id / lang 关联头
//   mod.rs classify 81113/超体积 → 413；81111/81112/81114/0308/TPM/429 → 限流
//   models.rs       GET {base}/models（Basic），按官方客户端白名单收窄（-zx 归并），一个都不中就全列
//   subscription.rs GET /v1/subscription、POST /v1/subscription/bonus/claim（V11 签名，挂网关根）
//   checkin.rs      claim_daily_checkin = claim_bonus：一次领当天全部奖励（每日签到 + 新人礼）
//   onboarding.rs   claim_all：领完重查账本，逐活动算本次到账；按北京自然日记「今天已结算」台账
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { b64url, b64urlDecode, dpopProof, generateDpopKeyPair, sign } from "./signer.mjs"

const ID = "officeace"
const NAME = "OfficeAce 果办"

const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const CLOUD_BASE_DEFAULT = "https://agentarts.cn-southwest-2.myhuaweicloud.com"
const cloudBase = () => env("OFFICEACE_CLOUD_BASE", CLOUD_BASE_DEFAULT)
const authBase = () => env("OFFICEACE_AUTH_BASE", "https://auth.huaweicloud.com")
const tokenUrl = () => env("OFFICEACE_TOKEN_URL", "https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens")
const iamBase = () => env("OFFICEACE_IAM_BASE", "https://iam.myhuaweicloud.com")
const pollMs = () => Number(process.env.OFFICEACE_POLL_MS) || 2500
const CLIENT_ID = "pdp5_for_agentarts"
const REDIRECT_URI = `${CLOUD_BASE_DEFAULT}/v1/claw/auth/callback`
const REGION = "cn-southwest-2"
const LOGIN_TIMEOUT = 10 * 60_000
const REQUEST_TIMEOUT = 30_000
const SUB_TIMEOUT = 20_000
const EXPIRY_MARGIN = 30 * 60_000
const REASONING_ALLOWANCE = 1024
const TINY_MAX_TOKENS = 16
const CONTROL_TOKEN_EXPIRED = "officeace_control_token_expired"
const OFFICIAL_WHITELIST = ["glm-5", "glm-5.1", "glm-5.2", "glm-5.3", "deepseek-v4-flash-0731", "deepseek-v4.1-flash"]

// ── small helpers ──────────────────────────────────────────────────────────

const BJ = 8 * 3600e3
const pad = (n) => String(n).padStart(2, "0")
function beijingDay(now = Date.now()) {
  const d = new Date(now + BJ)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
const beijingMidnight = (now = Date.now()) => Math.floor((now + BJ) / 86400e3) * 86400e3 + 86400e3 - BJ
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v) => (typeof v === "string" ? v.trim() : "")
const pick = (o, keys) => {
  for (const k of keys) {
    const v = str(o?.[k])
    if (v) return v
  }
  return ""
}
// 上游数值常是字符串（"500"、"0.668…"）
const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) ? n : 0
}
const whole = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0)
const ms = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Date.parse(v.trim()) || 0 : 0)
const randomHex = (n) => randomBytes(n).toString("hex")

class OfficeAceError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    Object.assign(this, extra)
  }
}

// ── credentials.rs ─────────────────────────────────────────────────────────

export function normalizeBase(baseUrl) {
  const t = String(baseUrl ?? "").trim().replace(/\/+$/, "")
  if (!t) return ""
  return t.endsWith("/v2") ? t : `${t}/v2`
}
const gatewayRoot = (baseUrl) => String(baseUrl ?? "").trim().replace(/\/+$/, "").replace(/\/v2$/, "").replace(/\/+$/, "")
const basicAuth = (k, s) => `Basic ${Buffer.from(`${k}:${s}`).toString("base64")}`

// 账号 secret（metadata 里存的整份）→ 统一字段
function credentialOf(secret) {
  const s = isObj(secret) ? secret : {}
  return {
    baseUrl: pick(s, ["baseUrl", "base_url", "api_base", "apiBase"]),
    modelAppKey: pick(s, ["modelAppKey", "appKey", "model_app_key", "api_key"]),
    modelAppSecret: pick(s, ["modelAppSecret", "appSecret", "model_app_secret"]),
    accessKeyId: pick(s, ["accessKeyId", "access_key_id", "accessKey"]),
    secretAccessKey: pick(s, ["secretAccessKey", "secret_access_key", "secretKey"]),
    securityToken: pick(s, ["securityToken", "security_token"]),
    projectId: pick(s, ["projectId", "project_id"]),
    expiresAt: typeof s.expiresAt === "number" ? s.expiresAt : ms(s.expiresAt),
    refreshToken: pick(s, ["refreshToken", "refresh_token"]),
    dpopKeyPair: isObj(s.dpopKeyPair) ? s.dpopKeyPair : null,
  }
}
const canForward = (c) => !!(c.baseUrl && c.modelAppKey && c.modelAppSecret)
const hasControl = (c) => !!(c.accessKeyId && c.secretAccessKey)
const canRefresh = (c) => !!(c.refreshToken && c.dpopKeyPair)
const expiring = (c) => c.expiresAt > 0 && c.expiresAt - EXPIRY_MARGIN <= Date.now()
const signing = (c) => ({ accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, securityToken: c.securityToken, projectId: c.projectId })
function secretOfAuth(auth) {
  if (isObj(auth?.metadata) && (auth.metadata.modelAppKey || auth.metadata.baseUrl)) return auth.metadata
  try {
    const j = JSON.parse(auth?.key ?? "")
    if (isObj(j)) return j
  } catch {}
  return {}
}
function forwardCredential(auth) {
  const c = credentialOf(secretOfAuth(auth))
  if (!canForward(c)) throw new OfficeAceError(401, "OfficeAce 账号缺少网关凭据（需要 baseUrl 与 modelAppKey/modelAppSecret 两项），请重新登录", { signIn: "expired" })
  return c
}

// FNV-1a 64 → 16 hex 取前 12（账号 id：officeace-<hash>，与参考实现同算法）
function shortHash(input) {
  let h = 0xcbf29ce484222325n
  for (const b of Buffer.from(input, "utf8")) {
    h ^= BigInt(b)
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, "0").slice(0, 12)
}
const identityOf = (c) => (c.modelAppKey ? `officeace-${shortHash(`${normalizeBase(c.baseUrl)}|${c.modelAppKey}`)}` : "")

// ── oauth.rs ───────────────────────────────────────────────────────────────

const urlEscape = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
async function jsonFetch(url, init, what) {
  let res
  try {
    res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT) })
  } catch (e) {
    throw new OfficeAceError(502, `${what}失败：${e?.message ?? e}`)
  }
  const text = await res.text().catch(() => "")
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {}
  return { status: res.status, ok: res.ok, text, payload }
}
const fetchHeaders = (h) => Object.fromEntries(Object.entries(h).filter(([k]) => k.toLowerCase() !== "host"))

async function fetchState() {
  const r = await jsonFetch(`${cloudBase()}/v1/claw/auth/state`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: "{}" }, "向云端申请 state")
  const state = str(r.payload?.state)
  if (!state) throw new OfficeAceError(502, `云端没给出 state（HTTP ${r.status}）`)
  return state
}
function authorizeUrl(state, challenge) {
  const inner = `${authBase()}/authui/v1/oauth2/authorize?client_id=${CLIENT_ID}&code_challenge=${urlEscape(challenge)}&code_challenge_method=SHA-256&state=${urlEscape(state)}&scope=openid&redirect_uri=${urlEscape(REDIRECT_URI)}&response_type=code`
  return `${authBase()}/authui/login.html?service=${urlEscape(inner)}`
}
// 202 = 还没登完；404 = state 作废；200 = 拿到 code
async function pollCode(state) {
  const r = await jsonFetch(`${cloudBase()}/v1/claw/auth/code?state=${urlEscape(state)}`, { headers: { Accept: "application/json" } }, "轮询授权码")
  if (r.status === 202) return null
  if (r.status === 404) throw new OfficeAceError(400, "授权码已失效或 state 不认识，请重新发起登录")
  if (!r.ok) throw new OfficeAceError(400, `取授权码返回 HTTP ${r.status}`)
  if (r.payload?.error) throw new OfficeAceError(400, `云端拒绝：${r.payload.error_msg ?? r.payload.error}`)
  const code = str(r.payload?.code) || str(r.payload?.authorization_code)
  if (!code) throw new OfficeAceError(400, "云端说好了，但没给授权码")
  return code
}

// JWT（不验签，只取显示名）：顶层 preferred_username/name，内层 user_profile（base64 JSON）
function jwtIdentity(token) {
  const parts = String(token ?? "").split(".")
  if (parts.length < 2) return { userName: "", principalId: "" }
  let claims
  try {
    claims = JSON.parse(b64urlDecode(parts[1]).toString("utf8"))
  } catch {
    return { userName: "", principalId: "" }
  }
  let profile = null
  if (typeof claims?.user_profile === "string") {
    try {
      profile = JSON.parse(b64urlDecode(claims.user_profile.trim()).toString("utf8"))
    } catch {}
  }
  const principalId = str(profile?.principal_id) || str(claims?.principal_id)
  const userName = str(claims?.preferred_username) || str(claims?.name) || str(profile?.account_name)
  return { userName, principalId }
}
function responseIdentity(payload) {
  let fallback = { userName: "", principalId: "" }
  for (const f of ["id_token", "refresh_token"]) {
    const id = jwtIdentity(payload?.[f])
    if (id.userName) return id
    if (!fallback.principalId && id.principalId) fallback = id
  }
  return fallback
}

// 令牌端点：authorization_code 与 refresh_token 共用（表单 + DPoP 头）
async function tokenRequest(pair, fields, what) {
  const proof = await dpopProof(pair, "POST", tokenUrl())
  const form = fields.map(([k, v]) => `${urlEscape(k)}=${urlEscape(v)}`).join("&")
  const r = await jsonFetch(tokenUrl(), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", DPoP: proof }, body: form }, what)
  if (!r.ok) {
    const detail = r.payload?.error_description ?? r.payload?.error_msg ?? r.payload?.error ?? ""
    throw new OfficeAceError(r.status === 400 || r.status === 401 ? 401 : 502, `${what}被拒（HTTP ${r.status}）${detail ? `：${detail}` : ""}`)
  }
  const cr = r.payload?.credentials ?? {}
  const accessKeyId = str(cr.access_key_id)
  const secretAccessKey = str(cr.secret_access_key)
  if (!accessKeyId || !secretAccessKey) throw new OfficeAceError(502, `${what}：令牌端点没返回临时凭据`)
  const exp = ms(cr.expiration)
  return {
    accessKeyId,
    secretAccessKey,
    securityToken: str(cr.security_token),
    projectId: str(cr.project_id),
    expiresAt: exp > 0 ? exp : Date.now() + 2 * 3600e3,
    identity: responseIdentity(r.payload),
    refreshToken: str(r.payload?.refresh_token),
  }
}

async function signedJson(algorithm, method, url, { headers = [], body = "", credential, what }) {
  const h = sign({ algorithm, method, url, headers, body, credential, region: REGION })
  return jsonFetch(url, { method, headers: fetchHeaders(h), ...(method === "GET" ? {} : { body }) }, what)
}

async function resolveProjectId(cred) {
  try {
    const r = await signedJson("sdk", "GET", `${iamBase()}/v3/projects`, { credential: cred, what: "查询项目" })
    if (!r.ok) return ""
    const p = (r.payload?.projects ?? []).find((x) => x?.name === REGION && x?.enabled !== false && str(x?.id))
    return p ? str(p.id) : ""
  } catch {
    return ""
  }
}
async function fetchPermission(cred) {
  const r = await signedJson("sdk", "GET", `${cloudBase()}/v1/claw/client-permission-validate`, { headers: [["x-subscription-type", "v2"]], credential: cred, what: "权限校验" })
  if (!r.ok) throw new OfficeAceError(502, `权限校验失败（HTTP ${r.status}）：${r.payload?.error_msg ?? r.payload?.error_code ?? ""}`)
  const p = r.payload ?? {}
  const mi = [p.model_info, p.subscription?.model_info, p.modelInfo].find(isObj) ?? null
  return { accountId: str(p.account_id), principalId: str(p.principal_id), modelInfo: mi }
}
const PROMOTION_HINT = {
  "AgentArts.11000008": "邀请码无效",
  "AgentArts.11000009": "邀请码不存在或今日配额已用完",
  "AgentArts.00000104": "当前账号权限不足",
  "common.01010003": "当前账号权限不足",
  "common.01010004": "账号可能未实名认证或处于欠费状态",
}
async function subscribe(cred) {
  const r = await signedJson("sdk", "POST", `${cloudBase()}/v1/claw/client-subscription`, {
    headers: [
      ["Content-Type", "application/json;charset=utf8"],
      ["x-subscription-type", "v2"],
    ],
    body: "{}",
    credential: cred,
    what: "开通请求",
  })
  if (!r.ok) {
    const code = str(r.payload?.error_code)
    if (PROMOTION_HINT[code]) throw new OfficeAceError(400, `该账号尚未开通果办服务（${PROMOTION_HINT[code]}）：请先在 OfficeAce 客户端完成开通，再回来重新登录`)
    throw new OfficeAceError(400, `开通失败（HTTP ${r.status}）：${r.payload?.error_msg ?? r.payload?.error_message ?? code}`)
  }
  if (!isObj(r.payload?.model_info)) throw new OfficeAceError(502, "开通成功但云端仍未返回模型网关信息，请稍后重试")
  return r.payload.model_info
}
function gatewayOf(modelInfo) {
  const ai = modelInfo?.model_auth_info ?? {}
  const key = str(ai.model_app_key)
  const secret = str(ai.model_app_secret)
  if (!key || !secret) throw new OfficeAceError(502, "云端返回了模型信息，但缺少模型网关凭据（model_app_key / model_app_secret）")
  const raw = str(modelInfo?.model_api_url_base)
  // 参考实现一律补 https://；测试时允许本地 http 假服务器
  const scheme = process.env.OFFICEACE_ALLOW_HTTP === "1" && /^http:\/\//i.test(raw) ? "http://" : "https://"
  const host = raw.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
  return { baseUrl: host ? `${scheme}${host.endsWith("/v2") ? host : `${host}/v2`}` : "", modelAppKey: key, modelAppSecret: secret }
}

async function finishLogin(code, verifier, pair) {
  const t = await tokenRequest(
    pair,
    [
      ["client_id", CLIENT_ID],
      ["code", code],
      ["code_verifier", verifier],
      ["grant_type", "authorization_code"],
      ["redirect_uri", REDIRECT_URI],
    ],
    "换取临时凭据",
  )
  const cred = { accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey, securityToken: t.securityToken, projectId: t.projectId }
  if (!cred.projectId) cred.projectId = await resolveProjectId(cred)
  const perm = await fetchPermission(cred)
  const modelInfo = perm.modelInfo ?? (await subscribe(cred))
  const gw = gatewayOf(modelInfo)
  const secret = {
    ...gw,
    accessKeyId: cred.accessKeyId,
    secretAccessKey: cred.secretAccessKey,
    securityToken: cred.securityToken,
    projectId: cred.projectId,
    expiresAt: t.expiresAt,
    refreshToken: t.refreshToken,
    dpopKeyPair: pair,
    source: "oauth",
  }
  const principal = t.identity.principalId || perm.principalId
  if (t.identity.userName) secret.accountName = t.identity.userName
  if (perm.accountId) secret.accountId = perm.accountId
  if (principal) secret.principalId = principal
  return secret
}

// ── control.rs：控制面续期（refresh token 一次性轮换，同账号串行）─────────────

async function refreshControl(c) {
  if (!c.refreshToken) throw new OfficeAceError(400, "OfficeAce 账号没有 refresh token（只导入了网关凭据）：控制面凭据无法续期，额度/签到需要用「华为云网页登录」重新登录一次")
  if (!c.dpopKeyPair) throw new OfficeAceError(400, "OfficeAce 账号缺少 DPoP 私钥，无法续期：请重新登录一次")
  const t = await tokenRequest(
    c.dpopKeyPair,
    [
      ["client_id", CLIENT_ID],
      ["grant_type", "refresh_token"],
      ["refresh_token", c.refreshToken],
    ],
    "OfficeAce 续期",
  )
  if (!t.refreshToken) throw new OfficeAceError(401, "OfficeAce 续期响应缺少新的 refresh_token，旧令牌可能已被消费，请重新登录")
  return { accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey, securityToken: t.securityToken, projectId: t.projectId || c.projectId, expiresAt: t.expiresAt, refreshToken: t.refreshToken }
}

// ── subscription.rs ────────────────────────────────────────────────────────

async function subCall(c, method, p, body) {
  if (!hasControl(c)) throw new OfficeAceError(400, "OfficeAce 账号只有网关凭据、没有控制面凭据（AK/SK）：积分 / 签到查不了，用「华为云网页登录」登录一次即可", { notConfigured: true })
  const root = gatewayRoot(c.baseUrl)
  if (!root) throw new OfficeAceError(400, "OfficeAce 账号缺少模型网关基址")
  const payload = body === undefined ? "" : JSON.stringify(body)
  const headers = [["x-subscription-type", "v2"]]
  if (body !== undefined) headers.push(["Content-Type", "application/json"])
  const r = await signedJson("v11", method, `${root}${p}`, { headers, body: payload, credential: signing(c), what: "OfficeAce 订阅请求" })
  const code = str(r.payload?.error_code)
  const msg = String(r.payload?.error_msg ?? "").toLowerCase()
  const tokenExpired = (code === "APIG.0602" && msg.includes("security token has expired")) || code === "APIG.1002"
  if (tokenExpired || r.status === 401 || r.status === 403)
    throw new OfficeAceError(r.status || 401, "OfficeAce 控制面凭据已失效（临时 AK/SK 会过期）：请重新登录一次", tokenExpired ? { code: CONTROL_TOKEN_EXPIRED } : {})
  if (r.status !== 200) throw new OfficeAceError(r.status, `OfficeAce 订阅接口返回 HTTP ${r.status}：${r.text.replace(/\s+/g, " ").slice(0, 240)}`)
  if (!isObj(r.payload)) throw new OfficeAceError(502, "OfficeAce 订阅接口响应不是合法 JSON")
  return r.payload
}
function bonusesOf(sub) {
  const rows = Array.isArray(sub?.bonus_skus) ? sub.bonus_skus : []
  return rows
    .map((x) => {
      const key = str(x?.activity_id) || str(x?.cbc_resource_id) || str(x?.activity_name)
      if (!key) return null
      const total = num(x?.points)
      const used = num(x?.current_value)
      return { key, name: str(x?.activity_name) || key, total, used, remaining: Math.max(0, total - used), expiresAt: ms(x?.expired_time) }
    })
    .filter(Boolean)
}
const remainingMap = (sub) => new Map(bonusesOf(sub).map((b) => [b.key, b.remaining]))
export function summarize(sub, now = Date.now()) {
  let planTotal = 0
  let planUsed = 0
  let planName = ""
  let planExpire = 0
  let searchTotal = 0
  let searchUsed = 0
  for (const sku of Array.isArray(sub?.skus) ? sub.skus : []) {
    for (const q of Array.isArray(sku?.quotas) ? sku.quotas : []) {
      const exp = ms(q?.expired_time)
      if (exp > 0 && exp <= now) continue
      if (q?.sku_attr_code === "officeace_points") {
        planTotal += num(q.sku_value)
        planUsed += num(q.current_value)
      } else if (q?.sku_attr_code === "online_search_count") {
        searchTotal += num(q.sku_value)
        searchUsed += num(q.current_value)
      }
    }
    if (!planName) planName = str(sku?.sku_name)
    const e = ms(sku?.expired_time)
    if (e > 0 && (!planExpire || e < planExpire)) planExpire = e
  }
  const live = bonusesOf(sub).filter((b) => !b.expiresAt || b.expiresAt > now)
  const bonusTotal = live.reduce((s, b) => s + b.total, 0)
  const bonusUsed = live.reduce((s, b) => s + b.used, 0)
  const planRemaining = whole(planTotal - planUsed)
  const bonusRemaining = whole(bonusTotal - bonusUsed)
  return {
    available: planRemaining + bonusRemaining,
    planName: planName || NAME,
    status: str(sub?.subscribe_status),
    planExpire,
    planTotal,
    planUsed,
    planRemaining,
    bonusTotal,
    bonusRemaining,
    bonusSoonest: live.map((b) => b.expiresAt).filter((x) => x > 0).sort((a, b) => a - b)[0] ?? 0,
    search: searchTotal > 0 ? { total: searchTotal, remaining: whole(searchTotal - searchUsed) } : null,
  }
}

// ── models.rs ──────────────────────────────────────────────────────────────

const canonicalId = (id) => (id.toLowerCase().endsWith("-zx") ? id.slice(0, -3) : id)
export function applyWhitelist(models) {
  const kept = []
  for (const m of models) {
    const canon = canonicalId(m.id)
    const key = canon.toLowerCase()
    if (!OFFICIAL_WHITELIST.includes(key)) continue
    const variant = canon !== m.id
    const entry = variant ? { ...m, id: canon, name: canon } : m
    const i = kept.findIndex((k) => k.key === key)
    if (i < 0) kept.push({ key, variant, entry })
    else if (kept[i].variant && !variant) kept[i] = { key, variant, entry }
  }
  return kept.length ? kept.map((k) => k.entry) : models
}
async function fetchModels(c) {
  const r = await jsonFetch(`${normalizeBase(c.baseUrl)}/models`, { headers: { Authorization: basicAuth(c.modelAppKey, c.modelAppSecret), Accept: "application/json" }, signal: AbortSignal.timeout(20_000) }, "OfficeAce 模型目录查询")
  if (r.status === 401 || r.status === 403) throw new OfficeAceError(401, `OfficeAce 模型目录拒绝了这对网关凭据（HTTP ${r.status}）`, { signIn: "expired" })
  if (!r.ok) throw new OfficeAceError(r.status, `OfficeAce 模型目录返回 HTTP ${r.status}`)
  const rows = Array.isArray(r.payload?.data) ? r.payload.data : Array.isArray(r.payload) ? r.payload : []
  const models = rows
    .map((x) => {
      const id = str(x?.id)
      if (!id) return null
      return { id, name: str(x?.display_name) || id, context: Number.isInteger(x?.context_window) ? x.context_window : 0 }
    })
    .filter(Boolean)
  if (!models.length) throw new OfficeAceError(502, "OfficeAce 模型目录为空或格式不认识（保留现有清单）")
  return applyWhitelist(models)
}

// ── chat.rs + classify ─────────────────────────────────────────────────────

export function prepareBody(clientBody) {
  const body = isObj(clientBody) ? structuredClone(clientBody) : {}
  body.stream = true // 上游恒流式；非流式请求由本插件聚合
  if (Number.isInteger(body.max_tokens) && body.max_tokens >= TINY_MAX_TOKENS) body.max_tokens += REASONING_ALLOWANCE
  body.stream_options = { ...(isObj(body.stream_options) ? body.stream_options : {}) }
  if (!("include_usage" in body.stream_options)) body.stream_options.include_usage = true
  return body
}
const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const errRes = (status, message, type = "officeace_error") => jsonRes(status, { error: { message, type } })
export function classifyFailure(status, text) {
  const lower = text.toLowerCase()
  if (["81113", "exceeds the maximum size", "requestentitytoolarge", "payload too large", "request body is too large", "request body is too long"].some((m) => lower.includes(m)))
    return errRes(413, `请求超过上游上限：${text.slice(0, 600)}（拒的是 messages 的条数，上游实测上限 5000 条，与 token 数无关：要减少条数，光把每条改短没用）`, "request_too_large")
  if (status === 429 || ["81111", "81112", "81114", "0308", "tpm", "rate limit", "too many requests"].some((m) => lower.includes(m)))
    return errRes(429, `OfficeAce 限流或额度不足（上游返回 ${status}: ${text.slice(0, 600)}）`, "rate_limited")
  if (status === 401 || status === 403 || /APIG\.100[129]/.test(text)) return errRes(401, `OfficeAce 网关凭据失效（上游返回 ${status}: ${text.slice(0, 600)}），请重新登录`, "authentication_error")
  return errRes(status >= 400 ? status : 502, `上游返回 ${status}: ${text.slice(0, 2000) || "上游错误"}`)
}

// 上游 SSE（OpenAI chunk）→ 一个 chat.completion
async function aggregate(res, model) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let id = ""
  let created = Math.floor(Date.now() / 1000)
  let upstreamModel = ""
  let content = ""
  let reasoning = ""
  let finish = null
  let usage
  const tools = []
  const take = (line) => {
    if (!line.startsWith("data:")) return
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") return
    let j
    try {
      j = JSON.parse(data)
    } catch {
      return
    }
    if (j?.error) throw new OfficeAceError(502, `OfficeAce 流内错误：${j.error.message ?? JSON.stringify(j.error)}`)
    id ||= j.id ?? ""
    if (j.created) created = j.created
    upstreamModel ||= j.model ?? ""
    if (j.usage) usage = j.usage
    for (const ch of j.choices ?? []) {
      const d = ch.delta ?? {}
      if (typeof d.content === "string") content += d.content
      if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content
      for (const t of d.tool_calls ?? []) {
        const i = t.index ?? tools.length
        tools[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } }
        if (t.id) tools[i].id = t.id
        if (t.function?.name) tools[i].function.name += t.function.name
        if (t.function?.arguments) tools[i].function.arguments += t.function.arguments
      }
      if (ch.finish_reason) finish = ch.finish_reason
    }
  }
  for (;;) {
    const r = await reader.read()
    buf += r.done ? dec.decode() : dec.decode(r.value, { stream: true })
    const lines = buf.split(/\r?\n/)
    buf = r.done ? "" : lines.pop()
    for (const l of lines) take(l)
    if (r.done) break
  }
  const message = { role: "assistant", content: tools.length && !content ? null : content }
  if (reasoning) message.reasoning_content = reasoning
  if (tools.length) message.tool_calls = tools.filter(Boolean)
  return { id: id || `chatcmpl-${randomHex(12)}`, object: "chat.completion", created, model: model || upstreamModel, choices: [{ index: 0, message, finish_reason: finish ?? "stop" }], ...(usage ? { usage } : {}) }
}

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : b == null ? "" : new TextDecoder().decode(b)
}

// ── 台账（onboarding.rs 的按天 ledger）─────────────────────────────────────

function ledgerPath(dir, account) {
  return path.join(dir, `ledger-${String(account).replace(/[^A-Za-z0-9_.-]+/g, "_")}.json`)
}
function readLedger(dir, account) {
  try {
    const v = JSON.parse(readFileSync(ledgerPath(dir, account), "utf8"))
    if (v?.day === beijingDay()) return v
  } catch {}
  return { day: beijingDay(), items: [], all: false }
}
function writeLedger(dir, account, ledger) {
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(ledgerPath(dir, account), JSON.stringify(ledger))
  } catch {}
}

// ── the plugin ─────────────────────────────────────────────────────────────

const PASTE_HELP_BASE = "模型网关基址（必填）：OfficeAce 的 model_api_url_base，例如 https://xxxx.myhuaweicloud.com/v2（也可以直接把含 baseUrl / modelAppKey / modelAppSecret 的整段 JSON 贴在这一格）"

export async function OfficeAceServerPlugin(input = {}) {
  const dataDir = path.join(input.directory ?? process.cwd(), "officeace")
  const accountKey = () => {
    try {
      return input.magpie?.account?.(ID) ?? ID
    } catch {
      return ID
    }
  }
  const log = (message) => {
    try {
      input?.client?.app?.log?.({ body: { service: ID, level: "info", message } })
    } catch {}
  }
  const locks = new Map()
  const withLock = (k, fn) => {
    const prev = locks.get(k) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    locks.set(
      k,
      run.catch(() => {}),
    )
    return run
  }
  const persist = async (auth, nextSecret) => {
    await input?.client?.auth?.set?.({ path: { id: ID }, body: { ...auth, metadata: nextSecret } })
  }

  // control.rs credential_of / refresh：临期就续期并写回账号
  async function controlCredential(getAuth, { force = false } = {}) {
    const auth = await getAuth()
    const c = credentialOf(secretOfAuth(auth))
    if (!force && !(expiring(c) && canRefresh(c))) return c
    return withLock(accountKey(), async () => {
      const latest = await getAuth()
      const s = secretOfAuth(latest)
      const cur = credentialOf(s)
      // 别的请求已经续过了：直接用
      if (cur.refreshToken !== c.refreshToken || (!force && !expiring(cur))) return cur
      const renewed = await refreshControl(cur)
      const next = { ...s, ...renewed }
      await persist(latest, next)
      log("控制面凭据已续期")
      return credentialOf(next)
    })
  }
  async function withRenewal(getAuth, fn) {
    let c = await controlCredential(getAuth)
    try {
      return await fn(c)
    } catch (e) {
      if (e?.code !== CONTROL_TOKEN_EXPIRED || !canRefresh(c)) throw e
      c = await controlCredential(getAuth, { force: true })
      return fn(c)
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[ID] ?? {}
      cfg.provider[ID] = { name: NAME, npm: "@ai-sdk/openai-compatible", api: "https://officeace.invalid/v2", ...was, models: { ...(was.models ?? {}) } }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        if (!auth) return p.models
        const c = forwardCredential(auth)
        const list = await fetchModels(c)
        return Object.fromEntries(list.map((m) => [m.id, { name: m.name, tool_call: true, ...(m.context ? { limit: { context: m.context, output: 0 } } : {}) }]))
      },
    },
    auth: {
      provider: ID,
      methods: [
        {
          type: "oauth",
          label: "华为云网页登录（服务器可用，自动取回凭据）",
          // oauth.rs：云端回调 + 轮询取 code，全程不需要本机回调端口
          async authorize() {
            let state, verifier, pair
            try {
              state = await fetchState()
              verifier = b64url(randomBytes(32))
              pair = await generateDpopKeyPair()
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
            return {
              url: authorizeUrl(state, challenge),
              method: "auto",
              instructions: "打开链接，用华为云账号登录并同意授权。授权结果由华为云端转交，这里每 2.5 秒自动查询一次，完成后自动保存账号（不需要粘贴任何回调地址）。10 分钟内有效。",
              callback: async () => {
                const deadline = Date.now() + LOGIN_TIMEOUT
                let code = null
                while (!code) {
                  if (Date.now() > deadline) return { type: "failed", error: "等待华为云授权超时（10 分钟），请重新发起登录" }
                  code = await pollCode(state)
                  if (!code) await new Promise((r) => setTimeout(r, pollMs()))
                }
                const secret = await finishLogin(code, verifier, pair)
                const c = credentialOf(secret)
                const id = identityOf(c)
                const name = str(secret.accountName) || str(secret.principalId) || str(secret.accountId) || `OfficeAce ${id.slice(-8)}`
                return { type: "success", key: c.modelAppKey, accountId: name, metadata: { ...secret, id, name } }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴网关凭据（baseUrl + modelAppKey / modelAppSecret，只能对话）",
          prompts: [
            { key: "baseUrl", message: PASTE_HELP_BASE, placeholder: "https://…/v2  或  {\"baseUrl\":…,\"modelAppKey\":…,\"modelAppSecret\":…}" },
            { key: "appKey", message: "modelAppKey（OfficeAce 的 model_app_key）", placeholder: "model_app_key", required: false },
            { key: "appSecret", message: "modelAppSecret（OfficeAce 的 model_app_secret）", placeholder: "model_app_secret", required: false },
          ],
          // mod.rs normalize：网关 Basic 那对必须齐；控制面那半可选（JSON 里带了就收下）
          async authorize(inputs = {}) {
            let secret = {}
            const first = String(inputs.baseUrl ?? "").trim()
            if (first.startsWith("{")) {
              try {
                secret = JSON.parse(first)
              } catch {
                return { type: "failed", error: "不是合法 JSON（要包含 baseUrl 与 modelAppKey / modelAppSecret）" }
              }
            } else secret = { baseUrl: first, modelAppKey: inputs.appKey, modelAppSecret: inputs.appSecret }
            const c = credentialOf(secret)
            if (!canForward(c)) return { type: "failed", error: "OfficeAce 账号缺少网关凭据（需要 baseUrl 与 modelAppKey/modelAppSecret 两项）" }
            try {
              await fetchModels(c)
            } catch (e) {
              if (e?.status === 401) return { type: "failed", error: e.message }
              log(`粘贴凭据校验时模型目录不可用（不阻断）：${e?.message ?? e}`)
            }
            const clean = { baseUrl: normalizeBase(c.baseUrl), modelAppKey: c.modelAppKey, modelAppSecret: c.modelAppSecret, source: "paste" }
            for (const k of ["accessKeyId", "secretAccessKey", "securityToken", "projectId", "refreshToken"]) if (c[k]) clean[k] = c[k]
            if (c.expiresAt) clean.expiresAt = c.expiresAt
            if (c.dpopKeyPair) clean.dpopKeyPair = c.dpopKeyPair
            const id = identityOf(c)
            const name = str(secret.name) || str(secret.accountName) || `OfficeAce ${c.modelAppKey.slice(0, 6)}`
            const result = { type: "success", key: c.modelAppKey, accountId: name, metadata: { ...clean, id, name } }
            return {
              url: "",
              method: "auto",
              instructions: hasControl(c) ? `已收下网关凭据与控制面凭据：${name}` : `已收下网关凭据：${name}（没有控制面凭据，积分 / 签到不可用；需要的话改用「华为云网页登录」）`,
              callback: async () => result,
            }
          },
        },
      ],
      async loader(getAuth) {
        const c0 = forwardCredential(await getAuth())
        return {
          baseURL: normalizeBase(c0.baseUrl),
          apiKey: "officeace-basic",
          async fetch(reqInput, init = {}) {
            const url = new URL(typeof reqInput === "string" ? reqInput : reqInput instanceof URL ? reqInput.href : reqInput.url)
            const c = forwardCredential(await getAuth())
            const headers = { Authorization: basicAuth(c.modelAppKey, c.modelAppSecret), Accept: "*/*" }
            if (!url.pathname.endsWith("/chat/completions")) return fetch(url, { ...init, headers: { ...headers, ...(init.headers ?? {}) } })
            let clientBody
            try {
              clientBody = JSON.parse(await bodyText(reqInput, init))
            } catch {
              return errRes(400, "请求不是 JSON")
            }
            const wantStream = clientBody?.stream === true
            const body = prepareBody(clientBody)
            let res
            try {
              res = await fetch(`${normalizeBase(c.baseUrl)}/chat/completions`, {
                method: "POST",
                headers: { ...headers, "Content-Type": "application/json", "Chat-Id": randomHex(16), "Session-Id": randomHex(16), lang: "en" },
                body: JSON.stringify(body),
                signal: init.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined),
              })
            } catch (e) {
              if (e?.name === "AbortError") throw e
              return errRes(502, `OfficeAce 请求失败：${e?.message ?? e}`)
            }
            if (!res.ok) return classifyFailure(res.status, await res.text().catch(() => ""))
            if (wantStream) return res
            try {
              return jsonRes(200, await aggregate(res, clientBody?.model))
            } catch (e) {
              return errRes(e?.status ?? 502, e?.message ?? String(e))
            }
          },
        }
      },
      // balance.rs：订阅快照（V11）
      async usage(getAuth) {
        try {
          const a = await getAuth()
          const sub = await withRenewal(getAuth, (c) => subCall(c, "GET", "/v1/subscription"))
          const s = summarize(sub)
          const windows = []
          if (s.planTotal > 0) {
            windows.push({
              name: s.planName,
              unit: "积分",
              limit: s.planTotal,
              amount: Math.min(s.planTotal, s.planUsed),
              used: Math.min(100, Math.round((s.planUsed / s.planTotal) * 1000) / 10),
              display: `剩 ${s.planRemaining} / ${whole(s.planTotal)} 积分`,
              ...(s.planExpire ? { resetsAt: s.planExpire } : {}),
            })
          }
          windows.push({ name: "奖励积分", unit: "积分", balance: s.bonusRemaining, display: `${s.bonusRemaining} 积分`, aside: windows.length > 0, ...(s.bonusSoonest ? { runsOutAt: s.bonusSoonest } : {}) })
          if (s.search) windows.push({ name: "联网搜索", unit: "次", display: `剩 ${s.search.remaining} / ${whole(s.search.total)} 次`, aside: true })
          return { plan: `${NAME}${s.status ? ` · ${s.status}` : ""}`, user: a?.metadata?.name || a?.accountId, windows, available: s.available }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept", windows: [] }
        }
      },
      // checkin.rs claim_daily_checkin（claim_bonus）+ onboarding.rs claim_all 同一次完成
      async checkin(getAuth) {
        let c
        try {
          c = await controlCredential(getAuth)
        } catch (e) {
          return { outcome: "failed", message: String(e?.message ?? e) }
        }
        if (!canForward(c)) return { outcome: "failed", message: "OfficeAce 账号缺少网关基址，请重新登录" }
        if (!hasControl(c)) return { outcome: "ineligible", message: "这个账号只导入了网关凭据，没有控制面凭据：签到要用「华为云网页登录」登录一次" }
        try {
          const before = await withRenewal(getAuth, (x) => subCall(x, "GET", "/v1/subscription")).catch(() => null)
          const claimed = await withRenewal(getAuth, (x) => subCall(x, "POST", "/v1/subscription/bonus/claim", {}))
          const newly = bonusesOf(claimed)
          // claim 响应只带本次新发放的条目：重查一次拿全量账本（查不到就用 claim 响应）
          const after = (await withRenewal(getAuth, (x) => subCall(x, "GET", "/v1/subscription")).catch(() => null)) ?? claimed
          const prev = before ? remainingMap(before) : null
          const gains = []
          for (const b of bonusesOf(after)) {
            const g = prev ? (prev.has(b.key) ? Math.max(0, b.remaining - prev.get(b.key)) : b.remaining) : 0
            if (g > 0) gains.push({ name: b.name, gained: g })
          }
          const ledger = readLedger(dataDir, accountKey())
          const settledBefore = ledger.all
          ledger.all = true
          for (const b of bonusesOf(after)) if (!ledger.items.includes(b.key)) ledger.items.push(b.key)
          writeLedger(dataDir, accountKey(), ledger)
          const total = gains.reduce((s, x) => s + x.gained, 0)
          const s = summarize(after)
          const balance = `（当前可用 ${s.available} 积分）`
          if (!prev) return { outcome: "claimed", message: `已签到（领取前的余额没读到，算不出本次到账）${balance}` }
          if (total > 0)
            return {
              outcome: "claimed",
              credit: `${whole(total) || total} 积分`,
              message: `已领取 ${gains.map((x) => `${x.name} +${whole(x.gained) || x.gained}`).join("、")}${balance}`,
            }
          const why = newly.length ? "奖励已在账上" : settledBefore ? "今天已经结算过" : "今天的奖励已发放（官方客户端会自动领），无需重复领取"
          return { outcome: "done", message: `${why}${balance}` }
        } catch (e) {
          return { outcome: "failed", message: String(e?.message ?? e) }
        }
      },
    },
  }
}

export const _internal = { ID, NAME, beijingDay, normalizeBase, gatewayRoot, shortHash, identityOf, applyWhitelist, prepareBody, classifyFailure, summarize, jwtIdentity, authorizeUrl }
