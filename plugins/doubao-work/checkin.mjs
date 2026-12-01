// 每日签到 / 奖励领取：移植自 Agent2Providers doubaowork/{checkin,checkin_state,rewards}.rs。
// 规则照搬：每日签到走 landing/checkin（任务领奖接口不能推进每日签到状态），同一签到只提交一次；
// 领取回执不是到账证明，最终以官方 checked_in_today 为准；待确认记录先于写请求落盘，重试 / 重启后只回查同一任务。
import fs from "node:fs"
import path from "node:path"
import { DoubaoError, beijingDay, fnum, number, post, send, jsonResponse, text, upstreamError } from "./api.mjs"

const V3_GROUP = "pc_incentive_task_mvp_v3"
const CLAIM_PATH = "/alice/ug/campaign/item/reward/claim/" // 额外奖励（里程碑 / 任务）
const CHECKIN_PATH = "/alice/ug/campaign/landing/checkin" // 每日签到
const SYSTEM_ERROR = 710010702
const CONFIRM_BUDGET_MS = 18000
const RETRY_GAP_MS = 10 * 60 * 1000
const CONFIRM_WINDOW_MS = 30 * 60 * 1000
const MAX_ROUNDS = 4
const VERSION = 1

// 进程内串行：签到与额外奖励领取不并发（rewards.rs claim_lock）
let lock = Promise.resolve()
export function withLock(fn) {
  const run = lock.then(fn, fn)
  lock = run.catch(() => {})
  return run
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- rewards.rs ------------------------------------------------------------

export async function detail(c) {
  // 新版按 basic/core/im 分域下发启动配置，活动入口在 basic 域；旧接口兜底
  let launch
  try {
    launch = await post(c, "/alice/basic/launch", {})
  } catch (e) {
    if (e?.status !== 404 && e?.status !== 405) throw e
    launch = await post(c, "/alice/user/launch", {})
  }
  const ld = launch?.data
  if (!ld || typeof ld !== "object" || Array.isArray(ld)) throw new DoubaoError(502, "豆包工作未返回有效的活动配置，请稍后重新查询")
  const group = text(ld.ug_campaign_info, "campaign_group_code")
  if (!group) return null
  return { group, value: await campaignDetail(c, group) }
}

export async function campaignDetail(c, group) {
  const p = group === V3_GROUP ? "/alice/ug/campaign/v3/detail/" : "/alice/ug/campaign/list/"
  const value = await post(c, p, { campaign_group_code: group })
  const data = value?.data
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new DoubaoError(502, "豆包工作活动详情格式无效")
  if (group === V3_GROUP && typeof data.campaign_code === "string" && data.campaign_code && data.campaign_code !== group)
    throw new DoubaoError(502, "豆包工作返回了不匹配的活动组")
  return value
}

export function tasks(value, group) {
  const out = []
  const collect = (v, group, depth) => {
    if (depth > 8 || !v || typeof v !== "object") return
    group = text(v, "campaign_group_code") ?? text(v, "campaign_code") ?? group
    for (const key of ["tasks", "campaigns", "milestones"]) {
      for (const row of Array.isArray(v[key]) ? v[key] : []) {
        const item = text(row, "campaign_code")
        if (!item) continue
        const g = text(row, "campaign_group_code") ?? group
        const dc = row?.daily_checkin
        const daily = typeof dc?.checked_in_today === "boolean" || row?.task_kind === "daily_signin"
        const checked = typeof dc?.checked_in_today === "boolean" ? dc.checked_in_today : undefined // undefined = 状态未知
        const state = number(row?.task_status) ?? 0
        const direct = number(row?.reward_mode) === 2 || key === "milestones"
        const body = direct
          ? g
            ? { task_id: "", campaign_group_code: g, campaign_item_code: item }
            : undefined
          : text(row, "task_id")
            ? { task_id: text(row, "task_id") }
            : undefined
        const points = fnum(dc?.reward?.reward_amount) ?? fnum(row?.reward_summaries?.[0]?.reward_amount)
        const days = number(dc?.continuous_days)
        const task = {
          key: item,
          title: text(row, "title") ?? text(row, "name") ?? item,
          group: g,
          state,
          daily,
          checked,
          body: state === 2 || (daily && direct && (state === 1 || state === 4)) ? body : undefined,
          points,
          streak: days !== undefined && days <= 0xffffffff ? days : undefined,
        }
        if (!out.some((o) => o.key === task.key && o.group === task.group)) out.push(task)
      }
    }
    if (v.campaign_group) collect(v.campaign_group, group, depth + 1)
    for (const child of Array.isArray(v.campaign_groups) ? v.campaign_groups : []) collect(child, group, depth + 1)
  }
  collect(value?.data ?? value, group, 0)
  return out
}

export function receipt(value) {
  const data = value?.data
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new DoubaoError(502, "豆包工作未返回奖励领取回执")
  const be = data.biz_error
  if (be !== undefined && be !== null) {
    const code = number(be?.code)
    if (!(code === 0 || code === 4 || code === 6)) throw upstreamError(200, be)
  }
  if (data.success === false) throw new DoubaoError(502, "豆包工作奖励领取被拒绝", { code: "reward_rejected" })
  return number(data.task_status) === 3 || data.checked_in_today === true || data.daily_checkin?.checked_in_today === true
}

function statusOf(group, value) {
  const ts = tasks(value, group).filter((t) => !t.daily)
  return {
    tasks: ts.map((t) => ({ key: t.key, title: t.title, group: t.group, points: t.points, done: t.state === 3, blocked: !t.body && t.state !== 3 })),
    earned: ts.filter((t) => t.state === 3).reduce((s, t) => s + (t.points ?? 0), 0),
    total: ts.reduce((s, t) => s + (t.points ?? 0), 0),
    unclaimed: ts.filter((t) => t.body && t.state !== 3).length,
    settled: ts.length > 0 && ts.every((t) => t.state === 3),
  }
}

// 额外奖励（非每日的里程碑 / 任务奖励）：rewards.rs claim_extras
export async function claimExtras(c) {
  const d = await detail(c)
  if (!d) return { tasks: [], claimed: 0, failed: 0, unclaimed: 0, settled: false, results: [] }
  const pending = tasks(d.value, d.group).filter((t) => !t.daily && t.body && t.state !== 3)
  const attempted = new Set()
  const results = []
  for (const t of pending) {
    const id = t.group + "\0" + t.key
    if (attempted.has(id)) continue
    attempted.add(id)
    try {
      receipt(await post(c, CLAIM_PATH, t.body))
      results.push({ key: t.key, title: t.title, points: t.points, ok: true })
    } catch (e) {
      results.push({ key: t.key, title: t.title, points: t.points, ok: false, error: e?.message ?? String(e) })
    }
  }
  const fresh = await detail(c)
  const state = fresh ? statusOf(fresh.group, fresh.value) : statusOf(d.group, d.value)
  const verified = new Set(fresh ? tasks(fresh.value, fresh.group).filter((t) => t.state === 3).map((t) => t.key) : [])
  for (const r of results)
    if (r.ok && !verified.has(r.key)) {
      r.ok = false
      r.error = "官方尚未确认奖励到账，请稍后查询"
    }
  const claimed = results.filter((r) => r.ok).length
  return { ...state, claimed, failed: results.length - claimed, results }
}

// ---- checkin_state.rs：台账（每账号一个 JSON 文件） -------------------------

export class Ledger {
  constructor(file) {
    this.file = file
    this.day = beijingDay()
    this.pending = null
  }
  static load(file) {
    const l = new Ledger(file)
    let raw
    try {
      raw = fs.readFileSync(file, "utf8")
    } catch (e) {
      if (e?.code === "ENOENT") return l
      throw new DoubaoError(502, `读取豆包工作签到记录失败，未提交领取：${e?.message ?? e}`)
    }
    const invalid = () => new DoubaoError(500, "豆包工作签到记录无效，已停止提交领取以避免重复操作")
    let s
    try {
      s = JSON.parse(raw)
    } catch {
      throw invalid()
    }
    if (s === null) return l
    if (s?.version !== VERSION || typeof s.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.day)) throw invalid()
    if (s.day > l.day) throw new DoubaoError(500, "系统日期早于豆包工作签到记录，请先校准时间")
    if (s.day < l.day) return l
    const a = s.pending
    if (a) {
      if (
        !["item_reward", "landing_checkin", undefined].includes(a.endpoint) ||
        !String(a.group ?? "").trim() ||
        !String(a.item ?? "").trim() ||
        !(a.submittedAt > 0) ||
        beijingDay(a.submittedAt) !== s.day ||
        (a.points !== undefined && a.points !== null && !(Number.isFinite(a.points) && a.points >= 0))
      )
        throw invalid()
      l.pending = a
    }
    return l
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = this.file + ".tmp"
      fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, day: this.day, pending: this.pending }))
      fs.renameSync(tmp, this.file)
    } catch (e) {
      throw new DoubaoError(502, `保存豆包工作签到记录失败：${e?.message ?? e}`)
    }
  }
  clear() {
    const prev = this.pending
    this.pending = null
    try {
      this.save()
    } catch {
      this.pending = prev
    }
  }
}

