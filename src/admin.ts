// 后台 API（/api/*）与静态页面
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { allChannels, channel, db, getSetting, setSetting } from "./db";
import { capabilities, declaredAtOnce, finishSignIn, providerMeta, providers, removeAccount, setPluginOption, signInState, signInStatus, startSignIn, submitCallback, usageOf, providerInfo } from "./host";
import { clearExhausted, noteUsage } from "./quota";
import { OUTCOME_ZH } from "./i18n";
import { publicNotify, updateNotify, sendTo, CHANNELS, CHAN_ZH, notifyCfg, saveNotify } from "./notify";
import { catalog, json, testChannel } from "./relay";
import { chInfo, dropCustomCache, fetchModels, isCustom, publicChannel, saveCustom } from "./custom";
import { wakes, beijingDay, forecastText, lastCheckin, nextRun, refreshUsages, runCheckins, schedule, usageRefreshing } from "./scheduler";
import { atOnceOf, guardCfg, guardState, proxyChanged, uncool, validProxy } from "./guard";
import { runWbTasks, tasksRunning, wbChannels } from "./wbtasks";
import { extraChannels, extraTasksRunning, runExtraTasks } from "./extratasks";
import { alerts, logLogin, loginLog, twoFADisable, twoFAEnable, twoFAEnabled, twoFASetup, updatesInfo, verifyTotp } from "./extras";

import * as plus from "./plus";
import { chatCompletions, type Token } from "./relay";

const STATIC = join(import.meta.dir, "..", "public");
const SESSION_MS = 7 * 24 * 3600 * 1000;
const STARTED = Date.now();
export const VERSION = "0.7.6";

// ---- 管理员 ----
export async function seedAdmin() {
  const row = db.query("SELECT id FROM admin WHERE id = 1").get();
  if (row) return;
  const pw = process.env.GW_ADMIN_PASSWORD || randomBytes(9).toString("base64url");
  const hash = await Bun.password.hash(pw);
  db.query("INSERT INTO admin (id, username, password_hash, updated_at) VALUES (1, ?, ?, ?)").run(process.env.GW_ADMIN_USER || "admin", hash, Date.now());
  if (!process.env.GW_ADMIN_PASSWORD) console.log(`[admin] 首次启动，管理员 admin，初始密码：${pw}`);
}

function sessionOK(req: Request) {
  const m = /(?:^|;\s*)gw_session=([^;]+)/.exec(req.headers.get("cookie") ?? "");
  if (!m) return false;
  const r = db.query("SELECT expires_at FROM sessions WHERE token = ?").get(m[1]) as any;
  return !!r && r.expires_at > Date.now();
}

const loginFails = new Map<string, { n: number; at: number }>();

function staticFile(p: string) {
  const safe = p.replace(/\.\.+/g, "").replace(/^\/+/, "");
  const f = Bun.file(join(STATIC, safe || "index.html"));
  return f;
}

let egress: { ip: string; at: number } | undefined;
async function egressIP() {
  if (egress && Date.now() - egress.at < 6 * 3600_000) return egress.ip;
  try {
    const ip = (await (await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(5000) })).text()).trim();
    if (/^[\d.:a-f]+$/i.test(ip)) egress = { ip, at: Date.now() };
  } catch {}
  return egress?.ip ?? "";
}

