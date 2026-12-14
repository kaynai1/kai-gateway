// 版本更新说明：每次改 VERSION 时在最前面加一条（一两句话，中文）。网关更新后会把这里的内容推送到 QQ。
export const CHANGES: Record<string, string> = {
  "0.7.7": "新增渠道：百度文心快码 Comate（设备登录或粘贴 License/Cookie）；magpie 插件库同步到最新（WorkBuddy、Cursor、Kiro、Qoder、Trae、ZCode、MiniMax 等更新）。需要在渠道页登录 Comate 账号。",
  "0.7.6": "新增 4 个渠道：DevEco Code（华为账号）、Meoo 秒悟（含每日签到）、通义 Token Plan（Cookie 额度）、SubQ；magpie 插件库同步到最新（WorkBuddy、Loomy、Qoder、Trae、ZCode 等更新）。需要在渠道页登录对应账号。",
  "0.7.5": "新增第三台常驻备机 c（Nodaroo 免费服务器，Worker 直连其公网端口并带访问密钥）：主机冷却或连不上时先切 c，c 也不通再切 InstaBox 备机 b；c 一直在线，每 5 分钟跟随主机的数据和代码，代签前先同步签到记录，同一天不会重复签到。",
  "0.7.4": "全部 58 个渠道补齐上游插件能力：令牌到期前自动续期（OrcaTerm、MClaw、Grok、Warp、Factory 等不再过期），插件选项开关，登录弹窗支持条件输入项、中文标签和粘贴凭据文件；额度卡片支持百分比窗口、钱包余额和到期批次，渠道页显示能力标签；额度用完的账号暂停派单并推送提醒，恢复后自动回到轮询。",
  "0.7.3": "新增 QuWork 渠道和 27 个 magpie 渠道；豆包工作改用新签到接口并识别订阅限制，库库签到凭证可从活动页读取，Accio 业务失败识别更准；WorkBuddy 新增活动任务（专家使用、分享技能、自动领奖）和账号级「不参与成长任务」，保活改为临期才刷新。",
  "0.7.2": "备机只在真正接过请求时才回传数据，避免主机被旧数据覆盖。",
  "0.7.1": "更新后自动发 QQ 通知（含更新内容）；备机自动跟随主机的代码和插件版本，只需部署主机。",
  "0.7.0": "第二台 InstaBox 作为备机：主机被强制冷却时自动切过去，签到也由备机代跑，两台数据自动同步。",
  "0.6.2": "休息、唤醒、启动时发 QQ 提醒；冷却期间访问返回中文提示。",
  "0.6.1": "后台可设置健康探测间隔、QQ 告警和签到唤醒时刻。",
  "0.6.0": "Claude Code / Codex 可用任意模型；余额耗尽预测；新增 Kuku、LobsterAI、Accio；补齐各平台成长任务。",
};
const cmp = (a: string, b: string) => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};
/** from（不含）到 to（含）之间的更新说明，新的在前，最多 5 条 */
export function changesBetween(from: string | undefined, to: string) {
  return Object.keys(CHANGES)
    .filter((v) => cmp(v, to) <= 0 && (!from || cmp(v, from) > 0))
    .sort((a, b) => cmp(b, a))
    .slice(0, 5)
    .map((v) => `v${v}：${CHANGES[v]}`);
}