export function retryAt(attempt, now = Date.now()) {
  const next = now + RETRY_GAP_MS
  return attempt.rounds < MAX_ROUNDS && next <= attempt.submittedAt + CONFIRM_WINDOW_MS && beijingDay(next) === beijingDay(now) ? next : null
}

// ---- checkin.rs ------------------------------------------------------------

const ensureDay = (day) => {
  if (beijingDay() !== day) throw new DoubaoError(409, "签到确认已跨过北京时间零点，未将昨日结果计为今日签到，请重新查询今日活动")
}

const confirming = (e) => {
  if ([401, 403, 429].includes(e?.status)) return false
  const m = String(e?.message ?? "").trim().replace(/^豆包工作：/, "").replace(/。+$/, "")
  return m === "领取结果确认中，请稍后重试"
}
const rejected = (e) => e?.code === "reward_rejected" || [400, 401, 403, 404, 405, 422, 429].includes(e?.status)

function completed(task, submittedNow, points) {
  const r = submittedNow
    ? { outcome: "claimed", message: "豆包工作签到奖励已领取，已回查确认" }
    : { outcome: "done", message: "今日已领取豆包工作签到奖励，已由官方确认" }
  if (task.streak !== undefined) r.streak = task.streak
  if (submittedNow) {
    const p = points ?? task.points
    if (p !== undefined && p !== null) r.credit = `${p} 额度`
  }
  return r
}

