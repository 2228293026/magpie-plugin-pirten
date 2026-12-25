// magpie / OpenCode provider plugin: Pirten (free.pirten.com)
//
// 默认在原会话中回放消息和工具记录，仅在 Codex 请求压缩时生成本地摘要。

import { BASE_URL, fetchModelRows, modelCatalog, pirtenHeaders } from "./opencode-config.mjs"
import { compactionResponse, expandMagpieSummary, isCompactionRequest } from "./compaction.mjs"
import { responsesSocket } from "./responses-websocket.mjs"

// Pirten provider plugin.
const PROVIDER = "pirten"
const SUSPENSION_COOLDOWN_MS = 2 * 60 * 1000

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// 把 Responses 请求体（已解析的对象）改写成网关能接受的形式，原地修改。
function normalizeResponsesObject(body) {
  // 网关没有 store 链，previous_response_id 一律被拒。
  if ("previous_response_id" in body) delete body.previous_response_id
  body.store = false

  if (Array.isArray(body.input)) {
    const kept = []
    const systemParts = []
    for (const item of body.input) {
      const role = item && typeof item === "object" ? item.role : undefined
      if (role === "system" || role === "developer") {
        const t = itemText(item)
        if (t) systemParts.push(t)
        continue
      }
      kept.push(item)
    }
    if (systemParts.length) {
      if (kept.length) {
        body.input = kept
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
      } else {
        // 网关要求 input 里至少有 user 内容；只有 system 时降级成一条 user 消息。
        body.input = [{ role: "user", content: [{ type: "input_text", text: systemParts.join("\n\n") }] }]
        delete body.instructions
      }
    }
  }

  return body
}

// 把 Responses 请求体文本改写成网关能接受的形式。
function normalizeResponsesBody(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object") return text

  // 只有 Responses 形态（带 input 字段）才做下面这些改写；chat completions 原样放行。
  if (!("input" in body)) return text
  return JSON.stringify(normalizeResponsesObject(body))
}

// ── 轮次上限 ────────────────────────────────────────────────────────────────
//
// 历史轮数可从请求体中的连续模型输出块计算。累计调用上限由 Pirten
// 按会话统计，达到上限时将原错误交回宿主。
//
// 折叠按固定步长分段（epoch）：同一段内后续请求的折叠前缀完全一致，
// 上游 Prompt Cache 仍能命中。

const TURN_GUARD_DEFAULTS = {
  enabled: true,
  onLimit: "preserve", // "preserve" | "fold" | "compact"
  digest: "summary", // "summary" | "lossless"
  mode: "checkpoint", // "checkpoint" | "handoff"
  maxTurns: 85,
  keepRecentTurns: 30, // handoff 模式下默认 12（见 resolveTurnGuard）
  emergencyKeepTurns: 12,
  maxDigestChars: 18000,
  rotateCacheKey: false,
  log: false,
}

// 网关"轮数已满"的报错文案（触发紧急折叠后重试一次）。
// 只认"已回复 N 轮"或"轮数 + 上限/限制"这类措辞，避免把无关的 400
// （比如提到"第 3 轮"的参数错误）误判成超限而白白折叠一次上下文。
const TURN_LIMIT_RE = /已回复\s*\d+\s*轮|\d+\s*轮.{0,8}(上限|限制)|轮.{0,6}(上限|限制)|turn[\s_-]?limit|too many turns/i
const SESSION_LIMIT_RE = /(?:本|当前|单个?)会话(?:的)?累计调用(?:次数)?已(?:达到?|超过)\d+次(?:调用)?上限/

function errorMessage(text) {
  try {
    const payload = JSON.parse(text)
    const message = payload?.error?.message ?? payload?.message
    if (typeof message === "string") return message
  } catch {
    // 上游也可能直接返回文本。
  }
  return text
}

async function readTurnLimit(response) {
  if (response.status !== 400) return null
  const text = await response.clone().text()
  const message = errorMessage(text)
  if (SESSION_LIMIT_RE.test(message.replace(/\s/g, ""))) return null
  return TURN_LIMIT_RE.test(message) || TURN_LIMIT_RE.test(text) ? text : null
}

// onLimit: "compact" 时把网关的"轮数已满"交回宿主，伪装成上下文溢出：
// omp 的 isContextOverflow 命中后会自动压缩会话并重试这一轮。
// 措辞取 omp 文档里出现过的溢出样本（`context_length_exceeded`、
// `reduce the length of the messages`）；宿主的完整匹配表不在文档里，
// 认不出来时用户只会看到这条 400，不会破坏任何状态。
function contextOverflowResponse(gatewayText) {
  const message =
    `context_length_exceeded: 会话模型回复轮数已达网关上限，需要压缩上下文后重试。` +
    `reduce the length of the messages and try again.（网关原文：${String(gatewayText).slice(0, 300)}）`
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "context_length_exceeded", message } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  })
}

// Responses 里属于"模型输出"的 item 类型：一段连续的这种 item 记作一轮。
const MODEL_ITEM_TYPES = new Set([
  "reasoning",
  "function_call",
  "custom_tool_call",
  "web_search_call",
  "tool_search_call",
  "local_shell_call",
  "image_generation_call",
  "mcp_call",
  "computer_call",
  "code_interpreter_call",
  "file_search_call",
])

const CALL_ITEM_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "tool_search_call",
  "local_shell_call",
  "mcp_call",
  "computer_call",
])

const OUTPUT_ITEM_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
  "local_shell_call_output",
  "mcp_call_output",
  "computer_call_output",
])

