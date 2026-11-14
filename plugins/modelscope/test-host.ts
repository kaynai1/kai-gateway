// Mock test: run with  GW_DATA=$(mktemp -d) NO_PROXY=localhost,127.0.0.1 bun run plugins/modelscope/test-host.ts
// Loads the real plugins.json via src/host.ts, then drives the modelscope
// plugin against a local fake ModelScope (site + inference) server.

const TOKEN = "ms-00000000-test-test-test-000000000000";
const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const yesterday = new Date(Date.now() + 8 * 3600e3 - 86400e3).toISOString().slice(0, 10);
const state = { signed: false, loginHits: 0, alreadySigned: false };
const seen: string[] = [];

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}${u.search}`);
    const cookie = req.headers.get("cookie") ?? "";
    const bearer = req.headers.get("authorization") ?? "";
    const j = (o: any, status = 200) => Response.json(o, { status });
    if (u.pathname.startsWith("/v1/")) {
      if (bearer !== `Bearer ${TOKEN}`) return j({ error: { message: "bad key" } }, 401);
      if (u.pathname === "/v1/models") return j({ object: "list", data: [{ id: "Qwen/Qwen3-8B" }, { id: "deepseek-ai/DeepSeek-V3.2" }] });
      if (u.pathname === "/v1/chat/completions") return req.json().then((b: any) => (b.model === "broke" ? j({ error: { message: "insufficient balance" } }, 429) : j({ echo: b })));
      return j({}, 404);
    }
    if (cookie !== `m_session_id=${TOKEN}`) return j({ Code: 10019901001, Message: "access forbidden" }, 401);
    if (u.pathname === "/api/v1/users/login/info") {
      state.loginHits++;
      state.signed = true;
      return j({ Code: 200, Success: true, Data: { HavanaId: "1234567", NickName: "kay" } });
    }
    if (u.pathname === "/openapi/v1/magicubes/transactions") {
      const records: any[] = [{ type: "SPEND", gmt_created: `${day} 09:00:00`, total_amount: "-3" }];
      if (state.signed || state.alreadySigned) records.push({ type: "EARN", rule_key: "daily_active", title: "每日登录", gmt_created: `${day} 08:00:01`, total_amount: "100", expire_at: `${day} 23:59:59` });
      records.push({ type: "EARN", rule_key: "daily_active", title: "每日登录", gmt_created: `${yesterday} 08:00:01`, total_amount: "100" });
      return j({ code: 0, data: { records } });
    }
    if (u.pathname === "/openapi/v1/magicubes/balance") return j({ code: 0, data: { available_balance: "297.5", frozen_amount: 0 } });
    if (u.pathname === "/api/v1/inference/rate-limit") return j({ Code: 200, Data: { currentUsagePerDay: 12 } });
    return j({}, 404);
  },
});
const base = `http://127.0.0.1:${server.port}`;
process.env.MODELSCOPE_SITE_BASE_URL = base;
process.env.MODELSCOPE_INFERENCE_BASE_URL = `${base}/v1`;
process.env.MODELSCOPE_CONFIRM_DELAY_MS = "50";

const host = await import("../../src/host.ts");
await host.loadPlugins();
let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra) : "");
  if (!cond) fails++;
};
ok(host.providers().includes("modelscope"), "modelscope provider loaded");
const meta = host.providerMeta("modelscope");
ok(meta.checkin && meta.usage, "checkin + usage hooks detected", { checkin: meta.checkin, usage: meta.usage, name: meta.name, methods: meta.methods.map((m: any) => m.label) });

// sign-in with a bad token fails, good token (pasted as cookie line) succeeds
const bad = await host.startSignIn("modelscope", 0, { key: "ms-wrong" }).catch((e: any) => ({ error: e.message }));
ok((bad as any).error, "bad token rejected", bad);
const good = await host.startSignIn("modelscope", 0, { key: `m_session_id=${TOKEN}; other=1` });
ok(good.status === "ok", "good token accepted", good);
const key = good.key;

const info = await host.providerInfo(key, true);
ok(Object.keys(info.models).length === 2, "models listed", Object.keys(info.models));

const usage: any = await host.usageOf(key);
ok(!usage?.error && usage.windows.length >= 3, "usage", usage);

// sign-in already hit login/info, so the fake has granted today: checkin => done
const r1 = await host.checkinOf(key);
ok(r1.outcome === "done", "checkin after grant => done", r1);

// fresh day state: not signed yet => claimed with credit +100
state.signed = false;
const hitsBefore = state.loginHits;
const r2 = await host.checkinOf(key);
ok(r2.outcome === "claimed" && r2.credit === "+100 魔粒" && state.loginHits === hitsBefore + 1, "checkin claims +100", r2);

// chat through loader: stream_options added; 429 reworded
const l = await host.loaderFor(key);
const chat = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${l.apiKey}` }, body: JSON.stringify({ model: "Qwen/Qwen3-8B", stream: true, messages: [] }) });
const echo: any = await chat.json();
ok(echo?.echo?.stream_options?.include_usage === true, "chat forwarded w/ include_usage");
const broke = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "broke", messages: [] }) });
const bj: any = await broke.json();
ok(broke.status === 429 && /魔粒已耗尽/.test(bj.error.message), "429 insufficient balance reworded", bj);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
