// 自定义第三方渠道：任意 OpenAI / Anthropic / Responses 兼容接口，填地址 + Key 即可
import { allChannels, channel, db, type Channel } from "./db";
import { providerInfo, providers } from "./host";

export const PROTO_NPM: Record<string, string> = {
  openai: "@ai-sdk/openai-compatible",
  anthropic: "@ai-sdk/anthropic",
  responses: "@ai-sdk/openai",
};
export const isCustom = (c: Channel | null | undefined) => c?.kind === "custom";

// 地址只写到域名时自动补 /v1；末尾的 /chat/completions 等去掉
export function normBase(u: string) {
  let s = String(u || "").trim().replace(/\/+$/, "");
  s = s.replace(/\/(chat\/completions|messages|responses|models)$/, "");
  try {
    const url = new URL(s);
    if (!/^https?:$/.test(url.protocol)) throw 0;
    if (url.pathname === "/" || url.pathname === "") s = url.origin + "/v1";
  } catch {
    throw new Error("接口地址不对，应以 http:// 或 https:// 开头");
  }
  return s;
}

function authHeaders(protocol: string, key: string): Record<string, string> {
  if (!key) return {};
  if (protocol === "anthropic") return { "x-api-key": key, "anthropic-version": "2023-06-01" };
  return { authorization: `Bearer ${key}` };
}
function extraHeaders(s: string): Record<string, string> {
  if (!s.trim()) return {};
  try {
    const o = JSON.parse(s);
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
  } catch {
    return {};
  }
}

// "别名=上游模型" 或 "模型"，逗号或换行分隔
export function parseModels(s: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of String(s || "").split(/[\n,，]+/)) {
    const t = part.trim();
    if (!t) continue;
    const i = t.indexOf("=");
    if (i > 0) out.push([t.slice(0, i).trim(), t.slice(i + 1).trim()]);
    else out.push([t, t]);
  }
  return out.filter(([a, b]) => a && b);
}

export async function fetchModels(base: string, key: string, protocol: string, headers = ""): Promise<string[]> {
  const res = await fetch(normBase(base) + "/models", { headers: { ...authHeaders(protocol, key), ...extraHeaders(headers) }, signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`获取模型失败：HTTP ${res.status} ${text.slice(0, 200)}`);
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("获取模型失败：返回的不是 JSON");
  }
  const arr = Array.isArray(j) ? j : j.data ?? j.models ?? [];
  return [...new Set<string>(arr.map((m: any) => (typeof m === "string" ? m : m.id ?? m.name)).filter(Boolean))].sort();
}

const autoCache = new Map<string, { at: number; ids: string[] }>();
export function dropCustomCache(key: string) {
  autoCache.delete(key);
}

export async function customInfo(ch: Channel, force = false) {
  const npm = PROTO_NPM[ch.protocol] ?? PROTO_NPM.openai;
  let pairs = parseModels(ch.models);
  if (!pairs.length) {
    const c = autoCache.get(ch.key);
    let ids = c && !force && Date.now() - c.at < 10 * 60 * 1000 ? c.ids : null;
    if (!ids) {
      try {
        ids = await fetchModels(ch.base_url, ch.api_key, ch.protocol, ch.headers);
        autoCache.set(ch.key, { at: Date.now(), ids });
      } catch {
        ids = c?.ids ?? [];
      }
    }
    pairs = ids.map((x) => [x, x]);
  }
  const models: Record<string, any> = {};
  for (const [alias, up] of pairs) models[alias] = { id: alias, name: alias, api: { id: up, npm }, limit: {} };
  return { id: ch.provider, npm, models };
}

export function customLoader(ch: Channel) {
  return {
    baseURL: ch.base_url,
    apiKey: "",
    headers: { ...authHeaders(ch.protocol, ch.api_key), ...extraHeaders(ch.headers) },
    fetch: fetch as typeof fetch,
  };
}

// 渠道通用：插件渠道走插件，自定义渠道走上面
export async function chInfo(ch: Channel, force = false) {
  return isCustom(ch) ? customInfo(ch, force) : providerInfo(ch.key, force);
}

const SLUG = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export function saveCustom(b: any) {
  const old = b.key ? channel(String(b.key)) : null;
  if (b.key && !isCustom(old)) throw new Error("没有这个自定义渠道");
  const provider = String(b.provider ?? old?.provider ?? "").trim().toLowerCase();
  if (!SLUG.test(provider)) throw new Error("分组名只能用小写字母、数字、- _ .，最多 32 位");
  if (providers().includes(provider)) throw new Error(`「${provider}」和内置平台重名了，换一个`);
  const protocol = ["openai", "anthropic", "responses"].includes(b.protocol) ? b.protocol : old?.protocol ?? "openai";
  const base = normBase(b.base_url ?? old?.base_url ?? "");
  const keyIn = String(b.api_key ?? "").trim();
  const apiKey = keyIn && keyIn !== "__keep__" ? keyIn : old?.api_key ?? "";
  const headers = String(b.headers ?? old?.headers ?? "").trim();
  if (headers) {
    try {
      const o = JSON.parse(headers);
      if (typeof o !== "object" || Array.isArray(o)) throw 0;
    } catch {
      throw new Error("额外请求头要写成 JSON 对象，例如 {\"X-Foo\": \"bar\"}");
    }
  }
  const v = {
    name: String(b.name ?? old?.name ?? "").trim().slice(0, 40),
    models: parseModels(String(b.models ?? old?.models ?? "")).map(([a, u]) => (a === u ? a : `${a}=${u}`)).join("\n"),
    priority: Number(b.priority ?? old?.priority ?? 0) || 0,
    weight: Math.max(1, Math.min(100, Number(b.weight ?? old?.weight ?? 1) || 1)),
    enabled: b.enabled === undefined ? old?.enabled ?? 1 : b.enabled ? 1 : 0,
  };
  let key = old?.key;
  if (!key) {
    const n = allChannels().filter((c) => c.key.startsWith("custom#")).map((c) => Number(c.key.slice(7)) || 0);
    key = `custom#${Math.max(0, ...n) + 1}`;
    db.query("INSERT INTO channels (key, provider, created_at, kind, checkin_enabled) VALUES (?, ?, ?, 'custom', 0)").run(key, provider, Date.now());
  }
  db.query("UPDATE channels SET provider = ?, name = ?, base_url = ?, api_key = ?, protocol = ?, models = ?, headers = ?, priority = ?, weight = ?, enabled = ?, fail_count = 0, last_error = NULL WHERE key = ?").run(
    provider, v.name, base, apiKey, protocol, v.models, headers, v.priority, v.weight, v.enabled, key,
  );
  dropCustomCache(key);
  return key;
}

// 给前端看的版本：Key 打码
export function publicChannel(c: Channel) {
  const { api_key, proxy, ...rest } = c as any;
  let proxy_preview = "";
  if (proxy) {
    try {
      const u = new URL(proxy);
      proxy_preview = `${u.protocol}//${u.username ? u.username + ":••••@" : ""}${u.host}`;
    } catch {
      proxy_preview = "已设置";
    }
  }
  return { ...rest, has_proxy: !!proxy, proxy_preview, has_key: !!api_key, key_preview: api_key ? (api_key.length > 12 ? api_key.slice(0, 5) + "…" + api_key.slice(-4) : "••••") : "" };
}
