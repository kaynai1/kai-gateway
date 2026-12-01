// 插件宿主：按 OpenCode 插件约定加载 magpie-community/plugins 里的渠道插件，
// 提供 client.auth.set / getAuth（按账号隔离）、config / provider.models / auth.loader / usage / checkin。
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_DIR, accountsOf, authFile, freshKey, providerOf, type AuthInfo } from "./store";
import { db, ensureChannel, getSetting, setSetting } from "./db";
import { PROVIDER_ZH, errZh, methodHidden, methodZh } from "./i18n";

type Hooks = Record<string, any>;
type Loaded = { dir: string; options: any; hooks: Hooks };

const scope = new AsyncLocalStorage<{ provider: string; key: string }>();
const plugins: Loaded[] = [];
const config: any = { provider: {} };
const loaderCache = new Map<string, any>(); // account key -> loader result
const modelCache = new Map<string, { at: number; models: Record<string, any> }>();
const MODELS_TTL = 30 * 60 * 1000;

function log(...a: unknown[]) {
  console.log(new Date().toISOString(), "[host]", ...a);
}

// 插件里会调用的 OpenCode SDK client，只实现用得到的部分，其余返回空
function stub(name: string): any {
  return new Proxy(async () => ({ data: undefined }), {
    get: (_, k) => (k === "then" ? undefined : stub(name + "." + String(k))),
    apply: () => Promise.resolve({ data: undefined }),
  });
}
function makeClient() {
  const known: any = {
    auth: {
      set: async (opts: any) => {
        const id = opts?.path?.id ?? opts?.id ?? opts?.providerID;
        const body = opts?.body ?? opts?.auth;
        if (typeof id !== "string" || !body || typeof body !== "object") return { data: false };
        const s = scope.getStore();
        const key = s && s.provider === id ? s.key : accountsOf(id)[0] ?? id;
        await authFile.change((all) => {
          if (JSON.stringify(all[key]) === JSON.stringify(body)) return false;
          all[key] = body;
        });
        loaderCache.delete(key);
        return { data: true };
      },
      remove: async (opts: any) => {
        const s = scope.getStore();
        const key = s?.key ?? opts?.path?.id;
        if (key) await removeAccount(key);
        return { data: true };
      },
    },
    app: {
      log: async (opts: any) => {
        const b = opts?.body ?? opts ?? {};
        log(`[${b.service ?? "plugin"}]`, b.level ?? "info", b.message ?? "");
        return { data: true };
      },
    },
    tui: { showToast: async (o: any) => (log("toast", o?.body?.message ?? ""), { data: true }) },
    config: { get: async () => ({ data: config }) },
  };
  const wrap = (o: any, n: string): any =>
    new Proxy(o, {
      get(t, k) {
        if (k in t) return t[k] && typeof t[k] === "object" ? wrap(t[k], n + "." + String(k)) : t[k];
        if (k === "then") return undefined;
        return stub(n + "." + String(k));
      },
    });
  return wrap(known, "client");
}

function entryOf(dir: string): string {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const main = pkg.main ?? "index.mjs";
  return join(dir, main);
}

export async function loadPlugins(file = join(import.meta.dir, "..", "plugins.json")) {
  const list: { dir: string; options?: any; only?: string[] }[] = JSON.parse(readFileSync(file, "utf8")).plugins;
  const input = {
    client: makeClient(),
    project: { id: "kai-gateway", worktree: DATA_DIR, vcs: undefined, time: { created: Date.now() } },
    directory: DATA_DIR,
    worktree: DATA_DIR,
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://127.0.0.1:4096"),
    $: (globalThis as any).Bun?.$,
    magpie: {
      // 0.7.4：插件选项（auth.options 声明的开关），在渠道页「插件选项」里改
      option: (p: string, k: string) => optionValues(p)[k] === true,
      options: (p: string) => optionValues(p),
      load: () => 0,
      usage: (p: string, call: any) => reportUsage(p, call),
      account: (id: string) => {
        const s = scope.getStore();
        return s && s.provider === id ? s.key : id;
      },
    },
  };
  for (const p of list) {
    const dir = resolve(join(import.meta.dir, ".."), p.dir);
    if (!existsSync(dir)) {
      log("plugin dir missing:", dir);
      continue;
    }
    try {
      const mod = await import(pathToFileURL(entryOf(dir)).href);
      const fns = Object.values(mod).filter((v) => typeof v === "function") as any[];
      const seen = new Set();
      for (const fn of fns) {
        if (seen.has(fn)) continue;
        seen.add(fn);
        const hooks = (await fn(input, p.options ?? {})) ?? {};
        const id = hooks.auth?.provider ?? hooks.provider?.id;
        if (p.only && id && !p.only.includes(id)) continue; // 只要 only 里列出的渠道
        plugins.push({ dir, options: p.options ?? {}, hooks });
        log("loaded", dir.split("/").pop(), "->", hooks.auth?.provider ?? hooks.provider?.id ?? "(no provider)");
      }
    } catch (e: any) {
      log("load failed", dir, e?.stack ?? e);
    }
  }
  for (const h of plugins) {
    if (typeof h.hooks.config === "function") {
      try {
        await h.hooks.config(config);
      } catch (e: any) {
        log("config hook failed", e?.message ?? e);
      }
    }
  }
}

