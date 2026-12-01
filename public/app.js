/* 聚合网关后台 —— 原生 JS 单页 */
"use strict";

// ---------- 小工具 ----------
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ICONS = {
  db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  download: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>',
  upload: '<path d="M12 21V9"/><path d="M7 14l5-5 5 5"/><path d="M5 3h14"/>',
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  layers: '<path d="M12 2l10 5-10 5L2 7z"/><path d="M2 12l10 5 10-5"/><path d="M2 17l10 5 10-5"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="3"/><path d="M16 2v4M8 2v4M3 10h18"/><path d="M9 15l2 2 4-4"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3L21 2M17 6l3 3M14 9l2 2"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  cube: '<path d="M21 16V8l-9-5-9 5v8l9 5z"/><path d="M3.3 7L12 12l8.7-5M12 22V12"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/>',
  moon: '<path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 012-2h10"/>',
  play: '<path d="M6 4l14 8-14 8z"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  logout: '<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"/>',
  refresh: '<path d="M21 12a9 9 0 11-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  zap: '<path d="M13 2L3 14h9l-1 8 10-12h-9z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  link: '<path d="M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.7-1.7"/>',
  bell: '<path d="M18 8a6 6 0 00-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 01-3.4 0"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  alert: '<path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0zM12 9v4M12 17h.01"/>',
  msg: '<path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 016.5 17H20V3H6.5A2.5 2.5 0 004 5.5z"/><path d="M4 19.5V21h16"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
};
const ic = (n, cls = "") => `<svg class="i ${cls}" viewBox="0 0 24 24">${ICONS[n] || ""}</svg>`;

async function api(path, body, method) {
  const opt = body === undefined && !method ? {} : { method: method || "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) };
  const r = await fetch(path, opt);
  if (r.status === 401 && path !== "/api/auth/login") {
    S.user = null;
    render();
    throw new Error("登录已失效，请重新登录");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok && j.error) throw new Error(j.error);
  return j;
}

function toast(title, text = "", kind = "ok") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `${ic(kind === "ok" ? "check" : "alert")}<div><b>${esc(title)}</b>${text ? `<span>${esc(text)}</span>` : ""}</div>`;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "ok" ? 2600 : 5200);
}
const fail = (e) => toast("操作失败", e?.message || String(e), "bad");

function copy(text, label = "已复制") {
  const done = () => toast(label, text.length > 60 ? text.slice(0, 60) + "…" : text);
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  const t = document.createElement("textarea");
  t.value = text;
  document.body.appendChild(t);
  t.select();
  try { document.execCommand("copy"); done(); } catch { toast("复制失败", "请手动复制", "bad"); }
  t.remove();
}

const fmtNum = (n) => {
  n = Number(n || 0);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
  return n.toLocaleString("zh-CN");
};
const pad = (n) => String(n).padStart(2, "0");
function fmtTime(ts, withDate = true) {
  if (!ts) return "—";
  const d = new Date(ts);
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withDate ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${t}` : t;
}
function ago(ts) {
  if (!ts) return "从未";
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "刚刚";
  if (s < 3600) return Math.floor(s / 60) + " 分钟前";
  if (s < 86400) return Math.floor(s / 3600) + " 小时前";
  return Math.floor(s / 86400) + " 天前";
}
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const OUT_TAG = { claimed: "ok", done: "ok", ineligible: "", inactive: "", captcha: "warn", failed: "bad" };
const OUT_ZH = { claimed: "签到成功", done: "今日已签", ineligible: "不可签到", inactive: "暂无活动", captcha: "需验证码", failed: "失败" };

// ---------- 状态 ----------
const S = {
  user: undefined,
  view: (location.hash.slice(2) || "dashboard").split("?")[0],
  settings: null,
  providers: [],
  filter: { status: "all", provider: "all", q: "" },
  logs: { page: 1, model: "", channel: "", token: "", status: "" },
  menu: false,
  bell: false,
  alerts: [],
};
const VIEWS = [
  ["dashboard", "数据看板", "home"],
  ["channels", "渠道账号", "layers"],
  ["checkin", "签到中心", "calendar"],
  ["tokens", "令牌管理", "key"],
  ["logs", "使用日志", "list"],
  ["stats", "用量统计", "chart"],
  ["models", "模型广场", "cube"],
  ["settings", "系统设置", "settings"],
];
window.addEventListener("hashchange", () => {
  S.bell = false;
  loadAlerts(true);
  S.view = (location.hash.slice(2) || "dashboard").split("?")[0];
  S.menu = false;
  render();
});
const dirtyForms = () => [...document.querySelectorAll(".card.dirty")];
const go = (v) => {
  if (dirtyForms().length && !confirm("有未保存的修改，离开后会丢失。确定离开吗？")) return;
  location.hash = "#/" + v;
};
window.addEventListener("beforeunload", (e) => { if (dirtyForms().length) { e.preventDefault(); e.returnValue = ""; } });
// 表单改动后提示「有未保存的修改」
function markDirty(e) {
  const card = e.target.closest?.(".card[data-form]");
  if (!card || e.target.type === "file") return;
  card.classList.add("dirty");
  const m = /^nt-(\w+)-enabled$/.exec(e.target.id || "");
  if (m) {
    const tag = card.querySelector(`[data-en-tag="${m[1]}"]`);
    if (tag) {
      const was = tag.dataset.was === "1", now = e.target.checked;
      tag.className = "tag " + (now === was ? (now ? "ok" : "") : "warn");
      tag.textContent = now === was ? (now ? "已开启" : "未开启") : now ? "待保存：开启" : "待保存：关闭";
    }
  }
}
document.addEventListener("input", markDirty);
document.addEventListener("change", markDirty);

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("gw-theme", t);
  render();
}
const isDark = () => document.documentElement.dataset.theme === "dark";

// ---------- 外框 ----------
function noticeBar() {
  const n = S.settings?.site?.notice;
  return `<div class="notice-bar"><b>仅供个人使用</b><span class="hide-m">${esc(n || "只接入你本人的账号，请遵守各平台规则，合理使用")}</span></div>`;
}

// 站点图标：设置里上传过就用上传的
function logoURL() {
  const v = S.settings?.brand?.v || S.pub?.v || 0;
  return (S.settings?.brand?.hasLogo || S.pub?.hasLogo) ? `/site-logo?v=${v}` : "/logo.svg";
}
function applyBrand() {
  const title = S.settings?.site?.title || S.pub?.title || "聚合网关";
  document.title = title;
  let l = document.querySelector('link[rel="icon"]');
  if (l) l.href = logoURL();
}

function shell(inner) {
  const title = S.settings?.site?.title || "聚合网关";
  const nav = VIEWS.map(([v, name, i]) => `<button class="${S.view === v ? "on" : ""}" onclick="go('${v}')">${ic(i)}${name}</button>`).join("");
  return `${noticeBar()}
  <header class="header">
    <div class="header-in">
      <div class="brand">
        <img src="${logoURL()}" alt="" />
        <div><div class="brand-name">${esc(title)}</div><div class="brand-sub"><i class="dot"></i>${esc(S.settings?.site?.subtitle || "运行中")} · v${esc(S.user?.version || "")}${updBadge()}</div></div>
      </div>
      <nav class="nav">${nav}</nav>
      <div class="header-right">
        <button class="btn sm hide-m" title="Base URL 与客户端配置" onclick="openConnect()">${ic("link")}接入</button>
        <div style="position:relative">
          <button class="icon-btn bell" title="提醒" onclick="S.bell=!S.bell;S.menu=false;render()">${ic("bell")}${unread().length ? `<i class="badge-dot">${unread().length > 9 ? "9+" : unread().length}</i>` : ""}</button>
          ${S.bell ? bellPanel() : ""}
        </div>
        <button class="icon-btn" title="切换深浅色" onclick="setTheme(isDark() ? 'light' : 'dark')">${ic(isDark() ? "sun" : "moon")}</button>
        <div style="position:relative">
          <button class="avatar${S.settings?.brand?.hasAvatar ? " has-img" : ""}" onclick="S.menu=!S.menu;S.bell=false;render()">${S.settings?.brand?.hasAvatar ? `<img src="/site-avatar?v=${S.settings.brand.v}" alt="" />` : esc((S.user?.username || "A")[0].toUpperCase())}</button>
          ${S.menu ? `<div class="menu">
            <div style="padding:8px 10px" class="small muted">管理员 <b style="color:var(--text)">${esc(S.user?.username)}</b></div>
            <div class="sep"></div>
            <button onclick="S.menu=false;openPassword()">${ic("lock")}修改账号密码</button>
            <button onclick="S.menu=false;go('settings?tab=security')">${ic("shield")}两步验证<span class="spacer"></span><span class="tag ${S.user?.twofa ? "ok" : ""}" style="margin-left:auto">${S.user?.twofa ? "已开启" : "未开启"}</span></button>
            <button onclick="S.menu=false;openLogins()">${ic("clock")}登录记录</button>
            <button onclick="S.menu=false;go('settings')">${ic("settings")}系统设置</button>
            <div class="sep"></div>
            <button onclick="logout()">${ic("logout")}退出登录</button>
          </div>` : ""}
        </div>
      </div>
    </div>
    <div class="mobile-nav">${nav}</div>
  </header>
  <main class="page" id="page">${inner}</main>
  <div class="footer">© ${new Date().getFullYear()} ${esc(title)} · 自托管 · 仅供个人学习与研究使用</div>`;
}

async function logout() {
  await api("/api/auth/logout", {}).catch(() => {});
  S.user = null;
  render();
}

// ---------- 登录页 ----------
function loginPage() {
  return `${noticeBar()}
  <div class="login-wrap">
    <div class="card login-card">
      <div class="brand"><img src="${logoURL()}" alt="" /><div><div class="brand-name">${esc(S.pub?.title || "聚合网关")}</div><div class="brand-sub" style="display:flex">${esc(S.pub?.subtitle || "自托管 · 多渠道聚合 · OpenAI 兼容")}</div></div></div>
      <form onsubmit="doLogin(event)">
        <div class="field"><label>账号</label><div class="input-icon">${ic("user")}<input class="input" id="lu" placeholder="请输入管理员账号" value="admin" autocomplete="username" /></div></div>
        <div class="field"><label>密码</label><div class="input-icon">${ic("lock")}<input class="input" id="lp" type="password" placeholder="请输入密码" autocomplete="current-password" /><button type="button" class="eye" onclick="const i=$('#lp');i.type=i.type==='password'?'text':'password'">${ic("eye")}</button></div></div>
        <div class="field" id="l2fa" style="display:none"><label>两步验证码</label><div class="input-icon">${ic("shield")}<input class="input" id="lc" inputmode="numeric" maxlength="6" placeholder="手机验证器里的 6 位数字" autocomplete="one-time-code" /></div></div>
        <div class="row" style="margin:4px 0 18px"><label class="check"><input type="checkbox" id="lr" checked />记住我（7 天）</label><span class="spacer"></span><span class="small muted">忘记密码？在服务器上重置</span></div>
        <button class="btn primary lg block" id="lbtn">登录 →</button>
        <div id="lerr" class="small" style="color:var(--bad);text-align:center;margin-top:10px;min-height:20px"></div>
      </form>
      <div class="callout info" style="margin-top:6px"><span class="t small">本后台只有管理员一个账号。登录后可添加各平台账号、创建 API Key、查看签到与调用记录。</span></div>
    </div>
    <div class="login-panel">
      <div class="lp-top"><span class="pill"><i></i>安全访问入口</span><span class="pill">版本 0.4</span></div>
      <h1>一个地址，用遍所有账号</h1>
      <p class="lead">把你在各家 AI 编程工具的账号登录进来，聚合成一个 OpenAI 兼容接口，每天自动签到领额度。</p>
      <div class="lp-box">
        <b style="color:#fff">已支持的渠道</b>
        <div class="provider-logos"><span>WorkBuddy</span><span>Loomy 讯飞</span><span>书生·端砚</span><span>Qoder 国内版</span><span>TRAE 国内版</span><span>ZCode 智谱</span><span>OpenCode Zen</span></div>
      </div>
      <div class="lp-box">
        <div class="row"><b style="color:#fff">使用指南</b><span class="spacer"></span><span class="small" style="color:#7dd3fc">4 步接入</span></div>
        <div class="lp-steps">
          <div class="lp-step"><span class="n">1</span><div><b>登录后台</b><span>用管理员账号进入</span></div></div>
          <div class="lp-step"><span class="n">2</span><div><b>添加渠道账号</b><span>各平台扫码/短信/设备码登录</span></div></div>
          <div class="lp-step"><span class="n">3</span><div><b>创建令牌</b><span>生成 sk- 开头的 API Key</span></div></div>
          <div class="lp-step"><span class="n">4</span><div><b>接入客户端</b><span>填 Base URL 和 Key 即可</span></div></div>
        </div>
      </div>
    </div>
  </div>`;
}
async function doLogin(e) {
  e.preventDefault();
  const btn = $("#lbtn");
  btn.disabled = true;
  $("#lerr").textContent = "";
  try {
    const r = await api("/api/auth/login", { username: $("#lu").value.trim(), password: $("#lp").value, remember: $("#lr").checked, code: $("#lc").value.trim() || undefined });
    if (r?.need2fa) {
      $("#l2fa").style.display = "";
      $("#lc").focus();
      $("#lerr").textContent = "请输入两步验证码";
      return;
    }
    await boot();
    toast("登录成功", "欢迎回来");
  } catch (err) {
    $("#lerr").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- 渠道外观 ----------
function plogo(p, size = 42) {
  const letter = esc((p.name || p.id || "?").replace(/^OpenCode /, "O")[0]);
  return `<span class="plogo" style="width:${size}px;height:${size}px;background:${esc(p.color || "#3b82f6")}">${letter}</span>`;
}
const provOf = (id) => S.providers.find((p) => p.id === id) || { id, name: id, color: "#64748b", channels: [] };
const chanName = (c) => c.name || c.user_label || c.key;

// ---------- 数据看板 ----------
// ---- 数据看板：总量额度 ----
// 每个账号取一个「剩余 / 总量」：有上限的主窗口优先；只有文字的窗口把数字加起来（如 Loomy 每日 + 永久）
function quotaOf(u) {
  if (!u) return null;
  const wins = (u.windows || []).filter((w) => !/estimated|估算/i.test(w.name || ""));
  const lim = wins.filter((w) => typeof w.limit === "number" && w.limit > 0 && typeof w.amount === "number");
  const main = lim.find((w) => !w.aside) || lim[lim.length - 1];
  if (main) return { left: Math.max(0, main.limit - main.amount), limit: main.limit };
  const bal = wins.filter((w) => typeof w.balance === "number");
  if (bal.length) return { left: bal.reduce((a, w) => a + w.balance, 0), limit: null };
  // 只有百分比的订阅不计入合计（单位不同），列表里显示剩余百分比
  const pw = wins.filter((w) => typeof w.used === "number" && !w.aside);
  if (pw.length) return { left: 0, limit: null, pctLeft: Math.max(0, 100 - Math.max(...pw.map((w) => w.used))) };
  const nums = wins.map((w) => parseFloat(String(w.display || "").replace(/,/g, ""))).filter((n) => isFinite(n));
  if (nums.length) return { left: nums.reduce((a, n) => a + n, 0), limit: null };
  return null;
}
function quotaPanel() {
  const rows = [];
  for (const p of S.providers || []) for (const c of p.channels || []) {
    if (!c.enabled || !p.usage) continue;
    const q = quotaOf(c.usage);
    rows.push({ p, c, q, err: !q && c.usage?.error });
  }
  if (!rows.length) return "";
  const ok = rows.filter((r) => r.q);
  const left = ok.reduce((a, r) => a + r.q.left, 0);
  const capped = ok.filter((r) => r.q.limit);
  const capL = capped.reduce((a, r) => a + r.q.left, 0), capT = capped.reduce((a, r) => a + r.q.limit, 0);
  const pctLeft = capT ? Math.round((capL / capT) * 100) : null;
  const newest = Math.max(0, ...rows.map((r) => r.c.usage_at || 0));
  const max = Math.max(1, ...ok.map((r) => r.q.limit || r.q.left));
  const list = rows.sort((a, b) => (b.q?.left || 0) - (a.q?.left || 0)).map(({ p, c, q, err }) => {
    const w = q ? Math.max(2, Math.round(((q.limit || q.left) / max) * 100)) : 0;
    const fill = q && q.limit ? Math.round((q.left / q.limit) * 100) : 100;
    return `<div class="list-row">${plogo(p, 28)}<div style="min-width:0;flex:1">
      <div class="row"><b class="ellipsis">${esc(p.name)}</b><span class="small muted ellipsis">${esc(chanName(c))}</span><span class="spacer"></span><span class="small mono">${q ? (q.pctLeft != null ? `剩 ${Math.round(q.pctLeft)}%` : `${fmtQ(q.left)}${q.limit ? ` / ${fmtQ(q.limit)}` : ""}`) : `<span class="muted">${err ? "查询失败" : "暂无数据"}</span>`}</span>${c.guard?.exhaustedUntil > Date.now() ? ' <span class="tag bad">已用完</span>' : ""}</div>
      ${q ? `<div class="usage-bar" style="width:${w}%;margin-top:6px"><i style="width:${fill}%"></i></div>` : ""}
    </div></div>`;
  }).join("");
  return `<section class="sec card card-pad">
    <div class="row" style="margin-bottom:12px"><h3 style="font-size:16px">总量额度</h3><span class="tag brand">${ok.length} 个账号</span><span class="spacer"></span>${newest ? `<span class="small muted">更新于 ${esc(ago(newest))}</span>` : ""}<button class="btn sm" onclick="refreshQuota(this)">${ic("refresh")}刷新</button></div>
    <div class="grid g3" style="margin-bottom:14px">
      <div class="stat" style="padding:0"><div class="label">合计剩余</div><div class="num brand">${fmtQ(left)}</div><div class="hint">所有账号剩余积分相加</div></div>
      <div class="stat" style="padding:0"><div class="label">有上限的账号</div><div class="num">${fmtQ(capL)}<small> / ${fmtQ(capT)}</small></div><div class="hint">${pctLeft == null ? "—" : `还剩 ${pctLeft}%`}</div></div>
      <div class="stat" style="padding:0"><div class="label">无上限 / 钱包</div><div class="num">${fmtQ(left - capL)}</div><div class="hint">如 Loomy 每日 + 永久积分</div></div>
    </div>
    ${list}
    <div class="small muted" style="margin-top:10px">各平台积分不等价，合计只作参考；单个账号的细项在「渠道账号 → 额度详情」。</div>
  </section>`;
}
async function refreshQuota(btn) {
  await busy(btn, () => api("/api/channels/usage-refresh", { wait: true, maxAge: 0 })).catch(fail);
  usageKick = Date.now();
  render();
}

