// 消息通知：多通道。模式：daily 每天一次结果（异常随时）/ every 每次有结果 / error 仅异常 / off
// 通道：QQ 机器人、邮箱（SMTP）、PushPlus、Server酱、Telegram、Bark、群机器人/Webhook
import { getSetting, setSetting } from "./db";
import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import * as net from "node:net";
import * as tls from "node:tls";

export type ChanId = "qqbot" | "email" | "pushplus" | "serverchan" | "telegram" | "bark" | "webhook";
export const CHANNELS: ChanId[] = ["qqbot", "email", "pushplus", "serverchan", "telegram", "bark", "webhook"];
export const CHAN_ZH: Record<ChanId, string> = {
  qqbot: "QQ 机器人",
  email: "邮箱",
  pushplus: "PushPlus（微信）",
  serverchan: "Server酱（微信）",
  telegram: "Telegram",
  bark: "Bark（iOS）",
  webhook: "群机器人 / Webhook",
};
// 敏感字段：接口只回显是否已填和打码预览
const SECRET: Record<ChanId, string[]> = {
  qqbot: ["secret"],
  email: ["pass"],
  pushplus: ["token"],
  serverchan: ["key"],
  telegram: ["botToken"],
  bark: ["url"],
  webhook: ["url"],
};
const FIELDS: Record<ChanId, string[]> = {
  qqbot: ["appId", "secret", "sandbox", "openid"],
  email: ["host", "port", "secure", "user", "pass", "from", "to"],
  pushplus: ["token", "topic"],
  serverchan: ["key"],
  telegram: ["botToken", "chatId", "apiBase"],
  bark: ["url"],
  webhook: ["kind", "url"],
};

export type NotifyCfg = {
  mode: "off" | "daily" | "every" | "error";
  serverchan?: string; // 旧版字段，迁移到 channels.serverchan.key
  lastDailyDay?: string;
  channels: Partial<Record<ChanId, Record<string, any>>>;
};

export function notifyCfg(): NotifyCfg {
  const n = getSetting<any>("notify", { mode: "off", channels: {} });
  n.channels ??= {};
  if (n.serverchan && !n.channels.serverchan) n.channels.serverchan = { enabled: true, key: n.serverchan };
  delete n.serverchan;
  return n as NotifyCfg;
}
export function saveNotify(n: NotifyCfg) {
  setSetting("notify", n);
}

const mask = (v: string) => (!v ? "" : v.length <= 10 ? v.slice(0, 2) + "…" : v.slice(0, 6) + "…" + v.slice(-4));

// 给后台看的配置（打码）
export function publicNotify() {
  const n = notifyCfg();
  const ch: any = {};
  for (const id of CHANNELS) {
    const c = n.channels[id] ?? {};
    const o: any = { enabled: !!c.enabled, label: CHAN_ZH[id] };
    for (const f of FIELDS[id]) {
      if (SECRET[id].includes(f)) {
        o["has_" + f] = !!c[f];
        o[f + "_preview"] = mask(String(c[f] ?? ""));
      } else o[f] = c[f] ?? "";
    }
    if (id === "qqbot") {
      o.bound = !!c.openid;
      o.boundAt = c.boundAt ?? null;
      o.lastMsgAt = c.lastMsgAt ?? null;
      o.openid = c.openid ? mask(c.openid) : "";
    }
    o.last = c.last ?? null;
    ch[id] = o;
  }
  return { mode: n.mode, channels: ch };
}

// 后台保存：空字符串 / "__keep__" = 不改，"__clear__" = 清空
export function updateNotify(body: any) {
  const n = notifyCfg();
  if (body.mode) n.mode = body.mode;
  for (const id of CHANNELS) {
    const b = body.channels?.[id];
    if (!b) continue;
    const c = (n.channels[id] ??= {});
    if (b.enabled !== undefined) c.enabled = !!b.enabled;
    for (const f of FIELDS[id]) {
      if (id === "qqbot" && f === "openid") {
        if (b.unbind) delete c.openid, delete c.boundAt, delete c.lastMsgId, delete c.lastMsgAt;
        continue;
      }
      const v = b[f];
      if (v === undefined || v === "__keep__") continue;
      if (SECRET[id].includes(f) && v === "") continue;
      if (v === "__clear__") delete c[f];
      else c[f] = typeof v === "string" ? v.trim() : v;
    }
    if (id === "qqbot" && (b.appId !== undefined || b.secret)) qqToken = undefined;
  }
  saveNotify(n);
}

// ---------- 发送 ----------
export type Msg = { title: string; text: string; short?: string };
const plain = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1");

