// 插件宿主：按 OpenCode 插件约定加载 magpie-community/plugins 里的渠道插件，
// 提供 client.auth.set / getAuth（按账号隔离）、config / provider.models / auth.loader / usage / checkin。
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_DIR, accountsOf, authFile, freshKey, providerOf, type AuthInfo } from "./store";
import { db, ensureChannel } from "./db";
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
      option: (_p: string, _k: string) => undefined,
      options: () => ({}),
      load: () => {},
      usage: () => {},
      account: (id: string) => scope.getStore()?.key ?? id,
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

export function providerMeta(id: string) {
  const a = authHook(id);
  const cfg = config.provider?.[id];
  const zh = PROVIDER_ZH[id];
  return {
    id,
    name: zh?.name ?? cfg?.name ?? id,
    vendor: zh?.vendor ?? "",
    color: zh?.color ?? "#3b82f6",
    site: zh?.site ?? "",
    tip: zh?.tip ?? "",
    icon: typeof a?.icon === "string" ? a.icon : "",
    single: !!a?.single,
    checkin: typeof a?.checkin === "function",
    usage: typeof a?.usage === "function",
    methods: (a?.methods ?? [])
      .map((m: any, i: number) => ({
        index: i,
        type: m.type,
        label: methodZh(m.label ?? m.type),
        raw: m.label,
        hidden: methodHidden(m.label ?? ""),
        keyless: !!m.keyless,
        placeholder: m.placeholder,
        prompts: (m.prompts ?? []).map((x: any) => ({ key: x.key, message: x.message, type: x.type, placeholder: x.placeholder, options: x.options })),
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
  const info = await providerInfo(key);
  const u = await inScope(key, () => a.usage(() => authCopy(key), JSON.parse(JSON.stringify(info)), { signal: AbortSignal.timeout(20000) }));
  if (u && typeof u === "object" && (u as any).error) (u as any).error = errZh((u as any).error);
  return u;
}

const OUTCOMES = ["claimed", "done", "ineligible", "inactive", "captcha", "failed"];
export async function checkinOf(key: string): Promise<{ outcome: string; credit?: unknown; streak?: unknown; message?: string; until?: string }> {
  const a = authHook(providerOf(key));
  if (typeof a?.checkin !== "function") return { outcome: "ineligible", message: "该渠道插件没有签到功能" };
  try {
    const info = await providerInfo(key);
    // 单个账号最多等 2 分钟，避免一个插件卡住整轮签到
    let timer: any;
    const r =
      (await Promise.race([
        inScope(key, () => a.checkin(() => authCopy(key), JSON.parse(JSON.stringify(info)))),
        new Promise((_, no) => (timer = setTimeout(() => no(new Error("签到超时（2 分钟无响应）")), 120000))),
      ]).finally(() => clearTimeout(timer))) ?? {};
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

export function syncChannels() {
  for (const key of Object.keys(authFile.read())) ensureChannel(key, providerOf(key));
}

// ---- 登录流程 ----
function instructionsZh(text: string | undefined, provider: string) {
  if (!text) return "";
  if (/[\u4e00-\u9fa5]/.test(text)) return text;
  const name = PROVIDER_ZH[provider]?.name ?? provider;
  if (/browser window opens/i.test(text)) return `服务器会在它自己的桌面上打开浏览器（InstaBox 控制台的 Computer 页可以看到），在那里登录 ${name}。没有桌面的话请改用「API Key + 控制台 Token」方式。`;
  if (/device|authorize/i.test(text)) return `在浏览器里登录 ${name} 并确认授权，完成后这里会自动继续。`;
  return `在浏览器里登录 ${name}，完成后这里会自动继续。`;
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
}

export async function startSignIn(provider: string, index: number, inputs: Record<string, string> = {}, account?: string) {
  const a = authHook(provider);
  const m = a?.methods?.[index];
  if (!m) throw new Error("没有这个登录方式");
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
