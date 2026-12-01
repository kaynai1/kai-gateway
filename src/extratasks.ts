// 额外每日任务：补齐 magpie / 本地插件 checkin 没做、而 a2p（Agent2Providers）每日流程里做的领取项。
// 参照 ref/a2p/crates/providers/src/providers/<provider> 的行为重写（不是拷贝）。与 wbtasks.ts 同一套路：
// 写 tasks 表、每项每个北京日一次、失败 30 分钟后下次唤醒再试；一次性福利领完后永久跳过（settings 记结算）。
//
// 项目（kind）：
//   wb_streak        WorkBuddy 连登管家补全：兑换所有「已解锁未兑换」档位 + 抽完全部抽奖次数（wbtasks 只兑一档、只抽一次）
//   zcode_activation ZCode 激活事件上报（app_launch / app_daily_active）：每日赠送套餐的领取资格由它发放，
//                    不跑官方客户端就不会自动发生；magpie 的 claimDaily 只领、不补报
//   raccoon_mobile   小浣熊「首次手机端登录奖励」（一次性 +3000）；magpie 只领桌面端那条
//   loomy_onboarding Loomy 新手任务 8 项（一次性，合计 10000 积分）：对未完成的 key 逐个上报 complete
//   astudio_initapp  AStudio 每日登录兜底：插件签到今天报 inactive/failed（没有待领弹窗）时，
//                    走桌面端启动同款 POST tenant-app/v2/init-app 触发每日登录积分，再以流水核对
import { allChannels, db, getSetting, setSetting } from "./db";
import { authFile } from "./store";
import { beijingDay } from "./scheduler";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const trimSlash = (s: string) => s.replace(/\/+$/, "");

// ---- 上游地址（测试用 GW_* 覆盖） ----
const WB_BASE = () => trimSlash(process.env.GW_WB_BASE || "https://copilot.tencent.com");
const ZCODE_BASE = () => trimSlash(process.env.GW_ZCODE_BASE || "https://zcode.z.ai");
const RACCOON_BASE = () => trimSlash(process.env.GW_RACCOON_BASE || process.env.RACCOON_MAIN_SITE_URL || "https://xiaohuanxiong.com");
const LOOMY_BASE = () => trimSlash(process.env.GW_LOOMY_BASE || process.env.LOOMY_POINTS_BASE_URL || "https://loomyad.xunfei.cn");
const ASTUDIO_BASE = () => trimSlash(process.env.GW_ASTUDIO_BASE || "https://agent.xfyun.cn/xingchen-studio") + "/";
// 等待时间（测试可调小）
const WAIT_MS = () => Number(process.env.GW_EXTRA_WAIT_MS ?? 2500);