const PATH_KEYS = new Set(["path", "file_path", "filePath", "filename", "file", "target_file"])

function clampInt(value, fallback, min, max) {
  const n = typeof value === "number" ? Math.trunc(value) : parseInt(String(value ?? ""), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

// options.turnGuard：false 关闭；对象则按字段覆盖默认值。
function resolveTurnGuard(option) {
  if (option === false) return { ...TURN_GUARD_DEFAULTS, enabled: false }
  const src = option && typeof option === "object" ? option : {}
  const mode = src.mode === "handoff" ? "handoff" : "checkpoint"
  const maxTurns = clampInt(src.maxTurns, TURN_GUARD_DEFAULTS.maxTurns, 20, 98)
  const rawKeep = mode === "handoff" ? (src.handoffKeepTurns ?? src.keepRecentTurns) : src.keepRecentTurns
  return {
    enabled: src.enabled !== false,
    // 仅在显式选择历史折叠或宿主压缩时处理历史轮数超限。
    onLimit: ["fold", "compact"].includes(src.onLimit) ? src.onLimit : TURN_GUARD_DEFAULTS.onLimit,
    // "summary"：折叠段写成启发式摘要（省 token，有损）；"lossless"：原文 JSON 打包成一条
    // user 消息（不丢信息，不省 token）。
    digest: src.digest === "lossless" ? "lossless" : "summary",
    mode,
    maxTurns,
    keepRecentTurns: clampInt(rawKeep, mode === "handoff" ? 12 : 30, 4, Math.max(4, maxTurns - 5)),
    emergencyKeepTurns: clampInt(src.emergencyKeepTurns, TURN_GUARD_DEFAULTS.emergencyKeepTurns, 2, 60),
    maxDigestChars: clampInt(src.maxDigestChars, TURN_GUARD_DEFAULTS.maxDigestChars, 2000, 60000),
    rotateCacheKey: src.rotateCacheKey === true,
    log: src.log === true,
  }
}

function isResponsesModelItem(item) {
  if (!item || typeof item !== "object") return false
  if (MODEL_ITEM_TYPES.has(item.type)) return true
  return (item.type === "message" || item.type === undefined) && item.role === "assistant"
}

function isResponsesCallItem(item) {
  return Boolean(item && typeof item === "object" && CALL_ITEM_TYPES.has(item.type))
}

function isResponsesOutputItem(item) {
  return Boolean(item && typeof item === "object" && OUTPUT_ITEM_TYPES.has(item.type))
}

function isChatModelMessage(msg) {
  return Boolean(msg && msg.role === "assistant")
}

function isChatOutputMessage(msg) {
  return Boolean(msg && (msg.role === "tool" || msg.role === "function"))
}

function isResponsesMessage(item, role) {
  if (!item || typeof item !== "object") return false
  return (item.type === "message" || item.type === undefined) && item.role === role
}

// 工具调用的参数：Responses 用 arguments，自定义工具用 input，两种都收。
function responsesCallArgs(item) {
  if (typeof item.arguments === "string") return item.arguments
  if (typeof item.input === "string") return item.input
  return ""
}

// chat 的工具调用参数：标准形态在 function.arguments，个别客户端放在顶层。
function chatCallArgs(call) {
  if (typeof call.function?.arguments === "string") return call.function.arguments
  if (typeof call.arguments === "string") return call.arguments
  return ""
}

// 把 item 序列切成"轮"：一段连续模型项 + 紧随其后的工具输出算一轮。
// 返回每轮的边界与第一个模型项下标（它之前的内容是初始任务，必须原样保留）。
function segmentTurns(items, isModel, isOutput) {
  const turns = []
  let firstModelIdx = -1
  let i = 0
  while (i < items.length) {
    if (!isModel(items[i])) {
      i++
      continue
    }
    if (firstModelIdx < 0) firstModelIdx = i
    const modelStart = i
    while (i < items.length && isModel(items[i])) i++
    const modelEnd = i - 1
    let afterToolsEnd = modelEnd
    let j = i
    while (j < items.length && !isModel(items[j])) {
      if (isOutput(items[j])) afterToolsEnd = j
      j++
    }
    turns.push({ modelStart, modelEnd, afterToolsEnd })
    i = j
  }
  return { turns, firstModelIdx }
}

// 折叠多少轮。emergency：网关已经报轮数已满，只保留最近 emergencyKeepTurns 轮。
function cutPlan(totalTurns, opts, emergency) {
  if (emergency) {
    if (totalTurns <= opts.emergencyKeepTurns) return null
    return { cutTurns: totalTurns - opts.emergencyKeepTurns, epoch: 0 }
  }
  if (totalTurns <= opts.maxTurns) return null
  const stride = Math.max(5, opts.maxTurns - opts.keepRecentTurns)
  const epoch = Math.ceil((totalTurns - opts.maxTurns) / stride)
  return { cutTurns: Math.max(1, Math.min(totalTurns - 1, epoch * stride)), epoch }
}

function clipText(text, max) {
  if (typeof text !== "string") return ""
  if (text.startsWith("data:image/") || text.startsWith("data:application/")) return "[binary-data]"
  // 宿主注入的环境/提醒块对续跑没用，折进摘要只会占位置。
  const out = text
    .replace(/<(system-reminder|environment_context|codex_apps_client_time_context)>[\s\S]*?<\/\1>/g, "")
    .trim()
  if (!out) return ""
  if (max && out.length > max) {
    const head = Math.floor(max * 0.7)
    const tail = Math.max(60, max - head - 20)
    return `${out.slice(0, head)} …[略]… ${out.slice(out.length - tail)}`
  }
  return out
}

function partsText(content, max) {
  if (typeof content === "string") return clipText(content, max)
  if (!Array.isArray(content)) return ""
  const chunks = []
  let images = 0
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "input_image" || part.type === "image" || part.type === "image_url") {
      images++
      continue
    }
    if (typeof part.text === "string" && !part.thought) {
      const t = clipText(part.text, max)
      if (t) chunks.push(t)
    }
  }
  if (images) chunks.push(`[附带 ${images} 张图片]`)
  return clipText(chunks.join("\n"), max)
}

