// WorkBuddy 成长任务（移植自 workbuddy-manager 内置的 workbuddy2api 调度器）：
// - 保活：令牌 3 天内到期（或今天还没刷过）就用 refresh token 换新令牌，闲置账号也不会过期
// - 活跃上报：每天上报 5 次对话活跃，点亮连登；之后领礼包/补偿、昨天漏签用补签卡、
//   达到 7/14/28 天档位自动兑换、有抽奖次数就抽
// - 猫猫旅行：没有猫先领养（+300，需对话满 5 次），到站就领奖，空闲就出发（每天一次）
// - 活动任务（0.7.3，wbgrowth.ts）：已完成未领的直接领；expert_use_* 真实专家对话、skill_share 真实分享渠道
// 只做国内版 WorkBuddy（provider = workbuddy）。每项每天一次，失败下次唤醒再试。
// 账号设置里勾「不参与成长任务」（channels.skip_tasks）时只做令牌保活。
import { allChannels, db } from "./db";
import { invalidateAccount } from "./host";
import { authFile, type AuthInfo } from "./store";
import { beijingDay } from "./scheduler";
import { runGrowth } from "./wbgrowth";

const BASE = process.env.GW_WB_BASE || "https://copilot.tencent.com";
const ALT_BASE = "https://www.codebuddy.cn";
// 与官方桌面端对齐的单段 UA（workbuddy-manager v2.12.0 #497）
const APP = "5.11.3";
const TRAVEL_LOCATION = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,               -- keepalive / activity / travel
  outcome TEXT NOT NULL,            -- ok / skip / failed
  message TEXT,
  credit INTEGER,
  trigger TEXT
);
CREATE INDEX IF NOT EXISTS tasks_at ON tasks(at);
`);

export const TASK_ZH: Record<string, string> = { keepalive: "令牌保活", activity: "活跃上报", travel: "猫猫旅行", growth: "活动任务" };

class WBErr extends Error {
  constructor(msg: string, public status = 0, public code = 0) {
    super(msg);
  }
}

function headers(a: any): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: "Bearer " + a.access,
    Accept: "application/json",
    "Content-Type": "application/json",
    "Accept-Language": "zh-CN",
    "User-Agent": "WorkBuddy/" + APP,
    "X-CodeBuddy-Request": "1",
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Version": APP,
    "X-Domain": a.domain || new URL(BASE).host,
  };
  if (a.uid) h["X-User-Id"] = String(a.uid);
  const ent = typeof a.enterpriseId === "string" ? a.enterpriseId.trim() : "";
  if (ent) Object.assign(h, { "X-Enterprise-Id": ent, "X-Tenant-Id": ent });
  if (a.deviceToken) h["X-Device-Token"] = String(a.deviceToken);
  return h;
}

async function call(a: any, method: string, path: string, body?: unknown, base = BASE): Promise<any> {
  const res = await fetch(base + path, {
    method,
    headers: headers(a),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let env: any = {};
  try {
    env = JSON.parse(text) ?? {};
  } catch {}
  if (res.status === 404 && base === BASE) return call(a, method, path, body, ALT_BASE);
  const code = Number.parseInt(env.code, 10) || 0;
  if (!res.ok) throw new WBError(env.msg || env.message || text.slice(0, 160) || `HTTP ${res.status}`, res.status, code);
  if (code) throw new WBError(`${env.msg || "error"}（code ${code}）`, res.status, code);
  return env.data ?? null;
}
const WBError = WBErr;

// ---------- 保活 ----------
function stored(key: string): any {
  const v = authFile.read()[key];
  return v ? structuredClone(v) : null;
}
async function save(key: string, next: AuthInfo) {
  await authFile.change((all) => {
    all[key] = next;
  });
  invalidateAccount(key);
}
async function refresh(key: string, a: any) {
  const res = await fetch(BASE + "/v2/plugin/auth/token/refresh", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "WorkBuddy/" + APP,
      "X-Refresh-Token": a.refresh,
      "X-Auth-Refresh-Source": "plugin",
      "X-Domain": a.domain || new URL(BASE).host,
      ...(a.enterpriseId ? { "X-Enterprise-Id": a.enterpriseId, "X-Tenant-Id": a.enterpriseId } : {}),
    },
    body: "{}",
    signal: AbortSignal.timeout(30000),
  });
  const env: any = await res.json().catch(() => ({}));
  const got = env?.data;
  if (!res.ok || env.code || !got?.accessToken) throw new WBError(env?.msg || `刷新失败 HTTP ${res.status}`, res.status, Number(env?.code) || 0);
  const now = Date.now();
  const next = { ...a, access: got.accessToken };
  if (got.refreshToken) next.refresh = got.refreshToken;
  if (got.domain) next.domain = got.domain;
  if (got.expiresAt > 0) next.expires = got.expiresAt;
  else if (got.expiresIn > 0) next.expires = now + got.expiresIn * 1000;
  if (got.refreshExpiresAt > 0) next.refreshExpiresAt = got.refreshExpiresAt;
  else if (got.refreshExpiresIn > 0) next.refreshExpiresAt = now + got.refreshExpiresIn * 1000;
  next.refreshedAt = now;
  await save(key, next);
  return next;
}

// 返回可用的 auth；daily=true 时按保活规则（今天没刷过 / 3 天内到期）刷新
async function ensure(key: string, daily: boolean, log: (kind: string, outcome: string, msg: string, credit?: number) => void) {
  const a = stored(key);
  if (!a || a.type !== "oauth" || !a.access) throw new WBError("该账号不是网页登录（API Key 账号没有成长任务）");
  const stale = !!a.expires && Date.now() >= a.expires - 60_000;
  // 保活节流（workbuddy-manager v2.12.0）：只刷 72 小时内到期的；每个账号至少 14 天刷一次；
  // 没有到期时间的按 24 小时节流。避免每天全量刷新触发上游 429。
  const since = a.refreshedAt ? Date.now() - a.refreshedAt : Infinity;
  const soon = a.expires ? a.expires - Date.now() < 72 * 3600_000 || since > 14 * 86400_000 : since > 24 * 3600_000;
  if (!a.refresh) {
    if (daily) log("keepalive", "skip", "没有 refresh token，无法保活");
    return a;
  }
  if (!stale && daily && !soon) {
    log("keepalive", "ok", a.expires ? `令牌有效至 ${new Date(a.expires + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ")}，暂不需要刷新` : "24 小时内刷新过");
    return a;
  }
  if (stale || (daily && soon)) {
    try {
      const n = await refresh(key, a);
      if (daily) log("keepalive", "ok", n.expires ? `新令牌有效至 ${new Date(n.expires + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ")}` : "已续期");
      return n;
    } catch (e: any) {
      if (daily) log("keepalive", "failed", e?.message ?? String(e));
      if (stale) throw e;
      return a;
    }
  }
  return a;
}

