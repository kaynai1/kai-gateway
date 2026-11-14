# Accio 阿里巴巴（网关插件）

provider id：`accio`（国际版 / 国内版在登录时选择，存在账号上）。逻辑移植自 Agent2Providers `providers/accio`（AGPL，仅个人使用，JS 重写）。

| 功能 | 接口（https://phoenix-gw.alibaba.com，鉴权不走 Authorization） |
|---|---|
| 登录 | `www.accio.com` / `www.accio-ai.com` `/login?return_url=http://127.0.0.1:<端口>/auth/callback-accio&state&code_challenge(S256)&client_id=accio-work` → `POST /api/oauth/token` |
| 续期 | `POST /api/auth/refresh_token {accessToken, refreshToken}`（提前 5 分钟；无 expiresAt 按 1 小时） |
| 资料 | `GET /api/auth/userinfo?accessToken=` |
| 模型 | `POST /api/llm/config {token, supportAutoModel}`，失败回落 `/api/llm/config/v2` |
| 对话 | `POST /api/adk/llm/generateContent?sg_k=md5(request_id)`（Gemini 风格信封 + appKey / utdid 头），ADK SSE 帧转 OpenAI chat.completion(.chunk) |
| 额度 | `GET /api/entitlement/quota`（用量 %）+ `/api/entitlement/currentSubscription`（积分） |
| 签到 | 上游没有签到，插件不提供 checkin，网关显示「该渠道插件没有签到功能」 |

测试：`GW_DATA=$(mktemp -d) NO_PROXY=localhost,127.0.0.1 bun run plugins/accio/test-host.ts`