function summarizeToolOutput(output) {
  let text = ""
  if (typeof output === "string") text = output
  else if (Array.isArray(output)) text = partsText(output, 0)
  else if (output && typeof output === "object" && typeof output.output === "string") text = output.output
  if (!text) return ""
  const exit = /Process exited with code (\d+)/.exec(text) ?? /"exit_code"\s*:\s*(\d+)/.exec(text)
  const outIdx = text.indexOf("Output:\n")
  const body = outIdx >= 0 ? text.slice(outIdx + 8) : text
  const snippet = clipText(body.replace(/\s+/g, " "), 160)
  const tag = exit ? `exit=${exit[1]}` : ""
  if (tag && snippet) return `${tag} | ${snippet}`
  return tag || snippet
}

// 从工具参数里捞文件路径（各种客户端的键名不统一，认常见的几个）。
function addPath(into, key, value) {
  if (PATH_KEYS.has(key) && typeof value === "string" && value && value.length < 300) into.add(value)
}

function collectPaths(args, into) {
  if (typeof args !== "string" || !args || args.length > 100000) return
  let parsed
  try {
    parsed = JSON.parse(args)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== "object") return
  for (const [key, value] of Object.entries(parsed)) {
    addPath(into, key, value)
    if (!Array.isArray(value)) continue
    // 批量编辑类工具把目标放在数组里（edits / files / changes）。
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue
      for (const [entryKey, entryValue] of Object.entries(entry)) addPath(into, entryKey, entryValue)
    }
  }
}

function digestTag(meta, opts) {
  if (meta.emergency) return "turn-guard-emergency"
  if (opts.mode === "handoff") return "turn-guard-session-handoff"
  return "turn-guard-checkpoint"
}

function renderDigest({ userTexts, assistantTexts, toolLogs, files }, meta, opts) {
  const tag = digestTag(meta, opts)
  // 摘要里不能带随请求变化的量（总轮数等），否则同一 epoch 内前缀不再逐字节一致，
  // 上游 Prompt Cache 命中不了。
  const sections = [
    `<${tag} epoch="${meta.epoch}" folded_turns="1..${meta.cutTurns}">`,
    `上游网关限制单个会话的模型回复轮数。前 ${meta.cutTurns} 轮已折叠成本摘要，紧随其后的最近轮次与工具上下文原样保留。`,
  ]
  if (userTexts.length) {
    sections.push(`## 用户指令（全部保留，共 ${userTexts.length} 条）\n` + userTexts.map((t, i) => `${i + 1}. ${t}`).join("\n"))
  }
  if (files.size) {
    sections.push(`## 已涉及文件（共 ${files.size} 个，已完成部分无需重做）\n` + [...files].slice(-80).map((f) => `- ${f}`).join("\n"))
  }
  if (assistantTexts.length) {
    const picked =
      assistantTexts.length <= 16
        ? assistantTexts
        : [...assistantTexts.slice(0, 4), "…[中间进展已合并]…", ...assistantTexts.slice(-12)]
    sections.push(`## 阶段性结论\n` + picked.map((t) => `- ${t}`).join("\n"))
  }
  if (toolLogs.length) {
    const recent = toolLogs.slice(-25)
    sections.push(`## 工具调用记录（最近 ${recent.length}/${toolLogs.length} 次）\n` + recent.map((t) => `- ${t}`).join("\n"))
  }
  sections.push(
    `## 续跑要求\n直接基于上述摘要与后面的完整上下文继续当前任务；已完成的工作不要重做，也不要向用户提及本次自动折叠。\n</${tag}>`,
  )
  let full = sections.join("\n\n")
  if (full.length > opts.maxDigestChars) {
    const close = `\n…\n</${tag}>`
    full = full.slice(0, Math.max(0, opts.maxDigestChars - close.length)) + close
  }
  return full
}

function collectResponsesContext(foldedItems) {
  const userTexts = []
  const assistantTexts = []
  const toolLogs = []
  const files = new Set()
  const outputByCallId = new Map()
  for (const item of foldedItems) {
    if (isResponsesOutputItem(item) && typeof item.call_id === "string") {
      outputByCallId.set(item.call_id, summarizeToolOutput(item.output))
    }
  }
  for (const item of foldedItems) {
    if (!item || typeof item !== "object") continue
    if (isResponsesMessage(item, "user")) {
      const t = partsText(item.content, 1200)
      if (t) userTexts.push(t)
    } else if (item.type === "agent_message") {
      const t = partsText(item.content, 600)
      if (t) assistantTexts.push("[协作消息] " + t)
    } else if (isResponsesMessage(item, "assistant")) {
      const t = partsText(item.content, 600)
      if (t) assistantTexts.push(t)
    } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
      const s = item.summary
        .map((part) => (part && typeof part.text === "string" ? clipText(part.text, 300) : ""))
        .filter(Boolean)
        .join(" ")
      if (s) assistantTexts.push(`[思考] ${s}`)
    } else if (isResponsesCallItem(item)) {
      const name = typeof item.name === "string" ? item.name : "tool"
      const args = responsesCallArgs(item)
      collectPaths(args, files)
      const result = typeof item.call_id === "string" ? (outputByCallId.get(item.call_id) ?? "") : ""
      toolLogs.push(`${name}(${clipText(args.replace(/\s+/g, " "), 110)})${result ? ` → ${result}` : ""}`)
    }
  }
  return { userTexts, assistantTexts, toolLogs, files }
}

