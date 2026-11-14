# OfficeAce 果办（服务器版插件）

provider id：`officeace`。逻辑移植自 Agent2Providers `providers/officeace`（AGPL，仅个人使用），JS 重写。

- 登录 ①「华为云网页登录」：云端 state → 浏览器登华为云 → 插件每 2.5 秒向云端轮询授权码（回调落在华为云端，不需要本机端口）
  → STS 换临时 AK/SK（PKCE + ES256 DPoP）→ 补 project_id → client-permission-validate（没开通就 client-subscription 开通一次）→ 网关 Basic 那对。
- 登录 ②「粘贴网关凭据」：baseUrl + modelAppKey / modelAppSecret（或整段 JSON，可附带控制面字段）。只有网关凭据时只能对话，积分 / 签到不可用。
- 对话：上游恒流式（强制 stream + include_usage，max_tokens≥16 追加 1024 推理预算），非流式请求由插件聚合；81113 → 413，限流码 → 429。
- 模型：`{base}/models`，按官方客户端白名单收窄（`-zx` 归并），一个都不中就全列。
- 积分：`GET /v1/subscription`（V11-HMAC-SHA256，挂网关根）。
- 签到：`POST /v1/subscription/bonus/claim`（一次领当天全部奖励：每日签到 + 新人礼），领完重查账本逐活动算到账；按北京自然日记台账。
  控制面凭据临期 / 被判过期时用同一把 DPoP 私钥续期，并把轮换后的 refresh token 写回账号。
- 测试：在 gateway/ 下 `NO_PROXY=localhost,127.0.0.1 bun run plugins/officeace/test-host.ts`。
