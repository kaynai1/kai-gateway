// 0.7.0 主备机器的数据同步（经 Cloudflare Worker KV「live」）
// 节点 a = 主机，b = 备机（InstaBox，systemd 里设 GW_NODE=b，会休眠），c = 常驻备机（0.7.5，Nodaroo，app.py 设 GW_NODE=c，不休眠）。
// 主机被 InstaBox 强制冷却或连不上时，Worker 先切 c，c 也不通再切 b。
// 谁在跑谁负责：数据有变化就每 5 分钟推一份加密快照；机器启动或从休息中醒来时，
// 先看 KV 里有没有另一台推过的更新快照，有就恢复并重启进程，避免两边的登录令牌各自刷新、互相失效。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./store";
import { backupKey, bundle, restoreBundle, seal, unseal, worker } from "./plus";

const RAW_NODE = (process.env.GW_NODE || "a").toLowerCase();
export const NODE: "a" | "b" | "c" = RAW_NODE === "b" || RAW_NODE === "c" ? RAW_NODE : "a";
export const isStandby = NODE !== "a";
/** 常驻备机：一直在线，定时跟随主机的数据和代码 */
export const isResident = NODE === "c";
export const nodeName = (n?: string) => (n === "b" ? "备机" : n === "c" ? "常驻备机" : "主机");
export const nodeLabel = nodeName(NODE);

const F = join(DATA_DIR, "sync-state.json");
type St = { at?: number; hash?: string; pulled?: number };
const read = (): St => {
  try {
    return JSON.parse(readFileSync(F, "utf8"));
  } catch {
    return {};
  }
};
const write = (s: St) => writeFileSync(F, JSON.stringify(s), { mode: 0o600 });

let ready = false; // 醒来后先拉取，拉完才允许推送
let busy = false;

function snapshot() {
  const raw = bundle();
  const j = JSON.parse(Buffer.from(Bun.gunzipSync(raw)).toString());
  const h = createHash("sha256");
  for (const k of Object.keys(j.files).sort()) h.update(k).update(j.files[k]);
  return { raw, hash: h.digest("hex") };
}

/** 启动或醒来时调用：KV 里有另一台更新的快照就恢复，返回 true 表示即将重启 */
const liveMeta = async () => (await (await worker("/__gw/live?meta=1")).json()) as any;
const newer = (meta: any, st: St) => !!(meta?.at && meta.node !== NODE && meta.at > (st.at || 0));
let restarting = false;

export async function pull(why: string): Promise<boolean> {
  if (busy || restarting) return restarting;
  busy = true;
  ready = false;
  try {
    const meta = await liveMeta();
    const st = read();
    if (newer(meta, st)) {
      const buf = Buffer.from(await (await worker("/__gw/live")).arrayBuffer());
      restoreBundle(unseal(buf, backupKey()));
      write({ at: meta.at, hash: meta.hash, pulled: Date.now() });
      restarting = true;
      console.log(`[sync] ${why}：已从${nodeName(meta.node)}的快照恢复，重启进程`);
      try {
        writeFileSync(join(DATA_DIR, "restart-reason"), "sync");
      } catch {}
      setTimeout(() => process.exit(0), 500);
      return true;
    }
    ready = true;
    return false;
  } catch (e: any) {
    console.log("[sync] 拉取失败", e?.message ?? e);
    ready = true; // Worker 不通时不阻塞本机工作
    return false;
  } finally {
    busy = false;
  }
}

export async function push(force = false) {
  if (!ready || busy || restarting) return;
  if (isStandby && !(globalThis as any).__gwTouched) return;
  busy = true;
  let yieldTo = false;
  try {
    const { raw, hash } = snapshot();
    const st = read();
    if (!force && st.hash === hash) return;
    // 0.7.5：备机推送前先看 KV，另一台（主机或另一台备机）在本机上次同步之后推过更新的快照，
    // 就以它为准（恢复并重启），不拿本机的旧底子去覆盖。主机保持原逻辑：运行中以主机为准。
    if (isStandby && newer(await liveMeta(), st)) return void (yieldTo = true);
    const at = Date.now();
    await worker(`/__gw/live?node=${NODE}&at=${at}&hash=${hash}`, { method: "PUT", body: seal(raw, backupKey()) });
    write({ ...st, at, hash });
  } catch (e: any) {
    console.log("[sync] 推送失败", e?.message ?? e);
  } finally {
    busy = false;
  }
  if (yieldTo) await pull("推送前发现更新的快照");
}

/**
 * 0.7.5 备机接 /cron/checkin（代主机签到）前的闸门：本机还没同步完，或 KV 里有更新的快照（先恢复再重启），
 * 就返回原因，让 Worker 15 秒后重试。这样代签前一定拿到主机最新的签到记录，同一天不会重复签。
 */
export async function syncGate(): Promise<string | null> {
  if (!isStandby || !process.env.GW_CRON_TOKEN) return null;
  if (restarting) return "正在换上最新数据并重启";
  if (!ready || busy) return "正在同步主机数据";
  try {
    if (newer(await liveMeta(), read())) {
      pull("代签前同步");
      return "发现更新的数据快照，正在同步";
    }
  } catch (e: any) {
    console.log("[sync] 闸门检查失败", e?.message ?? e); // Worker 不通时不阻塞
  }
  return null;
}

export function startSync() {
  if (!process.env.GW_CRON_TOKEN) return;
  (async () => {
    const code = await import("./codesync");
    if (await code.followCode()) return;
    if (await pull("启动")) return;
    push();
    code.publishCode().catch((e) => console.log("[code]", e?.message ?? e));
  })();
  setInterval(async () => {
    // 常驻备机 c 不会「醒来」，所以定时跟随主机的代码和数据：接过请求的先把自己的变化推上去（推前会让位给更新的快照），
    // 再看 KV 里有没有另一台更新的快照，有就恢复并重启
    if (isResident) {
      if (!ready || busy || restarting) return;
      const code = await import("./codesync");
      if (await code.followCode()) return;
      await push();
      if (!restarting) await pull("定时跟随");
      return;
    }
    push();
  }, Number(process.env.GW_SYNC_MS) || 5 * 60_000);
}
// 第一次接入：sync-state 不存在时，主机以自己为准先推一份
export const firstRun = () => !existsSync(F);
