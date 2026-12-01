// Mock test: run with  GW_DATA=$(mktemp -d) NO_PROXY=localhost,127.0.0.1 bun run plugins/accio/test-host.ts
// Loads only this plugin through src/host.ts (a temp plugins list; the real
// plugins.json is untouched), then drives it against a local fake Accio gateway.
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const state = {
  access: "at-1",
  refresh: "rt-1",
  n: 1,
  revoked: false,
  tokenBody: null as any,
  refreshBodies: [] as any[],
  llmBodies: [] as any[],
  llmHeaders: [] as Record<string, string>[],
  llmQuery: [] as string[],
  configPath: "",
  quotaMode: "ok" as "ok" | "notlogin" | "bad",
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
    if (req.headers.get("authorization")) return j({ success: false, message: "no Authorization expected" }, 400);
    if (u.pathname === "/api/oauth/token") {
      state.tokenBody = await req.json();
      if (state.tokenBody.code !== "GOOD") return j({ success: false, message: "invalid code" }, 400);
      return j({ success: true, data: { accessToken: state.access, refreshToken: state.refresh, expiresAt: Math.floor(Date.now() / 1000) + 7200, sgcookie: "sg-1" } });
    }
    if (u.pathname === "/api/auth/refresh_token") {
      const b: any = await req.json();
      state.refreshBodies.push(b);
      if (b.refreshToken !== state.refresh) return j({ success: false, message: "refresh token invalid" }, 401);
      state.n++;
      state.access = `at-${state.n}`;
      state.refresh = `rt-${state.n}`;
      state.revoked = false;
      return j({ success: true, data: { accessToken: state.access, refreshToken: state.refresh } }); // no expiresAt → 1 h default
    }
    if (u.pathname === "/api/auth/userinfo") {
      if (u.searchParams.get("accessToken") !== state.access) return j({ success: false }, 401);
      return j({ success: true, data: { id: "U123", nickname: "阿里用户", email: "a@b.c" } });
    }
    if (u.pathname === "/api/llm/config" || u.pathname === "/api/llm/config/v2") {
      const b: any = await req.json();
      if (b.token !== state.access) return j({ success: false }, 401);
      state.configPath = u.pathname;
      if (u.pathname === "/api/llm/config" && req.headers.get("x-package-region") === "CN") return j({ success: false }, 500); // force v2 fallback for CN
      return j({ success: true, code: "200", data: [
        { provider: "anthropic", modelList: [{ modelCode: "1Orbit-I9eY", modelDisplayName: "Claude Sonnet 4.6", visible: true, contextWindow: 1000000, multimodal: true, reasoningEfforts: ["low", "medium", "high", "max"], protocol: "anthropic" }] },
        { provider: "openai", modelList: [
          { modelCode: "1Helix-G6aS", modelDisplayName: "GPT 6 Astra", visible: true, protocol: "responses", reasoningEfforts: ["low", "high"] },
          { modelCode: "hidden-1", modelDisplayName: "Hidden", visible: false },
          { modelCode: "img-1", modelDisplayName: "Image Gen", supportedOperationList: ["IMAGE_GENERATION"] },
        ] },
      ] });
    }
    if (u.pathname === "/api/adk/llm/generateContent") {
      const b: any = await req.json();
      state.llmBodies.push(b);
      state.llmHeaders.push(Object.fromEntries(req.headers.entries()));
      state.llmQuery.push(u.search);
      if (b.token !== state.access || state.revoked) return sse([{ error_code: "401", error_message: "invalid token" }]);
      const last = b.contents.at(-1)?.parts?.[0]?.text ?? "";
      if (last === "quota") return sse([{ errorCode: "QUOTA", errorMessage: "quota exceeded" }]);
      if (last === "html") return new Response("<html>punish</html>", { headers: { "content-type": "text/html", bxpunish: "1" } });
      if (last === "tool")
        return sse([
          { content: { role: "model", parts: [{ function_call: { id: "call_1", name: "read", args_json: '{"path":"' } }] } },
          { content: { role: "model", parts: [{ function_call: { id: "call_1", name: "read", args_json: 'a.txt"}' } }] } },
          { turn_complete: true, finish_reason: "STOP", usage_metadata: { prompt_token_count: 7, candidates_token_count: 3, total_token_count: 10 } },
        ]);
      return sse([
        { content: { role: "model", parts: [{ thought: true, text: "想一想" }] } },
        { content: { role: "model", parts: [{ text: "你" }] }, partial: true },
        { content: { role: "model", parts: [{ text: "好" }] }, partial: true },
        { turnComplete: true, finishReason: "STOP", usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 17 } },
        "[DONE]",
      ]);
    }
    if (u.pathname === "/api/entitlement/quota") {
      if (u.searchParams.get("accessToken") !== state.access) return j({ success: false }, 401);
      if (state.quotaMode === "notlogin") return j({ success: false, code: "40100", message: `not_login token=${state.access}` }); // HTTP 200 business failure, echoes the token
      if (state.quotaMode === "bad") return j({ success: true, data: { usagePercent: "n/a" } });
      return j({ success: true, data: { usagePercent: 37.5, refreshCountdownSeconds: 3600 } });
    }
    if (u.pathname === "/api/entitlement/currentSubscription") return j({ success: true, data: { planName: "Free", remainQuota: 420, totalQuota: 600 } });
    return j({}, 404);
  },
});
const base = `http://127.0.0.1:${server.port}`;
process.env.ACCIO_GATEWAY_BASE = base;
process.env.ACCIO_LOGIN_BASE = `${base}/login-site`;