function authHook(provider: string): any {
  return plugins.find((p) => p.hooks.auth?.provider === provider)?.hooks.auth;
}
function providerHook(provider: string): any {
  return plugins.find((p) => p.hooks.provider?.id === provider)?.hooks.provider;
}

export function providers(): string[] {
  const ids = new Set<string>();
  for (const p of plugins) if (p.hooks.auth?.provider) ids.add(p.hooks.auth.provider);
  return [...ids];
}

// magpie 的多语言字段（labels / messages / hints：{zh: "…"}）取中文
function zhOf(v: any, base?: string): string | undefined {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const t = v["zh"] ?? v["zh-CN"] ?? v["zh-Hans"] ?? v["zh-cn"];
    if (typeof t === "string" && t.trim()) return t;
  }
  return base;
}
// 要求填「文件路径」的输入（SAP 凭据文件、CPA 账号 JSON）：网页里可以直接粘贴文件内容，服务器存成文件后把路径交给插件
const isFilePrompt = (x: any) => /(^|_)(path|file)$|credentialFile|filePath/i.test(String(x?.key ?? "")) || /^path to|文件路径|credential file/i.test(String(x?.message ?? ""));
// prompt.condition 是函数，传不到网页：按前面的下拉选项逐个试，算出「选了哪些值才显示」
function showWhenOf(x: any, all: any[]) {
  if (typeof x?.condition !== "function") return undefined;
  for (const sel of all) {
    if (sel === x || sel.type !== "select" || !Array.isArray(sel.options)) continue;
    const vals = sel.options.map((o: any) => (o && typeof o === "object" ? o.value : o));
    const ok = vals.filter((v: any) => {
      try {
        return !!x.condition({ [sel.key]: v });
      } catch {
        return false;
      }
    });
    if (ok.length && ok.length < vals.length) return { key: sel.key, values: ok };
  }
  return undefined;
}
function promptView(x: any, all: any[]) {
  return {
    key: x.key,
    message: zhOf(x.messages, x.message),
    type: x.type,
    placeholder: x.placeholder,
    file: isFilePrompt(x),
    showWhen: showWhenOf(x, all),
    options: Array.isArray(x.options) ? x.options.map((o: any) => (o && typeof o === "object" ? { value: o.value, label: zhOf(o.labels, o.label), hint: zhOf(o.hints, o.hint) } : o)) : undefined,
  };
}

// ---- 插件选项（magpie auth.options + input.magpie.option）----
const OPTION_KEY = /^[A-Za-z0-9_.:-]{1,80}$/;
export function optionsOf(provider: string) {
  const a = authHook(provider);
  if (!Array.isArray(a?.options)) return [];
  const own = getSetting<Record<string, Record<string, boolean>>>("plugin_opts", {})[provider] ?? {};
  const out: { key: string; label: string; description: string; default: boolean; confirm: string; value: boolean }[] = [];
  for (const o of a.options) {
    if (!o || typeof o !== "object" || typeof o.key !== "string" || !OPTION_KEY.test(o.key) || out.some((x) => x.key === o.key)) continue;
    const label = zhOf(o.labels, o.label);
    if (!label) continue;
    const dflt = o.default === true;
    out.push({ key: o.key, label, description: zhOf(o.descriptions, o.description) ?? "", default: dflt, confirm: zhOf(o.confirms, o.confirm) ?? "", value: typeof own[o.key] === "boolean" ? own[o.key] : dflt });
  }
  return out;
}
function optionValues(provider: string): Record<string, boolean> {
  return Object.fromEntries(optionsOf(provider).map((o) => [o.key, o.value]));
}
export function setPluginOption(provider: string, key: string, on: boolean) {
  if (!optionsOf(provider).some((o) => o.key === key)) throw new Error("这个渠道没有该选项");
  const all = getSetting<Record<string, Record<string, boolean>>>("plugin_opts", {});
  all[provider] = { ...(all[provider] ?? {}), [key]: !!on };
  setSetting("plugin_opts", all);
  // 选项多半影响模型列表 / 请求方式：丢掉该渠道的缓存
  for (const k of accountsOf(provider)) {
    modelCache.delete(k);
    loaderCache.delete(k);
  }
}

