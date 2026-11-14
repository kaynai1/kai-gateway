// 0.7.0 主备两台机器的数据同步（经 Cloudflare Worker KV「live」）
// 节点 a = 主机，b = 备机（systemd 里设 GW_NODE=b）。主机被 InstaBox 强制冷却时，Worker 把流量切到备机。
// 谁在跑谁负责：数据有变化就每 5 分钟推一份加密快照；机器启动或从休息中醒来时，
// 先看 KV 里有没有另一台推过的更新快照，有就恢复并重启进程，避免两边的登录令牌各自刷新、互相失效。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./store";
import { backupKey, bundle, restoreBundle, seal, unseal, worker } from "./plus";

export const NODE = (process.env.GW_NODE || "a").toLowerCase() === "b" ? "b" : "a";
export const isStandby = NODE === "b";
export const nodeLabel = isStandby ? "备机" : "主机";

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
export async function pull(why: string): Promise<boolean> {
  if (busy) return false;
  busy = true;
  ready = false;
  try {
    const meta = (await (await worker("/__gw/live?meta=1")).json()) as any;
    const st = read();
    if (meta?.at && meta.node !== NODE && meta.at > (st.at || 0)) {
      const buf = Buffer.from(await (await worker("/__gw/live")).arrayBuffer());
      restoreBundle(unseal(buf, backupKey()));
      write({ at: meta.at, hash: meta.hash, pulled: Date.now() });
      console.log(`[sync] ${why}：已从${meta.node === "b" ? "备机" : "主机"}的快照恢复，重启进程`);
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
  if (!ready || busy) return;
  if (isStandby && !(globalThis as any).__gwTouched) return;
  busy = true;
  try {
    const { raw, hash } = snapshot();
    const st = read();
    if (!force && st.hash === hash) return;
    const at = Date.now();
    await worker(`/__gw/live?node=${NODE}&at=${at}&hash=${hash}`, { method: "PUT", body: seal(raw, backupKey()) });
    write({ ...st, at, hash });
  } catch (e: any) {
    console.log("[sync] 推送失败", e?.message ?? e);
  } finally {
    busy = false;
  }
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
  setInterval(() => push(), 5 * 60_000);
}
// 第一次接入：sync-state 不存在时，主机以自己为准先推一份
export const firstRun = () => !existsSync(F);
