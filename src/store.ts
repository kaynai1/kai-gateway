// 凭据与状态存储：一个 JSON 文件，原子写入。
// key 形如 "<provider>" (第一个账号) 或 "<provider>#<n>"，与 magpie 的 plugin-auth.json 一致的思路。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DATA_DIR = process.env.GW_DATA ?? join(import.meta.dir, "..", "data");
mkdirSync(DATA_DIR, { recursive: true });

class JsonFile<T extends object> {
  private cache: T | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private path: string, private empty: () => T) {}

  read(): T {
    if (this.cache) return this.cache;
    try {
      this.cache = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : this.empty();
    } catch {
      this.cache = this.empty();
    }
    return this.cache!;
  }

  // 串行修改，避免并发写坏文件
  change(fn: (v: T) => void | false): Promise<boolean> {
    const run = this.chain.then(() => {
      const v = structuredClone(this.read());
      if (fn(v) === false) return false;
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = this.path + ".tmp";
      writeFileSync(tmp, JSON.stringify(v, null, 2), { mode: 0o600 });
      renameSync(tmp, this.path);
      this.cache = v;
      return true;
    });
    this.chain = run.catch(() => {});
    return run;
  }
}

export type AuthInfo = Record<string, unknown> & { type?: string };
export const authFile = new JsonFile<Record<string, AuthInfo>>(join(DATA_DIR, "auth.json"), () => ({}));

export type CheckinRecord = { day: string; outcome: string; message?: string; credit?: unknown; at: string; until?: string };
export const checkinFile = new JsonFile<Record<string, CheckinRecord>>(join(DATA_DIR, "checkin.json"), () => ({}));

export type Settings = {
  apiKeys: { key: string; name: string; created: string }[];
  adminPassword?: string; // sha256 hex
};
export const settingsFile = new JsonFile<Settings>(join(DATA_DIR, "settings.json"), () => ({ apiKeys: [] }));

export function providerOf(key: string) {
  return key.split("#")[0];
}

export function accountsOf(provider: string): string[] {
  return Object.keys(authFile.read())
    .filter((k) => providerOf(k) === provider)
    .sort();
}

export function freshKey(provider: string): string {
  const all = authFile.read();
  if (!(provider in all)) return provider;
  for (let i = 2; ; i++) if (!(`${provider}#${i}` in all)) return `${provider}#${i}`;
}
