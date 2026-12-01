// 0.7.1 备机自动跟随主机的代码：主机启动时若 KV 里的代码版本不同，就打包上传；
// 备机启动/醒来时比对（0.7.5 常驻备机 c 每 5 分钟比对一次），不同就下载解压、把插件库切到主机同一提交，然后退出进程，
// 由 systemd（b）或 app.py 启动器（c）重新拉起。
import { $ } from "bun";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "./admin";
import { worker } from "./plus";
import { isResident, isStandby } from "./sync";

const ROOT = join(import.meta.dir, ".."); // gateway/
const PLUG = join(ROOT, "..", "ref", "plugins");
const PARTS = ["src", "public", "deploy", "plugins", "plugins.json", "package.json", "README.md"];

async function pluginCommit() {
  try {
    return (await $`git -C ${PLUG} rev-parse HEAD`.quiet().text()).trim();
  } catch {
    return "";
  }
}

export async function publishCode() {
  if (isStandby || !process.env.GW_CRON_TOKEN) return;
  const commit = await pluginCommit();
  const meta = (await (await worker("/__gw/code?meta=1")).json().catch(() => ({}))) as any;
  if (meta?.ver === VERSION && meta?.commit === commit) return;
  const parts = PARTS.filter((p) => existsSync(join(ROOT, p)));
  const tgz = await $`tar czf - --exclude=node_modules --exclude=data -C ${ROOT} ${parts}`.quiet().arrayBuffer();
  await worker(`/__gw/code?ver=${encodeURIComponent(VERSION)}&commit=${commit}`, { method: "PUT", body: tgz });
  console.log(`[code] 已发布 v${VERSION}（插件 ${commit.slice(0, 7)}）给备机`);
}

/** 备机：版本不同就更新并返回 true（即将重启） */
export async function followCode(): Promise<boolean> {
  if (!isStandby || !process.env.GW_CRON_TOKEN) return false;
  try {
    const meta = (await (await worker("/__gw/code?meta=1")).json()) as any;
    if (!meta?.ver) return false;
    const commit = await pluginCommit();
    if (meta.ver === VERSION && (!meta.commit || meta.commit === commit)) return false;
    let changed = false;
    if (meta.commit && meta.commit !== commit) {
      await $`git -C ${PLUG} fetch -q origin ${meta.commit}`.quiet().nothrow();
      await $`git -C ${PLUG} checkout -q -f ${meta.commit}`.quiet().nothrow();
      changed = (await pluginCommit()) === meta.commit;
      if (!changed) console.log(`[code] 插件库切换到 ${meta.commit.slice(0, 7)} 失败，先用现有版本`);
    }
    if (meta.ver !== VERSION) {
      changed = true;
      const buf = Buffer.from(await (await worker("/__gw/code")).arrayBuffer());
      const tmp = join(ROOT, "..", ".code-update");
      mkdirSync(tmp, { recursive: true });
      writeFileSync(join(tmp, "code.tgz"), buf);
      // 0.7.5：常驻备机 c 不能换成不认识 GW_NODE=c 的旧代码（旧代码会把 c 当成主机：定时签到、推空数据、覆盖 Worker 配置）
      if (isResident) {
        const s = await $`tar xzf ${join(tmp, "code.tgz")} -O src/sync.ts`.quiet().nothrow().text();
        if (!s.includes("isResident")) {
          console.log(`[code] 主机发布的 v${meta.ver} 不支持常驻备机 c，暂不跟随（等主机升级到 0.7.5 以上）`);
          return false;
        }
      }
      // 先备份当前代码，再覆盖
      await $`tar czf ${join(tmp, `before-${VERSION}.tgz`)} -C ${ROOT} src public plugins plugins.json`.quiet().nothrow();
      await $`tar xzf ${join(tmp, "code.tgz")} -C ${ROOT}`.quiet();
    }
    if (!changed) return false;
    console.log(`[code] 备机跟随主机更新到 v${meta.ver}，重启`);
    setTimeout(() => process.exit(0), 500);
    return true;
  } catch (e: any) {
    console.log("[code] 跟随失败", e?.message ?? e);
    return false;
  }
}
