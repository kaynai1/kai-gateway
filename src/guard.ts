// 账号保护（参考 magpie 的 gateway-routing）：
// 1. 每个账号同时最多 N 个请求，多出来的排队，排太久返回 429
// 2. 同一平台同时只用前 N 个账号，其余作后备（ZCode 插件声明 2 个）
// 3. 上游返回 429 时该账号冷却一段时间（优先用 Retry-After），期间不派请求
// 4. 每个账号可单独配置出口代理（http/https），插件对该账号的所有请求都走它
import { AsyncLocalStorage } from "node:async_hooks";
import { allChannels, getSetting, type Channel } from "./db";
import { declaredConcurrency } from "./host";
import { exhaustedOf, skipExhausted } from "./quota";

export type GuardCfg = { concurrency: number; queueWaitSec: number; cooldownSec: number; atOnce: Record<string, number> };
const DEFAULT: GuardCfg = { concurrency: 2, queueWaitSec: 60, cooldownSec: 300, atOnce: {} };
// 插件声明的「同时使用账号数」（magpie 的 maxAccounts）
const PLUGIN_AT_ONCE: Record<string, number> = { zcode: 2 };

export function guardCfg(): GuardCfg {
  const g = getSetting<Partial<GuardCfg>>("guard", {});
  return { ...DEFAULT, ...g, atOnce: { ...(g.atOnce ?? {}) } };
}
export function atOnceOf(provider: string, declared?: number): number {
  const own = guardCfg().atOnce[provider];
  if (typeof own === "number" && own >= 0) return own; // 0 = 不限
  return declared ?? PLUGIN_AT_ONCE[provider] ?? 0;
}

// ---- 并发 ----
const inflight = new Map<string, number>();
const waiters = new Map<string, (() => void)[]>();
function limitOf(ch: Channel) {
  const own = Number((ch as any).max_concurrency) || 0;
  if (own > 0) return own;
  // 0.7.4：插件声明的单账号并发上限（magpie auth.maxConcurrency，如 OrcaTerm / Tabbit 1 个）
  const g = Math.max(1, guardCfg().concurrency);
  const d = declaredConcurrency(ch.provider);
  return d ? Math.min(g, d) : g;
}
export function busy(key: string) {
  return inflight.get(key) ?? 0;
}
export async function acquire(ch: Channel, signal?: AbortSignal): Promise<() => void> {
  const lim = limitOf(ch);
  const take = () => {
    inflight.set(ch.key, busy(ch.key) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      inflight.set(ch.key, Math.max(0, busy(ch.key) - 1));
      const q = waiters.get(ch.key);
      const next = q?.shift();
      if (next) next();
    };
  };
  if (busy(ch.key) < lim) return take();
  const wait = guardCfg().queueWaitSec * 1000;
  await new Promise<void>((ok, no) => {
    const q = waiters.get(ch.key) ?? [];
    waiters.set(ch.key, q);
    const go = () => (clearTimeout(t), ok());
    const t = setTimeout(() => {
      const i = q.indexOf(go);
      if (i >= 0) q.splice(i, 1);
      no(new QueueFull(ch.key));
    }, wait);
    signal?.addEventListener("abort", () => {
      const i = q.indexOf(go);
      if (i >= 0) q.splice(i, 1);
      clearTimeout(t);
      no(new Error("客户端已断开"));
    });
    q.push(go);
  });
  return take();
}
export class QueueFull extends Error {
  constructor(key: string) {
    super(`账号 ${key} 排队超时（并发已满）`);
  }
}

