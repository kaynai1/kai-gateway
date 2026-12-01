// KukuAI 库库（百度文库「库库 AI / GenFlowPro」，kuku.baidu.com）provider plugin
// for the kai gateway (OpenCode 1.x / magpie plugin shape, no npm deps).
//
// Logic re-implemented in JS from Agent2Providers
// crates/providers/src/providers/kuku (AGPL; personal use):
//   credentials.rs  登录态 = Cookie：BDUSS（必填）+ STOKEN + 同会话其余 Cookie
//                   （BAIDUID / PTOKEN …），gfprotpl=genflowpro 恒附加不存
//   engine.rs       BDUSS + PTOKEN → passport /v3/login/api/auth 换发
//                   genflowpro 作用域的 STOKEN（纯 MD5 签名）
//   session.rs      userreport → {bdstoken, uinfo, uk}，600 秒缓存；errno≠0 时
//                   先换发业务 STOKEN 再重试一次
//   models.rs       /wenchain/genflowpro/model/list（status.code 包络）+ 静态兜底；
//                   未知模型显式回退 auto
//   chat.rs         sendmsg 建会话 → idallochstr 分配算力 + sessionswitch（容错）→
//                   sse/getchatcontent；多轮历史拍平成一条 prompt，只做文本，不注入工具
//   balance.rs      /bizapi/gfpro/getgfvipremain → data.list[assetName=token].totalPoint
//   checkin.rs      claim_daily_checkin：先「库库 30 天签到」（signin_thirty_days：
//                   conf → homepage → getJsToken → signin），活动不可用时回落旧
//                   「免费领积分」任务（freepoint homenew + taskComplete LOGIN/CHAT）
// 网页登录 / 导入本机客户端 Cookies 都要桌面；服务器上只做「粘贴 Cookie」。
import { createHash, randomUUID } from "node:crypto"

const ID = "kuku"
const NAME = "KukuAI 库库"

// 上游地址写死；环境变量只给测试指向本地假服务器
const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const base = () => env("KUKU_BASE_URL", "https://kuku.baidu.com")
const passportAuthUrl = () => env("KUKU_PASSPORT_AUTH_URL", "https://passport.baidu.com/v3/login/api/auth")
const FAKE_BASE = "https://kuku.invalid/v1"

const APP_ID = 123971023
const CHANNEL = "chunlei"
const WEB_QUERY = "clienttype=400&app_id=123971023&web=1&channel=chunlei&version=1.4.4"
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36"
const ENGINE_UA = "genflow;1.6.5;PC;PC-Windows;10.0.26200;GenFlowPro"
const ENGINE_SIGN_KEY = "34868b316de55815273b2616954b0286"
const DEFAULT_MODEL = "auto"
const THINK_MODE = 3
const CHANNEL_NAME = "kuku_web_genflowpro_v1"
const SESSION_TTL = 600_000
const CATALOG_TTL = 10 * 60_000
const ACTIVITY_REFERER = "https://kuku.baidu.com/operation/activitys/kukuPcSignAct/main"
const activityUrl = () => `${base()}/operation/activitys/kukuPcSignAct/main`
const ACTIVITY_AID = 15459
const ACTIVITY_SIGN_POINT = 10
const DAILY_TASKS = [
  ["LOGIN", "每日登录"],
  ["CHAT", "完成一次对话"],
]
const FALLBACK_MODELS = [
  "auto",
  "gateway-deepseek-v4.1-flash-tencent",
  "gateway-deepseek-v4-pro-tencent",
  "gateway-deepseek-v4-flash-tencent",
  "gateway-glm-5.3-flash",
  "glm-5.3",
  "gateway-glm-5.2",
  "gateway-glm-5.1-kuaishou",
  "ernie-5.1",
  "ms-kimi-k3",
  "gateway-kimi-k2.7-code-tencent",
  "gateway-kimi-k2.6",
  "ali-minimax/minimax-m3",
]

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
const int = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : null)
const randomHex = (n) => {
  const b = new Uint8Array(Math.ceil(n / 2))
  crypto.getRandomValues(b)
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, n)
}

class KukuError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    Object.assign(this, extra)
  }
}
const expired = (message) => new KukuError(401, message, { signIn: "expired" })

// ── credentials.rs ─────────────────────────────────────────────────────────