export async function webRoutes(req: Request, ip: string): Promise<Response | null> {
  const url = new URL(req.url);
  const p = url.pathname;
  // 自定义站点图标 / 管理员头像（存在设置里的 data URL）
  if (p === "/site-logo" || p === "/favicon.ico" || p === "/site-avatar") {
    const b = getSetting<any>("brand", {});
    const d = p === "/site-avatar" ? b.avatar : b.logo;
    const m = typeof d === "string" ? /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(d) : null;
    if (!m) return p === "/site-avatar" ? new Response("", { status: 404 }) : new Response(staticFile("logo.svg"), { headers: { "content-type": "image/svg+xml", "cache-control": "no-cache" } });
    return new Response(Buffer.from(m[2], "base64"), { headers: { "content-type": m[1], "cache-control": "no-cache" } });
  }
  if (!p.startsWith("/api/")) {
    if (p === "/" || p === "/index.html" || !p.includes(".")) return new Response(staticFile("index.html"), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
    const f = staticFile(p);
    if (await f.exists()) return new Response(f, { headers: { "cache-control": "no-cache" } });
    return null;
  }
  try {
    return await api(req, url, ip);
  } catch (e: any) {
    return json({ error: e?.message ?? String(e) }, 400);
  }
}

async function api(req: Request, url: URL, ip: string): Promise<Response> {
  const p = url.pathname;
  const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : {};

  if (p === "/api/auth/login" && req.method === "POST") {
    const f = loginFails.get(ip);
    if (f && f.n >= 8 && Date.now() - f.at < 15 * 60 * 1000) return json({ error: "失败次数太多，请 15 分钟后再试" }, 429);
    const a = db.query("SELECT * FROM admin WHERE id = 1").get() as any;
    const ua = req.headers.get("user-agent") ?? "";
    const ok = a && String(body.username ?? "") === a.username && (await Bun.password.verify(String(body.password ?? ""), a.password_hash));
    if (!ok) {
      loginFails.set(ip, { n: (f?.n ?? 0) + 1, at: Date.now() });
      logLogin(ip, ua, false, "账号或密码错误");
      return json({ error: "账号或密码错误" }, 401);
    }
    if (twoFAEnabled()) {
      if (!body.code) return json({ need2fa: true });
      if (!verifyTotp(String(body.code))) {
        loginFails.set(ip, { n: (f?.n ?? 0) + 1, at: Date.now() });
        logLogin(ip, ua, false, "两步验证码错误");
        return json({ error: "验证码不对或已用过", need2fa: true }, 401);
      }
    }
    loginFails.delete(ip);
    logLogin(ip, ua, true, twoFAEnabled() ? "密码 + 两步验证" : "密码");
    plus.loginAlert(ip, ua).catch(() => {});
    const t = randomBytes(24).toString("hex");
    const days = body.remember ? SESSION_MS : 12 * 3600 * 1000;
    db.query("INSERT INTO sessions (token, expires_at) VALUES (?, ?)").run(t, Date.now() + days);
    db.query("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
    const secure = url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https" ? " Secure;" : "";
    return json({ ok: true }, 200, { "set-cookie": `gw_session=${t}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${Math.floor(days / 1000)}` });
  }
  if (p === "/api/public/site") {
    const site = getSetting("site", { title: "聚合网关", notice: "" }) as any;
    const b = getSetting<any>("brand", {});
    return json({ title: site.title, subtitle: site.subtitle || "", hasLogo: !!b.logo, v: b.v || 0 });
  }
  if (!sessionOK(req)) return json({ error: "未登录" }, 401);

  switch (p) {
    case "/api/auth/me": {
      const a = db.query("SELECT username FROM admin WHERE id = 1").get() as any;
      return json({ username: a.username, version: VERSION, twofa: twoFAEnabled(), updates: updatesInfo() });
    }
    case "/api/alerts":
      return json(alerts());
    case "/api/auth/logins":
      return json(loginLog(50));
    case "/api/auth/2fa/setup":
    case "/api/auth/2fa/disable": {
      const a = db.query("SELECT * FROM admin WHERE id = 1").get() as any;
      if (!(await Bun.password.verify(String(body.password ?? ""), a.password_hash))) return json({ error: "密码不对" }, 400);
      if (p.endsWith("disable")) {
        if (twoFAEnabled() && !verifyTotp(String(body.code ?? ""))) return json({ error: "验证码不对" }, 400);
        twoFADisable();
        return json({ ok: true });
      }
      const site = getSetting<any>("site", { title: "聚合网关" });
      return json(twoFASetup(a.username, site.title || "聚合网关"));
    }
    case "/api/auth/2fa/enable": {
      const e = twoFAEnable(String(body.code ?? ""));
      return e ? json({ error: e }, 400) : json({ ok: true });
    }
    case "/api/auth/logout": {
      const m = /(?:^|;\s*)gw_session=([^;]+)/.exec(req.headers.get("cookie") ?? "");
      if (m) db.query("DELETE FROM sessions WHERE token = ?").run(m[1]);
      return json({ ok: true }, 200, { "set-cookie": "gw_session=; Path=/; Max-Age=0" });
    }
    case "/api/auth/password": {
      const a = db.query("SELECT * FROM admin WHERE id = 1").get() as any;
      if (!(await Bun.password.verify(String(body.old ?? ""), a.password_hash))) return json({ error: "原密码不对" }, 400);
      const np = String(body.password ?? "");
      if (np.length < 8) return json({ error: "新密码至少 8 位" }, 400);
      const user = String(body.username ?? a.username).trim() || a.username;
      db.query("UPDATE admin SET username = ?, password_hash = ?, updated_at = ? WHERE id = 1").run(user, await Bun.password.hash(np), Date.now());
      db.query("DELETE FROM sessions").run();
      return json({ ok: true });
    }

    case "/api/overview":
      return json(await overview());

    case "/api/providers":
      return json(providersView());
    // 0.7.4：插件选项（auth.options 声明的开关）
    case "/api/plugin-options": {
      try {
        setPluginOption(String(body.provider), String(body.key), !!body.value);
        return json({ ok: true, options: providerMeta(String(body.provider)).options });
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, 400);
      }
    }
    // 0.7.4：各渠道能力对照（额度 / 签到 / 续期 / 模型 / 登录方式）
    case "/api/capabilities":
      return json(providers().map((id) => ({ id, name: providerMeta(id).name, ...capabilities(id), accounts: allChannels().filter((c) => c.provider === id).length })));

    // ---- 渠道 ----
    case "/api/channels/update": {
      const c = channel(body.key);
      if (!c) return json({ error: "没有这个渠道" }, 404);
      const v = {
        name: body.name ?? c.name,
        enabled: body.enabled === undefined ? c.enabled : body.enabled ? 1 : 0,
        weight: Math.max(1, Math.min(100, Number(body.weight ?? c.weight) || 1)),
        priority: Number(body.priority ?? c.priority) || 0,
        checkin_enabled: body.checkin_enabled === undefined ? c.checkin_enabled : body.checkin_enabled ? 1 : 0,
      };
      db.query("UPDATE channels SET name = ?, enabled = ?, weight = ?, priority = ?, checkin_enabled = ? WHERE key = ?").run(v.name, v.enabled, v.weight, v.priority, v.checkin_enabled, c.key);
      if (body.skip_tasks !== undefined) db.query("UPDATE channels SET skip_tasks = ? WHERE key = ?").run(body.skip_tasks ? 1 : 0, c.key);
      if (body.max_concurrency !== undefined) db.query("UPDATE channels SET max_concurrency = ? WHERE key = ?").run(Math.max(0, Math.min(50, Number(body.max_concurrency) || 0)), c.key);
      if (body.proxy !== undefined && body.proxy !== "__keep__") {
        const px = String(body.proxy).trim();
        if (!validProxy(px)) return json({ error: "代理地址格式不对，应为 http://主机:端口 或 http://用户名:密码@主机:端口" }, 400);
        db.query("UPDATE channels SET proxy = ? WHERE key = ?").run(px, c.key);
        proxyChanged();
      }
      if (body.uncool) {
        uncool(c.key);
        clearExhausted(c.key);
      }
      return json({ ok: true });
    }
    case "/api/custom/save":
      try {
        return json({ ok: true, key: saveCustom(body) });
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, 400);
      }
    case "/api/custom/fetch-models": {
      try {
        const old = body.key ? channel(String(body.key)) : null;
        const k = body.api_key && body.api_key !== "__keep__" ? String(body.api_key).trim() : old?.api_key ?? "";
        return json({ ok: true, models: await fetchModels(String(body.base_url || old?.base_url || ""), k, String(body.protocol || old?.protocol || "openai"), String(body.headers ?? old?.headers ?? "")) });
      } catch (e: any) {
        return json({ ok: false, error: e?.message ?? String(e) });
      }
    }
    case "/api/channels/remove":
      dropCustomCache(String(body.key));
      await removeAccount(String(body.key));
      return json({ ok: true });
    case "/api/channels/test":
      try {
        const r: any = await testChannel(String(body.key), body.model);
        if (r?.ok) uncool(String(body.key));
        return json(r);
      } catch (e: any) {
        return json({ ok: false, error: e?.message ?? String(e) });
      }
    case "/api/channels/usage": {
      const key = String(url.searchParams.get("key"));
      try {
        const u = await usageOf(key);
        if (u) {
          db.query("UPDATE channels SET usage_cache = ?, usage_at = ? WHERE key = ?").run(JSON.stringify(u), Date.now(), key);
          noteUsage(key, u);
        }
        return json(u ?? { error: "该渠道不提供额度信息" });
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) });
      }
    }
    case "/api/channels/models": {
      const ch = channel(String(url.searchParams.get("key")));
      if (!ch) return json([]);
      const info = await chInfo(ch, true);
      return json(Object.entries<any>(info.models).map(([k, m]) => ({ id: k, name: m.name ?? k, context: m.limit?.context ?? 0, npm: m.api?.npm })));
    }

    // ---- 登录 ----
    case "/api/signin/start":
      try {
        return json(await startSignIn(body.provider, Number(body.method ?? 0), body.inputs ?? {}, body.account));
      } catch (e: any) {
        return json({ status: "failed", error: e?.message ?? String(e) });
      }
    case "/api/signin/status":
      return json(signInStatus(String(url.searchParams.get("id"))));
    case "/api/signin/finish":
      return json(await finishSignIn(body.id, String(body.code ?? "")));
    case "/api/signin/callback":
      try {
        return json(await submitCallback(body.id, String(body.url ?? "")));
      } catch (e: any) {
        return json({ status: "waiting", error: e?.message ?? String(e) });
      }

    // ---- 签到 ----
    case "/api/checkin/run":
      return json(await runCheckins(true, "手动", Array.isArray(body.keys) ? body.keys : undefined));
    case "/api/tasks/run":
    {
      const keys = Array.isArray(body.keys) ? body.keys : undefined;
      const a: any = await runWbTasks(true, "手动", keys);
      const b: any = await runExtraTasks(true, "手动", keys).catch((e) => ({ results: [], error: e?.message }));
      return json({ ...a, count: (a.count ?? 0) + (b.count ?? 0), results: [...(a.results ?? []), ...(b.results ?? [])] });
    }
    case "/api/tasks/history": {
      const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 100));
      return json({ running: tasksRunning() || extraTasksRunning(), accounts: wbChannels().length + extraChannels().length, rows: db.query("SELECT * FROM tasks ORDER BY at DESC LIMIT ?").all(limit) });
    }
    case "/api/channels/usage-refresh": {
      const maxAge = Number(body.maxAge ?? 10 * 60 * 1000);
      const p = refreshUsages(maxAge);
      if (body.wait) await p.catch(() => {});
      else p.catch(() => {});
      return json({ ok: true, running: usageRefreshing() });
    }
    case "/api/checkin/history": {
      const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 100));
      const ch = url.searchParams.get("channel");
      const rows = ch
        ? db.query("SELECT * FROM checkins WHERE channel = ? ORDER BY at DESC LIMIT ?").all(ch, limit)
        : db.query("SELECT * FROM checkins ORDER BY at DESC LIMIT ?").all(limit);
      return json(rows);
    }

    // ---- 令牌 ----
    case "/api/tokens":
      return json(db.query("SELECT * FROM tokens ORDER BY id DESC").all());
    case "/api/tokens/create": {
      const key = "sk-" + randomBytes(24).toString("hex");
      db.query("INSERT INTO tokens (name, key, quota_limit, expires_at, models, ip_whitelist, created_at, daily_limit) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        String(body.name || "未命名"), key, Number(body.quota_limit) || 0, Number(body.expires_at) || 0, String(body.models ?? ""), String(body.ip_whitelist ?? ""), Date.now(), Number(body.daily_limit) || 0,
      );
      return json({ ok: true, key });
    }
    case "/api/tokens/update": {
      const t = db.query("SELECT * FROM tokens WHERE id = ?").get(Number(body.id)) as any;
      if (!t) return json({ error: "没有这个令牌" }, 404);
      db.query("UPDATE tokens SET name = ?, enabled = ?, quota_limit = ?, expires_at = ?, models = ?, ip_whitelist = ? WHERE id = ?").run(
        body.name ?? t.name, body.enabled === undefined ? t.enabled : body.enabled ? 1 : 0, Number(body.quota_limit ?? t.quota_limit) || 0, Number(body.expires_at ?? t.expires_at) || 0,
        String(body.models ?? t.models), String(body.ip_whitelist ?? t.ip_whitelist), t.id,
      );
      if (body.reset_used) db.query("UPDATE tokens SET used = 0 WHERE id = ?").run(t.id);
      if (body.daily_limit !== undefined) db.query("UPDATE tokens SET daily_limit = ? WHERE id = ?").run(Number(body.daily_limit) || 0, t.id);
      return json({ ok: true });
    }
    // 0.5：轮换 Key。新 Key 立即生效，旧 Key 在宽限期内（默认 24 小时，0 = 立即作废）还能用
    case "/api/tokens/rotate": {
      const t = db.query("SELECT * FROM tokens WHERE id = ?").get(Number(body.id)) as any;
      if (!t) return json({ error: "没有这个令牌" }, 404);
      const key = "sk-" + randomBytes(24).toString("hex");
      const hours = Math.max(0, Math.min(168, Number(body.grace_hours ?? 24)));
      db.query("UPDATE tokens SET key = ?, old_key = ?, old_until = ? WHERE id = ?").run(key, hours ? t.key : "", hours ? Date.now() + hours * 3600_000 : 0, t.id);
      return json({ ok: true, key, old_until: hours ? Date.now() + hours * 3600_000 : 0 });
    }
    case "/api/tokens/usage-today": {
      const start = plus.hkDayStart();
      return json(Object.fromEntries((db.query("SELECT token_id, SUM(prompt_tokens + completion_tokens) n FROM logs WHERE at >= ? GROUP BY token_id").all(start) as any[]).map((r) => [r.token_id, r.n])));
    }

    // ---- 0.5：统计、日历、备份、域名、日志详情与重发 ----
    case "/api/plus/stats":
      return json(plus.stats(Math.min(90, Math.max(1, Number(url.searchParams.get("days") ?? 14)))));
    case "/api/plus/calendar":
      return json(plus.calendar(url.searchParams.get("month") || undefined));
    case "/api/plus/backups":
      return json(await plus.listBackups());
    case "/api/plus/backup-now":
      return json(await plus.runBackup("手动"));
    case "/api/plus/restore":
      return json(await plus.restoreFrom(body.where === "cloud" ? "cloud" : "local", String(body.name ?? ""), body.key ? String(body.key) : undefined));
    case "/api/plus/export": {
      const pw = String(body.password ?? "");
      if (pw.length < 6) return json({ error: "导出密码至少 6 位" }, 400);
      const buf = plus.seal(plus.bundle(), pw);
      return new Response(buf, { headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="kai-gateway-${plus.hkDay()}.kgb"` } });
    }
    case "/api/plus/import": {
      const raw = Buffer.from(String(body.data ?? ""), "base64");
      if (!raw.length) return json({ error: "没有收到文件" }, 400);
      return json(plus.restoreBundle(plus.unseal(raw, String(body.password ?? ""))));
    }
    case "/api/plus/domains":
      return json(plus.domainList());
    case "/api/plus/config": {
      const cur = getSetting<any>("plus", {});
      if (req.method === "POST") {
        const next = { ...cur };
        if (Array.isArray(body.modelsShown)) next.modelsShown = body.modelsShown.map(String).slice(0, 500);
        if (body.lowPct !== undefined) next.lowPct = Math.max(0, Math.min(90, Number(body.lowPct) || 0));
        if (body.skipExhausted !== undefined) next.skipExhausted = !!body.skipExhausted;
        if (typeof body.primary === "string") next.primary = body.primary.trim();
        if (Array.isArray(body.domains)) next.domains = body.domains.map((d: any) => String(d).trim().toLowerCase()).filter((d: string) => /^[a-z0-9.-]+$/.test(d)).slice(0, 20);
        if (typeof body.workerURL === "string" && /^https:\/\//.test(body.workerURL)) next.workerURL = body.workerURL.trim();
        setSetting("plus", next);
        if (body.syncWorker) await plus.syncWorker();
        return json({ ok: true, ...next });
      }
      return json(cur);
    }
    case "/api/plus/wake": {
      if (req.method === "POST") {
        try {
          plus.saveWakeCfg(body);
        } catch (e: any) {
          return json({ error: e?.message ?? String(e) }, 400);
        }
        try {
          await plus.syncWake();
        } catch (e: any) {
          return json({ ok: false, error: "已保存，但同步到 Cloudflare Worker 失败：" + (e?.message ?? e) }, 502);
        }
      }
      return json(await plus.wakeStatus());
    }
    case "/api/plus/weekly-now":
      return json({ ok: await plus.weeklyReport(true) });
    case "/api/logs/detail": {
      const r = db.query("SELECT * FROM logs WHERE id = ?").get(Number(url.searchParams.get("id"))) as any;
      return r ? json(r) : json({ error: "没有这条日志" }, 404);
    }
    case "/api/logs/replay": {
      const r = db.query("SELECT * FROM logs WHERE id = ?").get(Number(body.id)) as any;
      if (!r?.req_body) return json({ error: "这条日志没有保存请求原文（只保存 3 天内失败的请求）" }, 400);
      if (r.endpoint !== "/v1/chat/completions") return json({ error: "目前只支持重发 /v1/chat/completions 的请求" }, 400);
      const t = db.query("SELECT * FROM tokens WHERE id = ?").get(r.token_id) as Token | null;
      if (!t) return json({ error: "原来的令牌已删除" }, 400);
      let b: any;
      try { b = JSON.parse(r.req_body); } catch { return json({ error: "请求原文不完整（超过 32KB 被截断）" }, 400); }
      b.stream = false;
      delete b.stream_options;
      const started = Date.now();
      const res = await chatCompletions(new Request("http://local/v1/chat/completions", { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } }), t, "重发");
      const text = await res.text();
      return json({ status: res.status, ms: Date.now() - started, body: text.slice(0, 4000) });
    }
    case "/api/tokens/remove":
      db.query("DELETE FROM tokens WHERE id = ?").run(Number(body.id));
      return json({ ok: true });

    // ---- 日志 ----
    case "/api/logs": {
      const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
      const size = Math.min(100, Number(url.searchParams.get("size") ?? 20));
      const where: string[] = [];
      const args: any[] = [];
      for (const [q, col] of [["model", "model"], ["channel", "channel"], ["token", "token_name"]] as const) {
        const v = url.searchParams.get(q);
        if (v) {
          where.push(`${col} LIKE ?`);
          args.push(`%${v}%`);
        }
      }
      const st = url.searchParams.get("status");
      if (st === "ok") where.push("status BETWEEN 200 AND 299 AND error IS NULL");
      if (st === "error") where.push("(status >= 400 OR error IS NOT NULL)");
      const w = where.length ? "WHERE " + where.join(" AND ") : "";
      const total = (db.query(`SELECT COUNT(*) n FROM logs ${w}`).get(...args) as any).n;
      const rows = db.query(`SELECT id, at, token_id, token_name, channel, provider, model, endpoint, stream, status, prompt_tokens, completion_tokens, cached_tokens, latency_ms, first_token_ms, ip, error, retries, host, req_body IS NOT NULL AS has_body FROM logs ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, size, (page - 1) * size);
      return json({ total, page, size, rows });
    }
    case "/api/logs/clear": {
      const days = Math.max(1, Number(body.days ?? 30));
      const r = db.query("DELETE FROM logs WHERE at < ?").run(Date.now() - days * 86400000);
      return json({ ok: true, deleted: r.changes });
    }

    // ---- 模型 ----
    case "/api/models":
      return json(await catalog());

    // ---- 设置 ----
    case "/api/settings":
      if (req.method === "POST") {
        if (body.schedule) {
          const t = /^([01]\d|2[0-3]):[0-5]\d$/.test(body.schedule.time) ? body.schedule.time : schedule().time;
          const j = body.schedule.jitter === undefined ? schedule().jitter : Math.max(0, Math.min(60, Number(body.schedule.jitter) || 0));
          const okT = (x: any) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
          const win: Record<string, string> = {};
          const srcW = body.schedule.windows ?? schedule().windows;
          for (const [k, v] of Object.entries(srcW || {})) if (/^[a-z0-9._-]+$/i.test(k) && okT(v)) win[k] = v as string;
          const mk = body.schedule.makeup === "" ? "" : okT(body.schedule.makeup) ? body.schedule.makeup : schedule().makeup;
          setSetting("schedule", { enabled: !!body.schedule.enabled, time: t, retry: !!body.schedule.retry, jitter: j, windows: win, makeup: mk });
          if (plus.wakeCfg().mode === "auto") plus.syncWake().catch((e) => console.log("[wake]", e?.message ?? e));
        }
        if (body.notify) { updateNotify(body.notify); plus.syncWorker().catch(() => {}); }
        if (body.guard) {
          const g = guardCfg();
          const n = (v: any, lo: number, hi: number, d: number) => (v === undefined ? d : Math.max(lo, Math.min(hi, Number(v) || 0)));
          const atOnce: Record<string, number> = {};
          for (const [k, v] of Object.entries(body.guard.atOnce ?? g.atOnce)) if (v !== null && v !== "" && isFinite(Number(v))) atOnce[k] = Math.max(0, Math.min(50, Number(v)));
          setSetting("guard", { concurrency: n(body.guard.concurrency, 1, 50, g.concurrency), queueWaitSec: n(body.guard.queueWaitSec, 5, 600, g.queueWaitSec), cooldownSec: n(body.guard.cooldownSec, 0, 21600, g.cooldownSec), atOnce });
        }
        if (body.site) setSetting("site", { title: String(body.site.title || "聚合网关").slice(0, 30), subtitle: String(body.site.subtitle ?? "").slice(0, 40), notice: String(body.site.notice ?? "").slice(0, 200) });
        if (body.brand) {
          const b = getSetting<any>("brand", {});
          const ok = (d: unknown) => typeof d === "string" && /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,/i.test(d) && d.length < 400_000;
          for (const k of ["logo", "avatar"]) {
            const v = body.brand[k];
            if (v === "") delete b[k];
            else if (v !== undefined) {
              if (!ok(v)) return json({ error: "图片格式不支持或超过 300KB" }, 400);
              b[k] = v;
            }
          }
          b.v = Date.now();
          setSetting("brand", b);
        }
        return json({ ok: true });
      } else {
        return json({
          schedule: schedule(),
          nextRun: nextRun(),
          wakes: wakes().slice(0, 10),
          notify: { ...publicNotify(), egressIP: await egressIP() },
          site: getSetting("site", { title: "聚合网关", subtitle: "", notice: "" }),
          guard: { ...guardCfg(), declared: Object.fromEntries(providers().map((id) => [id, atOnceOf(id, declaredAtOnce(id))])) },
          brand: (() => { const b = getSetting<any>("brand", {}); return { hasLogo: !!b.logo, hasAvatar: !!b.avatar, v: b.v || 0 }; })(),
          cron: { configured: !!process.env.GW_CRON_TOKEN, path: "/cron/checkin" },
          baseURL: req.headers.get("x-gw-public-host") ? `https://${req.headers.get("x-gw-public-host")}/v1` : `${req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "")}://${req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host}/v1`,
          version: VERSION,
          uptime: Date.now() - STARTED,
        });
      }
    case "/api/settings/notify-test": {
      const id = body.channel;
      if (!CHANNELS.includes(id)) return json({ ok: false, error: "未知通道" });
      try {
        await sendTo(id, { title: "聚合网关测试消息", short: "聚合网关测试消息", text: `收到这条说明「${CHAN_ZH[id as keyof typeof CHAN_ZH]}」通知配置正确。\n每天签到后会把结果发到这里。` });
        const n = notifyCfg();
        if (n.channels[id as keyof typeof n.channels]) n.channels[id as keyof typeof n.channels]!.last = { at: Date.now(), ok: true, error: null };
        saveNotify(n);
        return json({ ok: true });
      } catch (e: any) {
        return json({ ok: false, error: e?.message ?? String(e) });
      }
    }
  }
  return json({ error: "接口不存在" }, 404);
}