// ---------- 活跃 + 成长奖励 ----------
async function activity(a: any, out: string[]): Promise<number> {
  let credit = 0;
  const cid = `wb-${Date.now()}`;
  for (let i = 1; i <= 5; i++) {
    const now = Date.now();
    await call(a, "POST", "/v2/report", [{
      eventCode: "chat_request_send", timestamp: now, reportDelay: 0, mode: "craft", conversationId: cid, requestId: `${cid}-r${i}`,
      inputLength: 12, requestModelId: "deepseek-v4-flash", requestModelName: "DeepSeek V4 Flash", isPlan: false, isAutoExecuteTerminal: false,
      isAutoModify: false, codebaseEnable: false, maxToken: 0, maxSteps: 0, temperature: 0, maxRetries: 0, mentionContexts: [], knowledgeId: [],
      knowledgeName: [], codebaseId: "", mentionContextCount: 0, command: "", expertId: "", recommendId: "", skillId: "", skillCount: 0, totalCount: 0,
      fileUri: "", presentAt: now, traceId: "", rootRequestId: cid, parentConversationId: cid, agentName: "default", agentType: "conversation", userId: a.uid ?? "",
    }]);
    if (i < 5) await sleep(1500);
  }
  out.push("上报 5 次");
  // 礼包 / 补偿
  for (const [p, name] of [["/billing/meter/claim-gift", "礼包"], ["/billing/meter/claim-compensation", "补偿"]]) {
    try {
      const r = await call(a, "POST", p, {});
      const c = Number(r?.credit) || 0;
      if (c > 0) (credit += c), out.push(`${name} +${c}`);
    } catch {}
  }
  // 昨天漏签用补签卡
  try {
    const cells: any[] = (await call(a, "GET", "/activity/growth/heatmap"))?.cells ?? [];
    const y = beijingDay(new Date(Date.now() - 86400_000));
    const cell = cells.find((c) => String(c.date).slice(0, 10) === y);
    if (cell && Number(cell.score) === 0) {
      const st = await call(a, "GET", "/activity/growth/streak");
      if ((st?.makeup_cards?.balance ?? 0) > 0) {
        await call(a, "POST", "/activity/growth/makeup-cards/use", { target_date: y });
        out.push(`补签 ${y}`);
      }
    }
  } catch {}
  // 连登档位兑换
  try {
    const st = await call(a, "GET", "/activity/growth/streak");
    const days = Number(st?.streak?.days) || 0;
    out.push(`连登 ${days} 天`);
    const rs = st?.redemption_status;
    const claimed = (t: string) => rs?.[`tier_${t}_status`] === "claimed";
    const tiers: any[] = rs?.tiers ?? [];
    for (let i = tiers.length - 1; i >= 0; i--) {
      if (days >= tiers[i].days && !claimed(tiers[i].tier)) {
        try {
          const r = await call(a, "POST", "/activity/growth/redeem", { tier: tiers[i].tier, client_token: `redeem-${tiers[i].tier}-${crypto.randomUUID()}` });
          const c = Number(r?.credit_granted) || 0;
          credit += c;
          out.push(`兑换 ${tiers[i].tier}${c ? ` +${c}` : ""}`);
        } catch (e: any) {
          out.push(`兑换 ${tiers[i].tier} 未成功`);
        }
        break;
      }
    }
  } catch {}
  // 抽奖
  try {
    const ch = Number((await call(a, "GET", "/activity/growth/lottery/chances"))?.balance) || 0;
    if (ch > 0) {
      const r = await call(a, "POST", "/activity/growth/lottery/draw", { client_token: `draw-${crypto.randomUUID()}` });
      const c = Number(r?.credit_amount) || 0;
      credit += c;
      out.push(`抽奖：${r?.prize_name || "已抽"}${c ? ` +${c}` : ""}`);
    }
  } catch {}
  return credit;
}