const isCore = (n) => /^(BDUSS|STOKEN|gfprotpl)$/i.test(n)
function addExtra(extras, name, value) {
  if (!name || !value || isCore(name)) return
  if (!extras.some(([n]) => n.toLowerCase() === name.toLowerCase())) extras.push([name, value])
}
function partsFromCookie(text) {
  let bduss = ""
  let stoken = ""
  const extras = []
  for (const seg of String(text).split(";")) {
    const i = seg.indexOf("=")
    if (i < 0) continue
    const name = seg.slice(0, i).trim()
    const value = seg.slice(i + 1).trim()
    if (!name || !value) continue
    if (/^BDUSS$/i.test(name)) bduss = value
    else if (/^STOKEN$/i.test(name)) stoken = value
    else addExtra(extras, name, value)
  }
  return { bduss, stoken, extras }
}
function partsFromPairs(pairs) {
  let bduss = ""
  let stoken = ""
  const extras = []
  for (const [name, raw] of pairs) {
    const value = str(raw)
    if (!name || !value) continue
    if (/^BDUSS$/i.test(name)) bduss = value
    else if (/^STOKEN$/i.test(name)) stoken = value
    else addExtra(extras, name, value)
  }
  return { bduss, stoken, extras }
}
// 三种形态：Cookie 头字符串 / Cookie 编辑器导出的 [{name,value}] / {BDUSS,STOKEN} 或 {cookie:"…"} 对象
export function parseCredentials(raw) {
  const text = String(raw ?? "").trim()
  let parts = { bduss: "", stoken: "", extras: [] }
  let json = null
  if (/^[[{]/.test(text)) {
    try {
      json = JSON.parse(text)
    } catch {}
  }
  const fromValue = (v) => {
    if (typeof v === "string") return partsFromCookie(v)
    if (Array.isArray(v)) return partsFromPairs(v.filter(isObj).map((x) => [str(x.name), x.value]))
    if (isObj(v)) {
      const direct = partsFromPairs(Object.entries(v).filter(([, x]) => typeof x === "string"))
      if (direct.bduss || direct.stoken) return direct
      for (const k of ["auth", "cookie", "cookies", "credentials", "accessToken"]) {
        if (v[k] == null) continue
        const nested = fromValue(v[k])
        if (nested.bduss || nested.stoken) return nested
      }
    }
    return { bduss: "", stoken: "", extras: [] }
  }
  parts = json != null ? fromValue(json) : partsFromCookie(text)
  if (parts.bduss.length < 8) throw new KukuError(400, "缺少有效的 BDUSS（请粘贴整段 Cookie 头、Cookie 编辑器导出的 JSON，或 {\"BDUSS\":…,\"STOKEN\":…} 对象）")
  return parts
}
// 存储用的 Cookie 头（不含恒附加的 gfprotpl）
const storedCookie = (c) => [`BDUSS=${c.bduss}`, ...(c.stoken ? [`STOKEN=${c.stoken}`] : []), ...c.extras.map(([n, v]) => `${n}=${v}`)].join("; ")
const cookieHeader = (c) => `${storedCookie(c)}; gfprotpl=genflowpro`
const tokenTail = (c) => (c.bduss.length > 8 ? c.bduss.slice(-8) : "")
const ptokenOf = (c) => c.extras.find(([n, v]) => /^PTOKEN$/i.test(n) && v)?.[1] ?? c.extras.find(([n, v]) => /^PTOKEN_BFESS$/i.test(n) && v)?.[1] ?? ""

// 业务级 STOKEN 换发后记在内存里（key = BDUSS），后续请求都用它
const businessStoken = new Map()
function credentialsOf(auth) {
  const cookie = str(auth?.key) || str(auth?.access) || str(auth?.metadata?.cookie)
  if (!cookie) throw expired("KukuAI 没有可用的登录凭证：请重新粘贴 Cookie 添加账号")
  const c = partsFromCookie(cookie)
  if (c.bduss.length < 8) throw expired("KukuAI 账号缺少有效的 BDUSS：请重新粘贴 Cookie")
  const st = businessStoken.get(c.bduss)
  if (st) c.stoken = st
  return { ...c, uid: str(auth?.metadata?.uid), name: str(auth?.metadata?.name) }
}
const headersOf = (c, referer = `${base()}/genflowpro`) => ({
  Cookie: cookieHeader(c),
  "User-Agent": UA,
  Referer: referer,
  Origin: base(),
  "Accept-Language": "zh-CN,zh;q=0.9",
})

// ── http.rs ────────────────────────────────────────────────────────────────

async function request(url, { method = "GET", headers = {}, body, form, timeout = 30_000, what = "KukuAI 请求" } = {}) {
  const h = { Accept: "application/json, text/plain, */*", ...headers }
  let payload
  if (form !== undefined) {
    h["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8"
    payload = form.map(([k, v]) => `${k}=${v}`).join("&")
  } else if (body !== undefined) {
    h["Content-Type"] = "application/json"
    payload = JSON.stringify(body)
  }
  let res
  try {
    res = await fetch(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeout) })
  } catch (e) {
    if (e?.name === "TimeoutError") throw new KukuError(504, `${what}超时，请稍后重试`)
    throw new KukuError(502, `${what}失败：${e?.message ?? e}`)
  }
  const text = await res.text().catch(() => "")
  const path = new URL(url).pathname
  if (res.status === 401 || res.status === 403) throw expired(`KukuAI 登录态已失效，请重新粘贴 Cookie（HTTP ${res.status}，${path}）`)
  if (!res.ok) throw new KukuError(res.status, `KukuAI 返回 HTTP ${res.status}（${path}）：${text.slice(0, 240)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new KukuError(502, `KukuAI 返回非 JSON 响应（${path}）`)
  }
}

// ── engine.rs：换发 genflowpro 作用域 STOKEN ─────────────────────────────────

function authParam(bduss, ptoken) {
  const fields = `appid=1&bduss=${bduss}&ptoken=${ptoken}&return_type=1&tpl=genflowpro&tpl_list=genflowpro|netdisk`
  const sig = createHash("md5").update(`${fields}&sign_key=${ENGINE_SIGN_KEY}`).digest("hex")
  return `${fields}&sig=${sig}`
}
async function exchangeStoken(c) {
  const ptoken = ptokenOf(c)
  if (!c.bduss || !ptoken) throw new KukuError(400, "换发 KukuAI 会话令牌需要 BDUSS 与 PTOKEN（Cookie 里缺 PTOKEN）")
  let res
  try {
    res = await fetch(passportAuthUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", Referer: `${base()}/genflowpro`, Origin: base(), "User-Agent": ENGINE_UA },
      body: authParam(c.bduss, ptoken),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e) {
    throw new KukuError(502, `换发 KukuAI 会话令牌失败：${e?.message ?? e}`)
  }
  const v = await res.json().catch(() => null)
  if (!res.ok || !v) throw new KukuError(502, `换发 KukuAI 会话令牌失败（HTTP ${res.status}）`)
  const errno = int(v.errno) ?? -1
  if (errno !== 0) throw new KukuError(502, `换发 KukuAI 会话令牌被拒（errno=${errno}：${v.errmsg ?? v.message ?? "未知错误"}）`)
  const st = str(v?.stoken_list?.genflowpro)
  if (!st) throw new KukuError(502, "换发 KukuAI 会话令牌成功但响应缺少 genflowpro 令牌")
  return st
}
// with_business_stoken：有 PTOKEN 就换发，失败只记日志按原凭证继续
async function withBusinessStoken(c, log) {
  if (!ptokenOf(c)) return c
  try {
    const st = await exchangeStoken(c)
    businessStoken.set(c.bduss, st)
    return { ...c, stoken: st }
  } catch (e) {
    log?.(`换发业务会话令牌失败（${e.message}），按原凭证继续`)
    return c
  }
}

// ── session.rs：会话三件套 ─────────────────────────────────────────────────

const triples = new Map() // BDUSS -> {at, triple}
async function userreport(c) {
  return request(`${base()}/api/genflowpro/common/userreport?${WEB_QUERY}`, { headers: headersOf(c) })
}
async function ensureTokens(c, { force = false, log } = {}) {
  const hit = triples.get(c.bduss)
  if (!force && hit && Date.now() - hit.at < SESSION_TTL) return hit.triple
  let v = await userreport(c)
  let errno = int(v?.errno) ?? -1
  if (errno !== 0 && ptokenOf(c)) {
    try {
      const st = await exchangeStoken(c)
      businessStoken.set(c.bduss, st)
      c.stoken = st
      log?.("会话校验未通过，已换发业务会话令牌后重试")
      v = await userreport(c)
      errno = int(v?.errno) ?? -1
    } catch (e) {
      log?.(`换发业务会话令牌失败（${e.message}）`)
    }
  }
  if (errno !== 0)
    throw expired(`KukuAI 会话校验未通过（userreport errno=${errno}：${v?.show_msg ?? v?.errmsg ?? "未知错误"}）——请重新粘贴完整 Cookie（要含 BAIDUID、PTOKEN）后再试；若账号无误，等 1-2 分钟再试`)
  const d = v?.data
  if (!isObj(d)) throw new KukuError(502, "KukuAI userreport 返回缺少 data（上游响应异常）")
  const uk = typeof d.uk === "number" ? String(d.uk) : str(d.uk)
  const triple = { bdstoken: str(d.bdstoken), uinfo: str(d.uinfo), uk }
  if (!triple.bdstoken) throw new KukuError(502, "KukuAI userreport 返回缺少 bdstoken（上游响应异常）")
  if (triples.size > 256) triples.clear()
  triples.set(c.bduss, { at: Date.now(), triple })
  return triple
}
const tokenQuery = (t) => `&bdstoken=${t.bdstoken}&uinfo=${t.uinfo}&uk=${t.uk}`

// ── models.rs ──────────────────────────────────────────────────────────────

let remote = null // {at, ids}
function collectModelNames(v, out) {
  if (Array.isArray(v)) for (const x of v) collectModelNames(x, out)
  else if (isObj(v))
    for (const [k, x] of Object.entries(v)) {
      if (/^(model_name|modelname|modelid)$/i.test(k) && typeof x === "string" && x.trim()) out.add(x.trim())
      else collectModelNames(x, out)
    }
}
async function fetchModels(c, { force = false } = {}) {
  if (!force && remote && Date.now() - remote.at < CATALOG_TTL) return remote.ids
  const t = await ensureTokens(c)
  const v = await request(`${base()}/wenchain/genflowpro/model/list?${WEB_QUERY}${tokenQuery(t)}`, { headers: headersOf(c), timeout: 10_000 })
  const code = int(v?.status?.code) ?? -1
  if (code !== 0) throw new KukuError(502, `KukuAI 模型目录接口失败（status.code=${code}：${v?.status?.msg ?? "未知错误"}）`)
  const set = new Set()
  collectModelNames(v?.data, set)
  const ids = set.size ? [...set].sort() : [...FALLBACK_MODELS]
  remote = { at: Date.now(), ids }
  return ids
}
function resolveModel(name) {
  let n = String(name ?? "").trim().replace(/^kuku\//, "").trim()
  if (!n) return DEFAULT_MODEL
  const known = (remote?.ids ?? []).includes(n) || FALLBACK_MODELS.includes(n)
  return known ? n : DEFAULT_MODEL
}
const modelEntry = (id) => ({ name: id, tool_call: false, attachment: false, modalities: { input: ["text"], output: ["text"] } })

// ── chat.rs ────────────────────────────────────────────────────────────────

function contentText(m) {
  const c = m?.content
  if (typeof c === "string") return c
  if (Array.isArray(c)) {
    const parts = c.map((p) => (typeof p?.text === "string" ? p.text : null)).filter((x) => x != null)
    return parts.length ? parts.join("\n") : null
  }
  return null
}
// 上游没有多轮接续接口：历史拍平成单条 prompt（与参考实现同口径）
export function buildPrompt(messages) {
  if (!Array.isArray(messages) || !messages.length) return "你好"
  if (messages.length === 1) return contentText(messages[0]) ?? "你好"
  const lines = []
  for (const m of messages) {
    const t = contentText(m)
    if (t == null || !t.trim()) continue
    if (m.role === "system" || m.role === "developer") lines.push(`[系统指令] ${t}`)
    else if (m.role === "assistant") lines.push(`[助手之前的回复] ${t}`)
    else lines.push(t)
  }
  return lines.length ? lines.join("\n\n") : "你好"
}
function messageData(prompt, model) {
  const showText = { skills: [], experts: [], model_name: model, model_display_name: model, think_mode: THINK_MODE, richInputContent: [{ type: "text", text: prompt }], fileInfo: [] }
  return {
    project_type: 1,
    text: prompt,
    rich_input_params: [{ id: "textId", version: "1.0", type: "text", text: prompt, data: { content: prompt } }],
    fsid: [],
    quotes: [],
    skills: [],
    experts: [],
    model_name: model,
    model_display_name: model,
    think_mode: THINK_MODE,
    show_text: JSON.stringify(showText),
    premake_data: {},
    custom_instructions: "",
    memory_sign: true,
    skill_dig_sign: true,
  }
}
async function createSession(c, query, triple, prompt, model) {
  const csi = randomUUID()
  const clientAdded = { client_session_id: csi, permission_type: 0, clienttype: 400, app_id: APP_ID, web: 1, channel: CHANNEL, version: "1.4.4", bdstoken: triple.bdstoken, uinfo: triple.uinfo, uk: triple.uk }
  const body = {
    type: "message",
    sub_type: "chat_create",
    client_session_id: csi,
    session_id: "",
    uk: "",
    cid: 0,
    channel: CHANNEL_NAME,
    device_type: 400,
    created_at: Date.now(),
    msg_type: 1,
    sync_type: 0,
    sync_id: "",
    v: randomHex(24),
    data: { ...messageData(prompt, model), client_added: JSON.stringify(clientAdded) },
  }
  const v = await request(`${base()}/wenchain/genflowpro/sendmsg?${query}`, { method: "POST", headers: headersOf(c), body, timeout: 60_000, what: "KukuAI 建会话" })
  const code = int(v?.status?.code) ?? -1
  if (code !== 0) throw new KukuError(502, `KukuAI 建会话失败（status.code=${code}：${v?.status?.msg ?? "未知错误"}）`)
  const sessionId = str(v?.data?.session_id)
  if (!sessionId) throw new KukuError(502, "KukuAI 建会话返回缺少 session_id（上游响应异常）")
  return { sessionId, replyId: str(v?.data?.reply_id) }
}

// getchatcontent 的 SSE：data: {type, data}；只认 TEXT_BLOCK_DELTA / REPLY_END / DIALOGUE_END / ERROR
async function* kukuEvents(res, idleMs = 180_000) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  const parse = (block) => {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n")
    if (!data) return null
    if (data.trim() === "[DONE]") return { done: true }
    let j
    try {
      j = JSON.parse(data)
    } catch {
      return null
    }
    if (j?.type === "TEXT_BLOCK_DELTA") {
      const d = typeof j?.data?.delta === "string" ? j.data.delta : ""
      return d ? { text: d } : null
    }
    if (j?.type === "REPLY_END" || j?.type === "DIALOGUE_END") return { done: true }
    if (j?.type === "ERROR") return { error: str(j?.data?.message) || "上游错误" }
    return null
  }
  try {
    for (;;) {
      let timer
      const r = await Promise.race([
        reader.read(),
        new Promise((_, no) => (timer = setTimeout(() => no(new KukuError(504, "KukuAI 流式响应空闲超时")), idleMs))),
      ]).finally(() => clearTimeout(timer))
      buf += r.done ? dec.decode() : dec.decode(r.value, { stream: true })
      for (;;) {
        const m = /\r?\n\r?\n/.exec(buf)
        if (!m) break
        const block = buf.slice(0, m.index)
        buf = buf.slice(m.index + m[0].length)
        const ev = parse(block)
        if (!ev) continue
        yield ev
        if (ev.done || ev.error) return
      }
      if (r.done) {
        const ev = buf.trim() ? parse(buf) : null
        if (ev && !ev.done) yield ev
        return
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const errorRes = (e) => jsonRes(e?.status >= 400 ? e.status : 502, { error: { message: e?.message ?? String(e), type: "kuku_error" } })
const est = (s) => Math.ceil(String(s ?? "").length / 3)

async function completions(c, body, signal, log) {
  const clientModel = typeof body?.model === "string" && body.model ? body.model : DEFAULT_MODEL
  const model = resolveModel(clientModel)
  const prompt = buildPrompt(body?.messages)
  const triple = await ensureTokens(c, { log })
  const query = `${WEB_QUERY}${tokenQuery(triple)}`
  const created = await createSession(c, query, triple, prompt, model)
  // 分配算力 + 切会话：浏览器也调，失败不阻断
  await request(`${base()}/wenchain/genflow/idallochstr?${query}`, { method: "POST", headers: headersOf(c), body: { channel: CHANNEL_NAME, gen_type: 2 }, timeout: 60_000 }).catch((e) =>
    log?.(`idallochstr 失败（容错）：${e.message}`),
  )
  await request(`${base()}/api/genflowpro/workspace/sessionswitch?${query}`, {
    method: "POST",
    headers: headersOf(c),
    body: { session_id: created.sessionId, op: 1, full_access_enabled: 0 },
    timeout: 60_000,
  }).catch((e) => log?.(`sessionswitch 失败（容错）：${e.message}`))

  let res
  try {
    res = await fetch(`${base()}/wenchain/genflowpro/sse/getchatcontent?${query}`, {
      method: "POST",
      headers: { ...headersOf(c), Accept: "text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ ...messageData(prompt, model), session_id: created.sessionId, reply_id: created.replyId }),
      signal: signal ?? AbortSignal.timeout(15 * 60 * 1000),
    })
  } catch (e) {
    if (e?.name === "AbortError") throw e
    throw new KukuError(502, `KukuAI 对话请求失败：${e?.message ?? e}`)
  }
  if (res.status === 401 || res.status === 403) throw expired(`KukuAI 登录态已失效，请重新粘贴 Cookie（HTTP ${res.status}）`)
  if (!res.ok) throw new KukuError(res.status, `KukuAI 返回 HTTP ${res.status}（对话）：${(await res.text().catch(() => "")).slice(0, 240)}`)

  const id = `chatcmpl-${randomHex(24)}`
  const createdAt = Math.floor(Date.now() / 1000)
  const usage = (text) => ({ prompt_tokens: est(prompt), completion_tokens: est(text), total_tokens: est(prompt) + est(text) })
  const chunk = (delta, finish, extra = {}) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: createdAt, model: clientModel, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`

  const it = kukuEvents(res)
  if (!body?.stream) {
    let text = ""
    for await (const ev of it) {
      if (ev.text) text += ev.text
      if (ev.error) {
        if (!text) throw new KukuError(502, `KukuAI 对话出错：${ev.error}`)
        break
      }
    }
    if (!text) throw new KukuError(502, "KukuAI 没有返回回答")
    return jsonRes(200, { id, object: "chat.completion", created: createdAt, model: clientModel, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: usage(text) })
  }
  // 先读到第一段再回 200：一开始就报错时网关还能换账号重试
  const first = await it.next()
  if (!first.done && first.value.error) throw new KukuError(502, `KukuAI 对话出错：${first.value.error}`)
  const enc = new TextEncoder()
  let text = ""
  const stream = new ReadableStream({
    async start(ctl) {
      const emit = (ev) => {
        if (ev.text) {
          text += ev.text
          ctl.enqueue(enc.encode(chunk({ role: "assistant", content: ev.text }, null)))
        }
        if (ev.error) throw new KukuError(502, `KukuAI 对话中断：${ev.error}`)
      }
      try {
        if (!first.done) {
          emit(first.value)
          for await (const ev of it) emit(ev)
        }
        if (!text) throw new KukuError(502, "KukuAI 完成响应但没有回答正文")
        ctl.enqueue(enc.encode(chunk({}, "stop", { usage: usage(text) })))
        ctl.enqueue(enc.encode("data: [DONE]\n\n"))
      } catch (e) {
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: e?.message ?? String(e), type: "upstream_error" } })}\n\n`))
        ctl.enqueue(enc.encode("data: [DONE]\n\n"))
      }
      ctl.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
}

// ── balance.rs ─────────────────────────────────────────────────────────────

async function queryPoints(c) {
  const v = await request(`${base()}/bizapi/gfpro/getgfvipremain?channel=${CHANNEL}&clienttype=400&version=1.4.4`, { headers: headersOf(c), timeout: 15_000 })
  const code = int(v?.status?.code) ?? -1
  if (code !== 0) throw expired(`KukuAI 积分查询失败（status.code=${code}：${v?.status?.msg ?? "未知错误"}）`)
  const list = Array.isArray(v?.data?.list) ? v.data.list : []
  const item = list.find((x) => x?.assetName === "token") ?? list[0] ?? null
  const raw = item?.totalPoint
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw.trim()) : NaN
  return { points: Number.isFinite(n) ? n : null, uname: str(v?.data?.uname) }
}

// ── checkin.rs ─────────────────────────────────────────────────────────────

// 风控 token：接口返回 URL 编码的 JS 片段 function fn(a){…};fn("HEX")，也可能是 null；
// 为 null 时从活动页内联脚本里读同一凭证。只做文本解析，绝不执行上游脚本（a2p kuku/checkin/token.rs）。
const MAX_TEXT = 1024 * 1024
const isIdent = (ch) => /[A-Za-z0-9_$]/.test(ch ?? "")
function validToken(t) {
  return typeof t === "string" && t.length >= 64 && t.length <= 256 && t.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(t)
}
function pctDecode(s) {
  const bytes = []
  for (let i = 0; i < s.length; ) {
    if (s[i] === "%" && i + 2 < s.length && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16))
      i += 3
      continue
    }
    for (const b of Buffer.from(s[i])) bytes.push(b)
    i++
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}
function identifier(text) {
  const t = text.trimStart()
  if (!/^[A-Za-z_$]/.test(t)) return null
  let n = 0
  while (n < t.length && isIdent(t[n])) n++
  return [t.slice(0, n), t.slice(n)]
}
function tokenLiteral(text) {
  const t = text.trimStart()
  const q = t[0]
  if (q !== "'" && q !== '"' && q !== "`") return null
  const end = t.indexOf(q, 1)
  if (end < 0) return null
  const tok = t.slice(1, end)
  return validToken(tok) ? [tok, t.slice(end + 1)] : null
}
function callToken(script, name) {
  let pos = script.indexOf(name)
  while (pos >= 0) {
    const prev = script[pos - 1]
    if (!(pos > 0 && (isIdent(prev) || prev === "."))) {
      const after = script.slice(pos + name.length).trimStart()
      if (after.startsWith("(")) {
        const lit = tokenLiteral(after.slice(1))
        if (lit && lit[1].trimStart().startsWith(")")) return lit[0]
      }
    }
    pos = script.indexOf(name, pos + 1)
  }
  return null
}
function fragmentToken(script) {
  let pos = script.indexOf("jsToken")
  for (; pos >= 0; pos = script.indexOf("jsToken", pos + 1)) {
    if (pos > 0 && isIdent(script[pos - 1])) continue
    const after = script.slice(pos + 7).trimStart()
    if (!after.startsWith("=")) continue
    const value = after.slice(1)
    const lit = tokenLiteral(value)
    if (lit) return lit[0]
    const v = identifier(value)
    if (!v) continue
    const fstart = script.lastIndexOf("function", pos)
    if (fstart < 0) continue
    const nm = identifier(script.slice(fstart + 8, pos))
    if (!nm) continue
    const args = nm[1].trimStart()
    if (!args.startsWith("(")) continue
    const param = identifier(args.slice(1))
    if (!param || param[0] !== v[0]) continue
    let rest = param[1].trimStart()
    if (!rest.startsWith(")")) continue
    rest = rest.slice(1).trimStart()
    if (!rest.startsWith("{")) continue
    if (rest.slice(1).includes("}")) continue
    const tok = callToken(script.slice(pos), nm[0])
    if (tok) return tok
  }
  return null
}
function scriptToken(text) {
  const lower = text.toLowerCase()
  if (!lower.includes("<script")) return fragmentToken(text)
  let off = 0
  for (;;) {
    const start = lower.indexOf("<script", off)
    if (start < 0) return null
    const head = start + 7
    const b = lower[head]
    if (b === undefined) return null
    if (b !== ">" && !/\s/.test(b)) {
      off = head
      continue
    }
    const gt = lower.indexOf(">", head)
    if (gt < 0) return null
    const end = lower.indexOf("</script", gt + 1)
    if (end < 0) return null
    const tok = fragmentToken(text.slice(gt + 1, end))
    if (tok) return tok
    off = end + 8
  }
}
export function extractJsToken(raw) {
  if (typeof raw !== "string" || raw.length > MAX_TEXT) return ""
  let text = raw.trim()
  for (let i = 0; i <= 3; i++) {
    if (validToken(text)) return text
    const tok = scriptToken(text)
    if (tok) return tok
    const dec = pctDecode(text)
    if (dec == null || dec === text) break
    text = dec
  }
  return ""
}
async function activityPage(headers) {
  let res
  try {
    res = await fetch(activityUrl(), { headers: { ...headers, Accept: "text/html,application/xhtml+xml" }, signal: AbortSignal.timeout(30_000) })
  } catch (e) {
    throw new Error(`活动页读取失败：${e?.message ?? e}`)
  }
  const host = new URL(res.url || activityUrl()).host
  if (host !== new URL(activityUrl()).host) throw new Error("活动页跳转到其他站点，请确认该账号已登录库库")
  if (!res.ok) throw new Error(`活动页返回 HTTP ${res.status}`)
  if (Number(res.headers.get("content-length") ?? 0) > MAX_TEXT) throw new Error("活动页响应过大，未解析签到凭证")
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.length > MAX_TEXT) throw new Error("活动页响应过大，未解析签到凭证")
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf)
  } catch {
    throw new Error("活动页不是有效的 UTF-8 文本")
  }
}
async function fetchJsToken(headers) {
  let problem
  try {
    const v = await request(`${base()}/operation/activitys/api/getJsToken`, { headers })
    const errno = int(v?.errno)
    if (errno != null && errno !== 0) problem = `凭证接口返回 errno=${errno}`
    else {
      const raw = v?.data?.jsToken ?? v?.jsToken
      if (typeof raw === "string" && raw.trim()) {
        const tok = extractJsToken(raw)
        if (tok) return { token: tok }
        problem = "凭证接口返回的 jsToken 格式无法识别"
      } else problem = "凭证接口未返回 jsToken"
    }
  } catch (e) {
    if (e?.status === 401) return { error: `签到凭证获取失败：${e.message}` }
    problem = `凭证接口请求失败：${e?.message ?? e}`
  }
  let html
  try {
    html = await activityPage(headers)
  } catch (e) {
    return { error: `签到凭证获取失败（${problem}；${e.message}）` }
  }
  const tok = extractJsToken(html)
  return tok ? { token: tok } : { error: `签到凭证解析失败（${problem}；活动页未找到可识别的 jsToken）` }
}
function activityConfig(v) {
  const rows = Array.isArray(v?.data) ? v.data : []
  for (const row of rows) {
    const conf = row?.conf_value
    const tid = typeof conf?.activityTid === "number" ? String(conf.activityTid) : str(conf?.activityTid)
    if (!tid) continue
    const p = int(conf?.signPoint)
    return { tid, point: p != null && p >= 0 ? p : ACTIVITY_SIGN_POINT }
  }
  return null
}

