// Mock test: run from gateway/ with  NO_PROXY=localhost,127.0.0.1 bun run plugins/doubao-work/test-host.ts
// Loads ONLY this plugin through src/host.ts (temp plugins.json), drives it against a local fake www.doubao.com.
// Covers the a2p 3055f41..15b55a3 changes: control-path identity (local_web / 2.34.12 / tea_uuid / referer),
// /alice/basic/launch, landing/checkin daily sign-in, 710010702 handling, quota/summary, reasoning levels,
// CHUNK_DELTA block ownership, end_type=3, commerce restriction → 403.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.GW_DATA ??= mkdtempSync(join(tmpdir(), "doubao-gw-"));

const st = {
  checked: false,
  checkinMode: "ok" as "ok" | "syserr",
  checkinBodies: [] as any[],
  checkinCalls: 0,
  controlQueries: [] as string[],
  ugReferer: "",
  ugUA: "",
  chatBodies: [] as any[],
  chatMode: "ok" as "ok" | "restricted",
  basicLaunch: true,
};
const seen: string[] = [];
const j = (o: any, status = 200) => Response.json(o, { status });
const ev = (e: string, o: any) => `event: ${e}\ndata: ${JSON.stringify(o)}\n\n`;
const GROUP = "pc_incentive_task_mvp_v3";

