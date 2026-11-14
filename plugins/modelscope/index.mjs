// ModelScope（魔搭，modelscope.cn）provider plugin for the kai gateway
// (OpenCode 1.x / magpie plugin shape, no npm deps).
//
// Logic re-implemented in JS from ProvidersPlugin/Agent2Providers
// crates/providers/src/providers/modelscope (AGPL; personal use):
//   credentials.rs  one credential: the account's `ms-…` access token
//   region.rs       国内站 domains (inference + site)
//   client.rs       site calls use Cookie m_session_id=<token>; inference uses Bearer
//   models.rs       GET {inference}/models, account-specific, no static fallback
//   balance.rs      魔粒 wallet + today's grants + today's call count
//   transactions.rs 魔粒 grant ledger, Beijing-day keyed
//   checkin.rs      no dedicated check-in API: GET /api/v1/users/login/info
//                   triggers the daily 魔粒 grant; success is confirmed only by a
//                   `daily_active` EARN row dated today (Beijing) in the ledger
//   errors.rs       429 insufficient balance / 403 unverified-email detection

const ID = "modelscope"
const NAME = "ModelScope 魔搭"

// Base URLs are hard-coded upstream; env overrides exist only so tests can
// point the plugin at a local fake server.
const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const inferenceBase = () => env("MODELSCOPE_INFERENCE_BASE_URL", "https://api-inference.modelscope.cn/v1")
const siteBase = () => env("MODELSCOPE_SITE_BASE_URL", "https://modelscope.cn")

const LOGIN_INFO_PATH = "/api/v1/users/login/info"
const BALANCE_PATH = "/openapi/v1/magicubes/balance"
const RATE_LIMIT_PATH = "/api/v1/inference/rate-limit"
const TX_PATH = "/openapi/v1/magicubes/transactions"
const PAGE_SIZE = 50
const MAX_PAGES = 10
const REQUEST_TIMEOUT = 20_000
const UA = "undici" // what the reference's reqwest client sends

// ── small helpers ──────────────────────────────────────────────────────────

const BJ = 8 * 3600e3
const pad = (n) => String(n).padStart(2, "0")
// today's date key in Beijing time (UTC+8, no DST), YYYY-MM-DD
function beijingDay(now = Date.now()) {
  const d = new Date(now + BJ)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
const beijingMidnight = (now = Date.now()) => Math.floor((now + BJ) / 86400e3) * 86400e3 + 86400e3 - BJ
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.trim()) : NaN
  return Number.isFinite(n) ? n : null
}
const text = (o, k) => (typeof o?.[k] === "string" ? o[k].trim() : "")
const amountText = (n) => n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")

class SiteError extends Error {}
const expired = (message) => Object.assign(new SiteError(message), { signIn: "expired" })

// response envelope (client.rs): Success/success flag, else Code/code ∈ {0,200}, else ok
function succeeded(p) {
  for (const k of ["Success", "success"]) if (p && k in p) return p[k] === true
  const code = p?.Code ?? p?.code
  if (code === undefined || code === null) return true
  return code === 0 || code === 200
}
const dataOf = (p) => p?.Data ?? p?.data ?? null
const messageOf = (p) => String(p?.Message ?? p?.message ?? p?.msg ?? "").trim()
const codeOf = (p) => (Number.isInteger(p?.Code ?? p?.code) ? (p.Code ?? p.code) : 0)
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v)

