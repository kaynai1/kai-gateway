# kai-gateway

自用 OpenAI 兼容网关：加载 magpie-community/plugins 的渠道插件，在后台登录自己的账号，每日自动签到，对外一个 `/v1`。

## 运行
```bash
curl -fsSL https://bun.sh/install | bash
git clone --depth 1 https://github.com/magpie-community/plugins.git ../ref/plugins
export GW_ADMIN_PASSWORD='后台密码' GW_CRON_TOKEN='随机串' GW_DATA=/data/gateway PORT=8080
bun run src/server.ts
```
打开 `/admin` 登录后台 → 给渠道“添加账号” → 新建下游密钥。

## 接口
- `GET /v1/models`
- `POST /v1/chat/completions`（openai-compatible 直通；anthropic 协议的模型自动转换）
- `POST /v1/messages`、`POST /v1/responses`（对应协议的模型直通）
- `GET /cron/checkin`（带 `x-cron-token`，外部定时触发签到）
- 模型名：`渠道/模型`，如 `opencode-zen-free/big-pickle`

## 环境变量
| 变量 | 说明 |
|---|---|
| GW_ADMIN_PASSWORD | 后台密码（必填） |
| GW_API_KEY | 可选，额外一把下游密钥 |
| GW_CRON_TOKEN | 外部定时签到的口令 |
| GW_DATA | 数据目录，InstaBox 上放 /data 下 |
| PORT | 默认 8080 |

## 渠道（plugins.json）
zen-free、workbuddy、loomy、inkstone（书生·端砚）、qoder-cn、trae-cn、zcode

## InstaBox 免费版
空闲 30 分钟会暂停，暂停时不跑定时器；公网端口有请求会唤醒。所以用 `deploy/cf-cron-worker.js` 每天定时打一次 `/cron/checkin`。

## 说明
- 仅供个人用自己的账号学习研究。各渠道服务条款可能禁止自动化或转发调用，风险自负。
- 渠道插件来自 [magpie-community/plugins](https://github.com/magpie-community/plugins)（MIT）。
- `plugins/` 中部分渠道（kuku、lobsterai、accio、officeace、doubao-work、modelscope、quwork 等）参考 [Agent2Providers](https://github.com/ProvidersPlugin/Agent2Providers) 的 Rust 实现用 TypeScript 重写；令牌续期、额度用完暂停派单等通用能力参考 magpie 插件宿主约定与 [Agent2API](https://github.com/aimod-cc/Agent2API)，因此本项目以 AGPL-3.0 发布。
- 可选环境变量：`GW_WORKER_URL`（Cloudflare Worker 地址）、`GW_DOMAINS`（逗号分隔的对外域名，第一个为主域名）。

## 许可
AGPL-3.0
