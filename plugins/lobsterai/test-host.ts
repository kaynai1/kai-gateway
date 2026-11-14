// Mock test: run with  GW_DATA=$(mktemp -d) NO_PROXY=localhost,127.0.0.1 bun run plugins/lobsterai/test-host.ts
// Loads only this plugin through src/host.ts (a temp plugins list; the real
// plugins.json is untouched), then drives it against a local fake LobsterAI.
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const state = {
  access: "acc-1",
  refresh: "ref-1",
  dead: false,
  n: 1,
  claimed: false,
  slot: "available",
  exchangeBody: null as any,
  refreshBody: null as any,
  modelsQuery: "",
  modelsCaps: "",
  chatBodies: [] as any[],
  chatVersions: [] as string[],
};
const seen: string[] = [];
const j = (o: any, status = 200) => Response.json(o, { status });
const sse = (frames: any[]) =>
  new Response(frames.map((f) => `data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/version") return j({ code: 0, data: { value: { version: "2026.10.1" } } });
    if (u.pathname === "/api/auth/exchange") {
      state.exchangeBody = await req.json();
      if (req.headers.get("authorization")) return j({ code: 1, msg: "should be anonymous" });
      if (state.exchangeBody.authCode !== "GOODCODE") return j({ code: 1001, msg: "授权码无效" });
      return j({ code: 0, data: { accessToken: state.access, refreshToken: state.refresh, expiresIn: 7200, user: { id: "u-1", userId: "yd-1", nickname: "龙虾用户" } } });
    }
    if (u.pathname === "/api/auth/refresh") {
      state.refreshBody = await req.json();
      if (state.refreshBody.refreshToken !== state.refresh) return j({ code: 40101, msg: "refresh token was rejected" });
      state.n++;
      state.access = `acc-${state.n}`;
      state.refresh = `ref-${state.n}`;
      state.dead = false;
      return j({ code: 0, data: { accessToken: state.access, refreshToken: state.refresh, expiresIn: 7200 } });
    }
    const auth = req.headers.get("authorization");
    if (auth !== `Bearer ${state.access}` || state.dead) return j({ code: 40100, message: "token invalid" }, 401);
    if (u.pathname === "/api/models/available") {
      state.modelsQuery = u.search;
      state.modelsCaps = req.headers.get("x-lobsterai-client-capabilities") ?? "";
      return j({ code: 0, message: "success", data: [
        { modelId: "deepseek-v4-flash", modelName: "DeepSeek V4 Flash", contextWindow: 131072, maxTokens: 8192, costMultiplier: 0 },
        { modelId: "kimi-k3", modelName: "Kimi K3", supportsThinking: true, supportsImage: true },
        { modelId: "deepseek-flash", modelName: "deepseek-flash" },
      ] });
    }
    if (u.pathname === "/api/proxy/v1/chat/completions") {
      const b: any = await req.json();
      state.chatBodies.push(b);
      state.chatVersions.push(req.headers.get("x-lobsterai-client-version") ?? "");
      if (b.stream !== true) return j({ code: 500, message: "服务器内部错误" }, 500);
      if (b.model === "broke") return sse([{ error: { message: "积分不足，请充值" } }]);
      if (b.model === "status402") return j({ error: { message: "payment required" } }, 402);
      return sse([
        { id: "c1", object: "chat.completion.chunk", model: b.model, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "想" } }] },
        { id: "c1", object: "chat.completion.chunk", model: b.model, choices: [{ index: 0, delta: { content: "你好" } }] },
        { id: "c1", object: "chat.completion.chunk", model: b.model, choices: [{ index: 0, delta: { content: "！" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
        "[DONE]",
      ]);
    }
    if (u.pathname === "/api/user/profile-summary")
      return j({ code: 0, data: { totalCreditsRemaining: 5297.72, creditItems: [{ type: "签到积分", creditsRemaining: 100, expiresAt: "2026-12-31T00:00:00Z" }, { type: "免费额度", creditsRemaining: -3 }] } });
    if (u.pathname === "/api/client-activities/slot") {
      if (u.searchParams.get("clientVersion") !== "2026.10.1" || u.searchParams.get("platform") !== "win32") return j({ code: 1, msg: "bad slot query" });
      return j({ code: 0, data: { slotState: state.slot, activity: { activityCode: "daily-sign", configRevision: 7 } } });
    }
    if (u.pathname === "/api/client-activities/daily-sign/context") {
      if (u.searchParams.get("configRevision") !== "7") return j({ code: 1, msg: "bad revision" });
      return j({ code: 0, data: { state: { claimedToday: state.claimed }, actions: state.claimed ? [] : ["check_in"] } });
    }
    if (u.pathname === "/api/client-activities/daily-sign/actions/check_in") {
      const b: any = await req.json();
      if (b.configRevision !== 7 || !/^[0-9a-f-]{36}$/.test(b.idempotencyKey)) return j({ code: 1, msg: "bad body" });
      state.claimed = true;
      return j({ code: 0, data: { result: { rewardCredits: 100 } } });
    }
    return j({ code: 404 }, 404);
  },
});
const base = `http://127.0.0.1:${server.port}`;
process.env.LOBSTERAI_API_BASE = base;
process.env.LOBSTERAI_PORTAL_BASE = `${base}/portal-site`;
process.env.LOBSTERAI_VERSION_URL = `${base}/version`;

const dir = mkdtempSync(join(tmpdir(), "lobster-plugins-"));
const list = join(dir, "plugins.json");
writeFileSync(list, JSON.stringify({ plugins: [{ dir: "./plugins/lobsterai", only: ["lobsterai"] }] }));
const host = await import("../../src/host.ts");
const { authFile } = await import("../../src/store.ts");
await host.loadPlugins(list);

let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : "");
  if (!cond) fails++;
};
ok(host.providers().includes("lobsterai"), "lobsterai provider loaded");
const meta = host.providerMeta("lobsterai");
ok(meta.checkin && meta.usage && meta.name === "有道龙虾 LobsterAI", "checkin + usage hooks, Chinese name", { name: meta.name, methods: meta.methods.map((m: any) => m.label) });
ok(meta.methods.length === 2, "two sign-in methods visible");

