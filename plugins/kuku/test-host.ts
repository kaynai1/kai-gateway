// Mock test: run from gateway/ with  NO_PROXY=localhost,127.0.0.1 bun run plugins/kuku/test-host.ts
// Loads ONLY this plugin through src/host.ts (a temp plugins.json, the real one
// is untouched), then drives it against a local fake kuku.baidu.com + passport.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.GW_DATA ??= mkdtempSync(join(tmpdir(), "kuku-gw-"));

const BDUSS = "GOODBDUSS-0123456789abcdef";
const PTOKEN = "ptoken0123456789abcdef";
const BIZ = "BIZSTOKEN-genflowpro";
const KEY = "34868b316de55815273b2616954b0286";
const TOK = "abcdef0123456789".repeat(4);
const st = {
  jsMode: "api" as "api" | "null",
  signed: false, // 30-day signed today
  activity: true, // 30-day activity configured
  freeClaimed: false,
  sseMode: "ok" as "ok" | "error",
  sendmsgBodies: [] as any[],
  exchanges: 0,
  signinQuery: "",
};
const seen: string[] = [];
const j = (o: any, status = 200) => Response.json(o, { status });

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/passport/auth") {
      st.exchanges++;
      const body = await req.text();
      const m = /^(appid=1&bduss=([^&]+)&ptoken=([^&]+)&return_type=1&tpl=genflowpro&tpl_list=genflowpro\|netdisk)&sig=([0-9a-f]{32})$/.exec(body);
      if (!m || req.headers.get("user-agent")?.startsWith("genflow;") !== true) return j({ errno: 110003, errmsg: "bad sig" });
      const want = createHash("md5").update(`${m[1]}&sign_key=${KEY}`).digest("hex");
      if (want !== m[4] || m[2] !== BDUSS || m[3] !== PTOKEN) return j({ errno: 110003, errmsg: "bad sig" });
      return j({ errno: 0, stoken_list: { genflowpro: BIZ } });
    }
    const cookie = req.headers.get("cookie") ?? "";
    if (!cookie.includes("gfprotpl=genflowpro")) return j({ errno: -1 }, 400);
    if (!cookie.includes(`BDUSS=${BDUSS}`)) {
      if (u.pathname.includes("userreport")) return j({ errno: -6, show_msg: "未登录" });
      return j({}, 401);
    }
    const biz = cookie.includes(`STOKEN=${BIZ}`);
    const q = u.searchParams;
    switch (u.pathname) {
      case "/api/genflowpro/common/userreport":
        if (!biz) return j({ errno: -6, show_msg: "未登录" });
        return j({ errno: 0, data: { bdstoken: "bdtok", uinfo: "uinf", uk: 4242 } });
      case "/wenchain/genflowpro/model/list":
        if (q.get("bdstoken") !== "bdtok") return j({ status: { code: -6, msg: "no token" } });
        return j({ status: { code: 0, msg: "ok" }, data: { model_list: [{ model_name: "auto" }, { model_name: "glm-5.3" }, { model_name: "ernie-5.1", sub: { modelName: "ernie-x" } }] } });
      case "/bizapi/gfpro/getgfvipremain":
        return j({ status: { code: 0, msg: "success" }, data: { uname: "库库用户", list: [{ assetName: "duration", totalPoint: "5" }, { assetName: "token", totalPoint: "1100" }] } });
      case "/wenchain/genflowpro/sendmsg": {
        const b = await req.json();
        st.sendmsgBodies.push(b);
        if (q.get("uk") !== "4242") return j({ status: { code: 1, msg: "bad uk" } });
        return j({ status: { code: 0 }, data: { session_id: "sess-1", reply_id: "rep-1" } });
      }
      case "/wenchain/genflow/idallochstr":
        return j({ status: { code: 0 } });
      case "/api/genflowpro/workspace/sessionswitch":
        return j({}, 500); // tolerated
      case "/wenchain/genflowpro/sse/getchatcontent": {
        const b = await req.json();
        if (b.session_id !== "sess-1") return j({}, 400);
        const ev = (o: any) => `data: ${JSON.stringify(o)}\n\n`;
        const body =
          st.sseMode === "error"
            ? ev({ type: "ERROR", data: { message: "上游繁忙" } })
            : ev({ type: "OTHER", data: {} }) + ev({ type: "TEXT_BLOCK_DELTA", data: { delta: "你好" } }) + ev({ type: "TEXT_BLOCK_DELTA", data: { delta: "，世界" } }) + ev({ type: "REPLY_END", data: {} });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      case "/act/api/conf":
        if (!st.activity) return j({ errno: 0, data: [] });
        return j({ errno: 0, data: [{ conf_value: { activityTid: 777, signPoint: "10" } }] });
      case "/act/v2/kukuai30/homepage":
        if (q.get("tid") !== "777") return j({ errno: 151004 });
        if (req.headers.get("referer") !== "https://kuku.baidu.com/operation/activitys/kukuPcSignAct/main") return j({ errno: 8001 });
        return j({ errno: 0, data: { signed_today: st.signed, continuous_days: st.signed ? 4 : 3, total_days: 9 } });
      case "/operation/activitys/api/getJsToken":
        if (st.jsMode === "null") return j({ errno: 0, data: { jsToken: null } });
        return j({ errno: 0, data: { jsToken: encodeURIComponent(`function fn(a){return a};fn("${TOK}")`) } });
      case "/operation/activitys/kukuPcSignAct/main":
        return new Response(`<html><script src="x.js"></script><script>var x=1;function gt(a){window.jsToken=a;jsToken = a;gt("${TOK}");</script></html>`, { headers: { "content-type": "text/html" } });
      case "/act/v2/kukuai30/signin":
        st.signinQuery = u.search;
        if (q.get("jsToken") !== TOK) return j({ errno: 8002, show_msg: "token" });
        if (q.get("aid") !== "15459") return j({ errno: 8001, show_msg: "aid" });
        if (st.signed) return j({ errno: 10152 });
        st.signed = true;
        return j({ errno: 0, data: { continuous: 4, signed_today: true, total_days: 10 } });
      case "/api/genflowpro/freepoint/homenew":
        if (!biz) return j({ errno: -6, show_msg: "未登录" });
        return j({ errno: 0, data: { activities: [{ activity_key: "a", tabs: [] }] } });
      case "/api/genflowpro/freepoint/taskComplete": {
        const form = await req.text();
        const t = /task_type=(\w+)/.exec(form)?.[1];
        if (st.freeClaimed) return j({ errno: 0, data: { complete_status: "SUCCESS", reward_point: 0 } });
        if (t === "CHAT") st.freeClaimed = true;
        return j({ errno: 0, data: { complete_status: "SUCCESS", reward_point: t === "LOGIN" ? 20 : 50 } });
      }
    }
    return j({}, 404);
  },
});
const base = `http://127.0.0.1:${server.port}`;
process.env.KUKU_BASE_URL = base;
process.env.KUKU_PASSPORT_AUTH_URL = `${base}/passport/auth`;

