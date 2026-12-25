// magpie / OpenCode provider plugin: Pirten (free.pirten.com)
//
// Pirten 是 OpenAI Responses 兼容接口。客户端请求使用全量历史回放；在超过
// 100 轮之前压缩旧历史，避免命中网关的会话轮数硬限制。

import { createHash } from "node:crypto"
import { BASE_URL, DEFAULT_USER_AGENT, fetchModelRows, modelCatalog } from "./opencode-config.mjs"
import { expandMagpieSummary, isCompactionRequest, localResponse } from "./compaction.mjs"
import { applySession, nextSession, sessionKey } from "./session.mjs"

// Pirten provider plugin.
const PROVIDER = "pirten"

// Pirten 不要求特殊客户端白名单；透传真实 User-Agent 即可。
const DEFAULT_UA = DEFAULT_USER_AGENT

function resolveUserAgent(option) {
  return typeof option === "string" && option.trim() ? option.trim() : null
}
function pickUserAgent(current, override) {
  return override || (typeof current === "string" && current.trim()) || DEFAULT_UA
}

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
// 历史轮数可从请求体中的连续模型输出块计算。累计调用次数由 Pirten 在
// 服务端按会话统计，压缩过的会话也可能达到上限，届时需要交接到新会话。
//
// 折叠按固定步长分段（epoch）：同一段内后续请求的折叠前缀完全一致，
// 上游 Prompt Cache 仍能命中。

const TURN_GUARD_DEFAULTS = {
  enabled: true,
  onLimit: "fold", // "fold" | "compact"
  digest: "summary", // "summary" | "lossless"
  mode: "checkpoint", // "checkpoint" | "handoff"
  maxTurns: 85,
  keepRecentTurns: 30, // handoff 模式下默认 12（见 resolveTurnGuard）
  emergencyKeepTurns: 12,
  maxDigestChars: 18000,
  rotateCacheKey: true,
  log: false,
}

// 网关"轮数已满"的报错文案（触发紧急折叠后重试一次）。
// 只认"已回复 N 轮"或"轮数 + 上限/限制"这类措辞，避免把无关的 400
// （比如提到"第 3 轮"的参数错误）误判成超限而白白折叠一次上下文。
const TURN_LIMIT_RE = /已回复\s*\d+\s*轮|\d+\s*轮.{0,8}(上限|限制)|轮.{0,6}(上限|限制)|turn[\s_-]?limit|too many turns/i
const SESSION_LIMIT_RE = /(?:本|当前|单个?)会话(?:的)?累计调用(?:次数)?已(?:达到?|超过)\d+次(?:调用)?上限/

function limitKind(text) {
  let message = text
  try {
    const payload = JSON.parse(text)
    const decoded = payload?.error?.message ?? payload?.message
    if (typeof decoded === "string") message = decoded
  } catch {
    // 上游也可能直接返回文本。
  }
  if (SESSION_LIMIT_RE.test(message.replace(/\s/g, ""))) return "session"
  // 部分旧版网关仅在 error.code 中给出 turn_limit。
  if (TURN_LIMIT_RE.test(text) || TURN_LIMIT_RE.test(message)) return "turns"
  return null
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
    // "fold"：插件自己折叠请求体（默认）；"compact"：不折叠，网关判超限时把错误
    // 伪装成上下文溢出交回宿主，由宿主执行真正的会话压缩后重试。
    onLimit: src.onLimit === "compact" ? "compact" : "fold",
    // "summary"：折叠段写成启发式摘要（省 token，有损）；"lossless"：原文 JSON 打包成一条
    // user 消息（不丢信息，不省 token）。
    digest: src.digest === "lossless" ? "lossless" : "summary",
    mode,
    maxTurns,
    keepRecentTurns: clampInt(rawKeep, mode === "handoff" ? 12 : 30, 4, Math.max(4, maxTurns - 5)),
    emergencyKeepTurns: clampInt(src.emergencyKeepTurns, TURN_GUARD_DEFAULTS.emergencyKeepTurns, 2, 60),
    maxDigestChars: clampInt(src.maxDigestChars, TURN_GUARD_DEFAULTS.maxDigestChars, 2000, 60000),
    rotateCacheKey: src.rotateCacheKey !== false,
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
const HANDOFF_COMMAND = "Pirten 交接"
const RESUME_PREFIX = "Pirten 续接 "
const RESUME_COMMAND = /^Pirten 续接 [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NOTICE_TITLE = "【Pirten 百轮守护 · 本地交接提示】"
const RESUME_TTL_MS = 60 * 60 * 1000
const MAX_RESUMES = 64

function isCodexRequest(body, headers) {
  return Array.isArray(body.input) && Boolean(body.client_metadata?.["x-codex-turn-metadata"] ||
    headers.has("x-codex-turn-metadata") || headers.has("x-codex-window-id") ||
    headers.get("x-magpie-caller-agent") === "codex")
}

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
      const boundary = text.startsWith("<environment_context>") || text.startsWith(CODEX_SUMMARY_PREFIX) ||
        text === HANDOFF_COMMAND || RESUME_COMMAND.test(text)
      if (!boundary) continue
      if (start < index) items.push({ type: "message", role: "user", content: parts.slice(start, index) })
      items.push({ type: "message", role: "user", content: [part] })
      start = index + 1
    }
    if (start < parts.length) items.push(start ? { ...item, content: parts.slice(start) } : item)
  }
  return items
}