function waiting(attempt) {
  const at = retryAt(attempt)
  return {
    outcome: "inactive",
    message: at
      ? "豆包工作领取结果待确认，稍后只查询结果，不会重复提交领取"
      : "豆包工作今日领取仍未确认，请前往官方客户端查看；再次点击仅查询结果，不会重复领取",
    // 网关调度器到 until 再来一次（只回查，不重复提交）
    ...(at ? { until: new Date(at).toISOString() } : {}),
  }
}

function findPending(value, attempt) {
  const t = tasks(value, attempt.group).find((t) => t.daily && t.checked !== undefined && t.key === attempt.item && t.group === attempt.group)
  if (!t) throw new DoubaoError(502, "豆包工作回查未返回原签到任务，尚未确认到账；再次点击只查询结果")
  return t
}
// landing/checkin 回执：biz_error 非 0 即失败；idempotent=true 视为已受理；否则看 checked_in
function checkinReceipt(value) {
  const data = value?.data
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new DoubaoError(502, "豆包工作未返回签到回执")
  const be = data.biz_error
  if (be !== undefined && be !== null && number(be?.code) !== 0) throw upstreamError(200, be)
  if (data.idempotent === true) return
  if (data.checked_in === true) return
  if (data.checked_in === false) throw new DoubaoError(502, "豆包工作未完成签到，稍后查询官方状态")
  throw new DoubaoError(502, "豆包工作签到回执缺少完成标记，稍后查询官方状态")
}