async function viewDashboard() {
  const [o] = await Promise.all([api("/api/overview"), loadProviders()]);
  const d = new Date();
  const first = o.channels.total === 0;
  const maxReq = Math.max(1, ...o.days.map((x) => x.requests));
  const maxM = Math.max(1, ...o.topModels.map((x) => x.n));
  const base = S.settings?.baseURL || location.origin + "/v1";
  let h = `<section class="sec">
    <div class="sec-head"><div><h2>今日概览</h2><p>先看今天的签到和调用，再处理有问题的账号。</p></div><span class="muted small">今天 · ${WEEK[new Date(o.today + "T12:00:00+08:00").getUTCDay()]} · ${esc(o.today)}</span></div>
    <div class="grid g4">
      <div class="card stat"><div class="label">${ic("layers")}渠道账号</div><div class="num">${o.channels.enabled}<small> / ${o.channels.total}</small></div><div class="hint">${o.channels.providers} 个平台 · 启用 / 全部</div></div>
      <div class="card stat"><div class="label">${ic("calendar")}今日已签</div><div class="num ok">${o.checkin.signed}<small> / ${o.checkin.total}</small></div><div class="hint">${o.checkin.total ? "参与自动签到的账号" : "添加账号后开始记录"}</div></div>
      <div class="card stat"><div class="label">${ic("zap")}今日请求</div><div class="num brand">${fmtNum(o.requests.today)}</div><div class="hint">消耗 ${fmtNum(o.requests.tokens)} tokens · 失败 ${o.requests.errors}</div></div>
      <div class="card stat"><div class="label">${ic("clock")}下次签到</div><div class="num">${o.nextRun ? esc((/\d{2}:\d{2}/.exec(o.nextRun) || ["—"])[0]) : "已关闭"}</div><div class="hint">${o.nextRun ? "北京时间 " + esc(o.nextRun) : "在系统设置里开启"}</div></div>
    </div>
  </section>`;

  h += quotaPanel();
  autoUsage();

  if (first) {
    h += `<section class="sec card hero">
      <div>
        <span class="tag brand">第 1 次使用</span>
        <h1>先加一个账号，再谈聚合</h1>
        <p>后台已经准备就绪。把你在各平台的账号登录进来，剩下的路由、签到、通知都交给它。</p>
        <div class="callout warn" style="margin-bottom:18px">${ic("alert")}<div><b>InstaBox 免费版提醒</b><div class="t small">机器空闲 30 分钟会暂停，暂停期间不会自动签到。请在「系统设置 → 外部唤醒」配置每天定时访问一次。</div></div></div>
        <div class="row wrap"><button class="btn primary lg" onclick="go('channels');setTimeout(openAddAccount,50)">立即添加账号 →</button><button class="btn lg" onclick="go('tokens')">${ic("key")}创建令牌</button></div>
      </div>
      <div class="steps">
        <div class="step"><span class="n">1</span><div><b>添加渠道账号</b><span>在「渠道账号」里选平台，按提示登录。</span></div></div>
        <div class="step"><span class="n">2</span><div><b>测试连通</b><span>点「测试」确认账号能正常调用模型。</span></div></div>
        <div class="step"><span class="n">3</span><div><b>创建令牌</b><span>生成 API Key，可限额度、模型、IP。</span></div></div>
        <div class="step"><span class="n">4</span><div><b>设置签到与通知</b><span>定好每日签到时间，开个通知通道（QQ、邮箱、微信）收结果。</span></div></div>
      </div>
    </section>`;
  }

  h += `<section class="sec grid g2">
    <div class="card card-pad">
      <div class="row" style="margin-bottom:10px"><h3 style="font-size:16px">需处理</h3><span class="tag ${o.issues.length ? "bad" : "ok"}">${o.issues.length}</span><span class="spacer"></span><button class="btn sm" onclick="go('channels')">去渠道</button></div>
      ${o.issues.length ? o.issues.slice(0, 6).map((x) => `<div class="list-row">${plogo(provOf(x.provider), 28)}<div style="min-width:0;flex:1"><div class="ellipsis"><b>${esc(provOf(x.provider).name)}</b> · ${esc(x.name || x.key)}</div><div class="small muted ellipsis">${esc(x.text)}</div></div><span class="tag ${x.kind === "checkin" ? "warn" : "bad"}">${x.kind === "checkin" ? "签到" : "调用"}</span></div>`).join("") : `<div class="empty" style="padding:22px"><b>一切正常</b>暂无需要处理的问题</div>`}
    </div>
    <div class="card card-pad">
      <div class="row" style="margin-bottom:10px"><h3 style="font-size:16px">接入信息</h3><span class="spacer"></span><button class="btn sm" onclick="go('tokens')">管理令牌</button></div>
      <div class="field"><label>Base URL</label><div class="copy-line"><span>${esc(base)}</span><button class="btn sm" onclick="copy('${esc(base)}')">${ic("copy")}复制</button></div></div>
      <div class="field"><label>模型名格式</label><div class="copy-line"><span>渠道/模型，例如 opencode-zen-free/big-pickle</span></div></div>
      <div class="small muted">支持 <code>/v1/chat/completions</code>、<code>/v1/messages</code>、<code>/v1/responses</code>、<code>/v1/models</code>。启用中的令牌：<b>${o.tokens}</b> 个。</div>
    </div>
  </section>

  <section class="sec grid g2">
    <div class="card card-pad">
      <div class="row"><h3 style="font-size:16px">近 7 天请求</h3><span class="spacer"></span><span class="small muted">次数</span></div>
      <div class="bars">${o.days.map((x) => `<div class="b"><em>${x.requests || ""}</em><i style="height:${Math.round((x.requests / maxReq) * 120)}px" title="${x.requests} 次 · ${x.tokens} tokens"></i><span>${esc(x.day)}</span></div>`).join("")}</div>
    </div>
    <div class="card card-pad">
      <div class="row" style="margin-bottom:12px"><h3 style="font-size:16px">常用模型</h3><span class="spacer"></span><span class="small muted">近 7 天</span></div>
      ${o.topModels.length ? o.topModels.map((m) => `<div class="hbar"><span class="name ellipsis mono" title="${esc(m.model)}">${esc(m.model)}</span><span class="track"><i style="width:${(m.n / maxM) * 100}%"></i></span><span class="v">${m.n}</span></div>`).join("") : `<div class="empty" style="padding:22px"><b>暂无调用</b>接入客户端后这里会显示排行</div>`}
    </div>
  </section>

  <section class="sec">
    <div class="sec-head"><div><h2>最近签到</h2><p>最近 5 条签到结果</p></div><button class="btn" onclick="go('checkin')">查看全部</button></div>
    ${o.recent.length ? `<div class="card table-wrap">${checkinTable(o.recent)}</div>` : `<div class="empty"><b>暂无签到记录</b>首次签到完成后，结果会显示在这里。</div>`}
  </section>`;
  return h;
}

// ---------- 渠道账号 ----------
async function loadProviders() {
  S.providers = await api("/api/providers");
  return S.providers;
}

function chanStatus(c) {
  if (!c.enabled) return { k: "off", label: "已停用", tag: "" };
  if (c.signin?.expired) return { k: "bad", label: "需重新登录", tag: "bad" };
  if (c.guard?.exhaustedUntil > Date.now()) return { k: "spent", label: "额度用完", tag: "bad" };
  if (c.guard?.coolUntil > Date.now()) return { k: "cool", label: `冷却 ${Math.ceil((c.guard.coolUntil - Date.now()) / 60000)} 分钟`, tag: "warn" };
  if (c.fail_count >= 3) return { k: "bad", label: "异常", tag: "bad" };
  return { k: "on", label: "正常", tag: "ok" };
}