// 插件自己发出的请求（Devin 缓存保活等）记进请求日志，用量统计里能看到
function reportUsage(provider: string, call: any) {
  if (typeof provider !== "string" || !provider || !call || typeof call !== "object") return;
  const n = (v: any) => (typeof v === "number" && isFinite(v) && v > 0 ? Math.round(v) : 0);
  const s = scope.getStore();
  const key = typeof call.account === "string" && (call.account === provider || call.account.startsWith(provider + "#")) ? call.account : s && s.provider === provider ? s.key : provider;
  try {
    db.query(
      `INSERT INTO logs (at, token_id, token_name, channel, provider, model, endpoint, stream, status, prompt_tokens, completion_tokens, cached_tokens, latency_ms, ip, error, retries) VALUES (?, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, '', ?, 0)`,
    ).run(Date.now(), "（插件自发）", key, provider, String(call.model ?? "").slice(0, 200), "plugin:" + String(call.kind ?? "call").slice(0, 40), Math.min(999, n(call.status)) || 200, n(call.input), n(call.output), n(call.cacheRead), n(call.ms), call.error ? String(call.error).slice(0, 500) : null);
  } catch {}
}

// 渠道能力一览（给后台「能力」标签和对照表用）
export function capabilities(id: string) {
  const a = authHook(id);
  const ph = providerHook(id);
  const pl = plugins.find((p) => p.hooks.auth?.provider === id);
  return {
    usage: typeof a?.usage === "function",
    checkin: typeof a?.checkin === "function",
    refresh: typeof a?.refresh === "function",
    keepAlive: typeof a?.refresh === "function" && a?.keepAlive !== false,
    models: typeof ph?.models === "function",
    calls: typeof a?.calls === "function",
    chatHeaders: typeof pl?.hooks["chat.headers"] === "function",
    options: Array.isArray(a?.options) ? a.options.length : 0,
    maxConcurrency: Number(a?.maxConcurrency) > 0 ? Number(a.maxConcurrency) : 0,
    methods: (a?.methods ?? []).map((m: any) => ({ type: m.type, label: zhOf(m.labels, undefined) ?? methodZh(m.label ?? m.type), hidden: methodHidden(m.label ?? "") })),
  };
}
export function declaredConcurrency(provider: string): number | undefined {
  const n = Number(authHook(provider)?.maxConcurrency);
  return n > 0 ? n : undefined;
}

export function providerMeta(id: string) {
  const a = authHook(id);
  const cfg = config.provider?.[id];
  const zh = PROVIDER_ZH[id];
  const caps = capabilities(id);
  return {
    id,
    name: zh?.name ?? cfg?.name ?? id,
    vendor: zh?.vendor ?? "",
    color: zh?.color ?? "#3b82f6",
    site: zh?.site ?? "",
    tip: zh?.tip ?? "",
    icon: typeof a?.icon === "string" ? a.icon : "",
    single: !!a?.single,
    checkin: caps.checkin,
    usage: caps.usage,
    caps: { refresh: caps.refresh, keepAlive: caps.keepAlive, models: caps.models, calls: caps.calls, chatHeaders: caps.chatHeaders, maxConcurrency: caps.maxConcurrency },
    options: optionsOf(id),
    methods: (a?.methods ?? [])
      .map((m: any, i: number) => ({
        index: i,
        type: m.type,
        label: zhOf(m.labels, undefined) ?? methodZh(m.label ?? m.type),
        raw: m.label,
        hidden: methodHidden(m.label ?? ""),
        keyless: !!m.keyless,
        placeholder: m.placeholder,
        prompts: (m.prompts ?? []).map((x: any) => promptView(x, m.prompts ?? [])),
      }))
      .filter((m: any) => !m.hidden),
    accounts: accountsOf(id),
  };
}

