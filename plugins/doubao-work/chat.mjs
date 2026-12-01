// HTTP 对话：移植自 Agent2Providers doubaowork/{catalog,prompt,stream,chat}.rs（只做文本，不传图片）。
// 不需要桌面客户端：直接用 Cookie 调 www.doubao.com/chat/completion（SSE）。
import { createHash, randomUUID } from "node:crypto"
import { DoubaoError, encode, identifier, number, post, restriction, send, upstreamError } from "./api.mjs"

const TTL_MS = 5 * 60 * 1000
const MAX_OUTPUT = 16 * 1024 * 1024
const MAX_EVENT = 2 * 1024 * 1024
const unsupported = (m) => new DoubaoError(400, m, { code: "unsupported_parameter" })
const rid = (p) => `${p}_${randomUUID().replace(/-/g, "")}`

// ---- catalog.rs ------------------------------------------------------------

function modelRow(row, mode) {
  const id = identifier(row?.model_item_key) ?? identifier(row?.item_id)
  if (!id) return null
  const name = typeof row?.name === "string" && row.name.trim() ? row.name : id
  let extra = row?.model_extra_params
  if (typeof extra === "string") {
    try {
      extra = JSON.parse(extra)
    } catch {}
  } else if (!extra || typeof extra !== "object") extra = {}
  let agentMode
  if (mode) {
    agentMode = number(mode?.agent_mode)
    if (agentMode === undefined) return null
  } else agentMode = number(row?.agent_mode) ?? 0
  const modeId = (mode && identifier(mode.mode_id)) ?? identifier(row?.default_mode)
  const modeName = mode && typeof mode.name === "string" && mode.name.trim() ? mode.name : undefined
  let deepThink = number(row?.menu_type) ?? number(row?.item_id) ?? (/^\d+$/.test(id) ? Number(id) : 0)
  if (modeId === "2" && deepThink === 4) deepThink = 3
  // 官方目录给出的思考档位（reasoning_effort_config）与模式默认会话类型
  const rc = row?.reasoning_effort_config
  const reasoningLevels = (Array.isArray(rc?.option_list) ? rc.option_list : []).map((o) => number(o?.level)).filter((l) => l !== undefined && l >= 1 && l <= 65535)
  let reasoningDefault = number(rc?.default_level)
  if (!reasoningLevels.includes(reasoningDefault)) reasoningDefault = undefined
  const conversationMode = mode ? identifier(mode.default_conversation_mode) : undefined
  return { id, name, extra, agentMode, modeId, modeName, deepThink, reasoningLevels, reasoningDefault, conversationMode }
}

function modePermits(row, mode) {
  const modeId = identifier(mode?.mode_id)
  if (!modeId) return false
  const id = identifier(row?.model_item_key) ?? identifier(row?.item_id)
  const convo = row?.conversation_mode_list
  const okConvo = !Array.isArray(convo) || convo.some((v) => identifier(v) === modeId)
  const sm = mode?.support_models
  const okModel = !Array.isArray(sm) || sm.some((v) => (identifier(v?.model_item_key) ?? identifier(v?.item_id) ?? identifier(v)) === id)
  return okConvo && okModel
}

