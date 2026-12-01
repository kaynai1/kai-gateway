// Mock test: run from gateway/ with  NO_PROXY=localhost,127.0.0.1 bun run plugins/quwork/test-host.ts
// Loads ONLY this plugin through src/host.ts (temp plugins.json) and drives it against local fakes of
// llm.rrzu.com (account), qurwork-llm.rrzu.com/v1 (models) and the public catalog JSON.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.GW_DATA ??= mkdtempSync(join(tmpdir(), "quwork-gw-"));

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const st = {
  access: jwt(Math.floor(Date.now() / 1000) + 600), // expires in 10 min → inside the 1 h refresh window
  llm: "sk-qw-llm-0123456789",
  refreshes: 0,
  claimed: false,
  claimMode: "ok" as "ok" | "lost",
  claims: 0,
  chatBodies: [] as any[],
  chatAuth: [] as string[],
  chatMode: "ok" as "ok" | "quota",
};
const seen: string[] = [];
const j = (o: any, status = 200) => Response.json(o, { status });
const resetAt = Math.floor(Date.now() / 1000) + 3600 * 5;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/catalog.json")
      return j({
        key: "qurvis-desktop-model-config",
        schemaVersion: 1,
        enabled: true,
        defaultModel: { modelId: "deepseek-flash" },
        providers: [
          {
            id: "qurwork",
            api: "openai-completions",
            baseURL: "https://qurwork-llm.rrzu.com/v1",
            models: [
              { enabled: true, id: "deepseek-flash", name: "DeepSeek Flash", contextWindow: 1000000, maxTokens: 384000, sort: 1, reasoningEfforts: { off: "off", low: "low", high: "high" }, compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens", requiresReasoningContentOnAssistantMessages: true, thinkingFormat: "deepseek" } },
              { enabled: true, id: "glm-9", name: "GLM-9", sort: 2 },
              { enabled: false, id: "off-model", name: "Off", sort: 3 },
            ],
          },
        ],
      });
    if (u.pathname.startsWith("/v1/")) {
      if (req.headers.get("x-qurwork-version") !== "1.6.0") return j({ error: { message: "bad client" } }, 400);
      st.chatAuth.push(req.headers.get("authorization") ?? "");
      const b = await req.json();
      st.chatBodies.push(b);
      if (req.headers.get("authorization") !== `Bearer ${st.llm}`) return j({ error: { message: "invalid token", code: "invalid_api_key" } }, 401);
      if (st.chatMode === "quota") return j({ error: { message: "积分不足，请充值" } }, 403);
      if (b.stream) return new Response(`data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      return j({ id: "x", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }] });
    }
    const auth = req.headers.get("authorization") ?? "";
    if (u.pathname === "/api/user/refresh") {
      if (auth !== `Bearer ${st.access}`) return j({ success: false, message: "未登录" }, 200);
      st.refreshes++;
      st.access = jwt(Math.floor(Date.now() / 1000) + 7200);
      return j({ success: true, data: { token: st.access, expire: Math.floor(Date.now() / 1000) + 7200 } });
    }
    if (auth !== `Bearer ${st.access}`) return j({ success: false, message: "用户未登录" });
    switch (u.pathname) {
      case "/api/user/self":
        return j({ success: true, data: { id: 77, username: "qw", display_name: "趣用户", amount: 12.34, points_entitlement: { total_points: 1500, limited_points: 500, permanent_points: 1000, active_subscription: { plan_name: "Pro 月卡", remaining_points: 800, total_points: 1000, expires_at: "2027-01-01T00:00:00Z" } } } });
      case "/api/user/daily-reward/status":
        return j({ success: true, data: { claimed: st.claimed, can_claim: !st.claimed, points: 50, consecutive_days: st.claimed ? 3 : 2, next_refresh_at: resetAt } });
      case "/api/user/daily-reward/claim":
        st.claims++;
        st.claimed = true;
        if (st.claimMode === "lost") return new Response("gateway timeout", { status: 504 });
        return j({ success: true, data: { granted: true, points: 50, consecutive_days: 3 } });
    }
    return j({}, 404);
  },
});
const base = `http://127.0.0.1:${server.port}`;
process.env.QUWORK_ACCOUNT_ORIGIN = base;
process.env.QUWORK_MODEL_ORIGIN = `${base}/v1`;
process.env.QUWORK_CATALOG_URL = `${base}/catalog.json`;

const pluginsFile = join(process.env.GW_DATA!, "plugins.test.json");
writeFileSync(pluginsFile, JSON.stringify({ plugins: [{ dir: "./plugins/quwork", only: ["quwork"] }] }));
const host = await import("../../src/host.ts");
await host.loadPlugins(pluginsFile);
const { authFile } = await import("../../src/store.ts");

let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra) : "");
  if (!cond) fails++;
};
const signIn = (inputs: Record<string, string>) => host.startSignIn("quwork", 0, inputs).catch((e: any) => ({ status: "failed", error: e.message }));

ok(host.providers().includes("quwork"), "quwork provider loaded");
const meta = host.providerMeta("quwork");
ok(meta.checkin && meta.usage && meta.methods.length === 1, "checkin + usage, one paste method", meta.methods.map((m: any) => m.label));