// 把 config 里的 provider 条目整理成 OpenCode 给插件的 Provider 形状
function baseInfo(id: string) {
  const cfg = config.provider?.[id] ?? {};
  const out: any = { id, name: cfg.name ?? id, source: "config", env: cfg.env ?? [], options: { ...(cfg.options ?? {}) }, npm: cfg.npm, api: cfg.api, models: {} };
  for (const [k, m] of Object.entries<any>(cfg.models ?? {})) {
    out.models[k] = {
      id: k,
      providerID: id,
      name: m.name ?? k,
      api: { id: m.id ?? k, url: m.provider?.api ?? cfg.api ?? "", npm: m.provider?.npm ?? cfg.npm ?? "@ai-sdk/openai-compatible" },
      cost: m.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 0, output: 0, ...(m.limit ?? {}) },
      options: { ...(m.options ?? {}) },
      headers: { ...(m.headers ?? {}) },
      capabilities: { temperature: true, toolcall: m.tool_call ?? true, reasoning: !!m.reasoning, attachment: !!m.attachment, input: { text: true }, output: { text: true } },
      variants: m.variants ?? {},
    };
  }
  return out;
}

async function authCopy(key: string): Promise<AuthInfo | undefined> {
  const v = authFile.read()[key];
  return v ? structuredClone(v) : undefined;
}

export function currentKey() {
  return scope.getStore()?.key;
}
export function declaredAtOnce(provider: string): number | undefined {
  const n = Number(authHook(provider)?.maxAccounts);
  return n > 0 ? n : undefined;
}
function inScope<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return scope.run({ provider: providerOf(key), key }, fn);
}

export async function providerInfo(key: string, force = false) {
  const id = providerOf(key);
  const info = baseInfo(id);
  const ph = providerHook(id);
  if (typeof ph?.models !== "function" || !authFile.read()[key]) return info;
  const c = modelCache.get(key);
  if (c && !force && Date.now() - c.at < MODELS_TTL) {
    info.models = c.models;
    return info;
  }
  try {
    await fresh(key);
    const given = JSON.parse(JSON.stringify(info));
    const next = await inScope(key, () => ph.models(given, { auth: authFile.read()[key] }));
    const models = Object.fromEntries(Object.entries<any>(next ?? {}).map(([k, m]) => [k, { ...m, id: k, providerID: id }]));
    modelCache.set(key, { at: Date.now(), models });
    info.models = models;
  } catch (e: any) {
    log(`${key}: provider.models failed:`, e?.message ?? e);
    if (c) info.models = c.models;
  }
  return info;
}

export async function loaderFor(key: string): Promise<{ baseURL: string; apiKey: string; headers: Record<string, string>; fetch: typeof fetch }> {
  await fresh(key); // 0.7.4：令牌快到期先续期（续期后会丢掉旧的 loader 缓存）
  if (loaderCache.has(key)) return loaderCache.get(key);
  const a = authHook(providerOf(key));
  const stored = authFile.read()[key];
  if (!stored) throw new Error(`账号 ${key} 未登录`);
  let opts: any = {};
  if (typeof a?.loader === "function") {
    const info = await providerInfo(key);
    opts = (await inScope(key, () => a.loader(() => authCopy(key), JSON.parse(JSON.stringify(info))))) ?? {};
  }
  if (!opts.apiKey && stored.type === "api") opts.apiKey = stored.key;
  const pluginFetch = typeof opts.fetch === "function" ? opts.fetch : fetch;
  const res = {
    baseURL: typeof opts.baseURL === "string" ? opts.baseURL : "",
    apiKey: typeof opts.apiKey === "string" ? opts.apiKey : "",
    headers: opts.headers && typeof opts.headers === "object" ? opts.headers : {},
    // 插件的 fetch 要在账号作用域里跑，它刷新的 token 才会存回这个账号
    fetch: ((input: any, init?: any) => inScope(key, () => pluginFetch(input, init))) as typeof fetch,
  };
  loaderCache.set(key, res);
  return res;
}

export async function usageOf(key: string) {
  const a = authHook(providerOf(key));
  if (typeof a?.usage !== "function") return null;
  await fresh(key);
  const info = await providerInfo(key);
  const raw = await inScope(key, () => a.usage(() => authCopy(key), JSON.parse(JSON.stringify(info)), { signal: AbortSignal.timeout(20000) }));
  const u = normUsage(raw);
  if (u.error) u.error = errZh(u.error);
  if (u.signIn === "expired") markExpired(key, u.error || "额度查询时平台要求重新登录");
  else if (!u.error) clearExpired(key);
  return u;
}