const CUSTOM_COLORS = ["#0ea5e9", "#8b5cf6", "#f97316", "#14b8a6", "#e11d48", "#65a30d"];
function customGroups() {
  const groups = new Map<string, any[]>();
  for (const c of allChannels()) if (isCustom(c)) groups.set(c.provider, [...(groups.get(c.provider) ?? []), c]);
  return [...groups.entries()].map(([id, chans], i) => ({
    id, name: id, vendor: "自定义渠道", color: CUSTOM_COLORS[i % CUSTOM_COLORS.length], site: "", tip: "", icon: "",
    single: false, checkin: false, usage: false, methods: [], custom: true,
    channels: chans.map((c) => ({ ...publicChannel(c), guard: guardState()[c.key], usage: null, checkin: null })),
  }));
}

function providersView() {
  const today = beijingDay();
  return [...pluginProviders(today), ...customGroups()];
}
function pluginProviders(today: string) {
  return providers().map((id) => {
    const m = providerMeta(id);
    const chans = allChannels().filter((c) => c.provider === id);
    return {
      ...m,
      channels: chans.map((c) => {
        const l = lastCheckin(c.key);
        let usage: any = null;
        try {
          usage = c.usage_cache ? JSON.parse(c.usage_cache) : null;
        } catch {}
        return {
          ...publicChannel(c),
          guard: guardState()[c.key],
          signin: signInState(c.key),
          usage,
          forecast: forecastText(c.key) || null,
          checkin: l ? { ...l, today: l.day === today, label: OUTCOME_ZH[l.outcome] ?? l.outcome, message: (db.query("SELECT message FROM checkins WHERE channel = ? ORDER BY at DESC LIMIT 1").get(c.key) as any)?.message ?? null } : null,
        };
      }),
    };
  });
}

