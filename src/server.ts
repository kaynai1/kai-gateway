// 入口：/v1/* 网关，/api/* 后台接口，/cron/checkin 外部唤醒签到，其余为后台页面
import { roughTokens } from "./convert";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { seedAdmin, VERSION, webRoutes } from "./admin";
import { db } from "./db";
import { currentKey, loadPlugins, syncChannels } from "./host";
import { patchFetch } from "./guard";

patchFetch(currentKey);
import { catalog, chatCompletions, checkToken, clientIP, json, oaiError, passthrough, tokenAllows } from "./relay";
import { balanceText, balanceWarnings, onWake, runDaily, startScheduler, todaySummary } from "./scheduler";
import { noteHost, usageToday, weeklyReport } from "./plus";
import { allChannels, getSetting } from "./db";
import { PROVIDER_ZH } from "./i18n";
import { qqCallback } from "./notify";

// QQ 私聊机器人的指令
async function qqReply(_openid: string, text: string) {
  if (/^(签到|立即签到|补签)$/.test(text)) {
    runDaily("QQ 指令").catch(() => {});
    return "已开始签到，完成后把结果发给你。";
  }
  if (/^(状态|今天|结果|status)$/i.test(text) || !text) return todaySummary();
  if (/^(余额|额度|balance)$/i.test(text)) {
    const lines = allChannels().filter((c) => c.enabled).map((c) => [c, balanceText(c.key)] as const).filter(([, b]) => b).map(([c, b]) => `- ${PROVIDER_ZH[c.provider]?.name ?? c.provider}${c.name ? " " + c.name : ""}（${c.key}）：${b.replace(/^余额 /, "")}`);
    const w = balanceWarnings();
    return `各账号余额：\n${lines.join("\n") || "暂无数据"}${w.length ? "\n\n提醒：\n" + w.map((x) => "- " + x).join("\n") : ""}`;
  }
  if (/^(用量|统计|usage)$/i.test(text)) return usageToday();
  if (/^(周报|本周)$/.test(text)) {
    weeklyReport(true).catch(() => {});
    return "正在生成本周报告…";
  }
  return "可用指令：\n状态 —— 今天的签到结果\n签到 —— 立即补签没签的账号\n余额 —— 各账号剩余额度\n用量 —— 今天各 Key 的调用量\n周报 —— 立即发一份本周报告";
}
import { settingsFile } from "./store";

// 被拒的请求也记进使用日志，后台能看到客户端到底发了什么（每个 IP 每分钟最多记 5 条）
const denied = new Map<string, { m: number; n: number }>();
function logDenied(ep: string, ip: string, status: number, req: Request) {
  const m = Math.floor(Date.now() / 60000);
  const d = denied.get(ip);
  if (d && d.m === m && d.n >= 5) return;
  denied.set(ip, d && d.m === m ? { m, n: d.n + 1 } : { m, n: 1 });
  const ua = (req.headers.get("user-agent") ?? "").slice(0, 80);
  try {
    db.query("INSERT INTO logs (at, token_name, endpoint, stream, status, latency_ms, ip, error) VALUES (?, ?, ?, 0, ?, 0, ?, ?)").run(Date.now(), "（被拒）", ep, status, ip, `Key 校验失败${ua ? " · " + ua : ""}`);
  } catch {}
}

const PORT = Number(process.env.PORT ?? 8080);

function log(...a: unknown[]) {
  console.log(new Date().toISOString(), "[gw]", ...a);
}

const sha = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));
function cronOK(req: Request) {
  const t = process.env.GW_CRON_TOKEN;
  if (!t) return false;
  // 0.7.5：Worker 经明文 http 访问常驻备机 c 时不发口令本身，只发签名「时间戳.HMAC」（5 分钟内有效）
  const sig = req.headers.get("x-cron-sig");
  if (sig) {
    const [ts, mac] = sig.split(".");
    if (!ts || !mac || Math.abs(Date.now() - Number(ts)) > 300_000) return false;
    return same(mac, createHmac("sha256", t).update("cron:" + ts).digest("hex"));
  }
  const got = new URL(req.url).searchParams.get("token") ?? req.headers.get("x-cron-token") ?? "";
  return same(got, t);
}
// 0.7.5：常驻备机 c 的端口直接暴露在公网（明文 http），设了 GW_ACCESS_KEY 就只接受带 x-gw-access 的请求（Worker 会带上），
// 扫描器等直连请求一律 403，也不会把备机标记成「接过请求」
const ACCESS = process.env.GW_ACCESS_KEY || "";

