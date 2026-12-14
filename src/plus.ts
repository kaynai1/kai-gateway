// 0.5：备份与恢复、配置导入导出、用量统计、签到日历、每周报告、域名状态、新平台提醒、异地登录提醒、Worker 同步
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allChannels, db, getSetting, setSetting } from "./db";
import { DATA_DIR } from "./store";
import { notifyAll, notifyCfg } from "./notify";
import { providerMeta, providers } from "./host";
import { PROVIDER_ZH, OUTCOME_ZH } from "./i18n";

const BK_DIR = join(DATA_DIR, "..", "gateway-backups");
const HK = 8 * 3600_000;
export const hkDay = (t = Date.now()) => new Date(t + HK).toISOString().slice(0, 10);
export const hkDayStart = (t = Date.now()) => Date.parse(hkDay(t) + "T00:00:00+08:00");

// ---------- 加密 ----------
// 格式：KGB1 | salt(16) | iv(12) | tag(16) | 密文；密钥 = scrypt(口令, salt)
export function seal(data: Buffer, pass: string) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(pass, salt, 32);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([Buffer.from("KGB1"), salt, iv, c.getAuthTag(), ct]);
}
export function unseal(buf: Buffer, pass: string) {
  if (buf.subarray(0, 4).toString() !== "KGB1") throw new Error("不是网关备份文件");
  const salt = buf.subarray(4, 20), iv = buf.subarray(20, 32), tag = buf.subarray(32, 48);
  const d = createDecipheriv("aes-256-gcm", scryptSync(pass, salt, 32), iv);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(buf.subarray(48)), d.final()]);
  } catch {
    throw new Error("密码不对，或文件已损坏");
  }
}

// 自动备份用的密钥：第一次用时生成，写进 .env（换机器恢复时需要它）
export function backupKey() {
  let k = process.env.GW_BACKUP_KEY;
  if (!k) {
    // 其他进程可能已经生成并写进了 .env，先读文件（取最后一个）
    try {
      const m = [...readFileSync(join(DATA_DIR, ".env"), "utf8").matchAll(/^GW_BACKUP_KEY=(.+)$/gm)].pop();
      if (m) k = process.env.GW_BACKUP_KEY = m[1].trim();
    } catch {}
  }
  if (!k) {
    k = randomBytes(18).toString("base64url");
    process.env.GW_BACKUP_KEY = k;
    try {
      appendFileSync(join(DATA_DIR, ".env"), `\nGW_BACKUP_KEY=${k}\n`, { mode: 0o600 });
    } catch {}
  }
  return k;
}

// 小块密文（两步验证密钥等）
export function encStr(s: string) {
  return "enc:" + seal(Buffer.from(s), backupKey()).toString("base64");
}
export function decStr(s: string) {
  if (!s?.startsWith("enc:")) return s;
  try {
    return unseal(Buffer.from(s.slice(4), "base64"), backupKey()).toString();
  } catch {
    return "";
  }
}

