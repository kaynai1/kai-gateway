// 0.7.4 额度读数的统一解释（参考 magpie quotaOfPlugin 与 Agent2API 的「余额不足 · 暂停派单」）：
// - mainReading：一个账号「还剩多少」——有上限的主窗口 > 钱包余额 > 只有百分比的窗口 > 只有文字的窗口
// - quotaState：额度是不是已经用完（非 aside 的窗口用到 100%、主窗口剩 0、钱包余额为 0），什么时候重置
// - 用完的账号在转发时排到最后（仍作后备），余额回升或到了重置时间自动恢复；上游回 402 / 额度类 429 也会临时标记
import { allChannels, db, getSetting } from "./db";

export const WIN_ZH: Record<string, string> = {
  "Credits": "套餐积分", "Extra credits": "额外积分", "Total credits": "总积分", "Add-on credits": "加油包",
  "Monthly credits": "每月积分", "Purchased credits": "购买积分", "Bonus credits": "赠送积分", "Requests": "请求次数",
  "Rate limit": "速率限制", "On-demand": "按需用量", "Total": "合计", "Free usage": "免费用量", "Extra usage": "额外用量",
  "AI Q&A": "AI 问答", "ACUs": "ACU 额度", "Free models": "免费模型", "This month via magpie": "本月经网关用量",
  "5-hour window": "5 小时窗口", "Weekly": "每周", "Daily": "每日", "Monthly": "每月", "Premium requests": "高级请求",
};
export function winName(n: string): string {
  if (!n) return "额度";
  if (WIN_ZH[n]) return WIN_ZH[n];
  let m: RegExpExecArray | null;
  if ((m = /^(\d+)[- ]?(hour|h)s?( window)?$/i.exec(n))) return `${m[1]} 小时窗口`;
  if ((m = /^(\d+)[- ]?days?( window)?$/i.exec(n))) return `${m[1]} 天窗口`;
  if (/^weekly/i.test(n)) return n.replace(/^weekly/i, "每周");
  if (/^daily/i.test(n)) return n.replace(/^daily/i, "每日");
  if (/^monthly/i.test(n)) return n.replace(/^monthly/i, "每月");
  return n;
}

const fin = (v: any) => typeof v === "number" && isFinite(v);
const est = (w: any) => /estimated|估算/i.test(w?.name || "");
export type Reading = { left: number; lim: number | null; unit: string; kind: "count" | "wallet" | "percent" | "text"; name: string; until?: string; resetsAt?: string };
export function mainReading(u: any): Reading | null {
  if (!u || typeof u !== "object") return null;
  const wins = (u.windows || []).filter((w: any) => w && !est(w));
  const lim = wins.filter((w: any) => fin(w.limit) && w.limit > 0 && fin(w.amount));
  const main = lim.find((w: any) => !w.aside) || lim[lim.length - 1];
  if (main) return { left: Math.max(0, main.limit - main.amount), lim: main.limit, unit: main.unit && main.unit !== "credits" ? main.unit : "", kind: "count", name: main.name || "", until: u.until, resetsAt: main.resetsAt };
  const walletOf = (list: any[]): Reading | null => {
    if (!list.length) return null;
    const unit = list[0].unit || "";
    const same = list.filter((w: any) => (w.unit || "") === unit);
    return { left: same.reduce((a: number, w: any) => a + w.balance, 0), lim: null, unit: unit === "credits" ? "" : unit, kind: "wallet", name: same.length === 1 ? same[0].name || "" : "", until: u.until };
  };
  const bal = wins.filter((w: any) => fin(w.balance));
  const w1 = walletOf(bal.filter((w: any) => !w.aside));
  if (w1) return w1;
  // 决定能不能用的百分比窗口（非 aside）优先于参考用的钱包
  const pct = wins.filter((w: any) => fin(w.used) && !w.aside);
  if (pct.length) {
    const top = pct.reduce((a: any, b: any) => (b.used > a.used ? b : a));
    return { left: Math.max(0, 100 - top.used), lim: 100, unit: "%", kind: "percent", name: top.name || "", until: u.until, resetsAt: top.resetsAt };
  }
  const w2 = walletOf(bal);
  if (w2) return w2;
  const nums = wins.map((w: any) => parseFloat(String(w.display ?? "").replace(/,/g, ""))).filter((n: number) => isFinite(n));
  if (nums.length) return { left: nums.reduce((a: number, b: number) => a + b, 0), lim: null, unit: "", kind: "text", name: "", until: u.until };
  return u.until ? { left: NaN, lim: null, unit: "", kind: "text", name: "", until: u.until } : null;
}