export function directory(value) {
  const contexts = new Map()
  const insert = (m) => {
    const vs = contexts.get(m.id) ?? []
    const i = vs.findIndex((p) => p.modeId === m.modeId && p.agentMode === m.agentMode)
    if (i >= 0) {
      const prev = vs[i]
      if (!m.reasoningLevels.length) {
        m.reasoningLevels = prev.reasoningLevels
        m.reasoningDefault = prev.reasoningDefault
      }
      if (m.conversationMode === undefined) m.conversationMode = prev.conversationMode
      vs[i] = m
    } else vs.push(m)
    contexts.set(m.id, vs)
  }
  const arr = (v) => (Array.isArray(v) ? v : [])
  for (const entry of arr(value?.data?.entry_list)) {
    const conf = entry?.active_switch_conf
    if (conf?.use_menu_conf_v2 !== true) {
      for (const row of arr(conf?.menu_conf?.item_list)) {
        const m = modelRow(row, null)
        if (m) insert(m)
      }
      continue
    }
    const v2 = conf.menu_conf_v2
    const modes = arr(v2?.mode_list?.item_list)
    for (const row of arr(v2?.model_list?.item_list)) {
      const find = (id) => (id ? modes.find((mo) => identifier(mo?.mode_id) === id && modePermits(row, mo)) : undefined)
      const mode =
        find(identifier(row?.default_mode)) ??
        find(identifier(v2?.default_select_mode_map?.new_chat?.mode_id)) ??
        find(identifier(v2?.default_select_mode_map?.office?.mode_id)) ??
        modes.find((mo) => number(mo?.agent_mode) === 2 && modePermits(row, mo)) ??
        modes.find((mo) => modePermits(row, mo))
      if (modes.length && !mode) continue
      const m = modelRow(row, mode ?? null)
      if (m) insert(m)
    }
    // 与客户端一致：模式内的元数据优先于同模式的全局条目
    for (const mode of modes)
      for (const row of arr(mode?.model_list?.item_list)) {
        const m = modelRow(row, mode)
        if (m) insert(m)
      }
  }
  const result = {}
  for (const [id, vs] of [...contexts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const scoped = vs.length > 1
    for (const m of vs) {
      let key = id
      if (scoped) {
        const modeId = m.modeId ?? `agent-${m.agentMode}`
        m.name = `${m.name} · ${m.modeName ?? modeId}`
        key = `${encode(modeId)}::${encode(id)}`
      }
      result[key] = m
    }
  }
  return result
}

const catalogs = new Map() // account key -> {at, fp, bot, models}

export async function catalog(c, account, { force = false } = {}) {
  const fp = createHash("sha256").update(`doubaowork-catalog-v2\0${c.cookieHeader}`).digest("hex")
  const cur = catalogs.get(account)
  if (!force && cur && cur.fp === fp && Date.now() - cur.at < TTL_MS) return cur
  const launch = await post(c, "/alice/user/launch", {})
  const bot = identifier(launch?.data?.assistant_bot_id) ?? identifier(launch?.assistant_bot_id)
  if (!bot) throw new DoubaoError(502, "豆包工作未返回助手 ID")
  const value = await post(c, "/alice/slot/action_bar_v3/brief_list", { language_code: "zh", bot_id: bot })
  const models = directory(value)
  if (!Object.keys(models).length) {
    if (cur) return cur
    throw new DoubaoError(502, "豆包工作返回的模型目录为空或格式已变化")
  }
  const next = { at: Date.now(), fp, bot, models }
  if (catalogs.size > 256) catalogs.clear()
  catalogs.set(account, next)
  return next
}

export function resolveModel(cat, name) {
  if (cat.models[name]) return cat.models[name]
  const same = Object.values(cat.models).filter((m) => m.name === name)
  if (same.length === 1) return same[0]
  throw new DoubaoError(400, "该模型不在当前豆包工作账号的在线目录中，请刷新模型或检查模型映射", { code: "model_not_found" })
}

// ---- prompt.rs -------------------------------------------------------------

export class ToolBridge {
  constructor(body) {
    const rows = body?.tools == null ? [] : body.tools
    if (!Array.isArray(rows)) throw unsupported("tools 必须是数组")
    this.names = new Set()
    for (const row of rows) {
      const n = row?.function?.name
      if (typeof n !== "string" || !n) throw unsupported("工具缺少 function.name")
      if (row.type !== "function" || this.names.has(n)) throw unsupported("豆包工作只接受名称唯一的 function 工具")
      this.names.add(n)
    }
    const choice = body?.tool_choice
    this.forced = false
    if (choice == null || choice === "auto") {
    } else if (choice === "none") this.names.clear()
    else if (choice === "required" && this.names.size) this.forced = true
    else if (choice && typeof choice === "object") {
      const n = choice?.function?.name ?? ""
      if (choice.type !== "function" || !this.names.has(n)) throw unsupported("tool_choice 必须选择已声明的工具")
      this.names = new Set([n])
      this.forced = true
    } else throw unsupported("无效的 tool_choice")
    this.marker = rid("agent2api_tools")
    this.parallel = body?.parallel_tool_calls !== false
    this.declarations = rows
  }
  active() {
    return this.names.size > 0
  }
  instruction() {
    if (!this.names.size) return ""
    return `The following JSON conversation contains the complete client history, including tool call IDs and tool results. Follow its system/developer instructions. Client-side tools are available; do not run substitute desktop tools. To request tools, return ONLY a JSON object with key ${JSON.stringify(this.marker)} and an array of objects {"name":"declared name","arguments":{...}}. Allowed names: ${JSON.stringify([...this.names].sort())}. Tool definitions: ${JSON.stringify(this.declarations)}. A tool result is provided in the next request. Otherwise return your answer as text. Tool use is ${this.forced ? "required" : "optional"}. Parallel tool use is ${this.parallel}.\n`
  }
  message(text) {
    let parsed
    try {
      parsed = JSON.parse(text.trim())
    } catch {}
    const calls = parsed && typeof parsed === "object" ? parsed[this.marker] : undefined
    if (calls === undefined && text.includes(this.marker)) throw new DoubaoError(502, "豆包工作返回了不完整的工具调用")
    if (calls !== undefined) {
      if (!Array.isArray(calls) || !calls.length) throw new DoubaoError(502, "豆包工作返回的工具调用格式无效")
      if (!this.parallel && calls.length > 1) throw new DoubaoError(502, "豆包工作未遵守 parallel_tool_calls=false")
      const out = calls.map((call) => {
        const n = typeof call?.name === "string" ? call.name : ""
        if (!this.names.has(n) || !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments))
          throw new DoubaoError(502, "豆包工作返回未声明的工具或无效参数")
        return { id: rid("call"), type: "function", function: { name: n, arguments: JSON.stringify(call.arguments) } }
      })
      return { role: "assistant", content: null, tool_calls: out }
    }
    if (this.forced) throw new DoubaoError(502, "豆包工作未按要求调用工具")
    return { role: "assistant", content: text }
  }
}