const noLlm: any = await signIn({ credentials: JSON.stringify({ accessToken: st.access }) });
ok(noLlm.status === "failed" && /llmToken/.test(noLlm.error), "access token alone rejected (llmToken required)", noLlm);
const badAccess: any = await signIn({ credentials: JSON.stringify({ accessToken: "wrong", llmToken: st.llm }) });
ok(badAccess.status === "failed" && /未登录/.test(badAccess.error), "bad accessToken rejected by /api/user/self", badAccess);

// .credentials.yaml text → llm-only account (chat works, usage says not configured)
const yaml: any = await signIn({ credentials: `foo: 1\nQURIVS_LLM_API_KEY: "${st.llm}"\n` });
ok(yaml.status === "ok", "credentials.yaml (llm only) accepted", yaml);
const u0: any = await host.usageOf(yaml.key);
ok(u0.error && /accessToken/.test(u0.error), "llm-only account: usage needs accessToken", u0);
const c0: any = await host.checkinOf(yaml.key);
ok(c0.outcome === "ineligible", "llm-only account: checkin ineligible", c0);

// full JSON (wrapped in data{}) → user resolved
const full: any = await signIn({ credentials: JSON.stringify({ data: { accessToken: `Bearer ${st.access}`, llmToken: st.llm, deviceIdentifier: "a".repeat(64) } }) });
ok(full.status === "ok", "full credentials JSON accepted", full);
const key = full.key;
const saved: any = (authFile.read() as any)[key];
ok(saved?.type === "api" && saved.key === st.llm && saved.metadata.user.uid === "77" && saved.metadata.expiresAt > Date.now() && saved.name === "趣用户", "stored record: llm key + user + jwt expiry", { name: saved?.name, meta: { ...saved?.metadata, accessToken: "…" } });

// usage → proactive refresh (expires in 10 min < 1 h window)
const usage: any = await host.usageOf(key);
ok(!usage.error && st.refreshes === 1 && usage.windows[0].balance === 1500 && usage.plan === "QuWork · Pro 月卡", "usage + proactive refresh", usage);
ok((authFile.read() as any)[key].metadata.accessToken === st.access && (authFile.read() as any)[key].key === st.llm, "refreshed accessToken saved, llmToken kept");

// models from public catalog (disabled filtered, sorted)
const info: any = await host.providerInfo(key, true);
ok(Object.keys(info.models).join(",") === "deepseek-flash,glm-9" && info.models["deepseek-flash"].limit.context === 1000000, "remote catalog models", Object.keys(info.models));

// chat: compat rewrite
const l = await host.loaderFor(key);
const r1 = await l.fetch(`${l.baseURL}/chat/completions`, {
  method: "POST",
  body: JSON.stringify({ model: "deepseek-flash", store: true, max_completion_tokens: 99, reasoning_effort: "high", messages: [{ role: "developer", content: "sys" }, { role: "assistant", content: "a" }, { role: "user", content: "hi" }] }),
});
const j1: any = await r1.json();
const b1 = st.chatBodies.at(-1);
ok(r1.status === 200 && j1.choices[0].message.content === "你好", "non-stream chat passthrough", j1);
ok(!("store" in b1) && b1.max_tokens === 99 && !("max_completion_tokens" in b1) && b1.thinking?.type === "enabled" && b1.reasoning_effort === "high" && b1.messages[0].role === "system" && b1.messages[1].reasoning_content === "", "deepseek compat rewrite", b1);
const r2 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "deepseek-flash", stream: true, reasoning_effort: "none", messages: [{ role: "user", content: "hi" }] }) });
const t2 = await r2.text();
const b2 = st.chatBodies.at(-1);
ok(r2.status === 200 && t2.includes("你好") && b2.stream_options?.include_usage === true && b2.thinking?.type === "disabled" && !("reasoning_effort" in b2), "stream chat + thinking off", b2);
const r3 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "nope", messages: [{ role: "user", content: "hi" }] }) });
ok(r3.status === 400, "unknown model rejected locally", r3.status);
st.chatMode = "quota";
const r4 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-9", messages: [{ role: "user", content: "hi" }] }) });
const j4: any = await r4.json();
ok(r4.status === 429 && j4.error.type === "insufficient_quota", "积分不足 → 429", j4);
st.chatMode = "ok";

// daily reward: claim, then done
const c1: any = await host.checkinOf(key);
ok(c1.outcome === "claimed" && c1.credit === "50 积分" && c1.streak === 3, "daily reward claimed", c1);
const c2: any = await host.checkinOf(key);
ok(c2.outcome === "done" && st.claims === 1, "daily reward already done, no second claim", c2);
// lost response → status shows claimed → done; no duplicate submit
st.claimed = false;
st.claimMode = "lost";
const fresh: any = await signIn({ credentials: JSON.stringify({ accessToken: st.access, llmToken: st.llm }) });
const c3: any = await host.checkinOf(fresh.key);
ok(c3.outcome === "done" && /确认/.test(c3.message) && st.claims === 2, "lost claim response → reconciled via status", c3);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
