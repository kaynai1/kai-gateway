// Mock test: run from gateway/ with  NO_PROXY=localhost,127.0.0.1 bun run plugins/officeace/test-host.ts
// Loads ONLY this plugin through src/host.ts (a temp plugins.json, the real one
// is untouched), then drives it against a local fake Huawei Cloud (CLAW, STS,
// IAM, MaaS gateway, subscription API). Also cross-checks the V11 / SDK
// signatures against the independent magpie-community codearts implementation.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "./signer.mjs";

process.env.GW_DATA ??= mkdtempSync(join(tmpdir(), "officeace-gw-"));
process.env.OFFICEACE_ALLOW_HTTP = "1";
process.env.OFFICEACE_POLL_MS = "30";

const b64u = (b: Buffer | Uint8Array | string) => Buffer.from(b as any).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (claims: any) => `${b64u(JSON.stringify({ alg: "none" }))}.${b64u(JSON.stringify(claims))}.sig`;
const st = {
  codePolls: 0,
  challenge: "",
  refreshToken: "rt-1",
  ak: "AK1",
  rejectAk: "" as string,
  refreshes: 0,
  claimedToday: false,
  claimCalls: 0,
  chatBodies: [] as any[],
  chatHeaders: [] as any[],
  sigFailures: [] as string[],
  dpopOk: 0,
};
const seen: string[] = [];
const j = (o: any, status = 200) => Response.json(o, { status });
let base = "";