// credentials.rs: first non-empty of accessToken/apiKey/token/session. Also
// accepts a bare token, a pasted JSON blob, "Bearer ms-…" or a cookie line
// containing m_session_id=… (leniency added here; the token itself is unchanged).
function tokenFrom(raw) {
  let s = String(raw ?? "").trim()
  if (!s) return ""
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s)
      for (const k of ["accessToken", "apiKey", "token", "session"]) if (typeof j?.[k] === "string" && j[k].trim()) return j[k].trim()
    } catch {}
  }
  const cookie = /(?:^|[;\s])m_session_id=([^;\s]+)/.exec(s)
  if (cookie) return cookie[1].trim()
  s = s.replace(/^bearer\s+/i, "").trim()
  return s
}
function tokenOf(auth) {
  if (!auth) return ""
  for (const k of ["key", "accessToken", "apiKey", "token", "session", "access"]) {
    const v = auth[k] ?? auth.metadata?.[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}
const tail = (t) => [...t].slice(-4).join("")

// ── site client (client.rs ControlClient) ──────────────────────────────────

async function siteJson(token, path, operation) {
  if (!token) throw expired("ModelScope 账号缺少令牌，无法查询")
  let res
  try {
    res = await fetch(siteBase() + path, {
      headers: { Accept: "application/json", Cookie: `m_session_id=${token}`, "User-Agent": UA },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    })
  } catch (e) {
    throw new SiteError(`${operation}失败：${e?.message ?? e}`)
  }
  const raw = await res.text().catch(() => "")
  let payload = null
  try {
    payload = JSON.parse(raw)
  } catch {}
  const status = res.status
  if (status === 401) throw expired(`ModelScope 令牌已失效或不属于该站点（${siteBase()}），请重新粘贴（HTTP 401）`)
  if (status === 403) throw new SiteError(`${operation}被上游拒绝（HTTP 403），请检查账号权限或稍后重试`)
  if (status < 200 || status >= 300) throw new SiteError(`${operation}返回 HTTP ${status}`)
  if (!isObj(payload)) throw new SiteError(`${operation}返回无法识别的响应`)
  if (!succeeded(payload)) throw new SiteError(`${operation}失败（Code=${codeOf(payload)}）：${messageOf(payload)}`)
  if (!isObj(dataOf(payload))) throw new SiteError(`${operation}响应缺少业务数据`)
  return payload
}

// ── 魔粒 ledger (transactions.rs) ──────────────────────────────────────────

function dateOf(record) {
  const d = text(record, "gmt_created").split(/[ T]/)[0]
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null
  const t = Date.parse(`${d}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? d : null
}
function textTimeMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s)
  if (!m) return null
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - BJ
}
const isDaily = (g) => g.rule === "daily_active" || g.rule === "aliyun_bindlogin"

function ledger(grants, complete) {
  return {
    grants,
    complete,
    totalOn(day, dailyOnly) {
      let total = 0
      for (const g of grants) {
        if (g.day !== day || (dailyOnly && !isDaily(g))) continue
        if (g.amount == null) return null
        total += g.amount
      }
      return Number.isFinite(total) ? total : null
    },
    signedOn(day) {
      return grants.some((g) => g.day === day && g.rule === "daily_active" && g.amount != null && g.amount > 0)
    },
    dailyIncrease(before, day) {
      if (!complete || !before.complete) return null
      const a = this.totalOn(day, true)
      const b = before.totalOn(day, true)
      if (a == null || b == null) return null
      const gained = a - b
      return Number.isFinite(gained) && gained > 0 ? gained : null
    },
  }
}

async function readLedger(token, day) {
  const grants = []
  let complete = false
  for (let page = 1; page <= MAX_PAGES; page++) {
    const payload = await siteJson(token, `${TX_PATH}?page=${page}&page_size=${PAGE_SIZE}`, "魔粒发放记录查询")
    const records = dataOf(payload)?.records
    if (!Array.isArray(records)) throw new SiteError("魔粒发放记录的响应格式无法识别")
    for (const r of records) if (!dateOf(r) || !text(r, "type")) throw new SiteError("魔粒流水缺少有效的日期或类型，无法确认当日发放")
    const reachedPreviousDay = records.some((r) => dateOf(r) < day)
    for (const r of records) {
      if (text(r, "type") !== "EARN") continue
      const date = dateOf(r)
      if (date !== day) continue
      const amount = num(r.total_amount)
      grants.push({
        day: date,
        rule: text(r, "rule_key"),
        title: text(r, "title") || "魔粒发放",
        amount: amount != null && amount >= 0 ? amount : null,
        expiresAt: textTimeMs(text(r, "expire_at")),
      })
    }
    // newest first; once an earlier day shows up, today's rows are all read
    if (records.length < PAGE_SIZE || reachedPreviousDay) {
      complete = true
      break
    }
  }
  grants.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
  return ledger(grants, complete)
}

async function currentBalance(token) {
  const p = await siteJson(token, BALANCE_PATH, "魔粒余额查询")
  return num(dataOf(p)?.available_balance)
}

// ── identity (probe.rs) ────────────────────────────────────────────────────

function parseIdentity(payload) {
  const data = dataOf(payload) ?? {}
  const pick = (keys) => {
    for (const k of keys) if (typeof data[k] === "string" && data[k].trim()) return data[k].trim()
    return ""
  }
  let userId = pick(["HavanaId", "havanaId", "havana_id", "userId", "user_id"])
  if (!userId && Number.isInteger(data.HavanaId)) userId = String(data.HavanaId)
  return { userId, displayName: pick(["NickName", "FirstName", "Name", "nickname", "name"]) }
}

// ── check-in (checkin.rs) ──────────────────────────────────────────────────

function confirmed(outcome, led, gained, day) {
  let message
  if (gained != null) message = `已确认领取 ${amountText(gained)} 魔粒`
  else {
    const total = led.complete ? led.totalOn(day, true) : null
    message = total != null ? `今日签到已确认，日常发放共 ${amountText(total)} 魔粒` : "今日签到已确认，发放金额未读全"
  }
  return { outcome, ...(gained != null ? { credit: `+${amountText(gained)} 魔粒` } : {}), message }
}

async function claim(token, { confirmDelay = 2000 } = {}) {
  const day = beijingDay()
  const before = await readLedger(token, day)
  if (before.signedOn(day)) return confirmed("done", before, null, day)
  if (!before.complete) return { outcome: "failed", message: "发放流水尚未读全，暂不触发签到，请稍后重试" }
  await siteJson(token, LOGIN_INFO_PATH, "每日签到")
  let observedDay = day
  // the grant may land asynchronously; 3 reads, 2 s apart
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(confirmDelay)
    observedDay = beijingDay()
    const after = await readLedger(token, observedDay)
    if (after.signedOn(observedDay)) {
      const gained = observedDay === day ? after.dailyIncrease(before, day) : null
      const report = confirmed(gained != null ? "claimed" : "done", after, gained, observedDay)
      try {
        const bal = await currentBalance(token)
        if (bal != null) report.message += `（当前 ${amountText(bal)} 魔粒）`
      } catch {}
      return report
    }
  }
  return { outcome: "failed", message: `登录已触达，但 ${observedDay} 的签到发放尚未确认，稍后重试` }
}

// ── models (models.rs) ─────────────────────────────────────────────────────

async function fetchModels(token) {
  const res = await fetch(`${inferenceBase()}/models`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": UA },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  if (res.status === 401) throw expired("ModelScope 令牌已失效，请重新粘贴（HTTP 401）")
  if (!res.ok) throw new Error(`模型目录查询返回 HTTP ${res.status}`)
  const payload = await res.json().catch(() => null)
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  const out = {}
  for (const row of rows) {
    const id = typeof row?.id === "string" ? row.id.trim() : ""
    if (!id) continue
    // upstream gives only `id`; the org/name id is itself the display name
    out[id] = { name: id, tool_call: true }
  }
  return out
}

// ── chat error wording (errors.rs + classify) ──────────────────────────────

const has = (s, needle) => s.toLowerCase().includes(needle.toLowerCase())
function errorResponse(status, message, extra = {}) {
  return new Response(JSON.stringify({ error: { message, ...extra } }), { status, headers: { "content-type": "application/json" } })
}
function upstreamMessage(raw) {
  try {
    const j = JSON.parse(raw)
    const m = j?.error?.message ?? j?.message ?? j?.Message
    if (typeof m === "string" && m.trim()) return m.trim()
  } catch {}
  return raw.trim().slice(0, 2000) || "上游错误"
}
function rewordFailure(status, raw) {
  const msg = upstreamMessage(raw)
  if (status === 429 && has(msg, "insufficient balance"))
    return errorResponse(429, `ModelScope 账号的魔粒已耗尽（上游：${msg}），将在下一个自然日（北京时间 0 点）自动恢复；给账号充值后立即恢复`, { resetsAt: beijingMidnight() })
  if (status === 403 && ["email verification", "verified accounts", "/my/settings/account"].some((m) => has(msg, m)))
    return errorResponse(403, `ModelScope 账号未完成邮箱验证，魔粒推理接口拒绝服务（上游：${msg}）——请到魔搭账号设置页完成邮箱验证`)
  if (status === 401) return errorResponse(401, `ModelScope 令牌已失效，请重新粘贴（上游 401: ${msg}）`)
  if (["blocked by security policy", "unapproved channel", "illegal api invocation"].some((m) => has(msg, m)))
    return errorResponse(status, `上游返回 ${status}: ${msg}；内容被上游内容策略拒绝（逐字匹配，不是账号问题）`)
  return errorResponse(status, `上游返回 ${status}: ${msg}`)
}

async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : b == null ? "" : new TextDecoder().decode(b)
}

// ── the plugin ─────────────────────────────────────────────────────────────

export async function ModelScopeAuthPlugin() {
  return {
    auth: {
      provider: ID,
      methods: [
        {
          type: "api",
          label: "粘贴 ms- 访问令牌（ModelScope access token）",
          placeholder: "ms-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
          prompts: [
            {
              type: "password",
              key: "key",
              message: "魔搭访问令牌（ms- 开头，在 modelscope.cn/my/myaccesstoken 复制）",
              placeholder: "ms-…",
              validate: (v) => (tokenFrom(v) ? undefined : "必填"),
            },
          ],
          // probe.rs: the token carries no identity, so one login/info call
          // checks it and reads the stable HavanaId (it also triggers today's grant)
          async authorize(inputs) {
            const key = tokenFrom(inputs?.key ?? inputs?.accessToken ?? inputs?.token)
            if (!key) return { type: "failed", error: "缺少令牌（ms- 开头的访问令牌）" }
            let identity
            try {
              identity = parseIdentity(await siteJson(key, LOGIN_INFO_PATH, "令牌校验"))
            } catch (e) {
              return { type: "failed", error: String(e?.message ?? e) }
            }
            if (!identity.userId)
              return { type: "failed", error: "ModelScope 令牌校验通过但读不到账号身份（HavanaId），可能上游改了响应形态；国内站（modelscope.cn）的令牌才有效" }
            return {
              type: "success",
              key,
              accountId: identity.displayName || `ModelScope ${tail(key)}`,
              metadata: { userId: identity.userId, name: identity.displayName, tokenTail: tail(key), source: "paste" },
            }
          },
        },
      ],
      async loader(getAuth) {
        const a = await getAuth()
        const token = tokenOf(a)
        if (!token) return {}
        return {
          baseURL: inferenceBase(),
          apiKey: token,
          async fetch(input, init = {}) {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            if (!/\/chat\/completions$/.test(new URL(url).pathname)) return fetch(input, init)
            let raw = await bodyText(input, init)
            // mod.rs request_body: always ask for the usage chunk on streams
            try {
              const body = JSON.parse(raw)
              if (body && body.stream) {
                body.stream_options = { ...(isObj(body.stream_options) ? body.stream_options : {}), include_usage: true }
                raw = JSON.stringify(body)
              }
            } catch {}
            const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
            headers.set("authorization", `Bearer ${tokenOf(await getAuth()) || token}`)
            headers.set("content-type", "application/json")
            let res
            try {
              res = await fetch(url, { method: "POST", headers, body: raw, signal: init.signal })
            } catch (e) {
              return errorResponse(502, `ModelScope 请求失败：${e?.message ?? e}`)
            }
            if (res.ok) return res
            return rewordFailure(res.status, await res.text().catch(() => ""))
          },
        }
      },
      // balance.rs query_usage
      async usage(getAuth) {
        try {
          const a = await getAuth()
          const token = tokenOf(a)
          if (!token) return { error: "not signed in", signIn: "kept" }
          const day = beijingDay()
          const [wallet, led, calls] = await Promise.allSettled([
            siteJson(token, BALANCE_PATH, "魔粒余额查询"),
            readLedger(token, day),
            siteJson(token, RATE_LIMIT_PATH, "今日用量查询"),
          ])
          if (wallet.status === "rejected") throw wallet.reason
          const data = dataOf(wallet.value)
          const available = num(data?.available_balance)
          const frozen = num(data?.frozen_amount)
          const windows = []
          const warnings = []
          if (available != null) windows.push({ name: "魔粒可用余额", used: 0, display: `${amountText(available)} 魔粒`, aside: true })
          if (frozen != null && frozen > 0) windows.push({ name: "魔粒冻结", used: 0, display: `${amountText(frozen)} 魔粒`, aside: true })
          if (led.status === "fulfilled") {
            if (led.value.complete) {
              const earned = led.value.totalOn(day, false)
              if (earned != null) windows.push({ name: "今日发放", used: 0, display: `${amountText(earned)} 魔粒`, aside: true })
            } else warnings.push("魔粒发放记录超过查询上限，今日合计未确认")
          } else warnings.push(String(led.reason?.message ?? led.reason))
          if (calls.status === "fulfilled") {
            const used = num(dataOf(calls.value)?.currentUsagePerDay)
            if (used != null) windows.push({ name: "今日已调用", used: 0, display: `${used} 次`, aside: true, resetsAt: beijingMidnight() })
          } else warnings.push(String(calls.reason?.message ?? calls.reason))
          return {
            plan: NAME,
            user: a?.metadata?.name || a?.accountId,
            windows,
            ...(warnings.length ? { warnings } : {}),
          }
        } catch (e) {
          return { error: String(e?.message ?? e), signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      async checkin(getAuth) {
        const token = tokenOf(await getAuth())
        if (!token) return { outcome: "failed", message: "ModelScope：未登录" }
        try {
          return await claim(token, { confirmDelay: num(process.env.MODELSCOPE_CONFIRM_DELAY_MS) ?? 2000 })
        } catch (e) {
          return { outcome: "failed", message: String(e?.message ?? e) }
        }
      },
    },
    async config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      // no static model table on purpose (models.rs): the list is per-account
      config.provider[ID] = { name: NAME, npm: "@ai-sdk/openai-compatible", api: inferenceBase(), ...was, models: { ...(was.models ?? {}) } }
    },
    provider: {
      id: ID,
      async models(p, { auth } = {}) {
        const token = tokenOf(auth)
        if (!token) return p.models
        // failure keeps the current list (host also falls back to its cache)
        const live = await fetchModels(token)
        if (!Object.keys(live).length) throw new Error("ModelScope 模型目录为空或格式不认识（保留现有清单）")
        return { ...p.models, ...live }
      },
    },
  }
}

export const _internal = { ID, NAME, beijingDay, beijingMidnight, tokenFrom, parseIdentity, readLedger, claim, succeeded, dateOf, textTimeMs, rewordFailure }