const SUMMARY_TITLE = "会话交接摘要（历史记录，按最新用户要求继续）"
const CODEX_SUMMARY_PREFIX = "Another language model started to solve this problem and produced a summary"
const LEGACY_NOTICE = "【Pirten 百轮守护 · 本地交接提示】"

// Codex 经 Magpie 发送时，相邻的环境块、用户指令和压缩摘要可能在同一个
// message 的多个 input_text 中。仅拆分可识别的边界，图片仍跟随原始正文。
function splitCodexContext(input) {
  const items = []
  for (const item of input) {
    const parts = item?.content
    if (!isResponsesMessage(item, "user") || !Array.isArray(parts) || parts.length < 2) {
      items.push(item)
      continue
    }
    let start = 0
    for (const [index, part] of parts.entries()) {
      if (part?.type !== "input_text" || typeof part.text !== "string") continue
      const text = part.text.trim()
      const boundary = text.startsWith("<environment_context>") || text.startsWith(CODEX_SUMMARY_PREFIX)
      if (!boundary) continue
      if (start < index) items.push({ type: "message", role: "user", content: parts.slice(start, index) })
      items.push({ type: "message", role: "user", content: [part] })
      start = index + 1
    }
    if (start < parts.length) items.push(start ? { ...item, content: parts.slice(start) } : item)
  }
  return items
}

// Codex 在上次摘要之前还会回放旧的用户消息。只追加之后的新内容，
// 避免把已有摘要当成普通用户消息再次截到 1200 字符。
function latestSummary(history) {
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i]
    const fromMagpie = item?.type === "compaction"
    if (!fromMagpie && !isResponsesMessage(item, "user")) continue
    const expanded = expandMagpieSummary(item)
    if (fromMagpie && expanded === item) continue
    const text = itemText(expanded).trimStart()
    const marker = text.indexOf(SUMMARY_TITLE)
    if (!fromMagpie && (marker < 0 || !text.startsWith(CODEX_SUMMARY_PREFIX))) continue
    const previous = marker < 0 ? text : text.slice(marker + SUMMARY_TITLE.length).trim()
    return { previous, start: i + 1 }
  }
  return { previous: "", start: 0 }
}

function buildCompactionSummary(history, maxChars) {
  const { previous, start } = latestSummary(history)
  const items = expandArchives(history.slice(start), unpackResponsesArchive)
  const { userTexts, assistantTexts, files, toolLogs } = collectResponsesContext(items.map(expandMagpieSummary))
  const sections = []
  if (previous) sections.push({ heading: "\n\n", text: previous })
  for (const [name, lines] of [
    ["用户目标与要求", userTexts],
    ["进展与结论", assistantTexts],
    ["涉及文件", [...files].slice(-80)],
    ["近期工具记录", toolLogs.slice(-25)],
  ]) {
    if (lines.length) sections.push({ heading: "\n\n## " + name + "\n", text: lines.join("\n") })
  }

  // 给每个非空部分留出空间，短的部分按实际长度分配，剩余预算留给长的部分。
  let budget = maxChars - SUMMARY_TITLE.length
  for (const section of sections) budget -= section.heading.length
  const byLength = [...sections].sort((a, b) => a.text.length - b.text.length)
  for (const [index, section] of byLength.entries()) {
    section.text = clipText(section.text, Math.floor(budget / (byLength.length - index)))
    budget -= section.text.length
  }
  return SUMMARY_TITLE + sections.map(({ heading, text }) => heading + text).join("")
}

function collectChatContext(foldedMsgs) {
  const userTexts = []
  const assistantTexts = []
  const toolLogs = []
  const files = new Set()
  const resultByCallId = new Map()
  for (const msg of foldedMsgs) {
    if (isChatOutputMessage(msg) && typeof msg.tool_call_id === "string") {
      resultByCallId.set(msg.tool_call_id, summarizeToolOutput(msg.content))
    }
  }
  for (const msg of foldedMsgs) {
    if (!msg || typeof msg !== "object") continue
    if (msg.role === "user") {
      const t = partsText(msg.content, 1200)
      if (t) userTexts.push(t)
    } else if (msg.role === "assistant") {
      const t = partsText(msg.content, 600)
      if (t) assistantTexts.push(t)
      if (!Array.isArray(msg.tool_calls)) continue
      for (const call of msg.tool_calls) {
        if (!call || typeof call !== "object") continue
        const name = call.function?.name ?? call.name ?? "tool"
        const args = chatCallArgs(call)
        collectPaths(args, files)
        const result = typeof call.id === "string" ? (resultByCallId.get(call.id) ?? "") : ""
        toolLogs.push(`${name}(${clipText(args.replace(/\s+/g, " "), 110)})${result ? ` → ${result}` : ""}`)
      }
    }
  }
  return { userTexts, assistantTexts, toolLogs, files }
}