const dir = mkdtempSync(join(tmpdir(), "accio-plugins-"));
const list = join(dir, "plugins.json");
writeFileSync(list, JSON.stringify({ plugins: [{ dir: "./plugins/accio", only: ["accio"] }] }));
const host = await import("../../src/host.ts");
const { authFile } = await import("../../src/store.ts");
await host.loadPlugins(list);

let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : "");
  if (!cond) fails++;
};
ok(host.providers().includes("accio"), "accio provider loaded");
const meta = host.providerMeta("accio");
ok(!meta.checkin && meta.usage && meta.name === "Accio 阿里巴巴", "no checkin hook, usage hook, Chinese name", { checkin: meta.checkin, name: meta.name, methods: meta.methods.map((m: any) => [m.label, m.prompts.map((p: any) => p.message)]) });
const ck = await host.checkinOf("accio");
ok(ck.outcome === "ineligible" && /没有签到/.test(ck.message ?? ""), "gateway reports check-in unsupported", ck);

// ── browser login (PKCE) ──
const st: any = await host.startSignIn("accio", 0, { region: "global" });
const au = new URL(st.url);
const ret = au.searchParams.get("return_url")!;
ok(st.mode === "auto" && au.pathname === "/login-site/login" && au.searchParams.get("client_id") === "accio-work" && au.searchParams.get("code_challenge_method") === "S256" && /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback-accio$/.test(ret), "authorize URL shape", st.url);
const cb: any = await host.submitCallback(st.id, `${ret}?code=GOOD&state=${au.searchParams.get("state")}`);
ok(cb.status === "ok", "callback → token exchange → saved", cb);
const key = cb.key;
const saved: any = authFile.read()[key];
const challenge = createHash("sha256").update(state.tokenBody?.codeVerifier ?? "").digest("base64url");
ok(challenge === au.searchParams.get("code_challenge") && state.tokenBody.redirectUri === ret && state.tokenBody.clientId === "accio-work", "PKCE verifier matches challenge, redirectUri echoed", state.tokenBody);
ok(saved.access === "at-1" && saved.refresh === "rt-1" && saved.expires > Date.now() + 3600e3 && saved.metadata.userId === "U123" && saved.metadata.region === "global" && /^desktop-/.test(saved.metadata.deviceId) && saved.metadata.sgcookie === "sg-1", "stored record", saved);

// ── models ──
const info = await host.providerInfo(key, true);
const ids = Object.keys(info.models);
ok(ids.includes("claude-sonnet-4-6") && ids.includes("1Helix-G6aS") && !ids.includes("hidden-1") && !ids.includes("img-1") && state.configPath === "/api/llm/config", "live catalog (stable id, hidden + image models dropped)", ids);

// ── chat stream ──
const l = await host.loaderFor(key);
const r1 = await l.fetch(`${l.baseURL}/chat/completions`, {
  method: "POST",
  body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, reasoning_effort: "xhigh", max_tokens: 100, messages: [{ role: "system", content: "S1" }, { role: "developer", content: "S2" }, { role: "user", content: "hi" }] }),
});
const t1 = await r1.text();
const ub = state.llmBodies.at(-1);
const uh = state.llmHeaders.at(-1);
ok(r1.status === 200 && t1.includes('"reasoning_content":"想一想"') && t1.includes('"content":"你"') && t1.includes('"finish_reason":"stop"') && t1.includes('"total_tokens":17') && t1.trim().endsWith("[DONE]"), "ADK stream → OpenAI chunks", t1.slice(0, 200));
ok(ub.model === "1Orbit-I9eY" && ub.token === "at-1" && ub.system_instruction === "S1\n\nS2" && ub.contents[0].role === "user" && ub.reasoning_effort === "high" && ub.include_thoughts === true && ub.max_output_tokens === 100 && ub.properties.normalized_response === "true", "upstream envelope", ub);
ok(uh.appkey === "OneChat" && uh.utdid === saved.metadata.deviceId && uh["x-package-region"] === "GLOBAL" && uh.sgcookie === "sg-1" && state.llmQuery.at(-1) === `?sg_k=${createHash("md5").update(ub.request_id).digest("hex")}`, "ADK headers + sg_k", { uh, q: state.llmQuery.at(-1) });

// ── responses-protocol model puts effort in properties ──
await (await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "1Helix-G6aS", reasoning_effort: "medium", messages: [{ role: "user", content: "hi" }] }) })).text();
const ub2 = state.llmBodies.at(-1);
ok(ub2.properties.reasoning_effort && !("reasoning_effort" in ub2), "effort placement = properties", ub2.properties);