const detail = () => ({
  code: 0,
  data: {
    campaign_code: GROUP,
    tasks: [
      { campaign_code: "daily-1", title: "每日签到", task_kind: "daily_signin", daily_checkin: { checked_in_today: st.checked, continuous_days: st.checked ? 5 : 4, reward: { reward_amount: 30 } } },
    ],
  },
});

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (!(req.headers.get("cookie") ?? "").includes("sessionid=GOOD")) return j({ code: 710012001, message: "not logged in" }, 401);
    const control = u.pathname === "/alice/basic/launch" || u.pathname === "/alice/user/launch" || u.pathname.startsWith("/alice/commerce/") || u.pathname.startsWith("/alice/ug/");
    if (control) st.controlQueries.push(u.search);
    if (u.pathname.startsWith("/alice/ug/")) {
      st.ugReferer = req.headers.get("referer") ?? "";
      st.ugUA = req.headers.get("user-agent") ?? "";
    }
    switch (u.pathname) {
      case "/passport/account/info/v2/":
        return j({ message: "success", data: { user_id_str: "9001", name: "豆包用户" } });
      case "/alice/basic/launch":
        if (!st.basicLaunch) return j({}, 404);
        return j({ code: 0, data: { ug_campaign_info: { campaign_group_code: GROUP } } });
      case "/alice/user/launch":
        return j({ code: 0, data: { assistant_bot_id: "bot-1", ug_campaign_info: { campaign_group_code: GROUP } } });
      case "/alice/ug/campaign/v3/detail/":
        return j(detail());
      case "/alice/ug/campaign/landing/checkin": {
        st.checkinCalls++;
        const b = await req.json();
        st.checkinBodies.push(b);
        if (st.checkinMode === "syserr") return j({ code: 710010702, message: "system error" });
        const replay = st.checked;
        st.checked = true;
        return j({ code: 0, data: { checked_in: true, idempotent: replay, reward_amount: 30 } });
      }
      case "/alice/ug/campaign/item/reward/claim/":
        return j({ code: 0, data: { task_status: 3 } });
      case "/alice/commerce/sale/subscription/quota/summary/":
        return j({
          code: 0,
          data: {
            member_info: { hasActiveSubscription: true },
            window_limit_section: { window_limit_groups: [{ feature_group_name: "通用", window_limits: [{ window_type: 1, total_amount: 100, used_amount: 25, end_time: 1900000000 }] }] },
            incentive_quota_section: { window_limit_groups: [{ window_limits: [{ window_type: 3, total_amount: 50, used_amount: 10 }] }] },
          },
        });
      case "/alice/commerce/sale/subscription/overview/":
        return j({ code: 0, data: { membership_display_name: "豆包会员" } });
      case "/alice/slot/action_bar_v3/brief_list":
        return j({
          code: 0,
          data: {
            entry_list: [
              {
                active_switch_conf: {
                  use_menu_conf_v2: true,
                  menu_conf_v2: {
                    default_select_mode_map: { office: { mode_id: "7" } },
                    mode_list: { item_list: [{ mode_id: "7", name: "办公", agent_mode: 2, default_conversation_mode: "office_chat" }] },
                    model_list: {
                      item_list: [
                        {
                          model_item_key: "seed-pro",
                          name: "Seed Pro",
                          model_extra_params: { total_window_size: 200000 },
                          reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 8 }, { level: 5 }] },
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        });
      case "/chat/completion": {
        const b = await req.json();
        st.chatBodies.push(b);
        const body =
          st.chatMode === "restricted"
            ? ev("STREAM_MSG_NOTIFY", { content: { content_block: [{ block_id: "b1", block_type: 10000, content: { text_block: { text: "升级会员后可用" } } }] } }) +
              ev("STREAM_CHUNK", { patch_op: [{ patch_object: 50, patch_value: { ext: { not_in_chat_context: "commerce_intake_block", inner_paywall_cta_param: JSON.stringify({ snapshot: { user_tier: "free", is_free: false, remaining_free_quota: false } }) } } }] }) +
              ev("SSE_REPLY_END", { end_type: 3 })
            : ev("STREAM_MSG_NOTIFY", { content: { content_block: [{ block_id: "t1", block_type: 10040, content: { thinking_block: { text: "想" } } }] } }) +
              ev("STREAM_MSG_NOTIFY", { content: { content_block: [{ block_id: "b1", block_type: 10000, content: { text_block: { text: "你" } } }] } }) +
              ev("CHUNK_DELTA", { text: "好" }) +
              ev("SSE_REPLY_END", { end_type: 1 }) +
              ev("CHUNK_DELTA", { text: "！" }) +
              ev("SSE_REPLY_END", { end_type: 3 });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
    }
    return j({}, 404);
  },
});
const base = `http://127.0.0.1:${server.port}`;
process.env.DOUBAO_WORK_BASE = base;

const pluginsFile = join(process.env.GW_DATA!, "plugins.test.json");
writeFileSync(pluginsFile, JSON.stringify({ plugins: [{ dir: "./plugins/doubao-work", only: ["doubao-work"] }] }));
const host = await import("../../src/host.ts");
await host.loadPlugins(pluginsFile);

let fails = 0;
const ok = (cond: any, label: string, extra?: any) => {
  console.log(cond ? "PASS" : "FAIL", label, extra !== undefined ? JSON.stringify(extra) : "");
  if (!cond) fails++;
};
async function signIn(inputs: Record<string, string>) {
  const r: any = await host.startSignIn("doubao-work", 0, inputs);
  if (r.status !== "waiting") return r;
  for (let i = 0; i < 50; i++) {
    const s: any = host.signInStatus(r.id);
    if (s.status !== "waiting") return s;
    await Bun.sleep(20);
  }
  return host.signInStatus(r.id);
}

ok(host.providers().includes("doubao-work"), "doubao-work provider loaded");
const bad: any = await signIn({ cookie: "sessionid=BAD" });
ok(bad.status === "failed", "bad cookie rejected", bad);
const good: any = await signIn({ cookie: "sessionid=GOOD; sessionid_ss=GOOD", device: `${base}/alice/x?device_id=7123456789&tea_uuid=tea42&web_tab_id=tab9&fp=verify_abc` });
ok(good.status === "ok", "good cookie accepted", good);
const key = good.key;

// usage: quota/summary first, plan from overview
const usage: any = await host.usageOf(key);
ok(!usage.error && usage.windows.length === 2 && /剩余 75 \/ 100 额度/.test(usage.windows[0].display) && usage.plan === "豆包会员", "usage from quota/summary", usage);
const q = st.controlQueries.at(-1) ?? "";
ok(/runtime=local_web/.test(q) && /pc_version=2\.34\.12/.test(q) && /tea_uuid=tea42/.test(q) && /web_tab_id=tab9/.test(q) && /fp=verify_abc/.test(q), "control path identity (local_web, 2.34.12, tea_uuid, fp)", q);

// check-in: landing/checkin with {scene}, then idempotent done
const c1: any = await host.checkinOf(key);
ok(c1.outcome === "claimed" && st.checkinBodies.at(-1)?.scene === GROUP && /30 额度/.test(c1.credit ?? ""), "daily check-in via landing/checkin", { c1, body: st.checkinBodies.at(-1) });
ok(st.ugReferer.endsWith("/pc/agent-explore") && /SamanthaDoubaoWork\/2\.34\.12/.test(st.ugUA), "ug referer + client UA", { ref: st.ugReferer, ua: st.ugUA });
const c2: any = await host.checkinOf(key);
ok(c2.outcome === "done" && st.checkinCalls === 1, "already checked → done, no second submit", c2);

// 710010702: reconcile says still not checked → clear + explicit error
st.checked = false;
st.checkinMode = "syserr";
const c3: any = await host.checkinOf(key);
ok(c3.outcome === "failed" && /710010702/.test(c3.message ?? ""), "710010702 → confirmed not signed, clear error", c3);
st.checkinMode = "ok";
st.basicLaunch = false; // old launch fallback
const c4: any = await host.checkinOf(key);
ok(c4.outcome === "claimed", "retry after 710010702 + /alice/user/launch fallback", c4);

// models: reasoning levels, total_window_size, office default mode
const info: any = await host.providerInfo(key, true);
const m = info.models["seed-pro"];
ok(m && m.limit.context === 200000 && JSON.stringify(m.reasoningEffortLevels) === '["low","medium","high"]', "catalog reasoning levels + context", m);

// chat: default effort 5, medium→8, conversation_mode, thinking block, CHUNK_DELTA ownership, end_type=3
const l = await host.loaderFor(key);
const r1 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "seed-pro", messages: [{ role: "user", content: "hi" }] }) });
const j1: any = await r1.json();
const p1 = st.chatBodies.at(-1);
ok(r1.status === 200 && j1.choices[0].message.content === "你好！" && j1.choices[0].message.reasoning_content === "想", "non-stream chat: thinking + chunk delta + end_type", j1);
ok(p1.option.model_config.reasoning_effort === 5 && p1.option.aggregate_params.conversation_mode === "office_chat" && typeof p1.ext.conversation_init_option === "string", "payload: default effort, conversation_mode, ext.conversation_init_option", p1.option);
await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "seed-pro", reasoning_effort: "medium", messages: [{ role: "user", content: "hi" }] }) }).then((r) => r.text());
ok(st.chatBodies.at(-1).option.model_config.reasoning_effort === 8, "medium → 8 when catalog only has 8");
const r2 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "seed-pro", reasoning_effort: "max", messages: [{ role: "user", content: "hi" }] }) });
ok(r2.status === 400, "unsupported effort rejected", r2.status);

// restriction → 403 (not treated as an answer)
st.chatMode = "restricted";
const r3 = await l.fetch(`${l.baseURL}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "seed-pro", messages: [{ role: "user", content: "hi" }] }) });
const j3: any = await r3.json();
ok(r3.status === 403 && j3.error.code === "doubaowork_subscription_required", "commerce restriction → 403", j3);

console.log(fails ? `${fails} FAILED` : "ALL PASS");
console.log("requests:", seen.length);
server.stop(true);
process.exit(fails ? 1 : 0);