// signin_thirty_days → {kind: signed|already|unavailable|failed, …}
async function signinThirtyDays(c, log) {
  const headers = headersOf(c, ACTIVITY_REFERER)
  let conf
  try {
    conf = await request(`${base()}/act/api/conf?conf_key=kukuSignConf`, { headers })
  } catch (e) {
    log?.(`30 天签到：活动配置读取失败（${e.message}）`)
    return { kind: "unavailable" }
  }
  const cfg = activityConfig(conf)
  if (!cfg) return { kind: "unavailable" }
  let home
  try {
    home = await request(`${base()}/act/v2/kukuai30/homepage?tid=${cfg.tid}`, { headers })
  } catch (e) {
    log?.(`30 天签到：活动面板读取失败（${e.message}）`)
    return { kind: "unavailable" }
  }
  if ((int(home?.errno) ?? -1) !== 0) return { kind: "unavailable" }
  const d = home?.data ?? {}
  let continuous = int(d.continuous_days) ?? 0
  let total = int(d.total_days) ?? 0
  if (d.signed_today === true) return { kind: "already", continuous, total }
  const jt = await fetchJsToken(headers)
  if (!jt.token) return { kind: "failed", message: jt.error }
  const token = jt.token
  let signed
  try {
    signed = await request(`${base()}/act/v2/kukuai30/signin?tid=${cfg.tid}&jsToken=${token}&aid=${ACTIVITY_AID}`, { method: "POST", headers, form: [] })
  } catch (e) {
    return { kind: "failed", message: `签到请求失败：${e.message}` }
  }
  const errno = int(signed?.errno) ?? -1
  if (errno === 0) {
    const sd = signed?.data ?? {}
    continuous = int(sd.continuous) ?? continuous
    total = Math.max(int(sd.total_days) ?? total + 1, continuous)
    if (sd.signed_today === false) return { kind: "failed", message: "上游未确认签到完成" }
    return { kind: "signed", continuous, total, point: cfg.point }
  }
  if (errno === 10152) return { kind: "already", continuous, total }
  const msg = signed?.show_msg ?? signed?.errmsg ?? "未知错误"
  if (errno === 8001 || errno === 8002) return { kind: "failed", message: `上游风控未通过（errno=${errno}：${msg}），请重新粘贴该账号的 Cookie 后再试` }
  return { kind: "failed", message: `errno=${errno}：${msg}` }
}