// 额度摘要：有上限的窗口显示「剩余 / 总量」（插件的 amount 是已用量），
// 优先取决定能不能用的那个窗口（非 aside，如 WorkBuddy 的 Total credits）；
// 只有文字的窗口（如 Loomy 的每日积分、永久积分）逐个列出
const fmtQ = (n) => (Math.round(n * 10) / 10).toLocaleString("zh-CN");
const WIN_ZH = { "Credits": "套餐积分", "Extra credits": "额外积分", "Total credits": "总积分", "Add-on credits": "加油包", "Monthly credits": "每月积分", "Purchased credits": "购买积分", "Bonus credits": "赠送积分", "Requests": "请求次数", "Rate limit": "速率限制", "On-demand": "按需用量", "Total": "合计", "Free usage": "免费用量", "Extra usage": "额外用量", "AI Q&A": "AI 问答", "ACUs": "ACU 额度", "Free models": "免费模型", "This month via magpie": "本月经网关用量", "5-hour window": "5 小时窗口", "Weekly": "每周", "Daily": "每日", "Monthly": "每月", "Premium requests": "高级请求" };
// 窗口名翻译，和服务端 quota.ts 的 winName 同一套
function winName(n) {
  if (!n) return "额度";
  if (WIN_ZH[n]) return WIN_ZH[n];
  let m;
  if ((m = /^(\d+)[- ]?(hour|h)s?( window)?$/i.exec(n))) return `${m[1]} 小时窗口`;
  if ((m = /^(\d+)[- ]?days?( window)?$/i.exec(n))) return `${m[1]} 天窗口`;
  return n.replace(/^weekly/i, "每周").replace(/^daily/i, "每日").replace(/^monthly/i, "每月");
}
const unitZh = (u) => (!u || u === "credits" ? "" : u);
const untilTxt = (t) => {
  const ms = (typeof t === "number" ? (t < 1e11 ? t * 1000 : t) : Date.parse(t)) - Date.now();
  if (!isFinite(ms)) return "";
  if (ms <= 0) return "已到";
  if (ms < 3600000) return `${Math.ceil(ms / 60000)} 分钟后`;
  if (ms < 48 * 3600000) return `${Math.round(ms / 3600000)} 小时后`;
  return new Date(t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};
function usageSummary(u) {
  if (!u) return null;
  const wins = (u.windows || []).filter((w) => !/estimated|估算/i.test(w.name || ""));
  if (u.error && !wins.length && !u.balance) return { text: "查询失败", pct: null, err: u.error };
  const lim = wins.filter((w) => typeof w.limit === "number" && w.limit > 0 && typeof w.amount === "number");
  const main = lim.find((w) => !w.aside) || lim[lim.length - 1];
  if (main) {
    const left = Math.max(0, main.limit - main.amount);
    const pct = Math.min(100, Math.round((main.amount / main.limit) * 100));
    return { text: `剩 ${fmtQ(left)} / ${fmtQ(main.limit)}${unitZh(main.unit) ? " " + main.unit : ""}`, pct, left, limit: main.limit, unit: unitZh(main.unit), name: winName(main.name), reset: main.resetsAt, title: wins.map((w) => `${winName(w.name)}：${w.display || ""}`).join("\n") };
  }
  const bal = wins.filter((w) => typeof w.balance === "number");
  const walletLine = (w) => [winName(w.name), `${fmtQ(w.balance)}${unitZh(w.unit) ? " " + w.unit : ""}`];
  // 只给百分比的窗口（Cursor / Copilot / Zed 这类订阅）：每个窗口一行「剩 x%」+ 进度条；同时有钱包的附在下面
  const pw = wins.filter((w) => typeof w.used === "number");
  if (pw.length && (pw.some((w) => !w.aside) || !bal.length)) return { pctRows: pw.map((w) => ({ name: winName(w.name), used: Math.round(w.used), display: w.display || "", reset: w.resetsAt, aside: !!w.aside })), extra: bal.map(walletLine), pct: null, text: pw.map((w) => `${winName(w.name)} ${Math.round(w.used)}%`).join(" · ") };
  if (bal.length) {
    if (bal.length === 1) return { text: `${fmtQ(bal[0].balance)}${unitZh(bal[0].unit) ? " " + bal[0].unit : ""}`, wallet: true, name: winName(bal[0].name), runsOut: bal[0].runsOutAt, runsOutN: bal[0].runsOut, pct: null };
    return { lines: bal.map(walletLine), pct: null };
  }
  const txt = wins.filter((w) => w.display);
  if (txt.length) {
    const short = (w) => (w.display || "").replace(/\s*credits?$/i, "");
    return { text: txt.map((w) => `${winName(w.name || "").replace(/积分$/, "")} ${short(w)}`).join(" · "), lines: txt.map((w) => [winName(w.name), short(w)]), pct: null, title: txt.map((w) => `${w.name}：${w.display}`).join("\n") };
  }
  if (u.balance) return { text: u.balance, pct: null };
  if (u.plan) return { text: u.plan, pct: null, planOnly: true };
  return null;
}

// 打开页面时，超过 10 分钟没更新的额度在后台刷新，完成后自动重绘
let usageKick = 0;
function autoUsage() {
  const stale = S.providers.filter((p) => p.usage).flatMap((p) => p.channels).some((c) => c.enabled && (!c.usage_at || Date.now() - c.usage_at > 10 * 60 * 1000));
  if (!stale || Date.now() - usageKick < 60 * 1000) return;
  usageKick = Date.now();
  const view = S.view;
  api("/api/channels/usage-refresh", { wait: true }).then(() => { if (S.view === view && (view === "channels" || view === "dashboard")) render(); }).catch(() => {});
}

async function viewChannels() {
  await loadProviders();
  autoUsage();
  const f = S.filter;
  const all = S.providers.flatMap((p) => p.channels);
  const cnt = { all: all.length, on: all.filter((c) => c.enabled).length, off: all.filter((c) => !c.enabled).length, bad: all.filter((c) => c.enabled && c.fail_count >= 3).length };
  const pass = (c) => {
    if (f.status === "on" && !c.enabled) return false;
    if (f.status === "off" && c.enabled) return false;
    if (f.status === "bad" && !(c.enabled && c.fail_count >= 3)) return false;
    if (f.q && !`${c.key} ${c.name} ${c.user_label}`.toLowerCase().includes(f.q.toLowerCase())) return false;
    return true;
  };
  const chip = (k, label, n) => `<button class="chip ${f.status === k ? "on" : ""}" onclick="S.filter.status='${k}';render()">${label}<span class="n">${n}</span></button>`;
  const pchip = (id, label) => `<button class="chip ${f.provider === id ? "on" : ""}" onclick="S.filter.provider='${id}';render()">${esc(label)}</button>`;
  let h = `<section class="sec">
    <div class="sec-head">
      <div><h2>渠道账号</h2><p>共 ${all.length} 个账号，来自 ${S.providers.filter((p) => p.channels.length).length} 个平台。同一平台多个账号会自动轮询，失败自动切换。</p></div>
      <div class="row"><div class="input-icon" style="width:240px">${ic("search")}<input class="input" style="height:36px;font-size:13px" placeholder="搜索账号或备注" value="${esc(f.q)}" oninput="S.filter.q=this.value;clearTimeout(window._qt);window._qt=setTimeout(render,250)" /></div><button class="btn" onclick="openCustom()">${ic("link")}自定义渠道</button><button class="btn primary" onclick="openAddAccount()">${ic("plus")}添加账号</button></div>
    </div>
    <div class="chips">${chip("all", "全部", cnt.all)}${chip("on", "启用", cnt.on)}${chip("off", "停用", cnt.off)}${chip("bad", "异常", cnt.bad)}<span class="div"></span>${pchip("all", "全部平台")}${S.providers.map((p) => pchip(p.id, p.name)).join("")}</div>
  </section>`;
  for (const p of S.providers) {
    if (f.provider !== "all" && f.provider !== p.id) continue;
    const list = p.channels.filter(pass);
    const signed = p.channels.filter((c) => c.checkin?.today && ["claimed", "done"].includes(c.checkin.outcome)).length;
    h += `<section class="prov">
      <div class="prov-head">${plogo(p)}
        <div style="flex:1;min-width:0"><h3>${esc(p.name)} <span class="muted small" style="font-weight:500">${p.channels.length} 个账号</span></h3>
        <div class="sub">${esc(p.vendor)}${p.custom ? ` · 调用时写「${esc(p.id)}/模型」` : ""}${p.checkin ? ` · 今日已签 <b>${signed}/${p.channels.filter((c) => c.enabled && c.checkin_enabled).length}</b>` : ""}</div>${p.custom ? "" : capChips(p)}</div>
        ${p.options?.length ? `<button class="btn" onclick="openPluginOptions('${p.id}')">${ic("settings")}插件选项</button>` : ""}
        ${p.custom ? `<button class="btn" onclick="openCustom(null,'${esc(p.id)}')">${ic("plus")}同组再加一个</button>` : p.single && p.channels.length ? "" : `<button class="btn" onclick="openAddAccount('${p.id}')">${ic("plus")}添加账号</button>`}
      </div>
      ${list.length ? `<div class="acc-grid">${list.map((c) => accCard(p, c)).join("")}</div>` : `<div class="empty"><b>${p.channels.length ? "没有符合筛选的账号" : "还没有添加账号"}</b>${p.channels.length ? "换个筛选条件试试" : esc(p.tip || "添加后即可聚合到网关")}</div>`}
    </section>`;
  }
  return h;
}

// 0.7.4：渠道能力标签（和上游插件声明的钩子一一对应）
function capChips(p) {
  const c = p.caps || {};
  const chip = (on, t, tip) => `<span class="tag ${on ? "ok" : ""}" style="${on ? "" : "opacity:.55"}" title="${esc(tip)}">${on ? "" : "无"}${t}</span>`;
  const kind = (m) => {
    const t = `${m.label} ${m.raw || ""}`;
    if (/短信|SMS/i.test(t)) return "短信";
    if (/扫码|QR/i.test(t)) return "扫码";
    if (/设备码|device code/i.test(t)) return "设备码";
    if (/Cookie|粘贴|Paste|导入|Import|凭据|凭证|token|JSON/i.test(t) && !/API ?Key/i.test(t)) return "粘贴凭据";
    if (m.type === "api") return m.keyless ? "免登录" : "Key";
    if (/密码|password/i.test(t)) return "账号密码";
    return "网页";
  };
  const types = [...new Set((p.methods || []).map(kind))];
  return `<div class="row wrap" style="gap:4px;margin-top:6px">
    ${chip(p.usage, "额度查询", p.usage ? "卡片显示余额 / 额度，推送里附余额" : "上游插件没有余额 / 额度接口")}
    ${chip(p.checkin, "每日签到", p.checkin ? "进入每日签到流程" : "上游没有签到")}
    ${c.refresh ? chip(true, "自动续期", c.keepAlive ? "令牌到期前由网关自动续期（含后台保活）" : "使用时续期") : ""}
    ${c.models ? chip(true, "实时模型", "模型列表按账号从上游获取") : ""}
    ${c.maxConcurrency ? `<span class="tag" title="插件声明的单账号并发上限">并发 ≤${c.maxConcurrency}</span>` : ""}
    <span class="tag" title="可用的登录方式">登录：${esc(types.join(" / ") || "—")}</span>
  </div>`;
}
function openPluginOptions(pid) {
  const p = provOf(pid);
  modal(`插件选项 · ${esc(p.name)}`, (p.options || []).map((o) => `<div class="field"><label class="check"><input type="checkbox" data-opt="${esc(o.key)}" ${o.value ? "checked" : ""} />${esc(o.label)}${o.value !== o.default ? ' <span class="tag warn">已改</span>' : ""}</label>${o.description ? `<div class="help">${esc(o.description)}</div>` : ""}</div>`).join("") + `<div class="small muted">选项由上游插件提供，保存后该平台的模型列表会重新获取。</div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" id="po-save">保存</button>`);
  $("#po-save").onclick = async () => {
    try {
      for (const el of document.querySelectorAll("[data-opt]")) {
        const o = p.options.find((x) => x.key === el.dataset.opt);
        if (!o || o.value === el.checked) continue;
        if (el.checked && o.confirm && !(await confirmBox(o.label, o.confirm, "开启"))) continue;
        await api("/api/plugin-options", { provider: pid, key: o.key, value: el.checked });
      }
      closeModal();
      toast("插件选项已保存");
      render();
    } catch (e) { fail(e); }
  };
}

// 卡片上的额度：单独一行，大字显示「剩余 / 总额度」，不再截断
function quotaBlock(u, c) {
  const when = u && c.usage_at ? ` · ${esc(ago(c.usage_at))}` : "";
  const ex = c.guard?.exhaustedUntil > Date.now() ? `<div class="q-sub" style="color:var(--bad,#dc2626)">${esc(c.guard.exhaustedWhy || "额度已用完")} · 已暂停派单，${esc(untilTxt(new Date(c.guard.exhaustedUntil).toISOString()))}恢复 <a href="#" onclick="event.preventDefault();updateChan('${esc(c.key)}',{uncool:true})">解除</a></div>` : "";
  if (!u) return `<div class="acc-quota"><div class="k">额度${when}</div><div class="muted">${c.enabled ? "查询中…" : "未查询"}</div>${ex}</div>`;
  if (u.err) return `<div class="acc-quota"><div class="k">额度${when}</div><div class="muted" title="${esc(u.err)}">查询失败，点「额度详情」重试</div>${ex}</div>`;
  let body;
  const reset = (t) => (t ? ` · ${esc(untilTxt(t))}重置` : "");
  if (u.left != null) body = `<div class="q-num"><b>${fmtQ(u.left)}</b><span> / ${fmtQ(u.limit)}${u.unit ? " " + esc(u.unit) : ""}</span></div><div class="q-sub">剩余 / 总额度 · 已用 ${u.pct}%${u.name ? ` · ${esc(u.name)}` : ""}${reset(u.reset)}</div><div class="usage-bar" style="height:8px"><i style="width:${100 - u.pct}%"></i></div>`;
  else if (u.pctRows) body = u.pctRows.map((r) => `<div class="q-row"><span>${esc(r.name)}${r.aside ? '<span class="muted small">（参考）</span>' : ""}</span><b>剩 ${Math.max(0, 100 - r.used)}%</b></div>${r.display || r.reset ? `<div class="q-sub">${esc(r.display)}${r.reset ? `${r.display ? " · " : ""}${esc(untilTxt(r.reset))}重置` : ""}</div>` : ""}<div class="usage-bar" style="height:6px;margin-bottom:6px"><i style="width:${Math.max(0, 100 - Math.min(100, r.used))}%"></i></div>`).join("") + (u.extra || []).map((l) => `<div class="q-row"><span>${esc(l[0])}</span><b>${esc(l[1])}</b></div>`).join("");
  else if (u.wallet) body = `<div class="q-num"><b>${esc(u.text)}</b></div><div class="q-sub">钱包余额${u.name && u.name !== "额度" ? ` · ${esc(u.name)}` : ""}${u.runsOut ? ` · ${u.runsOutN ? fmtQ(u.runsOutN) + " " : ""}${esc(untilTxt(u.runsOut))}到期` : ""}</div>`;
  else if (u.lines) body = u.lines.map((l) => `<div class="q-row"><span>${esc(l[0])}</span><b>${esc(l[1])}</b></div>`).join("");
  else body = `<div class="q-num"><b>${esc(u.text)}</b></div>${u.planOnly ? '<div class="q-sub">上游只报告套餐，没有余额数值</div>' : ""}`;
  const fc = c.forecast ? `<div class="q-sub" style="color:var(--warn,#d97706)">${esc(c.forecast)}（按最近 7 天用量）</div>` : "";
  return `<div class="acc-quota"><div class="k">额度${when}</div>${body}${fc}${ex}</div>`;
}

function accCard(p, c) {
  const st = chanStatus(c);
  const ck = c.checkin;
  const u = usageSummary(c.usage);
  const ckTxt = !p.checkin ? `<span class="muted">—</span>` : !c.checkin_enabled ? `<span class="muted">已关闭</span>` : ck?.today ? `<span class="tag ${OUT_TAG[ck.outcome]}">${esc(ck.label)}</span>` : `<span class="muted">今日未签</span>`;
  return `<div class="card acc ${c.enabled ? "" : "off"}">
    <div class="acc-top">
      <div style="flex:1;min-width:0"><div class="acc-title ellipsis">${esc(chanName(c))}</div><div class="acc-key ellipsis" title="${esc(p.custom ? c.base_url : c.key)}">${esc(p.custom ? `${c.key} · ${c.base_url}` : c.key)}</div></div>
      <span class="tag ${st.tag}">${st.label}</span>
      <label class="switch" title="${c.enabled ? "点击停用" : "点击启用"}"><input type="checkbox" ${c.enabled ? "checked" : ""} onchange="updateChan('${esc(c.key)}',{enabled:this.checked})" /><span></span></label>
    </div>
    <div class="acc-meta"${p.custom ? "" : ' style="grid-template-columns:repeat(2,minmax(0,1fr))"'}>
      ${p.custom ? `<div><div class="k">协议</div><div class="v"><span class="tag">${esc(CPROTO[c.protocol] || c.protocol)}</span></div></div><div><div class="k">模型</div><div class="v ellipsis">${c.models ? esc(c.models.split("\n").length + " 个（手动）") : "自动获取"}</div></div>` : `<div><div class="k">今日签到</div><div class="v">${ckTxt}</div></div>
      <div><div class="k">最近调用</div><div class="v">${esc(ago(c.last_used_at))}</div></div>`}
      ${p.custom ? `<div><div class="k">最近调用</div><div class="v">${esc(ago(c.last_used_at))}</div></div>` : ""}
    </div>
    ${!p.custom && p.usage ? quotaBlock(u, c) : ""}
    ${!p.custom && c.signin?.renews ? `<div class="small muted" style="margin:-2px 0 6px">${ic("refresh")} 自动续期${c.signin.expires ? ` · 令牌${c.signin.expires > Date.now() ? " " + esc(untilTxt(new Date(c.signin.expires).toISOString())) + "到期" : "已过期，待续期"}` : ""}${c.signin.lastRenew ? ` · 上次${c.signin.lastRenew.ok ? "续期成功" : "续期失败"} ${esc(ago(c.signin.lastRenew.at))}` : ""}${c.signin.failing && !c.signin.failing.gone ? ` · 已连续失败 ${c.signin.failing.n} 次` : ""}</div>` : ""}
    ${c.last_error && c.fail_count ? `<div class="acc-err">${ic("alert")} ${esc(c.last_error)}</div>` : ""}
    <div class="acc-actions">
      <button class="btn sm" onclick="testChan('${esc(c.key)}',this)">${ic("play")}测试</button>
      ${p.checkin ? `<button class="btn sm" onclick="checkinOne('${esc(c.key)}',this)">${ic("calendar")}签到</button>` : ""}
      ${p.usage ? `<button class="btn sm" onclick="usageChan('${esc(c.key)}',this)">${ic("chart")}额度详情</button>` : ""}
      <button class="btn sm" onclick="modelsChan('${esc(c.key)}')">${ic("cube")}模型</button>
      <button class="btn sm" onclick="${p.custom ? "openCustom" : "editChan"}('${esc(c.key)}')">${ic("edit")}设置</button>
      <span class="spacer"></span>
      <button class="btn sm danger" onclick="removeChan('${esc(c.key)}')">${ic("trash")}</button>
    </div>
  </div>`;
}

const findChan = (key) => S.providers.flatMap((p) => p.channels).find((c) => c.key === key);

async function updateChan(key, patch) {
  try {
    await api("/api/channels/update", { key, ...patch });
    toast("已保存");
    render();
  } catch (e) {
    fail(e);
  }
}

async function busy(btn, fn) {
  const old = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spinner"></span>`; }
  try { return await fn(); } finally { if (btn) { btn.disabled = false; btn.innerHTML = old; } }
}

async function testChan(key, btn) {
  await busy(btn, async () => {
    const r = await api("/api/channels/test", { key });
    if (r.ok) toast(`测试通过 · ${r.ms} ms`, `${r.model}：${r.reply || "(有回复)"}`);
    else toast("测试失败", `${r.model || ""} ${r.error}`, "bad");
  }).catch(fail);
  render();
}
async function checkinOne(key, btn) {
  await busy(btn, async () => {
    const r = await api("/api/checkin/run", { keys: [key] });
    const x = r.results?.[0];
    if (!x) return toast("没有执行", "该账号不支持签到", "warn");
    toast(OUT_ZH[x.outcome] || x.outcome, x.message || "", ["claimed", "done"].includes(x.outcome) ? "ok" : x.outcome === "failed" ? "bad" : "warn");
  }).catch(fail);
  render();
}
async function usageChan(key, btn) {
  await busy(btn, async () => {
    const u = await api("/api/channels/usage?key=" + encodeURIComponent(key));
    if (u.error && !u.windows?.length) toast("查询失败", u.error, "bad");
    else { const ch = findChan(key); if (ch) { ch.usage = u; ch.usage_at = Date.now(); } }
    modal(`额度 · ${esc(key)}`, usageDetail(u), `<button class="btn" onclick="closeModal()">关闭</button>`);
  }).catch(fail);
  render();
}
function usageDetail(u) {
  let h = "";
  const tags = [];
  if (u.plan) tags.push(`<span class="tag brand">${esc(u.plan)}</span>`);
  if (u.user) tags.push(`<span class="tag">${esc(u.user)}</span>`);
  if (u.until) tags.push(`<span class="tag">到期 ${esc(String(u.until).slice(0, 10))}</span>`);
  if (u.renew) tags.push(`<span class="tag">${u.renew === "auto" ? "自动续费" : "不续费"}</span>`);
  if (u.balance) tags.push(`<span class="tag ok">余额 ${esc(u.balance)}</span>`);
  if (u.resets?.count) tags.push(`<span class="tag">可用重置 ${u.resets.count} 次${u.resets.until ? "（" + esc(String(u.resets.until).slice(0, 10)) + " 前）" : ""}</span>`);
  if (u.signIn === "expired") tags.push(`<span class="tag bad">需重新登录</span>`);
  if (tags.length) h += `<div class="row wrap" style="margin-bottom:12px">${tags.join("")}</div>`;
  for (const w of u.windows || []) {
    const pct = typeof w.used === "number" ? Math.min(100, Math.round(w.used)) : null;
    const val = typeof w.limit === "number" && w.limit > 0 && typeof w.amount === "number" ? `已用 ${fmtQ(w.amount)} · 剩 ${fmtQ(Math.max(0, w.limit - w.amount))} / ${fmtQ(w.limit)}${unitZh(w.unit) ? " " + w.unit : ""}` : typeof w.balance === "number" ? `余额 ${fmtQ(w.balance)} ${unitZh(w.unit)}` : w.display || (pct != null ? `已用 ${pct}%` : "");
    const extra = [w.display && val !== w.display ? w.display : "", w.aside ? "参考项（不影响能否使用）" : "", w.model || w.pool || w.family ? `适用：${w.pool || w.family || w.model}` : ""].filter(Boolean).join(" · ");
    h += `<div style="margin-bottom:12px"><div class="row"><b>${esc(winName(w.name))}</b><span class="spacer"></span><span class="small">${esc(val)}</span></div>${extra ? `<div class="small muted">${esc(extra)}</div>` : ""}${pct != null ? `<div class="usage-bar" style="height:8px"><i style="width:${pct}%"></i></div>` : ""}${w.resetsAt ? `<div class="small muted">重置：${esc(new Date(w.resetsAt).toLocaleString("zh-CN"))}（${esc(untilTxt(w.resetsAt))}）</div>` : ""}${w.runsOutAt ? `<div class="small muted">最早一批${w.runsOut ? " " + fmtQ(w.runsOut) : ""}到期：${esc(new Date(w.runsOutAt).toLocaleString("zh-CN"))}</div>` : ""}</div>`;
  }
  if (u.error) h += `<div class="callout bad">${esc(u.error)}</div>`;
  return h || `<div class="empty">没有额度信息</div>`;
}
async function modelsChan(key) {
  try {
    const ms = await api("/api/channels/models?key=" + encodeURIComponent(key));
    const p = key.split("#")[0];
    modal(`可用模型 · ${esc(key)}`, ms.length ? `<p class="small muted">调用时用「${esc(p)}/模型」，点击复制。</p><div class="table-wrap"><table class="t"><tr><th>模型</th><th>上下文</th><th>协议</th></tr>${ms.map((m) => `<tr style="cursor:pointer" onclick="copy('${esc(p + "/" + m.id)}')"><td class="mono">${esc(m.id)}</td><td>${m.context ? fmtNum(m.context) : "—"}</td><td><span class="tag">${esc(protoName(m.npm))}</span></td></tr>`).join("")}</table></div>` : `<div class="empty">没有模型</div>`, `<button class="btn" onclick="closeModal()">关闭</button>`, "wide");
  } catch (e) {
    fail(e);
  }
}
const protoName = (npm) => (npm === "@ai-sdk/anthropic" ? "Anthropic" : npm === "@ai-sdk/openai" ? "Responses" : "OpenAI");

// 账号保护：并发上限、出口代理（插件账号和自定义渠道共用）
function guardFields(c) {
  const g = S.settings?.guard || {};
  return `<details style="margin-bottom:12px"${c.max_concurrency || c.has_proxy ? " open" : ""}><summary class="small" style="cursor:pointer">账号保护</summary>
    <div class="grid g2" style="margin-top:10px">
      <div class="field"><label>同时请求数上限</label><input class="input" id="gd-cc" type="number" min="0" max="50" value="${c.max_concurrency || 0}" /><div class="help">0 = 用全局默认（${g.concurrency || 2}）。多出来的请求排队</div></div>
      <div class="field"><label>出口代理（可不填）</label><input class="input" id="gd-px" autocomplete="off" placeholder="${c.has_proxy ? "已设置 " + esc(c.proxy_preview) + "，留空不修改" : "http://用户名:密码@主机:端口"}" /><div class="help">这个账号的调用、签到、额度查询都走它。${c.has_proxy ? `<a href="#" onclick="event.preventDefault();$('#gd-px').value='-'">清除</a>` : ""}</div></div>
    </div></details>`;
}
function guardVals() {
  const px = $("#gd-px")?.value.trim();
  return { max_concurrency: Number($("#gd-cc")?.value || 0), proxy: px === "-" ? "" : px || "__keep__" };
}

function editChan(key) {
  const c = findChan(key);
  if (!c) return;
  const p = provOf(c.provider);
  modal(`账号设置 · ${esc(p.name)}`, `
    <div class="field"><label>备注名</label><input class="input" id="ec-name" value="${esc(c.name)}" placeholder="例如：主号 / 小号" /></div>
    <div class="grid g2">
      <div class="field"><label>优先级</label><input class="input" id="ec-pri" type="number" value="${c.priority}" /><div class="help">数字大的先用，用完或出错再轮到小的</div></div>
      <div class="field"><label>权重</label><input class="input" id="ec-w" type="number" min="1" max="100" value="${c.weight}" /><div class="help">同优先级内按权重随机分配</div></div>
    </div>
    <div class="field"><label class="check"><input type="checkbox" id="ec-en" ${c.enabled ? "checked" : ""} />启用（参与网关路由）</label></div>
    ${p.checkin ? `<div class="field"><label class="check"><input type="checkbox" id="ec-ck" ${c.checkin_enabled ? "checked" : ""} />参与每日自动签到</label></div>` : ""}
    ${c.provider === "workbuddy" ? `<div class="field"><label class="check"><input type="checkbox" id="ec-skip" ${c.skip_tasks ? "checked" : ""} />不参与成长任务（只转发；令牌保活照常）</label><div class="help">跳过活跃上报、猫猫旅行、活动任务、连登兑换/抽奖。适合签到恒报错的企业账号。</div></div>` : ""}
    ${guardFields(c)}
    <div class="small muted">账号标识：<code>${esc(c.key)}</code> · 添加于 ${esc(fmtTime(c.created_at))}</div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" onclick="saveChan('${esc(key)}')">保存</button>`);
}
async function saveChan(key) {
  const ck = $("#ec-ck");
  const sk = $("#ec-skip");
  try {
    await api("/api/channels/update", { key, name: $("#ec-name").value.trim(), priority: Number($("#ec-pri").value), weight: Number($("#ec-w").value), enabled: $("#ec-en").checked, ...(ck ? { checkin_enabled: ck.checked } : {}), ...(sk ? { skip_tasks: sk.checked } : {}), ...guardVals() });
    closeModal();
    toast("已保存");
    render();
  } catch (e) { fail(e); }
}
async function removeChan(key) {
  const cc = findChan(key);
  if (!(await confirmBox(cc?.kind === "custom" ? "删除渠道" : "删除账号", cc?.kind === "custom" ? `确定删除自定义渠道 ${key}？保存的 Key 也会一起删掉。` : `确定删除 ${key}？会同时删除它的登录凭据，之后需要重新登录。`, "删除"))) return;
  try {
    await api("/api/channels/remove", { key });
    toast("已删除", key);
    render();
  } catch (e) {
    fail(e);
  }
}

// ---------- 自定义渠道 ----------
const CPROTO = { openai: "OpenAI 兼容", anthropic: "Anthropic", responses: "OpenAI Responses" };
function openCustom(key, group) {
  const c = key ? findChan(key) : null;
  const v = c || { provider: group || "", name: "", base_url: "", protocol: "openai", models: "", headers: "", priority: 0, weight: 1, enabled: 1 };
  const groups = S.providers.filter((p) => p.custom).map((p) => p.id);
  modal(c ? `自定义渠道 · ${esc(c.key)}` : "添加自定义渠道", `
    <div class="grid g2">
      <div class="field"><label>分组名（模型前缀）</label><input class="input" id="cu-p" list="cu-groups" value="${esc(v.provider)}" placeholder="例如 deepseek、my-api" /><datalist id="cu-groups">${groups.map((g) => `<option value="${esc(g)}">`).join("")}</datalist><div class="help">调用时写「分组名/模型」。同组多个渠道会轮询、互为备份</div></div>
      <div class="field"><label>备注名</label><input class="input" id="cu-n" value="${esc(v.name)}" placeholder="例如：官方 Key / 中转站 A" /></div>
    </div>
    <div class="grid g2">
      <div class="field"><label>协议</label><select class="input" id="cu-proto">${Object.entries(CPROTO).map(([k, l]) => `<option value="${k}" ${v.protocol === k ? "selected" : ""}>${l}</option>`).join("")}</select><div class="help">大多数中转站和国内厂商选「OpenAI 兼容」</div></div>
      <div class="field"><label>接口地址</label><input class="input" id="cu-u" value="${esc(v.base_url)}" placeholder="https://api.example.com/v1" /><div class="help">写到 /v1 为止；只写域名会自动补 /v1</div></div>
    </div>
    <div class="field"><label>API Key</label><input class="input" id="cu-k" type="password" autocomplete="off" placeholder="${c?.has_key ? `已保存 ${esc(c.key_preview)}，留空不修改` : "sk-…"}" /></div>
    <div class="field"><label class="row">模型列表 <span class="spacer"></span><button class="btn sm" type="button" id="cu-fetch">${ic("cube")}从接口获取</button></label><textarea class="input" id="cu-m" rows="5" style="height:auto;font-family:var(--mono,monospace);font-size:12px" placeholder="每行一个。留空 = 自动用接口返回的全部模型&#10;重命名写成：别名=上游模型，例如 gpt4o=gpt-4o-2024-08-06">${esc(v.models)}</textarea></div>
    <details style="margin-bottom:12px"><summary class="small" style="cursor:pointer">高级设置</summary>
      <div class="grid g2" style="margin-top:10px">
        <div class="field"><label>优先级</label><input class="input" id="cu-pri" type="number" value="${v.priority}" /><div class="help">数字大的先用</div></div>
        <div class="field"><label>权重</label><input class="input" id="cu-w" type="number" min="1" max="100" value="${v.weight}" /><div class="help">同优先级按权重分配</div></div>
      </div>
      <div class="field"><label>额外请求头（JSON，可不填）</label><input class="input" id="cu-h" value="${esc(v.headers)}" placeholder='{"X-Title": "my-gateway"}' /></div>
    </details>
    ${c ? guardFields(c) : ""}
    <div class="field"><label class="check"><input type="checkbox" id="cu-en" ${v.enabled ? "checked" : ""} />启用（参与网关路由）</label></div>
    <div class="small muted">Key 只保存在你自己的服务器上，后台不再显示完整内容。</div>`,
    `<button class="btn" onclick="closeModal()">取消</button>${c ? "" : ""}<button class="btn primary" id="cu-save">${c ? "保存" : "添加并测试"}</button>`, "wide");
  const vals = () => ({ key: c?.key, provider: $("#cu-p").value.trim(), name: $("#cu-n").value.trim(), protocol: $("#cu-proto").value, base_url: $("#cu-u").value.trim(), api_key: $("#cu-k").value.trim() || "__keep__", models: $("#cu-m").value, headers: $("#cu-h").value.trim(), priority: Number($("#cu-pri").value), weight: Number($("#cu-w").value), enabled: $("#cu-en").checked });
  $("#cu-fetch").onclick = (e) => busy(e.currentTarget, async () => {
    const r = await api("/api/custom/fetch-models", vals());
    if (!r.ok) return toast("获取失败", r.error, "bad");
    if (!r.models.length) return toast("接口没有返回模型", "请手动填写", "warn");
    $("#cu-m").value = r.models.join("\n");
    toast(`获取到 ${r.models.length} 个模型`, "不需要的行删掉即可");
  }).catch(fail);
  $("#cu-save").onclick = (e) => busy(e.currentTarget, async () => {
    const gv = c ? guardVals() : null;
    const r = await api("/api/custom/save", vals());
    if (gv) await api("/api/channels/update", { key: r.key, ...gv });
    closeModal();
    toast(c ? "已保存" : "已添加", r.key);
    await loadProviders();
    render();
    if (!c) {
      const t = await api("/api/channels/test", { key: r.key }).catch((x) => ({ ok: false, error: x.message }));
      if (t.ok) toast(`测试通过 · ${t.ms} ms`, `${t.model}：${t.reply || "(有回复)"}`);
      else toast("已添加，但测试没通过", `${t.model || ""} ${t.error}`, "warn");
      render();
    }
  }).catch(fail);
}

// ---------- 添加账号流程 ----------
let SI = { id: null, timer: null };
function openAddAccount(pid) {
  const list = S.providers;
  if (!pid) {
    modal("添加账号 · 选择平台", `<button class="method" style="margin-bottom:12px" onclick="openCustom()"><span class="ic">${ic("link")}</span><div><b>自定义渠道</b><span>任意 OpenAI / Anthropic 兼容接口，填地址和 Key</span></div></button><div class="grid g2">${list.filter((p) => !p.custom).map((p) => `<button class="method" onclick="openAddAccount('${p.id}')">${plogo(p, 32)}<div><b>${esc(p.name)}</b><span>${esc(p.vendor)} · 已有 ${p.channels.length} 个</span></div></button>`).join("")}</div>`, `<button class="btn" onclick="closeModal()">取消</button>`, "wide");
    return;
  }
  const p = provOf(pid);
  const mIcon = (m) => (m.type === "api" ? "key" : /短信/.test(m.label) ? "phone" : /粘贴|PAT|Token/.test(m.label) ? "edit" : "globe");
  modal(`添加账号 · ${esc(p.name)}`, `
    ${p.tip ? `<div class="callout info" style="margin-bottom:14px">${ic("book")}<span class="t small">${esc(p.tip)}</span></div>` : ""}
    ${p.methods.map((m) => `<button class="method" onclick="startSignIn('${p.id}',${m.index})"><span class="ic">${ic(mIcon(m))}</span><div><b>${esc(m.label)}</b><span>${m.type === "api" ? (m.keyless ? "无需填写，一键启用" : "填写 Key 即可") : "按提示完成登录"}</span></div></button>`).join("")}
    ${p.single && p.channels.length ? `<div class="callout warn">${ic("alert")}<span class="t small">这个平台只需要一个账号，重新登录会覆盖原来的。</span></div>` : ""}`,
    `<button class="btn" onclick="openAddAccount()">← 换平台</button><button class="btn" onclick="closeModal()">取消</button>`);
}

function startSignIn(pid, idx) {
  const p = provOf(pid);
  const m = p.methods.find((x) => x.index === idx);
  const fields = [...(m.prompts || [])];
  if (m.type === "api" && !m.keyless) fields.push({ key: "key", message: "API Key", placeholder: m.placeholder || "" });
  if (fields.length) {
    const input = (f) => {
      if (f.type === "select" && f.options) return `<select class="input" data-k="${esc(f.key)}" onchange="siShow()">${f.options.map((o) => `<option value="${esc(o.value ?? o)}" title="${esc(o.hint || "")}">${esc(o.label ?? o)}${o.hint ? "（" + esc(o.hint) + "）" : ""}</option>`).join("")}</select>`;
      if (f.file) return `<textarea class="input" data-k="${esc(f.key)}" rows="5" style="font-family:var(--mono);font-size:12px" placeholder="把文件内容（JSON）整段粘贴进来；也可以填服务器上的文件路径"></textarea>`;
      return `<input class="input" data-k="${esc(f.key)}" placeholder="${esc(f.placeholder || "")}" ${/key|token|session|cookie|password|密/i.test(f.key + (f.message || "")) ? 'type="password" autocomplete="off"' : ""} />`;
    };
    modal(`${esc(p.name)} · ${esc(m.label)}`, fields.map((f) => `<div class="field" data-f="${esc(f.key)}"${f.showWhen ? ` data-when="${esc(JSON.stringify(f.showWhen))}"` : ""}><label>${esc(f.message || f.key)}</label>${input(f)}</div>`).join("") + `<div class="small muted">信息只发给你自己的服务器，用于向该平台登录。</div>`,
      `<button class="btn" onclick="openAddAccount('${pid}')">← 返回</button><button class="btn primary" id="si-go">下一步</button>`);
    siShow();
    $("#si-go").onclick = () => {
      const inputs = {};
      document.querySelectorAll("[data-k]").forEach((el) => {
        if (el.closest("[data-f]")?.style.display === "none") return;
        inputs[el.dataset.k] = el.value.trim();
      });
      runSignIn(pid, idx, inputs);
    };
    return;
  }
  runSignIn(pid, idx, {});
}
// 有条件的输入项（插件 prompt.condition）：按前面下拉框的选择显示 / 隐藏
function siShow() {
  document.querySelectorAll("[data-when]").forEach((el) => {
    let w;
    try { w = JSON.parse(el.dataset.when); } catch { return; }
    const sel = document.querySelector(`[data-k="${CSS.escape(w.key)}"]`);
    el.style.display = sel && w.values.map(String).includes(sel.value) ? "" : "none";
  });
}

async function runSignIn(pid, idx, inputs) {
  const p = provOf(pid);
  modal(`登录 ${esc(p.name)}`, `<div class="row"><span class="spinner"></span>正在向 ${esc(p.name)} 发起登录…</div>`, `<button class="btn" onclick="cancelSI()">取消</button>`);
  try {
    const r = await api("/api/signin/start", { provider: pid, method: idx, inputs });
    if (r.status === "failed") throw new Error(r.error || "登录失败");
    SI.id = r.id;
    if (r.status === "ok") return signInDone(r);
    renderSI(pid, r);
    pollSI(pid);
  } catch (e) {
    $("#modal-root .modal-body").innerHTML = `<div class="callout bad">${ic("alert")}<span>${esc(e.message)}</span></div>`;
  }
}
function renderSI(pid, r) {
  const p = provOf(pid);
  const body = $("#modal-root .modal-body");
  if (!body) return;
  const isTrae = pid.startsWith("trae");
  body.innerHTML = `
    ${r.url ? `<div class="small" style="font-weight:600">① 打开下面的链接完成登录</div><a class="big-link" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a><div class="row" style="margin-bottom:14px"><a class="btn primary" href="${esc(r.url)}" target="_blank" rel="noopener">${ic("link")}打开登录页</a><button class="btn" onclick="copy('${esc(r.url)}')">${ic("copy")}复制链接</button></div>` : ""}
    ${r.instructions ? `<div class="callout info" style="margin-bottom:14px"><span class="t small">${esc(r.instructions)}</span></div>` : ""}
    ${r.mode === "code" ? `<div class="field"><label>② 填写收到的验证码 / code</label><div class="row"><input class="input" id="si-code" placeholder="验证码" /><button class="btn primary" onclick="finishSI('${pid}')">提交</button></div></div>` : ""}
    ${r.mode === "auto" ? `<div class="field"><label>${isTrae ? "② 登录后浏览器会跳到一个打不开的 127.0.0.1 地址，把地址栏整段复制到这里" : "② 如果登录后浏览器跳到打不开的 127.0.0.1 地址，把它粘贴到这里"}</label><div class="row"><input class="input" id="si-cb" placeholder="http://127.0.0.1:xxxxx/authorize?..." /><button class="btn" onclick="callbackSI('${pid}')">提交地址</button></div></div>` : ""}
    <div class="row" id="si-state"><span class="spinner"></span><span>等待你在 ${esc(p.name)} 完成登录…</span></div>`;
}
function pollSI(pid) {
  clearTimeout(SI.timer);
  SI.timer = setTimeout(async () => {
    if (!SI.id) return;
    try {
      const r = await api("/api/signin/status?id=" + SI.id);
      if (r.status === "ok") return signInDone(r);
      if (r.status === "failed") return signInFailed(r.error);
      pollSI(pid);
    } catch {
      pollSI(pid);
    }
  }, 2000);
}
async function finishSI(pid) {
  const r = await api("/api/signin/finish", { id: SI.id, code: $("#si-code").value.trim() }).catch((e) => ({ status: "failed", error: e.message }));
  if (r.status === "ok") signInDone(r);
  else signInFailed(r.error);
}
async function callbackSI(pid) {
  const r = await api("/api/signin/callback", { id: SI.id, url: $("#si-cb").value.trim() }).catch((e) => ({ status: "failed", error: e.message }));
  if (r.status === "ok") signInDone(r);
  else if (r.status === "failed") signInFailed(r.error);
  else toast("还没完成", r.error || "继续等待…", "warn");
}
function signInDone(r) {
  clearTimeout(SI.timer);
  SI.id = null;
  closeModal();
  toast("登录成功", `账号 ${r.key} 已加入渠道`);
  go("channels");
  render();
}
function signInFailed(err) {
  clearTimeout(SI.timer);
  const st = $("#si-state");
  if (st) st.innerHTML = `<div class="callout bad" style="width:100%">${ic("alert")}<span>登录失败：${esc(err || "未知错误")}</span></div>`;
}
function cancelSI() {
  clearTimeout(SI.timer);
  SI.id = null;
  closeModal();
}

// ---------- 签到中心 ----------
function checkinTable(rows) {
  return `<table class="t"><tr><th>时间</th><th>平台</th><th>账号</th><th>结果</th><th>说明</th><th>触发</th></tr>${rows
    .map((r) => {
      const p = provOf(r.provider);
      let credit = "";
      try { const c = JSON.parse(r.credit || "null"); if (c) credit = [c.credit != null ? `+${typeof c.credit === "object" ? JSON.stringify(c.credit) : c.credit}` : "", c.streak != null ? `连签 ${c.streak}` : ""].filter(Boolean).join(" · "); } catch {}
      return `<tr><td class="small">${esc(fmtTime(r.at))}</td><td><div class="row">${plogo(p, 22)}<span>${esc(p.name)}</span></div></td><td class="mono small">${esc(findChan(r.channel)?.name || r.channel)}</td><td><span class="tag ${OUT_TAG[r.outcome] || ""}">${esc(OUT_ZH[r.outcome] || r.outcome)}</span></td><td class="small" style="max-width:340px">${esc([credit, r.message].filter(Boolean).join(" · ") || "—")}</td><td><span class="tag">${esc(r.trigger || "")}</span></td></tr>`;
    })
    .join("")}</table>`;
}

const TASK_ZH = { keepalive: "令牌保活", activity: "活跃上报", travel: "猫猫旅行", growth: "活动任务", wb_streak: "连登兑换/抽奖", zcode_activation: "ZCode 激活上报", raccoon_mobile: "小浣熊手机端首登奖励", loomy_onboarding: "Loomy 新手任务", astudio_initapp: "AStudio 每日登录兜底" };
const TASK_TAG = { ok: "ok", skip: "", failed: "bad" };
const TASK_OUT = { ok: "完成", skip: "跳过", failed: "失败" };
function tasksSection(t) {
  if (!t.accounts) return "";
  const today = t.rows.filter((r) => r.day === t.rows[0]?.day && r.credit).reduce((n, r) => n + (r.credit || 0), 0);
  return `<section class="sec">
    <div class="sec-head"><div><h2>成长任务</h2><p>每次签到时一起做。WorkBuddy：令牌保活、活跃上报点亮连登、连登档位全部兑换、抽完所有抽奖次数、猫猫旅行。其他平台：ZCode 激活上报（领每日赠送套餐的前提）、Loomy 新手任务和小浣熊手机端首登奖励（各领一次）、AStudio 签到失败时用每日登录补领。${today ? ` 今天已获得 <b>+${today}</b> 积分。` : ""}</p></div>
    <div class="row"><button class="btn primary" onclick="runTasks(this)">${ic("zap")}立即执行</button></div></div>
    ${t.rows.length ? `<div class="card table-wrap"><table class="t"><tr><th>时间</th><th>账号</th><th>任务</th><th>结果</th><th>说明</th><th>积分</th><th>触发</th></tr>${t.rows
      .map((r) => `<tr><td class="small">${esc(fmtTime(r.at))}</td><td class="mono small">${esc(findChan(r.channel)?.name || r.channel)}</td><td>${esc(TASK_ZH[r.kind] || r.kind)}</td><td><span class="tag ${TASK_TAG[r.outcome] || ""}">${esc(TASK_OUT[r.outcome] || r.outcome)}</span></td><td class="small" style="max-width:360px">${esc(r.message || "—")}</td><td>${r.credit ? `<b class="ok">+${r.credit}</b>` : "—"}</td><td><span class="tag">${esc(r.trigger || "")}</span></td></tr>`)
      .join("")}</table></div>` : `<div class="empty"><b>还没有执行过</b>下次签到时会自动执行，也可以点「立即执行」。</div>`}
  </section>`;
}
async function runTasks(btn) {
  await busy(btn, async () => {
    const r = await api("/api/tasks/run", {});
    const bad = r.results.filter((x) => x.outcome === "failed").length;
    const got = r.results.reduce((n, x) => n + (x.credit || 0), 0);
    toast(`执行完成 ${r.count} 个账号`, `${got ? `获得 +${got} 积分，` : ""}${bad ? `${bad} 项失败，请看记录` : "全部正常"}`, bad ? "warn" : "ok");
  }).catch(fail);
  render();
}

async function viewCheckin() {
  const [rows, , , tasks] = await Promise.all([api("/api/checkin/history?limit=200"), loadProviders(), loadSettings(), api("/api/tasks/history?limit=100").catch(() => ({ accounts: 0, rows: [] }))]);
  const s = S.settings.schedule;
  const checkable = S.providers.filter((p) => p.checkin).flatMap((p) => p.channels.map((c) => ({ p, c })));
  const today = S.providers.length ? rows.filter((r) => r.day === rows[0]?.day) : [];
  return `<section class="sec">
    <div class="sec-head"><div><h2>签到中心</h2><p>每天北京时间 ${esc(s.time)} 后（随机推迟 0~${s.jitter ?? 15} 分钟）自动给所有开启签到的账号签一次，账号之间间隔几秒；Qoder、ZCode 等按各自的时刻签；失败后下次唤醒重试，晚上 ${esc(s.makeup || "—")} 再补签一轮。遇到验证码不会自动破解，请去官方 App 签。</p></div>
    <div class="row"><button class="btn" onclick="go('settings')">${ic("settings")}调整时间</button><button class="btn primary" onclick="runAll(this)">${ic("zap")}立即全部签到</button></div></div>
    <div class="grid g4">
      <div class="card stat"><div class="label">自动签到</div><div class="num ${s.enabled ? "ok" : "bad"}">${s.enabled ? "已开启" : "已关闭"}</div><div class="hint">每天 ${esc(s.time)}（北京时间）</div></div>
      <div class="card stat"><div class="label">下次执行</div><div class="num">${esc(S.settings.nextRun ? (/\d{2}:\d{2}/.exec(S.settings.nextRun) || ["—"])[0] : "—")}</div><div class="hint">${esc(S.settings.nextRun || "")}</div></div>
      <div class="card stat"><div class="label">参与账号</div><div class="num">${checkable.filter((x) => x.c.enabled && x.c.checkin_enabled).length}<small> / ${checkable.length}</small></div><div class="hint">可在账号「设置」里单独关闭</div></div>
      <div class="card stat"><div class="label">外部唤醒</div><div class="num ${S.settings.cron.configured ? "ok" : "bad"}">${S.settings.cron.configured ? "可用" : "未配置"}</div><div class="hint">${S.settings.wakes?.[0] ? "上次 " + esc(fmtTime(S.settings.wakes[0].at)) : "还没有唤醒记录"}</div></div>
    </div>
  </section>
  <section class="sec">
    <div class="sec-head"><div><h2>账号签到状态</h2><p>今天每个账号的签到结果</p></div></div>
    ${checkable.length ? `<div class="card table-wrap"><table class="t"><tr><th>平台</th><th>账号</th><th>自动签到</th><th>今日结果</th><th>最后执行</th><th></th></tr>${checkable
      .map(({ p, c }) => `<tr><td><div class="row">${plogo(p, 22)}${esc(p.name)}</div></td><td>${esc(chanName(c))}<div class="small muted mono">${esc(c.key)}</div></td><td><label class="switch"><input type="checkbox" ${c.checkin_enabled ? "checked" : ""} onchange="updateChan('${esc(c.key)}',{checkin_enabled:this.checked})" /><span></span></label></td><td>${c.checkin?.today ? `<span class="tag ${OUT_TAG[c.checkin.outcome]}">${esc(c.checkin.label)}</span>${c.checkin.message && !["claimed", "done"].includes(c.checkin.outcome) ? `<div class="small muted" style="max-width:360px;white-space:normal">${esc(c.checkin.message.slice(0, 160))}</div>` : ""}` : `<span class="muted">未签</span>`}</td><td class="small muted">${c.checkin ? esc(fmtTime(c.checkin.at)) : "—"}</td><td><button class="btn sm" onclick="checkinOne('${esc(c.key)}',this)">签到</button></td></tr>`)
      .join("")}</table></div>` : `<div class="empty"><b>还没有支持签到的账号</b>WorkBuddy、Loomy、书生·端砚、Qoder、TRAE、ZCode、AutoClaw、CodeArts、MiniMax、AStudio、AtomCode、Agnes、小浣熊、Tabbit 都支持每日签到。</div>`}
  </section>
  ${await calendarSection()}
  ${tasksSection(tasks)}
  <section class="sec">
    <div class="sec-head"><div><h2>唤醒记录</h2><p>Cloudflare 定时器按「系统设置 → 签到 → 定时探测与签到唤醒」里的时刻叫醒服务器签到；这里能看到它有没有按时来</p></div></div>
    ${S.settings.wakes?.length ? `<div class="card table-wrap"><table class="t"><tr><th>时间</th><th>来源</th><th>结果</th></tr>${S.settings.wakes.map((w) => `<tr><td class="small">${esc(fmtTime(w.at))}</td><td>${esc(w.source)}</td><td class="small">${esc(w.note || "")}</td></tr>`).join("")}</table></div>` : `<div class="empty"><b>还没有唤醒记录</b>Cloudflare 定时器第一次触发后会显示在这里。</div>`}
  </section>
  <section class="sec">
    <div class="sec-head"><div><h2>执行记录</h2><p>最近 ${rows.length} 条</p></div></div>
    ${rows.length ? `<div class="card table-wrap">${checkinTable(rows)}</div>` : `<div class="empty"><b>暂无执行记录</b>首次签到完成后，结果会显示在这里。</div>`}
  </section>`;
}
async function runAll(btn) {
  await busy(btn, async () => {
    const r = await api("/api/checkin/run", {});
    const ok = r.results.filter((x) => ["claimed", "done"].includes(x.outcome)).length;
    toast(`执行完成 ${r.count} 个`, `成功/已签 ${ok} 个，其余请看记录`, ok === r.count ? "ok" : "warn");
  }).catch(fail);
  render();
}

// ---------- 令牌 ----------
async function viewTokens() {
  const [rows, today] = await Promise.all([api("/api/tokens"), api("/api/tokens/usage-today").catch(() => ({}))]);
  S.tokToday = today;
  const base = S.settings?.baseURL || location.origin + "/v1";
  return `<section class="sec">
    <div class="sec-head"><div><h2>令牌管理</h2><p>给客户端用的 API Key。可单独限制额度、有效期、可用模型和来源 IP。</p></div><button class="btn primary" onclick="editToken()">${ic("plus")}新建令牌</button></div>
    ${rows.length ? `<div class="card table-wrap"><table class="t"><tr><th>名称</th><th>密钥</th><th>状态</th><th>已用 / 额度</th><th>今日 / 每日限额</th><th>请求数</th><th>过期时间</th><th>模型限制</th><th>最近使用</th><th></th></tr>${rows
      .map((t) => {
        const expired = t.expires_at && t.expires_at < Date.now();
        const over = t.quota_limit && t.used >= t.quota_limit;
        const st = !t.enabled ? ["", "已停用"] : expired ? ["bad", "已过期"] : over ? ["warn", "额度用完"] : ["ok", "可用"];
        return `<tr><td><b>${esc(t.name)}</b></td><td><div class="row"><code>${esc(t.key.slice(0, 7))}…${esc(t.key.slice(-4))}</code><button class="btn sm ghost" title="复制" onclick="copy('${esc(t.key)}','密钥已复制')">${ic("copy")}</button></div></td>
        <td><div class="row"><label class="switch"><input type="checkbox" ${t.enabled ? "checked" : ""} onchange="toggleToken(${t.id},this.checked)" /><span></span></label><span class="tag ${st[0]}">${st[1]}</span></div></td>
        <td>${fmtNum(t.used)} / ${t.quota_limit ? fmtNum(t.quota_limit) : "不限"}</td><td>${fmtNum(S.tokToday?.[t.id] || 0)} / ${t.daily_limit ? fmtNum(t.daily_limit) : "不限"}${t.old_until > Date.now() ? `<div class="small muted">旧 Key ${esc(fmtTime(t.old_until))} 前可用</div>` : ""}</td><td>${fmtNum(t.requests)}</td><td class="small">${t.expires_at ? esc(new Date(t.expires_at).toLocaleDateString("zh-CN")) : "永不过期"}</td>
        <td class="small" style="max-width:200px">${t.models ? `<span class="ellipsis" style="display:block" title="${esc(t.models)}">${esc(t.models)}</span>` : '<span class="muted">全部</span>'}</td><td class="small muted">${esc(ago(t.last_used_at))}</td>
        <td><div class="row"><button class="btn sm" onclick="useToken('${esc(t.key)}')">${ic("link")}接入</button><button class="btn sm" title="轮换 Key" onclick="rotateToken(${t.id},'${esc(t.name)}')">${ic("refresh")}</button><button class="btn sm" onclick='editToken(${JSON.stringify(t).replace(/'/g, "&#39;")})'>${ic("edit")}</button><button class="btn sm danger" onclick="removeToken(${t.id},'${esc(t.name)}')">${ic("trash")}</button></div></td></tr>`;
      })
      .join("")}</table></div>` : `<div class="empty"><b>还没有令牌</b>新建一个，填到 Cherry Studio、Cursor、Claude Code、OpenCode 等客户端里即可使用。</div>`}
  </section>
  <section class="sec card card-pad">
    <h3 style="font-size:16px;margin-bottom:10px">接入示例</h3>
    <pre class="code">curl ${esc(base)}/chat/completions \\
  -H "Authorization: Bearer sk-你的令牌" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"opencode-zen-free/big-pickle","messages":[{"role":"user","content":"你好"}]}'</pre>
  </section>`;
}
function editToken(t) {
  const isNew = !t;
  t = t || { name: "", quota_limit: 0, expires_at: 0, models: "", ip_whitelist: "" };
  const exp = t.expires_at ? new Date(t.expires_at - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
  modal(isNew ? "新建令牌" : "编辑令牌", `
    <div class="field"><label>名称</label><input class="input" id="tk-name" value="${esc(t.name)}" placeholder="例如：Cursor / 手机" /></div>
    <div class="grid g2">
      <div class="field"><label>额度上限（tokens）</label><input class="input" id="tk-q" type="number" min="0" value="${t.quota_limit || ""}" placeholder="留空 = 不限" /></div>
      <div class="field"><label>过期时间</label><input class="input" id="tk-exp" type="datetime-local" value="${exp}" /><div class="help">留空 = 永不过期</div></div>
    </div>
    <div class="field"><label>每日限额（tokens）</label><input class="input" id="tk-dl" type="number" min="0" value="${t.daily_limit || ""}" placeholder="留空 = 不限；北京时间 0 点重置" style="max-width:260px" /></div>
    <div class="field"><label>可用模型</label><textarea class="input" id="tk-m" placeholder="留空 = 全部模型；多个用逗号分隔，支持 渠道/* 通配，例如 qoder-cn/*, zcode/glm-5">${esc(t.models)}</textarea></div>
    <div class="field"><label>IP 白名单</label><input class="input" id="tk-ip" value="${esc(t.ip_whitelist)}" placeholder="留空 = 不限；多个用逗号分隔，支持 1.2.3.* 前缀" /></div>
    ${isNew ? "" : `<label class="check"><input type="checkbox" id="tk-reset" />把已用量清零（当前 ${fmtNum(t.used)}）</label>`}`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" id="tk-save">${isNew ? "创建" : "保存"}</button>`);
  $("#tk-save").onclick = async () => {
    const v = $("#tk-exp").value;
    const data = { name: $("#tk-name").value.trim() || "未命名", quota_limit: Number($("#tk-q").value) || 0, expires_at: v ? new Date(v).getTime() : 0, models: $("#tk-m").value.trim(), ip_whitelist: $("#tk-ip").value.trim(), daily_limit: Number($("#tk-dl").value) || 0 };
    try {
      if (isNew) {
        const r = await api("/api/tokens/create", data);
        closeModal();
        render();
        modal("令牌已创建", `<p>复制保存好这个 API Key：</p><div class="copy-line"><span>${esc(r.key)}</span><button class="btn sm primary" onclick="copy('${esc(r.key)}','密钥已复制')">${ic("copy")}复制</button></div><p class="small muted" style="margin-top:12px">之后在列表里也可以随时复制。</p>`, `<button class="btn primary" onclick="closeModal()">好的</button>`);
      } else {
        await api("/api/tokens/update", { id: t.id, ...data, reset_used: $("#tk-reset")?.checked });
        closeModal();
        toast("已保存");
        render();
      }
    } catch (e) {
      fail(e);
    }
  };
}
async function toggleToken(id, on) {
  await api("/api/tokens/update", { id, enabled: on }).then(() => toast(on ? "已启用" : "已停用")).catch(fail);
  render();
}
async function removeToken(id, name) {
  if (!(await confirmBox("删除令牌", `确定删除「${name}」？使用它的客户端会立刻无法访问。`, "删除"))) return;
  await api("/api/tokens/remove", { id }).then(() => toast("已删除")).catch(fail);
  render();
}
function useToken(key) {
  openConnect(key);
}

// ---------- 日志 ----------
async function viewLogs() {
  const L = S.logs;
  const q = new URLSearchParams({ page: L.page, size: 20, model: L.model, channel: L.channel, token: L.token, status: L.status });
  const r = await api("/api/logs?" + q);
  const pages = Math.max(1, Math.ceil(r.total / r.size));
  const inp = (k, ph) => `<input class="input" style="height:34px;width:180px;font-size:13px" placeholder="${ph}" value="${esc(L[k])}" onchange="S.logs.${k}=this.value;S.logs.page=1;render()" />`;
  return `<section class="sec">
    <div class="sec-head"><div><h2>使用日志</h2><p>每次调用的模型、渠道、用量与耗时。共 ${r.total} 条。点一行查看详情，失败的请求可以重发。</p></div><button class="btn" onclick="clearLogs()">${ic("trash")}清理 30 天前</button></div>
    <div class="row wrap" style="margin-bottom:12px">${inp("model", "模型")}${inp("channel", "渠道账号")}${inp("token", "令牌名称")}
      <div class="chips"><button class="chip ${!L.status ? "on" : ""}" onclick="S.logs.status='';S.logs.page=1;render()">全部</button><button class="chip ${L.status === "ok" ? "on" : ""}" onclick="S.logs.status='ok';S.logs.page=1;render()">成功</button><button class="chip ${L.status === "error" ? "on" : ""}" onclick="S.logs.status='error';S.logs.page=1;render()">失败</button></div>
      <span class="spacer"></span><button class="btn" onclick="render()">${ic("refresh")}刷新</button></div>
    ${r.rows.length ? `<div class="card"><div class="table-wrap"><table class="t"><tr><th>时间</th><th>令牌</th><th>模型</th><th>渠道</th><th>类型</th><th>输入</th><th>输出</th><th>耗时</th><th>状态</th></tr>${r.rows
      .map((x) => {
        const ok = x.status >= 200 && x.status < 300 && !x.error;
        return `<tr class="clickable" onclick="logDetail(${x.id})"><td class="small">${esc(fmtTime(x.at))}</td><td>${esc(x.token_name || "—")}</td><td class="mono small">${esc(x.model)}</td><td class="small">${x.channel ? esc(x.channel) : "—"}${x.retries ? ` <span class="tag warn">重试 ${x.retries}</span>` : ""}</td><td><span class="tag">${x.stream ? "流式" : "非流"}</span></td><td>${fmtNum(x.prompt_tokens)}${x.cached_tokens ? `<div class="small muted">缓存 ${fmtNum(x.cached_tokens)}</div>` : ""}</td><td>${fmtNum(x.completion_tokens)}</td><td class="small">${(x.latency_ms / 1000).toFixed(1)} s${x.first_token_ms ? `<div class="muted">首字 ${(x.first_token_ms / 1000).toFixed(1)} s</div>` : ""}</td><td>${ok ? '<span class="tag ok">成功</span>' : `<span class="tag bad" title="${esc(x.error || "")}">${esc(x.status)}</span>${x.error ? `<div class="small" style="color:var(--bad);max-width:260px" class="ellipsis">${esc(x.error.slice(0, 80))}</div>` : ""}`}</td></tr>`;
      })
      .join("")}</table></div>
      <div class="pager">第 ${r.page} / ${pages} 页<button class="btn sm" ${r.page <= 1 ? "disabled" : ""} onclick="S.logs.page--;render()">上一页</button><button class="btn sm" ${r.page >= pages ? "disabled" : ""} onclick="S.logs.page++;render()">下一页</button></div></div>` : `<div class="empty"><b>暂无日志</b>用令牌调用一次接口后，这里会出现记录。</div>`}
  </section>`;
}
async function clearLogs() {
  if (!(await confirmBox("清理日志", "删除 30 天前的调用日志？", "清理"))) return;
  const r = await api("/api/logs/clear", { days: 30 }).catch(fail);
  if (r) toast("已清理", `删除 ${r.deleted} 条`);
  render();
}

// ---------- 模型广场 ----------
async function viewModels() {
  const [ms, pc] = await Promise.all([api("/api/models"), api("/api/plus/config").catch(() => ({})), loadProviders()]);
  S.shown = new Set(S.shownDraft ?? pc.modelsShown ?? []);
  const groups = {};
  for (const m of ms) (groups[m.provider] = groups[m.provider] || []).push(m);
  const q = (S.modelQ || "").toLowerCase();
  let h = `<section class="sec"><div class="sec-head"><div><h2>模型广场</h2><p>所有已启用账号能用的模型，共 ${ms.length} 个。勾选「对外显示」后，客户端获取模型列表时只看到勾选的（没勾选任何 = 全部显示）；没勾选的照样能调用。</p></div>
    <div class="row"><span class="tag ${S.shown.size ? "brand" : ""}">${S.shown.size ? `对外显示 ${S.shown.size} 个` : "对外显示全部"}</span>${S.shownDraft ? `<button class="btn sm primary" onclick="saveShown(this)">保存勾选</button><button class="btn sm" onclick="S.shownDraft=null;render()">取消</button>` : ""}${S.shown.size ? `<button class="btn sm" onclick="S.shownDraft=[];render()">全部清空</button>` : ""}</div>
    <div class="input-icon" style="width:260px">${ic("search")}<input class="input" style="height:36px;font-size:13px" placeholder="搜索模型" value="${esc(S.modelQ || "")}" oninput="S.modelQ=this.value;clearTimeout(window._mt);window._mt=setTimeout(render,250)" /></div></div></section>`;
  if (!ms.length) return h + `<div class="empty"><b>还没有模型</b>先在「渠道账号」里登录账号。</div>`;
  for (const [pid, list] of Object.entries(groups)) {
    const f = list.filter((m) => !q || m.id.toLowerCase().includes(q) || (m.name || "").toLowerCase().includes(q));
    if (!f.length) continue;
    const p = provOf(pid);
    h += `<section class="prov"><div class="prov-head">${plogo(p)}<div><h3>${esc(p.name)} <span class="muted small" style="font-weight:500">${f.length} 个模型</span></h3><div class="sub">${esc(p.vendor)}</div></div></div>
    <div class="model-grid">${f.map((m) => `<div class="card model"><div class="row"><b class="ellipsis" style="flex:1" title="${esc(m.name)}">${esc(m.name || m.model)}</b><span class="tag ${m.npm === "@ai-sdk/anthropic" ? "warn" : m.npm === "@ai-sdk/openai" ? "brand" : ""}">${protoName(m.npm)}</span></div><div class="id">${esc(m.id)}</div><div class="row small muted">${m.context ? `上下文 ${fmtNum(m.context)}` : ""}<span class="spacer"></span>${m.channels.length} 个账号<label class="check small" style="margin:0 4px" title="客户端获取模型列表时显示"><input type="checkbox" ${S.shown.has(m.id) ? "checked" : ""} onchange="toggleShown('${esc(m.id)}',this.checked)" />对外显示</label><button class="btn sm" onclick="copy('${esc(m.id)}','模型 ID 已复制')">${ic("copy")}复制</button></div></div>`).join("")}</div></section>`;
  }
  return h;
}

// ---------- 设置 ----------
async function loadSettings() {
  S.settings = await api("/api/settings");
  return S.settings;
}
const STABS = [["checkin", "签到", "calendar"], ["notify", "通知", "bell"], ["guard", "账号保护", "shield"], ["backup", "备份与迁移", "db"], ["domains", "域名", "globe"], ["site", "外观", "globe"], ["security", "安全", "lock"]];
const curTab = () => { const t = new URLSearchParams(location.hash.split("?")[1] || "").get("tab"); return STABS.some(([k]) => k === t) ? t : "checkin"; };
async function viewSettings() {
  const [s] = await Promise.all([loadSettings(), loadProviders().catch(() => {})]);
  const n = s.notify;
  const root = s.baseURL.replace(/\/v1$/, "");
  const tab = curTab();
  let cards = "";
  if (tab === "checkin") cards = `<div class="card card-pad" data-form="schedule">
      <div class="row" style="margin-bottom:12px">${ic("calendar")}<h3 style="font-size:16px">签到计划</h3></div>
      <div class="field"><label class="check"><input type="checkbox" id="sc-en" ${s.schedule.enabled ? "checked" : ""} />开启每日自动签到</label></div>
      <div class="field"><label>每天签到时间（北京时间）</label><input class="input" type="time" id="sc-time" value="${esc(s.schedule.time)}" style="max-width:180px" /><div class="help">当天每个账号只签一次。Qoder 的日界是 10:00，插件会自动处理。</div></div>
      <div class="field"><label>随机推迟（分钟）</label><input class="input" type="number" min="0" max="60" id="sc-jit" value="${s.schedule.jitter ?? 15}" style="max-width:180px" /><div class="help">每天的签到时刻在设定时间后随机推迟 0~N 分钟，不在每天同一秒签。0 = 准点</div></div>
      <div class="field"><label class="check"><input type="checkbox" id="sc-retry" ${s.schedule.retry ? "checked" : ""} />失败自动补签（至少隔 30 分钟，一天最多 6 次）</label></div>
      <div class="field"><label>补签时间（北京时间）</label><input class="input" type="time" id="sc-mk" value="${esc(s.schedule.makeup || "")}" style="max-width:180px" /><div class="help">到点后把今天还没签上的账号再签一轮，每天一次。留空 = 不补签</div></div>
      <div class="field"><label>按平台单独签到时间</label><textarea class="input" id="sc-win" rows="4" style="max-width:360px;font-family:var(--mono)">${esc(Object.entries(s.schedule.windows || {}).map(([k, v]) => k + "=" + v).join("\n"))}</textarea><div class="help">每行「平台ID=时间」。这些平台到点才签，不用全局时间：Qoder 10:01 换日，ZCode 19:01 开放领取。其他平台跟随上面的签到时间</div></div>
      <div class="row"><span class="small muted">下次执行：${esc(s.nextRun || "—")}</span><span class="spacer"></span><span class="dirty-hint">有未保存的修改</span><button class="btn primary" onclick="saveSchedule(this)">保存</button></div>
    </div>
    ${await wakeCard(s)}`;
  else if (tab === "notify") cards = `${notifyCard(s, root)}`;
  else if (tab === "guard") cards = `<div class="card card-pad" data-form="guard">
      <div class="row" style="margin-bottom:12px">${ic("shield")}<h3 style="font-size:16px">账号保护</h3></div>
      <p class="small" style="color:var(--text-2);margin-top:0">降低被平台风控的概率，不能保证不封号。单个账号的上限和出口代理在「渠道账号 → 设置」里改。</p>
      <div class="grid g3" style="gap:12px">
        <div class="field"><label>每账号同时请求</label><input class="input" id="gd-c" type="number" min="1" max="50" value="${s.guard.concurrency}" /><div class="help">多出来的排队</div></div>
        <div class="field"><label>排队最长（秒）</label><input class="input" id="gd-q" type="number" min="5" max="600" value="${s.guard.queueWaitSec}" /><div class="help">超时换下一个账号</div></div>
        <div class="field"><label>429 冷却（秒）</label><input class="input" id="gd-cd" type="number" min="0" max="21600" value="${s.guard.cooldownSec}" /><div class="help">平台给了 Retry-After 时按平台的</div></div>
      </div>
      <div class="field"><label>同平台同时使用的账号数</label><div class="help" style="margin:0 0 8px">只用前 N 个账号（按优先级、添加顺序），其余作后备，前面的冷却或出错才轮到。0 = 不限</div>
        <div class="grid g3" style="gap:8px">${(S.providers || []).filter((p) => !p.custom).map((p) => `<label class="row small" style="gap:8px"><span class="ellipsis" style="flex:1">${esc(p.name)}</span><input class="input" style="width:72px" type="number" min="0" max="50" data-ao="${esc(p.id)}" value="${s.guard.atOnce[p.id] ?? s.guard.declared?.[p.id] ?? 0}" /></label>`).join("")}</div></div>
      <div class="row"><span class="spacer"></span><span class="dirty-hint">有未保存的修改</span><button class="btn primary" onclick="saveGuard(this)">保存</button></div>
    </div>`;
  else if (tab === "backup") cards = await backupCards();
  else if (tab === "domains") cards = await domainCards();
  else if (tab === "site") cards = `<div class="card card-pad" data-form="site">
      <div class="row" style="margin-bottom:12px">${ic("globe")}<h3 style="font-size:16px">站点</h3></div>
      <div class="field"><label>站点名称</label><input class="input" id="st-title" value="${esc(s.site.title)}" /></div>
      <div class="field"><label>副标题</label><input class="input" id="st-sub" value="${esc(s.site.subtitle || "")}" placeholder="显示在名称下面，如：自托管 · 多渠道聚合" /></div>
      <div class="grid g2" style="gap:12px;margin-bottom:12px">
        <div class="field" style="margin:0"><label>站点图标</label><div class="row"><img src="${logoURL()}" alt="" style="width:40px;height:40px;border-radius:10px;object-fit:contain;border:1px solid var(--line)" /><label class="btn sm">上传<input type="file" accept="image/*" hidden onchange="uploadBrand('logo',this)" /></label>${s.brand?.hasLogo ? `<button class="btn sm" onclick="uploadBrand('logo',null)">恢复默认</button>` : ""}</div><div class="help">同时用作浏览器标签图标，300KB 以内</div></div>
        <div class="field" style="margin:0"><label>管理员头像</label><div class="row">${s.brand?.hasAvatar ? `<span class="avatar has-img" style="width:40px;height:40px;cursor:default"><img src="/site-avatar?v=${s.brand.v}" alt="" /></span>` : `<span class="avatar" style="width:40px;height:40px">${esc((S.user?.username || "A")[0].toUpperCase())}</span>`}<label class="btn sm">上传<input type="file" accept="image/*" hidden onchange="uploadBrand('avatar',this)" /></label>${s.brand?.hasAvatar ? `<button class="btn sm" onclick="uploadBrand('avatar',null)">移除</button>` : ""}</div><div class="help">显示在右上角</div></div>
      </div>
      <div class="field"><label>顶部提示</label><input class="input" id="st-notice" value="${esc(s.site.notice)}" placeholder="只接入你本人的账号，请遵守各平台规则，合理使用" /></div>
      <div class="row"><span class="small muted">版本 v${esc(s.version)} · 已运行 ${esc(Math.floor(s.uptime / 3600000))} 小时</span><span class="spacer"></span><span class="dirty-hint">有未保存的修改</span><button class="btn primary" onclick="saveSite(this)">保存</button></div>
    </div>`;
  else cards = `<div class="card card-pad">
      <div class="row" style="margin-bottom:12px">${ic("shield")}<h3 style="font-size:16px">管理员账号</h3></div>
      <p class="small" style="color:var(--text-2);margin-top:0">当前账号 <b>${esc(S.user?.username)}</b>。修改后所有已登录的设备都需要重新登录。</p>
      <button class="btn" onclick="openPassword()">${ic("lock")}修改账号密码</button>
    </div>
    ${twofaCard()}
    ${await loginsCard()}
  `;
  const sub = STABS.map(([k, name, i]) => `<button class="${tab === k ? "on" : ""}" onclick="go('settings?tab=${k}')">${ic(i)}${name}</button>`).join("");
  return `<section class="sec"><div class="sec-head"><div><h2>系统设置</h2><p>签到计划、消息通知、账号保护、外观与后台安全。</p></div></div>
  <div class="set-layout"><nav class="set-nav">${sub}</nav><div class="grid ${tab === "notify" ? "" : "g2"} set-body">
    ${cards}
  </div></div></section>`;
}
// ---------- 定时探测与签到唤醒（0.6.1） ----------
const PROBE_ZH = { 0: "关闭", 20: "每 20 分钟", 30: "每 30 分钟", 60: "每 1 小时", 120: "每 2 小时", 240: "每 4 小时", 360: "每 6 小时" };
async function wakeCard(s) {
  const w = await api("/api/plus/wake").catch((e) => ({ error: e.message }));
  if (w.error) return `<div class="card card-pad"><div class="row">${ic("zap")}<h3 style="font-size:16px">定时探测与签到唤醒</h3></div><p class="small" style="color:var(--bad)">${esc(w.error)}</p></div>`;
  const synced = w.worker && JSON.stringify(w.worker.wakeUTC) === JSON.stringify(w.effective.map((t) => { const [h, m] = t.split(":").map(Number); const x = (h * 60 + m - 480 + 1440) % 1440; return String(Math.floor(x / 60)).padStart(2, "0") + ":" + String(x % 60).padStart(2, "0"); })) && Number(w.worker.probeMin) === Number(w.probeMin);
  return `<div class="card card-pad" data-form="wake">
      <div class="row" style="margin-bottom:12px">${ic("zap")}<h3 style="font-size:16px">定时探测与签到唤醒</h3><span class="tag ${w.workerErr ? "bad" : synced ? "ok" : "warn"}">${w.workerErr ? "Worker 连不上" : synced ? "已同步到 Cloudflare" : "未同步"}</span></div>
      <p class="small" style="color:var(--text-2);margin-top:0">由 Cloudflare Worker 定时执行。InstaBox 免费版空闲 30 分钟自动暂停（有请求会自动唤醒，没有冷却）；但机器一直醒着跑满运行时长后会被强制暂停并冷却 20 分钟到 2 小时，期间完全无法访问。</p>
      <div class="field"><label>健康探测</label><select class="input" id="wk-probe" style="max-width:220px">${w.choices.map((m) => `<option value="${m}" ${Number(w.probeMin) === m ? "selected" : ""}>${PROBE_ZH[m] || m + " 分钟"}</option>`).join("")}</select><div class="help">探测会访问网关一次。间隔少于 30 分钟会让机器一直醒着，容易被强制冷却；建议「关闭」或「每 1 小时」及以上</div></div>
      <div class="field"><label class="check"><input type="checkbox" id="wk-alert" ${w.alert ? "checked" : ""} />网关无法访问时发 QQ 告警（恢复时也会通知）</label>
        <label class="check" style="margin-top:6px"><input type="checkbox" id="wk-life" ${w.life !== false ? "checked" : ""} />休息、唤醒、启动时发 QQ 提醒</label><div class="help">被强制冷却时由 Cloudflare 立刻提醒并给出恢复时间；普通空闲休息在唤醒时一起告诉你休息了多久（休息期间服务器发不了消息）。QQ 对主动消息有额度限制，休息频繁时可以关掉</div></div>
      <div class="field"><label>签到唤醒时刻（北京时间）</label>
        <label class="check"><input type="radio" name="wk-mode" value="auto" ${w.mode === "auto" ? "checked" : ""} onchange="wkMode()" />按签到计划自动生成</label>
        <div class="help mono" style="margin:4px 0 8px 24px">${esc(w.auto.join("、"))}</div>
        <label class="check"><input type="radio" name="wk-mode" value="custom" ${w.mode === "custom" ? "checked" : ""} onchange="wkMode()" />自己填</label>
        <textarea class="input" id="wk-times" rows="3" style="max-width:420px;margin-top:6px;font-family:var(--mono)" ${w.mode === "custom" ? "" : "disabled"} placeholder="08:30 09:30 10:05 19:05 22:00">${esc((w.mode === "custom" ? w.times : w.auto).join(" "))}</textarea>
        <div class="help">用空格或逗号分开，分钟必须是 5 的倍数（Worker 每 5 分钟检查一次）。自动模式会包含：签到时间、失败重试的 4 个整点、各平台单独时刻（如 Qoder 10:05、ZCode 19:05）和补签时间，改了签到计划会自动更新</div></div>
      <div class="row"><span class="small muted">${w.workerErr ? esc(w.workerErr) : w.worker?.saved ? "Worker 上次更新 " + esc(fmtTime(w.worker.saved)) : "Worker 目前用的是代码默认值"}</span><span class="spacer"></span><span class="dirty-hint">有未保存的修改</span><button class="btn primary" onclick="saveWake(this)">保存并同步</button></div>
      <div class="small muted" style="margin-top:10px">也可以用其他定时服务访问：${esc(s.baseURL.replace(/\/v1$/, ""))}/cron/checkin?token=服务器上的 GW_CRON_TOKEN</div>
    </div>`;
}
function wkMode() {
  const custom = document.querySelector('input[name="wk-mode"]:checked')?.value === "custom";
  $("#wk-times").disabled = !custom;
}
async function saveWake(btn) {
  const mode = document.querySelector('input[name="wk-mode"]:checked')?.value || "auto";
  const body = { probeMin: Number($("#wk-probe").value), alert: $("#wk-alert").checked, life: $("#wk-life").checked, mode };
  if (mode === "custom") body.times = $("#wk-times").value;
  await busy(btn, () => api("/api/plus/wake", body)).then(() => { toast("已保存", "已同步到 Cloudflare Worker"); $(".card.dirty")?.classList.remove("dirty"); render(); }).catch(fail);
}
async function saveSchedule(btn) {
  await busy(btn, () => api("/api/settings", { schedule: { enabled: $("#sc-en").checked, time: $("#sc-time").value, retry: $("#sc-retry").checked, jitter: Number($("#sc-jit").value), makeup: $("#sc-mk").value, windows: Object.fromEntries($("#sc-win").value.split(/\n+/).map((l) => l.split("=").map((x) => x.trim())).filter((a) => a.length === 2 && a[0] && a[1])) } })).then(() => toast("签到计划已保存")).catch(fail);
  render();
}
const NT_FIELDS = {
  qqbot: [["appId", "AppID", "text", "q.qq.com → 开发管理"], ["secret", "AppSecret", "password", ""], ["sandbox", "沙箱环境（机器人未上线时勾选）", "check", ""]],
  email: [["host", "SMTP 服务器", "text", "QQ 邮箱 smtp.qq.com，163 邮箱 smtp.163.com，Gmail smtp.gmail.com"], ["port", "端口", "number", "465（SSL）或 587（STARTTLS）"], ["user", "邮箱账号", "text", ""], ["pass", "授权码", "password", "不是登录密码：邮箱设置里开启 SMTP 后生成"], ["to", "收件人", "text", "留空 = 发给自己，多个用逗号分开"]],
  pushplus: [["token", "Token", "password", "pushplus.plus 微信扫码登录 → 一对一推送 → 复制 token"], ["topic", "群组编码（可选）", "text", ""]],
  serverchan: [["key", "SendKey", "password", "sct.ftqq.com 微信扫码登入 → Key&API。免费版每天 5 条、只显示标题"]],
  telegram: [["botToken", "Bot Token", "password", "找 @BotFather 创建机器人"], ["chatId", "Chat ID", "text", "给机器人发一句话后，用 @userinfobot 查自己的 ID"], ["apiBase", "API 地址（可选）", "text", "服务器连不上 api.telegram.org 时填反代地址"]],
  bark: [["url", "Bark 推送地址", "password", "Bark App 里复制，形如 https://api.day.app/你的Key"]],
  webhook: [["kind", "类型", "select", ""], ["url", "Webhook 地址", "password", "企业微信 / 钉钉 / 飞书群 → 添加群机器人 → 复制地址"]],
};
function notifyCard(s, root) {
  const n = s.notify;
  const ago = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "");
  const chans = Object.keys(NT_FIELDS).map((id) => {
    const c = n.channels[id] || {};
    const fields = NT_FIELDS[id].map(([f, label, type, help]) => {
      const fid = `nt-${id}-${f}`;
      if (type === "check") return `<div class="field"><label class="check"><input type="checkbox" id="${fid}" ${c[f] ? "checked" : ""} />${label}</label></div>`;
      if (type === "select") return `<div class="field"><label>${label}</label><select class="input" id="${fid}">${[["", "自动识别"], ["wecom", "企业微信群机器人"], ["dingtalk", "钉钉群机器人"], ["feishu", "飞书群机器人"], ["generic", "通用 JSON（POST title/content）"]].map(([k, v]) => `<option value="${k}" ${c[f] === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>`;
      const ph = type === "password" ? (c["has_" + f] ? "已保存 " + esc(c[f + "_preview"]) + "，留空不修改" : "") : "";
      return `<div class="field"><label>${label}</label><input class="input" id="${fid}" type="${type}" ${type === "password" ? `placeholder="${ph}" autocomplete="off"` : `value="${esc(c[f] ?? "")}"`} />${help ? `<div class="help">${esc(help)}</div>` : ""}</div>`;
    }).join("");
    let extra = "";
    if (id === "qqbot") {
      extra = `<div class="field"><label>回调地址（填到 q.qq.com → 开发管理 → 回调配置，勾选「单聊事件」）</label><div class="copy-line"><span>${esc(root)}/qqbot/callback</span></div></div>
        <div class="field"><label>服务器出口 IP（加到 q.qq.com → 开发管理 → IP 白名单）</label><div class="copy-line"><span>${esc(n.egressIP || "获取失败，稍后刷新")}</span></div><div class="help">InstaBox 的出口 IP 可能会变，提示「不在白名单」时回来看这里。</div></div>
        <div class="row small" style="margin-bottom:10px">${c.bound ? `<span class="tag ok">已绑定 ${esc(c.openid)}</span><span class="muted">${ago(c.boundAt)}</span><button class="btn sm" onclick="unbindQQ(this)">解除绑定</button>` : `<span class="tag bad">未绑定</span><span class="muted">保存后，在 QQ 里私聊机器人发一句「状态」即可绑定</span>`}</div>
        <div class="help" style="margin-bottom:10px">私聊机器人：发「状态」看今天的签到结果，发「签到」立即补签。机器人没上线时，先在「沙箱配置」里把自己的 QQ 加为单聊成员。</div>`;
    }
    const last = c.last ? `<span class="small ${c.last.ok ? "muted" : ""}" style="${c.last.ok ? "" : "color:var(--bad)"}">上次${c.last.ok ? "发送成功" : "失败：" + esc(c.last.error || "")} · ${ago(c.last.at)}</span>` : "";
    return `<details class="nt-ch" ${c.enabled ? "open" : ""} style="border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-bottom:8px">
      <summary class="row" style="cursor:pointer;gap:8px"><b>${esc(c.label || id)}</b><span class="tag ${c.enabled ? "ok" : ""}" data-en-tag="${id}" data-was="${c.enabled ? 1 : 0}">${c.enabled ? "已开启" : "未开启"}</span><span class="spacer"></span>${last}</summary>
      <div style="margin-top:10px"><div class="field"><label class="check"><input type="checkbox" id="nt-${id}-enabled" ${c.enabled ? "checked" : ""} />开启这个通道</label></div>
      ${fields}${extra}
      <div class="row"><button class="btn sm" onclick="testNotify('${id}',this)">保存并发送测试</button></div></div></details>`;
  }).join("");
  return `<div class="card card-pad" data-form="notify" style="grid-column:1/-1">
      <div class="row" style="margin-bottom:12px">${ic("bell")}<h3 style="font-size:16px">消息通知</h3><span class="spacer"></span><span class="small muted">可同时开启多个，每个通道单独发送，一个失败不影响其他</span></div>
      <div class="field"><label>什么时候通知</label><select class="input" id="nt-mode" style="max-width:360px">
        ${[["off", "关闭"], ["daily", "每天签到后发一条汇总（异常随时提醒）"], ["every", "每次有签到结果都发"], ["error", "仅异常时提醒"]].map(([k, v]) => `<option value="${k}" ${n.mode === k ? "selected" : ""}>${v}</option>`).join("")}</select>
        <div class="help">汇总包含每个账号的签到结果、获得积分、连签天数，以及各平台的成长任务。</div></div>
      ${chans}
      <div class="row"><span class="spacer"></span><span class="dirty-hint">有未保存的修改</span><button class="btn primary" onclick="saveNotify(this)">保存全部</button></div>
    </div>`;
}
function notifyBody() {
  const channels = {};
  for (const id of Object.keys(NT_FIELDS)) {
    const o = { enabled: $(`#nt-${id}-enabled`).checked };
    for (const [f, , type] of NT_FIELDS[id]) {
      const el = $(`#nt-${id}-${f}`);
      if (!el) continue;
      o[f] = type === "check" ? el.checked : type === "password" ? el.value.trim() || "__keep__" : el.value.trim();
    }
    channels[id] = o;
  }
  return { mode: $("#nt-mode").value, channels };
}
async function saveNotify(btn) {
  await busy(btn, () => api("/api/settings", { notify: notifyBody() })).then(() => toast("通知设置已保存")).catch(fail);
  render();
}
async function testNotify(id, btn) {
  await busy(btn, async () => {
    await api("/api/settings", { notify: notifyBody() });
    const r = await api("/api/settings/notify-test", { channel: id });
    r.ok ? toast("测试消息已发送", "去对应的 App 里看看") : toast("发送失败", r.error, "bad");
  }).catch(fail);
  render();
}
async function unbindQQ(btn) {
  if (!confirm("解除绑定后要重新私聊机器人才能收到通知，确定吗？")) return;
  await busy(btn, () => api("/api/settings", { notify: { channels: { qqbot: { unbind: true } } } })).then(() => toast("已解除绑定")).catch(fail);
  render();
}
async function saveGuard(btn) {
  const atOnce = {};
  document.querySelectorAll("[data-ao]").forEach((i) => (atOnce[i.dataset.ao] = Number(i.value)));
  await busy(btn, () => api("/api/settings", { guard: { concurrency: Number($("#gd-c").value), queueWaitSec: Number($("#gd-q").value), cooldownSec: Number($("#gd-cd").value), atOnce } })).then(() => toast("账号保护已保存")).catch(fail);
  await loadSettings();
  render();
}
async function saveSite(btn) {
  await busy(btn, () => api("/api/settings", { site: { title: $("#st-title").value.trim(), subtitle: $("#st-sub").value.trim(), notice: $("#st-notice").value.trim() } })).then(() => toast("已保存")).catch(fail);
  await loadSettings();
  applyBrand();
  render();
}
// 图片读成 data URL；大图先缩到 256px 以内再存
async function uploadBrand(kind, input) {
  try {
    let data = "";
    if (input) {
      const f = input.files?.[0];
      if (!f) return;
      data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); });
      if (!/svg/.test(f.type) && (f.size > 120 * 1024)) {
        const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = data; });
        const k = Math.min(1, 256 / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        data = c.toDataURL("image/png");
      }
    }
    await api("/api/settings", { brand: { [kind]: data } });
    toast(data ? "已更新" : "已恢复默认");
    await loadSettings();
    applyBrand();
    render();
  } catch (e) { fail(e); }
}
function openPassword() {
  modal("修改管理员账号密码", `
    <div class="field"><label>账号</label><input class="input" id="pw-u" value="${esc(S.user?.username)}" /></div>
    <div class="field"><label>原密码</label><input class="input" id="pw-o" type="password" autocomplete="current-password" /></div>
    <div class="field"><label>新密码</label><input class="input" id="pw-n" type="password" autocomplete="new-password" placeholder="至少 8 位" /></div>
    <div class="field"><label>再输一次</label><input class="input" id="pw-n2" type="password" autocomplete="new-password" /></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" id="pw-go">保存</button>`);
  $("#pw-go").onclick = async () => {
    if ($("#pw-n").value !== $("#pw-n2").value) return toast("两次输入的新密码不一样", "", "bad");
    try {
      await api("/api/auth/password", { username: $("#pw-u").value.trim(), old: $("#pw-o").value, password: $("#pw-n").value });
      closeModal();
      toast("已修改", "请用新密码重新登录");
      S.user = null;
      render();
    } catch (e) {
      fail(e);
    }
  };
}

// ---------- 弹窗 ----------
function modal(title, body, foot = "", cls = "") {
  $("#modal-root").innerHTML = `<div class="overlay" onclick="if(event.target===this)closeModal()"><div class="modal ${cls}"><div class="modal-head"><h3>${title}</h3><span class="spacer"></span><button class="icon-btn" onclick="closeModal()">${ic("x")}</button></div><div class="modal-body">${body}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ""}</div></div>`;
}
function closeModal() {
  $("#modal-root").innerHTML = "";
  if (SI.id) cancelSI();
}
function confirmBox(title, text, ok = "确定") {
  return new Promise((res) => {
    modal(esc(title), `<p style="margin:0">${esc(text)}</p>`, `<button class="btn" id="cf-no">取消</button><button class="btn primary" id="cf-yes">${esc(ok)}</button>`);
    $("#cf-no").onclick = () => (closeModal(), res(false));
    $("#cf-yes").onclick = () => (closeModal(), res(true));
  });
}
document.addEventListener("keydown", (e) => e.key === "Escape" && $("#modal-root").innerHTML && closeModal());
document.addEventListener("click", (e) => {
  if (S.menu && !e.target.closest(".menu") && !e.target.closest(".avatar")) { S.menu = false; render(); }
  if (S.bell && !e.target.closest(".bell-panel") && !e.target.closest(".bell")) { S.bell = false; render(); }
});

// ---------- 渲染 ----------
const VIEW_FN = { dashboard: viewDashboard, channels: viewChannels, checkin: viewCheckin, tokens: viewTokens, logs: viewLogs, stats: viewStats, models: viewModels, settings: viewSettings };
let renderSeq = 0;
async function render() {
  const root = $("#root");
  if (S.user === undefined) return;
  if (!S.user) {
    root.innerHTML = loginPage();
    setTimeout(() => $("#lp")?.focus(), 30);
    return;
  }
  const seq = ++renderSeq;
  const fn = VIEW_FN[S.view] || viewDashboard;
  const keep = $("#page") ? $("#page").innerHTML : `<div class="row muted"><span class="spinner"></span>加载中…</div>`;
  const focusId = document.activeElement?.closest?.(".input-icon") ? document.activeElement : null;
  root.innerHTML = shell(keep);
  try {
    const html = await fn();
    if (seq !== renderSeq) return;
    root.innerHTML = shell(html);
    if (focusId) {
      const el = root.querySelector(`.input-icon input[placeholder="${focusId.placeholder}"]`);
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    }
  } catch (e) {
    if (seq !== renderSeq || !S.user) return;
    root.innerHTML = shell(`<div class="callout bad">${ic("alert")}<span>加载失败：${esc(e.message)}</span></div>`);
  }
}

async function boot() {
  S.pub = await api("/api/public/site").catch(() => null);
  applyBrand();
  try {
    S.user = await api("/api/auth/me");
    await Promise.all([loadSettings().catch(() => {}), loadAlerts(false)]);
    applyBrand();
  } catch {
    S.user = null;
  }
  render();
}
boot();

// ---------- 0.4.7：提醒铃铛 ----------
const seenSet = () => new Set(JSON.parse(localStorage.getItem("gw-seen") || "[]"));
const unread = () => { const seen = seenSet(); return (S.alerts || []).filter((a) => !seen.has(a.id)); };
let alertsAt = 0;
async function loadAlerts(rerender) {
  if (!S.user || Date.now() - alertsAt < 20000) return;
  alertsAt = Date.now();
  try {
    const before = unread().length;
    S.alerts = await api("/api/alerts");
    if (rerender && unread().length !== before && !$(".card.dirty")) render();
  } catch {}
}
setInterval(() => loadAlerts(true), 120000);
function markSeen(ids) {
  const seen = seenSet();
  ids.forEach((i) => seen.add(i));
  const live = new Set((S.alerts || []).map((a) => a.id));
  localStorage.setItem("gw-seen", JSON.stringify([...seen].filter((i) => live.has(i)).slice(-300)));
}
function bellPanel() {
  const seen = seenSet();
  const list = S.alerts || [];
  return `<div class="menu bell-panel">
    <div class="row" style="padding:8px 10px"><b>提醒</b><span class="spacer"></span>${unread().length ? `<button class="btn sm ghost" onclick="markSeen(S.alerts.map((a)=>a.id));render()">全部已读</button>` : ""}</div>
    <div class="sep"></div>
    ${list.length ? list.map((a) => `<button class="bell-item ${seen.has(a.id) ? "read" : ""}" onclick="markSeen(['${esc(a.id)}']);S.bell=false;go('${esc(a.go)}')"><i class="lv ${a.level}"></i><span><b>${esc(a.title)}</b><span class="small muted">${esc(a.text)}</span></span></button>`).join("") : `<div class="small muted" style="padding:14px 10px;text-align:center">一切正常，没有需要处理的事</div>`}
    <div class="sep"></div>
    <div class="small muted" style="padding:6px 10px">需要重新登录、签到失败、额度低于 10%、令牌快到期、后台登录失败</div>
  </div>`;
}

// ---------- 版本徽标：上游插件自动更新后显示 ----------
function updBadge() {
  const u = S.user?.updates?.list?.[0];
  if (!u) return "";
  const fresh = u.at > Number(localStorage.getItem("gw-upd-seen") || 0) && Date.now() - u.at < 7 * 86400000;
  return fresh ? ` <button class="upd-badge" onclick="openUpdates()">已更新</button>` : "";
}
function openUpdates() {
  localStorage.setItem("gw-upd-seen", String(Date.now()));
  const U = S.user?.updates || { list: [] };
  modal("上游插件更新记录", `<p class="small muted" style="margin-top:0">每天 07:00 自动检查 magpie 插件仓库，有相关改动就更新并重启。当前插件版本 <code>${esc(U.rev || "未知")}</code>。</p>
    ${U.list.length ? U.list.map((u) => `<div class="card card-pad" style="margin-bottom:8px;padding:12px"><div class="row small"><b>${esc(fmtTime(u.at))}</b><span class="spacer"></span><code>${esc(u.from)} → ${esc(u.to)}</code></div><ul class="small" style="margin:8px 0 0;padding-left:18px">${(u.subjects || []).map((t) => `<li>${esc(t)}</li>`).join("") || "<li>（无提交说明）</li>"}</ul></div>`).join("") : `<div class="empty"><b>还没有更新记录</b>插件有更新后会出现在这里。</div>`}`,
    `<button class="btn primary" onclick="closeModal()">好的</button>`);
  render();
}

// ---------- 顶栏「接入」 ----------
async function openConnect(preKey) {
  let toks = [], doms = [];
  try { [toks, doms] = await Promise.all([api("/api/tokens").then((t) => t.filter((x) => x.enabled)), api("/api/plus/domains").catch(() => [])]); } catch {}
  const prim = doms.find((d) => d.primary)?.host;
  const st = { tok: preKey || toks[0]?.key || "", cl: "general", host: prim || location.host };
  const hosts = [...new Set([st.host, ...doms.map((d) => d.host), location.host])];
  const CL = [
    ["general", "通用", (k, base) => `Base URL：${base}\nAPI Key：${k}\n模型名：渠道/模型（在「模型广场」复制）`],
    ["qoder", "Qoder", (k, base) => `设置 → 模型 → 自定义模型 → 添加\n提供商：OpenAI 兼容\nBase URL：${base}\nAPI Key：${k}\n点「获取模型」，选需要的模型（例如 workbuddy/glm-5.2）`],
    ["dsh", "DeepSeek Harness", (k, base) => `设置 → 模型服务 → 新增 OpenAI 兼容服务\nBase URL：${base}\nAPI Key：${k}\n点「获取模型」`],
    ["cherry", "Cherry Studio", (k, base) => `设置 → 模型服务 → 添加\n提供商类型：OpenAI\nAPI 地址：${base.replace(/\/v1$/, "")}\nAPI 密钥：${k}\n然后点「管理」拉取模型列表`],
    ["cursor", "Cursor", (k, base) => `Settings → Models → OpenAI API Key\nAPI Key：${k}\n打开 Override OpenAI Base URL：${base}\n再在模型列表里手动添加「渠道/模型」`],
    ["claude", "Claude Code", (k, base) => `# 任意渠道的模型都能用（网关自动转换协议）\nexport ANTHROPIC_BASE_URL=${base.replace(/\/v1$/, "")}\nexport ANTHROPIC_AUTH_TOKEN=${k}\nexport ANTHROPIC_MODEL=渠道/模型\nclaude`],
    ["codex", "Codex CLI", (k, base) => `# ~/.codex/config.toml\nmodel = "渠道/模型"\nmodel_provider = "gw"\n\n[model_providers.gw]\nname = "网关"\nbase_url = "${base}"\nenv_key = "GW_API_KEY"\nwire_api = "responses"  # 新版 Codex 只支持 responses，任意模型都能用\n\n# 终端里先执行：export GW_API_KEY=${k}`],
    ["opencode", "OpenCode", (k, base) => JSON.stringify({ provider: { gw: { npm: "@ai-sdk/openai-compatible", name: S.settings?.site?.title || "网关", options: { baseURL: base, apiKey: k }, models: { "渠道/模型": {} } } } }, null, 2)],
    ["curl", "curl", (k, base) => `curl ${base}/chat/completions \\\n  -H "Authorization: Bearer ${k}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"渠道/模型","messages":[{"role":"user","content":"你好"}]}'`],
  ];
  const draw = () => {
    const k = st.tok || "sk-你的令牌";
    const base = `https://${st.host}/v1`;
    const text = CL.find((c) => c[0] === st.cl)[2](k, base);
    $("#cn-base").innerHTML = `<span>${esc(base)}</span><button class="btn sm" id="cn-cb">${ic("copy")}</button>`;
    $("#cn-cb").onclick = () => copy(base);
    $("#cn-body").innerHTML = `<div class="seg" style="margin-bottom:10px">${CL.map(([id, name]) => `<button class="${st.cl === id ? "on" : ""}" data-cl="${id}">${name}</button>`).join("")}</div>
      <pre class="code" style="white-space:pre-wrap">${esc(text)}</pre>
      <div class="row" style="margin-top:10px"><span class="small muted">${/eu\.cc$/.test(st.host) ? "这个域名在中国大陆被墙，国内请选别的" : ""}</span><span class="spacer"></span><button class="btn sm primary" id="cn-copy">${ic("copy")}复制</button></div>`;
    $("#cn-body").querySelectorAll("[data-cl]").forEach((b) => (b.onclick = () => { st.cl = b.dataset.cl; draw(); }));
    $("#cn-copy").onclick = () => copy(text, "已复制");
  };
  modal("接入客户端", `
    <div class="grid g2">
      <div class="field"><label>域名</label><select class="input" id="cn-host">${hosts.map((h) => `<option value="${esc(h)}" ${h === st.host ? "selected" : ""}>${esc(h)}${h === prim ? "（国内推荐）" : /eu\.cc$/.test(h) ? "（仅海外）" : ""}</option>`).join("")}</select></div>
      <div class="field"><label>用哪个令牌</label>${toks.length ? `<select class="input" id="cn-tok">${toks.map((t) => `<option value="${esc(t.key)}" ${t.key === st.tok ? "selected" : ""}>${esc(t.name)}（${esc(t.key.slice(0, 7))}…${esc(t.key.slice(-4))}）</option>`).join("")}</select>` : `<div class="row small"><span class="muted">还没有可用的令牌</span><button class="btn sm" onclick="closeModal();go('tokens')">去新建</button></div>`}</div>
    </div>
    <div class="field"><label>Base URL（OpenAI 兼容）</label><div class="copy-line" id="cn-base"></div></div>
    <div id="cn-body"></div>`, `<button class="btn primary" onclick="closeModal()">好的</button>`);
  const sel = $("#cn-tok");
  if (sel) sel.onchange = () => { st.tok = sel.value; draw(); };
  $("#cn-host").onchange = (e) => { st.host = e.target.value; draw(); };
  draw();
}

// ---------- 安全：两步验证与登录记录 ----------
function twofaCard() {
  const on = S.user?.twofa;
  return `<div class="card card-pad">
    <div class="row" style="margin-bottom:12px">${ic("shield")}<h3 style="font-size:16px">两步验证</h3><span class="tag ${on ? "ok" : ""}">${on ? "已开启" : "未开启"}</span></div>
    <p class="small" style="color:var(--text-2);margin-top:0">登录时除了密码，还要输入手机验证器（微软 / 谷歌 Authenticator、1Password 等）里的 6 位动态码。</p>
    ${on ? `<button class="btn danger" onclick="open2fa(false)">关闭两步验证</button>` : `<button class="btn primary" onclick="open2fa(true)">${ic("shield")}开启两步验证</button>`}
  </div>`;
}
function open2fa(enable) {
  modal(enable ? "开启两步验证" : "关闭两步验证", `
    <div class="field"><label>管理员密码</label><input class="input" id="tf-pw" type="password" autocomplete="current-password" /></div>
    ${enable ? "" : `<div class="field"><label>验证器里的 6 位码</label><input class="input" id="tf-code" inputmode="numeric" maxlength="6" /></div>`}
    <div id="tf-step"></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" id="tf-go">${enable ? "下一步" : "关闭"}</button>`);
  $("#tf-go").onclick = async () => {
    try {
      if (!enable) {
        await api("/api/auth/2fa/disable", { password: $("#tf-pw").value, code: $("#tf-code").value.trim() });
        closeModal(); toast("已关闭两步验证");
        S.user = await api("/api/auth/me"); render();
        return;
      }
      const r = await api("/api/auth/2fa/setup", { password: $("#tf-pw").value });
      let qr = "";
      try { const q = qrcode(0, "M"); q.addData(r.uri); q.make(); qr = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); } catch {}
      $("#tf-step").innerHTML = `<div class="row" style="align-items:flex-start;gap:14px"><div class="tf-qr">${qr}</div><div class="small" style="flex:1"><p style="margin-top:0">1. 用验证器 App 扫描二维码。</p><p>扫不了就手动输入密钥：</p><div class="copy-line"><span style="word-break:break-all">${esc(r.secret)}</span><button class="btn sm" onclick="copy('${esc(r.secret)}')">${ic("copy")}</button></div><p>2. 输入 App 显示的 6 位码确认。</p></div></div>
        <div class="field"><label>6 位验证码</label><input class="input" id="tf-code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" /></div>`;
      $("#tf-pw").disabled = true;
      $("#tf-go").textContent = "确认开启";
      $("#tf-go").onclick = async () => {
        try {
          await api("/api/auth/2fa/enable", { code: $("#tf-code").value.trim() });
          closeModal(); toast("两步验证已开启", "下次登录需要输入验证码");
          S.user = await api("/api/auth/me"); render();
        } catch (e) { fail(e); }
      };
      $("#tf-code").focus();
    } catch (e) { fail(e); }
  };
}
const uaShort = (ua) => {
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : ua ? ua.split(/[ /]/)[0] : "";
  return [br, os].filter(Boolean).join(" · ") || "未知";
};
function loginRows(rows) {
  return rows.length ? `<div class="table-wrap"><table class="t"><tr><th>时间</th><th>结果</th><th>IP</th><th>设备</th></tr>${rows.map((r) => `<tr><td class="small">${esc(fmtTime(r.at))}</td><td><span class="tag ${r.ok ? "ok" : "bad"}">${r.ok ? "成功" : "失败"}</span> <span class="small muted">${esc(r.reason || "")}</span></td><td class="small"><code>${esc(r.ip || "")}</code></td><td class="small">${esc(uaShort(r.ua || ""))}</td></tr>`).join("")}</table></div>` : `<div class="small muted">还没有记录（从 0.4.7 开始记录）</div>`;
}
async function loginsCard() {
  let rows = [];
  try { rows = await api("/api/auth/logins"); } catch {}
  return `<div class="card card-pad" style="grid-column:1/-1">
    <div class="row" style="margin-bottom:12px">${ic("clock")}<h3 style="font-size:16px">登录记录</h3><span class="spacer"></span><span class="small muted">保留 90 天 · 同一 IP 连续失败 8 次锁定 15 分钟</span></div>
    ${loginRows(rows.slice(0, 15))}
  </div>`;
}
async function openLogins() {
  let rows = [];
  try { rows = await api("/api/auth/logins"); } catch (e) { return fail(e); }
  modal("登录记录", loginRows(rows), `<button class="btn primary" onclick="closeModal()">好的</button>`, "wide");
}

// ================= 0.5 新增 =================
const kfmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n || 0));

