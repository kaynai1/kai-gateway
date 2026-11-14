# KukuAI 库库（服务器版插件）

provider id：`kuku`。逻辑移植自 Agent2Providers `providers/kuku`（AGPL，仅个人使用），JS 重写。

- 登录：粘贴 kuku.baidu.com 的整段 Cookie（要有 BDUSS、STOKEN，最好带 BAIDUID、PTOKEN），或 Cookie 编辑器 JSON。
  有 PTOKEN 时先向 passport 换发 genflowpro 业务 STOKEN，再用 userreport 真实校验、取 uk。
- 对话：userreport 三件套 → sendmsg → idallochstr / sessionswitch（容错）→ sse/getchatcontent，转成 OpenAI chat/completions。
  多轮历史拍平成一条 prompt，只做文本，不注入工具；未知模型回退 `auto`。
- 模型：`/wenchain/genflowpro/model/list`，拉不到用 13 个静态兜底。
- 余额：`/bizapi/gfpro/getgfvipremain` 的 token 积分。
- 签到：先「库库 30 天签到」（conf → homepage → getJsToken → signin，aid=15459）；活动不可用时回落「免费领积分」LOGIN / CHAT 任务。
- 测试：在 gateway/ 下 `NO_PROXY=localhost,127.0.0.1 bun run plugins/kuku/test-host.ts`（本地假服务器，不连真实库库）。