db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL,
  message TEXT,
  credit INTEGER,
  trigger TEXT
);
CREATE INDEX IF NOT EXISTS tasks_at ON tasks(at);
`);

export const EXTRA_TASK_ZH: Record<string, string> = {
  wb_streak: "连登兑换/抽奖",
  zcode_activation: "ZCode 激活上报",
  raccoon_mobile: "小浣熊手机端首登奖励",
  loomy_onboarding: "Loomy 新手任务",
  astudio_initapp: "AStudio 每日登录兜底",
};

// 每个 kind 属于哪个 provider
const KIND_PROVIDER: Record<string, string> = {
  wb_streak: "workbuddy",
  zcode_activation: "zcode",
  raccoon_mobile: "raccoon",
  loomy_onboarding: "loomy",
  astudio_initapp: "astudio",
};
// 一次性福利：结算后永久不再跑（force 时仍会跑，上游幂等）
const ONE_TIME = new Set(["raccoon_mobile", "loomy_onboarding"]);

// ok：今天完成；skip：今天不适用/无需做（当天不再试）；failed：30 分钟后再试
type Result = { outcome: "ok" | "skip" | "failed"; message: string; credit?: number; settled?: boolean };
// 返回 null = 前置条件还没满足（不记录，下次唤醒再看）
type Task = (key: string, auth: any) => Promise<Result | null>;

class HttpErr extends Error {
  constructor(msg: string, public status = 0) {
    super(msg);
  }
}

async function fetchJson(url: string, init: RequestInit & { timeout?: number } = {}): Promise<{ status: number; ok: boolean; body: any; text: string }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeout ?? 20000) });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, ok: res.ok, body, text };
}

const errMsg = (e: any) => e?.message ?? String(e);

// =====================================================================
// WorkBuddy：连登管家补全（a2p workbuddy/growth/streak.rs run_once 的兑换 + 抽奖两步）
// =====================================================================
function wbHeaders(a: any): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: "Bearer " + a.access,
    Accept: "application/json",
    "Content-Type": "application/json",
    "Accept-Language": "zh-CN",
    "User-Agent": "WorkBuddy/5.11.3",
    "X-CodeBuddy-Request": "1",
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "X-Domain": a.domain || new URL(WB_BASE()).host,
  };
  if (a.uid) h["X-User-Id"] = String(a.uid);
  if (a.deviceToken) h["X-Device-Token"] = String(a.deviceToken);
  return h;
}
async function wbCall(a: any, method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetchJson(WB_BASE() + path, { method, headers: wbHeaders(a), body: body === undefined ? undefined : JSON.stringify(body) });
  const code = Number.parseInt(r.body?.code, 10) || 0;
  if (!r.ok) throw new HttpErr(r.body?.msg || r.body?.message || r.text.slice(0, 160) || `HTTP ${r.status}`, r.status);
  if (code) throw new HttpErr(`${r.body?.msg || "error"}（code ${code}）`, r.status);
  return r.body?.data ?? null;
}
const MAX_DRAWS = 20;
const wbStreak: Task = async (key, a) => {
  if (a?.type !== "oauth" || !a.access) return { outcome: "skip", message: "不是网页登录账号，没有成长体系" };
  if (typeof a.enterpriseId === "string" && a.enterpriseId.trim()) return { outcome: "skip", message: "企业版账号没有个人成长体系" };
  if (a.expires && Date.now() >= a.expires - 60_000) return { outcome: "failed", message: "令牌已过期，等保活刷新后再试" };
  // 档位要等今天的活跃上报点亮后才可能解锁：wbtasks 的 activity 今天没成功就先等
  const active = db.query("SELECT 1 FROM tasks WHERE channel = ? AND kind = 'activity' AND day = ? AND outcome = 'ok' LIMIT 1").get(key, beijingDay());
  if (!active) return null;
  const out: string[] = [];
  let credit = 0;
  let failed = 0;
  // ① 兑换所有 unlocked 档位（只认 unlocked，未知状态不试）
  const st = await wbCall(a, "GET", "/activity/growth/streak");
  const rs = st?.redemption_status ?? {};
  let tiers: any[] = Array.isArray(rs.tiers) ? rs.tiers.filter((t: any) => typeof t?.tier === "string") : [];
  if (!tiers.length) tiers = ["7d", "14d", "28d"].filter((t) => rs[`tier_${t}_status`]).map((t) => ({ tier: t }));
  for (const t of tiers) {
    if (rs[`tier_${t.tier}_status`] !== "unlocked") continue;
    try {
      const r = await wbCall(a, "POST", "/activity/growth/redeem", { tier: t.tier, client_token: crypto.randomUUID() });
      const c = Number(r?.credit_granted ?? t.credit) || 0;
      credit += c;
      out.push(`兑换 ${t.tier}${c ? ` +${c}` : ""}`);
    } catch (e) {
      failed++;
      out.push(`兑换 ${t.tier} 失败：${errMsg(e)}`);
    }
    await sleep(500);
  }
  // ② 抽完抽奖次数（summary.chances，读不到退回 chances.balance），单轮护栏 20 次
  let chances = 0;
  try {
    chances = Number((await wbCall(a, "GET", "/activity/growth/lottery/summary"))?.chances) || 0;
  } catch {
    try {
      chances = Number((await wbCall(a, "GET", "/activity/growth/lottery/chances"))?.balance) || 0;
    } catch (e) {
      failed++;
      out.push(`抽奖余额读取失败：${errMsg(e)}`);
    }
  }
  for (let i = 0; i < Math.min(chances, MAX_DRAWS); i++) {
    try {
      const r = await wbCall(a, "POST", "/activity/growth/lottery/draw", { client_token: crypto.randomUUID() });
      const c = Number(r?.credit_amount) || 0;
      credit += c;
      out.push(`抽奖：${r?.prize_name || "已抽"}${c ? ` +${c}` : ""}`);
    } catch (e) {
      failed++;
      out.push(`抽奖失败：${errMsg(e)}`);
      break;
    }
    await sleep(500);
  }
  if (!out.length) out.push("没有可兑换档位或抽奖次数");
  return { outcome: failed ? "failed" : "ok", message: out.join("，"), credit };
};

// =====================================================================
// ZCode：激活事件上报（a2p zcode/activation.rs）
// =====================================================================
const ZCODE_APP_VERSION = () => process.env.GW_ZCODE_APP_VERSION || process.env.ZCODE_APP_VERSION || "3.18.0";
function zcodeState(a: any): { jwt?: string; device?: string } {
  if (a?.type !== "oauth") return {};
  try {
    const s = JSON.parse(a.refresh || "{}");
    return { jwt: s.jwt, device: s.device };
  } catch {
    return {};
  }
}
const zcodeActivation: Task = async (_key, a) => {
  const uid = String(a?.uid ?? "").trim();
  const { jwt, device } = zcodeState(a);
  if (!jwt) return { outcome: "skip", message: "该账号没有 ZCode 网页登录会话（API Key 账号领不了赠送套餐）" };
  if (!uid) return { outcome: "skip", message: "该账号没有用户 id，无法上报激活事件；请用网页登录重新添加" };
  const errs: string[] = [];
  for (const event of ["app_launch", "app_daily_active"]) {
    const body = {
      event_id: crypto.randomUUID(),
      client_timezone: "unknown",
      client_language: "zh-CN",
      element_name: event,
      event_region: "app",
      event_type: "view",
      event_text: "",
      event_extra_detail: {},
      user_id: uid,
      screen_resolution: "2560x1440",
      app_version: ZCODE_APP_VERSION(),
      device_os_category: "linux",
      device_os_version: "",
      device_mid: device || "",
      mac_id: "",
      marketing_params: "{}",
    };
    try {
      const r = await fetchJson(ZCODE_BASE() + "/api/v1/event/report", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeout: 10000,
      });
      const code = typeof r.body?.code === "number" ? r.body.code : -1;
      if (code !== 0) errs.push(`${event}：${r.body?.msg || r.body?.message || `HTTP ${r.status} code ${code}`}`);
    } catch (e) {
      errs.push(`${event}：${errMsg(e)}`);
    }
  }
  return errs.length ? { outcome: "failed", message: "激活上报失败：" + errs.join("；") } : { outcome: "ok", message: "已上报 app_launch / app_daily_active" };
};

// =====================================================================
// 小浣熊：首次手机端登录奖励（a2p raccoon/onboarding.rs 的 mobile_login_grant）
// =====================================================================
const raccoonMobile: Task = async (_key, a) => {
  const token = String(a?.access ?? "").replace(/^Bearer\s+/i, "").trim();
  if (a?.type !== "oauth" || !token) return { outcome: "skip", message: "账号没有可用令牌（桌面端登录态账号不支持）" };
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: "Bearer " + token,
    "X-Client-Platform": "app-android",
    "X-Client-Version": "v1.0.3",
  };
  const org = String(a.orgCode ?? a.org_code ?? "").trim();
  if (org && org !== "personal" && /^[\x20-\x7e]+$/.test(org)) headers["X-Org-Code"] = org;
  const r = await fetchJson(RACCOON_BASE() + "/api/web/mobile/v1/login/points/grant", { method: "POST", headers });
  const code = typeof r.body?.code === "number" ? r.body.code : 0;
  if (r.status === 401 || code === 200001 || code === 200003) return { outcome: "failed", message: "登录态已过期（等插件刷新令牌后再试）" };
  if (!r.ok) return { outcome: "failed", message: `HTTP ${r.status}` };
  if (code !== 0) return { outcome: "failed", message: r.body?.msg || r.body?.message || `code ${code}` };
  const d = r.body?.data ?? r.body;
  if (typeof d?.granted !== "boolean") return { outcome: "failed", message: "响应缺少 granted，尚未确认领取" };
  if (!d.granted) return { outcome: "ok", message: "此前已发放", settled: true };
  const pts = Number(d?.popup?.points);
  const credit = Number.isFinite(pts) && pts > 0 ? Math.floor(pts) : 3000;
  return { outcome: "ok", message: `手机端首登奖励 +${credit}`, credit, settled: true };
};

// =====================================================================
// Loomy：新手任务（a2p loomy/onboarding.rs）
// =====================================================================
const LOOMY_TASKS: [string, string, number][] = [
  ["first_message", "发送第一条消息", 500],
  ["pick_skill", "选择一个技能", 1000],
  ["generate_ppt", "生成第一份 PPT", 1500],
  ["set_schedule", "设置定时任务", 1000],
  ["install_skill", "安装一个技能", 1500],
  ["configure_remote", "配置远程控制", 1000],
  ["create_soul", "创建第一个搭子", 1500],
  ["share_soul", "分享搭子", 2000],
];
const LOOMY_AUTH = new Set(["020002", "100002", "20002"]);
async function loomyReq(session: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { token: session, Authorization: `Bearer ${session}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetchJson(LOOMY_BASE() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const code = String(r.body?.code ?? "").trim();
  if (r.status === 401 || r.status === 403 || LOOMY_AUTH.has(code)) throw new HttpErr("Loomy 登录态已失效", 401);
  if (!r.ok) throw new HttpErr(`HTTP ${r.status}`, r.status);
  if (code !== "000000") throw new HttpErr(r.body?.desc || r.body?.msg || `code=${code || "?"}`);
  return r.body;
}
const loomyOnboarding: Task = async (_key, a) => {
  const session = String(a?.access ?? "").trim();
  if (!session) return { outcome: "skip", message: "账号缺少 session" };
  const list = await loomyReq(session, "GET", "/api/v1/onboarding/tasks");
  const done = list?.data?.tasks ?? {};
  const out: string[] = [];
  let credit = 0;
  let failed = 0;
  let remaining = 0;
  for (const [k, title, pts] of LOOMY_TASKS) {
    if (done[k] === true) continue;
    try {
      const r = await loomyReq(session, "POST", "/api/v1/onboarding/tasks/complete", { key: k });
      if (r?.data?.alreadyCompleted === true) out.push(`${title} 此前已完成`);
      else (credit += pts), out.push(`${title} +${pts}`);
    } catch (e: any) {
      if (e?.status === 401) throw e;
      failed++;
      remaining++;
      out.push(`${title} 失败：${errMsg(e)}`);
    }
    await sleep(800);
  }
  if (!out.length) return { outcome: "ok", message: "新手任务已全部完成", settled: true };
  return { outcome: failed ? "failed" : "ok", message: out.join("，"), credit, settled: remaining === 0 };
};

