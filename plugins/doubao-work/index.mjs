// 豆包工作（Doubao Work）的服务器版插件：不需要桌面客户端，也不需要显示器。
//   登录：粘贴浏览器里 www.doubao.com 的 Cookie（可再附设备号 / 一条接口地址）
//   对话：直接调网页接口 /chat/completion（SSE），转成 OpenAI chat/completions
//   签到：每日签到奖励 + 可领取的任务 / 里程碑奖励
//   额度：订阅窗口额度 + 奖励额度
// provider id 与 magpie-community 的 doubao-work 插件相同（doubao-work），可以直接替换它。
// 接口与规则移植自 Agent2Providers 的 doubaowork provider（见 README.md）。
import path from "node:path"
import { DoubaoError, credentialsOf, identify, pairs, parseExtra, setBase, usable } from "./api.mjs"
import { catalog, completions, errorRes, modelTable } from "./chat.mjs"
import { claimExtras, runCheckin, withLock } from "./checkin.mjs"
import { queryUsage } from "./quota.mjs"

const ID = "doubao-work"
const BASE = "https://doubao-work.invalid/v1"

const COOKIE_HELP =
  "Cookie（必填）：电脑浏览器打开 www.doubao.com 并登录 → 按 F12 打开开发者工具 → 「网络 / Network」→ 刷新页面，点任意一条发往 www.doubao.com 的请求 → 「请求标头 / Request Headers」里 cookie: 后面的整段复制过来（要含 sessionid=…）"
const DEVICE_HELP =
  "设备号（可选，强烈建议）：同一个 Network 面板里点一条 www.doubao.com/samantha/… 或 /alice/… 的请求，把整条「请求网址 / Request URL」复制过来（里面带 device_id=…），或只填 device_id 的数字。不填时对话可能被豆包风控要求滑块验证"

function createPlugin(input = {}, options = {}) {
  if (options.base) setBase(options.base)
  const dataDir = path.join(input.directory ?? process.cwd(), "doubao-work")
  const accountKey = () => {
    try {
      return input.magpie?.account?.(ID) ?? ID
    } catch {
      return ID
    }
  }
  const safe = (k) => String(k).replace(/[^A-Za-z0-9_.-]+/g, "_")
  const claimExtrasToo = options.claimExtras !== false

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[ID] ??= { name: "豆包工作", npm: "@ai-sdk/openai-compatible", api: BASE }
      cfg.provider[ID].models ??= {}
    },
    provider: {
      id: ID,
      // 账号自己的在线模型目录（/alice/slot/action_bar_v3/brief_list），5 分钟缓存
      async models(_provider, ctx) {
        const c = credentialsOf(ctx?.auth)
        return modelTable(await catalog(c, accountKey()))
      },
    },
    auth: {
      provider: ID,
      methods: [
        {
          type: "oauth",
          label: "粘贴豆包网页 Cookie（服务器可用）",
          prompts: [
            { key: "cookie", message: COOKIE_HELP, placeholder: "sessionid=…; sessionid_ss=…; …（整段 Cookie，或 Cookie JSON）" },
            { key: "device", message: DEVICE_HELP, placeholder: "https://www.doubao.com/alice/…?device_id=…  或  7xxxxxxxxxxxxxxxxx", required: false },
          ],
          authorize: async (inputs = {}) => {
            let cookie, extra
            try {
              cookie = [...pairs(String(inputs.cookie ?? ""))].map(([n, v]) => `${n}=${v}`).join("; ")
              extra = parseExtra(inputs.device)
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const metadata = { ...extra }
            const c = credentialsOf({ key: cookie, metadata })
            let who
            try {
              who = await identify(c)
            } catch (e) {
              return { type: "failed", error: e?.message ?? String(e) }
            }
            const result = {
              type: "success",
              key: cookie,
              metadata: { ...metadata, userId: who.userId, enterpriseType: who.enterpriseType, name: who.name, ...(who.email ? { email: who.email } : {}) },
              name: who.name,
              accountId: `豆包工作 · ${who.name}`,
            }
            return {
              url: "",
              method: "auto",
              instructions: `已验证 Cookie，账号：${who.name}${c.deviceId ? "" : "（未填设备号，对话可能触发滑块验证）"}`,
              callback: async () => result,
            }
          },
        },
      ],
      loader: async (getAuth) => ({
        baseURL: BASE,
        apiKey: "doubao-cookie",
        async fetch(reqInput, init = {}) {
          const request = reqInput instanceof Request ? new Request(reqInput, init) : null
          const url = new URL(request ? request.url : String(reqInput))
          const method = request ? request.method : init.method ?? "GET"
          if (!url.pathname.endsWith("/chat/completions") || method !== "POST")
            return errorRes(new DoubaoError(404, "豆包工作只提供 chat/completions。", { code: "not_found" }))
          let body
          try {
            body = JSON.parse(request ? await request.text() : typeof init.body === "string" ? init.body : await new Response(init.body).text())
          } catch {
            return errorRes(new DoubaoError(400, "请求不是 JSON。", { code: "invalid_request_error" }))
          }
          try {
            const c = credentialsOf(await getAuth())
            return await completions(c, accountKey(), body, request ? request.signal : init.signal)
          } catch (e) {
            if (e?.name === "AbortError" || e?.name === "TimeoutError") throw e
            return errorRes(e)
          }
        },
      }),

      async usage(getAuth) {
        try {
          const auth = await getAuth()
          const out = await queryUsage(credentialsOf(auth))
          if (auth?.metadata?.name) out.user = auth.metadata.name
          return out
        } catch (e) {
          return { error: e?.message ?? String(e), windows: [] }
        }
      },

      async checkin(getAuth) {
        let c
        try {
          c = credentialsOf(await getAuth())
        } catch (e) {
          return { outcome: "failed", message: e?.message ?? String(e) }
        }
        let r
        try {
          r = await runCheckin(c, path.join(dataDir, `checkin-${safe(accountKey())}.json`))
        } catch (e) {
          return { outcome: e?.code === "risk_verify" ? "captcha" : "failed", message: e?.message ?? String(e) }
        }
        // 每日签到之后顺手领已完成、待领取的任务 / 里程碑奖励（失败不影响签到结果）
        if (claimExtrasToo && (r.outcome === "claimed" || r.outcome === "done")) {
          try {
            const x = await withLock(() => claimExtras(c))
            const ok = x.results.filter((y) => y.ok)
            if (ok.length) {
              const pts = ok.reduce((s, y) => s + (y.points ?? 0), 0)
              r.message = `${r.message}；另领取 ${ok.length} 项任务奖励${pts ? `（${pts} 额度）` : ""}`
            }
            const bad = x.results.filter((y) => !y.ok)
            if (bad.length) r.message = `${r.message}；${bad.length} 项任务奖励未确认：${bad.map((y) => y.title + "：" + y.error).join("；").slice(0, 300)}`
          } catch (e) {
            r.message = `${r.message}；任务奖励查询失败：${e?.message ?? e}`
          }
        }
        return r
      },
    },
  }
}

export default async function DoubaoWorkServerPlugin(input, options) {
  return createPlugin(input, options)
}

export const _internal = { ID, BASE, usable, createPlugin }