async function reconcile(c, ledger, submittedNow) {
  const attempt = ledger.pending
  if (!attempt) throw new DoubaoError(500, "豆包工作缺少待确认任务，未提交领取")
  const deadline = Date.now() + CONFIRM_BUDGET_MS
  for (const delay of [0, 2, 4]) {
    if (delay) await sleep(delay * 1000)
    ensureDay(ledger.day)
    const left = deadline - Date.now()
    let timer
    const value = await Promise.race([
      campaignDetail(c, attempt.group),
      new Promise((_, no) => (timer = setTimeout(() => no(new DoubaoError(504, "豆包工作签到结果查询超时；领取记录已保留，再次点击只查询结果")), Math.max(0, left)))),
    ]).finally(() => clearTimeout(timer))
    ensureDay(ledger.day)
    const after = findPending(value, attempt)
    if (after.checked === true) {
      const r = completed(after, submittedNow && !attempt.replayed, attempt.points)
      ledger.clear()
      return r
    }
    if (retryAt(attempt) === null) break
  }
  if (attempt.upstreamFailure === SYSTEM_ERROR) {
    ledger.clear()
    throw new DoubaoError(502, `豆包官方签到服务返回系统错误（${SYSTEM_ERROR}），回查确认今日仍未签到；请稍后重试或在官方客户端查看`, { upstreamCode: SYSTEM_ERROR })
  }
  return waiting(attempt)
}

async function execute(c, ledger) {
  if (ledger.pending) {
    if (ledger.pending.endpoint === "landing_checkin") {
      ledger.pending.rounds = (ledger.pending.rounds ?? 0) + 1
      ledger.save()
      return reconcile(c, ledger, false)
    }
    // 旧版记录只提交过任务领奖：官方已签就结束；明确未签才改走签到入口
    const value = await campaignDetail(c, ledger.pending.group)
    ensureDay(ledger.day)
    const t = findPending(value, ledger.pending)
    if (t.checked === true) {
      const r = completed(t, false)
      ledger.clear()
      return r
    }
    ledger.pending = null
    ledger.save()
  }
  const d = await detail(c)
  if (!d) return { outcome: "inactive", message: "当前账号未下发豆包工作签到活动，无需反复领取" }
  const daily = tasks(d.value, d.group).filter((t) => t.daily)
  if (daily.length > 1) throw new DoubaoError(502, "豆包工作返回了多个每日签到任务，无法确定领取对象，未提交领取")
  const task = daily.pop()
  if (!task) return { outcome: "inactive", message: "当前活动未提供每日签到任务" }
  ensureDay(ledger.day)
  // 每日任务有明确的布尔标记，不能用 task_status=3 覆盖 checked_in_today=false
  if (task.checked === true) return completed(task, false)
  if (task.checked !== false) throw new DoubaoError(502, "豆包工作每日签到状态未知，未提交领取")
  ensureDay(ledger.day)
  ledger.pending = { group: task.group, item: task.key, endpoint: "landing_checkin", submittedAt: Date.now(), rounds: 1, points: task.points ?? null, replayed: false }
  // 保存失败就不发写请求，防止重启或并发丢掉重复提交保护
  ledger.save()
  ensureDay(ledger.day)
  let response, error
  try {
    response = await jsonResponse(await send(c, CHECKIN_PATH, { scene: task.group }), true)
    checkinReceipt(response)
  } catch (e) {
    error = e
  }
  if (error) {
    if (error.upstreamCode === SYSTEM_ERROR) {
      ledger.pending.upstreamFailure = SYSTEM_ERROR
      ledger.save()
      return reconcile(c, ledger, false)
    }
    if (!confirming(error)) {
      // 明确拒绝可重试；断网、超时、损坏回执都不能证明写请求没生效
      if (rejected(error)) ledger.clear()
      throw error
    }
  }
  if (response && ledger.pending) {
    ledger.pending.replayed = response?.data?.idempotent === true
    const pts = fnum(response?.data?.reward_amount)
    if (pts !== undefined) ledger.pending.points = pts
    ledger.save()
  }
  return reconcile(c, ledger, true)
}

export async function runCheckin(c, ledgerFile) {
  return withLock(async () => {
    const ledger = Ledger.load(ledgerFile)
    return execute(c, ledger)
  })
}