export type QState = { exhausted: boolean; why: string; until: number | null };
export function quotaState(u: any): QState {
  const no: QState = { exhausted: false, why: "", until: null };
  if (!u || typeof u !== "object" || (u.error && !(u.windows || []).length)) return no;
  const wins = (u.windows || []).filter((w: any) => w && !est(w) && !w.aside);
  const resetOf = (w: any) => (typeof w?.resetsAt === "number" ? (w.resetsAt < 1e11 ? w.resetsAt * 1000 : w.resetsAt) : w?.resetsAt ? Date.parse(w.resetsAt) : NaN);
  // 有上限、非 aside 的窗口任何一个用满就不能用（magpie：用完非 aside 窗口会挡住账号）
  for (const w of wins) {
    const full = (fin(w.limit) && w.limit > 0 && fin(w.amount) && w.amount >= w.limit) || (fin(w.used) && w.used >= 100);
    if (full) {
      const t = resetOf(w);
      return { exhausted: true, why: `${winName(w.name)}已用完`, until: isFinite(t) && t > Date.now() ? t : null };
    }
  }
  const wallets = wins.filter((w: any) => fin(w.balance));
  if (wallets.length && wallets.every((w: any) => w.balance <= 0) && !wins.some((w: any) => fin(w.limit) && w.limit > 0)) return { exhausted: true, why: "余额为 0", until: null };
  return no;
}

// ---- 标记：来自额度读数或上游报错 ----
type Mark = { until: number; why: string; from: "usage" | "upstream"; at: number };
const marks = new Map<string, Mark>();
const NO_RESET_HOLD = 60 * 60 * 1000; // 没有重置时间：先避让 1 小时，下次额度刷新再判断
export function skipExhausted() {
  return getSetting<any>("plus", {}).skipExhausted !== false;
}
export function exhaustedOf(key: string): Mark | null {
  const m = marks.get(key);
  if (!m) return null;
  if (m.until <= Date.now()) {
    marks.delete(key);
    return null;
  }
  return m;
}
export function clearExhausted(key: string) {
  marks.delete(key);
}
// 额度刷新后调用；返回 true 表示这次刚变成「用完」（用于推送一次提醒）
export function noteUsage(key: string, u: any): boolean {
  const s = quotaState(u);
  const was = marks.get(key);
  if (!s.exhausted) {
    if (was?.from === "usage") marks.delete(key);
    // 上游报的用完：读数已明显回升（主窗口还有 >1% 或钱包 >0）就解除
    if (was?.from === "upstream") {
      const r = mainReading(u);
      if (r && isFinite(r.left) && r.left > 0 && (r.lim == null || r.left / r.lim > 0.01)) marks.delete(key);
    }
    return false;
  }
  marks.set(key, { until: s.until ?? Date.now() + NO_RESET_HOLD, why: s.why, from: "usage", at: was?.at ?? Date.now() });
  return !was;
}
const QUOTA_RE = /insufficient[_ ]?(quota|balance|credit)|quota[_ ]?(exceeded|exhausted)|exceeded your (current )?quota|out of credits|no (remaining )?credits|credits? (exhausted|depleted|used up)|usage limit (reached|exceeded)|monthly limit|余额不足|额度(已)?(用完|用尽|耗尽|不足)|积分不足|次数(已)?用完|配额(已)?(用完|耗尽)|payment required/i;
export function isQuotaError(status: number, text: string) {
  if (status === 402) return true;
  if (status === 429 || status === 403 || status === 400) return QUOTA_RE.test(text || "");
  return false;
}
// 上游说额度没了：按读数里的重置时间（没有就 1 小时）暂停派单
export function markUpstream(key: string, status: number, text: string): boolean {
  if (!isQuotaError(status, text)) return false;
  let until = Date.now() + NO_RESET_HOLD;
  try {
    const row = db.query("SELECT usage_cache FROM channels WHERE key = ?").get(key) as any;
    const u = row?.usage_cache ? JSON.parse(row.usage_cache) : null;
    const s = quotaState(u);
    if (s.until) until = s.until;
    else {
      const r = mainReading(u);
      if (r?.resetsAt && Date.parse(r.resetsAt) > Date.now()) until = Date.parse(r.resetsAt);
    }
  } catch {}
  marks.set(key, { until, why: `上游报额度不足（${status}）：${String(text || "").slice(0, 80)}`, from: "upstream", at: Date.now() });
  return true;
}
// 启动时按缓存的读数恢复标记
export function loadMarks() {
  for (const c of allChannels()) {
    if (!c.usage_cache) continue;
    try {
      noteUsage(c.key, JSON.parse(c.usage_cache));
    } catch {}
  }
}
export function marksView() {
  const out: Record<string, Mark> = {};
  for (const k of [...marks.keys()]) {
    const m = exhaustedOf(k);
    if (m) out[k] = m;
  }
  return out;
}