// ---------- 用量统计 ----------
async function viewStats() {
  const days = S.statDays || 14;
  const st = await api("/api/plus/stats?days=" + days);
  const max = Math.max(1, ...st.byDay.map((d) => d.tok || 0));
  const maxR = Math.max(1, ...st.byDay.map((d) => d.req || 0));
  const sum = st.byDay.reduce((a, d) => ({ req: a.req + d.req, tok: a.tok + (d.tok || 0), err: a.err + d.err }), { req: 0, tok: 0, err: 0 });
  const bars = st.byDay.map((d) => `<div class="bar-col" title="${esc(d.day)}：${d.req} 次，${kfmt(d.tok)} tokens，失败 ${d.err}"><div class="bar-v">${d.tok ? kfmt(d.tok) : ""}</div><div class="bar" style="height:${Math.round(((d.tok || 0) / max) * 100)}%"></div><div class="bar r" style="height:${Math.round((d.req / maxR) * 100)}%"></div><div class="bar-l">${esc(d.day.slice(5))}</div></div>`).join("");
  const tbl = (title, rows, cols) => `<div class="card card-pad"><h3 style="font-size:15px;margin-bottom:10px">${title}</h3>${rows.length ? `<div class="table-wrap"><table class="t"><tr>${cols.map((c) => `<th>${c[0]}</th>`).join("")}</tr>${rows.map((r) => `<tr>${cols.map((c) => `<td class="${c[2] || ""}">${c[1](r)}</td>`).join("")}</tr>`).join("")}</table></div>` : `<div class="muted small">暂无数据</div>`}</div>`;
  const ms = (v) => (v ? (v / 1000).toFixed(1) + " s" : "—");
  return `<section class="sec">
    <div class="sec-head"><div><h2>用量统计</h2><p>按天、按令牌、按模型统计调用量；渠道按平均耗时从慢到快排</p></div>
      <div class="seg">${[7, 14, 30].map((d) => `<button class="${days === d ? "on" : ""}" onclick="S.statDays=${d};render()">${d} 天</button>`).join("")}</div></div>
    <div class="grid g4">
      <div class="card stat"><div class="label">请求数</div><div class="num">${fmtNum(sum.req)}</div><div class="hint">最近 ${days} 天</div></div>
      <div class="card stat"><div class="label">tokens</div><div class="num">${kfmt(sum.tok)}</div><div class="hint">输入 + 输出</div></div>
      <div class="card stat"><div class="label">失败</div><div class="num ${sum.err ? "bad" : "ok"}">${fmtNum(sum.err)}</div><div class="hint">${sum.req ? Math.round((sum.err / sum.req) * 100) : 0}%</div></div>
      <div class="card stat"><div class="label">最常用模型</div><div class="num" style="font-size:16px">${esc(st.byModel[0]?.name || "—")}</div><div class="hint">${st.byModel[0] ? st.byModel[0].req + " 次" : ""}</div></div>
    </div>
  </section>
  <section class="sec"><div class="card card-pad"><div class="row" style="margin-bottom:8px"><h3 style="font-size:15px">每日用量</h3><span class="spacer"></span><span class="small muted"><i class="lg"></i>tokens <i class="lg r"></i>请求数</span></div><div class="bars">${bars}</div></div></section>
  <section class="sec"><div class="grid g2">
    ${tbl("按令牌", st.byToken, [["令牌", (r) => esc(r.name || "—")], ["请求", (r) => fmtNum(r.req)], ["tokens", (r) => kfmt(r.tok)]])}
    ${tbl("按模型", st.byModel, [["模型", (r) => esc(r.name), "mono small"], ["请求", (r) => fmtNum(r.req)], ["tokens", (r) => kfmt(r.tok)], ["失败", (r) => (r.err ? `<span class="tag bad">${r.err}</span>` : "0")]])}
  </div></section>
  <section class="sec">${tbl("渠道耗时（最慢的在前）", st.byChannel, [["渠道", (r) => esc(r.name)], ["请求", (r) => fmtNum(r.req)], ["平均耗时", (r) => ms(r.avg_ms)], ["平均首字", (r) => ms(r.first_ms)], ["失败", (r) => (r.err ? `<span class="tag bad">${r.err}</span>` : "0")]])}</section>`;
}

