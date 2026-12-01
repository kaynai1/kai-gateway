// 渠道名、登录方式的中文显示
export const PROVIDER_ZH: Record<string, { name: string; vendor: string; color: string; site: string; tip: string }> = {
  workbuddy: { name: "WorkBuddy", vendor: "腾讯 CodeBuddy", color: "#3b82f6", site: "https://www.codebuddy.cn", tip: "浏览器登录后自动完成；签到可能需要在官方客户端里完成。" },
  loomy: { name: "Loomy", vendor: "讯飞星火", color: "#7c3aed", site: "https://loomy.xfyun.cn", tip: "手机号收短信验证码登录，session 约 14 天有效。" },
  "intern-inkstone": { name: "书生·端砚", vendor: "上海 AI 实验室", color: "#0d9488", site: "https://internlm.intern-ai.org.cn", tip: "推荐用「API Key + 控制台 Token」：在端砚控制台创建 API Key，再从浏览器复制控制台 Token 填进来。浏览器登录方式需要服务器有桌面。" },
  "qoder-cn": { name: "Qoder 国内版", vendor: "阿里", color: "#f97316", site: "https://qoder.cn", tip: "设备码登录：打开链接确认即可。签到日界为北京时间 10:00。" },
  "trae-cn": { name: "TRAE 国内版", vendor: "字节跳动", color: "#111827", site: "https://www.trae.cn", tip: "浏览器登录后，浏览器会跳到一个打不开的 127.0.0.1 地址，把它整段复制粘贴回来即可。" },
  zcode: { name: "ZCode", vendor: "智谱 GLM Coding Plan", color: "#2563eb", site: "https://bigmodel.cn", tip: "选「BigModel（智谱）」登录国内账号。" },
  "opencode-zen-free": { name: "OpenCode Zen", vendor: "免费模型", color: "#16a34a", site: "https://opencode.ai", tip: "无需账号，一键启用。" },
  qoder: { name: "Qoder 国际版", vendor: "阿里", color: "#ea580c", site: "https://qoder.com", tip: "设备码登录。注意：国际版签到要读本机 Qoder 客户端的设备标识，服务器上没有，签到大概率失败，调用模型不受影响。" },
  "trae-global": { name: "Trae 国际版", vendor: "字节跳动", color: "#374151", site: "https://www.trae.ai", tip: "浏览器登录后，浏览器会跳到一个打不开的 127.0.0.1 地址，把它整段复制粘贴回来即可。" },
  "agnes-code": { name: "Agnes Code", vendor: "Agnes AI", color: "#db2777", site: "https://agnes-ai.com", tip: "从 Agnes Code 客户端或网页复制 accessToken 粘贴进来。每日签到领积分。" },
  astudio: { name: "AStudio", vendor: "讯飞星辰", color: "#6d28d9", site: "https://agent.xfyun.cn", tip: "浏览器登录后，把跳转到的 127.0.0.1 地址整段粘贴回来；也可粘贴 modelBearerToken。" },
  atomcode: { name: "AtomCode", vendor: "AtomGit CodingPlan", color: "#0f766e", site: "https://atomgit.com", tip: "AtomGit 浏览器登录，把跳转到的 127.0.0.1 地址整段粘贴回来。" },
  "autoclaw-cn": { name: "AutoClaw 国内版", vendor: "智谱", color: "#1d4ed8", site: "https://autoglm.zhipuai.cn", tip: "手机号收短信验证码登录。可能会出阿里云滑块验证，签到遇验证码不会自动处理。" },
  autoclaw: { name: "AutoClaw 国际版", vendor: "智谱 Z.ai", color: "#1e40af", site: "https://autoglm.ai", tip: "Google / z.ai 网页登录。" },
  codearts: { name: "CodeArts 码道", vendor: "华为云", color: "#dc2626", site: "https://www.huaweicloud.com", tip: "设备码登录：打开链接用华为云账号确认。" },
  kuku: { name: "KukuAI 库库", vendor: "百度", color: "#2563eb", site: "https://kuku.baidu.com", tip: "粘贴网页 Cookie（需含 BDUSS、STOKEN，最好带 PTOKEN）。" },
  lobsterai: { name: "有道龙虾 LobsterAI", vendor: "网易有道", color: "#dc2626", site: "https://lobsterai.youdao.com", tip: "网页登录后把 127.0.0.1 回调地址粘贴回来。" },
  accio: { name: "Accio 阿里巴巴", vendor: "阿里巴巴", color: "#f97316", site: "https://www.accio.com", tip: "选地区后网页登录，把回调地址粘贴回来。没有签到。" },
  officeace: { name: "OfficeAce", vendor: "华为云 AgentArts", color: "#b91c1c", site: "https://www.huaweicloud.com", tip: "设备码登录：打开链接用华为云账号确认。" },
  "minimax-code": { name: "MiniMax Code", vendor: "MiniMax 国内版", color: "#e11d48", site: "https://agent.minimax.cn", tip: "设备码登录：打开链接确认。" },
  kiro: { name: "Kiro", vendor: "AWS Kiro", color: "#7c3aed", site: "https://kiro.dev", tip: "推荐用 Kiro API Key（ksk_ 开头）或 AWS Builder ID 设备码登录。" },
  antigravity: { name: "Antigravity", vendor: "Google Antigravity", color: "#2563eb", site: "https://antigravity.google", tip: "推荐导入账号（refresh token 或 JSON 导出）；网页登录后把回调地址粘贴回来。" },
  cline: { name: "Cline", vendor: "Cline", color: "#0f766e", site: "https://app.cline.bot", tip: "在 app.cline.bot → Settings → API Keys 创建 Key 后粘贴。" },
  "commandcode-plan": { name: "Command Code", vendor: "Command Code", color: "#ea580c", site: "https://commandcode.ai", tip: "在 commandcode.ai/settings/keys 创建 API Key 后粘贴。" },
  "minimax-code-global": { name: "MiniMax Code 国际版", vendor: "MiniMax", color: "#be123c", site: "https://agent.minimax.io", tip: "设备码登录：打开链接确认。" },
  raccoon: { name: "商汤小浣熊", vendor: "商汤科技", color: "#ca8a04", site: "https://xiaohuanxiong.com", tip: "浏览器登录后把回调地址或 Token 粘贴回来（不是短信验证码）。" },
  "doubao-work": { name: "豆包工作", vendor: "字节跳动 豆包", color: "#4f46e5", site: "https://www.doubao.com", tip: "服务器上用「粘贴豆包网页 Cookie」：电脑浏览器登录 www.doubao.com，F12 → Network，复制任一请求的整段 cookie（含 sessionid），再复制一条 /alice/… 请求的完整网址（带 device_id）一起贴进来。Cookie 失效后需重新粘贴。签到 = 每日签到奖励 + 已完成任务的奖励。" },
  modelscope: { name: "ModelScope 魔搭", vendor: "阿里 魔搭社区", color: "#624aff", site: "https://modelscope.cn", tip: "登录 modelscope.cn，打开「账号设置 → 访问令牌」（modelscope.cn/my/myaccesstoken）复制 ms- 开头的令牌粘贴进来；令牌长期有效，账号需完成邮箱验证才能调用推理。签到 = 每天替账号访问一次登录信息领当日魔粒。" },
  quwork: { name: "QuWork", vendor: "人人租 QurWork", color: "#0ea5e9", site: "https://llm.rrzu.com", tip: "在 QuWork 客户端登录后，粘贴凭证 JSON（含 accessToken 和 llmToken）；只填 llmToken 也能对话，但不能查积分、续期和领每日奖励。" },
  joycode: { name: "JoyCode", vendor: "京东", color: "#e11d48", site: "", tip: "粘贴 JoyCode ptKey，或用京东账号浏览器登录。" },
  "mimo-app": { name: "MiMo", vendor: "小米", color: "#f97316", site: "", tip: "小米账号登录。" },
  "sensenova-token-plan": { name: "SenseNova 日日新", vendor: "商汤科技", color: "#7c3aed", site: "", tip: "账号密码登录可显示额度；只填 API Key 不显示额度。" },
  tabbit: { name: "Tabbit", vendor: "Tabbit", color: "#0891b2", site: "https://web.tabbit.com", tip: "登录 web.tabbit.com 后，从浏览器 Cookie 里复制 token 粘贴进来。" },
};