// ---------- 猫猫旅行 ----------
async function travel(a: any, out: string[]): Promise<{ credit: number; outcome: string }> {
  const info = await call(a, "GET", "/activity/growth/buddy/info");
  if (!info?.buddy) {
    await call(a, "POST", "/activity/growth/buddy/agreement", { agree: true });
    try {
      await call(a, "POST", "/activity/growth/buddy/first", {});
      out.push("领养成功（+300）");
      return { credit: 300, outcome: "ok" };
    } catch (e: any) {
      if (e?.status === 400 && /first_buddy task not completed/i.test(e.message)) {
        out.push("还没有猫：需要先完成 5 次对话，明天再试");
        return { credit: 0, outcome: "skip" };
      }
      throw e;
    }
  }
  const st = await call(a, "GET", "/activity/growth/buddy/travel/status");
  let credit = 0;
  if (st?.state === "arrived" && st.record_id) {
    const r = await call(a, "POST", "/activity/growth/buddy/travel/claim", { record_id: st.record_id });
    credit = Number(r?.reward_credit ?? st.reward_credit) || 0;
    out.push(`到站领奖 +${credit}`);
    const st2 = await call(a, "GET", "/activity/growth/buddy/travel/status");
    if (st2?.state === "idle" && !st2.daily_limit_reached) {
      await call(a, "POST", "/activity/growth/buddy/travel/depart", { location_id: TRAVEL_LOCATION });
      out.push("再次出发");
    }
    return { credit, outcome: "ok" };
  }
  if (st?.state === "idle") {
    if (st.daily_limit_reached) {
      out.push("今天已出发过");
      return { credit: 0, outcome: "skip" };
    }
    await call(a, "POST", "/activity/growth/buddy/travel/depart", { location_id: TRAVEL_LOCATION });
    out.push("已出发");
    return { credit: 0, outcome: "ok" };
  }
  out.push(st?.state === "traveling" ? "旅行中，到站后下次唤醒领奖" : `状态 ${st?.state ?? "未知"}`);
  return { credit: 0, outcome: "skip" };
}