// ---------- 签到日历 ----------
async function calendarSection() {
  const month = S.calMonth || new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
  const c = await api("/api/plus/calendar?month=" + month).catch(() => ({ channels: [] }));
  const [y, m] = month.split("-").map(Number);
  const nd = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const shift = (n) => { const d = new Date(Date.UTC(y, m - 1 + n, 1)); return d.toISOString().slice(0, 7); };
  const cls = (o) => (["claimed", "done"].includes(o) ? "ok" : ["failed", "captcha"].includes(o) ? "bad" : o ? "mid" : "");
  const rows = c.channels.map((ch) => {
    const cells = Array.from({ length: nd }, (_, i) => {
      const d = `${month}-${String(i + 1).padStart(2, "0")}`;
      const o = ch.days[d];
      return `<i class="hm ${cls(o)} ${d === today ? "today" : ""} ${d > today ? "future" : ""}" title="${d}：${o ? OUT_ZH[o] || o : d > today ? "未到" : "没签"}"></i>`;
    }).join("");
    const p = provOf(ch.provider);
    return `<tr><td><div class="row">${plogo(p, 20)}<span class="small">${esc(p.name)}</span></div><div class="small muted mono">${esc(ch.key)}</div></td><td><div class="hm-row">${cells}</div></td><td class="small">${ch.ok} 天${ch.bad ? ` <span class="tag bad">失败 ${ch.bad}</span>` : ""}</td><td class="small"><b>+${Math.round(ch.credit)}</b></td></tr>`;
  }).join("");
  const total = c.channels.reduce((a, x) => a + x.credit, 0);
  return `<section class="sec">
    <div class="sec-head"><div><h2>签到日历</h2><p>每格一天：绿 = 成功，红 = 失败或要验证码，灰 = 没签。本月共拿到 +${Math.round(total)}</p></div>
    <div class="row"><button class="btn sm" onclick="S.calMonth='${shift(-1)}';render()">上个月</button><b>${esc(month)}</b><button class="btn sm" ${month >= today.slice(0, 7) ? "disabled" : ""} onclick="S.calMonth='${shift(1)}';render()">下个月</button></div></div>
    ${rows ? `<div class="card table-wrap"><table class="t"><tr><th>账号</th><th>${esc(month)}</th><th>成功</th><th>本月积分</th></tr>${rows}</table></div>` : `<div class="empty"><b>这个月还没有签到记录</b></div>`}
  </section>`;
}