export async function sendTo(id: ChanId, m: Msg, cfg?: Record<string, any>) {
  const c = cfg ?? notifyCfg().channels[id] ?? {};
  switch (id) {
    case "qqbot":
      return qqSend(c, `${m.title}\n${plain(m.text)}`);
    case "email":
      return smtpSend(c, m.title, plain(m.text));
    case "pushplus":
      return pushplus(c, m);
    case "serverchan":
      return serverchan(c.key, m.short ?? m.title, m.text);
    case "telegram":
      return telegram(c, `${m.title}\n\n${plain(m.text)}`);
    case "bark":
      return bark(c, m.title, plain(m.text));
    case "webhook":
      return webhook(c, m);
  }
}

// 发给所有已开启的通道；单个通道失败不影响其他
export async function notifyAll(m: Msg) {
  const n = notifyCfg();
  const out: { id: ChanId; ok: boolean; error?: string }[] = [];
  for (const id of CHANNELS) {
    const c = n.channels[id];
    if (!c?.enabled) continue;
    try {
      await sendTo(id, m, c);
      out.push({ id, ok: true });
    } catch (e: any) {
      out.push({ id, ok: false, error: e?.message ?? String(e) });
      console.log("[notify]", id, e?.message ?? e);
    }
  }
  const fresh = notifyCfg();
  for (const r of out) if (fresh.channels[r.id]) fresh.channels[r.id]!.last = { at: Date.now(), ok: r.ok, error: r.error ?? null };
  saveNotify(fresh);
  return out;
}
export function anyEnabled() {
  const n = notifyCfg();
  return CHANNELS.some((id) => n.channels[id]?.enabled);
}

async function jfetch(url: string, init: RequestInit & { json?: any } = {}) {
  const { json, ...rest } = init;
  const r = await fetch(url, {
    ...rest,
    method: rest.method ?? (json ? "POST" : "GET"),
    headers: { ...(json ? { "content-type": "application/json" } : {}), ...(rest.headers as any) },
    body: json ? JSON.stringify(json) : rest.body,
    signal: AbortSignal.timeout(15000),
  });
  const t = await r.text();
  let j: any = {};
  try {
    j = JSON.parse(t);
  } catch {}
  return { r, j, t };
}

export async function serverchan(key: string, title: string, desp: string) {
  if (!key) throw new Error("没有填 SendKey");
  const host = /^sctp(\d+)t/i.exec(key);
  const url = host ? `https://${host[1]}.push.ft07.com/send/${key}.send` : `https://sctapi.ftqq.com/${key}.send`;
  const { r, j } = await jfetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ title: title.slice(0, 32), desp }) });
  if (!r.ok || (j.code !== undefined && j.code !== 0)) throw new Error(j.message ?? j.info ?? `HTTP ${r.status}`);
}

async function pushplus(c: any, m: Msg) {
  if (!c.token) throw new Error("没有填 PushPlus token");
  const { r, j } = await jfetch("https://www.pushplus.plus/send", { json: { token: c.token, title: m.title, content: m.text, template: "markdown", ...(c.topic ? { topic: c.topic } : {}) } });
  if (!r.ok || j.code !== 200) throw new Error(j.msg ?? `HTTP ${r.status}`);
}

async function telegram(c: any, text: string) {
  if (!c.botToken || !c.chatId) throw new Error("需要 Bot Token 和 Chat ID");
  const base = (c.apiBase || "https://api.telegram.org").replace(/\/+$/, "");
  const { r, j } = await jfetch(`${base}/bot${c.botToken}/sendMessage`, { json: { chat_id: c.chatId, text: text.slice(0, 4000), disable_web_page_preview: true } });
  if (!r.ok || !j.ok) throw new Error(j.description ?? `HTTP ${r.status}`);
}

async function bark(c: any, title: string, body: string) {
  if (!c.url) throw new Error("没有填 Bark 地址");
  const u = c.url.replace(/\/+$/, "");
  const { r, j } = await jfetch(u, { json: { title, body, group: "聚合网关" } });
  if (!r.ok || (j.code !== undefined && j.code !== 200)) throw new Error(j.message ?? `HTTP ${r.status}`);
}

async function webhook(c: any, m: Msg) {
  if (!c.url) throw new Error("没有填 Webhook 地址");
  const kind = c.kind || (/qyapi\.weixin/.test(c.url) ? "wecom" : /dingtalk/.test(c.url) ? "dingtalk" : /feishu|larksuite/.test(c.url) ? "feishu" : "generic");
  const md = `**${m.title}**\n\n${m.text}`;
  const body =
    kind === "wecom" ? { msgtype: "markdown", markdown: { content: md } }
    : kind === "dingtalk" ? { msgtype: "markdown", markdown: { title: m.title, text: md } }
    : kind === "feishu" ? { msg_type: "text", content: { text: `${m.title}\n${plain(m.text)}` } }
    : { title: m.title, content: m.text, text: `${m.title}\n${plain(m.text)}` };
  const { r, j, t } = await jfetch(c.url, { json: body });
  const code = j.errcode ?? j.code ?? j.StatusCode;
  if (!r.ok || (code !== undefined && code !== 0)) throw new Error(j.errmsg ?? j.msg ?? (t.slice(0, 120) || `HTTP ${r.status}`));
}

