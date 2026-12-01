// Cloudflare Worker（0.7.5）：用你自己的域名访问网关，定时唤醒签到，宕机告警，备用后端切换，备份存储。
// 变量（Worker → 设置 → 变量）：
//   GW_URL         主后端地址，如 https://8080-xxxx.instabox.tech（末尾不要 /）
//   GW_URL_3       可选：常驻备机 c 地址（一直在线，如 http://主机:端口 或 Cloudflare Tunnel 的 https 主机名）。主机冷却 / 连不上时先切它
//   GW_C_KEY       可选（密钥类型）：与 c 的 GW_ACCESS_KEY 一致，Worker 访问 c 时放在 x-gw-access 头里
//   GW_URL_2       可选：备机 b 地址（会休眠）。主机和 c 都不通时再切过去
//   切换顺序：主机 a → c → b。主机被 InstaBox 强制冷却（KV cool 有效期内）时直接从 c 开始
//   GW_CRON_TOKEN  与服务器 .env 里的 GW_CRON_TOKEN 一致（密钥类型）
//   PROBE_MIN      可选：健康探测间隔（分钟，默认 20）。网关后台「定时探测与唤醒」保存后以后台设置为准（存在 KV 的 schedcfg）
// 绑定：KV 命名空间 BK（存备份、告警配置、宕机状态）
// 触发器 → Cron：*/5 * * * *（一个触发器，签到唤醒时刻在代码里判断）
const WAKE_UTC = ["00:30", "01:30", "02:05", "02:30", "03:30", "04:30", "11:05", "14:00"]; // 北京时间 08:30~12:30、10:05、19:05、22:00
const KEEP_BACKUPS = 7;

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname.startsWith("/__gw/")) return internal(req, env, u);
    return proxy(req, env, ctx, u);
  },
  async scheduled(e, env, ctx) {
    const d = new Date(e.scheduledTime);
    const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    const cfg = await schedCfg(env);
    if (cfg.wakeUTC.includes(hm)) ctx.waitUntil(wake(env));
    if (cfg.probeMin > 0 && (d.getUTCHours() * 60 + d.getUTCMinutes()) % cfg.probeMin === 0) ctx.waitUntil(probe(env, cfg));
  },
};

// 后台设置（KV schedcfg）优先；没有就用代码默认值
async function schedCfg(env) {
  let c = null;
  try { c = env.BK ? await env.BK.get("schedcfg", "json") : null; } catch {}
  const probeMin = c && Number.isFinite(Number(c.probeMin)) ? Number(c.probeMin) : Math.max(5, Number(env.PROBE_MIN || 20));
  return { wakeUTC: Array.isArray(c?.wakeUTC) ? c.wakeUTC : WAKE_UTC, probeMin: probeMin > 0 ? Math.max(5, probeMin) : 0, alert: c ? c.alert !== false : true, life: c ? c.life !== false : true };
}

const trim = (s) => (s || "").replace(/\/+$/, "");
// 顺序：主机 a、常驻备机 c、备机 b
const bases = (env) => [env.GW_URL, env.GW_URL_3, env.GW_URL_2].filter(Boolean).map(trim);
const isResident = (env, base) => !!env.GW_URL_3 && base === trim(env.GW_URL_3);
// 发给某台后端的额外请求头：c 带访问密钥；明文 http 的后端不发签到口令本身，改发 5 分钟有效的 HMAC 签名
async function cronHeaders(env, base) {
  const h = {};
  if (isResident(env, base) && env.GW_C_KEY) h["x-gw-access"] = env.GW_C_KEY;
  if (base.startsWith("https://")) h["x-cron-token"] = env.GW_CRON_TOKEN;
  else {
    const ts = String(Date.now());
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.GW_CRON_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode("cron:" + ts)));
    h["x-cron-sig"] = ts + "." + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return h;
}
// 主机在冷却期内：直接走备机（备机可能在休息，多等几次唤醒）
async function coolNow(env) {
  if (!env.BK) return false;
  const st = (await env.BK.get("cool", "json")) || {};
  return !!(st.until && st.until > Date.now());
}
async function order(env) {
  const b = bases(env);
  return b.length > 1 && (await coolNow(env)) ? b.slice(1) : b;
}
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
// InstaBox 唤醒中 / 网关没起来时返回的是 HTML 页面；网关自己的错误都是 JSON（不能重发，避免重复请求）
// 52x / 530：Cloudflare Tunnel 断开或 c 的网关正在重启
const notApp = (r) => ([502, 503, 504].includes(r.status) || (r.status >= 520 && r.status <= 530)) && !(r.headers.get("content-type") || "").includes("json");