// recompute the signature from what actually arrived on the wire
function checkSig(req: Request, algorithm: "sdk" | "v11", bodyText: string) {
  const auth = req.headers.get("authorization") ?? "";
  const signedNames = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(";") ?? [];
  const ak = (/Access=([^,]+)/.exec(auth) ?? /Credential=([^/]+)/.exec(auth))?.[1] ?? "";
  const sk = { AK1: "SK1", AK2: "SK2", AKT: "SKT" }[ak] ?? "?";
  const headers = signedNames.filter((n) => !["x-security-token", "x-project-id"].includes(n)).map((n) => [n, n === "host" ? new URL(req.url).host : req.headers.get(n) ?? ""]);
  const again = sign({ algorithm, method: req.method, url: req.url, headers, body: bodyText, credential: { accessKeyId: ak, secretAccessKey: sk, securityToken: req.headers.get("x-security-token") ?? "", projectId: req.headers.get("x-project-id") ?? "" } });
  if (again.Authorization !== auth) {
    st.sigFailures.push(`${new URL(req.url).pathname}`);
    return false;
  }
  return true;
}
async function verifyDpop(proof: string, htu: string) {
  const [h, p, s] = proof.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  if (header.typ !== "dpop+jwt" || header.alg !== "ES256" || payload.htm !== "POST" || payload.htu !== htu || payload.jti?.length !== 64) return false;
  const key = await crypto.subtle.importKey("jwk", header.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
}
function subscription() {
  const future = new Date(Date.now() + 20 * 86400e3).toISOString();
  const past = new Date(Date.now() - 86400e3).toISOString();
  const bonus = [{ activity_name: "新用户礼包", points: "4000", current_value: "0.668", expired_time: future }];
  if (st.claimedToday) bonus.push({ activity_name: "每日签到", points: "1000", current_value: "0", expired_time: future } as any);
  return {
    subscribe_status: "ACTIVE",
    skus: [
      {
        sku_name: "果办基础版",
        expired_time: future,
        quotas: [
          { sku_attr_code: "officeace_points", sku_value: "500", current_value: "100.5", expired_time: future },
          { sku_attr_code: "officeace_points", sku_value: "300", current_value: "0", expired_time: past },
          { sku_attr_code: "online_search_count", sku_value: "50", current_value: "3" },
        ],
      },
    ],
    bonus_skus: bonus,
  };
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    const text = req.method === "GET" ? "" : await req.text();
    switch (u.pathname) {
      case "/v1/claw/auth/state":
        return j({ state: "state-1" });
      case "/v1/claw/auth/code":
        if (u.searchParams.get("state") !== "state-1") return j({}, 404);
        return ++st.codePolls < 3 ? new Response(null, { status: 202 }) : j({ code: "code-1" });
      case "/sts/v1/oauth2/tokens": {
        if (!(await verifyDpop(req.headers.get("dpop") ?? "", `${base}/sts/v1/oauth2/tokens`))) return j({ error: "invalid_dpop" }, 400);
        st.dpopOk++;
        const f = new URLSearchParams(text);
        if (f.get("client_id") !== "pdp5_for_agentarts") return j({ error: "client" }, 400);
        const exp = new Date(Date.now() + 2 * 3600e3).toISOString().replace(/\.\d+Z$/, "Z");
        const profile = b64u(JSON.stringify({ account_name: "hw_kay", principal_id: "p-777", account_id: "acc-1" }));
        if (f.get("grant_type") === "authorization_code") {
          const v = f.get("code_verifier") ?? "";
          if (f.get("code") !== "code-1" || b64u(createHash("sha256").update(v).digest()) !== st.challenge) return j({ error: "invalid_grant" }, 400);
          return j({ credentials: { access_key_id: "AK1", secret_access_key: "SK1", security_token: "TOK1", expiration: exp }, refresh_token: jwt({ user_profile: profile }) + "#rt-1" });
        }
        if (f.get("grant_type") === "refresh_token") {
          if (f.get("refresh_token") !== st.refreshToken) return j({ error: "STS5.1806 the refresh token has been used" }, 400);
          st.refreshes++;
          st.refreshToken = "rt-2";
          st.ak = "AK2";
          return j({ credentials: { access_key_id: "AK2", secret_access_key: "SK2", security_token: "TOK2", expiration: exp }, refresh_token: "rt-2" });
        }
        return j({ error: "grant" }, 400);
      }
      case "/iam/v3/projects":
        if (!checkSig(req, "sdk", text)) return j({}, 401);
        return j({ projects: [{ name: "cn-north-4", id: "p-north", enabled: true }, { name: "cn-southwest-2", id: "proj-sw2", enabled: true }] });
      case "/v1/claw/client-permission-validate":
        if (!checkSig(req, "sdk", text) || req.headers.get("x-project-id") !== "proj-sw2") return j({}, 401);
        return j({ account_id: "acc-1", principal_id: "p-777", subscription: { model_info: null } });
      case "/v1/claw/client-subscription":
        if (!checkSig(req, "sdk", text) || text !== "{}") return j({}, 401);
        return j({ model_info: { model_api_url_base: `${base}/gw`, model_auth_info: { model_app_key: "APPKEY", model_app_secret: "APPSECRET" } } });
    }
    if (u.pathname.startsWith("/gw/v2/")) {
      if (req.headers.get("authorization") !== `Basic ${Buffer.from("APPKEY:APPSECRET").toString("base64")}`) return j({ error_code: "APIG.1009", error_msg: "bad app" }, 401);
      if (u.pathname === "/gw/v2/models")
        return j({ object: "list", data: [{ id: "glm-5.3", context_window: 200000 }, { id: "glm-5.2-zx" }, { id: "kimi-k3-test-1009" }, { id: "deepseek-v4.1-flash" }] });
      if (u.pathname === "/gw/v2/chat/completions") {
        const b = JSON.parse(text);
        st.chatBodies.push(b);
        st.chatHeaders.push(Object.fromEntries(req.headers));
        if (b.model === "big") return j({ error_code: "81113", error_msg: "messages exceeds the maximum size" }, 429);
        if (b.model === "busy") return j({ error_code: "81111", error_msg: "TPM limit" }, 429);
        const c = (o: any) => `data: ${JSON.stringify({ id: "up-1", object: "chat.completion.chunk", created: 1, model: b.model, ...o })}\n\n`;
        const sse =
          c({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "想一想" } }] }) +
          c({ choices: [{ index: 0, delta: { content: "你好" } }] }) +
          c({ choices: [{ index: 0, delta: { content: "！" }, finish_reason: "stop" }] }) +
          c({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }) +
          "data: [DONE]\n\n";
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
    }
    if (u.pathname.startsWith("/gw/v1/")) {
      if (!checkSig(req, "v11", text) || req.headers.get("x-subscription-type") !== "v2") return j({ error_code: "APIG.0301", error_msg: "sig" }, 401);
      const ak = /Credential=([^/]+)/.exec(req.headers.get("authorization") ?? "")?.[1];
      if (ak === st.rejectAk) return j({ error_code: "APIG.1002", error_msg: "token expired" }, 401);
      if (u.pathname === "/gw/v1/subscription") return j(subscription());
      if (u.pathname === "/gw/v1/subscription/bonus/claim") {
        if (text !== "{}" || !/application\/json/.test(req.headers.get("content-type") ?? "")) return j({ error_code: "OfficeAce.11020001" }, 500);
        st.claimCalls++;
        if (st.claimedToday) return j({ bonus_skus: [] });
        st.claimedToday = true;
        return j({ bonus_skus: [subscription().bonus_skus[1]] });
      }
    }
    return j({}, 404);
  },
});
base = `http://127.0.0.1:${server.port}`;
process.env.OFFICEACE_CLOUD_BASE = base;
process.env.OFFICEACE_AUTH_BASE = `${base}/auth`;
process.env.OFFICEACE_TOKEN_URL = `${base}/sts/v1/oauth2/tokens`;
process.env.OFFICEACE_IAM_BASE = `${base}/iam`;