// ── browser login: portal URL → paste the 127.0.0.1 callback ──
const st: any = await host.startSignIn("lobsterai", 0);
const portal = new URL(st.url);
const hashQ = new URLSearchParams(portal.hash.split("?")[1]);
const redirect = hashQ.get("redirect_uri")!;
const sstate = hashQ.get("state")!;
ok(st.mode === "auto" && portal.pathname === "/portal-site/portal" && hashQ.get("source") === "electron" && /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/.test(redirect) && !!sstate, "authorize URL shape", st.url);
const badState: any = await host.submitCallback(st.id, `${redirect}?code=GOODCODE&state=nope`);
ok(badState.status === "waiting", "callback with wrong state ignored", badState);
const cb: any = await host.submitCallback(st.id, `${redirect}?code=GOODCODE&state=${sstate}`);
ok(cb.status === "ok", "callback → exchange → account saved", cb);
const key = cb.key;
const saved: any = authFile.read()[key];
ok(saved?.type === "oauth" && saved.access === "acc-1" && saved.refresh === "ref-1" && saved.expires > Date.now() + 3600e3, "stored oauth record", saved);
ok(
  state.exchangeBody?.version === "2026.10.1" && state.exchangeBody.firstKeyfrom === state.exchangeBody.latestKeyfrom && saved.metadata.uuid === state.exchangeBody.uuid && saved.metadata.userId === "yd-1",
  "exchange body has version/keyfrom/uuid and they are stored",
  state.exchangeBody,
);

// ── models ──
const info = await host.providerInfo(key, true);
ok(Object.keys(info.models).includes("kimi-k3") && Object.keys(info.models).length === 3, "live models listed", Object.keys(info.models));
ok(info.models["deepseek-v4-flash"].name.includes("免费") && info.models["kimi-k3"].reasoning === true, "model flags", info.models["kimi-k3"]);
ok(/firstKeyfrom=/.test(state.modelsQuery) && /uuid=/.test(state.modelsQuery) && !/refresh/i.test(state.modelsQuery) && state.modelsCaps.includes("kimi-k3-agentic-v1"), "models query/headers", state.modelsQuery);