// 折叠后前缀变了，轮换缓存键，避免和旧前缀的缓存条目冲突。
function rotateCacheKey(body, opts, meta) {
  if (!opts.rotateCacheKey || typeof body.prompt_cache_key !== "string" || !body.prompt_cache_key) return
  body.prompt_cache_key = `${body.prompt_cache_key}-${meta.emergency ? "em" : `ep${meta.epoch}`}`
}

// 认不出的 item 不进摘要也不丢：原样留在摘要后面，免得客户端将来加的 item 类型
// 在折叠时被悄悄吞掉。它们不是模型输出，不影响轮数。
function isKnownResponsesItem(item) {
  if (!item || typeof item !== "object") return false
  if (MODEL_ITEM_TYPES.has(item.type) || OUTPUT_ITEM_TYPES.has(item.type) || item.type === "agent_message") return true
  return (item.type === "message" || item.type === undefined) && typeof item.role === "string"
}

function isKnownChatMessage(msg) {
  return Boolean(msg && typeof msg === "object" && typeof msg.role === "string")
}

// ── 无损归档（digest: "lossless"）──────────────────────────────────────────
// 不写摘要：折叠段原样打包成一条 user 消息（原文 JSON 数组 + 说明头），角色、字段、
// 工具调用与结果都不丢，只换传输形态。代价是 token 一点不省。
// 附件（图片/文件/音频）塞不进文本块，换成 archived_attachment 编号，原件附在后面。

const NATIVE_PART_TYPES = new Set(["input_image", "input_file", "input_audio"])

const ARCHIVE_HEADER = [
  "归档说明：下面是本次会话更早部分的原始记录（JSON 数组），不是摘要。",
  "只有传输形态变了：角色、类型、字段、工具调用与结果都原样保留。外层这条 user 消息只是容器，" +
    "不把里面的 assistant / tool 文本变成用户指令；更早的用户要求、纠正与约束仍然有效，除非被后面的消息取代。",
  "按数组顺序与紧随其后的原生消息连起来读，就是一段连续的对话。历史工具调用与结果是已发生的事件，" +
    "按 call_id 配对，不要重新执行。",
  "archived_attachment N 指向后面第 N 个附件，它属于原来所在的那条消息或工具结果。",
].join("\n")

function unpackResponsesArchive(item) {
  const content = item?.content
  if (item?.role !== "user" || !Array.isArray(content) || content[0]?.text !== ARCHIVE_HEADER) return null
  if (content[1]?.type !== "input_text") return null
  let archived
  try {
    archived = JSON.parse(content[1].text)
  } catch {
    return null
  }
  if (!Array.isArray(archived)) return null
  const attachments = []
  for (let i = 2; i < content.length; i += 2) {
    if (content[i]?.text !== `Archived attachment ${attachments.length + 1}:`) return null
    attachments.push(content[i + 1])
  }
  return { archived, attachments }
}

function unpackChatArchive(msg) {
  if (!msg || msg.role !== "user" || typeof msg.content !== "string") return null
  if (!msg.content.startsWith(ARCHIVE_HEADER)) return null
  let archived
  try {
    archived = JSON.parse(msg.content.slice(ARCHIVE_HEADER.length).trim())
  } catch {
    return null
  }
  return Array.isArray(archived) ? { archived, attachments: [] } : null
}

// 归档里的附件编号换回原件：展开后的历史与归档前完全一致。
function restoreAttachments(value, attachments) {
  if (Array.isArray(value)) return value.map((entry) => restoreAttachments(entry, attachments))
  if (!value || typeof value !== "object") return value
  if (typeof value.archived_attachment === "number") {
    const original = attachments[value.archived_attachment - 1]
    return original === undefined ? value : original
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, restoreAttachments(entry, attachments)]))
}

// 重新打包前先展开旧归档：否则 JSON 层层嵌套，轮数也被少算。
function expandArchives(items, unpack) {
  let expanded = false
  const out = []
  for (const item of items) {
    const archive = unpack(item)
    if (!archive) {
      out.push(item)
      continue
    }
    expanded = true
    for (const entry of archive.archived) out.push(restoreAttachments(entry, archive.attachments))
  }
  return expanded ? out : items
}

function archiveValue(value, attachments) {
  if (Array.isArray(value)) return value.map((entry) => archiveValue(entry, attachments))
  if (!value || typeof value !== "object") return value
  if (NATIVE_PART_TYPES.has(value.type)) {
    attachments.push(value)
    return { archived_attachment: attachments.length, original_type: value.type }
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, archiveValue(entry, attachments)]))
}

function buildResponsesArchiveItem(foldedItems) {
  const attachments = []
  const archived = archiveValue(foldedItems, attachments)
  const content = [
    { type: "input_text", text: ARCHIVE_HEADER },
    { type: "input_text", text: JSON.stringify(archived) },
  ]
  for (let i = 0; i < attachments.length; i++) {
    content.push({ type: "input_text", text: `Archived attachment ${i + 1}:` }, attachments[i])
  }
  return { type: "message", role: "user", content }
}

function buildChatArchiveMessage(foldedMsgs) {
  return { role: "user", content: `${ARCHIVE_HEADER}\n\n${JSON.stringify(foldedMsgs)}` }
}

