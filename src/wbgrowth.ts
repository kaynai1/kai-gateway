// WorkBuddy 活动任务（成长中心任务树）：查询 → accept → 点亮 → 回读 → claim。
// 只做两类真实动作 + 通用领奖，其余任务码如实说明，不伪造：
//   · 已完成未领（completed / 进度达标）的任务：直接 claim（幂等，已领不算失败）
//   · expert_use_*：找到任务指定的专家 → 真实对话一次（拿服务端消息 id）→ 带 has_expert 的桌面六连 → expert_actual_use(LOCAL)
//   · skill_share：市场真实技能 → Open Platform 创建分享渠道 → skill_share_channel_action 事件
// 参考：workbuddy-manager v2.12.0（0061 新任务码、专家静态表、skill_share 形状）与
// Agent2Providers workbuddy/growth/{mod,events,expert_tasks}.rs（专家对话链）。都用 TS 重写。
import { createHash, randomBytes } from "node:crypto";

const CHAT_BASE = process.env.GW_WB_BASE || "https://copilot.tencent.com";
const BILL_BASE = process.env.GW_WB_BILL_BASE || "https://www.codebuddy.cn";
const WEB_BASE = process.env.GW_WB_WEB_BASE || "https://www.workbuddy.cn";
const OPEN_BASE = process.env.GW_WB_OPEN_BASE || "https://open.workbuddy.cn";
const CLI_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const DESKTOP_UA = "WorkBuddy/5.5.6 WorkBuddy/5.5.6 CLI/2.137.1";
const CHAT_UA = "WorkBuddy/5.9.3 WorkBuddy/5.9.3 CLI/2.165.0";
const CHAT_IDE_VERSION = "5.9.3";
const GAP = 1200;
const EXPERT_MODEL = "fast-model";
const EXPERT_PROMPT = "请用一句话介绍你的专长。";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// workbuddy-manager 0061：四个活动专家的静态定义（任务 jump_url 带专家 id 时以它为准）
const EXPERTS: Record<string, { id: string; name: string; profession: string; version: string }> = {
  expert_use_maidehao: { id: "ex_GDl31WahyIH0", name: "卖得好", profession: "中国电商运营专家", version: "1.0.1" },
  expert_use_douyinyin: { id: "ex_FbY5nlWTqDod", name: "斗音音", profession: "抖音策略师", version: "1.0.2" },
  expert_use_shangjia_xuanchuan: { id: "ex_Weo3x2EZuSDm", name: "商家宣传设计师", profession: "商家宣传页与海报设计师", version: "1.6.0" },
  expert_use_bowangwang: { id: "ex_WZY136wV5aMt", name: "播旺旺", profession: "直播电商教练", version: "1.0.2" },
};
// 已知但不能自动完成的任务码（与「不认识」区分开）
const UNSUPPORTED: Record<string, string> = {
  wb_wechat_oa_subscribe_task: "需人工完成：在微信内关注公众号（真人扫码，关注满 24h 才计）",
  WorkBuddy_Valorant: "暂无已确认的专家召唤参数，需抓包确认后再接入",
  task_student_verify: "需人工完成：学生身份认证",
  Expert_Philanthropy: "需人工完成：真实捐款动作",
};
const SKILL_SHARE_PREFERRED = "skill_2096525080079265792";
const validExpertId = (id: string) => /^ex_[A-Za-z0-9]{6,64}$/.test(id);

export type GrowthAccount = { uid: string; nick: string; token: string; domain: string; enterpriseId?: string };

