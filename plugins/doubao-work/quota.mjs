// 额度查询：移植自 Agent2Providers doubaowork/quota.rs，输出成网关 usage 的形状
// {plan, windows:[{name, amount(已用), limit(总量), unit, display, used(已用百分比), resetsAt, aside}], error?}
import { fnum, number, post } from "./api.mjs"

const stamp = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
  if (!(n > 0)) return undefined
  return n < 1e12 ? n * 1000 : n // 上游是秒；网关页面要毫秒
}
const limits = (section) =>
  (Array.isArray(section?.window_limit_groups) ? section.window_limit_groups : []).flatMap((g) =>
    (Array.isArray(g?.window_limits) ? g.window_limits : []).map((l) => [g, l]),
  )
const windowType = (l) => number(l?.window_type)
const usable = (s) => s?.usage_exhausted !== true && limits(s).some(([, l]) => [1, 2, 4].includes(windowType(l)))

function plan(value) {
  const d = value?.data ?? value
  for (const v of [d?.membership_display_name, d?.current_subscription?.display?.short_name, d?.current_subscription?.display?.product_name, d?.subscription?.display?.short_name])
    if (typeof v === "string" && v) return v
  return undefined
}
function remainingPercent(l) {
  const used = fnum(l?.used_percent)
  if (used !== undefined) return Math.min(100, Math.max(0, 100 - used))
  const t = fnum(l?.total_amount)
  const u = fnum(l?.used_amount)
  return t !== undefined && u !== undefined && t > 0 ? Math.min(100, Math.max(0, ((t - u) / t) * 100)) : undefined
}
const f2 = (n) => (Math.round(n * 100) / 100).toString()

function windowOf(name, l, { unlimited = false, reset, aside = false } = {}) {
  const total = fnum(l?.total_amount)
  const used = fnum(l?.used_amount)
  const remain = total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined
  const pct = remainingPercent(l)
  const display = unlimited
    ? "不限"
    : remain !== undefined
      ? total !== undefined
        ? `剩 ${f2(remain)} / ${f2(total)}`
        : `剩 ${f2(remain)}`
      : pct !== undefined
        ? `剩余 ${pct.toFixed(0)}%`
        : "—"
  const w = { name, unit: "额度", display }
  if (!unlimited && total !== undefined && used !== undefined) {
    w.limit = total
    w.amount = used
  }
  if (!unlimited && pct !== undefined) w.used = 100 - pct
  if (reset) w.resetsAt = reset
  if (aside) w.aside = true
  return w
}

export async function queryUsage(c) {
  const overview = await post(c, "/alice/commerce/sale/subscription/overview/", { product_line: "membership" })
  let entry, entryErr
  try {
    entry = await post(c, "/alice/commerce/sale/subscription/entry/config/", {})
  } catch (e) {
    entryErr = e
  }
  const data = overview?.data ?? overview
  const personal = data?.window_limit_section
  const enterprise = data?.enterprise_window_limit_section
  const hasPersonal = data?.member_info?.hasActiveSubscription === true
  const hasEnterprise = data?.member_info?.hasEnterpriseSubscription === true
  const entSel = hasEnterprise && (usable(enterprise) || !hasPersonal || !usable(personal))
  const section = entSel ? enterprise : hasPersonal ? personal : null
  const windows = []
  const rows = [
    ...limits(section).filter(([, l]) => [1, 2, 4].includes(windowType(l))),
    ...limits(data?.quota_package_section).filter(([, l]) => !entSel && windowType(l) === 3),
  ]
  for (const [g, l] of rows) {
    const t = windowType(l)
    const [code, label] = t === 1 ? ["5h", "5 小时"] : t === 2 ? ["weekly", "近 7 天"] : t === 4 ? ["monthly", "每月"] : ["subscription", "订阅额度"]
    const gname = typeof g?.feature_group_name === "string" ? g.feature_group_name : ""
    const exempt = code === "5h" && l?.exemption?.active === true
    const unlimited = l?.unlimited === true || exempt
    const reset = exempt ? stamp(l?.exemption?.end_time) : stamp(l?.end_time)
    windows.push(windowOf(`${gname} ${label}`.trim(), l, { unlimited, reset }))
  }
  if (!entSel) {
    const bonus = limits(data?.incentive_quota_section).find(([, l]) => windowType(l) === 3)?.[1]
    if (bonus) {
      const w = windowOf("奖励额度", bonus, { aside: windows.length > 0 })
      const exp = stamp(bonus?.end_time)
      if (exp) w.runsOutAt = exp
      windows.push(w)
    }
  }
  const out = { plan: plan(entry) ?? plan(overview) ?? (windows.length ? undefined : "暂无可用额度"), windows }
  if (entryErr) out.warnings = [entryErr.message]
  return out
}
