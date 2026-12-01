// 每日签到调度：
// - 每天（北京时间）到了设置的签到时间后，每个启用签到的账号签一次
// - failed 30 分钟后重试；插件给了 until（如 Qoder 10:00 换日）就到那时再签
// - 进程内每分钟对一次表；InstaBox 暂停期间不跑，靠外部请求 /cron/checkin 唤醒
import { allChannels, db, getSetting, setSetting } from "./db";
import { checkinOf, keepSignedInAll, providerMeta, providers, usageOf } from "./host";
import { exhaustedOf, loadMarks, mainReading, noteUsage, winName } from "./quota";
import { runWbTasks } from "./wbtasks";
import { EXTRA_TASK_ZH, runExtraTasks } from "./extratasks";
import { OUTCOME_ZH, PROVIDER_ZH } from "./i18n";
import { notifyCfg, saveNotify, notifyAll, anyEnabled } from "./notify";

const RETRY_MS = 30 * 60 * 1000;

export function beijingDay(d = new Date()) {
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function beijingMinutes(d = new Date()) {
  const b = new Date(d.getTime() + 8 * 3600 * 1000);
  return b.getUTCHours() * 60 + b.getUTCMinutes();
}

// jitter：每天在签到时间后随机推迟 0~jitter 分钟（每天不同），账号之间再随机间隔几秒，避免每天同一秒、同一 IP 连签
// windows：按平台单独的签到时刻（Qoder 10:01 换日、ZCode 19:01 开放领取），其余跟随 time
// makeup：补签轮，到点后把今天失败的账号再签一次（不受 30 分钟/6 次限制，每天一次）
export type Schedule = { enabled: boolean; time: string; retry: boolean; jitter: number; windows: Record<string, string>; makeup: string };
export const DEFAULT_WINDOWS: Record<string, string> = { "qoder-cn": "10:01", qoder: "10:01", zcode: "19:01" };
export function schedule(): Schedule {
  const s = { enabled: true, time: "08:30", retry: true, jitter: 15, makeup: "22:00", ...getSetting<Partial<Schedule>>("schedule", {}) } as Schedule;
  s.windows = { ...DEFAULT_WINDOWS, ...(s.windows ?? {}) };
  return s;
}
const toMin = (t: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
// 某个平台今天的签到时刻：有单独窗口就用窗口（不加随机推迟），否则用全局时间 + 随机推迟
export function providerStart(provider: string, day = beijingDay()) {
  const w = toMin(schedule().windows[provider]);
  return Number.isFinite(w) ? w : startMinute(day);
}
function makeupMinute() {
  const m = toMin(schedule().makeup);
  return Number.isFinite(m) ? m : Infinity;
}
function dayOffset(day: string, max: number) {
  if (!max) return 0;
  let h = 2166136261;
  for (const ch of day + "kai") h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0) % (max + 1);
}
// 今天实际开始签到的时刻（分钟，北京时间）
export function startMinute(day = beijingDay()) {
  const s = schedule();
  const [h, m] = s.time.split(":").map(Number);
  return h * 60 + m + dayOffset(day, Math.max(0, Math.min(60, s.jitter || 0)));
}
const hhmm = (n: number) => `${String(Math.floor(n / 60) % 24).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

// ---- 唤醒记录：外部 Cron 每次叫醒都记一笔，后台能看到定时器到底有没有在跑 ----
export type Wake = { at: number; source: string; ran: number; note?: string };
export function wakes(): Wake[] {
  return getSetting<Wake[]>("wakes", []);
}
export function noteWake(w: Wake) {
  setSetting("wakes", [w, ...wakes()].slice(0, 30));
}

export function nextRun(): string {
  const s = schedule();
  if (!s.enabled) return "";
  const now = new Date();
  const today = beijingDay(now);
  const day = beijingMinutes(now) < startMinute(today) ? today : beijingDay(new Date(now.getTime() + 86400000));
  const w = Object.entries(s.windows).map(([p, t]) => `${PROVIDER_ZH[p]?.name ?? p} ${t}`).join("，");
  return `${day} ${hhmm(startMinute(day))}${w ? `（${w}）` : ""}`;
}
export function dueNow() {
  const ids = new Set(allChannels().map((c) => c.provider));
  const starts = [startMinute(), ...Object.entries(schedule().windows).filter(([p]) => ids.has(p)).map(([, t]) => toMin(t)).filter(Number.isFinite)];
  return beijingMinutes() >= Math.min(...starts);
}

type Last = { day: string; outcome: string; at: number; until: string | null };
export function lastCheckin(key: string): Last | null {
  return db.query("SELECT day, outcome, at, until FROM checkins WHERE channel = ? ORDER BY at DESC LIMIT 1").get(key) as Last | null;
}

let running: Promise<any> | undefined;

// force: 手动“全部签到”，不管今天签没签过
export async function runCheckins(force: boolean, trigger = "定时", only?: string[], quiet = false) {
  if (running) return running;
  running = (async () => {
    const today = beijingDay();
    const results: any[] = [];
    const human = trigger !== "手动";
    const nowMin = beijingMinutes();
    const mk = !force && nowMin >= makeupMinute();
    const ids = new Set(providers().filter((p) => providerMeta(p).checkin));
    for (const c of allChannels()) {
      if (!ids.has(c.provider)) continue;
      if (only && !only.includes(c.key)) continue;
      if (!force && (!c.enabled || !c.checkin_enabled)) continue;
      if (!force && !only && nowMin < providerStart(c.provider, today)) continue; // 还没到这个平台的签到时刻
      const prev = lastCheckin(c.key);
      let tag = trigger;
      if (!force && prev?.day === today) {
        const madeUp = !!db.query("SELECT 1 FROM checkins WHERE channel = ? AND day = ? AND trigger = '补签'").get(c.key, today);
        if (badOut(prev.outcome) && mk && !madeUp) tag = "补签";
        else {
          const wait = prev.until ? Date.parse(prev.until) : prev.outcome === "failed" ? prev.at + RETRY_MS : Infinity;
          if (!(Date.now() >= wait)) continue;
          if (prev.outcome === "failed") {
            if (!schedule().retry) continue;
            const n = (db.query("SELECT COUNT(*) n FROM checkins WHERE channel = ? AND day = ? AND outcome = 'failed'").get(c.key, today) as any).n;
            if (n >= 6) continue; // 一天最多重试 6 次
          }
        }
      }
      if (human && results.length) await new Promise((ok) => setTimeout(ok, 3000 + Math.random() * 12000));
      const r = await checkinOf(c.key);
      const until = r.until ? new Date(r.until as any).toISOString() : null;
      const credit = r.credit !== undefined || r.streak !== undefined ? JSON.stringify({ credit: r.credit, streak: r.streak }) : null;
      db.query("INSERT INTO checkins (at, day, channel, provider, outcome, message, credit, until, trigger) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        Date.now(), today, c.key, c.provider, r.outcome, r.message ?? null, credit, until, tag,
      );
      console.log(new Date().toISOString(), "[checkin]", c.key, r.outcome, r.message ?? "");
      results.push({ key: c.key, provider: c.provider, name: c.name, ...r });
    }
    // 先刷新额度（最多等 60 秒），推送里才能带上签到后的余额
    if (results.length) await Promise.race([refreshUsages(0, results.map((r) => r.key)).catch(() => 0), new Promise((r) => setTimeout(r, 60000))]);
    try { snapBalances(); } catch {}
    if (results.length && !quiet) await notifyResults(results, []).catch((e) => console.log("[notify]", e?.message ?? e));
    return { day: today, count: results.length, results };
  })();
  try {
    return await running;
  } finally {
    running = undefined;
  }
}

const TASK_ZH: Record<string, string> = { keepalive: "WorkBuddy 保活", activity: "WorkBuddy 活跃任务", travel: "WorkBuddy 旅行", growth: "WorkBuddy 活动任务", ...EXTRA_TASK_ZH };
const badOut = (o: string) => o === "failed" || o === "captcha";

// 推送里的「当前余额」：读额度缓存，和后台卡片同一套规则
const fmtN = (n: number) => (Math.round(n * 10) / 10).toLocaleString("zh-CN");
const WINZ: Record<string, string> = { "Credits": "套餐积分", "Extra credits": "额外积分", "Total credits": "总积分", "Add-on credits": "加油包" };
// 主额度窗口的数值（剩余 / 总量），给余额历史和预警用
export function balanceNum(key: string): { left: number; lim: number | null; until?: string; unit?: string } | null {
  const row = db.query("SELECT usage_cache FROM channels WHERE key = ?").get(key) as any;
  if (!row?.usage_cache) return null;
  let u: any;
  try { u = JSON.parse(row.usage_cache); } catch { return null; }
  const r = mainReading(u);
  return r ? { left: r.left, lim: r.lim, until: r.until, unit: r.unit } : null;
}
export function snapBalances() {
  const day = beijingDay();
  for (const c of allChannels()) {
    const b = balanceNum(c.key);
    if (b && isFinite(b.left)) db.query("INSERT INTO balance_hist (day, key, left, lim) VALUES (?, ?, ?, ?) ON CONFLICT(day, key) DO UPDATE SET left = excluded.left, lim = excluded.lim").run(day, c.key, b.left, b.lim);
  }
}
function balanceDiff(key: string) {
  const day = beijingDay();
  const now = db.query("SELECT left FROM balance_hist WHERE key = ? AND day = ?").get(key, day) as any;
  const prev = db.query("SELECT left FROM balance_hist WHERE key = ? AND day < ? ORDER BY day DESC LIMIT 1").get(key, day) as any;
  if (!now || !prev) return "";
  const d = Math.round((now.left - prev.left) * 10) / 10;
  return d ? `，比昨天 ${d > 0 ? "+" : ""}${fmtN(d)}` : "，和昨天持平";
}
// 0.6：按最近 7 天的净消耗速度，估计还能撑几天（每天赠送的额度已经算在净变化里）
export function forecast(key: string): { days: number; perDay: number } | null {
  const rows = db.query("SELECT day, left FROM balance_hist WHERE key = ? ORDER BY day DESC LIMIT 8").all(key) as any[];
  if (rows.length < 2) return null;
  const newest = rows[0], oldest = rows[rows.length - 1];
  const span = (Date.parse(newest.day) - Date.parse(oldest.day)) / 86400000;
  if (span < 1) return null;
  // 只看下降：中途充值或额度重置（突然变多）就从那天之后算
  let from = rows.length - 1;
  for (let i = 0; i < rows.length - 1; i++) if (rows[i].left > rows[i + 1].left * 1.5 + 1) { from = i; break; }
  if (from < 1) return null;
  const a = rows[from], b = rows[0];
  const d = (Date.parse(b.day) - Date.parse(a.day)) / 86400000;
  const perDay = (a.left - b.left) / d;
  const cur = balanceNum(key)?.left ?? b.left;
  if (!(perDay > 0) || !isFinite(cur)) return null;
  return { days: Math.max(0, cur / perDay), perDay };
}
export function forecastText(key: string): string {
  const f = forecast(key);
  if (!f) return "";
  if (f.days > 90) return "";
  return f.days < 1 ? "今天可能用完" : `约 ${Math.round(f.days)} 天后用完`;
}
export function balanceText(key: string): string {
  const t = balanceTextRaw(key);
  const f = forecastText(key);
  return t ? t + balanceDiff(key) + (f ? "，" + f : "") : "";
}
function balanceTextRaw(key: string): string {
  const row = db.query("SELECT usage_cache FROM channels WHERE key = ?").get(key) as any;
  if (!row?.usage_cache) return "";
  let u: any;
  try { u = JSON.parse(row.usage_cache); } catch { return ""; }
  const ex = exhaustedOf(key);
  const exTxt = ex ? `，额度已用完${ex.until - Date.now() < 30 * 86400000 ? "（" + new Date(ex.until + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ") + " 恢复）" : ""}` : "";
  const r = mainReading(u);
  const wins = (u.windows || []).filter((w: any) => !/estimated|估算/i.test(w.name || ""));
  if (r?.kind === "count") return `余额 ${fmtN(r.left)} / ${fmtN(r.lim!)}${r.unit ? " " + r.unit : ""}${exTxt}`;
  if (r?.kind === "wallet") return `余额 ${fmtN(r.left)}${r.unit ? " " + r.unit : ""}${exTxt}`;
  if (r?.kind === "percent") return `${winName(r.name)}剩 ${Math.round(r.left)}%${exTxt}`;
  const txt = wins.filter((w: any) => w.display);
  if (txt.length) return "余额 " + txt.map((w: any) => `${WINZ[w.name] || winName(w.name)} ${String(w.display).replace(/\s*credits?$/i, "")}`).join("，") + exTxt;
  if (u.balance) return `余额 ${u.balance}${exTxt}`;
  return exTxt ? exTxt.slice(1) : "";
}

// 低额度、套餐或登录快到期
export function balanceWarnings() {
  const pct = Number(getSetting<any>("plus", {}).lowPct ?? 10);
  const out: string[] = [];
  const soon = Date.now() + 3 * 86400000;
  for (const c of allChannels()) {
    if (!c.enabled) continue;
    const b = balanceNum(c.key);
    const nm = `${PROVIDER_ZH[c.provider]?.name ?? c.provider}${c.name ? " " + c.name : ""}（${c.key}）`;
    const ex = exhaustedOf(c.key);
    if (ex) {
      out.push(`${nm} ${ex.why}，已暂停派单${ex.until - Date.now() < 30 * 86400000 ? "，" + new Date(ex.until + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ") + " 恢复" : ""}`);
      continue;
    }
    if (b?.lim && isFinite(b.left) && pct > 0 && b.left / b.lim * 100 < pct) out.push(b.unit === "%" ? `${nm} 额度只剩 ${Math.round(b.left)}%` : `${nm} 额度只剩 ${fmtN(b.left)} / ${fmtN(b.lim)}`);
    const u = b?.until ? Date.parse(b.until) : NaN;
    const f = forecast(c.key);
    if (f && f.days <= 3 && !(b?.lim && b.left / b.lim * 100 < pct)) out.push(`${nm} 按最近的用量${f.days < 1 ? "今天可能用完" : `约 ${Math.round(f.days)} 天后用完`}`);
    if (isFinite(u) && u < soon) out.push(`${nm} ${u < Date.now() ? "套餐已到期" : "套餐 " + new Date(u + 8 * 3600_000).toISOString().slice(5, 10) + " 到期"}`);
  }
  return out;
}

// 签到 + 成长任务 → 一条汇总消息
export function buildSummary(results: any[], tasks: any[]) {
  const bad = results.filter((r) => badOut(r.outcome));
  const tbad = tasks.filter((t) => badOut(t.outcome));
  const ok = results.length - bad.length;
  const credit = results.reduce((a, r) => a + (Number(r.credit) || 0), 0) + tasks.reduce((a, t) => a + (Number(t.credit) || 0), 0);
  const nm = (r: any) => `${PROVIDER_ZH[r.provider]?.name ?? r.provider}${r.name ? " " + r.name : ""}`;
  const lines = results.map((r) => `- ${nm(r)}：**${OUTCOME_ZH[r.outcome] ?? r.outcome}**${r.credit ? ` +${r.credit}` : ""}${r.streak ? ` 连签 ${r.streak} 天` : ""}${r.message && badOut(r.outcome) ? " " + r.message : ""}${r.key && balanceText(r.key) ? "（" + balanceText(r.key) + "）" : ""}`);
  if (tasks.length) {
    lines.push("", "成长任务：");
    for (const t of tasks) lines.push(`- ${TASK_ZH[t.kind] ?? t.kind}：**${badOut(t.outcome) ? "失败" : "完成"}**${t.credit ? ` +${t.credit}` : ""}${t.message ? " " + String(t.message).slice(0, 80) : ""}`);
  }
  const warns = balanceWarnings();
  if (warns.length) lines.push("", "提醒：", ...warns.map((w) => "- " + w));
  const nbad = bad.length + tbad.length;
  const title = nbad ? `签到异常 ${nbad} 项（成功 ${ok}/${results.length}）` : `签到完成 ${ok} 个${credit ? `，共 +${credit}` : ""}`;
  const short = nbad ? `签到异常${nbad}项:${[...bad.map((r) => PROVIDER_ZH[r.provider]?.name ?? r.provider), ...tbad.map((t) => TASK_ZH[t.kind] ?? t.kind)].join(",")}` : `签到完成${ok}个${credit ? ` +${credit}` : ""}`;
  return { title, short: short.slice(0, 32), text: lines.join("\n"), bad: nbad };
}

async function notifyResults(results: any[], tasks: any[]) {
  const n = notifyCfg();
  if (n.mode === "off" || !anyEnabled()) return;
  // 汇总用「今天全部记录」，不只是这一轮（早些时候已签的也算进去）
  const all = todayRows();
  const m = buildSummary(all.res.length ? all.res : results, all.tasks.length ? all.tasks : tasks);
  if (n.mode === "error" && !buildSummary(results, tasks).bad) return;
  if (n.mode === "daily") {
    const today = beijingDay();
    // 每天第一次必发；之后只有这一轮真的签了新账号（按平台时刻 / 补签）或有异常才再发
    if (n.lastDailyDay === today && !m.bad && !results.length) return;
    saveNotify({ ...n, lastDailyDay: today });
  }
  await notifyAll(m);
}

// 今天的签到状态（QQ 里发「状态」时回复）
function todayRows() {
  const day = beijingDay();
  const rows = db.query("SELECT channel, provider, outcome, message, credit FROM checkins WHERE day = ? ORDER BY at").all(day) as any[];
  const last = new Map<string, any>();
  for (const r of rows) last.set(r.channel, r);
  const names = new Map(allChannels().map((c) => [c.key, c.name]));
  const res = [...last.values()].map((r) => ({ key: r.channel, provider: r.provider, name: names.get(r.channel) || "", outcome: r.outcome, message: r.message, ...(r.credit ? JSON.parse(r.credit) : {}) }));
  const tasks = db.query("SELECT kind, outcome, message, credit FROM tasks WHERE day = ? ORDER BY at").all(day) as any[];
  return { res, tasks };
}

export function todaySummary() {
  const day = beijingDay();
  const rows = db.query("SELECT channel, provider, outcome, message, credit FROM checkins WHERE day = ? ORDER BY at").all(day) as any[];
  const last = new Map<string, any>();
  for (const r of rows) last.set(r.channel, r);
  const names = new Map(allChannels().map((c) => [c.key, c.name]));
  const res = [...last.values()].map((r) => ({ key: r.channel, provider: r.provider, name: names.get(r.channel) || "", outcome: r.outcome, message: r.message, ...(r.credit ? JSON.parse(r.credit) : {}) }));
  const tasks = (db.query("SELECT kind, outcome, message, credit FROM tasks WHERE day = ? ORDER BY at").all(day) as any[]);
  if (!res.length && !tasks.length) return `今天（${day}）还没有签到记录。下次执行：${nextRun() || "—"}`;
  const m = buildSummary(res, tasks);
  return `${day} ${m.title}\n${m.text.replace(/\*\*(.+?)\*\*/g, "$1")}`;
}

// ---- 额度自动刷新：缓存在 channels.usage_cache，页面直接显示 ----
let usageRunning: Promise<number> | undefined;
export function usageRefreshing() {
  return !!usageRunning;
}
export async function refreshUsages(maxAgeMs = 60 * 60 * 1000, only?: string[]) {
  if (usageRunning) return usageRunning;
  usageRunning = (async () => {
    const ids = new Set(providers().filter((p) => providerMeta(p).usage));
    let n = 0;
    const spentNow: any[] = [];
    for (const c of allChannels()) {
      if (!ids.has(c.provider) || !c.enabled) continue;
      if (only && !only.includes(c.key)) continue;
      if (c.usage_at && Date.now() - c.usage_at < maxAgeMs) continue;
      try {
        const u = await usageOf(c.key);
        if (u) {
          db.query("UPDATE channels SET usage_cache = ?, usage_at = ? WHERE key = ?").run(JSON.stringify(u), Date.now(), c.key);
          if (noteUsage(c.key, u)) spentNow.push(c);
        }
        n++;
      } catch (e: any) {
        db.query("UPDATE channels SET usage_cache = ?, usage_at = ? WHERE key = ?").run(JSON.stringify({ error: e?.message ?? String(e) }), Date.now(), c.key);
      }
    }
    if (spentNow.length) notifyExhausted(spentNow).catch(() => {});
    return n;
  })();
  try {
    return await usageRunning;
  } finally {
    usageRunning = undefined;
  }
}

// 0.7.4：账号刚变成「额度用完」时推送一次（同一账号每天最多一次；推送关闭时不发）
async function notifyExhausted(list: any[]) {
  const n = notifyCfg();
  if (n.mode === "off" || !anyEnabled()) return;
  const day = beijingDay();
  const sent = getSetting<Record<string, string>>("exhausted_sent", {});
  const fresh = list.filter((c) => sent[c.key] !== day);
  if (!fresh.length) return;
  for (const c of fresh) sent[c.key] = day;
  setSetting("exhausted_sent", Object.fromEntries(Object.entries(sent).filter(([, d]) => d >= beijingDay(new Date(Date.now() - 7 * 86400000)))));
  const lines = fresh.map((c) => {
    const ex = exhaustedOf(c.key);
    return `- ${PROVIDER_ZH[c.provider]?.name ?? c.provider}${c.name ? " " + c.name : ""}（${c.key}）：${ex?.why ?? "额度已用完"}${ex && ex.until - Date.now() < 30 * 86400000 ? "，" + new Date(ex.until + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ") + " 恢复" : ""}`;
  });
  await notifyAll({ title: `额度用完 ${fresh.length} 个账号`, short: `额度用完${fresh.length}个`, text: lines.join("\n") + "\n\n这些账号已暂停派单（排到最后作后备），额度恢复后自动回到轮询。", bad: 1 } as any);
}

// 外部唤醒：立刻返回，后台执行；没到今天的签到时刻就等进程内的定时器
export function onWake(source: string, now = false) {
  const s = schedule();
  const today = beijingDay();
  if (!s.enabled && !now) {
    noteWake({ at: Date.now(), source, ran: 0, note: "自动签到已关闭" });
    return { started: false, note: "自动签到已关闭" };
  }
  if (!now && !dueNow()) {
    const note = `今天 ${hhmm(startMinute(today))} 开始签到，进程内定时器会处理`;
    noteWake({ at: Date.now(), source, ran: 0, note });
    return { started: false, note };
  }
  runDaily(source)
    .then((r) => noteWake({ at: Date.now(), source, ran: r.count + (r.tasks ?? 0), note: r.count || r.tasks ? `签到 ${r.count} 个，成长任务 ${r.tasks} 个` : "今天都已完成" }))
    .catch((e) => noteWake({ at: Date.now(), source, ran: 0, note: "出错：" + (e?.message ?? e) }));
  return { started: true };
}

// 签到 + WorkBuddy 成长任务，一次唤醒做完
export async function runDaily(trigger: string) {
  const r = await runCheckins(false, trigger, undefined, true);
  const t0 = await runWbTasks(false, trigger).catch((e) => ({ count: 0, results: [], error: e?.message }));
  // 0.6：其他平台的额外每日项（WorkBuddy 连登兑换/抽奖、ZCode 激活上报、Loomy/小浣熊一次性奖励、AStudio 兜底）
  const t1 = await runExtraTasks(false, trigger).catch((e) => ({ count: 0, results: [], error: e?.message }));
  const t = { ...t0, results: [...((t0 as any).results ?? []), ...((t1 as any).results ?? [])] };
  const tk = [...new Set((t.results ?? []).map((x: any) => x.key).filter(Boolean))] as string[];
  if (tk.length) await Promise.race([refreshUsages(0, tk).catch(() => 0), new Promise((res) => setTimeout(res, 60000))]);
  try { snapBalances(); } catch {}
  if (r.results?.length || t.results?.length) await notifyResults(r.results ?? [], t.results ?? []).catch((e) => console.log("[notify]", e?.message ?? e));
  // 0.5：签到后做当天的备份；周日晚上那次发每周报告
  const plus = await import("./plus");
  await plus.dailyBackup();
  if (new Date(Date.now() + 8 * 3600_000).getUTCHours() >= 20) await plus.weeklyReport().catch((e) => console.log("[weekly]", e?.message ?? e));
  return { ...r, tasks: t.results?.length ?? 0 };
}

export function startScheduler() {
  // 备机（b、常驻备机 c）不自己定时签到/刷新额度/续期令牌，只在主机冷却或连不上时由 Worker 唤醒（/cron/checkin）
  try { loadMarks(); } catch {}
  if (["b", "c"].includes((process.env.GW_NODE || "").toLowerCase())) return;
  const tick = () => {
    refreshUsages().catch(() => {});
    keepSignedInAll().catch(() => {}); // 0.7.4：到期的令牌在后台续期
    const s = schedule();
    if (!s.enabled || !dueNow()) return;
    runDaily("定时").catch(() => {});
  };
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 60 * 1000);
}