// ---------- 令牌轮换 ----------
async function rotateToken(id, name) {
  modal("轮换 Key", `<p>给「${esc(name)}」生成一个新的 API Key，旧 Key 在宽限期后失效。用到它的客户端要换成新 Key。</p>
    <div class="field"><label>旧 Key 宽限期</label><select class="input" id="rt-h" style="max-width:220px"><option value="24">24 小时</option><option value="72">3 天</option><option value="168">7 天</option><option value="0">立即失效</option></select></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn primary" id="rt-go">生成新 Key</button>`);
  $("#rt-go").onclick = async () => {
    try {
      const r = await api("/api/tokens/rotate", { id, grace_hours: Number($("#rt-h").value) });
      closeModal();
      render();
      modal("新 Key 已生成", `<div class="copy-line"><span>${esc(r.key)}</span><button class="btn sm primary" onclick="copy('${esc(r.key)}','新 Key 已复制')">${ic("copy")}复制</button></div><p class="small muted" style="margin-top:12px">${r.old_until ? `旧 Key 在 ${esc(fmtTime(r.old_until))} 之前还能用。` : "旧 Key 已立即失效。"}</p>`, `<button class="btn primary" onclick="closeModal()">好的</button>`);
    } catch (e) { fail(e); }
  };
}

// ---------- 日志详情与重发 ----------
async function logDetail(id) {
  try {
    const x = await api("/api/logs/detail?id=" + id);
    let body = "";
    if (x.req_body) { try { body = JSON.stringify(JSON.parse(x.req_body), null, 2); } catch { body = x.req_body; } }
    const kv = (k, v) => `<div class="kv"><span class="muted">${k}</span><span>${v}</span></div>`;
    modal(`日志 #${x.id}`, `
      <div class="grid g2">${kv("时间", esc(fmtTime(x.at)))}${kv("令牌", esc(x.token_name || "—"))}${kv("模型", `<span class="mono">${esc(x.model || "—")}</span>`)}${kv("渠道", esc(x.channel || "—") + (x.retries ? `（换了 ${x.retries} 次账号）` : ""))}${kv("接口", esc(x.endpoint || ""))}${kv("状态", esc(x.status))}${kv("来源", esc(x.ip || "") + (x.host ? " · " + esc(x.host) : ""))}${kv("耗时", ((x.latency_ms || 0) / 1000).toFixed(1) + " s")}</div>
      ${x.error ? `<div class="field"><label>上游返回的错误</label><pre class="code" style="color:var(--bad)">${esc(x.error)}</pre></div>` : ""}
      ${body ? `<div class="field"><label>请求原文</label><pre class="code">${esc(body)}</pre></div>` : x.status >= 400 ? `<div class="small muted">没有保存请求原文（只保存 3 天内失败的请求）</div>` : ""}
      <div id="rp-out"></div>`,
      `${body && x.endpoint === "/v1/chat/completions" ? `<button class="btn primary" id="rp-go">${ic("refresh")}重发一次</button>` : ""}<button class="btn" onclick="closeModal()">关闭</button>`, "wide");
    const b = $("#rp-go");
    if (b) b.onclick = () => busy(b, async () => {
      const r = await api("/api/logs/replay", { id });
      let t = r.body;
      try { t = JSON.stringify(JSON.parse(r.body), null, 2); } catch {}
      $("#rp-out").innerHTML = `<div class="field"><label>重发结果：HTTP ${esc(r.status)} · ${(r.ms / 1000).toFixed(1)} s</label><pre class="code" style="${r.status >= 400 ? "color:var(--bad)" : ""}">${esc(t)}</pre></div>`;
    }).catch(fail);
  } catch (e) { fail(e); }
}