// ---------- 打包 / 恢复 ----------
const SKIP = /(-wal|-shm|\.tmp|\.restore|\.bak-.*|^sync-state\.json|^life-tick\.json|^version-seen\.json|^restart-reason)$/;
export function bundle(): Buffer {
  const tmp = join(DATA_DIR, `snap-${Date.now()}.sqlite3.tmp`);
  db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  const files: Record<string, string> = { "gateway.sqlite3": readFileSync(tmp).toString("base64") };
  rmSync(tmp, { force: true });
  for (const f of readdirSync(DATA_DIR)) {
    if (f.startsWith("gateway.sqlite3") || f.startsWith("snap-") || SKIP.test(f)) continue;
    const p = join(DATA_DIR, f);
    if (!statSync(p).isFile() || statSync(p).size > 5_000_000) continue;
    files[f] = readFileSync(p).toString("base64");
  }
  return Buffer.from(Bun.gzipSync(Buffer.from(JSON.stringify({ v: 1, at: Date.now(), files }))));
}
export function restoreBundle(raw: Buffer) {
  let j: any;
  try {
    j = JSON.parse(Buffer.from(Bun.gunzipSync(raw)).toString());
  } catch {
    throw new Error("备份内容无法解析");
  }
  if (!j?.files?.["gateway.sqlite3"]) throw new Error("备份里没有数据库");
  // 先把现在的状态留一份，恢复错了还能回来
  try {
    saveLocal(bundle(), "恢复前");
  } catch {}
  for (const [name, b64] of Object.entries<string>(j.files)) {
    if (name.includes("/") || name.includes("..")) continue;
    const buf = Buffer.from(b64, "base64");
    if (name === "gateway.sqlite3") writeFileSync(join(DATA_DIR, "gateway.sqlite3.restore"), buf);
    else if (name === ".env") mergeEnv(buf.toString());
    else writeFileSync(join(DATA_DIR, name), buf, { mode: 0o600 });
  }
  setTimeout(() => process.exit(0), 800); // systemd（a/b）或 app.py 启动器（c）会自动拉起，启动时换上新库
  return { at: j.at, files: Object.keys(j.files).length };
}
// .env 只补缺的项，不覆盖本机已有的（例如本机的 GW_DATA、PORT）
function mergeEnv(text: string) {
  const f = join(DATA_DIR, ".env");
  const cur = existsSync(f) ? readFileSync(f, "utf8") : "";
  const have = new Set(cur.split("\n").map((l) => l.split("=")[0].trim()).filter(Boolean));
  const add = text.split("\n").filter((l) => l.includes("=") && !have.has(l.split("=")[0].trim()));
  if (add.length) appendFileSync(f, "\n" + add.join("\n") + "\n", { mode: 0o600 });
}