const RULES: [RegExp, string][] = [
  [/desktop's sign-in|app's sign-in|CLI's sign-in|IDE's sign-in/i, "读取本机客户端登录态（服务器上通常不可用）"],
  [/account \(browser\)/i, "浏览器登录账号"],
  [/^Browser sign-in \(ink credits \+ creates an API key\)/i, "浏览器登录（自动创建 API Key，显示墨点额度）"],
  [/^Browser sign-in \+ reuse an existing API key/i, "浏览器登录 + 使用已有 API Key"],
  [/^API key \+ console token/i, "API Key + 控制台 Token"],
  [/^API key only/i, "仅 API Key（不显示额度）"],
  [/Enterprise dedicated domain/i, "企业版专属域名登录"],
  [/Enterprise \(VPC\)/i, "企业版（VPC）登录"],
  [/PAT$/i, "个人访问令牌（PAT）登录"],
  [/^Sign in with Google \(browser\)/i, "Google 网页登录（登录后把回调地址粘贴回来）"],
  [/^Sign in to Cline \(browser\)/i, "Cline 网页登录"],
  [/^Command Code \(browser\)/i, "Command Code 网页登录"],
  [/^Kiro \(Google, GitHub, AWS Builder ID/i, "Kiro 网页登录（Google / GitHub / AWS Builder ID）"],
  [/^Kiro API key/i, "Kiro API Key（ksk_ 开头）"],
  [/^Cline API key/i, "Cline API Key（app.cline.bot → Settings → API Keys）"],
  [/^API key \(commandcode\.ai/i, "API Key（commandcode.ai/settings/keys）"],
  [/^Import an account \(refresh token or JSON export\)/i, "导入账号（refresh token 或 JSON 导出）"],
  [/^Sign in with/i, "设备码登录（打开链接确认）"],
  [/Z\.ai GLM Coding Plan/i, "Z.ai 国际版 GLM Coding Plan"],
  [/BigModel/i, "BigModel（智谱）国内版 GLM Coding Plan"],
  [/team's GLM Coding Plan/i, "团队版 GLM Coding Plan"],
  [/GLM Coding Plan API key/i, "GLM Coding Plan API Key"],
  [/API key$/i, "API Key 登录"],
  [/^短信验证码登录/, "手机短信验证码登录"],
  [/^AtomGit Sign-in \(browser\)/i, "AtomGit 浏览器登录"],
  [/^粘贴 QuWork 凭证/, "粘贴 QuWork 凭证（JSON 或 llmToken）"],
  [/^Paste Tabbit token/i, "粘贴 Tabbit token（浏览器 Cookie 里的 token）"],
  [/^MiniMax Code \(Global\) account/i, "MiniMax 国际版账号（设备码登录）"],
  [/^MiniMax Code account/i, "MiniMax 账号（设备码登录）"],
  [/^手动粘贴 session/, "手动粘贴 session"],
  [/^粘贴 ms- 访问令牌/, "粘贴魔搭访问令牌（ms- 开头）"],
  [/^Zen 免费访问/, "一键启用免费模型"],
];

export function methodZh(label: string): string {
  for (const [re, zh] of RULES) if (re.test(label)) return zh;
  return label;
}

// 本机客户端登录态这类方式在服务器上没意义，默认隐藏；没有桌面时浏览器内登录（书生）也隐藏
const NO_DISPLAY = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
export function methodHidden(label: string): boolean {
  if (/desktop's sign-in|app's sign-in|CLI's sign-in|IDE's sign-in|桌面端登录态|读取本机|on this computer/i.test(label)) return true;
  if (NO_DISPLAY && /^Browser sign-in/i.test(label)) return true;
  return false;
}

// 插件报错的中文说明（原文附在后面，方便排查）
const ERR_RULES: [RegExp, string][] = [
  [/has no GLM Coding Plan/i, "这个智谱账号没有 GLM Coding Plan，ZCode 的 Start Plan 也已结束或没开通。先到 bigmodel.cn/glm-coding 订阅，再重新登录。"],
  [/sign-in expired; start again|登录会话已过期/i, "登录已过期，请重新点「添加账号」开始。"],
  [/needs a display/i, "服务器没有桌面，不能用浏览器登录。请改用「API Key + 控制台 Token」。"],
  [/refused this account's sign-in \(401\)/i, "平台拒绝了这个账号的登录（401），请删除后重新登录。"],
  [/the sign-in was cancelled/i, "登录已取消。"],
  [/not signed in/i, "未登录。"],
  [/timed? ?out|timeout/i, "请求超时，稍后会自动重试。"],
];
export function errZh(msg: unknown): string {
  const s = String(msg ?? "");
  if (!s || /[\u4e00-\u9fa5]/.test(s.slice(0, 12))) return s;
  for (const [re, zh] of ERR_RULES) if (re.test(s)) return zh;
  return s;
}

export const OUTCOME_ZH: Record<string, string> = {
  claimed: "签到成功",
  done: "今日已签",
  ineligible: "不可签到",
  inactive: "暂无活动",
  captcha: "需验证码",
  failed: "失败",
};