// ---------- 模型对外显示 ----------
function toggleShown(id, on) {
  const s = new Set(S.shownDraft ?? [...S.shown]);
  on ? s.add(id) : s.delete(id);
  S.shownDraft = [...s];
  render();
}
async function saveShown(btn) {
  await busy(btn, async () => {
    await api("/api/plus/config", { modelsShown: S.shownDraft || [] });
    toast("已保存", S.shownDraft?.length ? `客户端只会看到这 ${S.shownDraft.length} 个模型` : "客户端会看到全部模型");
    S.shownDraft = null;
  }).catch(fail);
  render();
}

// ---------- 备份与迁移 ----------
async function backupCards() {
  const b = await api("/api/plus/backups").catch((e) => ({ local: [], cloud: [], cloudErr: e.message, state: {}, key: "" }));
  const st = b.state || {};
  const size = (n) => (n ? (n / 1024).toFixed(0) + " KB" : "");
  const list = (arr, where) => arr.length ? `<div class="table-wrap"><table class="t">${arr.map((f) => `<tr><td class="small mono">${esc(f.name)}</td><td class="small muted">${size(f.size)}</td><td style="text-align:right"><button class="btn sm" onclick="restoreBk('${where}','${esc(f.name)}')">恢复</button></td></tr>`).join("")}</table></div>` : `<div class="small muted">还没有</div>`;
  return `<div class="card card-pad">
      <div class="row" style="margin-bottom:12px">${ic("db")}<h3 style="font-size:16px">每日自动备份</h3><span class="tag ${st.day ? (st.cloud ? "ok" : "warn") : ""}">${st.day ? (st.cloud ? "正常" : "只备份到本机") : "还没备份过"}</span></div>
      <p class="small" style="color:var(--text-2);margin-top:0">每天签到后自动把数据库和账号凭据加密打包，本机留 10 份，Cloudflare 留 7 份。机器重置了也能从 Cloudflare 恢复。</p>
      <div class="small">上次备份：${st.at ? esc(fmtTime(st.at)) : "—"}${st.error ? `<div style="color:var(--bad)">云端失败：${esc(st.error)}</div>` : ""}</div>
      <div class="field" style="margin-top:12px"><label>备份密钥（换机器恢复时要用，请抄下来保存好）</label><div class="copy-line"><span>${S.showBk ? esc(b.key) : "••••••••••••••••"}</span><button class="btn sm" onclick="S.showBk=!S.showBk;render()">${S.showBk ? "隐藏" : "显示"}</button><button class="btn sm" onclick="copy('${esc(b.key)}','备份密钥已复制')">${ic("copy")}</button></div></div>
      <div class="row"><span class="spacer"></span><button class="btn primary" onclick="backupNow(this)">${ic("db")}立即备份</button></div>
    </div>
    <div class="card card-pad">
      <div class="row" style="margin-bottom:12px">${ic("download")}<h3 style="font-size:16px">导出 / 导入配置</h3></div>
      <p class="small" style="color:var(--text-2);margin-top:0">把账号、Key、模型别名、设置全部打包成一个加密文件，换机器时在新网关里导入即可。导入会覆盖当前全部数据，网关会自动重启。</p>
      <div class="field"><label>文件密码（至少 6 位）</label><input class="input" id="ex-pw" type="password" autocomplete="new-password" style="max-width:260px" /></div>
      <div class="row wrap"><button class="btn" onclick="exportCfg(this)">${ic("download")}导出</button><label class="btn">${ic("upload")}导入文件<input type="file" id="im-file" accept=".kgb" style="display:none" onchange="importCfg(this)" /></label></div>
    </div>
    <div class="card card-pad"><h3 style="font-size:15px;margin-bottom:10px">Cloudflare 上的备份</h3>${b.cloudErr ? `<div class="small" style="color:var(--bad)">${esc(b.cloudErr)}</div>` : list(b.cloud, "cloud")}</div>
    <div class="card card-pad"><h3 style="font-size:15px;margin-bottom:10px">本机备份</h3>${list(b.local, "local")}</div>`;
}
async function backupNow(btn) {
  await busy(btn, async () => {
    const r = await api("/api/plus/backup-now", {});
    toast("已备份", r.cloud ? "本机和 Cloudflare 各一份" : "只存到了本机：" + (r.error || ""), r.cloud ? "ok" : "warn");
  }).catch(fail);
  render();
}
async function restoreBk(where, name) {
  if (!(await confirmBox("从备份恢复", `用 ${name} 覆盖当前全部数据？恢复前会自动把现在的数据再备份一份。网关会重启，大约 10 秒后刷新页面。`, "恢复"))) return;
  try {
    await api("/api/plus/restore", { where, name });
    toast("正在恢复", "网关重启中，10 秒后自动刷新");
    setTimeout(() => location.reload(), 10000);
  } catch (e) {
    if (/密码不对/.test(e.message)) {
      const k = prompt("这个备份不是用本机的备份密钥加密的。请输入当时的备份密钥：");
      if (k) api("/api/plus/restore", { where, name, key: k }).then(() => { toast("正在恢复", "10 秒后自动刷新"); setTimeout(() => location.reload(), 10000); }).catch(fail);
    } else fail(e);
  }
}
async function exportCfg(btn) {
  const pw = $("#ex-pw").value;
  if (pw.length < 6) return toast("请先填文件密码", "至少 6 位，导入时要用", "warn");
  await busy(btn, async () => {
    const r = await fetch("/api/plus/export", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: pw }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "导出失败");
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `kai-gateway-${new Date().toISOString().slice(0, 10)}.kgb`;
    a.click();
    toast("已导出", "文件里有全部账号凭据，请妥善保管");
  }).catch(fail);
}
async function importCfg(input) {
  const f = input.files?.[0];
  input.value = "";
  if (!f) return;
  const pw = $("#ex-pw").value;
  if (!pw) return toast("请先填文件密码", "导出时设置的密码", "warn");
  if (!(await confirmBox("导入配置", `用 ${f.name} 覆盖当前全部数据？网关会重启。`, "导入"))) return;
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  try {
    await api("/api/plus/import", { password: pw, data: btoa(bin) });
    toast("导入成功", "网关重启中，10 秒后自动刷新");
    setTimeout(() => location.reload(), 10000);
  } catch (e) { fail(e); }
}