// 旧「免费领积分」任务（30 天签到不可用时的兜底）
async function freepointTasks(c0, log) {
  const c = await withBusinessStoken(c0, log)
  const headers = headersOf(c)
  const panel = await request(`${base()}/api/genflowpro/freepoint/homenew?${WEB_QUERY}`, { headers })
  const errno = int(panel?.errno) ?? -1
  if (errno !== 0) return { outcome: "failed", message: `KukuAI 签到失败（freepoint errno=${errno}：${panel?.show_msg ?? panel?.errmsg ?? "未知错误"}）——请重新粘贴该账号的 Cookie` }
  const activities = Array.isArray(panel?.data?.activities) ? panel.data.activities : []
  if (!activities.length) return { outcome: "inactive", message: "30 天签到活动不可用，且当前没有可参加的「免费领积分」活动（活动可能已结束）" }
  const newly = []
  const failures = []
  const unresolved = []
  let already = false
  let total = 0
  for (const [type, label] of DAILY_TASKS) {
    let v
    try {
      v = await request(`${base()}/api/genflowpro/freepoint/taskComplete?${WEB_QUERY}`, { method: "POST", headers, form: [["task_type", type]] })
    } catch (e) {
      failures.push(`${label}：${e.message}`)
      continue
    }
    const en = int(v?.errno) ?? -1
    if (en !== 0) {
      failures.push(`${label}（errno=${en}：${v?.show_msg ?? v?.errmsg ?? "未知错误"}）`)
      continue
    }
    const status = str(v?.data?.complete_status).toUpperCase()
    const reward = int(v?.data?.reward_point)
    if (reward != null && reward > 0 && status === "SUCCESS") {
      newly.push(`${label}+${reward}`)
      total += reward
    } else if ((status === "SUCCESS" && reward === 0) || status === "BADGE_ALREADY_RECEIVED") already = true
    else unresolved.push(`${label}：上游未确认完成（${status || "无状态"}）`)
  }
  const success = newly.length > 0
  const done = !success && already
  let message = success
    ? `免费领积分：${newly.join("、")}（共 +${total}）`
    : done
      ? "今日积分已领过（任务接口幂等，无新增）"
      : failures.length
        ? `每日任务领取失败：${failures.join("；")}`
        : "本次没有已确认完成的每日任务"
  if ((success || done) && failures.length) message += `；部分任务失败：${failures.join("；")}`
  if (unresolved.length) message += `；${unresolved.join("；")}`
  return {
    outcome: success ? "claimed" : done ? "done" : failures.length ? "failed" : "inactive",
    ...(success ? { credit: `${total} 积分` } : {}),
    message,
  }
}