// 主动交接或 Pirten 再次拒绝自动交接时，把摘要暂存在当前登录的插件实例里。
// 只有用户把完整指令发到另一个 Codex 会话后，才会把它交给该会话。
function offerResume(body, source, resumes, opts, rejected) {
  const summary = buildCompactionSummary(body.input, opts.maxDigestChars)
  const command = RESUME_PREFIX + crypto.randomUUID()
  if (resumes.size >= MAX_RESUMES) {
    const oldest = resumes.keys().next().value
    clearTimeout(resumes.get(oldest).timer)
    resumes.delete(oldest)
  }
  const timer = setTimeout(() => resumes.delete(command), RESUME_TTL_MS)
  timer.unref?.()
  resumes.set(command, { source, summary, target: null, pending: null, inFlight: 0, timer })
  return localResponse(body, [
    NOTICE_TITLE,
    rejected ? "Pirten 两次返回单会话累计调用上限，本轮任务已暂停。插件已在本地生成交接摘要。" : "插件已在本地生成交接摘要。",
    "请先复制下面一行，在同一项目输入 /new，再把它作为新会话的第一条消息发送。",
    command,
    "请在一小时内使用，期间保持 Magpie 插件运行。",
  ].join("\n\n"))
}

function handleResumeCommands(body, session, resumes, opts) {
  const { key } = session
  const input = body.input
  const current = input.findLastIndex(item => isResponsesModelItem(item) || isResponsesMessage(item, "user") || item?.type === "compaction")
  const { start } = latestSummary(input)
  const kept = []
  let manual = false
  for (const [index, item] of input.entries()) {
    // Codex 会回放插件提示和指令，它们只供本地使用。
    if (isResponsesMessage(item, "assistant") && itemText(item).startsWith(NOTICE_TITLE)) continue
    const text = isResponsesMessage(item, "user") ? itemText(item).trim() : ""
    if (text === HANDOFF_COMMAND && key) {
      if (index === current) manual = true
      continue
    }
    if (!RESUME_COMMAND.test(text)) {
      kept.push(item)
      continue
    }
    // 压缩后的最新摘要已经覆盖了更早的续接指令。
    if (index < start) continue
    const entry = resumes.get(text)
    if (!key || !entry || (entry.target && entry.target !== key) || (entry.pending && entry.pending !== key)) {
      if (index !== current) continue
      return localResponse(body, "这条 Pirten 续接指令已失效或已被其他会话使用。请回到原会话发送“Pirten 交接”，获取新的交接提示。")
    }
    if (!entry.target) {
      if (index !== current) continue
      if (key === entry.source || kept.some(isResponsesModelItem)) {
        return localResponse(body, "请先输入 /new，再将 Pirten 续接指令作为新会话的第一条消息发送。")
      }
      // 首次请求成功才绑定新会话。503、网络中断时同一条指令仍然可用。
      session.claim = entry
    }
    // 使用 Magpie 的摘要格式，让后续 /compact 能完整继承交接摘要。
    kept.push({ type: "compaction", encrypted_content: "magpie1:" + Buffer.from(entry.summary).toString("base64url") })
    kept.push({ role: "user", content: [{ type: "input_text", text: "请根据交接摘要继续未完成的任务，先核对当前进度。" }] })
  }
  body.input = kept
  if (manual) return offerResume(body, key, resumes, opts, false)
}

