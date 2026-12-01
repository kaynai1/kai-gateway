// 0.4.7：通知铃铛（站内提醒）、两步验证（TOTP）、登录记录、上游插件更新记录
import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { allChannels, db, getSetting, setSetting } from "./db";
import { providerMeta, providers } from "./host";
import { OUTCOME_ZH } from "./i18n";
import { beijingDay, lastCheckin } from "./scheduler";
import { exhaustedOf, mainReading } from "./quota";
import { isCustom } from "./custom";
import { decStr, encStr } from "./plus";

db.exec(`CREATE TABLE IF NOT EXISTS login_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  ip TEXT,
  ua TEXT,
  ok INTEGER NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS login_log_at ON login_log(at);`);

// ---------- 登录记录 ----------
export function logLogin(ip: string, ua: string, ok: boolean, reason = "") {
  db.query("INSERT INTO login_log (at, ip, ua, ok, reason) VALUES (?, ?, ?, ?, ?)").run(Date.now(), ip, ua.slice(0, 300), ok ? 1 : 0, reason);
  db.query("DELETE FROM login_log WHERE at < ?").run(Date.now() - 90 * 86400000);
}
export function loginLog(limit = 50) {
  return db.query("SELECT at, ip, ua, ok, reason FROM login_log ORDER BY at DESC LIMIT ?").all(limit);
}