// 和 magpie host.js 的 usageOf 同一套整理：时间统一成 ISO，used 没给就是「不知道」（null）而不是 0%；
// 只给 amount/limit 的窗口按数量算出已用百分比；只给百分比和 limit 的窗口补出 amount
const isoOf = (v: any) => {
  if (v === undefined || v === null || v === "") return undefined;
  const d = new Date(typeof v === "number" && v < 1e11 ? v * 1000 : v);
  return isNaN(d.getTime()) ? undefined : d.toISOString();
};
const finite = (v: any) => typeof v === "number" && isFinite(v);
export function normUsage(raw: any): any {
  const u: any = raw && typeof raw === "object" ? { ...raw } : {};
  for (const k of ["until"]) if (k in u) u[k] = isoOf(u[k]);
  if (u.balance !== undefined && typeof u.balance !== "string") u.balance = finite(u.balance) ? String(u.balance) : undefined;
  if (u.signIn && !["expired", "kept", "renewed"].includes(u.signIn)) delete u.signIn;
  if (u.error !== undefined && typeof u.error !== "string") u.error = String(u.error?.message ?? u.error);
  u.windows = (Array.isArray(u.windows) ? u.windows : []).filter((w: any) => w && typeof w === "object").map((w0: any) => {
    const w: any = { ...w0 };
    if (typeof w.name !== "string") w.name = String(w.name ?? "");
    for (const k of ["resetsAt", "runsOutAt"]) if (k in w) w[k] = isoOf(w[k]);
    if (!w.resetsAt && finite(w.resetSecs) && w.resetSecs > 0) w.resetsAt = new Date(Date.now() + w.resetSecs * 1000).toISOString();
    w.used = finite(w.used) ? Math.max(0, w.used) : null;
    w.balance = finite(w.balance) ? Math.max(0, w.balance) : null;
    for (const k of ["amount", "limit", "runsOut"]) if (k in w && !finite(w[k])) delete w[k];
    if (w.used === null && finite(w.amount) && finite(w.limit) && w.amount > 0 && w.limit > 0) w.used = (w.amount / w.limit) * 100;
    if (!finite(w.amount) && finite(w.limit) && w.limit > 0 && w.used !== null) w.amount = (w.limit * w.used) / 100;
    w.aside = !!w.aside;
    return w;
  });
  return u;
}

const OUTCOMES = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"];
export async function checkinOf(key: string): Promise<{ outcome: string; credit?: unknown; streak?: unknown; message?: string; until?: string }> {
  const a = authHook(providerOf(key));
  if (typeof a?.checkin !== "function") return { outcome: "ineligible", message: "该渠道插件没有签到功能" };
  try {
    await fresh(key);
    const info = await providerInfo(key);
    // 单个账号最多等 2 分钟，避免一个插件卡住整轮签到
    let timer: any;
    const r =
      (await Promise.race([
        inScope(key, () => a.checkin(() => authCopy(key), JSON.parse(JSON.stringify(info)))),
        new Promise((_, no) => (timer = setTimeout(() => no(new Error("签到超时（2 分钟无响应）")), 120000))),
      ]).finally(() => clearTimeout(timer))) ?? {};
    const t = typeof (r as any).until === "number" ? (r as any).until : typeof (r as any).until === "string" ? Date.parse((r as any).until) : NaN;
    (r as any).until = Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : undefined;
    if (!OUTCOMES.includes((r as any).outcome)) return { outcome: "failed", message: `插件返回 ${JSON.stringify((r as any).outcome)}: ${(r as any).message ?? ""}` };
    return { ...(r as any), ...((r as any).message ? { message: errZh(String((r as any).message)) } : {}) };
  } catch (e: any) {
    return { outcome: "failed", message: errZh(e?.message ?? String(e)) };
  }
}

export async function removeAccount(key: string) {
  await authFile.change((all) => {
    if (!(key in all)) return false;
    delete all[key];
  });
  loaderCache.delete(key);
  modelCache.delete(key);
  db.query("DELETE FROM channels WHERE key = ?").run(key);
}

// 外部改了账号凭据（如成长任务里的令牌保活）后，丢掉缓存的 loader
export function invalidateAccount(key: string) {
  loaderCache.delete(key);
}