// ---------- 邮箱：最小 SMTP 客户端（465 SSL / 587 STARTTLS） ----------
async function smtpSend(c: any, subject: string, text: string) {
  if (!c.host || !c.user || !c.pass) throw new Error("需要 SMTP 服务器、账号和授权码");
  const port = Number(c.port) || 465;
  const secure = c.secure === undefined || c.secure === "" ? port === 465 : !!c.secure && c.secure !== "false";
  const from = c.from || c.user;
  const to = String(c.to || c.user).split(/[,;\s]+/).filter(Boolean);
  let sock: net.Socket = secure ? tls.connect({ host: c.host, port, servername: c.host }) : net.connect({ host: c.host, port });
  sock.setTimeout(20000);
  let buf = "";
  let waiter: ((s: string) => void) | null = null;
  let failErr: Error | null = null;
  const attach = (s: net.Socket) => {
    s.on("data", (d) => {
      buf += d.toString("utf8");
      flush();
    });
    s.on("error", (e) => ((failErr = e), flush()));
    s.on("timeout", () => ((failErr = new Error("SMTP 连接超时")), flush(), s.destroy()));
  };
  const flush = () => {
    if (!waiter) return;
    if (failErr) return waiter("ERR");
    const lines = buf.split("\r\n");
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3} /.test(lines[i])) {
        const resp = lines.slice(0, i + 1).join("\n");
        buf = lines.slice(i + 1).join("\r\n");
        const w = waiter;
        waiter = null;
        return w(resp);
      }
    }
  };
  const read = () =>
    new Promise<string>((ok, no) => {
      waiter = (s) => (failErr ? no(failErr) : ok(s));
      flush();
    });
  const cmd = async (line: string | null, expect: number, hide = false) => {
    if (line !== null) sock.write(line + "\r\n");
    const r = await read();
    if (!r.split("\n").pop()!.startsWith(String(expect))) throw new Error(`SMTP ${hide ? "登录" : (line ?? "连接").split(" ")[0]} 失败：${r.split("\n").pop()}`);
    return r;
  };
  attach(sock);
  try {
    await cmd(null, 220);
    let ehlo = await cmd("EHLO kai-gateway", 250);
    if (!secure && /STARTTLS/i.test(ehlo)) {
      await cmd("STARTTLS", 220);
      sock.removeAllListeners("data");
      sock = tls.connect({ socket: sock, servername: c.host });
      sock.setTimeout(20000);
      attach(sock);
      await new Promise<void>((ok, no) => (sock.once("secureConnect", () => ok()), sock.once("error", no)));
      ehlo = await cmd("EHLO kai-gateway", 250);
    }
    await cmd("AUTH LOGIN", 334);
    await cmd(Buffer.from(c.user).toString("base64"), 334, true);
    await cmd(Buffer.from(c.pass).toString("base64"), 235, true);
    await cmd(`MAIL FROM:<${from.replace(/^.*<|>.*$/g, "")}>`, 250);
    for (const t of to) await cmd(`RCPT TO:<${t}>`, 250);
    await cmd("DATA", 354);
    const b64 = (s: string) => `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`;
    const body = Buffer.from(text.replace(/\r?\n/g, "\r\n")).toString("base64").replace(/.{76}/g, "$&\r\n");
    const msg = [
      `From: ${b64("聚合网关")} <${from.replace(/^.*<|>.*$/g, "")}>`,
      `To: ${to.join(", ")}`,
      `Subject: ${b64(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@kai-gateway>`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      body,
      ".",
    ].join("\r\n");
    await cmd(msg, 250);
    sock.write("QUIT\r\n");
  } finally {
    setTimeout(() => sock.destroy(), 500);
  }
}