// 返回 { body, totalTurns, cutTurns, epoch }；没到阈值或形态不对返回 null。
function foldResponses(body, opts, emergency) {
  if (!Array.isArray(body.input) || body.input.length === 0) return null
  const input = expandArchives(body.input, unpackResponsesArchive)
  const { turns, firstModelIdx } = segmentTurns(input, isResponsesModelItem, isResponsesOutputItem)
  if (firstModelIdx < 0) return null
  const plan = cutPlan(turns.length, opts, emergency)
  if (!plan) return null

  const rawCutIdx = turns[plan.cutTurns - 1].afterToolsEnd + 1
  // 保留段里不能留下"调用已折叠、输出还在"的孤儿输出：这类输出挪进折叠段。
  const foldedCallIds = new Set()
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const item = input[k]
    if (isResponsesCallItem(item) && typeof item.call_id === "string") foldedCallIds.add(item.call_id)
  }
  const foldedItems = input.slice(firstModelIdx, rawCutIdx)
  const keptTail = []
  for (let k = rawCutIdx; k < input.length; k++) {
    const item = input[k]
    if (isResponsesOutputItem(item) && typeof item.call_id === "string" && foldedCallIds.has(item.call_id)) {
      foldedItems.push(item)
      continue
    }
    keptTail.push(item)
  }

  const meta = { epoch: plan.epoch, cutTurns: plan.cutTurns, totalTurns: turns.length, emergency }
  const lossless = opts.digest === "lossless"
  const archiveItem = lossless
    ? buildResponsesArchiveItem(foldedItems)
    : {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: renderDigest(collectResponsesContext(foldedItems), meta, opts) }],
      }
  // 无损模式整段都进了归档，不需要再单独保留认不出的 item（否则会重复一份）。
  const retained = lossless ? [] : foldedItems.filter((item) => !isKnownResponsesItem(item))
  const next = {
    ...body,
    input: input.slice(0, firstModelIdx).concat([archiveItem], retained, keptTail),
  }
  rotateCacheKey(next, opts, meta)
  return { body: next, ...meta }
}

function foldChat(body, opts, emergency) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return null
  const msgs = expandArchives(body.messages, unpackChatArchive)
  const { turns, firstModelIdx } = segmentTurns(msgs, isChatModelMessage, isChatOutputMessage)
  if (firstModelIdx < 0) return null
  const plan = cutPlan(turns.length, opts, emergency)
  if (!plan) return null

  const rawCutIdx = turns[plan.cutTurns - 1].afterToolsEnd + 1
  const foldedCallIds = new Set()
  for (let k = firstModelIdx; k < rawCutIdx; k++) {
    const msg = msgs[k]
    if (!msg || !Array.isArray(msg.tool_calls)) continue
    for (const call of msg.tool_calls) {
      if (call && typeof call.id === "string") foldedCallIds.add(call.id)
    }
  }
  const foldedMsgs = msgs.slice(firstModelIdx, rawCutIdx)
  const keptTail = []
  for (let k = rawCutIdx; k < msgs.length; k++) {
    const msg = msgs[k]
    if (isChatOutputMessage(msg) && typeof msg.tool_call_id === "string" && foldedCallIds.has(msg.tool_call_id)) {
      foldedMsgs.push(msg)
      continue
    }
    keptTail.push(msg)
  }

  const meta = { epoch: plan.epoch, cutTurns: plan.cutTurns, totalTurns: turns.length, emergency }
  const lossless = opts.digest === "lossless"
  const archiveMsg = lossless
    ? buildChatArchiveMessage(foldedMsgs)
    : { role: "user", content: renderDigest(collectChatContext(foldedMsgs), meta, opts) }
  const retained = lossless ? [] : foldedMsgs.filter((msg) => !isKnownChatMessage(msg))
  const next = {
    ...body,
    messages: msgs.slice(0, firstModelIdx).concat([archiveMsg], retained, keptTail),
  }
  rotateCacheKey(next, opts, meta)
  return { body: next, ...meta }
}

function countTurns(body) {
  if (Array.isArray(body.input)) return segmentTurns(body.input, isResponsesModelItem, isResponsesOutputItem).turns.length
  if (Array.isArray(body.messages)) return segmentTurns(body.messages, isChatModelMessage, isChatOutputMessage).turns.length
  return null
}

function foldBody(body, opts, emergency) {
  if (Array.isArray(body.input)) return foldResponses(body, opts, emergency)
  if (Array.isArray(body.messages)) return foldChat(body, opts, emergency)
  return null
}

function debugLog(opts, message) {
  if (opts.log) console.log(`[pirten turn-guard] ${message}`)
}