// 同一新会话可有多个并发请求。第一个成功的响应确认归属，全部失败则释放占用。
async function sendWithResume(session, send) {
  const claim = session?.claim
  if (!claim) return send()
  claim.pending = session.key
  claim.inFlight++
  try {
    const response = await send()
    if (response.ok) {
      clearTimeout(claim.timer)
      claim.target = session.key
    }
    return response
  } finally {
    claim.inFlight--
    if (claim.inFlight === 0) claim.pending = null
  }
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

function buildCompactionSummary(history, maxChars, chat = false) {
  const { previous, start } = latestSummary(history)
  const items = expandArchives(history.slice(start), chat ? unpackChatArchive : unpackResponsesArchive)
  const { userTexts, assistantTexts, files, toolLogs } = chat
    ? collectChatContext(items)
    : collectResponsesContext(items.map(expandMagpieSummary))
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

// 并行工具的结果可能在交接后的请求才到达。若有跨界的结果，连同发起调用的整组输出一起保留。
function includePendingCalls(items, start, cut, isModel) {
  const outputs = new Map()
  for (const [i, item] of items.entries()) {
    if (isResponsesOutputItem(item) && item.call_id) outputs.set(item.call_id, i)
    if (isChatOutputMessage(item) && item.tool_call_id) outputs.set(item.tool_call_id, i)
  }
  for (let i = cut - 1; i >= start; i--) {
    const item = items[i]
    const responseCall = isResponsesCallItem(item) && outputs.get(item.call_id) >= cut
    const chatCall = Array.isArray(item?.tool_calls) && item.tool_calls.some((call) => outputs.get(call?.id) >= cut)
    if (!responseCall && !chatCall) continue
    cut = i
    while (cut > start && isModel(items[cut - 1])) cut--
  }
  return cut
}

// 累计调用已满时交接任务。与按回复轮数折叠不同，第一条模型回复之前
// 也可能有几十条已压缩的用户消息，甚至一条模型回复也没有。
function handoffBoundary(items, handoff, chat) {
  const { start } = latestSummary(items)
  const fingerprint = (end) => createHash("sha256").update(JSON.stringify(items.slice(0, end))).digest("hex")
  const saved = handoff.boundary
  const isModel = chat ? isChatModelMessage : isResponsesModelItem
  // 宿主会在每次请求中重发整段历史。追加时沿用交接点，压缩或改写后重新定位。
  const appended = saved && saved.cut >= start && saved.cut <= items.length && saved.hash === fingerprint(saved.cut)
  let user, cut
  if (appended) {
    user = saved.user
    cut = saved.cut
  } else {
    user = items.findLastIndex((item, i) => i >= start && item?.role === "user" && !isEnvironment(item))
    const { turns } = segmentTurns(items, isModel, chat ? isChatOutputMessage : isResponsesOutputItem)
    cut = Math.max(start, user, turns.at(-1)?.modelStart ?? 0)
  }
  cut = includePendingCalls(items, start, cut, isModel)
  if (appended && cut === saved.cut) return saved
  handoff.boundary = { cut, user, hash: fingerprint(cut) }
  return handoff.boundary
}

function isEnvironment(item) {
  if (item?.role !== "user") return false
  const text = itemText(item).trim()
  return text.startsWith("<environment_context>") && text.endsWith("</environment_context>")
}

// 先分出交接前缀，只对之后新增的轮次执行常规折叠，避免立即展开刚生成的无损归档。
function takeHandoffPrefix(body, handoff, opts) {
  const chat = !Array.isArray(body.input)
  const field = chat ? "messages" : "input"
  const items = body[field]
  if (!Array.isArray(items) || !items.length) return
  const { cut, user } = handoffBoundary(items, handoff, chat)
  const past = []
  const kept = []
  const instructions = []
  const known = chat ? isKnownChatMessage : isKnownResponsesItem
  for (let i = 0; i < cut; i++) {
    const item = items[i]
    if (item?.role === "system" || item?.role === "developer") {
      instructions.push(item)
    } else if (i === user || isEnvironment(item)) {
      kept.push(item)
    } else if (opts.digest === "summary" && !known(item) && expandMagpieSummary(item) === item) {
      kept.push(item)
    } else {
      past.push(item)
    }
  }
  if (!past.length) return

  let checkpoint
  if (opts.digest === "lossless") {
    checkpoint = chat
      ? buildChatArchiveMessage(expandArchives(past, unpackChatArchive))
      : buildResponsesArchiveItem(expandArchives(past, unpackResponsesArchive).map(expandMagpieSummary))
  } else {
    const text = buildCompactionSummary(past, opts.maxDigestChars, chat)
    checkpoint = chat
      ? { role: "user", content: text }
      : { type: "message", role: "user", content: [{ type: "input_text", text }] }
  }
  body[field] = kept.concat(items.slice(cut))
  debugLog(opts, "会话交接：汇总 " + past.length + " 项，保留 " + body[field].length + " 项")
  return { field, items: instructions.concat(checkpoint) }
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
// 解析失败、非对话请求体、以及未折叠或交接的 chat 请求体都保留原始字节。
// emergency：网关已判轮数超限，只保留最近 emergencyKeepTurns 轮。
//
// log 打开时**每条路径**都打一行（解析失败、已关闭、未识别形态也算）：
// 一行都没有就说明请求根本没走本插件的 loader.fetch，而不是计数或阈值的问题。
function prepareRequest(text, opts, { headers, handoffs, resumes, newSession, emergency = false } = {}) {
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
  let session
  if (opts.enabled && handoffs && (isResponses || Array.isArray(body.messages))) {
    // 从未轮换缓存键的原始请求取会话标识。只改发往 Pirten 的副本。
    const key = sessionKey(body, headers)
    session = { key, handoff: newSession ?? handoffs.get(key), codex: isCodexRequest(body, headers) }
  }
  const compacting = opts.enabled && headers && isCompactionRequest(body, headers)
  const hasCommands = resumes && session?.codex && (text.includes(HANDOFF_COMMAND) || text.includes(RESUME_PREFIX))
  if ((session?.handoff || compacting || hasCommands) && Array.isArray(body.input)) {
    body.input = splitCodexContext(body.input)
  }
  if (hasCommands) {
    const response = handleResumeCommands(body, session, resumes, opts)
    if (response) return { response }
    // 重试与再次交接使用已经还原的历史，避免在等待网络时再次兑换指令。
    session.restored = JSON.stringify(body)
  }
  if (compacting) {
    // 最后一项是宿主的摘要指令。先汇总完整历史，避免先折叠造成二次截断。
    const history = body.input.slice(0, -1)
    const summary = buildCompactionSummary(history, opts.maxDigestChars)
    debugLog(opts, `Codex 本地压缩：${history.length} 项 → ${summary.length} 字符`)
    return { response: localResponse(body, summary) }
  }

  if (isResponses) normalizeResponsesObject(body)
  // 保留原始 compaction 条目至交接点确定，随后再展开剩余的 Magpie 摘要。
  const prefix = session?.handoff && takeHandoffPrefix(body, session.handoff, opts)
  if (opts.enabled && Array.isArray(body.input)) body.input = body.input.map(expandMagpieSummary)
  const folded = foldRequestHistory(body, opts, emergency)
  const outgoing = folded ?? body
  if (prefix) outgoing[prefix.field] = prefix.items.concat(outgoing[prefix.field])
  if (session?.handoff) {
    headers = new Headers(headers)
    applySession(outgoing, headers, session.key, session.handoff, opts.rotateCacheKey)
  }
  if (isResponses || folded || session?.handoff) text = JSON.stringify(outgoing)
  return { text, headers, session }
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

function resetEscalations() {
  escalatedAt.clear()
}

// 单次请求最多重试一次。会话已满时，即使历史刚压缩过，也要开启新的上游会话。
async function handleTurnLimit(res, { send, request, originalText, headers, handoffs, resumes, turnGuard }) {
  const peek = await res.clone().text()
  const kind = limitKind(peek)
  if (!kind) return res
  if (kind === "session") {
    const { key, handoff } = request.session
    const newSession = nextSession(handoffs, key, handoff)
    debugLog(turnGuard, "会话累计调用已满，交接当前任务并重试一次")
    const history = request.session.restored ?? originalText
    const next = prepareRequest(history, turnGuard, { headers, handoffs, newSession })
    const retry = await send(next)
    if (retry.status !== 400 || !key || !request.session.codex || limitKind(await retry.clone().text()) !== "session") return retry
    debugLog(turnGuard, "交接重试仍达上限，生成本地续接指令")
    const body = JSON.parse(history)
    body.input = splitCodexContext(body.input)
    return offerResume(body, key, resumes, turnGuard, true)
  }

  // 历史轮数超限时保留原有流程，同一段历史最多交给宿主压缩一次。
  const requestText = request.text
  const key = conversationKey(requestText)
  const mayEscalate = !alreadyEscalated(key)
  const escalate = (gatewayText) => {
    markEscalated(key)
    return contextOverflowResponse(gatewayText)
  }
  const emergency = prepareRequestBody(requestText, turnGuard, true)

  if (turnGuard.onLimit === "compact" && mayEscalate) return escalate(peek)
  if (emergency === requestText) return mayEscalate ? escalate(peek) : res

  const retry = await send({ headers: request.headers, text: emergency })
  if (retry.status === 400) {
    const retryPeek = await retry.clone().text()
    if (limitKind(retryPeek) === "turns" && mayEscalate) return escalate(retryPeek)
  }
  return retry
}

// 探测一个模型能不能带工具调用。
//
// 网关按模型分上游账号池，池子会变：同一个模型今天能带工具、明天可能不能
// （换成了只支持 Chat Completions 的上游，就报
// "requires Responses for tool calls; this account only supports Chat Completions"）。
// 所以能力只能现测，不能写死在清单里。
//
// 用 tool_choice 强制调用来探测：只带 tools 而不强制，模型可以走纯文本回答，
// 网关的通道检查就不会触发（实测 tool_choice:none 在不支持工具的通道上也通过）。
//
// 返回 true / false；探测本身失败（限流、模型已不在池子里、网络问题）返回 null，
// 表示"这次没测出来"，调用方应保留原值而不是当成 false。
async function probeToolSupport(baseUrl, key, model, ua) {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": ua,
      },
      body: JSON.stringify({
        model,
        input: "probe",
        tools: [
          {
            type: "function",
            name: "probe_tool",
            description: "Tool support probe. Never call it.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        tool_choice: { type: "function", name: "probe_tool" },
        max_output_tokens: 16,
        // 网关只放行流式交互请求，非流式一律 403 batch_processing_not_allowed（实测）。
        stream: true,
      }),
    })
    // 探测只看通道是否接受这次请求，不用读完 SSE。
    if (res.ok) {
      await res.body?.cancel?.().catch?.(() => {})
      return true
    }
    const text = await res.text()
    let message = text
    try {
      message = JSON.parse(text)?.error?.message ?? text
    } catch {}
    // 明确的"不支持工具"才是 false。
    // 注意别把"模型不在账号池里"（not supported by any configured account）
    // 也算进去——那是"这次没测出来"，不是"这个模型不支持工具"。
    if (/only supports chat completions|does not support (tool|function)|tool[_ ]?call[s]? (is |are )?not (supported|available)|tools? (is |are )?not (supported|available|allowed)/i.test(message)) {
      return false
    }
    return null
  } catch {
    return null
  }
}

// 探测结果按 (网关, key, 模型) 缓存，TTL 6 小时：账号池不会几分钟一变，
// 没必要每次登录都重打一轮探测。
const PROBE_TTL_MS = 6 * 60 * 60 * 1000
const probeCache = new Map()

function cacheKey(baseUrl, key, model) {
  return `${baseUrl}\n${key}\n${model}`
}

function cachedProbe(baseUrl, key, model) {
  const hit = probeCache.get(cacheKey(baseUrl, key, model))
  if (!hit) return undefined
  if (Date.now() - hit.at > PROBE_TTL_MS) {
    probeCache.delete(cacheKey(baseUrl, key, model))
    return undefined
  }
  return hit.value
}

function rememberProbe(baseUrl, key, model, value) {
  if (value === null) return
  probeCache.set(cacheKey(baseUrl, key, model), { at: Date.now(), value })
}

// 一次最多 limit 个并发。
async function mapWithLimit(items, limit, fn) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++]
      await fn(item)
    }
  })
  await Promise.all(workers)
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
  // options.userAgent 可覆盖出站 User-Agent；默认使用一个兼容的 OpenCode 身份。
  const userAgent = resolveUserAgent(options?.userAgent)
  // options.turnGuard：false 关闭轮次折叠；对象覆盖阈值等参数（见 README）。
  const turnGuard = resolveTurnGuard(options?.turnGuard)
  const modelLimits = options?.modelLimits
  const handoffs = new Map()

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
      methods: [
        { type: "api", label: "Pirten API key", placeholder: "sk-…" },
      ],
      // 网关额度：/v1/usage 返回 quota {limit, used, remaining, unit}
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return { error: "没有登录", windows: [] }
        try {
          const res = await fetch(`${baseUrl}/usage`, {
            headers: { authorization: `Bearer ${auth.key}`, "user-agent": pickUserAgent(null, userAgent) },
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
        const resumes = new Map()
        return {
          baseURL: baseUrl,
          apiKey: auth.key,
          headers: { "User-Agent": pickUserAgent(null, userAgent) },
          async fetch(input, init) {
            const headers = new Headers(init?.headers)
            if (!headers.get("authorization")) headers.set("authorization", `Bearer ${auth.key}`)

            // Preserve the client's actual User-Agent when present; otherwise use the configured fallback.
            const incomingUa = headers.get("user-agent")
            const sentUa = incomingUa && !/^magpie\//i.test(incomingUa) ? incomingUa : pickUserAgent(null, userAgent)
            headers.set("user-agent", sentUa)

            const body = init?.body
            if (body == null || headers.get("content-type")?.includes("multipart")) {
              return fetch(input, { ...init, headers })
            }

            const bodyIsText = typeof body === "string"
            const originalText = bodyIsText ? body : new TextDecoder().decode(body)
            // 规范化、折叠或会话交接都会改变字节数，交给 fetch 按实际请求重新计算。
            headers.delete("content-length")
            const request = prepareRequest(originalText, turnGuard, { headers, handoffs, resumes })
            if (request.response) return request.response
            const send = (outgoing) => fetch(input, {
              ...init,
              headers: outgoing.headers,
              body: encodeBody(outgoing.text, bodyIsText),
            })
            return sendWithResume(request.session, async () => {
              const res = await send(request)
              if (res.status !== 400 || !request.session) return res
              return handleTurnLimit(res, { send, request, originalText, headers, handoffs, resumes, turnGuard })
            })
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        const ua = pickUserAgent(null, userAgent)
        let data
        try {
          data = await fetchModelRows(auth.key, { baseUrl, ua })
        } catch {
          return provider.models
        }
        return modelCatalog(data, modelLimits)
      },
    },
  }
}

// Backward-compatible alias for upstream integrations.