const pluginsFile = join(process.env.GW_DATA!, "plugins.test.json");
writeFileSync(pluginsFile, JSON.stringify({ plugins: [{ dir: "./plugins/kuku", only: ["kuku"] }] }));
const host = await import("../../src/host.ts");
await host.loadPlugins(pluginsFile);

let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra) : "");
  if (!cond) fails++;
};
async function signIn(inputs: Record<string, string>) {
  const r: any = await host.startSignIn("kuku", 0, inputs);
  if (r.status !== "waiting") return r;
  for (let i = 0; i < 50; i++) {
    const s: any = host.signInStatus(r.id);
    if (s.status !== "waiting") return s;
    await Bun.sleep(20);
  }
  return host.signInStatus(r.id);
}

ok(host.providers().includes("kuku"), "kuku provider loaded");
const meta = host.providerMeta("kuku");
ok(meta.checkin && meta.usage && meta.methods.length === 1, "checkin + usage hooks, one paste method", { name: meta.name, methods: meta.methods.map((m: any) => [m.label, m.prompts.map((p: any) => p.key)]) });

const noBduss: any = await signIn({ cookie: "STOKEN=abc; BAIDUID=x" });
ok(noBduss.status === "failed" && /BDUSS/.test(noBduss.error), "cookie without BDUSS rejected", noBduss);
const badBduss: any = await signIn({ cookie: "BDUSS=WRONGBDUSS-999999; STOKEN=s" });
ok(badBduss.status === "failed" && /errno=-6/.test(badBduss.error), "invalid BDUSS rejected by userreport", badBduss);