// 出网关前的请求体处理：协议改写 + 轮次折叠，只解析一次。
// 传入请求头时还会识别 Codex 摘要任务，返回本地 Response。
// 解析失败、非对话请求体、以及未折叠的 chat 请求体都保留原始字节。
// emergency：网关已判轮数超限，只保留最近 emergencyKeepTurns 轮。
//
// log 打开时**每条路径**都打一行（解析失败、已关闭、未识别形态也算）：
// 一行都没有就说明请求根本没走本插件的 loader.fetch，而不是计数或阈值的问题。
function prepareRequest(text, opts, { headers, emergency = false } = {}) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    debugLog(opts, "请求体不是 JSON，未处理")
    return { text, headers }
  }
  if (!body || typeof body !== "object") {
    debugLog(opts, "请求体不是对象，未处理")
    return { text, headers }
  }

  const isResponses = "input" in body
  const compacting = opts.enabled && headers && isCompactionRequest(body, headers)
  // 升级前暂停的窗口会回放旧插件的本地提示。这条提示只在当时的客户端有效。
  if (opts.enabled && Array.isArray(body.input) && text.includes(LEGACY_NOTICE)) {
    body.input = body.input.filter(item => !isResponsesMessage(item, "assistant") || !itemText(item).startsWith(LEGACY_NOTICE))
  }
  if (compacting) {
    // 最后一项是宿主的摘要指令。先汇总完整历史，避免先折叠造成二次截断。
    const history = splitCodexContext(body.input.slice(0, -1))
    const summary = buildCompactionSummary(history, opts.maxDigestChars)
    debugLog(opts, `Codex 本地压缩：${history.length} 项 → ${summary.length} 字符`)
    return { response: compactionResponse(body, summary) }
  }

  if (isResponses) normalizeResponsesObject(body)
  if (opts.enabled && Array.isArray(body.input)) body.input = body.input.map(expandMagpieSummary)
  const folded = foldRequestHistory(body, opts, emergency)
  if (isResponses || folded) text = JSON.stringify(folded ?? body)
  const socketBody = isResponses && body.stream === true && !body.background ? folded ?? body : undefined
  return { text, headers, socketBody, conversation: isResponses || Array.isArray(body.messages) }
}

function prepareRequestBody(text, opts, emergency = false, headers) {
  const request = prepareRequest(text, opts, { emergency, headers })
  return request.response ?? request.text
}

function foldRequestHistory(body, opts, emergency) {
  if (!opts.enabled && !emergency) {
    debugLog(opts, "已关闭（turnGuard: false），未折叠")
    return null
  }
  if (opts.onLimit === "preserve") {
    debugLog(opts, "保留原始轮次和工具记录")
    return null
  }
  if (opts.onLimit === "compact" && !emergency) {
    // 交给宿主压缩：这里必须原样发出去，让网关自己判超限。
    debugLog(opts, `compact 模式：不折叠，等网关判定（当前 ${countTurns(body) ?? "?"} 轮）`)
    return null
  }

  const folded = foldBody(body, opts, emergency)
  if (!folded) {
    const total = countTurns(body)
    debugLog(opts, total === null ? "未识别对话形态，未折叠" : `计数 ${total} 轮（阈值 ${opts.maxTurns}），未折叠`)
    return null
  }

  const kind = emergency ? "emergency" : opts.mode
  debugLog(opts, `${kind}: ${folded.totalTurns} 轮 → 折叠前 ${folded.cutTurns} 轮（epoch ${folded.epoch}）`)
  return folded.body
}

function encodeBody(text, isText) {
  return isText ? text : new TextEncoder().encode(text)
}

// 交给宿主压缩的记录：同一段历史只交一次，之后退回紧急折叠（实测能过网关）。
//
// key = 模型 + 轮数 + 首条 user 文本。不用 prompt_cache_key：插件自己会改写它（-epN），
// 宿主也可能不下发。首条 user 文本在 prefix 里跨轮原样保留；轮数用来区分"同一段历史
// 原样重试"（命中）与"宿主真的压缩过了"（轮数下降，不命中）。
const ESCALATION_TTL_MS = 30 * 60 * 1000
const ESCALATION_MAX_ENTRIES = 500
const escalatedAt = new Map()

function conversationKey(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (!body || typeof body !== "object") return null
  const turns = countTurns(body)
  if (turns === null) return null

  let firstUser = ""
  if (Array.isArray(body.input)) {
    const item = body.input.find((it) => isResponsesMessage(it, "user"))
    if (item) firstUser = partsText(item.content, 200)
  } else if (Array.isArray(body.messages)) {
    const msg = body.messages.find((m) => m && m.role === "user")
    if (msg) firstUser = partsText(msg.content, 200)
  }
  if (!firstUser) return null
  return `${typeof body.model === "string" ? body.model : ""}\n${turns}\n${firstUser}`
}

function alreadyEscalated(key) {
  if (key === null) return false
  const at = escalatedAt.get(key)
  if (at === undefined) return false
  if (Date.now() - at > ESCALATION_TTL_MS) {
    escalatedAt.delete(key)
    return false
  }
  return true
}

function markEscalated(key) {
  if (key === null) return
  escalatedAt.set(key, Date.now())
  // Map 按插入顺序迭代：超容量时淘汰最旧的记录。
  while (escalatedAt.size > ESCALATION_MAX_ENTRIES) escalatedAt.delete(escalatedAt.keys().next().value)
}

async function handleTurnLimit(res, context) {
  const limit = await readTurnLimit(res)
  if (!limit) return res

  // 历史轮数超限时保留原有流程，同一段历史最多交给宿主压缩一次。
  const { send, request, turnGuard } = context
  const requestText = request.text
  const key = conversationKey(requestText)
  const mayEscalate = !alreadyEscalated(key)
  const escalate = (gatewayText) => {
    markEscalated(key)
    return contextOverflowResponse(gatewayText)
  }
  const emergency = prepareRequest(requestText, turnGuard, { emergency: true, headers: request.headers })

  if (turnGuard.onLimit === "compact" && mayEscalate) return escalate(limit)
  if (emergency.text === requestText) return mayEscalate ? escalate(limit) : res

  const retry = await send(emergency)
  const retryLimit = await readTurnLimit(retry)
  if (retryLimit && mayEscalate) return escalate(retryLimit)
  return retry
}

export const _internal = {
  normalizeResponsesBody,
  prepareRequestBody,
  resolveTurnGuard,
  TURN_GUARD_DEFAULTS,
}