// ---- 429 冷却 ----
const cool = new Map<string, { until: number; why: string }>();
export function coolDown(key: string, res: Response | null, why: string) {
  let sec = guardCfg().cooldownSec;
  // 上游整体繁忙（并发满、过载）不是账号额度问题，只短暂避让，避免单账号平台被锁 5 分钟
  if (/busy|concurren|overload|繁忙|过载|try again|稍后/i.test(why) && !/quota|额度|limit exceeded|用完|耗尽/i.test(why)) sec = Math.min(sec, 8);
  const ra = res?.headers.get("retry-after");
  if (ra) {
    const n = Number(ra);
    const d = isFinite(n) ? n : (Date.parse(ra) - Date.now()) / 1000;
    if (d > 0) sec = Math.min(Math.max(d, 5), 6 * 3600);
  }
  cool.set(key, { until: Date.now() + sec * 1000, why });
}
export function cooling(key: string) {
  const c = cool.get(key);
  if (!c) return null;
  if (c.until <= Date.now()) {
    cool.delete(key);
    return null;
  }
  return c;
}
export function uncool(key: string) {
  cool.delete(key);
}

// 排序后的账号：冷却中的去掉；同平台只保留前 N 个在用（按优先级、添加顺序），其余放最后作后备
export function arrange(provider: string, ordered: Channel[], declared?: number): Channel[] {
  let live = ordered.filter((c) => !cooling(c.key));
  // 0.7.4：额度用完的账号排到最后，只在别的账号都失败时才试（余额回升 / 到重置时间自动恢复）
  if (skipExhausted()) live = [...live.filter((c) => !exhaustedOf(c.key)), ...live.filter((c) => exhaustedOf(c.key))];
  const n = atOnceOf(provider, declared);
  if (!n || live.length <= n) return live;
  const spent = new Set(skipExhausted() ? live.filter((c) => exhaustedOf(c.key)).map((c) => c.key) : []);
  const stable = [...live].filter((c) => !spent.has(c.key)).sort((a, b) => b.priority - a.priority || a.created_at - b.created_at);
  const kept = new Set(stable.slice(0, n).map((c) => c.key));
  return [...live.filter((c) => kept.has(c.key)), ...live.filter((c) => !kept.has(c.key) && !spent.has(c.key)), ...live.filter((c) => spent.has(c.key))];
}

// ---- 每账号代理 ----
// 插件内部直接调全局 fetch，所以在账号作用域里给全局 fetch 补上 proxy
const proxyScope = new AsyncLocalStorage<string>();
export function withProxyOf<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return proxyScope.run(key, fn);
}
let patched = false;
export function patchFetch(currentKey: () => string | undefined) {
  if (patched) return;
  patched = true;
  const orig = globalThis.fetch;
  const f: any = (input: any, init?: any) => {
    const key = proxyScope.getStore() ?? currentKey();
    if (key && !(init && "proxy" in init)) {
      const p = proxyOf(key);
      if (p) {
        let host = "";
        try {
          host = new URL(typeof input === "string" ? input : input?.url ?? String(input)).hostname;
        } catch {}
        if (host && host !== "127.0.0.1" && host !== "localhost") return orig(input, { ...(init ?? {}), proxy: p });
      }
    }
    return orig(input, init);
  };
  f.preconnect = (orig as any).preconnect;
  globalThis.fetch = f;
}
let proxyCache: { at: number; map: Map<string, string> } | null = null;
export function proxyOf(key: string): string {
  if (!proxyCache || Date.now() - proxyCache.at > 5000) {
    const map = new Map<string, string>();
    for (const c of allChannels()) if ((c as any).proxy) map.set(c.key, (c as any).proxy);
    proxyCache = { at: Date.now(), map };
  }
  return proxyCache.map.get(key) ?? "";
}
export function proxyChanged() {
  proxyCache = null;
}
export function validProxy(p: string) {
  if (!p) return true;
  try {
    const u = new URL(p);
    return ["http:", "https:"].includes(u.protocol) && !!u.hostname;
  } catch {
    return false;
  }
}

export function guardState() {
  const out: Record<string, any> = {};
  for (const c of allChannels()) {
    const cl = cooling(c.key);
    const ex = exhaustedOf(c.key);
    out[c.key] = { busy: busy(c.key), ...(cl ? { coolUntil: cl.until, why: cl.why } : {}), ...(ex ? { exhaustedUntil: ex.until, exhaustedWhy: ex.why, exhaustedFrom: ex.from } : {}) } as any;
  }
  return out;
}