// ---- 0.7.4 令牌续期（magpie 的 auth.refresh / refreshLead / keepAlive）----
// 插件把「续期」交给宿主：OAuth 凭据的 expires 前 refreshLead（默认 5 分钟）由宿主调 auth.refresh，
// 每个账号同一时间只续一次；失败按 30 秒起翻倍退避（最多 30 分钟）；插件说 signIn: "expired" 就标记需要重新登录、不再重试。
// 请求、模型列表、额度、签到前都会先检查；后台每分钟再扫一遍（keepSignedInAll），没人用的账号也不会过期。
const RENEW_LEAD = 5 * 60 * 1000;
const RENEW_WAIT = 15 * 1000;
const RENEW_RETRY = 30 * 1000;
const RENEW_RETRY_MOST = 30 * 60 * 1000;
const renewing = new Map<string, Promise<void>>();
const unrenewed = new Map<string, { at: number; secret: string; gone: boolean; error: string; n: number }>();
const renewLog = new Map<string, { at: number; ok: boolean; error?: string }>();
const expired = new Map<string, string>();
const secretOf = (a: any) => JSON.stringify([a?.access ?? "", a?.refresh ?? "", a?.key ?? ""]);
const retryAfter = (n: number) => Math.min(RENEW_RETRY * 2 ** Math.max(0, Math.min(n, 20) - 1), RENEW_RETRY_MOST);
function leadOf(a: any) {
  const v = a?.refreshLead;
  return Number.isFinite(v) && v >= 0 ? Math.min(v, 24 * 3600e3) : RENEW_LEAD;
}
function renewAt(a: any, stored: any) {
  if (typeof a?.refresh !== "function" || stored?.type !== "oauth") return 0;
  const exp = Number(stored.expires);
  return Number.isFinite(exp) && exp > 0 ? Math.max(1, exp - leadOf(a)) : 0;
}
function markExpired(key: string, why: string) {
  expired.set(key, why);
  try {
    db.query("UPDATE channels SET last_error = ?, last_error_at = ?, fail_count = MAX(fail_count, 2) WHERE key = ?").run(("登录已失效，需要重新登录：" + why).slice(0, 300), Date.now(), key);
  } catch {}
}
function clearExpired(key: string) {
  expired.delete(key);
}
export function signInState(key: string) {
  const a = authHook(providerOf(key));
  const stored = authFile.read()[key];
  const at = renewAt(a, stored);
  const f = unrenewed.get(key);
  const l = renewLog.get(key);
  return {
    renews: !!at,
    expires: stored?.type === "oauth" && Number(stored.expires) > 0 ? Number(stored.expires) : null,
    renewAt: at || null,
    lastRenew: l ?? null,
    failing: f && f.secret === secretOf(stored) ? { n: f.n, error: f.error, gone: f.gone, retryAt: f.gone ? null : f.at + retryAfter(f.n) } : null,
    expired: expired.get(key) ?? null,
  };
}
function renewal(key: string): Promise<void> | null {
  const a = authHook(providerOf(key));
  const stored = authFile.read()[key];
  const at = renewAt(a, stored);
  if (!at || Date.now() < at) return null;
  const r0 = renewing.get(key);
  if (r0) return r0;
  const f = unrenewed.get(key);
  if (f && f.secret === secretOf(stored) && (f.gone || Date.now() - f.at < retryAfter(f.n))) return null;
  const r = renew(key, a).finally(() => renewing.delete(key));
  renewing.set(key, r);
  return r;
}
async function renew(key: string, a: any) {
  const was = authFile.read()[key];
  if (!renewAt(a, was) || Date.now() < renewAt(a, was)) return;
  const id = providerOf(key);
  const fail = (gone: boolean, error: string) => {
    const f = unrenewed.get(key);
    const secret = secretOf(was);
    unrenewed.set(key, { at: Date.now(), secret, gone, error, n: f && f.secret === secret ? f.n + 1 : 1 });
    renewLog.set(key, { at: Date.now(), ok: false, error });
    log(`${key}: auth.refresh 失败${gone ? "（平台拒绝，需要重新登录）" : ""}:`, error);
    if (gone) markExpired(key, errZh(error) || "续期被拒绝");
  };
  let got: any;
  try {
    got = await inScope(key, () => a.refresh(JSON.parse(JSON.stringify(was)), id));
  } catch (e: any) {
    // 别的请求（插件自己的 fetch）在这期间已经续好了：不算失败
    if (secretOf(authFile.read()[key]) !== secretOf(was)) return void loaderCache.delete(key);
    return fail(e?.signIn === "expired", String(e?.message ?? e));
  }
  if (!got || typeof got !== "object") return fail(false, "续期没有返回新的凭据");
  const { type: _t, ...fields } = got;
  await authFile.change((all) => {
    if (secretOf(all[key]) !== secretOf(was) || all[key]?.access !== was?.access) return false;
    all[key] = { ...was, ...fields, type: "oauth" };
  });
  unrenewed.delete(key);
  clearExpired(key);
  loaderCache.delete(key);
  renewLog.set(key, { at: Date.now(), ok: true });
  log(`${key}: 令牌已续期`);
}
// 用账号前：到期了就续，最多等 15 秒（续期继续在后台跑完）
export async function fresh(key: string) {
  const r = renewal(key);
  if (!r) return;
  let t: any;
  await Promise.race([r.catch(() => {}), new Promise((ok) => (t = setTimeout(ok, RENEW_WAIT)))]);
  clearTimeout(t);
}
// 后台保活：所有启用、插件支持续期且没声明 keepAlive:false 的账号，到期就续
export async function keepSignedInAll(): Promise<{ renewed: number; failed: number }> {
  let renewed = 0, failed = 0;
  const on = new Set((db.query("SELECT key FROM channels WHERE enabled = 1").all() as any[]).map((r) => r.key));
  for (const key of Object.keys(authFile.read())) {
    if (!on.has(key)) continue;
    const a = authHook(providerOf(key));
    if (typeof a?.refresh !== "function" || a?.keepAlive === false) continue;
    const r = renewal(key);
    if (!r) continue;
    await r.catch(() => {});
    const l = renewLog.get(key);
    if (l?.ok && Date.now() - l.at < 60000) renewed++;
    else failed++;
  }
  return { renewed, failed };
}