async function proxy(req, env, ctx, u) {
  const h = new Headers(req.headers);
  h.delete("x-gw-access"); // 只由 Worker 自己加
  h.set("x-gw-public-host", u.host);
  h.delete("host");
  const body = ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer();
  const init = { method: req.method, headers: h, body, redirect: "manual" };
  let last;
  const all = bases(env);
  const list = await order(env);
  for (const base of list) {
    const primary = base === all[0];
    const resident = isResident(env, base);
    // 主机 / 备机 b（InstaBox，可能在唤醒）：最多 4 次，每次间隔 5 秒；常驻备机 c：2 次，间隔 2 秒
    const tries = resident ? 2 : 4;
    let cooled = false;
    let opt = init;
    if (resident && env.GW_C_KEY) {
      const h2 = new Headers(h);
      h2.set("x-gw-access", env.GW_C_KEY);
      opt = { ...init, headers: h2 };
    }
    for (let i = 0; i < tries; i++) {
      try {
        const r = await fetch(base + u.pathname + u.search, opt);
        if (primary && (await cooling(env, r))) {
          cooled = true;
          break; // 切到下一台
        }
        if (!notApp(r)) return r;
        last = r;
      } catch (e) {
        last = new Response(JSON.stringify({ error: { message: (primary ? "网关" : resident ? "常驻备机" : "备机") + "连接失败：" + (e?.message || e), type: "gateway_unreachable" } }), { status: 502, headers: { "content-type": "application/json" } });
      }
      if (i < tries - 1) await sleep(resident ? 2000 : 5000);
    }
    if (cooled && list.length === 1) return coolResp(env);
  }
  ctx.waitUntil(markDown(env, `访问 ${u.pathname} 失败（HTTP ${last?.status}）`));
  return last;
}

async function coolResp(env) {
  const st = (env.BK && (await env.BK.get("cool", "json"))) || {};
  return new Response(JSON.stringify({ error: { message: `网关正在休息（InstaBox 免费版强制冷却），预计 ${st.until ? hk(st.until) : "稍后"}（北京时间）恢复`, type: "gateway_cooldown" } }), { status: 503, headers: { "content-type": "application/json", "retry-after": String(Math.max(30, Math.round(((st.until || Date.now()) - Date.now()) / 1000))) } });
}

// 签到唤醒：按 a → c → b 的顺序找一台接 /cron/checkin。只有一台会接到（接到就返回），
// 备机代签前会先确认数据与主机同步（没同步好返回 503 JSON，这里 15 秒后重试），所以同一天不会重复签到
async function wake(env) {
  const all = bases(env);
  for (const base of await order(env)) {
    const primary = base === all[0];
    for (let i = 0; i < 5; i++) {
      try {
        const r = await fetch(base + "/cron/checkin", { headers: await cronHeaders(env, base) });
        if (primary && (await cooling(env, r))) break; // 主机冷却：换下一台
        if (r.status < 500 && r.status !== 409) return; // 202 已开始 / 200 / 403 等：这一台已处理
      } catch {}
      if (i < 4) await sleep(15000);
    }
  }
}