async function overview() {
  const today = beijingDay();
  const dayStart = Date.parse(today + "T00:00:00+08:00");
  const chans = allChannels();
  const ids = new Set(providers());
  const live = chans.filter((c) => ids.has(c.provider) || isCustom(c));
  const checkable = live.filter((c) => providerMeta(c.provider).checkin && c.enabled && c.checkin_enabled);
  let signed = 0;
  const issues: any[] = [];
  for (const c of checkable) {
    const l = lastCheckin(c.key);
    if (l?.day === today && ["claimed", "done"].includes(l.outcome)) signed++;
    if (l?.day === today && ["failed", "captcha"].includes(l.outcome)) issues.push({ key: c.key, provider: c.provider, name: c.name, kind: "checkin", text: OUTCOME_ZH[l.outcome] });
  }
  for (const c of live) if (c.enabled && c.fail_count >= 3) issues.push({ key: c.key, provider: c.provider, name: c.name, kind: "error", text: c.last_error ?? "连续失败" });
  const reqToday = db.query("SELECT COUNT(*) n, COALESCE(SUM(prompt_tokens + completion_tokens), 0) t, COALESCE(SUM(CASE WHEN status >= 400 OR error IS NOT NULL THEN 1 ELSE 0 END), 0) e FROM logs WHERE at >= ?").get(dayStart) as any;
  const days: any[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = beijingDay(new Date(Date.now() - i * 86400000));
    const s = Date.parse(d + "T00:00:00+08:00");
    const r = db.query("SELECT COUNT(*) n, COALESCE(SUM(prompt_tokens + completion_tokens), 0) t FROM logs WHERE at >= ? AND at < ?").get(s, s + 86400000) as any;
    days.push({ day: d.slice(5), requests: r.n, tokens: r.t });
  }
  const topModels = db.query("SELECT model, COUNT(*) n, COALESCE(SUM(prompt_tokens + completion_tokens), 0) t FROM logs WHERE at >= ? GROUP BY model ORDER BY n DESC LIMIT 6").all(Date.now() - 7 * 86400000);
  const recent = db.query("SELECT * FROM checkins ORDER BY at DESC LIMIT 5").all();
  return {
    today,
    channels: { total: live.length, enabled: live.filter((c) => c.enabled).length, providers: new Set(live.map((c) => c.provider)).size },
    checkin: { total: checkable.length, signed },
    requests: { today: reqToday.n, tokens: reqToday.t, errors: reqToday.e },
    tokens: (db.query("SELECT COUNT(*) n FROM tokens WHERE enabled = 1").get() as any).n,
    nextRun: nextRun(),
    issues,
    days,
    topModels,
    recent,
  };
}