// ---- 0.7.4 chat.headers 钩子（OpenCode 每次对话前调用，插件用来加会话头，如 x-session-id）----
export async function chatHeaders(key: string, modelKey: string, sessionID: string): Promise<Record<string, string>> {
  const id = providerOf(key);
  const hooks = plugins.filter((p) => (p.hooks.auth?.provider ?? p.hooks.provider?.id) === id && typeof p.hooks["chat.headers"] === "function");
  if (!hooks.length) return {};
  const info = await providerInfo(key).catch(() => baseInfo(id));
  const model = { ...(info.models?.[modelKey] ?? {}), id: modelKey, providerID: id };
  const out: { headers: Record<string, string> } = { headers: {} };
  for (const h of hooks) {
    try {
      await inScope(key, () => h.hooks["chat.headers"]({ sessionID, agent: "build", model, provider: { source: "config", info, options: info.options ?? {} }, message: { id: "msg_" + createHash("sha1").update(sessionID + Date.now()).digest("hex").slice(0, 24), sessionID, role: "user" } }, out));
    } catch (e: any) {
      log(`${key}: chat.headers failed:`, e?.message ?? e);
    }
  }
  return Object.fromEntries(Object.entries(out.headers).filter(([, v]) => typeof v === "string"));
}

export function syncChannels() {
  for (const key of Object.keys(authFile.read())) ensureChannel(key, providerOf(key));
}

// ---- 登录流程 ----
function instructionsZh(text: string | undefined, provider: string) {
  if (!text) return "";
  if (/[\u4e00-\u9fa5]/.test(text)) return text;
  const name = PROVIDER_ZH[provider]?.name ?? provider;
  // 设备码 / 验证码写在原文里，翻译时别丢掉
  if (/\b(code|enter)\b/i.test(text) && /[A-Z0-9]{4,}[-\s]?[A-Z0-9]{3,}/.test(text)) return `在浏览器里打开链接，输入下面原文里的代码并确认授权，完成后这里会自动继续。\n原文：${text}`;
  if (/browser window opens/i.test(text)) return `服务器会在它自己的桌面上打开浏览器（InstaBox 控制台的 Computer 页可以看到），在那里登录 ${name}。没有桌面的话请改用「API Key + 控制台 Token」方式。`;
  const orig = text.length <= 400 ? `\n原文：${text}` : "";
  if (/device|authorize/i.test(text)) return `在浏览器里登录 ${name} 并确认授权，完成后这里会自动继续。${orig}`;
  return `在浏览器里登录 ${name}，完成后这里会自动继续。${orig}`;
}
type Pending = { provider: string; key: string; method: any; result?: any; status: "waiting" | "ok" | "failed"; error?: string; url?: string; instructions?: string; mode?: string; at: number };
const pendings = new Map<string, Pending>();

async function save(key: string, result: any) {
  if (!result || result.type === "failed") throw new Error(errZh(result?.error ?? "登录失败"));
  const { type: _t, provider: _p, ...rest } = result;
  // OpenCode: success 结果带 key 就是 api 类，带 refresh/access 就是 oauth 类
  const body = "key" in rest && !("refresh" in rest) ? { type: "api", ...rest } : { type: "oauth", ...rest };
  await authFile.change((all) => {
    all[key] = body;
  });
  loaderCache.delete(key);
  modelCache.delete(key);
  ensureChannel(key, providerOf(key));
  db.query("UPDATE channels SET last_error = NULL, fail_count = 0 WHERE key = ?").run(key);
  unrenewed.delete(key);
  expired.delete(key);
}