// =====================================================================
// AStudio：每日登录兜底（a2p astudio/checkin.rs：init-app 触发每日登录积分）
// =====================================================================
function astudioCookie(s: any) {
  const p: string[] = [];
  if (s?.ssoSessionId) p.push(`ssoSessionId=${s.ssoSessionId}`, `sso_sessionid=${s.ssoSessionId}`);
  if (s?.accountId) p.push(`account_id=${s.accountId}`);
  if (s?.token) p.push(`token=${s.token}`);
  return p.join("; ");
}
async function studio(session: any, path: string, method = "GET", body?: unknown) {
  const r = await fetchJson(new URL(path, ASTUDIO_BASE()).href, {
    method,
    headers: {
      accept: "application/json",
      clientType: "21",
      studioVersion: "3.5.5",
      cookie: astudioCookie(session),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeout: 15000,
  });
  if (r.status === 401 || r.status === 403) throw new HttpErr("AStudio 会话已失效，请重新登录", 401);
  const env = r.body && typeof r.body === "object" ? r.body : {};
  if (!r.ok || env.flag === false || (env.code !== undefined && env.code !== 0)) {
    if (env.code === 80000) throw new HttpErr("AStudio 会话已失效，请重新登录", 401);
    throw new HttpErr(`${path.split("?")[0]} 失败（HTTP ${r.status}${env.desc ? `：${env.desc}` : ""}）`, r.status);
  }
  return env.data;
}
function cstStamp(ms: number) {
  const d = new Date(ms + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
async function astudioGrant(session: any) {
  const now = Date.now();
  const start = Math.floor((now + 8 * 3600_000) / 86400_000) * 86400_000 - 8 * 3600_000;
  const q = `pageNum=1&pageSize=50&direction=CREDIT&startTime=${encodeURIComponent(cstStamp(start))}&endTime=${encodeURIComponent(cstStamp(now))}`;
  const data = await studio(session, `points/details?${q}`);
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.find((i: any) => i?.direction === "CREDIT" && i?.operation === "GRANT" && i?.reason === "每日登录赠送") ?? null;
}
const astudioInitApp: Task = async (key, a) => {
  const session = a?.metadata?.session;
  if (a?.type !== "api" || !session?.accountId) return { outcome: "skip", message: "该账号没有网页会话，无法执行每日登录" };
  // 只做插件签到的兜底：插件今天还没跑过 → 等；已领到 → 不需要
  const last = db.query("SELECT outcome FROM checkins WHERE channel = ? AND day = ? ORDER BY at DESC LIMIT 1").get(key, beijingDay()) as { outcome: string } | null;
  if (!last) return null;
  if (last.outcome === "claimed" || last.outcome === "done") return null; // 插件已领到：不需要兜底，也不记一行
  const cfg = await studio(session, "membership/plan-config");
  if (cfg?.dailyLoginEnabled === false) return { outcome: "skip", message: "当前没有每日登录积分活动" };
  const amount = (g: any) => {
    const n = Number(g?.amount);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const first = await astudioGrant(session);
  if (first) return { outcome: "ok", message: `今日每日登录积分已发放 +${amount(first) || "?"}` };
  const init = await studio(session, "tenant-app/v2/init-app", "POST");
  if (init?.banned === true) return { outcome: "failed", message: "AStudio 账号已被封禁" };
  if (init?.banned !== false) return { outcome: "failed", message: "每日登录返回的账号状态不完整" };
  await sleep(WAIT_MS());
  let grant = await astudioGrant(session);
  // init-app 之后若出现待领的每日奖励弹窗，按桌面端「知道了」complete 那一条
  if (!grant) {
    const pops = await studio(session, "client-popups/pending").catch(() => null);
    const p = Array.isArray(pops)
      ? pops.find((x: any) => x?.componentType === "DAILY_REWARD_DIALOG" && Number.isSafeInteger(x.popupId) && x.popupId > 0 && typeof x.instanceKey === "string" && x.instanceKey.trim())
      : null;
    if (p) {
      await studio(session, "client-popups/complete", "POST", { popupId: p.popupId, instanceKey: p.instanceKey });
      await sleep(Math.min(WAIT_MS(), 1500));
      grant = await astudioGrant(session);
    }
  }
  if (grant) return { outcome: "ok", message: `每日登录积分 +${amount(grant) || "?"}（init-app 触发，流水确认）`, credit: amount(grant) || undefined };
  return { outcome: "failed", message: "已执行每日登录，但当日流水尚未出现每日登录赠送" };
};

const TASKS: Record<string, Task> = {
  wb_streak: wbStreak,
  zcode_activation: zcodeActivation,
  raccoon_mobile: raccoonMobile,
  loomy_onboarding: loomyOnboarding,
  astudio_initapp: astudioInitApp,
};

// ---------- 调度 ----------
const settledKey = (kind: string, channel: string) => `extratask.settled.${kind}.${channel}`;
function doneToday(key: string, kind: string) {
  return !!db.query("SELECT 1 FROM tasks WHERE channel = ? AND kind = ? AND day = ? AND outcome IN ('ok', 'skip') LIMIT 1").get(key, kind, beijingDay());
}
function triedRecently(key: string, kind: string, ms: number) {
  return !!db.query("SELECT 1 FROM tasks WHERE channel = ? AND kind = ? AND at > ? LIMIT 1").get(key, kind, Date.now() - ms);
}

export function extraChannels() {
  const providers = new Set(Object.values(KIND_PROVIDER));
  const auth = authFile.read();
  return allChannels().filter((c) => providers.has(c.provider) && (c.kind ?? "plugin") !== "custom" && auth[c.key]);
}

let running: Promise<any> | undefined;
export function extraTasksRunning() {
  return !!running;
}

// force：手动执行，忽略「今天做过 / 已结算 / 最近试过」；only：只跑这些账号 key
export async function runExtraTasks(force: boolean, trigger = "定时", only?: string[]) {
  if (running) return running;
  running = (async () => {
    const results: any[] = [];
    const chans = extraChannels().filter((c) => (only ? only.includes(c.key) : c.enabled && c.checkin_enabled));
    for (const c of chans) {
      for (const [kind, fn] of Object.entries(TASKS)) {
        if (KIND_PROVIDER[kind] !== c.provider) continue;
        if (kind === "wb_streak" && c.skip_tasks) continue; // 账号级「不参与成长任务」
        if (!force) {
          if (ONE_TIME.has(kind) && getSetting(settledKey(kind, c.key), 0)) continue;
          if (doneToday(c.key, kind)) continue;
          if (triedRecently(c.key, kind, 30 * 60_000)) continue;
        }
        const auth = authFile.read()[c.key];
        let r: Result | null;
        try {
          r = await fn(c.key, auth ? structuredClone(auth) : null);
        } catch (e: any) {
          r = { outcome: "failed", message: errMsg(e) };
        }
        if (!r) continue; // 前置条件未满足，下次唤醒再看
        if (r.settled && ONE_TIME.has(kind)) setSetting(settledKey(kind, c.key), Date.now());
        db.query("INSERT INTO tasks (at, day, channel, kind, outcome, message, credit, trigger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
          Date.now(), beijingDay(), c.key, kind, r.outcome, r.message, r.credit || null, trigger,
        );
        results.push({ key: c.key, provider: c.provider, kind, outcome: r.outcome, message: r.message, credit: r.credit ?? 0 });
        console.log(new Date().toISOString(), "[extratask]", c.key, kind, r.outcome, r.message);
        await sleep(300);
      }
    }
    return { count: results.length, results };
  })();
  try {
    return await running;
  } finally {
    running = undefined;
  }
}

// 某个北京日的额外任务记录（给汇总 / 后台用）
export function extraTaskRows(day = beijingDay()) {
  const kinds = Object.keys(TASKS);
  return db
    .query(`SELECT * FROM tasks WHERE day = ? AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY at`)
    .all(day, ...kinds) as { id: number; at: number; day: string; channel: string; kind: string; outcome: string; message: string | null; credit: number | null; trigger: string | null }[];
}
