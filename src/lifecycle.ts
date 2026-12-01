// 0.6.2 休息 / 唤醒 / 启动 提醒（QQ 机器人）
// InstaBox 暂停时进程整个被冻结，恢复后计时器会发现时间跳了一大段：据此判断「休息了多久」。
// 进程刚启动时看上次心跳时间：判断是部署重启，还是机器停机后重新开机。
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getSetting } from "./db";
import { DATA_DIR } from "./store";
import { VERSION } from "./admin";
import { changesBetween } from "./changes";
import { notifyCfg, sendTo } from "./notify";
import { isStandby, nodeLabel, pull, push } from "./sync";

const TICK = 20_000;
// 心跳写在单独文件里（不进数据库、不参与主备同步），否则每分钟都算「数据有变化」
const TF = join(DATA_DIR, "life-tick.json");
const getTick = (): number | undefined => {
  try {
    return JSON.parse(readFileSync(TF, "utf8")).tick;
  } catch {
    return getSetting<{ tick?: number }>("life_tick", {}).tick;
  }
};
const putTick = (t: number) => {
  try {
    writeFileSync(TF, JSON.stringify({ tick: t }));
  } catch {}
};
const GAP = 120_000; // 两次心跳间隔超过 2 分钟 = 中间被暂停过
const hk = (t: number) => new Date(t + 8 * 3600_000).toISOString().slice(5, 16).replace("T", " ");
const dur = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
};
export const lifeOn = () => getSetting<any>("wake", {}).life !== false;

async function say(title: string, text: string, force = false) {
  if (!force && !lifeOn()) return;
  const q = notifyCfg().channels.qqbot;
  if (!q?.enabled) return;
  if (isStandby) (title = title.replace("【网关", `【${nodeLabel}`), (text = `（${nodeLabel}）` + text));
  await sendTo("qqbot", { title, short: title, text }).catch((e) => console.log("[life]", e?.message ?? e));
}

export function startLifecycle() {
  const now = Date.now();
  const last = getTick();
  // 版本变了：发更新通知（记在单独文件里，不参与同步，避免恢复旧快照后重复通知）
  const VF = join(DATA_DIR, "version-seen.json");
  let seen: string | undefined;
  try {
    seen = JSON.parse(readFileSync(VF, "utf8")).v;
  } catch {}
  const updated = !isStandby && seen !== VERSION;
  if (updated) {
    const lines = changesBetween(seen, VERSION);
    say("【网关更新】", `网关已更新到 v${VERSION}${seen ? `（原 v${seen}）` : ""}（${hk(now)}）${lines.length ? "\n" + lines.join("\n") : ""}\n备机会自动跟随更新`, true);
    try {
      writeFileSync(VF, JSON.stringify({ v: VERSION, at: now }));
    } catch {}
  }
  // 主备同步恢复后的自动重启不提醒
  const RF = join(DATA_DIR, "restart-reason");
  let quiet = false;
  try {
    quiet = readFileSync(RF, "utf8").trim() === "sync";
    rmSync(RF, { force: true });
  } catch {}
  if (isStandby || updated || quiet) {} // 备机启动不发；更新通知已包含重启
  else if (!last) say("【网关启动】", `网关已启动（${hk(now)}）`);
  else if (now - last > GAP) say("【网关启动】", `网关已重新开机（${hk(now)}）\n上次运行到 ${hk(last)}，停了约 ${dur(now - last)}`);
  else say("【网关启动】", `网关已重启（${hk(now)}），通常是更新部署`);
  let prev = now;
  let runStart = now; // 本次连续运行开始时间（InstaBox 免费版连续运行 120 分钟会被强制冷却）
  let prePushed = false;
  let saved = 0;
  putTick(now);
  setInterval(() => {
    const t = Date.now();
    if (t - prev > GAP) {
      import("./codesync").then(async (c) => { if (!(await c.followCode()) && !(await pull("醒来"))) push(); });
      say("【网关唤醒】", `服务器已唤醒（${hk(t)}）\n${hk(prev)} 进入休息，休息了约 ${dur(t - prev)}`);
    }
    if (t - prev > GAP) (runStart = t), (prePushed = false);
    if (!prePushed && t - runStart > 110 * 60_000) (prePushed = true), push(true);
    prev = t;
    if (t - saved >= 60_000) (saved = t), putTick(t);
  }, TICK);
}
