# 豆包工作（服务器版插件）

provider id：`doubao-work`（与 magpie-community 的 doubao-work 相同，可直接替换）。

magpie 原版靠 CDP 驱动 豆包工作 / 豆包 桌面客户端，只支持 macOS / Windows，服务器上不能用。
这个插件改走网页接口，只需要 Cookie：

| 功能 | 接口（https://www.doubao.com） |
|---|---|
| 验证登录 / 账号身份 | GET `/passport/account/info/v2/` |
| 模型目录 | POST `/alice/user/launch` → `assistant_bot_id`；POST `/alice/slot/action_bar_v3/brief_list` |
| 对话 | POST `/chat/completion`（SSE：STREAM_MSG_NOTIFY / CHUNK_DELTA / FULL_MSG_NOTIFY / STREAM_CHUNK / SSE_REPLY_END） |
| 签到活动 | POST `/alice/user/launch` → `ug_campaign_info.campaign_group_code`；POST `/alice/ug/campaign/v3/detail/`（组 `pc_incentive_task_mvp_v3`）或 `/alice/ug/campaign/list/` |
| 领取奖励 | POST `/alice/ug/campaign/item/reward/claim/`（body `{task_id}` 或 `{task_id:"", campaign_group_code, campaign_item_code}`） |
| 额度 | POST `/alice/commerce/sale/subscription/overview/`、`/alice/commerce/sale/subscription/entry/config/` |

所有 POST 都带同一组查询参数（aid=1044603、pc_version=2.33.5 …，有设备号时加 `device_id` 和 `fp=verify_<device_id>`），
请求头只要 Cookie / Origin / Referer / UA / `Agw-Js-Conv: str`，**没有签名**。

## 登录要粘贴的东西

1. **Cookie（必填）**：浏览器登录 www.doubao.com → F12 → Network → 刷新 → 任一 www.doubao.com 请求 →
   Request Headers 里 `cookie:` 整段（要有 `sessionid=`）。也接受 Cookie JSON（扩展导出的数组）。
2. **设备号（可选，强烈建议）**：同一面板里一条 `/alice/…` 或 `/samantha/…` 请求的完整 Request URL
   （插件从里面取 `device_id` / `web_id` / `fp` / `pc_version`），或只填 device_id 数字。
   Agent2Providers 实测：只带 Cookie 时对话会被风控要求滑块（error_code 710022004）；带上设备号就正常。

## 签到规则（照搬 checkin.rs）

- 每日任务看 `daily_checkin.checked_in_today`；已签直接返回 `done`。
- 提交前先把「待确认」写进 `<GW_DATA>/doubao-work/checkin-<账号>.json`，再发领取；之后回查 0/2/4 秒（上限 18 秒）。
- 上游回「领取结果确认中」或回查没到账：返回 `inactive` + `until`（10 分钟后），调度器到时只回查、不重复提交；30 分钟 / 4 轮 / 过北京零点后停止。
- 每日签到成功或已签后，再顺手领已完成、待领取的任务 / 里程碑奖励（plugins.json 里 `options: {"claimExtras": false}` 可关闭）。
- 风控滑块 → outcome `captcha`。

## 没做的

- 图片输入（原版会上传 data URL 图片；这里用占位文字代替）、生图。
- 网页扫码登录（服务器没有浏览器窗口）。

来源：Agent2Providers `crates/providers/src/providers/doubaowork/`（其中这些文件标注改编自 EchoBird，MIT）。只做个人使用。