// ---------- TOTP（RFC 6238，SHA1，6 位，30 秒） ----------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function b32encode(buf: Buffer) {
  let bits = 0, val = 0, out = "";
  for (const b of buf) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s: string) {
  const clean = s.replace(/=+$/, "").replace(/\s/g, "").toUpperCase();
  let bits = 0, val = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) continue;
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export function totp(secret: string, t = Date.now(), step = 0) {
  const counter = Math.floor(t / 30000) + step;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
type TwoFA = { enabled?: boolean; secret?: string; pending?: string; lastStep?: number };
// 0.5：两步验证密钥加密存库（密钥在 .env 的 GW_BACKUP_KEY）
const tfa = (): TwoFA => {
  const v = getSetting<TwoFA>("admin2fa", {});
  return { ...v, secret: v.secret ? decStr(v.secret) : v.secret, pending: v.pending ? decStr(v.pending) : v.pending };
};
const saveTfa = (v: TwoFA) => setSetting("admin2fa", { ...v, secret: v.secret ? encStr(v.secret) : v.secret, pending: v.pending ? encStr(v.pending) : v.pending });
// 旧版明文的密钥，启动时顺手加密
try {
  const raw = getSetting<TwoFA>("admin2fa", {});
  if ((raw.secret && !raw.secret.startsWith("enc:")) || (raw.pending && !raw.pending.startsWith("enc:"))) saveTfa(raw);
} catch {}
export const twoFAEnabled = () => !!tfa().enabled && !!tfa().secret;

// 前后各容 1 个时间窗；同一个时间窗的码只能用一次
export function verifyTotp(code: string, secret = tfa().secret || "", consume = true) {
  const c = String(code ?? "").replace(/\D/g, "");
  if (c.length !== 6 || !secret) return false;
  const now = Date.now();
  const base = Math.floor(now / 30000);
  for (const s of [0, -1, 1]) {
    if (totp(secret, now, s) === c) {
      if (consume) {
        const st = tfa();
        if (st.lastStep && base + s <= st.lastStep) return false;
        saveTfa({ ...st, lastStep: base + s });
      }
      return true;
    }
  }
  return false;
}
export function twoFASetup(username: string, issuer: string) {
  const st = tfa();
  const secret = b32encode(randomBytes(20));
  saveTfa({ ...st, pending: secret });
  const label = encodeURIComponent(`${issuer}:${username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  return { secret, uri };
}
export function twoFAEnable(code: string) {
  const st = tfa();
  if (!st.pending) return "请先点「开启」生成二维码";
  if (!verifyTotp(code, st.pending, false)) return "验证码不对，确认手机时间准确后再试";
  saveTfa({ enabled: true, secret: st.pending });
  return "";
}
export function twoFADisable() {
  setSetting("admin2fa", {});
}

// ---------- 上游插件更新记录 ----------
type Upd = { at: number; from: string; to: string; subjects: string[] };
async function git(args: string[]) {
  const p = Bun.spawn(["git", "-C", join(import.meta.dir, "..", "..", "ref", "plugins"), ...args], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  return (await p.exited) === 0 ? out.trim() : "";
}
export async function trackPluginRev() {
  try {
    const head = await git(["rev-parse", "HEAD"]);
    if (!head) return;
    const prev = getSetting<{ rev?: string; at?: number }>("plugins_rev", {});
    if (prev.rev === head) return;
    if (prev.rev) {
      const subjects = (await git(["log", "--format=%cs %s", `${prev.rev}..${head}`])).split("\n").filter(Boolean).slice(0, 30);
      const list = getSetting<Upd[]>("updates", []);
      list.unshift({ at: Date.now(), from: prev.rev.slice(0, 7), to: head.slice(0, 7), subjects });
      setSetting("updates", list.slice(0, 20));
    }
    setSetting("plugins_rev", { rev: head, at: Date.now() });
  } catch {}
}
export function updatesInfo() {
  const rev = getSetting<{ rev?: string; at?: number }>("plugins_rev", {});
  return { rev: rev.rev?.slice(0, 7) || "", list: getSetting<Upd[]>("updates", []) };
}

// ---------- 站内提醒 ----------
// 每条带稳定 id，前端记住已读；条件消失后自动消失
export function alerts() {
  const out: { id: string; level: "bad" | "warn"; title: string; text: string; go: string }[] = [];
  const today = beijingDay();
  const ids = new Set(providers());
  const name = (c: any) => c.name || c.user_label || c.key;
  const pname = (p: string) => providerMeta(p)?.name || p;
  for (const c of allChannels()) {
    if (!c.enabled || (!ids.has(c.provider) && !isCustom(c))) continue;
    const err = c.last_error || "";
    const relogin = c.fail_count >= 2 && /\b(401|403)\b|未登录|登录.*(失效|过期)|token.*(expired|invalid)|unauthori[sz]ed|refresh/i.test(err);
    if (relogin) out.push({ id: `relogin:${c.key}:${c.last_error_at}`, level: "bad", title: `${pname(c.provider)} 需要重新登录`, text: `${name(c)}：${err.slice(0, 80)}`, go: "channels" });
    else if (c.fail_count >= 3) out.push({ id: `err:${c.key}:${c.last_error_at}`, level: "bad", title: `${pname(c.provider)} 连续出错`, text: `${name(c)}：${err.slice(0, 80) || "连续失败"}`, go: "channels" });
    if (!isCustom(c) && providerMeta(c.provider)?.checkin && c.checkin_enabled) {
      const l = lastCheckin(c.key);
      if (l?.day === today && ["failed", "captcha"].includes(l.outcome)) out.push({ id: `ck:${c.key}:${today}:${l.outcome}`, level: "warn", title: `${pname(c.provider)} 签到${OUTCOME_ZH[l.outcome] ?? l.outcome}`, text: name(c), go: "checkin" });
    }
    try {
      const u = c.usage_cache ? JSON.parse(c.usage_cache) : null;
      const ex = exhaustedOf(c.key);
      const r = mainReading(u);
      if (ex) out.push({ id: `spent:${c.key}:${ex.at}`, level: "bad", title: `${pname(c.provider)} 额度已用完`, text: `${name(c)}：${ex.why}，已暂停派单`, go: "channels" });
      else if (r?.lim && isFinite(r.left) && r.left / r.lim < 0.1) out.push({ id: `quota:${c.key}:${today}`, level: "warn", title: `${pname(c.provider)} 额度快用完`, text: r.unit === "%" ? `${name(c)}：剩 ${Math.round(r.left)}%` : `${name(c)}：剩 ${Math.round(r.left * 10) / 10} / ${r.lim}`, go: "channels" });
    } catch {}
  }
  const soon = Date.now() + 3 * 86400000;
  for (const t of db.query("SELECT id, name, expires_at, quota_limit, used FROM tokens WHERE enabled = 1").all() as any[]) {
    if (t.expires_at && t.expires_at < soon) out.push({ id: `tkexp:${t.id}:${t.expires_at}`, level: t.expires_at < Date.now() ? "bad" : "warn", title: t.expires_at < Date.now() ? "令牌已过期" : "令牌快到期", text: `${t.name}：${new Date(t.expires_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`, go: "tokens" });
    if (t.quota_limit && t.used >= t.quota_limit * 0.9) out.push({ id: `tkq:${t.id}:${t.quota_limit}`, level: "warn", title: "令牌额度快用完", text: `${t.name}：${t.used} / ${t.quota_limit}`, go: "tokens" });
  }
  const fails = (db.query("SELECT COUNT(*) n FROM login_log WHERE ok = 0 AND at > ?").get(Date.now() - 86400000) as any).n;
  if (fails >= 3) out.push({ id: `loginfail:${today}:${Math.floor(fails / 3)}`, level: "warn", title: "后台登录失败", text: `最近 24 小时失败 ${fails} 次`, go: "settings?tab=security" });
  return out;
}