export function content(body, bridge) {
  const rf = body?.response_format
  if (rf && typeof rf === "object" && rf.type !== "text") throw unsupported("豆包工作暂不支持强制结构化输出")
  if (!Array.isArray(body?.messages) || !body.messages.length) throw unsupported("messages 必须包含消息")
  const history = JSON.parse(JSON.stringify(body.messages))
  let images = 0
  for (const m of history) {
    if (!["system", "developer", "user", "assistant", "tool"].includes(m?.role)) throw unsupported("豆包工作不支持该消息角色")
    if (Array.isArray(m.content)) {
      m.content = m.content.map((part) => {
        if (part?.type === "text" && typeof part.text === "string") return part
        if (part?.type === "image_url") {
          // 原版会把 data URL 图片上传到豆包；这里只做文本，图片用占位文字代替
          images++
          return { type: "text", text: `[Attached image ${images} omitted: this gateway sends text only]` }
        }
        if (typeof part?.text === "string") return { type: "text", text: part.text }
        throw unsupported("豆包工作不支持该消息内容块")
      })
    } else if (typeof m.content !== "string" && m.content != null) throw unsupported("豆包工作消息内容格式无效")
  }
  return bridge.instruction() + JSON.stringify(history)
}

const textBlock = (text) => ({
  block_type: 10000,
  content: { text_block: { text, icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" },
  block_id: randomUUID(),
  parent_id: "",
  meta_info: [],
  append_fields: [],
})

export function payload(bot, model, prompt, body) {
  const deepThink = model.agentMode !== 0 && String(model.id).startsWith("person-") && model.deepThink === 0 ? 10001 : model.deepThink
  const levels = model.reasoningLevels ?? []
  const id = randomUUID()
  const now = Date.now()
  const digits = randomUUID()
    .replace(/-/g, "")
    .split("")
    .map((h) => String(parseInt(h, 16) % 10))
    .slice(0, 16)
    .join("")
  const result = {
    client_meta: { local_conversation_id: `local_${digits}`, conversation_id: "", bot_id: bot, last_section_id: "", last_message_index: null },
    messages: [{ local_message_id: id, content_block: [textBlock(prompt)], message_status: 0 }],
    option: {
      create_time_ms: now,
      need_create_conversation: true,
      conversation_init_option: { need_ack_conversation: true },
      need_deep_think: deepThink,
      is_audio: false,
      answer_with_suggest: false,
      tts_switch: false,
      is_regen: false,
      is_replace: false,
      unique_key: randomUUID(),
      start_seq: 0,
      sse_recv_event_options: { support_chunk_delta: true },
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(now / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0,
    },
    user_context: [],
    ext: { use_deep_think: String(deepThink), sub_conv_firstmet_type: "1", commerce_credit_config_enable: "0" },
  }
  if (model.agentMode !== 0 || model.modeId !== undefined) {
    const map = { low: 3, medium: levels.includes(8) && !levels.includes(4) ? 8 : 4, high: 5, xhigh: 6, max: 7 }
    const re = body?.reasoning_effort
    let effort = model.reasoningDefault
    if (re != null) {
      effort = map[re]
      if (effort === undefined) throw unsupported("豆包工作不支持该思考档位")
    }
    if (effort !== undefined && levels.length && !levels.includes(effort)) throw unsupported("此豆包模型的官方目录不支持所选思考档位")
    const task = {
      action: 0,
      thread_local_message_id: [id],
      client_option: { enable_sandbox: false, os: "windows", shared_folder_path: [] },
      runtime_type: 2,
      agent_task_param: { runtime_type: 2 },
      agent_task_param_change: { runtime_changed: true, device_changed: false, sandbox_auth_type_changed: false },
      need_modify_conversation: false,
      task_input_json: '{"project_context":{}}',
    }
    result.option.agent_mode = model.agentMode
    result.option.model_config = { model_item_key: model.id, model_extra_params: model.extra }
    result.option.aggregate_params = { mode_id: model.modeId ?? "3", model_item_key: model.id, agent_mode: String(model.agentMode) }
    if (model.conversationMode !== undefined) result.option.aggregate_params.conversation_mode = model.conversationMode
    if (typeof model.extra?.provider_id === "string") result.option.aggregate_params.provider_id = model.extra.provider_id
    if (effort !== undefined) {
      result.option.model_config.reasoning_effort = effort
      result.option.aggregate_params.reasoning_effort = String(effort)
    }
    result.ext.agent_mode = String(model.agentMode)
    if (model.agentMode === 1 || model.agentMode === 2) {
      result.option.general_task_param = task
      result.ext.general_task_param = JSON.stringify(task)
      result.ext.is_finish = "1"
    }
  } else if (body?.reasoning_effort != null) throw unsupported("此豆包模式没有思考档位选择器")
  result.ext.conversation_init_option = JSON.stringify(result.option.conversation_init_option)
  return result
}

// ---- stream.rs（不含图片块） ------------------------------------------------

export class Decoder {
  constructor() {
    this.text = ""
    this.reasoning = ""
    this.reasoningBlocks = new Set()
    this.blocks = new Map()
    this.done = false
    this.received = 0
    this.restriction = undefined // 本轮官方商业限制（订阅专属 / 模型受限）
    this.activeBlock = undefined
    this.chunkChannel = new Set()
  }
  #blocks(list, append) {
    const out = []
    for (const b of Array.isArray(list) ? list : []) {
      const kind = number(b?.block_type)
      if (kind === 10040) {
        // 思考块：整块算推理内容
        const id = identifier(b?.block_id) ?? "default"
        this.reasoningBlocks.add(id)
        if (append) this.activeBlock = id
        const tk = b?.content?.thinking_block
        const t = typeof tk?.text === "string" ? tk.text : typeof tk?.content === "string" ? tk.content : undefined
        if (t !== undefined) out.push(...this.#blocks([{ block_id: id, block_type: 10000, content: { text_block: { text: t } } }], append))
        continue
      }
      if (kind !== 10000) continue
      const tb = b?.content?.text_block
      const t = tb?.text
      if (typeof t !== "string") continue
      const id = identifier(b?.block_id)
      const icons = ["icon_url", "icon_url_dark"]
      const tagged = icons.some((k) => typeof tb?.[k] === "string" && tb[k].toLowerCase().includes("deep_think"))
      if (id) {
        if (tagged) this.reasoningBlocks.add(id)
        else if (icons.some((k) => tb && k in tb)) this.reasoningBlocks.delete(id)
      }
      const reasoning = tagged || (id && this.reasoningBlocks.has(id))
      const bid = id ?? "default"
      if (append) this.activeBlock = bid
      const key = `${reasoning ? "reasoning" : "text"}:${bid}`
      const prior = this.blocks.get(key) ?? ""
      let delta
      if (append) {
        this.blocks.set(key, prior + t)
        delta = t
      } else if (t.startsWith(prior)) {
        delta = t.slice(prior.length)
        this.blocks.set(key, t)
      } else if (!prior) {
        this.blocks.set(key, t)
        delta = t
      } else throw new DoubaoError(502, "豆包工作替换了已发送的回答，无法安全继续流式响应")
      if (!delta) continue
      if (reasoning) {
        this.reasoning += delta
        out.push({ reasoning: delta })
      } else {
        this.text += delta
        out.push({ text: delta })
      }
      if (this.text.length > MAX_OUTPUT || this.reasoning.length > MAX_OUTPUT) throw new DoubaoError(502, "豆包工作输出超过大小限制")
    }
    return out
  }
  frame(event, raw) {
    this.received += raw.length
    if (this.received > MAX_OUTPUT * 4) throw new DoubaoError(502, "豆包工作流式响应过大")
    let v
    try {
      v = JSON.parse(raw)
    } catch {
      throw new DoubaoError(502, "豆包工作流式事件格式无效")
    }
    if (
      event.includes("ERR") ||
      event === "gateway-error" ||
      event === "error" ||
      (v?.error != null && v.error !== false) ||
      (number(v?.code) !== undefined && number(v.code) !== 0) ||
      (number(v?.error_code) !== undefined && number(v.error_code) !== 0)
    )
      throw upstreamError(200, v)
    for (const ext of [v?.ext, v?.message?.ext, v?.content?.ext]) {
      const r = ext ? restriction(ext) : undefined
      if (r && !this.restriction) this.restriction = r
    }
    for (const p of Array.isArray(v?.patch_op) ? v.patch_op : []) {
      if (number(p?.patch_object) !== 50) continue
      const r = restriction(p?.patch_value?.ext)
      if (r && !this.restriction) this.restriction = r
    }
    if (this.done) return []
    switch (event) {
      case "SSE_REPLY_END":
        // 只有 end_type=3 才是整轮结束；其他 end_type 是阶段结束
        if (number(v?.end_type) === 3) this.done = true
        this.sawEnd = true
        return []
      case "STREAM_MSG_NOTIFY":
        return this.#blocks(v?.content?.content_block, true)
      case "CHUNK_DELTA": {
        if (typeof v?.text !== "string") return []
        const id = identifier(v?.block_id) ?? this.activeBlock
        if (!id) throw new DoubaoError(502, "豆包工作紧凑文本增量缺少已确认的所属内容块")
        if (this.chunkChannel.has(id)) return [] // 同一块已经由 STREAM_CHUNK 下发，避免重复
        return this.#blocks([{ block_id: id, block_type: 10000, content: { text_block: { text: v.text } } }], true)
      }
      case "ASYNC_CHUNK_SNAPSHOT":
        return this.#blocks(v?.message?.content_block, false)
      case "FULL_MSG_NOTIFY":
        return number(v?.message?.user_type) === 2 ? this.#blocks(v?.message?.content_block, false) : []
      case "STREAM_CHUNK": {
        const out = []
        for (const p of Array.isArray(v?.patch_op) ? v.patch_op : []) {
          if (number(p?.patch_object) !== 1) continue
          for (const b of Array.isArray(p?.patch_value?.content_block) ? p.patch_value.content_block : []) {
            const t = b?.content?.text_block?.text ?? b?.content?.thinking_block?.text ?? b?.content?.thinking_block?.content
            const bid = identifier(b?.block_id)
            if (typeof t === "string" && t && bid) this.chunkChannel.add(bid)
          }
          out.push(...this.#blocks(p?.patch_value?.content_block, number(p?.patch_type) === 1))
        }
        return out
      }
      default:
        return []
    }
  }
}

// SSE 帧解析 -> 产出 delta
export async function* deltas(res, { idleMs = 180000, decoder } = {}) {
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  const d = decoder ?? new Decoder()
  let buf = ""
  try {
    for (;;) {
      let timer
      const r = await Promise.race([
        reader.read(),
        new Promise((_, no) => (timer = setTimeout(() => no(new DoubaoError(504, "豆包工作流式响应空闲超时")), idleMs))),
      ]).finally(() => clearTimeout(timer))
      if (r.done) {
        buf += dec.decode()
      } else buf += dec.decode(r.value, { stream: true })
      for (;;) {
        const a = buf.indexOf("\n\n")
        const b = buf.indexOf("\r\n\r\n")
        const cand = [a >= 0 ? [a, 2] : null, b >= 0 ? [b, 4] : null].filter(Boolean).sort((x, y) => x[0] - y[0])[0]
        if (!cand) break
        const [at, len] = cand
        if (at > MAX_EVENT) throw new DoubaoError(502, "豆包工作流式事件过大")
        const block = buf.slice(0, at)
        buf = buf.slice(at + len)
        let event = ""
        const data = []
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trimStart()
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
        }
        if (!data.length) continue
        for (const x of d.frame(event, data.join("\n"))) yield x
        if (d.done) return d
      }
      if (buf.length > MAX_EVENT) throw new DoubaoError(502, "豆包工作流式事件过大")
      // 兜底：上游没发 end_type=3 但已有 SSE_REPLY_END 且连接正常关闭，按结束处理
      if (r.done && d.sawEnd) return d
      if (r.done) throw new DoubaoError(502, "豆包工作响应在 SSE_REPLY_END 之前中断")
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

// ---- chat.rs：OpenAI chat/completions -> 豆包 -> OpenAI ---------------------

const jsonRes = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
export const errorRes = (e) =>
  jsonRes(e?.status && e.status >= 400 ? e.status : 502, {
    error: { message: e?.message ?? String(e), type: e?.code ?? "doubao_error", code: e?.code ?? null, status: e?.status ?? 502, upstream_code: e?.upstreamCode ?? null },
  })
const est = (s) => Math.ceil(String(s ?? "").length / 3)

export async function completions(c, account, body, signal) {
  const wire = String(body?.model ?? "").replace(/^doubao-work\//, "")
  const bridge = new ToolBridge(body)
  const prompt = content(body, bridge)
  const cat = await catalog(c, account)
  const model = resolveModel(cat, wire)
  const pl = payload(cat.bot, model, prompt, body)
  const res = await send(c, "/chat/completion", pl, { signal: signal ?? AbortSignal.timeout(15 * 60 * 1000) })
  const ct = res.headers.get("content-type") ?? ""
  if (res.status < 200 || res.status >= 300 || !ct.startsWith("text/event-stream")) {
    let v = null
    try {
      v = await res.json()
    } catch {}
    throw upstreamError(res.status, v)
  }
  const id = rid("chatcmpl")
  const created = Math.floor(Date.now() / 1000)
  const usage = (text, reasoning) => {
    const p = est(prompt)
    const cpl = est(text) + est(reasoning)
    return { prompt_tokens: p, completion_tokens: cpl, total_tokens: p + cpl }
  }
  const chunk = (delta, finish, extra = {}) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`

  // 有工具时要读完整段才能判断是不是工具调用；不流式时同样读完
  const decoder = new Decoder()
  if (bridge.active() || !body.stream) {
    let text = ""
    let reasoning = ""
    for await (const x of deltas(res, { decoder })) {
      if (x.text) text += x.text
      if (x.reasoning) reasoning += x.reasoning
    }
    if (decoder.restriction) throw decoder.restriction
    if (!text && !reasoning) throw new DoubaoError(502, "豆包工作没有返回回答")
    const message = bridge.active() ? bridge.message(text) : { role: "assistant", content: text }
    if (reasoning) message.reasoning_content = reasoning
    const reason = Array.isArray(message.tool_calls) ? "tool_calls" : "stop"
    if (!body.stream)
      return jsonRes(200, { id, object: "chat.completion", created, model: body.model, choices: [{ index: 0, message, finish_reason: reason }], usage: usage(text, reasoning) })
    if (message.tool_calls) message.tool_calls.forEach((t, i) => (t.index = i))
    const s = chunk(message, null) + chunk({}, reason, { usage: usage(text, reasoning) }) + "data: [DONE]\n\n"
    return new Response(s, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
  }

  // 纯文本流式：先拿到第一段再回 200，这样上游一开始就报错时网关还能换账号重试
  const it = deltas(res, { decoder })
  const first = await it.next()
  if (decoder.restriction) throw decoder.restriction
  const enc = new TextEncoder()
  let text = ""
  let reasoning = ""
  const stream = new ReadableStream({
    async start(ctl) {
      const emit = (x) => {
        if (decoder.restriction) throw decoder.restriction
        if (x.text) {
          text += x.text
          ctl.enqueue(enc.encode(chunk({ role: "assistant", content: x.text }, null)))
        }
        if (x.reasoning) {
          reasoning += x.reasoning
          ctl.enqueue(enc.encode(chunk({ reasoning_content: x.reasoning }, null)))
        }
      }
      try {
        if (!first.done) emit(first.value)
        if (!first.done) for await (const x of it) emit(x)
        if (decoder.restriction) throw decoder.restriction
        if (!text && !reasoning) throw new DoubaoError(502, "豆包工作完成响应但没有回答正文")
        ctl.enqueue(enc.encode(chunk({}, "stop", { usage: usage(text, reasoning) })))
        ctl.enqueue(enc.encode("data: [DONE]\n\n"))
      } catch (e) {
        ctl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: e?.message ?? String(e), type: e?.code ?? "doubao_error" } })}\n\n`))
      }
      ctl.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
}

// 网关 provider.models 用的模型表
export function modelTable(cat) {
  const out = {}
  for (const [k, m] of Object.entries(cat.models)) {
    const ctx = Number(m.extra?.context_window ?? m.extra?.max_input_tokens ?? m.extra?.total_window_size) || 256000
    out[k] = {
      name: m.name,
      limit: { context: ctx, output: 32768 },
      tool_call: true,
      reasoning: m.deepThink !== 0 || m.modeId !== undefined,
      ...(m.reasoningLevels?.length
        ? { reasoningEffortLevels: m.reasoningLevels.map((l) => ({ 3: "low", 4: "medium", 8: "medium", 5: "high", 6: "xhigh", 7: "max" })[l]).filter(Boolean) }
        : {}),
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
    }
  }
  return out
}