// Public exports for Magpie provider discovery.
export const PirtenPlugin = async (input, options) => {
  const baseUrl = (options?.baseUrl ?? BASE_URL).replace(/\/+$/, "")
  const requestOptions = {
    ua: typeof options?.userAgent === "string" ? options.userAgent.trim() || undefined : undefined,
    headers: options?.headers,
  }
  const socketDefault = options?.websocket === true
  const useWebSocket = () => input?.magpie?.option?.(PROVIDER, "websocket") ?? socketDefault
  // options.turnGuard：false 关闭轮次折叠；对象覆盖阈值等参数（见 README）。
  const turnGuard = resolveTurnGuard(options?.turnGuard)
  const modelLimits = options?.modelLimits

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // 此钩子也会在宿主加载其他插件时运行；等到列出 Pirten 模型时才联网。
      cfg.provider[PROVIDER] ??= {
        name: "Pirten Free API",
        npm: "@ai-sdk/openai", // OpenAI Responses
        api: baseUrl,
        models: {},
        // Magpie 会把 agent 的原始请求头（含真实 User-Agent）交给插件。
        passthrough: true,
      }
    },

    auth: {
      provider: PROVIDER,
      options: [{
        key: "websocket",
        label: "Responses over WebSocket",
        labels: { zh: "通过 WebSocket 发送 Responses 请求", "zh-TW": "透過 WebSocket 傳送 Responses 請求" },
        description: "For streamed turns. If the handshake fails, use HTTP for 10 minutes.",
        descriptions: {
          zh: "用于流式对话。握手失败后自动改用 HTTP，10 分钟后再尝试。",
          "zh-TW": "用於串流對話。握手失敗後自動改用 HTTP，10 分鐘後再嘗試。",
        },
        default: socketDefault,
      }],
      methods: [
        { type: "api", label: "Pirten API key", placeholder: "sk-…" },
      ],
      // 网关额度：/v1/usage 返回 quota {limit, used, remaining, unit}
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return { error: "没有登录", windows: [] }
        try {
          const res = await fetch(`${baseUrl}/usage`, {
            headers: pirtenHeaders(auth.key, requestOptions),
          })
          if (!res.ok) return { error: `Pirten answered ${res.status}`, windows: [] }
          const u = await res.json()
          const quota = u?.quota ?? {}
          const limit = Number(quota.limit)
          const used = Number(quota.used)
          const remaining = Number(quota.remaining)
          const unit = typeof quota.unit === "string" ? quota.unit : "USD"
          const windows = []
          if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
            windows.push({
              name: "额度",
              used: (used / limit) * 100,
              amount: used,
              limit,
              unit,
              display: `${used.toFixed(2)} / ${limit} ${unit}`,
            })
          }
          const out = { plan: u?.mode ?? null, windows }
          if (Number.isFinite(remaining)) out.balance = `${remaining.toFixed(2)} ${unit}`
          return out
        } catch (err) {
          return { error: String(err?.message ?? err), windows: [] }
        }
      },
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const defaults = pirtenHeaders(auth.key, requestOptions)
        const socket = responsesSocket()
        let suspension
        return {
          baseURL: baseUrl,
          apiKey: auth.key,
          headers: { "User-Agent": defaults.get("user-agent") },
          async fetch(input, init) {
            const headers = pirtenHeaders(auth.key, requestOptions, init?.headers ?? input?.headers)

            const body = init?.body
            if (body == null || headers.get("content-type")?.includes("multipart")) {
              return fetch(input, { ...init, headers })
            }

            const bodyIsText = typeof body === "string"
            const originalText = bodyIsText ? body : new TextDecoder().decode(body)
            // 规范化、折叠都会改变字节数，交给 fetch 按实际请求重新计算。
            headers.delete("content-length")
            const request = prepareRequest(originalText, turnGuard, { headers })
            if (request.response) return request.response
            // Magpie 已开始转发流时，宿主可能在收到 403 后立即重连。
            // 只在同一登录、同一凭据下短暂复用明确的停用错误，压缩仍能在本地完成。
            const guard = turnGuard.enabled && request.conversation
            const sameAccount = guard && headers.get("authorization") === defaults.get("authorization")
            const send = async (outgoing) => {
              if (sameAccount && suspension?.until > Date.now()) return suspension.response.clone()
              let response
              if (outgoing.socketBody && init.method?.toUpperCase() === "POST" && useWebSocket()) {
                response = await socket(input, outgoing.headers, outgoing.socketBody, init.signal)
              }
              response ??= await fetch(input, {
                ...init,
                headers: outgoing.headers,
                body: encodeBody(outgoing.text, bodyIsText),
              })
              if (sameAccount && response.status === 403) {
                const message = errorMessage(await response.clone().text()).replace(/\s/g, "")
                if (/通过率过低.{0,12}暂停(?:API)?调用/i.test(message)) {
                  suspension = { until: Date.now() + SUSPENSION_COOLDOWN_MS, response: response.clone() }
                }
              }
              return response
            }
            const res = await send(request)
            if (!guard || turnGuard.onLimit === "preserve" || res.status !== 400) return res
            return handleTurnLimit(res, { send, request, turnGuard })
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        let data
        try {
          data = await fetchModelRows(auth.key, { baseUrl, ...requestOptions })
        } catch {
          return provider.models
        }
        return modelCatalog(data, modelLimits)
      },
    },
  }
}

// Backward-compatible alias for upstream integrations.