// ---------- 自动备份（本机 7 份 + Cloudflare KV 7 份） ----------
function saveLocal(sealedOrRaw: Buffer, tag: string) {
  mkdirSync(BK_DIR, { recursive: true });
  const name = `${hkDay()}_${new Date(Date.now() + HK).toISOString().slice(11, 16).replace(":", "")}_${tag}.kgb`;
  writeFileSync(join(BK_DIR, name), sealedOrRaw.subarray(0, 4).toString() === "KGB1" ? sealedOrRaw : seal(sealedOrRaw, backupKey()), { mode: 0o600 });
  const all = readdirSync(BK_DIR).filter((f) => f.endsWith(".kgb")).sort();
  for (const f of all.slice(0, Math.max(0, all.length - 10))) rmSync(join(BK_DIR, f), { force: true });
  return name;
}
export const workerURL = () => (getSetting<any>("plus", {}).workerURL || process.env.GW_WORKER_URL || "").replace(/\/+$/, "");
export async function worker(path: string, init: RequestInit = {}) {
  const t = process.env.GW_CRON_TOKEN;
  if (!t) throw new Error("服务器没有配置 GW_CRON_TOKEN");
  const r = await fetch(workerURL() + path, { ...init, headers: { "x-cron-token": t, ...(init.headers as any) }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Worker 返回 ${r.status}：${(await r.text()).slice(0, 120)}`);
  if (r.headers.get("x-gw-worker") !== "1") throw new Error("Worker 还是旧版本，不支持备份（需要更新 Worker 脚本）");
  return r;
}

type BkState = { day?: string; at?: number; local?: string; cloud?: boolean; error?: string };
export async function runBackup(trigger = "每日") {
  const sealed = seal(bundle(), backupKey());
  const st: BkState = { day: hkDay(), at: Date.now() };
  st.local = saveLocal(sealed, trigger);
  try {
    await worker(`/__gw/backup?name=${encodeURIComponent(st.local)}`, { method: "PUT", body: sealed });
    st.cloud = true;
  } catch (e: any) {
    st.cloud = false;
    st.error = e?.message ?? String(e);
  }
  setSetting("backup_state", st);
  return st;
}
export async function dailyBackup() {
  const st = getSetting<BkState>("backup_state", {});
  if (st.day === hkDay()) return null;
  return runBackup("每日").catch((e) => (console.log("[backup]", e?.message ?? e), null));
}
export async function listBackups() {
  const local = existsSync(BK_DIR) ? readdirSync(BK_DIR).filter((f) => f.endsWith(".kgb")).sort().reverse().map((f) => ({ name: f, size: statSync(join(BK_DIR, f)).size })) : [];
  let cloud: { name: string; size?: number }[] = [];
  let cloudErr = "";
  try {
    cloud = (await (await worker("/__gw/backup")).json()) as any;
  } catch (e: any) {
    cloudErr = e?.message ?? String(e);
  }
  return { local, cloud, cloudErr, state: getSetting<BkState>("backup_state", {}), key: backupKey() };
}
export async function restoreFrom(where: "local" | "cloud", name: string, pass?: string) {
  if (!/^[\w\-.\u4e00-\u9fa5]+$/.test(name)) throw new Error("文件名不对");
  const buf = where === "local" ? readFileSync(join(BK_DIR, name)) : Buffer.from(await (await worker(`/__gw/backup?name=${encodeURIComponent(name)}`)).arrayBuffer());
  return restoreBundle(unseal(buf, pass || backupKey()));
}

// 把 QQ 机器人凭据交给 Worker：网关宕机时由 Worker 直接发 QQ 告警
export async function syncWorker() {
  const q = notifyCfg().channels.qqbot as any;
  const body = q?.enabled && q.appId && q.secret && q.openid ? { appId: q.appId, secret: q.secret, openid: q.openid, sandbox: !!q.sandbox } : {};
  await worker("/__gw/alertcfg", { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } }).catch((e) => console.log("[worker]", e?.message ?? e));
}

// ---------- 用量统计 ----------
export function stats(days = 14) {
  const since = hkDayStart() - (days - 1) * 86400000;
  const q = (sql: string) => db.query(sql).all(since) as any[];
  const byDay = q(`SELECT strftime('%Y-%m-%d', (at + 28800000) / 1000, 'unixepoch') day, COUNT(*) req, SUM(prompt_tokens + completion_tokens) tok, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) err FROM logs WHERE at >= ? AND token_name != '（被拒）' GROUP BY day ORDER BY day`);
  const byToken = q(`SELECT COALESCE(token_name, '') name, COUNT(*) req, SUM(prompt_tokens + completion_tokens) tok FROM logs WHERE at >= ? AND token_name != '（被拒）' GROUP BY token_name ORDER BY tok DESC LIMIT 20`);
  const byModel = q(`SELECT model name, COUNT(*) req, SUM(prompt_tokens + completion_tokens) tok, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) err FROM logs WHERE at >= ? AND model IS NOT NULL GROUP BY model ORDER BY req DESC LIMIT 20`);
  const byChannel = q(`SELECT channel name, COUNT(*) req, CAST(AVG(CASE WHEN status < 400 THEN latency_ms END) AS INTEGER) avg_ms, CAST(AVG(CASE WHEN status < 400 THEN first_token_ms END) AS INTEGER) first_ms, SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) err FROM logs WHERE at >= ? AND channel IS NOT NULL GROUP BY channel ORDER BY avg_ms DESC LIMIT 20`);
  // 补齐没有请求的日子
  const map = new Map(byDay.map((d) => [d.day, d]));
  const full = [];
  for (let i = 0; i < days; i++) {
    const d = hkDay(since + i * 86400000 + 3600_000);
    full.push(map.get(d) ?? { day: d, req: 0, tok: 0, err: 0 });
  }
  return { days, byDay: full, byToken, byModel, byChannel };
}
export function usageToday() {
  const s = stats(1);
  const d = s.byDay[0];
  const lines = s.byToken.map((t) => `- ${t.name}：${t.req} 次，${fmt(t.tok)} tokens`);
  const top = s.byModel.slice(0, 3).map((m) => `${m.name}（${m.req}）`).join("、");
  return `今天 ${d.req} 次请求，${fmt(d.tok)} tokens，失败 ${d.err} 次${lines.length ? "\n" + lines.join("\n") : ""}${top ? `\n常用模型：${top}` : ""}`;
}
const fmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n || 0));

// ---------- 签到日历 ----------
export function calendar(month = hkDay().slice(0, 7)) {
  const rows = db.query("SELECT channel, day, outcome, credit FROM checkins WHERE day LIKE ? ORDER BY at").all(month + "%") as any[];
  const out: Record<string, { days: Record<string, string>; credit: number; ok: number; bad: number }> = {};
  for (const r of rows) {
    const c = (out[r.channel] ??= { days: {}, credit: 0, ok: 0, bad: 0 });
    c.days[r.day] = r.outcome; // 同一天以最后一次为准
  }
  // 积分：每天取最后一条记录的 credit，避免重复累加
  const last = new Map<string, any>();
  for (const r of rows) last.set(r.channel + "|" + r.day, r);
  for (const r of last.values()) {
    const c = out[r.channel];
    try {
      c.credit += Number(r.credit ? JSON.parse(r.credit).credit : 0) || 0;
    } catch {}
    if (["claimed", "done"].includes(r.outcome)) c.ok++;
    else if (["failed", "captcha"].includes(r.outcome)) c.bad++;
  }
  const names = Object.fromEntries(allChannels().map((c) => [c.key, { name: c.name || c.user_label || "", provider: c.provider }]));
  return { month, channels: Object.entries(out).map(([key, v]) => ({ key, ...names[key], ...v })) };
}

// ---------- 每周报告（周日晚上的那次唤醒发） ----------
export async function weeklyReport(force = false) {
  const now = Date.now();
  const dow = new Date(now + HK).getUTCDay();
  const st = getSetting<any>("weekly", {});
  if (!force && (dow !== 0 || st.day === hkDay())) return false;
  const since = hkDayStart() - 6 * 86400000;
  const fromDay = hkDay(since + 3600_000);
  const ck = db.query("SELECT channel, provider, day, outcome, credit FROM checkins WHERE day >= ? ORDER BY at").all(fromDay) as any[];
  const last = new Map<string, any>();
  for (const r of ck) last.set(r.channel + "|" + r.day, r);
  let ok = 0, bad = 0, credit = 0;
  const per = new Map<string, { ok: number; bad: number; credit: number; provider: string }>();
  for (const r of last.values()) {
    const p = per.get(r.channel) ?? { ok: 0, bad: 0, credit: 0, provider: r.provider };
    let c = 0;
    try { c = Number(r.credit ? JSON.parse(r.credit).credit : 0) || 0; } catch {}
    if (["claimed", "done"].includes(r.outcome)) (ok++, p.ok++);
    else if (["failed", "captcha"].includes(r.outcome)) (bad++, p.bad++);
    credit += c; p.credit += c;
    per.set(r.channel, p);
  }
  const tk = db.query("SELECT credit FROM tasks WHERE day >= ?").all(fromDay) as any[];
  credit += tk.reduce((a, t) => a + (Number(t.credit) || 0), 0);
  const s = stats(7);
  const req = s.byDay.reduce((a, d) => a + d.req, 0), tok = s.byDay.reduce((a, d) => a + (d.tok || 0), 0), err = s.byDay.reduce((a, d) => a + d.err, 0);
  const rate = ok + bad ? Math.round((ok / (ok + bad)) * 100) : 100;
  const lines = [
    `签到：成功 ${ok} 次，失败 ${bad} 次，成功率 ${rate}%，共拿到 +${Math.round(credit)}`,
    ...[...per.entries()].filter(([, p]) => p.bad).map(([k, p]) => `- ${PROVIDER_ZH[p.provider]?.name ?? p.provider}（${k}）失败 ${p.bad} 次`),
    "",
    `调用：${req} 次，${fmt(tok)} tokens，失败 ${err} 次`,
    ...s.byModel.slice(0, 5).map((m) => `- ${m.name}：${m.req} 次`),
  ];
  await notifyAll({ title: `本周报告（${fromDay.slice(5)} ~ ${hkDay().slice(5)}）`, text: lines.join("\n"), short: `本周签到成功率${rate}%` });
  setSetting("weekly", { day: hkDay(), at: now });
  return true;
}

// ---------- 域名访问记录 ----------
const seen = new Map<string, number>();
export function noteHost(host: string | null) {
  if (!host || host.length > 100) return;
  const h = host.toLowerCase();
  const t = seen.get(h) ?? 0;
  if (Date.now() - t < 60_000) return; // 每个域名每分钟最多写一次库
  seen.set(h, Date.now());
  db.query("INSERT INTO domains (host, first_at, last_at, n) VALUES (?, ?, ?, 1) ON CONFLICT(host) DO UPDATE SET last_at = excluded.last_at, n = n + 1").run(h, Date.now(), Date.now());
}
export function domainList() {
  const cfg = getSetting<any>("plus", {});
  const known: string[] = cfg.domains ?? (process.env.GW_DOMAINS || "").split(",").map((x) => x.trim()).filter(Boolean);
  const rows = db.query("SELECT * FROM domains").all() as any[];
  const by = new Map(rows.map((r) => [r.host, r]));
  const hosts = [...new Set([...known, ...rows.map((r) => r.host)])];
  return hosts.map((h) => {
    const r = by.get(h);
    const idle = r ? Date.now() - r.last_at : null;
    return { host: h, last_at: r?.last_at ?? null, n: r?.n ?? 0, primary: h === (cfg.primary || (process.env.GW_DOMAINS || "").split(",")[0]?.trim() || ""), stale: idle == null ? null : idle > 3 * 86400000 };
  });
}

// ---------- 新平台提醒（上游插件更新后启动时比对） ----------
export async function newProviders() {
  const now = providers();
  const known = getSetting<string[] | null>("known_providers", null);
  setSetting("known_providers", now);
  if (!known) return [];
  const fresh = now.filter((p) => !known.includes(p));
  if (fresh.length) {
    const list = fresh.map((p) => `- ${providerMeta(p)?.name || PROVIDER_ZH[p]?.name || p}${providerMeta(p)?.checkin ? "（支持签到）" : ""}`).join("\n");
    const ups = getSetting<any[]>("updates", []);
    if (ups[0]) ups[0].newProviders = fresh, setSetting("updates", ups);
    await notifyAll({ title: `上游新增 ${fresh.length} 个平台`, text: `${list}\n到「渠道账号」里可以添加账号。`, short: `新增平台${fresh.length}个` }).catch(() => {});
  }
  return fresh;
}

// ---------- 异地登录提醒 ----------
export async function loginAlert(ip: string, ua: string) {
  if (!ip) return;
  const seenIp = db.query("SELECT COUNT(*) n FROM login_log WHERE ok = 1 AND ip = ? AND at < ?").get(ip, Date.now() - 5000) as any;
  const any = db.query("SELECT COUNT(*) n FROM login_log WHERE ok = 1 AND at < ?").get(Date.now() - 5000) as any;
  if (!any.n || seenIp.n) return; // 第一次使用或者老 IP 都不提醒
  const when = new Date(Date.now() + HK).toISOString().slice(0, 16).replace("T", " ");
  await notifyAll({ title: "后台在新 IP 登录", text: `时间：${when}\nIP：${ip}\n设备：${ua.slice(0, 80) || "未知"}\n不是你本人的话，请立刻改密码并开启两步验证。`, short: "后台新IP登录" }).catch(() => {});
}

export { OUTCOME_ZH };

// ---------- 0.6.1 定时探测与签到唤醒（后台可选，推送到 Cloudflare Worker 的 KV） ----------
// probeMin：健康探测间隔（分钟），0 = 关闭。InstaBox 免费版：间隔 < 30 分钟会让机器一直醒着，跑满运行时长后被强制冷却
// mode：auto = 按签到计划自动生成唤醒时刻；custom = 用 times（北京时间 HH:MM，必须是 5 分钟的整数倍）
export type WakeCfg = { probeMin: number; alert: boolean; life: boolean; mode: "auto" | "custom"; times: string[] };
export const PROBE_CHOICES = [0, 20, 30, 60, 120, 240, 360];
export function wakeCfg(): WakeCfg {
  return { probeMin: 20, alert: true, life: true, mode: "auto", times: [], ...getSetting<Partial<WakeCfg>>("wake", {}) } as WakeCfg;
}
const hm = (m: number) => `${String(Math.floor((((m % 1440) + 1440) % 1440) / 60)).padStart(2, "0")}:${String((((m % 1440) + 1440) % 1440) % 60).padStart(2, "0")}`;
const tmin = (t: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const ceil5 = (m: number) => Math.ceil(m / 5) * 5;
export function autoWakeTimes(): string[] {
  const s = { enabled: true, time: "08:30", retry: true, jitter: 15, makeup: "22:00", windows: { "qoder-cn": "10:01", qoder: "10:01", zcode: "19:01" }, ...getSetting<any>("schedule", {}) };
  s.windows = { "qoder-cn": "10:01", qoder: "10:01", zcode: "19:01", ...(s.windows || {}) };
  const out = new Set<number>();
  const st = tmin(s.time);
  if (Number.isFinite(st)) {
    out.add(ceil5(st));
    if ((s.jitter || 0) > 25) out.add(ceil5(st + s.jitter)); // 推迟超过空闲暂停时间时，到点再叫一次
    if (s.retry) for (let h = 1; h <= 4; h++) out.add(ceil5(st) + h * 60);
  }
  for (const t of Object.values(s.windows || {})) if (Number.isFinite(tmin(t as string))) out.add(ceil5(tmin(t as string)));
  if (Number.isFinite(tmin(s.makeup))) out.add(ceil5(tmin(s.makeup)));
  return [...out].map((m) => m % 1440).sort((a, b) => a - b).map(hm);
}
export function wakeTimes(c = wakeCfg()): string[] {
  return c.mode === "custom" ? c.times : autoWakeTimes();
}
export function saveWakeCfg(b: any) {
  const cur = wakeCfg();
  const next: WakeCfg = { ...cur };
  if (b.probeMin !== undefined) next.probeMin = PROBE_CHOICES.includes(Number(b.probeMin)) ? Number(b.probeMin) : cur.probeMin;
  if (b.alert !== undefined) next.alert = !!b.alert;
  if (b.life !== undefined) next.life = !!b.life;
  if (b.mode === "auto" || b.mode === "custom") next.mode = b.mode;
  if (b.times !== undefined) {
    const raw = Array.isArray(b.times) ? b.times : String(b.times).split(/[\s,，、]+/);
    const bad: string[] = [];
    const ok = new Set<number>();
    for (const t of raw.map((x: any) => String(x).trim()).filter(Boolean)) {
      const m = tmin(t);
      if (!Number.isFinite(m) || m >= 1440 || m % 5) bad.push(t);
      else ok.add(m);
    }
    if (bad.length) throw new Error(`这些时间不对：${bad.join("、")}（要写成 HH:MM，分钟是 5 的倍数，如 08:30、10:05）`);
    if (ok.size > 48) throw new Error("唤醒时刻最多 48 个");
    next.times = [...ok].sort((a, b) => a - b).map(hm);
  }
  if (next.mode === "custom" && !next.times.length) throw new Error("自定义模式至少填一个唤醒时刻");
  setSetting("wake", next);
  return next;
}
// 推给 Worker：北京时间换成 UTC
export async function syncWake() {
  const c = wakeCfg();
  const wakeUTC = wakeTimes(c).map((t) => hm(tmin(t) - 480));
  const body = { wakeUTC, probeMin: c.probeMin, alert: c.alert, life: c.life, at: Date.now() };
  await worker("/__gw/schedcfg", { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  setSetting("wake_sync", { at: Date.now(), ok: true });
  return body;
}
export async function wakeStatus() {
  const c = wakeCfg();
  let worker_: any = null;
  let err = "";
  try {
    worker_ = await (await worker("/__gw/schedcfg")).json();
  } catch (e: any) {
    err = e?.message ?? String(e);
  }
  return { ...c, effective: wakeTimes(c), auto: autoWakeTimes(), worker: worker_, workerErr: err, choices: PROBE_CHOICES };
}