// ---------- 域名状态 ----------
async function domainCards() {
  const [ds, cfg] = await Promise.all([api("/api/plus/domains"), api("/api/plus/config")]);
  const idle = (t) => (t ? ago(t) : "从未");
  return `<div class="card card-pad" style="grid-column:1/-1">
      <div class="row" style="margin-bottom:12px">${ic("globe")}<h3 style="font-size:16px">域名状态</h3></div>
      <p class="small" style="color:var(--text-2);margin-top:0">每个域名最近一次收到客户端请求的时间。国内常用的域名超过 3 天没有流量，可能已经被墙，请换「接入」里的其他域名。eu.cc、ccwu.cc、cc.cd 后缀在国内已确认被墙。</p>
      <div class="table-wrap"><table class="t"><tr><th>域名</th><th>最近请求</th><th>累计</th><th>状态</th><th></th></tr>${ds.map((d) => `<tr><td class="mono small">${esc(d.host)}${d.primary ? ' <span class="tag brand">国内主域名</span>' : ""}</td><td class="small">${esc(idle(d.last_at))}</td><td class="small">${fmtNum(d.n)}</td><td>${d.stale == null ? '<span class="tag">还没有流量</span>' : d.stale ? '<span class="tag warn">3 天无流量</span>' : '<span class="tag ok">正常</span>'}</td><td>${d.primary ? "" : `<button class="btn sm" onclick="setPrimary('${esc(d.host)}')">设为主域名</button>`}</td></tr>`).join("")}</table></div>
    </div>
    <div class="card card-pad" data-form="plus">
      <div class="row" style="margin-bottom:12px">${ic("bell")}<h3 style="font-size:16px">余额预警</h3></div>
      <div class="field"><label>额度低于多少百分比时在推送里提醒</label><input class="input" id="pl-low" type="number" min="0" max="90" value="${cfg.lowPct ?? 10}" style="max-width:160px" /><div class="help">0 = 不提醒。套餐、登录 3 天内到期也会提醒</div></div>
      <div class="field"><label class="row" style="gap:8px"><input type="checkbox" id="pl-skip" ${cfg.skipExhausted === false ? "" : "checked"} />额度用完的账号暂停派单</label><div class="help">额度读数显示用完，或上游返回 402 / 额度不足时，该账号排到最后只作后备；到重置时间或额度回升后自动恢复（账号「设置」里可手动解除）。账号刚用完时会推送一次</div></div>
      <div class="row"><span class="spacer"></span><span class="dirty-hint">有未保存的修改</span><button class="btn primary" onclick="saveLow(this)">保存</button></div>
    </div>`;
}
async function setPrimary(h) {
  await api("/api/plus/config", { primary: h }).then(() => toast("已设为主域名", "「接入」里会默认用它")).catch(fail);
  render();
}
async function saveLow(btn) {
  await busy(btn, () => api("/api/plus/config", { lowPct: Number($("#pl-low").value) || 0, skipExhausted: $("#pl-skip").checked })).then(() => { toast("已保存"); $(".card.dirty")?.classList.remove("dirty"); }).catch(fail);
}