const derive = (a: GrowthAccount, salt: string) => createHash("md5").update(`${salt}:${a.uid}`).digest("hex");
const hex = (n: number) => randomBytes(n).toString("hex");
function uuidLike() {
  const h = hex(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

type Call = { status: number; body: any };
const okCall = (c: Call) => c.status >= 200 && c.status < 300 && (c.body?.code === undefined || c.body?.code === null || Number(c.body.code) === 0);
const msgOf = (c: Call) => String(c.body?.msg ?? c.body?.message ?? "");

async function request(a: GrowthAccount, method: string, url: string, body?: unknown, extra: Record<string, string> = {}): Promise<Call> {
  const h: Record<string, string> = {
    Authorization: `Bearer ${a.token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": CLI_UA,
    Origin: "https://www.codebuddy.cn",
    Referer: "https://www.codebuddy.cn/",
  };
  if (a.uid) h["X-User-Id"] = a.uid;
  if (a.domain) h["X-Domain"] = a.domain;
  for (const [k, v] of Object.entries(extra)) {
    const hit = Object.keys(h).find((x) => x.toLowerCase() === k.toLowerCase());
    if (hit) delete h[hit];
    h[k] = v;
  }
  const res = await fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

// ── 任务列表 / accept / claim ──
export async function listTasks(a: GrowthAccount): Promise<any[]> {
  const c = await request(a, "GET", `${CHAT_BASE}/v2/activity/growth/tasks`);
  if (!okCall(c)) throw new Error(`任务列表拉取失败（HTTP ${c.status} code=${c.body?.code ?? "-"}）`);
  return Array.isArray(c.body?.data?.tasks) ? c.body.data.tasks : [];
}
async function acceptVerified(a: GrowthAccount, code: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    const c = await request(a, "POST", `${CHAT_BASE}/v2/activity/growth/tasks/accept`, { task_codes: [code] });
    await sleep(GAP);
    // 存在 HTTP 200 但没真正登记的情况：回读 accept_status 确认
    const t = (await listTasks(a).catch(() => [])).find((x) => x?.task_code === code);
    const st = String(t?.accept_status ?? "");
    if (c.status === 200 && st && st !== "not_accepted") return true;
  }
  return false;
}
async function claim(a: GrowthAccount, code: string): Promise<{ result: "new" | "already" | "failed"; credit: number; message: string }> {
  const p = `/activity/growth/tasks/${encodeURIComponent(code)}/claim`;
  let c = await request(a, "POST", CHAT_BASE + p);
  if (c.status === 400) {
    // chat 域 400 → 降级 web 域
    c = await request(a, "POST", WEB_BASE + p, undefined, {
      Accept: "application/json, text/plain, */*",
      Origin: WEB_BASE,
      Referer: `${WEB_BASE}/profile/growth-center`,
      "x-client-platform": "web",
    });
  }
  if (!okCall(c)) return { result: "failed", credit: 0, message: `领奖失败 HTTP ${c.status} code=${c.body?.code ?? "-"} ${msgOf(c)}`.trim() };
  const d = c.body?.data ?? {};
  const credit = Number(d.credit) || 0;
  const energy = Number(d.energy) || 0;
  if (d.already_claimed === true) return { result: "already", credit: 0, message: `已领取（credit+${credit} energy+${energy}）` };
  return { result: "new", credit, message: `领取成功（credit+${credit} energy+${energy}）` };
}

// ── 桌面事件（chat 域 /v2/report，桌面指纹） ──
function desktopFingerprint(a: GrowthAccount) {
  const now = Date.now();
  return {
    timezone: "Asia/Shanghai", reportDelay: 2000, userId: a.uid, username: a.nick, userNickname: a.nick,
    product: "SaaS", releaseDate: 1789036585355, commit: "5f9692923c93033111c51ad7b003eb80204a9b75",
    ideName: "WorkBuddy", ideType: "WorkBuddy", ideVersion: "5.5.6",
    machineId: derive(a, "machine"), sessionId: derive(a, "session"),
    extName: "workbuddy-desktop", extVersion: "5.5.6", os: "win32", arch: "x64", osVersion: "10.0.26220",
    cpuCores: 20, memorySize: 24, timestamp: now, presentAt: now,
  };
}
async function reportDesktop(a: GrowthAccount, events: any[]) {
  const c = await request(a, "POST", `${CHAT_BASE}/v2/report`, events, {
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json;charset=UTF-8",
    "User-Agent": DESKTOP_UA,
    "X-Domain": CHAT_BASE,
    "X-Product": "SaaS",
    "X-Request-ID": `${derive(a, "req")}${Date.now() % 1_000_000}`,
    "X-User-Id": a.uid,
  });
  if (!okCall(c)) throw new Error(`桌面事件上报 HTTP ${c.status} code=${c.body?.code ?? "-"}`);
}
async function reportRegular(a: GrowthAccount, event: any) {
  const c = await request(a, "POST", `${BILL_BASE}/v2/report`, [event]);
  if (!okCall(c)) throw new Error(`上报 HTTP ${c.status} code=${c.body?.code ?? "-"}`);
}
function desktopChatSequence(a: GrowthAccount, cid: string, rid: string, mid: string) {
  const now = Date.now();
  const evs: any[] = [
    {
      eventCode: "agent_task_created", source: "LOCAL", name: "working", task_target: "local", mode: "craft",
      requestModelId: "fast-model", requestModelName: "fast-model", has_repo: false, repo_type: "none", workspace_type: "empty",
      has_connector: false, connector_types: [], has_mention: false, mention_types: [], has_template: false, action: "", template_name: "",
      has_expert: false, expert_id: "", expert_name: "", expert_industry_id: "", has_skill: false, skill_names: [],
      conversationId: cid, messageId: mid, buddyId: "", buddyName: "",
    },
    {
      eventCode: "chat_message_send", messageId: `${mid}-assistant`, historyCount: 0, isContextTruncated: false, currentStepCount: 1,
      traceId: rid, rootRequestId: rid, parentConversationId: cid, agentName: "cli", agentType: "main",
    },
    {
      eventCode: "chat_request_send", inputLength: 24, isPlan: false, isAutoExecuteTerminal: false, isAutoModify: false, codebaseEnable: false,
      maxToken: 0, maxSteps: 500, temperature: 0, maxRetries: 0, mentionContexts: [], knowledgeId: [], knowledgeName: [], codebaseId: "",
      mentionContextCount: 0, command: "", recommendId: "", skillId: "", skillCount: 0, totalCount: 0, traceId: rid, rootRequestId: rid,
      parentConversationId: cid, agentName: "cli", agentType: "main", "codebuddy.session_id": cid, "codebuddy.conversation_request_id": rid,
    },
    {
      eventCode: "chat_message_response", messageId: `${mid}-assistant`, responseModelId: "fast-model", inputToken: 120, outputToken: 80, totalToken: 200,
      cachedTokens: 0, cachedWriteTokens: 0, cachedMissTokens: 0, isSuccessful: true, messageErrorCode: "", finishReason: "stop", firstTokenAt: now,
      traceId: rid, conversationId: cid, rootRequestId: rid, parentConversationId: cid, agentName: "cli", agentType: "main",
      "codebuddy.session_id": cid, "codebuddy.conversation_request_id": rid,
    },
    { eventCode: "chat_message_status", messageId: `${mid}-assistant`, messageErrorCode: "0", traceId: rid, rootRequestId: rid, parentConversationId: cid, agentName: "cli", agentType: "main" },
    {
      eventCode: "chat_request_response", mode: "craft", toolCallCount: 0, inputToken: 120, outputToken: 80, totalToken: 200, cachedTokens: 0,
      cachedWriteTokens: 0, cachedMissTokens: 0, isSuccessful: true, messageErrorCode: "", finishReason: "stop", rootRequestId: rid, parentConversationId: cid,
    },
  ];
  return evs.map((e) => ({ ...e, ...desktopFingerprint(a) }));
}

// ── expert_use_* ──
// 任务 jump_url → 专家 id：只认可信域名外层 + workbuddy://experts?expertId=ex_… 深链
export function expertIdFromJump(link: unknown): string {
  const raw = typeof link === "string" ? link.trim() : "";
  if (!raw) return "";
  const parseDeep = (v: string) => {
    try {
      const u = new URL(v);
      if (u.protocol !== "workbuddy:" || !["experts", "expert"].includes(u.host) || !["", "/"].includes(u.pathname) || u.hash) return "";
      const ids = u.searchParams.getAll("expertId");
      return ids.length === 1 && validExpertId(ids[0]) ? ids[0] : "";
    } catch {
      return "";
    }
  };
  if (raw.startsWith("workbuddy:")) return parseDeep(raw);
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol) || u.hash) return "";
    const host = u.hostname.toLowerCase();
    if (!["workbuddy.cn", "codebuddy.cn", "tencent.com"].some((d) => host === d || host.endsWith("." + d))) return "";
    const links = u.searchParams.getAll("deeplink");
    return links.length === 1 ? parseDeep(links[0]) : "";
  } catch {
    return "";
  }
}
type Expert = { id: string; displayName: string; profession: string; category: string; expertType: string; version: string };
async function marketExperts(a: GrowthAccount, keyword: string): Promise<Expert[]> {
  const out: Expert[] = [];
  for (let page = 1; page <= 3; page++) {
    const c = await request(a, "POST", `${CHAT_BASE}/v2/operation-platform/market/expert/list`, { page, page_size: 50, keyword }).catch(() => null);
    if (!c || !okCall(c)) break;
    const list: any[] = Array.isArray(c.body?.data?.experts) ? c.body.data.experts : [];
    for (const e of list) {
      const id = String(e?.expert_id ?? e?.source_id ?? "");
      if (!id || out.some((x) => x.id === id)) continue;
      out.push({
        id,
        displayName: String(e?.display_name_zh ?? ""),
        profession: String(e?.profession_zh ?? ""),
        category: Array.isArray(e?.categories) && typeof e.categories[0] === "string" ? e.categories[0] : "",
        expertType: String(e?.expert_type ?? "agent"),
        version: String(e?.version ?? ""),
      });
    }
    if (list.length < 50) break;
  }
  return out;
}
export async function resolveExpert(a: GrowthAccount, task: any): Promise<Expert> {
  const code = String(task?.task_code ?? "");
  const known = EXPERTS[code];
  const id = expertIdFromJump(task?.jump_url) || known?.id || "";
  if (!id) throw new Error("任务未提供有效的指定专家身份，需抓包确认（或到官方客户端完成）");
  const keyword = known?.profession ?? "";
  const hit = keyword ? (await marketExperts(a, keyword)).find((e) => e.id === id) : undefined;
  if (hit && hit.displayName && hit.profession) return hit;
  if (known && known.id === id) return { id, displayName: known.name, profession: known.profession, category: known.profession, expertType: "agent", version: known.version };
  throw new Error("市场未返回任务指定的专家，无法确认身份");
}
function chatHeaders(a: GrowthAccount, expertId: string) {
  const rid = hex(16);
  const mid = hex(16);
  const trace = hex(16);
  const span = hex(8);
  const cid = uuidLike();
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": CHAT_UA,
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": CHAT_IDE_VERSION,
    "X-Product": "SaaS",
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "X-Agent-Type": "main",
    "X-Private-Data": "true",
    "X-Conversation-ID": cid,
    "X-Conversation-Request-ID": rid,
    "X-Root-Request-ID": rid,
    "X-Conversation-Message-ID": mid,
    "X-Request-ID": mid,
    "X-Trace-ID": trace,
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1`,
    "X-B3-TraceId": trace,
    "X-B3-SpanId": span,
    "X-B3-Sampled": "1",
    "X-Requested-With": "XMLHttpRequest",
    "X-Agent-Runtime": "local-agent",
    Authorization: `Bearer ${a.token}`,
    Accept: "text/event-stream",
    "X-Expert-Id": expertId,
  };
  if (a.uid) h["X-User-Id"] = a.uid;
  if (a.enterpriseId) Object.assign(h, { "X-Enterprise-Id": a.enterpriseId, "X-Tenant-Id": a.enterpriseId });
  if (a.domain) h["X-Domain"] = a.domain;
  return { h, cid };
}
type Answer = { id: string; model: string; usage: any; content: boolean; finish: string };
async function readAnswer(res: Response): Promise<Answer> {
  const ans: Answer = { id: "", model: "", usage: null, content: false, finish: "" };
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let total = 0;
  let done = false;
  try {
    while (!done) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.length;
      if (total > 1024 * 1024) throw new Error("专家对话响应超过读取上限");
      buf += dec.decode(r.value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          done = true;
          break;
        }
        let v: any;
        try {
          v = JSON.parse(data);
        } catch {
          throw new Error("专家对话返回无法识别的流数据");
        }
        if (v?.error) throw new Error(`专家对话失败：${v.error?.message ?? ""}`);
        if (typeof v?.id === "string" && v.id) {
          if (ans.id && ans.id !== v.id) throw new Error("专家对话响应混有不同的服务端消息身份");
          ans.id = v.id;
        }
        if (typeof v?.model === "string" && v.model) ans.model = v.model;
        if (v?.usage && typeof v.usage === "object") ans.usage = v.usage;
        for (const ch of Array.isArray(v?.choices) ? v.choices : []) {
          if (typeof ch?.delta?.content === "string" && ch.delta.content.trim()) ans.content = true;
          if (typeof ch?.finish_reason === "string" && ch.finish_reason) ans.finish = ch.finish_reason;
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  if (!ans.content) throw new Error("专家对话未返回完整答复，本轮未确认完成");
  if (!ans.id || ans.id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(ans.id) || !ans.model) throw new Error("专家对话缺少服务端消息身份或模型信息，不上报使用记录");
  return ans;
}
export async function useExpert(a: GrowthAccount, ex: Expert) {
  if (!a.uid || !validExpertId(ex.id)) throw new Error("账号或专家身份缺失，无法开始对话");
  const { h, cid } = chatHeaders(a, ex.id);
  const res = await fetch(`${CHAT_BASE}/v2/chat/completions`, {
    method: "POST",
    headers: h,
    body: JSON.stringify({
      model: EXPERT_MODEL, stream: true, max_tokens: 512, stream_options: { include_usage: true },
      messages: [{ role: "system", content: "请使用简体中文回答。" }, { role: "user", content: EXPERT_PROMPT }],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`专家对话返回 HTTP ${res.status}：${(await res.text().catch(() => "")).slice(0, 160)}`);
  const ans = await readAnswer(res);
  await sleep(GAP);
  const evs = desktopChatSequence(a, cid, ans.id, ans.id);
  for (const e of evs) {
    if ("messageId" in e) e.messageId = ans.id;
    if (e.eventCode === "agent_task_created") Object.assign(e, { has_expert: true, expert_id: ex.id, expert_name: ex.displayName, expert_industry_id: ex.category });
    if (e.eventCode === "chat_request_send") Object.assign(e, { inputLength: [...EXPERT_PROMPT].length, expertId: ex.id });
    if (e.eventCode === "chat_message_response" || e.eventCode === "chat_request_response") {
      for (const k of ["inputToken", "outputToken", "totalToken", "cachedTokens", "cachedWriteTokens", "cachedMissTokens"]) delete e[k];
      e.finishReason = ans.finish;
      if (e.eventCode === "chat_message_response") Object.assign(e, { messageId: ans.id, responseModelId: ans.model });
      for (const [s, t] of [["prompt_tokens", "inputToken"], ["completion_tokens", "outputToken"], ["total_tokens", "totalToken"]])
        if (Number.isInteger(ans.usage?.[s])) e[t] = ans.usage[s];
    }
  }
  await reportDesktop(a, evs);
  await sleep(GAP);
  const used: any = {
    eventCode: "expert_actual_use", timestamp: Date.now(), reportDelay: 0, mode: "LOCAL", id: ex.id, name: ex.displayName, expertTitle: ex.profession,
    type: ex.category, expertType: ex.expertType, source: "builtin", version: ex.version, characterCount: [...EXPERT_PROMPT].length,
    conversationId: cid, requestId: ans.id, messageId: ans.id, requestModelId: ans.model, requestModelName: ans.model, userId: a.uid,
  };
  const cost = Number(ans.usage?.cost);
  if (Number.isFinite(cost) && cost >= 0 && ans.usage?.cost !== undefined) used.cost = ans.usage.cost;
  await reportRegular(a, used);
}

// ── skill_share ──
async function shareSkill(a: GrowthAccount) {
  const c = await request(a, "POST", `${CHAT_BASE}/v2/operation-platform/market/skill/list`, { page: 1, page_size: 20 });
  if (!okCall(c)) throw new Error("技能市场拉取失败，本轮不伪造分享");
  const cands = (Array.isArray(c.body?.data?.skills) ? c.body.data.skills : [])
    .map((s: any) => ({
      id: String(s?.skill_id ?? s?.id ?? "").trim(),
      name: String(s?.display_name_zh ?? s?.name ?? s?.display_name_en ?? "").trim(),
      description: String(s?.description_zh ?? s?.description ?? s?.description_en ?? "").trim().slice(0, 60),
    }))
    .filter((s: any) => s.id && s.name);
  const skill = cands.find((s: any) => s.id === SKILL_SHARE_PREFERRED) ?? cands[0];
  if (!skill) throw new Error("市场未返回可分享技能，本轮不伪造分享");
  // asset_ref 必须是 JSON 字符串、键名 asset_id
  const body = {
    asset_kind: "skill",
    asset_source: "market",
    asset_ref: JSON.stringify({ asset_id: skill.id }),
    ways: ["link", "wxacode", "wxapath"],
    extra: { name: skill.name || "技能", description: skill.description || "", shareKey: skill.id, marketplaceSource: "builtin-market" },
  };
  const ch = await request(a, "POST", `${OPEN_BASE}/api/v2/open-platform/asset-shares/c2c/channels`, body, {
    Accept: "application/json, text/plain, */*",
    "User-Agent": DESKTOP_UA,
    "X-Domain": a.domain || new URL(CHAT_BASE).host,
    "X-Product": "SaaS",
    Origin: OPEN_BASE,
    Referer: OPEN_BASE + "/",
  });
  if (!okCall(ch)) throw new Error(`创建分享渠道失败 HTTP ${ch.status} code=${ch.body?.code ?? "-"} ${msgOf(ch)}`.trim());
  const d = ch.body?.data ?? {};
  const channelId = String(d.channel_id ?? "").trim();
  const shareCode = String(d.share_code ?? "").trim();
  const link = (Array.isArray(d.ways) ? d.ways : []).find((w: any) => w?.share_way === "link")?.resource_ref;
  if (!channelId || !shareCode || !link) throw new Error("分享接口缺少 channel_id/share_code/link，不上报");
  await sleep(GAP);
  await reportDesktop(a, [
    {
      eventCode: "skill_share_channel_action", skillId: skill.id, skillName: skill.name, skillType: "market", skillSource: "market",
      action: "wechat", panelAction: "success", panelType: "mini_program_card", isSuccessful: true, cost: 0, id: channelId,
      actionAt: Date.now(), entry: "skill_detail", status: "safe", actionSuccessful: true, ...desktopFingerprint(a),
    },
  ]);
}

// ── 单账号一轮 ──
const progressOf = (t: any) => ({ cur: Number(t?.progress?.current) || 0, target: Number(t?.progress?.target) || 1, st: String(t?.accept_status ?? "") });
// 认识但不能自动做：需人工 / 需抓包，以及没给专家 id 又不在静态表里的新 expert_use_* 任务
const unsupported = (t: any) => {
  const code = String(t?.task_code ?? "")
  return !!UNSUPPORTED[code] || (code.startsWith("expert_use_") && !EXPERTS[code] && !expertIdFromJump(t?.jump_url))
}
export const handled = (code: string) => code === "skill_share" || code.startsWith("expert_use_");

export async function runGrowth(a: GrowthAccount, out: string[]): Promise<{ credit: number; failed: number; acted: number }> {
  let credit = 0;
  let failed = 0;
  let acted = 0;
  const tasks = await listTasks(a);
  for (const t of tasks) {
    const code = String(t?.task_code ?? "");
    if (!code) continue;
    const { cur, target, st } = progressOf(t);
    if (st === "claimed") continue;
    if (t?.locked === true) continue;
    // 已完成未领：通用领奖
    if (st === "completed" || cur >= target) {
      const r = await claim(a, code);
      acted++;
      if (r.result === "new") (credit += r.credit), out.push(`${code} ${r.message}`);
      else if (r.result === "failed") (failed++, out.push(`${code} ${r.message}`));
      await sleep(GAP);
      continue;
    }
    if (unsupported(t)) continue; // 需人工 / 需抓包：不动作，只在末尾列出
    if (!handled(code)) continue; // 其余任务网关没做映射，保守跳过
    acted++;
    try {
      if (st === "not_accepted" || !st) {
        if (!(await acceptVerified(a, code))) throw new Error("accept 未登记生效，待下次");
      }
      if (code === "skill_share") await shareSkill(a);
      else await useExpert(a, await resolveExpert(a, t));
      await sleep(1800);
      const after = (await listTasks(a).catch(() => [])).find((x) => x?.task_code === code);
      const p2 = progressOf(after);
      if (p2.st === "claimed") out.push(`${code} 已入账`);
      else if (p2.st === "completed" || p2.cur >= p2.target) {
        const r = await claim(a, code);
        if (r.result === "new") credit += r.credit;
        if (r.result === "failed") failed++;
        out.push(`${code} ${r.message}`);
      } else out.push(`${code} 已上报，进度 ${p2.cur}/${p2.target}，待下次`);
    } catch (e: any) {
      failed++;
      out.push(`${code} 失败：${e?.message ?? e}`);
    }
    await sleep(GAP);
  }
  if (!acted) out.push("没有可自动完成或待领取的活动任务");
  const skipped = tasks.filter((t) => unsupported(t) && progressOf(t).st !== "claimed" && progressOf(t).st !== "completed").map((t) => t.task_code);
  if (skipped.length) out.push(`需人工/待确认：${skipped.join("、")}`);
  return { credit, failed, acted };
}