// ---- InstaBox 强制冷却：立刻提醒一次，带恢复时间 ----
async function cooling(env, r) {
  if (r.status !== 409 || !(r.headers.get("content-type") || "").includes("json")) return false;
  let b = null;
  try { b = await r.clone().json(); } catch {}
  if (b?.error?.code !== "machine_cooldown") return false;
  if (!env.BK) return true;
  const until = Date.now() + (Number(b.error.retryAfterSeconds) || 600) * 1000;
  const st = (await env.BK.get("cool", "json")) || {};
  if (!st.until || st.until < Date.now()) {
    await env.BK.put("cool", JSON.stringify({ since: Date.now(), until }));
    const cfg = await schedCfg(env);
    if (cfg.life) await qq(env, `【网关休息】InstaBox 免费版连续运行太久，被强制冷却\n开始：${hk(Date.now())}\n预计恢复：${hk(until)}\n${env.GW_URL_3 || env.GW_URL_2 ? "期间自动切到备机，数据已同步" : "期间网关无法访问"}`);
  }
  return true;
}

// ---- 健康探测与告警 ----
async function probe(env, cfg) {
  let ok = false;
  for (let i = 0; i < 4 && !ok; i++) {
    try {
      const r = await fetch(env.GW_URL.replace(/\/+$/, "") + "/healthz", { signal: AbortSignal.timeout(20000) });
      if (await cooling(env, r)) return; // 冷却期间不算宕机
      ok = r.ok && (await r.text()).includes('"ok":true');
    } catch {}
    if (!ok && i < 3) await sleep(8000);
  }
  if (ok) await markUp(env);
  else await markDown(env, "健康检查 /healthz 连续失败", cfg);
}
async function markDown(env, why, cfg) {
  cfg = cfg || (await schedCfg(env));
  if (!env.BK) return;
  const st = (await env.BK.get("health", "json")) || {};
  const now = Date.now();
  if (!st.down_since) st.down_since = now;
  st.fails = (st.fails || 0) + 1;
  st.why = why;
  // 每次探测内部已重试 4 次（约 1.5 分钟）；探测间隔 ≥15 分钟时失败 1 次就告警，否则连续 2 次。之后每 6 小时最多提醒一次
  const need = !cfg.probeMin || cfg.probeMin >= 15 ? 1 : 2;
  if (cfg.alert && st.fails >= need && (!st.alerted || now - st.alerted > 6 * 3600_000)) {
    st.alerted = now;
    await qq(env, `【网关告警】网关无法访问\n开始时间：${hk(st.down_since)}\n原因：${why}${env.GW_URL_3 || env.GW_URL_2 ? "\n已自动切到备用后端" : "\n还没有配置备用后端"}`);
  }
  await env.BK.put("health", JSON.stringify(st));
}
async function markUp(env) {
  if (!env.BK) return;
  const st = (await env.BK.get("health", "json")) || {};
  if (!st.down_since) return;
  if (st.alerted) await qq(env, `【网关恢复】网关已恢复访问\n中断时长：约 ${Math.max(1, Math.round((Date.now() - st.down_since) / 60000))} 分钟`);
  await env.BK.put("health", JSON.stringify({ last_ok: Date.now() }));
}
const hk = (t) => new Date(t + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ");

async function qq(env, text) {
  const c = (await env.BK.get("alertcfg", "json")) || {};
  if (!c.appId || !c.secret || !c.openid) return;
  try {
    const t = await (await fetch("https://bots.qq.com/app/getAppAccessToken", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appId: String(c.appId), clientSecret: c.secret }) })).json();
    if (!t.access_token) return;
    const base = c.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
    for (const extra of [{}, { is_wakeup: true }]) {
      const r = await fetch(`${base}/v2/users/${c.openid}/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: `QQBot ${t.access_token}` }, body: JSON.stringify({ content: text, msg_type: 0, msg_seq: Math.floor(Math.random() * 1e6) + 1, ...extra }) });
      if (r.ok) return;
    }
  } catch {}
}

// ---- 网关内部接口：备份存取、告警配置 ----
async function internal(req, env, u) {
  const H = { "content-type": "application/json", "x-gw-worker": "1" };
  const j = (v, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
  if (!env.GW_CRON_TOKEN || req.headers.get("x-cron-token") !== env.GW_CRON_TOKEN) return j({ error: "forbidden" }, 403);
  if (!env.BK) return j({ error: "Worker 没有绑定 KV 命名空间 BK" }, 500);
  const name = u.searchParams.get("name") || "";
  if (u.pathname === "/__gw/backup") {
    if (req.method === "PUT") {
      if (!/^[\w\-.\u4e00-\u9fa5]+$/.test(name)) return j({ error: "bad name" }, 400);
      const buf = await req.arrayBuffer();
      await env.BK.put("bk:" + name, buf, { metadata: { size: buf.byteLength, at: Date.now() } });
      const all = (await env.BK.list({ prefix: "bk:" })).keys.map((k) => k.name).sort();
      for (const k of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) await env.BK.delete(k);
      return j({ ok: true });
    }
    if (name) {
      const v = await env.BK.get("bk:" + name, "arrayBuffer");
      return v ? new Response(v, { headers: { "content-type": "application/octet-stream", "x-gw-worker": "1" } }) : j({ error: "not found" }, 404);
    }
    const list = (await env.BK.list({ prefix: "bk:" })).keys.map((k) => ({ name: k.name.slice(3), size: k.metadata?.size, at: k.metadata?.at })).sort((a, b) => (a.name < b.name ? 1 : -1));
    return j(list);
  }
  if (u.pathname === "/__gw/alertcfg" && req.method === "PUT") {
    await env.BK.put("alertcfg", await req.text());
    return j({ ok: true });
  }
  if (u.pathname === "/__gw/schedcfg") {
    if (req.method === "PUT") {
      const b = await req.json().catch(() => null);
      if (!b || !Array.isArray(b.wakeUTC) || !b.wakeUTC.every((t) => /^([01]\d|2[0-3]):[0-5][05]$/.test(t))) return j({ error: "bad cfg" }, 400);
      await env.BK.put("schedcfg", JSON.stringify({ wakeUTC: b.wakeUTC, probeMin: Number(b.probeMin) || 0, alert: b.alert !== false, life: b.life !== false, at: Date.now() }));
      return j({ ok: true });
    }
    return j({ ...(await schedCfg(env)), saved: (await env.BK.get("schedcfg", "json"))?.at || null });
  }
  // 主备同步快照：只保留最新一份
  if (u.pathname === "/__gw/live") {
    if (req.method === "PUT") {
      const buf = await req.arrayBuffer();
      const meta = { node: ["b", "c"].includes(u.searchParams.get("node")) ? u.searchParams.get("node") : "a", at: Number(u.searchParams.get("at")) || Date.now(), hash: u.searchParams.get("hash") || "", size: buf.byteLength };
      const cur = (await env.BK.getWithMetadata("live", "stream"));
      if (cur?.metadata?.at && cur.metadata.at > meta.at) return j({ error: "stale", have: cur.metadata }, 409);
      await env.BK.put("live", buf, { metadata: meta });
      return j({ ok: true });
    }
    const v = await env.BK.getWithMetadata("live", "arrayBuffer");
    if (u.searchParams.get("meta")) return j(v?.metadata || {});
    return v?.value ? new Response(v.value, { headers: { "content-type": "application/octet-stream", "x-gw-worker": "1" } }) : j({ error: "not found" }, 404);
  }
  // 主机发布给备机的代码包
  if (u.pathname === "/__gw/code") {
    if (req.method === "PUT") {
      const buf = await req.arrayBuffer();
      await env.BK.put("code", buf, { metadata: { ver: u.searchParams.get("ver") || "", commit: u.searchParams.get("commit") || "", at: Date.now(), size: buf.byteLength } });
      return j({ ok: true });
    }
    const v = await env.BK.getWithMetadata("code", "arrayBuffer");
    if (u.searchParams.get("meta")) return j(v?.metadata || {});
    return v?.value ? new Response(v.value, { headers: { "content-type": "application/octet-stream", "x-gw-worker": "1" } }) : j({ error: "not found" }, 404);
  }
  if (u.pathname === "/__gw/health") return j((await env.BK.get("health", "json")) || {});
  return j({ error: "not found" }, 404);
}