// pasted as Cookie-editor JSON with a passport-level STOKEN + PTOKEN → exchange → userreport OK
const editorJson = JSON.stringify([
  { name: "BDUSS", value: BDUSS },
  { name: "STOKEN", value: "passport-level" },
  { name: "BAIDUID", value: "bid:FG=1" },
  { name: "PTOKEN", value: PTOKEN },
]);
const good: any = await signIn({ cookie: editorJson });
ok(good.status === "ok" && st.exchanges >= 1, "good cookie (JSON) accepted after STOKEN exchange", good);
const key = good.key;
const { authFile } = await import("../../src/store.ts");
const saved: any = (authFile.read() as any)[key];
ok(saved?.type === "api" && saved.key.includes(`STOKEN=${BIZ}`) && saved.metadata.uid === "4242" && saved.metadata.name === "库库用户", "stored cookie carries business STOKEN + uid", { key: saved?.key, metadata: saved?.metadata });

const info = await host.providerInfo(key, true);
ok(Object.keys(info.models).sort().join(",") === "auto,ernie-5.1,ernie-x,glm-5.3", "remote model list", Object.keys(info.models));

const usage: any = await host.usageOf(key);
ok(!usage?.error && usage.windows[0]?.balance === 1100 && usage.windows[0].display === "1100 积分", "usage = token totalPoint", usage);

// 30-day sign-in: claimed, then already-done
const c1 = await host.checkinOf(key);
ok(c1.outcome === "claimed" && c1.credit === "10 积分" && c1.streak === 4 && /连续 4 天/.test(c1.message ?? ""), "30-day check-in claimed", c1);
ok(/aid=15459/.test(st.signinQuery) && st.signinQuery.includes(`jsToken=${TOK}`), "signin sent jsToken + aid", st.signinQuery);
const c2 = await host.checkinOf(key);
ok(c2.outcome === "done" && /今日已签到/.test(c2.message ?? ""), "30-day check-in already done", c2);
ok(/累计 10 天/.test(c1.message ?? ""), "total_days taken from signin response", c1.message);
// jsToken null → read the same token from the activity page inline script (not executed)
st.signed = false;
st.jsMode = "null";
st.signinQuery = "";
const c2b = await host.checkinOf(key);
ok(c2b.outcome === "claimed" && st.signinQuery.includes(`jsToken=${TOK}`), "jsToken null → activity page fallback", { c2b, q: st.signinQuery });
st.jsMode = "api";
// activity gone → freepoint fallback
st.activity = false;
const c3 = await host.checkinOf(key);
ok(c3.outcome === "claimed" && c3.credit === "70 积分" && /每日登录\+20/.test(c3.message ?? ""), "fallback freepoint tasks claimed", c3);
const c4 = await host.checkinOf(key);
ok(c4.outcome === "done" && /已领过/.test(c4.message ?? ""), "fallback freepoint already done", c4);

// chat (stream): history flattened, unknown model → auto, OpenAI chunks out
const l = await host.loaderFor(key);
const res = await l.fetch(`${l.baseURL}/chat/completions`, {
  method: "POST",
  body: JSON.stringify({ model: "no-such-model", stream: true, messages: [{ role: "system", content: "简短回答" }, { role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: [{ type: "text", text: "再见" }] }] }),
});
const sse = await res.text();
const chunks = sse.split("\n\n").filter((x) => x.startsWith("data: ") && !x.includes("[DONE]")).map((x) => JSON.parse(x.slice(6)));
const text = chunks.map((c: any) => c.choices?.[0]?.delta?.content ?? "").join("");
ok(res.status === 200 && text === "你好，世界" && sse.trim().endsWith("data: [DONE]") && chunks.at(-1).choices[0].finish_reason === "stop", "stream chat → OpenAI chunks", { status: res.status, text });
const sent = st.sendmsgBodies.at(-1);
ok(sent?.data?.model_name === "auto" && sent.data.text === "[系统指令] 简短回答\n\nhi\n\n[助手之前的回复] hello\n\n再见", "prompt flattened + unknown model → auto", sent?.data?.text);
ok(JSON.parse(sent.data.client_added).uk === "4242", "client_added carries the session triple");

// chat (non-stream) with a known model
const res2 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }] }) });
const j2: any = await res2.json();
ok(res2.status === 200 && j2.choices[0].message.content === "你好，世界" && st.sendmsgBodies.at(-1).data.model_name === "glm-5.3", "non-stream chat aggregated", j2);

// upstream ERROR before any text → error status (so the gateway can fail over)
st.sseMode = "error";
const res3 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] }) });
const j3: any = await res3.json();
ok(res3.status === 502 && /上游繁忙/.test(j3.error.message), "upstream ERROR → 502", j3);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