// ── non-stream + tools ──
const r2 = await l.fetch(`${l.baseURL}/chat/completions`, {
  method: "POST",
  body: JSON.stringify({
    model: "claude-sonnet-4-6",
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: null, tool_calls: [{ id: "c0", type: "function", function: { name: "read", arguments: '{"p":1}' } }] },
      { role: "tool", tool_call_id: "c0", name: "read", content: "file" },
      { role: "user", content: "tool" },
    ],
  }),
});
const b2: any = await r2.json();
const ub3 = state.llmBodies.at(-1);
ok(r2.status === 200 && b2.choices[0].finish_reason === "tool_calls" && b2.choices[0].message.tool_calls[0].function.arguments === '{"path":"a.txt"}' && b2.usage.total_tokens === 10, "non-stream tool call aggregated", b2);
ok(ub3.tools[0].parameters_json === '{"type":"object"}' && typeof ub3.tool_config === "string" && ub3.contents[1].parts[0].function_call.args_json === '{"p":1}' && JSON.parse(ub3.contents[2].parts[0].function_response.response_json).content === "file", "tool envelope (strings, not objects)", ub3.contents);

// ── stream tool call ──
const r2s = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "tool" }] }) });
const t2s = await r2s.text();
ok(t2s.includes('"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\""}}]') && t2s.includes('"finish_reason":"tool_calls"'), "stream tool-call deltas", t2s.slice(0, 300));

// ── errors before any byte: quota → 429, html punish page → 502 ──
const r3 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-5", stream: true, messages: [{ role: "user", content: "quota" }] }) });
const b3: any = await r3.json();
ok(r3.status === 429 && /quota exceeded/.test(b3.error.message), "in-stream quota frame → 429", b3);
const r4 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-5", stream: true, messages: [{ role: "user", content: "html" }] }) });
const b4: any = await r4.json();
ok(r4.status === 502 && /bxpunish/.test(b4.error.message), "HTML punish page reported", b4);
const r5 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "nope", messages: [] }) });
ok(r5.status === 400, "unknown model → 400");

// ── revoked token → forced refresh → retry ──
state.revoked = true;
const r6 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }) });
const t6 = await r6.text();
const after: any = authFile.read()[key];
ok(r6.status === 200 && t6.includes('"content":"好"') && after.access === "at-2" && after.refresh === "rt-2" && after.metadata.deviceId === saved.metadata.deviceId, "refresh on auth error, written back", { status: r6.status, after });
ok(after.expires > Date.now() + 50 * 60e3 && after.expires <= Date.now() + 3600e3, "missing expiresAt → 1 h default", after.expires);

// ── expiring → proactive refresh before usage ──
await authFile.change((all: any) => {
  all[key] = { ...all[key], expires: Date.now() + 60_000 };
});
const usage: any = await host.usageOf(key);
ok(!usage.error && (authFile.read() as any)[key].access === "at-3", "proactive refresh (5 min margin)", { access: (authFile.read() as any)[key].access, err: usage.error });
ok(usage.windows[0].amount === 37.5 && usage.windows[0].limit === 100 && Date.parse(usage.windows[0].resetsAt) > Date.now() && usage.windows[1].limit === 600 && usage.windows[1].amount === 180 && /Free/.test(usage.plan), "usage % + 积分", usage);

// HTTP 200 + NOT_LOGIN = business auth failure → forced refresh once, then still failing → error with token redacted
state.quotaMode = "notlogin";
const u2: any = await host.usageOf(key);
ok(u2.error && /not_login/.test(u2.error) && !/at-\d/.test(u2.error) && /已隐藏/.test(u2.error) && u2.signIn === "expired", "200 NOT_LOGIN treated as auth failure, token redacted", u2);
state.quotaMode = "bad";
const u3: any = await host.usageOf(key);
ok(u3.error && /未返回有效用量/.test(u3.error), "invalid usagePercent is an error, not 0%", u3);
state.quotaMode = "ok";

// ── paste-token login (CN region, catalog falls back to v2) ──
const pst: any = await host.startSignIn("accio", 1, { region: "cn", accessToken: `Bearer ${state.access}`, refreshToken: state.refresh });
for (let i = 0; i < 20 && host.signInStatus(pst.id).status === "waiting"; i++) await Bun.sleep(50);
const pk = pst.key;
const ps: any = (authFile.read() as any)[pk];
ok(host.signInStatus(pst.id).status === "ok" && ps.access === state.access && ps.metadata.region === "cn" && ps.metadata.userId === "U123", "paste tokens accepted (Bearer stripped, cn)", ps);
const cnInfo = await host.providerInfo(pk, true);
ok(Object.keys(cnInfo.models).includes("claude-sonnet-4-6") && state.configPath === "/api/llm/config/v2", "CN catalog fell back to v2", state.configPath);
const pbad: any = await host.startSignIn("accio", 1, { region: "global", accessToken: "wrong" });
ok(pbad.status === "failed", "pasted bad token rejected", pbad);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
