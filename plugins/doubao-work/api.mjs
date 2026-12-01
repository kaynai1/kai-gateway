// 豆包工作网页接口的公共部分：凭证解析、查询串、请求头、错误归类。
// 移植自 Agent2Providers crates/providers/src/providers/doubaowork/{api,accounts,client}.rs
// （那几份又改编自 EchoBird，MIT）。只做个人使用。

export const DEFAULT_BASE = "https://www.doubao.com"
// 测试时可用环境变量指到本地假服务器
export let BASE_URL = process.env.DOUBAO_WORK_BASE || DEFAULT_BASE
export function setBase(url) {
  BASE_URL = String(url || DEFAULT_BASE).replace(/\/+$/, "")
}
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36"
// 上游按 pc_version 下发模型菜单；只有 runtime_version 时会成功返回空菜单。
const DEFAULT_CLIENT_VERSION = "2.33.5"
// 控制面（启动配置 / 商业化 / 活动）按新版客户端身份请求（a2p doubaowork/api.rs）
const CONTROL_CLIENT_VERSION = "2.34.12"
export const controlPath = (p) => p === "/alice/basic/launch" || p === "/alice/user/launch" || p.startsWith("/alice/commerce/") || p.startsWith("/alice/ug/")
const clientVersion = (c, p) => (c.clientVersion && String(c.clientVersion).trim()) || (controlPath(p) ? CONTROL_CLIENT_VERSION : DEFAULT_CLIENT_VERSION)
const MAX_COOKIE_BYTES = 64 * 1024
const LABEL = "豆包工作："

export class DoubaoError extends Error {
  constructor(status, message, { code, upstreamCode } = {}) {
    super(message)
    this.status = status
    this.code = code
    this.upstreamCode = upstreamCode
  }
}
const err = (status, message, extra) => new DoubaoError(status, message, extra)

export function number(v) {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0 && Number.isInteger(v)) return v
  if (typeof v === "string" && /^\s*\d+\s*$/.test(v)) return Number(v.trim())
  return undefined
}
// quota.rs / crate::quota::number：允许小数，非负
export function fnum(v) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}
export function identifier(v) {
  if (typeof v === "string" && v.trim()) return v
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return String(v)
  return undefined
}
export const text = (o, k) => (typeof o?.[k] === "string" && o[k].trim() ? o[k].trim() : undefined)