const pluginsFile = join(process.env.GW_DATA!, "plugins.test.json");
writeFileSync(pluginsFile, JSON.stringify({ plugins: [{ dir: "./plugins/officeace", only: ["officeace"] }] }));
const host = await import("../../src/host.ts");
await host.loadPlugins(pluginsFile);
const { authFile } = await import("../../src/store.ts");

let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra) : "");
  if (!cond) fails++;
};
async function waitSignIn(r: any) {
  for (let i = 0; i < 200 && r.status === "waiting"; i++) {
    await Bun.sleep(20);
    r = { ...r, ...host.signInStatus(r.id) };
  }
  return r;
}

// ── signer cross-check against magpie-community's codearts implementation ──
{
  const { _officeace, _internal } = await import("../../../ref/plugins/packages/codearts/index.mjs");
  const date = "20261113T050000Z";
  const url = "https://officeace.example.com/v1/subscription?b=2&a=x+y&c=(1)";
  const theirs = _officeace.signOfficeAceV11(url, { access_key_id: "AKX", secret_access_key: "SKX", security_token: "TKX", project_id: "PX" }, "GET", undefined, date);
  const mine = sign({ algorithm: "v11", method: "GET", url, headers: [["x-subscription-type", "v2"]], credential: { accessKeyId: "AKX", secretAccessKey: "SKX", securityToken: "TKX", projectId: "PX" }, date });
  ok(theirs.Authorization === mine.Authorization, "V11 signature == codearts signOfficeAceV11", { mine: mine.Authorization.slice(-20), theirs: theirs.Authorization.slice(-20) });
  const sdkUrl = "https://iam.example.com/v3/projects";
  const emptyHash = createHash("sha256").update("").digest("hex");
  const t2 = await _internal.signRequestHuawei("AKX", "SKX", "TKX", "GET", sdkUrl, "", undefined, date);
  const m2 = sign({ algorithm: "sdk", method: "GET", url: sdkUrl, headers: [["x-sdk-content-sha256", emptyHash]], credential: { accessKeyId: "AKX", secretAccessKey: "SKX", securityToken: "TKX" }, date });
  const sigOf = (s: string) => /Signature=([0-9a-f]+)/.exec(s)?.[1];
  ok(sigOf(t2.get("Authorization")) === sigOf(m2.Authorization), "SDK signature == codearts signRequestHuawei");
}

ok(host.providers().includes("officeace"), "officeace provider loaded");
const meta = host.providerMeta("officeace");
ok(meta.checkin && meta.usage && meta.methods.length === 2, "two sign-in methods + checkin/usage", { methods: meta.methods.map((m: any) => [m.label, m.prompts.map((p: any) => p.key)]) });

// ── browser sign-in: cloud polling, PKCE + DPoP, project lookup, auto-subscribe ──
let r: any = await host.startSignIn("officeace", 0, {});
const authUrl = new URL(r.url);
const inner = new URL(authUrl.searchParams.get("service")!);
st.challenge = inner.searchParams.get("code_challenge")!;
ok(authUrl.pathname === "/auth/authui/login.html" && inner.searchParams.get("state") === "state-1" && inner.searchParams.get("code_challenge_method") === "SHA-256" && /\/v1\/claw\/auth\/callback$/.test(inner.searchParams.get("redirect_uri")!), "authorize URL built", { url: r.url.slice(0, 90) });
r = await waitSignIn(r);
ok(r.status === "ok" && st.codePolls >= 3 && st.dpopOk === 1 && !st.sigFailures.length, "OAuth polled to completion (202 → code)", { status: r.status, error: r.error, polls: st.codePolls, sig: st.sigFailures });
const key = r.key;
const rec: any = (authFile.read() as any)[key];
const md = rec?.metadata ?? {};
ok(rec?.type === "api" && md.baseUrl === `${base}/gw/v2` && md.modelAppKey === "APPKEY" && md.projectId === "proj-sw2" && md.accessKeyId === "AK1" && md.dpopKeyPair?.private_key_jwk?.d && md.name === "hw_kay" && /^officeace-[0-9a-f]{12}$/.test(md.id), "stored both credential layers + identity", { name: md.name, id: md.id, baseUrl: md.baseUrl, projectId: md.projectId });
// make the refresh-token value something the fake STS can check
await authFile.change((all: any) => {
  all[key].metadata.refreshToken = "rt-1";
});
host.invalidateAccount(key);