async function claimDailyCheckin(c, log) {
  const r = await signinThirtyDays(c, log)
  if (r.kind === "signed")
    return { outcome: "claimed", credit: `${r.point} 积分`, streak: r.continuous, message: `库库 30 天签到成功：+${r.point} 积分（连续 ${r.continuous} 天，累计 ${r.total} 天）` }
  if (r.kind === "already") return { outcome: "done", streak: r.continuous, message: `今日已签到（连续 ${r.continuous} 天，累计 ${r.total} 天）` }
  if (r.kind === "failed") return { outcome: "failed", message: `库库 30 天签到失败：${r.message}` }
  return freepointTasks(c, log)
}

// ── the plugin ─────────────────────────────────────────────────────────────

const COOKIE_HELP =
  "库库 Cookie（必填）：电脑浏览器打开 kuku.baidu.com 并登录 → F12 开发者工具 →「网络 / Network」→ 刷新页面，点任意一条发往 kuku.baidu.com 的请求 →「请求标头」里 cookie: 后面整段复制过来（要含 BDUSS、STOKEN；最好也带 BAIDUID、PTOKEN）。也可以粘贴 Cookie 编辑器导出的 JSON"

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : b == null ? "" : new TextDecoder().decode(b)
}

export async function KukuAuthPlugin(input = {}) {
  const log = (message) => {
    try {
      input?.client?.app?.log?.({ body: { service: ID, level: "info", message } })
    } catch {}
  }
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[ID] ?? {}
      const models = Object.fromEntries(FALLBACK_MODELS.map((id) => [id, modelEntry(id)]))
      cfg.provider[ID] = { name: NAME, npm: "@ai-sdk/openai-compatible", api: FAKE_BASE, ...was, models: { ...models, ...(was.models ?? {}) } }
    },
    provider: {
      id: ID,
      // 远程目录优先，拉不到用静态兜底（models.rs）
      async models(p, { auth } = {}) {
        if (!auth) return p.models
        const c = credentialsOf(auth)
        const ids = await fetchModels(c, { force: true })
        return Object.fromEntries(ids.map((id) => [id, modelEntry(id)]))
      },
    },
    auth: {
      provider: ID,
      methods: [
        {
          type: "oauth",
          label: "粘贴库库网页 Cookie（BDUSS / STOKEN）",
          prompts: [{ key: "cookie", message: COOKIE_HELP, placeholder: "BDUSS=…; STOKEN=…; BAIDUID=…; PTOKEN=…（整段 Cookie 或 Cookie JSON）" }],
          // accounts.rs normalize：解析 → 换发业务 STOKEN（有 PTOKEN 时）→ userreport 真实校验取 uk
          async authorize(inputs = {}) {
            let parsed
            try {
              parsed = parseCredentials(inputs.cookie ?? inputs.key ?? "")
            } catch (e) {
              return { type: "failed", error: e.message }
            }
            let c = await withBusinessStoken(parsed, log)
            let triple
            try {
              triple = await ensureTokens(c, { force: true, log })
            } catch (e) {
              return { type: "failed", error: e.message }
            }
            let uname = ""
            try {
              uname = (await queryPoints(c)).uname
            } catch {}
            const uid = triple.uk
            const name = uname || (uid ? `库库 AI ${uid}` : `KukuAI ${tokenTail(c)}`)
            const result = {
              type: "success",
              key: storedCookie(c),
              accountId: name,
              metadata: { uid, name, tokenTail: tokenTail(c), source: "paste" },
            }
            return { url: "", method: "auto", instructions: `已验证 Cookie，账号：${name}`, callback: async () => result }
          },
        },
      ],
      async loader(getAuth) {
        return {
          baseURL: FAKE_BASE,
          apiKey: "kuku-cookie",
          async fetch(reqInput, init = {}) {
            const url = new URL(typeof reqInput === "string" ? reqInput : reqInput instanceof URL ? reqInput.href : reqInput.url)
            const method = init.method ?? (reqInput instanceof Request ? reqInput.method : "GET")
            if (!url.pathname.endsWith("/chat/completions") || method.toUpperCase() !== "POST") return errorRes(new KukuError(404, "KukuAI 只提供 chat/completions"))
            let body
            try {
              body = JSON.parse(await bodyText(reqInput, init))
            } catch {
              return errorRes(new KukuError(400, "请求不是 JSON"))
            }
            try {
              const c = credentialsOf(await getAuth())
              return await completions(c, body, init.signal ?? (reqInput instanceof Request ? reqInput.signal : undefined), log)
            } catch (e) {
              if (e?.name === "AbortError" || e?.name === "TimeoutError") throw e
              return errorRes(e)
            }
          },
        }
      },
      async usage(getAuth) {
        try {
          const a = await getAuth()
          const c = credentialsOf(a)
          const { points, uname } = await queryPoints(c)
          const windows = []
          if (points != null) windows.push({ name: "积分余额", used: 0, balance: points, display: `${points} 积分`, aside: true })
          return { plan: NAME, user: a?.metadata?.name || uname || a?.accountId, windows, ...(points == null ? { warnings: ["上游没有返回 token 积分"] } : {}) }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept", windows: [] }
        }
      },
      async checkin(getAuth) {
        let c
        try {
          c = credentialsOf(await getAuth())
        } catch (e) {
          return { outcome: "failed", message: e.message }
        }
        try {
          const r = await claimDailyCheckin(c, log)
          log(`签到（${beijingDay()}）：${r.outcome} ${r.message}`)
          return r
        } catch (e) {
          return { outcome: "failed", message: String(e?.message ?? e) }
        }
      },
    },
  }
}

export const _internal = { ID, NAME, beijingDay, beijingMidnight, parseCredentials, buildPrompt, extractJsToken, authParam, resolveModel, storedCookie }