// ── chat stream ──
const l = await host.loaderFor(key);
const r1 = await l.fetch(`${l.baseURL}/chat/completions`, {
  method: "POST",
  headers: { authorization: `Bearer ${l.apiKey}` },
  body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, tool_choice: "none", prompt_cache_key: "x", messages: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }] }),
});
const t1 = await r1.text();
const sent = state.chatBodies.at(-1);
ok(r1.status === 200 && t1.includes("你好") && t1.includes("[DONE]"), "stream passes through", t1.slice(0, 120));
ok(sent.messages[0].role === "system" && !("tool_choice" in sent) && !("prompt_cache_key" in sent) && sent.model === "deepseek-flash" && state.chatVersions.at(-1) === "2026.10.1", "four body rewrites + version header", sent);

// ── chat non-stream → aggregated (upstream still sees stream:true) ──
const r2 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "kimi-k3", messages: [{ role: "user", content: "hi" }] }) });
const b2: any = await r2.json();
ok(r2.status === 200 && b2.choices[0].message.content === "你好！" && b2.choices[0].message.reasoning_content === "想" && b2.usage?.total_tokens === 5 && state.chatBodies.at(-1).stream === true, "non-stream aggregated", b2);

// ── in-stream credit error and 402 ──
const r3 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "broke", stream: true, messages: [] }) });
const b3: any = await r3.json();
ok(r3.status === 402 && /积分不足/.test(b3.error.message), "in-stream 积分不足 frame → 402", b3);
const r3b = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "status402", stream: true, messages: [] }) });
ok(r3b.status === 402, "HTTP 402 → 402");

// ── dead session → forced refresh → retry, keyfrom kept ──
state.dead = true;
const r4 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "kimi-k3", stream: true, messages: [] }) });
const t4 = await r4.text();
const after: any = authFile.read()[key];
ok(r4.status === 200 && t4.includes("你好"), "chat recovered after refresh", { status: r4.status, t4: t4.slice(0, 80) });
ok(after.access === "acc-2" && after.refresh === "ref-2" && after.metadata.uuid === saved.metadata.uuid && after.metadata.latestKeyfrom === saved.metadata.latestKeyfrom, "rotated tokens written back, uuid/keyfrom untouched", after);
ok(state.refreshBody && state.refreshBody.refreshToken === "ref-1" && state.refreshBody.uuid === saved.metadata.uuid && state.refreshBody.firstKeyfrom && state.refreshBody.version === "2026.10.1" && state.refreshBody.userId === "yd-1", "refresh body", state.refreshBody);

// ── expiring token refreshes proactively ──
await authFile.change((all: any) => {
  all[key] = { ...all[key], expires: Date.now() + 60_000 };
});
host.invalidateAccount(key);
const usage0: any = await host.usageOf(key);
ok(state.access === "acc-3" && (authFile.read() as any)[key].access === "acc-3" && !usage0.error, "expiring token refreshed proactively before usage", { access: state.access, err: usage0.error });

// ── usage ──
const usage: any = await host.usageOf(key);
ok(!usage?.error && usage.windows[0].balance === 5297.72 && usage.windows.length === 3 && /0 积分/.test(usage.windows[2].display), "usage (profile-summary)", usage);

// ── check-in: claimed, then done, then inactive ──
const c1 = await host.checkinOf(key);
ok(c1.outcome === "claimed" && c1.credit === "+100 积分" && /100 积分/.test(c1.message ?? ""), "checkin claimed +100", c1);
const c2 = await host.checkinOf(key);
ok(c2.outcome === "done" && /今天已签到/.test(c2.message ?? ""), "checkin again → done", c2);
state.slot = "hidden";
const c3 = await host.checkinOf(key);
ok(c3.outcome === "inactive", "no activity → inactive", c3);

// ── JSON import ──
const imp: any = await host.startSignIn("lobsterai", 1, { json: JSON.stringify({ accessToken: state.access, refreshToken: state.refresh, uuid: "u-x", firstKeyfrom: "1", latestKeyfrom: "1", userId: "yd-1", name: "导入的" }) });
for (let i = 0; i < 20 && host.signInStatus(imp.id).status === "waiting"; i++) await Bun.sleep(50);
ok(host.signInStatus(imp.id).status === "ok" && (authFile.read() as any)[imp.key].metadata.uuid === "u-x", "JSON import accepted", host.signInStatus(imp.id));
const impBad: any = await host.startSignIn("lobsterai", 1, { json: JSON.stringify({ accessToken: "nope" }) });
ok(impBad.status === "failed" && /失效/.test(impBad.error), "JSON import with bad token rejected", impBad);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