const info = await host.providerInfo(key, true);
ok(Object.keys(info.models).join(",") === "glm-5.3,glm-5.2,deepseek-v4.1-flash" && info.models["glm-5.3"].limit.context === 200000, "models whitelisted (-zx merged, test model dropped)", Object.keys(info.models));

// ── usage ──
const usage: any = await host.usageOf(key);
const plan = usage.windows?.[0];
ok(!usage.error && plan?.limit === 500 && plan.amount === 100.5 && /剩 399 \/ 500/.test(plan.display) && usage.windows[1].balance === 3999 && usage.available === 4398, "usage: plan + bonus + search", usage);

// ── checkin: claimed (+1000), then done ──
const c1 = await host.checkinOf(key);
ok(c1.outcome === "claimed" && c1.credit === "1000 积分" && /每日签到 \+1000/.test(c1.message ?? ""), "checkin claims the daily bonus", c1);
const c2 = await host.checkinOf(key);
ok(c2.outcome === "done" && /已经结算过|已发放/.test(c2.message ?? "") && st.claimCalls === 2, "checkin again → done", c2);

// ── control-plane token expired → refresh (rotates the refresh token) and retry ──
st.rejectAk = "AK1";
const u2: any = await host.usageOf(key);
const after: any = (authFile.read() as any)[key].metadata;
ok(!u2.error && st.refreshes === 1 && after.accessKeyId === "AK2" && after.refreshToken === "rt-2" && after.dpopKeyPair?.private_key_jwk?.d, "expired AK → DPoP refresh, rotated token written back", { err: u2.error, ak: after.accessKeyId, rt: after.refreshToken });

// ── chat ──
const l = await host.loaderFor(key);
const res = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-5.3", stream: true, max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
const sse = await res.text();
const sent = st.chatBodies.at(-1);
const hdr = st.chatHeaders.at(-1);
ok(res.status === 200 && /你好/.test(sse) && sent.stream === true && sent.max_tokens === 1124 && sent.stream_options?.include_usage === true && hdr["chat-id"]?.length === 32 && hdr.lang === "en", "stream chat forwarded (budget +1024, include_usage, correlation headers)", { max_tokens: sent.max_tokens });
const res2 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-5.3", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }) });
const j2: any = await res2.json();
ok(res2.status === 200 && j2.object === "chat.completion" && j2.choices[0].message.content === "你好！" && j2.choices[0].message.reasoning_content === "想一想" && j2.usage.total_tokens === 8 && st.chatBodies.at(-1).stream === true && st.chatBodies.at(-1).max_tokens === 8, "non-stream request aggregated from forced stream", j2);
const big = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "big", messages: [] }) });
ok(big.status === 413, "81113 (HTTP 429) → 413, not a rate limit", await big.json());
const busy = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "busy", messages: [] }) });
ok(busy.status === 429, "81111 → 429 rate limited");

// ── paste path: gateway pair only → chat works, check-in ineligible ──
const bad: any = await waitSignIn(await host.startSignIn("officeace", 1, { baseUrl: `${base}/gw`, appKey: "APPKEY", appSecret: "WRONG" }));
ok(bad.status === "failed" && /拒绝/.test(bad.error), "paste with wrong secret rejected", bad);
const pasted: any = await waitSignIn(await host.startSignIn("officeace", 1, { baseUrl: `${base}/gw`, appKey: "APPKEY", appSecret: "APPSECRET" }));
ok(pasted.status === "ok", "paste gateway pair accepted", pasted);
const pk = pasted.key;
const c3 = await host.checkinOf(pk);
ok(c3.outcome === "ineligible" && /控制面/.test(c3.message ?? ""), "gateway-only account: checkin ineligible", c3);
const u3: any = await host.usageOf(pk);
ok(u3.error && /控制面/.test(u3.error), "gateway-only account: usage explains", u3.error);
const l2 = await host.loaderFor(pk);
const r3 = await l2.fetch(`${l2.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }] }) });
ok(r3.status === 200, "gateway-only account can chat");

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