// ---------- QQ 官方机器人（q.qq.com） ----------
let qqToken: { v: string; exp: number; app: string } | undefined;
async function qqAccess(c: any) {
  if (!c.appId || !c.secret) throw new Error("需要 AppID 和 AppSecret");
  if (qqToken && qqToken.app === c.appId && qqToken.exp > Date.now() + 60_000) return qqToken.v;
  const { j } = await jfetch("https://bots.qq.com/app/getAppAccessToken", { json: { appId: String(c.appId), clientSecret: c.secret } });
  if (!j.access_token) throw new Error(qqErr(j) || "获取 QQ 机器人凭证失败");
  qqToken = { v: j.access_token, exp: Date.now() + Number(j.expires_in || 7200) * 1000, app: c.appId };
  return qqToken.v;
}
function qqErr(j: any) {
  const m = j?.message ?? j?.msg ?? "";
  const code = j?.code ?? j?.err_code;
  if (/whitelist|白名单/i.test(m) || code === 11298) return "服务器 IP 不在 QQ 机器人的 IP 白名单里，去 q.qq.com 开发管理里添加";
  if (code === 40034102 || /主动消息/.test(m)) return "QQ 不允许这条主动消息（检查机器人资料卡里「允许主动发送」是否打开，或先私聊机器人一句）";
  return m ? `${m}${code ? `（${code}）` : ""}` : "";
}
async function qqSend(c: any, content: string) {
  if (!c.openid) throw new Error("还没绑定：先在 QQ 里私聊机器人发一句话");
  const tok = await qqAccess(c);
  const base = c.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
  const post = (extra: any) =>
    jfetch(`${base}/v2/users/${c.openid}/messages`, { headers: { authorization: `QQBot ${tok}` }, json: { content: content.slice(0, 1800), msg_type: 0, msg_seq: Math.floor(Math.random() * 1e6) + 1, ...extra } });
  // 1 小时内收到过你的消息 → 被动回复最稳；否则主动消息；再不行用互动召回
  const tries: any[] = [];
  if (c.lastMsgId && Date.now() - (c.lastMsgAt || 0) < 55 * 60_000) tries.push({ msg_id: c.lastMsgId });
  tries.push({}, { is_wakeup: true });
  let err = "";
  for (const extra of tries) {
    const { r, j } = await post(extra);
    if (r.ok && (j.id || j.timestamp || !j.code)) return;
    err = qqErr(j) || `HTTP ${r.status}`;
  }
  throw new Error(err);
}

// 回调签名：密钥重复补足 32 字节作 Ed25519 种子
function qqKeys(secret: string) {
  let seed = secret;
  while (seed.length < 32) seed += secret;
  const raw = Buffer.from(seed.slice(0, 32), "utf8");
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), raw]), format: "der", type: "pkcs8" });
  return { priv, pub: createPublicKey(priv) };
}

// POST /qqbot/callback（QQ 开放平台「回调地址」）
export async function qqCallback(req: Request, reply: (openid: string, text: string) => Promise<string>): Promise<Response> {
  const n = notifyCfg();
  const c = n.channels.qqbot ?? {};
  const raw = await req.text();
  let body: any = {};
  try {
    body = JSON.parse(raw);
  } catch {}
  if (!c.secret) return Response.json({ error: "QQ 机器人未配置" }, { status: 503 });
  const { priv, pub } = qqKeys(c.secret);
  if (body.op === 13) {
    const d = body.d ?? {};
    const sig = edSign(null, Buffer.from(String(d.event_ts) + String(d.plain_token)), priv).toString("hex");
    return Response.json({ plain_token: d.plain_token, signature: sig });
  }
  const sigHex = req.headers.get("x-signature-ed25519") ?? "";
  const ts = req.headers.get("x-signature-timestamp") ?? "";
  let ok = false;
  try {
    ok = !!sigHex && edVerify(null, Buffer.from(ts + raw), pub, Buffer.from(sigHex, "hex"));
  } catch {}
  if (!ok) return Response.json({ error: "bad signature" }, { status: 401 });
  if (body.op === 0 && (body.t === "C2C_MESSAGE_CREATE" || body.t === "FRIEND_ADD" || body.t === "C2C_MSG_RECEIVE")) {
    const d = body.d ?? {};
    const openid = d.author?.user_openid ?? d.openid;
    if (openid) {
      const fresh = notifyCfg();
      const q = (fresh.channels.qqbot ??= {});
      const first = q.openid !== openid;
      q.openid = openid;
      q.boundAt = first ? Date.now() : q.boundAt ?? Date.now();
      if (body.t === "C2C_MESSAGE_CREATE" && d.id) (q.lastMsgId = d.id), (q.lastMsgAt = Date.now());
      saveNotify(fresh);
      if (body.t === "C2C_MESSAGE_CREATE" && d.id) {
        const text = await reply(openid, String(d.content ?? "").trim()).catch((e) => "出错了：" + (e?.message ?? e));
        const prefix = first ? "已绑定，签到结果会发到这里。\n" : "";
        qqAccess(q)
          .then((tok) =>
            jfetch(`${q.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com"}/v2/users/${openid}/messages`, {
              headers: { authorization: `QQBot ${tok}` },
              json: { content: (prefix + text).slice(0, 1800), msg_type: 0, msg_id: d.id, msg_seq: 1 },
            }),
          )
          .catch((e) => console.log("[qqbot] reply", e?.message ?? e));
      }
    }
  }
  return Response.json({ op: 12 });
}
