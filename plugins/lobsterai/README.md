# 有道龙虾 LobsterAI（网关插件）

provider id：`lobsterai`。逻辑移植自 Agent2Providers `providers/lobsterai`（AGPL，仅个人使用，JS 重写）。

| 功能 | 接口（https://lobsterai-server.youdao.com） |
|---|---|
| 登录 | 门户 `lobsterai.youdao.com/portal#/login?source=electron&redirect_uri=http://127.0.0.1:<端口>/auth/callback&state=…` → `POST /api/auth/exchange`（不带 Authorization） |
| 续期 | `POST /api/auth/refresh`：firstKeyfrom / latestKeyfrom / version / uuid / userId + refreshToken；keyfrom 与 uuid 永不改写 |
| 版本 | `api-overmind.youdao.com/.../lobsterai/prod/update` 的 `data.value.version`，12 小时缓存，兜底 2026.9.4 |
| 模型 | `GET /api/models/available?<keyfrom 查询串>`（带 X-LobsterAI-Client-Capabilities） |
| 对话 | `POST /api/proxy/v1/chat/completions`（只收 SSE；developer→system、删空 tool_choice、删 prompt_cache_key、别名解析；客户端要非流式时插件聚合） |
| 积分 | `GET /api/user/profile-summary` |
| 签到 | `GET /api/client-activities/slot` → `GET /{code}/context?configRevision=` → `POST /{code}/actions/check_in`（uuid4 幂等键） |

登录方式：
1. 网页登录：打开链接用手机号 / 微信登录，浏览器跳到打不开的 `http://127.0.0.1:…/auth/callback?code=…` 时把整段地址粘贴回网关。
2. 导入已有凭据 JSON（需含 accessToken；要续期还需 refreshToken、uuid、firstKeyfrom、latestKeyfrom）。

测试：`GW_DATA=$(mktemp -d) NO_PROXY=localhost,127.0.0.1 bun run plugins/lobsterai/test-host.ts`
