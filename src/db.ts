// SQLite：管理员、渠道（账号）元数据、令牌、调用日志、签到记录、设置
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { existsSync, renameSync, rmSync } from "node:fs";
import { DATA_DIR } from "./store";

// 0.5：从备份恢复时，新库先写成 .restore，重启时在打开前换上
{
  const f = join(DATA_DIR, "gateway.sqlite3");
  if (existsSync(f + ".restore")) {
    for (const x of ["-wal", "-shm"]) try { rmSync(f + x); } catch {}
    renameSync(f + ".restore", f);
  }
}
export const db = new Database(join(DATA_DIR, "gateway.sqlite3"), { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

db.exec(`
CREATE TABLE IF NOT EXISTS admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  key TEXT PRIMARY KEY,           -- 账号 key，与 auth.json 对应，如 trae-cn#2
  provider TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',  -- 备注名
  enabled INTEGER NOT NULL DEFAULT 1,
  weight INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  checkin_enabled INTEGER NOT NULL DEFAULT 1,
  user_label TEXT NOT NULL DEFAULT '', -- 厂商那边的用户名/手机号
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_error TEXT,
  last_error_at INTEGER,
  fail_count INTEGER NOT NULL DEFAULT 0,
  usage_cache TEXT,
  usage_at INTEGER
);
CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  quota_limit INTEGER NOT NULL DEFAULT 0,   -- 0 = 不限，单位：token
  used INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL DEFAULT 0,    -- 0 = 永不过期
  models TEXT NOT NULL DEFAULT '',          -- 逗号分隔，空 = 全部
  ip_whitelist TEXT NOT NULL DEFAULT '',    -- 逗号分隔，空 = 不限
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  token_id INTEGER,
  token_name TEXT,
  channel TEXT,
  provider TEXT,
  model TEXT,
  endpoint TEXT,
  stream INTEGER,
  status INTEGER,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  cached_tokens INTEGER DEFAULT 0,
  latency_ms INTEGER,
  first_token_ms INTEGER,
  ip TEXT,
  error TEXT,
  retries INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS logs_at ON logs(at);
CREATE TABLE IF NOT EXISTS checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  channel TEXT NOT NULL,
  provider TEXT NOT NULL,
  outcome TEXT NOT NULL,
  message TEXT,
  credit TEXT,
  until TEXT,
  trigger TEXT                      -- 定时 / 外部唤醒 / 手动
);
CREATE INDEX IF NOT EXISTS checkins_at ON checkins(at);
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`);

// v0.3：自定义第三方渠道（填地址 + Key），旧库自动加列
for (const col of [
  "kind TEXT NOT NULL DEFAULT 'plugin'",
  "base_url TEXT NOT NULL DEFAULT ''",
  "api_key TEXT NOT NULL DEFAULT ''",
  "protocol TEXT NOT NULL DEFAULT 'openai'",
  "models TEXT NOT NULL DEFAULT ''",
  "headers TEXT NOT NULL DEFAULT ''",
  "max_concurrency INTEGER NOT NULL DEFAULT 0",
  "proxy TEXT NOT NULL DEFAULT ''",
  // 0.7.3：账号级「不参与成长任务」（只转发 + 令牌保活）
  "skip_tasks INTEGER NOT NULL DEFAULT 0",
]) {
  try {
    db.exec(`ALTER TABLE channels ADD COLUMN ${col}`);
  } catch {}
}

// 0.5：令牌每日限额、轮换后的旧 Key 宽限；日志里失败请求的原文；余额历史；域名访问记录
for (const [t, col] of [
  ["tokens", "daily_limit INTEGER NOT NULL DEFAULT 0"],
  ["tokens", "old_key TEXT NOT NULL DEFAULT ''"],
  ["tokens", "old_until INTEGER NOT NULL DEFAULT 0"],
  ["logs", "req_body TEXT"],
  ["logs", "host TEXT"],
]) {
  try {
    db.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`);
  } catch {}
}
db.exec(`CREATE TABLE IF NOT EXISTS balance_hist (day TEXT NOT NULL, key TEXT NOT NULL, left REAL, lim REAL, PRIMARY KEY (day, key));
CREATE TABLE IF NOT EXISTS domains (host TEXT PRIMARY KEY, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS logs_token_at ON logs(token_id, at);`);

export function getSetting<T>(k: string, dflt: T): T {
  const r = db.query("SELECT v FROM settings WHERE k = ?").get(k) as { v: string } | null;
  if (!r) return dflt;
  try {
    return JSON.parse(r.v);
  } catch {
    return dflt;
  }
}
export function setSetting(k: string, v: unknown) {
  db.query("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v));
}

export type Channel = {
  key: string;
  provider: string;
  name: string;
  enabled: number;
  weight: number;
  priority: number;
  checkin_enabled: number;
  user_label: string;
  created_at: number;
  last_used_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  fail_count: number;
  usage_cache: string | null;
  usage_at: number | null;
  max_concurrency: number;
  proxy: string;
  skip_tasks?: number;
  kind: string;
  base_url: string;
  api_key: string;
  protocol: string;
  models: string;
  headers: string;
};

export function channel(key: string): Channel | null {
  return db.query("SELECT * FROM channels WHERE key = ?").get(key) as Channel | null;
}
export function ensureChannel(key: string, provider: string) {
  db.query("INSERT OR IGNORE INTO channels (key, provider, created_at) VALUES (?, ?, ?)").run(key, provider, Date.now());
}
export function allChannels(): Channel[] {
  return db.query("SELECT * FROM channels ORDER BY provider, priority DESC, created_at").all() as Channel[];
}