// 0.7.4：按插件的 prompt 约定整理输入——condition 不成立的字段去掉，validate 不通过直接报错，
// 文件路径类字段收到的是文件内容（JSON）时存成 DATA_DIR/imports 下的文件，把路径交给插件
function prepInputs(provider: string, m: any, inputs: Record<string, string>) {
  for (const x of m.prompts ?? []) {
    if (!x?.key) continue;
    if (typeof x.condition === "function") {
      let ok = true;
      try {
        ok = !!x.condition(inputs);
      } catch {}
      if (!ok) {
        delete inputs[x.key];
        continue;
      }
    }
    let v = inputs[x.key];
    if (isFilePrompt(x) && typeof v === "string" && /^[\[{]/.test(v.trim())) {
      try {
        JSON.parse(v.trim());
      } catch {
        throw new Error(`「${zhOf(x.messages, x.message) ?? x.key}」粘贴的内容不是有效的 JSON`);
      }
      const dir = join(DATA_DIR, "imports");
      mkdirSync(dir, { recursive: true });
      const f = join(dir, `${provider}-${createHash("sha256").update(v.trim()).digest("hex").slice(0, 12)}.json`);
      writeFileSync(f, v.trim(), { mode: 0o600 });
      inputs[x.key] = v = f;
    }
    if (typeof x.validate === "function") {
      let msg: any;
      try {
        msg = x.validate(v ?? "");
      } catch (e: any) {
        msg = e?.message ?? String(e);
      }
      if (typeof msg === "string" && msg) throw new Error(errZh(msg));
    }
  }
  return inputs;
}

export async function startSignIn(provider: string, index: number, inputs: Record<string, string> = {}, account?: string) {
  const a = authHook(provider);
  const m = a?.methods?.[index];
  if (!m) throw new Error("没有这个登录方式");
  inputs = prepInputs(provider, m, { ...inputs });
  const key = account ?? (a.single ? provider : freshKey(provider));
  const id = crypto.randomUUID();
  const p: Pending = { provider, key, method: m, status: "waiting", at: Date.now() };
  pendings.set(id, p);
  if (m.type === "api") {
    const r = typeof m.authorize === "function" ? await inScope(key, () => m.authorize(inputs)) : { type: "success", key: inputs.key };
    await save(key, r);
    p.status = "ok";
    return { id, status: p.status, key };
  }
  const auth = await inScope(key, () => m.authorize(inputs));
  if (!auth || auth.type === "failed") {
    p.status = "failed";
    p.error = errZh(auth?.error ?? "登录失败");
    return { id, status: p.status, error: p.error, key };
  }
  p.url = auth.url;
  p.instructions = instructionsZh(auth.instructions, provider);
  p.mode = auth.method;
  p.result = auth;
  if (auth.method === "auto") {
    // 后台等待回调（设备码轮询 / 浏览器回调）
    inScope(key, () => auth.callback())
      .then((r: any) => save(key, r).then(() => (p.status = "ok")))
      .catch((e: any) => ((p.status = "failed"), (p.error = errZh(e?.message ?? String(e)))));
  }
  return { id, status: p.status, url: p.url, instructions: p.instructions, mode: p.mode, key };
}

export async function finishSignIn(id: string, code: string) {
  const p = pendings.get(id);
  if (!p) throw new Error("登录会话已过期");
  try {
    const r = await inScope(p.key, () => p.result.callback(code));
    await save(p.key, r);
    p.status = "ok";
  } catch (e: any) {
    p.status = "failed";
    p.error = errZh(e?.message ?? String(e));
  }
  return { status: p.status, error: p.error, key: p.key };
}

// 浏览器登录回调到插件在服务器本机开的 127.0.0.1 端口：用户把浏览器里打不开的那个地址粘贴回来，由服务器代为访问
export async function submitCallback(id: string, raw: string) {
  const p = pendings.get(id);
  if (!p) throw new Error("登录会话已过期");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error("请粘贴完整的地址（以 http://127.0.0.1 开头）");
  }
  if (!["127.0.0.1", "localhost"].includes(u.hostname)) throw new Error("只接受 127.0.0.1 / localhost 的回调地址");
  const r = await fetch(`http://127.0.0.1:${u.port}${u.pathname}${u.search}`, { redirect: "manual" });
  await r.text().catch(() => "");
  for (let i = 0; i < 20 && p.status === "waiting"; i++) await new Promise((s) => setTimeout(s, 300));
  return { status: p.status, error: p.error, key: p.key };
}

export function signInStatus(id: string) {
  const p = pendings.get(id);
  if (!p) return { status: "failed", error: "登录会话已过期" };
  return { status: p.status, error: p.error, url: p.url, instructions: p.instructions, mode: p.mode, key: p.key };
}