// ---------- 调度 ----------
function doneToday(key: string, kind: string) {
  return !!db.query("SELECT 1 FROM tasks WHERE channel = ? AND kind = ? AND day = ? AND outcome = 'ok' LIMIT 1").get(key, kind, beijingDay());
}
function triedRecently(key: string, kind: string, ms: number) {
  return !!db.query("SELECT 1 FROM tasks WHERE channel = ? AND kind = ? AND at > ? LIMIT 1").get(key, kind, Date.now() - ms);
}

let running: Promise<any> | undefined;
export function tasksRunning() {
  return !!running;
}
export function wbChannels() {
  return allChannels().filter((c) => c.provider === "workbuddy" && (c.kind ?? "plugin") !== "custom" && authFile.read()[c.key]);
}

// force：手动执行，忽略「今天做过」
export async function runWbTasks(force: boolean, trigger = "定时", only?: string[]) {
  if (running) return running;
  running = (async () => {
    const results: any[] = [];
    const chans = wbChannels().filter((c) => (only ? only.includes(c.key) : c.enabled && c.checkin_enabled));
    for (const c of chans) {
      const rec = (kind: string, outcome: string, message: string, credit = 0) => {
        db.query("INSERT INTO tasks (at, day, channel, kind, outcome, message, credit, trigger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(Date.now(), beijingDay(), c.key, kind, outcome, message, credit || null, trigger);
        results.push({ key: c.key, kind, outcome, message, credit });
        console.log(new Date().toISOString(), "[wbtask]", c.key, kind, outcome, message);
      };
      let a: any;
      try {
        a = await ensure(c.key, force || (!doneToday(c.key, "keepalive") && !triedRecently(c.key, "keepalive", 30 * 60_000)), rec);
      } catch (e: any) {
        rec("keepalive", "failed", e?.message ?? String(e));
        continue;
      }
      // 账号级「不参与成长任务」：只保活，其余全部跳过
      if (c.skip_tasks) continue;
      for (const [kind, fn] of [
        ["activity", async (x: any, out: string[]) => ({ credit: await activity(x, out), outcome: "ok" })],
        ["travel", travel],
        ["growth", async (x: any, out: string[]) => {
          const r = await runGrowth({ uid: String(x.uid ?? ""), nick: String(x.name ?? x.nickname ?? ""), token: x.access, domain: x.domain || new URL(BASE).host, enterpriseId: typeof x.enterpriseId === "string" ? x.enterpriseId.trim() : "" }, out);
          return { credit: r.credit, outcome: r.failed ? "failed" : r.acted ? "ok" : "skip" };
        }],
      ] as const) {
        if (!force && doneToday(c.key, kind) && (kind === "activity" || kind === "growth")) continue;
        if (!force && kind === "growth" && db.query("SELECT 1 FROM tasks WHERE channel = ? AND kind = 'growth' AND day = ? AND outcome = 'skip' LIMIT 1").get(c.key, beijingDay())) continue;
        if (!force && triedRecently(c.key, kind, kind === "travel" || kind === "growth" ? 2 * 3600_000 : 30 * 60_000)) continue;
        const out: string[] = [];
        try {
          const r = await (fn as any)(a, out);
          rec(kind, r.outcome, out.join("，"), r.credit);
        } catch (e: any) {
          rec(kind, "failed", [...out, e?.message ?? String(e)].join("，"));
        }
        await sleep(800);
      }
    }
    return { count: chans.length, results };
  })();
  try {
    return await running;
  } finally {
    running = undefined;
  }
}