// 旧版 settings.json 里的密钥迁移成令牌
function migrate() {
  const old = settingsFile.read().apiKeys ?? [];
  for (const k of old) db.query("INSERT OR IGNORE INTO tokens (name, key, created_at) VALUES (?, ?, ?)").run(k.name || "默认", k.key, Date.parse(k.created) || Date.now());
  if (process.env.GW_API_KEY) db.query("INSERT OR IGNORE INTO tokens (name, key, created_at) VALUES (?, ?, ?)").run("环境变量", process.env.GW_API_KEY, Date.now());
}

await seedAdmin();
await loadPlugins();
syncChannels();
migrate();
startScheduler();
import("./sync").then((m) => m.startSync()).catch((e) => console.log("[sync]", e?.message ?? e));
import("./lifecycle").then((m) => m.startLifecycle()).catch((e) => console.log("[life]", e?.message ?? e));
import("./extras").then((m) => m.trackPluginRev()).catch(() => {});
// 0.7.5：推告警/唤醒配置到 Worker、新平台提醒只由主机做（备机刚装好时数据库是空的，会把 Worker 里的 QQ 配置清掉）
const PRIMARY = !["b", "c"].includes((process.env.GW_NODE || "a").toLowerCase());
if (PRIMARY) import("./plus").then(async (m) => { await m.newProviders(); await m.syncWorker(); await m.syncWake().catch((e) => console.log("[wake]", e?.message ?? e)); }).catch(() => {});

