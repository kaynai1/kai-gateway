# QuWork 渠道（kai-gateway 本地插件）

人人租 QurWork 桌面端（1.6.0）的模型网关。参考 Agent2Providers `providers/quwork`（AGPL Rust）用 JS 重写。

- 登录：粘贴凭证 JSON（含 `accessToken`、`llmToken`）、`.credentials.yaml` 文本，或只填 `llmToken`。
  只有 `llmToken` 时只能对话；积分、续期、每日奖励需要 `accessToken`。
- 对话：`https://qurwork-llm.rrzu.com/v1/chat/completions`（OpenAI 兼容），按公开模型目录的 `compat` 改写请求
  （DeepSeek 思考开关、`max_tokens` 字段、developer→system、assistant 补 `reasoning_content`）。
- 模型目录：`qurvis-desktop-model-config.json`，10 分钟缓存，拉不到用内置目录。
- 积分：`/api/user/self`；每日奖励：`/api/user/daily-reward/status` → `claim` → 回查，结果不明时不重复提交。
- 未接：兑换码 / 月月送展示（网关后台没有入口）、本机导入（服务器上无意义）。

测试：`NO_PROXY=localhost,127.0.0.1 GW_DATA=$(mktemp -d) bun run plugins/quwork/test-host.ts`