// RFC3986 未保留字符之外全部百分号编码（与 api.rs encode 一致）
export function encode(s) {
  return [...new TextEncoder().encode(String(s))]
    .map((b) => (/[A-Za-z0-9\-._~]/.test(String.fromCharCode(b)) && b < 128 ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0")))
    .join("")
}

// ---- Cookie ---------------------------------------------------------------

const domainAllowed = (d) => {
  d = String(d).replace(/^\.+/, "")
  return d === "doubao.com" || d === "www.doubao.com"
}
const validPair = (name, value) =>
  !!name && !/[\x00-\x1f\x7f=;, ]/.test(name) && !/[\x00-\x1f\x7f;]/.test(value)

export function pairs(value) {
  const out = new Map()
  const src =
    value && typeof value === "object" && !Array.isArray(value)
      ? value.cookies ?? value.cookieHeader ?? value.cookie ?? value.token ?? value
      : value
  if (typeof src === "string") {
    let t = src.trim()
    if (/^cookie:/i.test(t)) t = t.slice(7).trim()
    if (t.length > MAX_COOKIE_BYTES) throw err(400, "豆包工作 Cookie 过长")
    if (t.startsWith("[") || t.startsWith("{")) {
      let parsed
      try {
        parsed = JSON.parse(t)
      } catch {
        throw err(400, "Cookie JSON 无法解析")
      }
      return pairs(parsed)
    }
    for (const part of t.split(";").map((s) => s.trim()).filter(Boolean)) {
      const i = part.indexOf("=")
      if (i < 0) throw err(400, "请粘贴完整 Cookie（含 sessionid=…），不能只填令牌值")
      const n = part.slice(0, i).trim()
      const v = part.slice(i + 1).trim()
      if (!validPair(n, v)) throw err(400, "Cookie 含非法字符")
      out.set(n, v)
    }
  } else if (Array.isArray(src)) {
    const now = Date.now() / 1000
    for (const row of src) {
      if ((typeof row?.domain === "string" && !domainAllowed(row.domain)) || (typeof row?.path === "string" && row.path !== "/")) continue
      const exp = typeof row?.expires === "number" ? row.expires : typeof row?.expirationDate === "number" ? row.expirationDate : undefined
      if (exp !== undefined && exp > 0 && exp <= now) continue
      const n = typeof row?.name === "string" ? row.name : ""
      const v = typeof row?.value === "string" ? row.value : ""
      if (!validPair(n, v)) throw err(400, "Cookie 列表含非法名称或值")
      out.set(n, v)
    }
  } else if (src && typeof src === "object") {
    for (const [n, v] of Object.entries(src)) if (typeof v === "string" && validPair(n, v)) out.set(n, v)
  } else {
    throw err(400, "缺少豆包工作 Cookie")
  }
  if (!["sessionid", "sessionid_ss"].some((n) => out.get(n))) throw err(401, "豆包工作 Cookie 缺少 sessionid，请重新登录后复制完整 Cookie")
  let size = 0
  for (const [n, v] of out) size += n.length + v.length + 3
  if (size > MAX_COOKIE_BYTES) throw err(400, "豆包工作 Cookie 过长")
  return out
}

export const cookieHeader = (cookie) =>
  [...pairs(cookie)].map(([n, v]) => `${n}=${v}`).join("; ")

// 设备号等值只收 ASCII 字母数字与 -_（client.rs usable）
export const usable = (v) => {
  const s = String(v ?? "").trim()
  return s && s.length <= 64 && /^[A-Za-z0-9_-]+$/.test(s) ? s : undefined
}

// 用户在「设备号」一栏里可以填纯数字，也可以粘贴一条完整的接口地址（从里面取 device_id / web_id / fp / pc_version）
export function parseExtra(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return {}
  if (usable(s)) return { deviceId: s }
  let q
  try {
    q = new URL(s.startsWith("http") ? s : "https://www.doubao.com/x?" + s.replace(/^\?/, "")).searchParams
  } catch {
    throw new DoubaoError(400, "设备号一栏请填纯数字 device_id，或粘贴一条完整的 www.doubao.com 接口地址")
  }
  const o = {}
  if (usable(q.get("device_id"))) o.deviceId = usable(q.get("device_id"))
  if (usable(q.get("web_id"))) o.webId = usable(q.get("web_id"))
  if (usable(q.get("fp"))) o.fingerprint = usable(q.get("fp"))
  if (usable(q.get("tea_uuid"))) o.teaUuid = usable(q.get("tea_uuid"))
  if (usable(q.get("web_tab_id"))) o.webTabId = usable(q.get("web_tab_id"))
  const pv = q.get("pc_version") || q.get("doubao_pc_version")
  if (pv && /^[0-9.]{1,20}$/.test(pv)) o.clientVersion = pv
  if (!Object.keys(o).length) throw new DoubaoError(400, "粘贴的地址里没有 device_id，请换一条 www.doubao.com 的接口请求地址")
  return o
}

// 已存账号 -> 发请求要的凭证（accounts.rs credentials 的简化版）
// auth: {type:"api", key:<Cookie>, metadata:{deviceId, webId, fingerprint, clientVersion, userAgent, ...}}
export function credentialsOf(auth) {
  if (!auth) throw err(401, "豆包工作未登录")
  const meta = auth.metadata ?? {}
  const cookie = auth.key ?? meta.cookie
  const p = pairs(String(cookie ?? ""))
  return {
    cookieHeader: [...p].map(([n, v]) => `${n}=${v}`).join("; "),
    deviceId: usable(meta.deviceId) ?? usable(p.get("device_id")),
    webId: usable(meta.webId) ?? usable(p.get("web_id")),
    fingerprint: meta.fingerprint ?? p.get("s_v_web_id") ?? p.get("fp"),
    clientVersion: meta.clientVersion,
    teaUuid: usable(meta.teaUuid),
    webTabId: usable(meta.webTabId),
    channel: meta.channel,
    chromiumVersion: meta.chromiumVersion,
    userAgent: meta.userAgent,
  }
}

export function headers(c, p = "") {
  const h = {
    cookie: c.cookieHeader,
    origin: BASE_URL.startsWith("http://127.0.0.1") || BASE_URL.startsWith("http://localhost") ? BASE_URL : DEFAULT_BASE,
    referer: `${DEFAULT_BASE}/chat/`,
    "user-agent": c.userAgent || USER_AGENT,
    "Agw-Js-Conv": "str",
  }
  if (controlPath(p)) {
    if (p.startsWith("/alice/ug/")) h.referer = `${DEFAULT_BASE}/pc/agent-explore`
    if (h["user-agent"].trim() === USER_AGENT) h["user-agent"] = `${USER_AGENT} SamanthaDoubaoWork/${clientVersion(c, p)}`
    h.accept = "application/json, text/plain, */*"
  }
  return h
}

export function endpoint(c, path) {
  const v = clientVersion(c, path)
  const control = controlPath(path)
  const q = [
    ["aid", "1044603"],
    ["real_aid", "1044603"],
    ["device_platform", "web"],
    ["version_code", "20800"],
    ["samantha_web", "1"],
    ["web_platform", "desktop"],
    ["doubao_device_platform", "desktop"],
    ["client_platform", "pc_client"],
    ["pkg_type", "release_version"],
    ["runtime", control ? "local_web" : "web"],
    ["runtime_version", "3.42.2"],
    ["pc_version", v],
    ["doubao_pc_version", v],
    ["use-olympus-account", "1"],
    ["language", "zh"],
    ["region", "CN"],
    ["sys_region", "CN"],
  ]
  if (c.webId) q.push(["web_id", c.webId])
  if (c.chromiumVersion) q.push(["chromium_version", c.chromiumVersion])
  if (c.channel) q.push(["channel", c.channel])
  if (c.deviceId) q.push(["device_id", c.deviceId])
  if (c.fingerprint && (control || !c.deviceId)) q.push(["fp", c.fingerprint])
  else if (c.deviceId) q.push(["fp", `verify_${c.deviceId}`])
  if (control) {
    if (c.teaUuid) q.push(["tea_uuid", c.teaUuid])
    if (c.webTabId) q.push(["web_tab_id", c.webTabId])
  }
  return `${BASE_URL}${path}?${q.map(([k, val]) => `${encode(k)}=${encode(val)}`).join("&")}`
}

// ---- 错误 -----------------------------------------------------------------

const labelOnce = (m) => (m.startsWith(LABEL) ? m : LABEL + m)

// 风控滑块：error_code=710022004 / "rate limited" 外壳，真类型在 extra.decision（一段 JSON 字符串）
export function riskVerify(value) {
  const extra = value?.extra && typeof value.extra === "object" ? value.extra : value
  const d = extra?.decision ?? value?.decision
  let parsed
  if (typeof d === "string" && d.length <= 64 * 1024) {
    try {
      parsed = JSON.parse(d)
    } catch {
      return undefined
    }
  } else if (d && typeof d === "object") parsed = d
  else return undefined
  if (parsed?.type !== "verify") return undefined
  return typeof parsed.verify_scene === "string" ? parsed.verify_scene : ""
}

export const SUBSCRIPTION_REQUIRED = "豆包工作官方确认当前账号不能使用此订阅专属模型；这不是登录过期，也不是已确认的请求频率限制"
export const MODEL_RESTRICTED = "豆包工作官方限制了当前模型的使用；请在官方客户端核对订阅与模型权限，未将限制提示当作正常回答"
// 本轮官方商业限制标记（restriction.rs）：只认 ext 里的拦截标记，不把订阅提示正文当成回答
const asObj = (v) => {
  if (v && typeof v === "object" && !Array.isArray(v)) return v
  if (typeof v === "string" && v.length <= 64 * 1024) {
    try {
      const o = JSON.parse(v)
      return o && typeof o === "object" && !Array.isArray(o) ? o : undefined
    } catch {}
  }
  return undefined
}
export function restriction(ext) {
  if (!ext || typeof ext !== "object") return undefined
  if (ext.not_in_chat_context !== "commerce_intake_block" && ext.expose_scene !== "commerce-moa-intake_cta") return undefined
  const snap = asObj(asObj(ext.inner_paywall_cta_param)?.snapshot)
  return snap && snap.user_tier === "free" && snap.is_free === false && snap.remaining_free_quota === false
    ? new DoubaoError(403, SUBSCRIPTION_REQUIRED, { code: "doubaowork_subscription_required" })
    : new DoubaoError(403, MODEL_RESTRICTED, { code: "doubaowork_model_restricted" })
}

export function upstreamError(status, value) {
  const detail =
    (value?.error_detail && typeof value.error_detail === "object" && value.error_detail) ||
    (value?.error && typeof value.error === "object" && value.error) ||
    value
  const scode = typeof detail?.code === "string" ? detail.code : typeof value?.code === "string" ? value.code : ""
  if (scode === "doubaowork_subscription_required") return new DoubaoError(403, SUBSCRIPTION_REQUIRED, { code: scode })
  if (scode === "doubaowork_model_restricted") return new DoubaoError(403, MODEL_RESTRICTED, { code: scode })
  const code = number(detail?.upstream_code) ?? number(value?.upstream_code) ?? number(detail?.code) ?? number(detail?.error_code) ?? number(value?.code) ?? number(value?.error_code)
  const message =
    ["message", "msg", "error_msg", "error_message", "detail"].map((k) => detail?.[k]).find((t) => typeof t === "string" && t.trim()) ??
    (typeof value === "string" ? value : "上游返回了无法解析的错误")
  const scene = riskVerify(value)
  if (scene !== undefined) {
    const s = scene.trim() ? `（场景 ${scene.trim()}）` : ""
    return new DoubaoError(
      429,
      labelOnce(
        `触发了豆包上游的人机验证${s}，不是账号额度问题（该账号当前所有模型都会被拦下）：请在该账号的豆包网页端发一条消息、完成滑块验证后重试；也可以等待约 30 分钟或更换出口网络再试。`,
      ),
      { code: "risk_verify", upstreamCode: code },
    )
  }
  const lower = message.toLowerCase()
  let st
  if (code === 710012001 || status === 401 || lower.includes("not logged in") || lower.includes("login required")) st = 401
  else if (status === 429 || code === 710022004) st = 429
  else if (status >= 400) st = status
  else st = 502
  return new DoubaoError(st, labelOnce(message), { upstreamCode: code })
}

// ---- 请求 -----------------------------------------------------------------

export async function jsonResponse(res, ug) {
  const raw = await res.text()
  if (raw.length > 8 * 1024 * 1024) throw err(502, "豆包工作控制面响应过大")
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw err(502, "豆包工作未返回有效 JSON，请检查登录态或稍后重试")
  }
  const code = number(value?.code)
  if (res.status < 200 || res.status >= 300 || (code !== undefined && code !== 0 && !(ug && code === 200))) throw upstreamError(res.status, value)
  return value
}

export async function send(c, path, body, { signal, fetchImpl = fetch } = {}) {
  let res
  try {
    res = await fetchImpl(endpoint(c, path), {
      method: "POST",
      headers: { ...headers(c, path), "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      redirect: "manual",
      signal: signal ?? AbortSignal.timeout(30000),
    })
  } catch (e) {
    throw err(502, "豆包工作网络请求失败：" + (e?.message ?? e))
  }
  return res
}

export async function post(c, path, body, opts) {
  return jsonResponse(await send(c, path, body, opts), path.startsWith("/alice/ug/"))
}

// accounts.rs identify：查账号身份，也用来验证 Cookie 是否有效
export async function identify(c, { signal } = {}) {
  const q = [
    ["account_sdk_source", "web"],
    ["sdk_version", "2.2.5"],
    ["aid", "582478"],
    ["real_aid", "582478"],
    ["device_platform", "web"],
    ["samantha_web", "1"],
    ["use-olympus-account", "1"],
  ]
  let res
  try {
    res = await fetch(`${BASE_URL}/passport/account/info/v2/?${q.map(([k, v]) => `${k}=${encode(v)}`).join("&")}`, {
      headers: headers(c),
      redirect: "manual",
      signal: signal ?? AbortSignal.timeout(20000),
    })
  } catch (e) {
    throw err(502, "豆包工作网络请求失败：" + (e?.message ?? e))
  }
  const value = await jsonResponse(res, false)
  if (typeof value?.message === "string" && value.message !== "success") throw err(401, "豆包工作登录态已失效，请重新登录")
  const data = value?.data && typeof value.data === "object" ? value.data : value
  const user = identifier(data?.user_id_str)
  if (!user) throw err(401, "豆包工作未返回账号身份，请重新登录")
  return {
    userId: user,
    enterpriseType: identifier(data?.passport_enterprise_user_type) ?? "0",
    name: typeof data?.name === "string" && data.name ? data.name : user,
    email: data?.email ?? undefined,
  }
}

// 北京时间日期键（beijing.rs today_key / date_key_of_ms）
export const beijingDay = (ms = Date.now()) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10)