// 客户端的 Base URL 五花八门：有的不带 /v1，有的带两次，有的把完整接口地址也填进去。
// 和 New API 一样尽量都认：/v1/v1/x → /v1/x；带 Key 或 POST 的 /chat/completions、/models 等 → /v1/…
const ROOT_API = /^\/(chat\/completions|completions|models|responses|messages|messages\/count_tokens|embeddings|dashboard\/billing\/(subscription|usage))$/;
function hasKey(req: Request) {
  const u = new URL(req.url).searchParams;
  return !!(req.headers.get("authorization") || req.headers.get("x-api-key") || req.headers.get("api-key") || req.headers.get("x-goog-api-key") || u.get("key"));
}
function apiPath(req: Request, p: string): string | null {
  let q = p.replace(/\/{2,}/g, "/");
  if (q.length > 1) q = q.replace(/\/+$/, "");
  q = q.replace(/^\/openai(?=\/v1)/, "");
  while (q.startsWith("/v1/v1")) q = q.slice(3);
  if (q.startsWith("/v1/")) return q;
  if (q === "/v1") return hasKey(req) || req.method !== "GET" ? q : null;
  if (ROOT_API.test(q) && (req.method !== "GET" || hasKey(req))) return "/v1" + q;
  return null;
}
// 注意：浏览器规范里 Allow-Headers 的 "*" 不包含 Authorization，必须明确写出来，
// 否则 Electron / 网页类客户端的预检失败，只会显示 "could not reach …/v1/models"
const BASE_HEADERS = "authorization, content-type, x-api-key, api-key, x-goog-api-key, anthropic-version, anthropic-beta, openai-organization, openai-project, x-stainless-arch, x-stainless-lang, x-stainless-os, x-stainless-package-version, x-stainless-retry-count, x-stainless-runtime, x-stainless-runtime-version, x-stainless-timeout, user-agent, accept, cache-control";
function corsHeaders(req: Request) {
  const asked = req.headers.get("access-control-request-headers");
  return {
    "access-control-allow-origin": req.headers.get("origin") || "*",
    "access-control-allow-headers": asked ? `${asked}, ${BASE_HEADERS}` : BASE_HEADERS,
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "*",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}
function withCors(req: Request, r: Response) {
  for (const [k, v] of Object.entries(corsHeaders(req))) if (k !== "access-control-max-age") r.headers.set(k, v);
  return r;
}

const server = Bun.serve({
  port: PORT,
  hostname: process.env.GW_HOST || "0.0.0.0", // 常驻备机 c 只监听 127.0.0.1，经 Cloudflare Tunnel 对外
  idleTimeout: 255,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (ACCESS && p !== "/healthz" && !same(req.headers.get("x-gw-access") ?? "", ACCESS)) return json({ error: "forbidden" }, 403);
    if (p !== "/healthz") (globalThis as any).__gwTouched = true; // 备机：只有真正接过请求才把数据推回去
    const ip = clientIP(req, srv);
    try {
      if (req.method === "OPTIONS" && (p.startsWith("/v1") || ROOT_API.test(p.replace(/\/+$/, "")))) return new Response(null, { status: 204, headers: corsHeaders(req) });
      if (p === "/healthz") return json({ ok: true, ver: VERSION, node: (process.env.GW_NODE || "a").toLowerCase() }); // 0.7.5：带版本和节点，便于确认是哪台在响应
      if (p === "/cron/checkin") {
        if (!cronOK(req)) return json({ error: "forbidden" }, 403);
        // 0.7.5：备机代签前先确认数据和主机同步（否则 503，Worker 15 秒后重试）
        const gate = PRIMARY ? null : await (await import("./sync")).syncGate();
        if (gate) return json({ error: gate, retry: true }, 503);
        return json(onWake("外部唤醒", new URL(req.url).searchParams.get("now") === "1"), 202);
      }
      if (p === "/qqbot/callback" && req.method === "POST") return await qqCallback(req, qqReply);
      const ap = apiPath(req, p);
      if (ap) {
        const t = checkToken(req, ip);
        if (t instanceof Response) {
          logDenied(ap, ip, t.status, req);
          return withCors(req, new Response(t.body, t));
        }
        let res: Response;
        noteHost(req.headers.get("x-gw-public-host"));
        if (ap === "/v1/models" && req.method === "GET") {
          // 0.5：只对外列出勾选的常用模型（没勾选任何 = 全部）；没列出的模型照样能调用
          const shown: string[] = getSetting<any>("plus", {}).modelsShown ?? [];
          const ms = (await catalog()).filter((m) => tokenAllows(t, m.id) && (!shown.length || shown.includes(m.id)));
          res = json({ object: "list", data: ms.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: m.provider })) });
        } else if (ap.startsWith("/v1/models/") && req.method === "GET") {
          const id = decodeURIComponent(ap.slice(11));
          const m = (await catalog()).find((x) => x.id === id && tokenAllows(t, x.id));
          res = m ? json({ id: m.id, object: "model", created: 0, owned_by: m.provider }) : oaiError(`模型 ${id} 不存在`, 404, "model_not_found");
        } else if (ap === "/v1/chat/completions" && req.method === "POST") res = await chatCompletions(req, t, ip);
        else if (ap === "/v1/messages" && req.method === "POST") res = await passthrough(req, t, ip, "/messages");
        else if (ap === "/v1/messages/count_tokens" && req.method === "POST") res = json({ input_tokens: roughTokens((await req.json().catch(() => ({}))) ?? {}) });
        else if (ap === "/v1/responses" && req.method === "POST") res = await passthrough(req, t, ip, "/responses");
        else if (ap === "/v1/dashboard/billing/subscription" || ap === "/v1/dashboard/billing/usage") {
          // 兼容 NextChat / ChatBox 等查余额：按令牌额度（token 数）换算，不限额时给一个很大的上限
          const limit = t.quota_limit || 100000000;
          res = ap.endsWith("subscription")
            ? json({ object: "billing_subscription", has_payment_method: true, soft_limit_usd: limit, hard_limit_usd: limit, system_hard_limit_usd: limit, access_until: t.expires_at ? Math.floor(t.expires_at / 1000) : 0 })
            : json({ object: "list", total_usage: (t.used || 0) * 100 });
        } else if (ap === "/v1") res = json({ object: "list", message: "OpenAI 兼容接口：GET /v1/models，POST /v1/chat/completions" });
        else res = oaiError(`接口不存在：${req.method} ${ap}`, 404, "not_found");
        return withCors(req, res);
      }
      const w = await webRoutes(req, ip);
      return w ?? json({ error: "not found" }, 404);
    } catch (e: any) {
      log("error", p, e?.stack ?? e);
      const r = oaiError(e?.message ?? String(e), 500, "server_error");
      withCors(req, r);
      return r;
    }
  },
});
log(`listening on :${server.port}`);
