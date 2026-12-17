// magpie / OpenCode provider plugin: 星驰 (api.xingchiapi.com)
//
// 三个网关特性必须在这里处理：
//
// 1) UA 白名单：网关按 User-Agent 的第一段（"/" 之前）判定客户端，只放行
//    真实的编程客户端。实测规则：
//      - 只看第一段，版本号不参与校验（opencode/任意版本都放行，zzz/ 拒绝）；
//      - 大小写不敏感（OPENCODE/1.0 与 opencode/1.0 都放行）；
//      - 必须是 "<token>/..." 的形式，单独的 "opencode" 被拒。
//    网关自报的支持列表（Codex、Kilo、Roo、Copilot、Grok 等）与实际放行集
//    不一致——codex_cli_rs、kilo、roo、copilot、grok-cli 实测都被 403 拒绝。
//    Bun 默认发 "Bun/x.y.z"，不在名单里，会被 client_not_allowed 拒绝。
//    所以每次请求优先原样带上游 agent 的真实 UA（插件 config 钩子打开
//    passthrough，让 Magpie 把 agent 的请求头透传给 fetch）；拿不到真实 UA
//    （例如 Magpie 翻译请求时写成 magpie/<版本>）或真实 UA 被 403 client_not_allowed
//    拒绝时，再按原先逻辑回退到 options.userAgent / 默认 UA。
//
// 2) 协议：网关不支持 Responses 的 store / previous_response_id 链式
//    （previous_response_id is not available for this user），并且会把
//    input 数组里的 system / developer 角色丢掉——只发这些角色时上游会报
//    "One of input or previous_response_id ... must be provided"。
//    因此这里强制 store:false、删掉 previous_response_id，并把 system/developer
//    消息提升成 instructions。
//
// 3) 轮次上限：网关按请求体里连续的模型输出块计数，满 100 轮直接 400。
//    每轮全量回放（store:false）意味着请求体里带着整段历史，所以在 fetch 里
//    把超阈值的早期轮次折叠成摘要；网关仍判超限时紧急折叠并重试一次。
//    详见下面「轮次上限」一节。

import { BASE_URL, DEFAULT_USER_AGENT, fetchModelRows, modelCatalog } from "./opencode-config.mjs"
import { createTemplateLoader } from "./xingchi-template.mjs"

const PROVIDER = "xingchi"

// 网关放行的客户端 token（UA 的 "<token>/" 位置，实测）。
const ALLOWED_UA_TOKENS = new Set([
  "claude-cli",
  "claude-code",
  "opencode",
  "omp",
  "pi",
  "cline",
  "cursor",
  "trae",
  "qoder",
  "minis",
  "zcode",
  "hermes",
  "hermes-agent",
  "workbuddy",
  "deepseek-harness",
  "kilo-code",
  "roo-code",
])

// 真实客户端的 User-Agent 预设：客户端名与版本格式都取自客户端本身。
// 版本要跟着网关的白名单走（实测 2026-12-16）：OpenCode 要求 ≥2.5.1（2.4.0/2.4.5/2.5.0
// 及所有 1.x 被 403），omp 要求 ≥19.0.0（18.x 被 403）；默认值由 opencode-config.mjs 提供
// （当前 2.5.1）。claude 预设保留但当前会被网关拒绝（不支持 Claude Code 跨协议），选中后由 403 回退兜住。
const UA_PRESETS = {
  opencode: DEFAULT_USER_AGENT,
  claude: "claude-cli/2.1.327 (external, cli)",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/19.7.0",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

// 网关按"客户端名 + 版本"放行，Claude Code 跨协议一律拒。版本下限取实测放行的最低版本：
// OpenCode 2.5.1，omp 19.0.0。
const OPENCODE_MIN_VERSION = [2, 5, 1]
const OMP_MIN_VERSION = [19, 0, 0]
const CROSS_PROTOCOL_TOKENS = new Set(["claude-cli", "claude-code"])

function uaVersionParts(ua) {
  const slash = String(ua ?? "").indexOf("/")
  if (slash < 0) return null
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(ua).slice(slash + 1).trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function versionAtLeast(parts, min) {
  if (!parts) return false
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== min[i]) return parts[i] > min[i]
  }
  return true
}

const DEFAULT_UA_KEY = "opencode"
const DEFAULT_UA = UA_PRESETS[DEFAULT_UA_KEY]

function uaToken(ua) {
  if (!ua) return null
  const slash = ua.indexOf("/")
  if (slash <= 0) return null
  return ua.slice(0, slash).trim().toLowerCase()
}

// options.userAgent 可以是预设名（opencode / claude / cline / cursor / omp /
// pi / kilo / roo），也可以是完整的 UA 字符串（"claude-cli/2.1.327 (external, cli)"）。
function resolveUserAgent(option) {
  if (!option) return null
  const preset = UA_PRESETS[String(option).trim().toLowerCase()]
  if (preset) return preset
  return uaToken(option) ? String(option) : null
}

// 网关放不放行这条 UA：客户端名在白名单里、版本够新、不是跨协议调用。
function isAcceptableUserAgent(ua) {
  const token = uaToken(ua)
  if (!token || !ALLOWED_UA_TOKENS.has(token)) return false
  if (CROSS_PROTOCOL_TOKENS.has(token)) return false
  if (token === "opencode") return versionAtLeast(uaVersionParts(ua), OPENCODE_MIN_VERSION)
  if (token === "omp") return versionAtLeast(uaVersionParts(ua), OMP_MIN_VERSION)
  return true
}

function pickUserAgent(current, override) {
  // 显式配置的 UA 一定用（被拒了有 403 回退兜底）。
  if (override && uaToken(override)) return override
  if (isAcceptableUserAgent(current)) return current
  return DEFAULT_UA
}

// 客户端请求里的真实 UA；Magpie 翻译请求或自己构造请求时会写成 magpie/<版本>，
// 这时拿不到客户端真实 UA，返回 null。
function clientUserAgent(ua) {
  if (!ua) return null
  const value = String(ua).trim()
  if (!value || uaToken(value) === "magpie") return null
  return value
}

// 真实 UA 用不了时按原先逻辑回退：先显式配置的 userAgent（预设或完整字符串），
// 再默认 UA，去重且不重复当前已试过的值。
function fallbackUserAgents(current, override) {
  const out = []
  for (const candidate of [pickUserAgent(null, override), DEFAULT_UA]) {
    if (!candidate || candidate === current || out.includes(candidate)) continue
    out.push(candidate)
  }
  return out
}

// 网关用 403 + client_not_allowed 拒绝 UA；其他 403（例如 batch_processing_not_allowed）不回退。
async function isClientNotAllowedResponse(res) {
  if (res.status !== 403) return false
  try {
    return (await res.clone().text()).includes("client_not_allowed")
  } catch {
    return false
  }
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
// 网关对单个会话的模型回复轮数有硬上限（报 "当前会话模型已回复 100 轮"），
// 按请求体里连续的模型输出块无状态计数。插件每轮全量回放上下文（store:false），
// 所以在 fetch 里把超出阈值的早期轮次折叠成一段摘要就能续跑，客户端本地历史不动。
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

function buildResponsesDigest(foldedItems, meta, opts) {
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
  return renderDigest({ userTexts, assistantTexts, toolLogs, files }, meta, opts)
}

function buildChatDigest(foldedMsgs, meta, opts) {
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
  return renderDigest({ userTexts, assistantTexts, toolLogs, files }, meta, opts)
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
  if (MODEL_ITEM_TYPES.has(item.type) || OUTPUT_ITEM_TYPES.has(item.type)) return true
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
    : { type: "message", role: "user", content: [{ type: "input_text", text: buildResponsesDigest(foldedItems, meta, opts) }] }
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
    : { role: "user", content: buildChatDigest(foldedMsgs, meta, opts) }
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
  if (opts.log) console.log(`[xingchi turn-guard] ${message}`)
}

// 出网关前的请求体处理：协议改写 + 轮次折叠，只解析一次。
// 解析失败、非对话请求体、以及没触发折叠的 chat 请求体都原样返回（字节不变）。
// emergency：网关已判轮数超限，只保留最近 emergencyKeepTurns 轮。
//
// log 打开时**每条路径**都打一行（解析失败、已关闭、未识别形态也算）：
// 一行都没有就说明请求根本没走本插件的 loader.fetch，而不是计数或阈值的问题。
function prepareRequestBody(text, opts, emergency = false) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    debugLog(opts, "请求体不是 JSON，未处理")
    return text
  }
  if (!body || typeof body !== "object") {
    debugLog(opts, "请求体不是对象，未处理")
    return text
  }

  const isResponses = "input" in body
  if (isResponses) normalizeResponsesObject(body)
  // 没折叠时的返回值：Responses 形态要带上协议改写，chat 形态保持原文字节。
  const unchanged = () => (isResponses ? JSON.stringify(body) : text)

  if (!opts.enabled && !emergency) {
    debugLog(opts, "已关闭（turnGuard: false），未折叠")
    return unchanged()
  }
  if (opts.onLimit === "compact" && !emergency) {
    // 交给宿主压缩：这里必须原样发出去，让网关自己判超限。
    debugLog(opts, `compact 模式：不折叠，等网关判定（当前 ${countTurns(body) ?? "?"} 轮）`)
    return unchanged()
  }

  const folded = foldBody(body, opts, emergency)
  if (!folded) {
    const total = countTurns(body)
    debugLog(opts, total === null ? "未识别对话形态，未折叠" : `计数 ${total} 轮（阈值 ${opts.maxTurns}），未折叠`)
    return unchanged()
  }

  const kind = emergency ? "emergency" : opts.mode
  debugLog(opts, `${kind}: ${folded.totalTurns} 轮 → 折叠前 ${folded.cutTurns} 轮（epoch ${folded.epoch}）`)
  return JSON.stringify(folded.body)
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

// 网关判轮数超限后的处理；这次响应与轮数无关时返回 null。
//
// 升级链：紧急折叠后重试一次；重试后仍超限（网关按会话而不是按请求体计数时，折叠请求体
// 无解），或者已经没得可折了 → 把超限伪装成上下文溢出交回宿主，由宿主压缩会话后重试。
// 同一段历史只交宿主一次：宿主不认这个错误、或压缩没降轮数而原样重试时，再交只会空转，
// 这时退回紧急折叠（折叠不了就交回网关的真实 400）。
async function handleTurnLimit(res, { input, init, headers, requestText, bodyIsText, turnGuard }) {
  if (res.status !== 400 || requestText === null || !turnGuard.enabled) return null
  const peek = await res.clone().text()
  if (!TURN_LIMIT_RE.test(peek)) return null

  const key = conversationKey(requestText)
  const mayEscalate = !alreadyEscalated(key)
  const escalate = (gatewayText) => {
    markEscalated(key)
    return contextOverflowResponse(gatewayText)
  }
  const emergency = prepareRequestBody(requestText, turnGuard, true)

  if (turnGuard.onLimit === "compact" && mayEscalate) return escalate(peek)
  if (emergency === requestText) return mayEscalate ? escalate(peek) : null

  const retry = await fetch(input, { ...init, headers, body: encodeBody(emergency, bodyIsText) })
  if (retry.status === 400) {
    const retryPeek = await retry.clone().text()
    if (TURN_LIMIT_RE.test(retryPeek) && mayEscalate) return escalate(retryPeek)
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
    const res = await fetch(`${baseUrl}/responses`, {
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

// ── 每日签到（面板 JWT）────────────────────────────────────────────────────
// 签到接口在面板 /api/v1/user/checkin 下，鉴权走网页登录的 JWT；拿 API key 调会被判
// INVALID_TOKEN（实测）。宿主每个北京日为每个已登录账号调一次 auth.checkin。

const PANEL_TIMEOUT_MS = 10000

function panelBaseFrom(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

function panelTokenOf(auth) {
  return String(auth?.panelToken ?? auth?.metadata?.panelToken ?? auth?.metadata?.accessToken ?? "").trim()
}

function panelRefreshTokenOf(auth) {
  return String(auth?.refresh ?? auth?.metadata?.refreshToken ?? "").trim()
}

// 面板响应是 {code, message, reason, data} 包一层；code 为 0 或缺省才算成功。
async function panelRequest(panelBase, path, { token, method = "GET", body, ua } = {}) {
  const headers = { accept: "application/json" }
  if (token) headers.authorization = `Bearer ${token}`
  if (ua) headers["user-agent"] = ua
  if (body !== undefined) headers["content-type"] = "application/json"
  const res = await fetch(`${panelBase}/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(PANEL_TIMEOUT_MS),
  })
  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const envelope = parsed && typeof parsed === "object" ? parsed : {}
  return {
    status: res.status,
    ok: res.ok,
    code: envelope.code,
    data: "data" in envelope ? envelope.data : parsed,
    reason: envelope.reason,
    message: envelope.message,
  }
}

function panelSucceeded(res) {
  return res.ok && (res.code === undefined || res.code === 0)
}

async function refreshPanelSession(panelBase, refreshToken, ua) {
  if (!refreshToken) return null
  try {
    const res = await panelRequest(panelBase, "/auth/refresh", { method: "POST", body: { refresh_token: refreshToken }, ua })
    if (!panelSucceeded(res)) return null
    const accessToken = res.data?.access_token
    if (typeof accessToken !== "string" || !accessToken) return null
    return { accessToken, refreshToken: res.data?.refresh_token ?? refreshToken }
  } catch {
    return null
  }
}

// 续期后的令牌写回账号；宿主没给写回通道就不写，调用方不因此失败。
async function persistPanelTokens(input, auth, next) {
  const updated = {
    ...auth,
    ...(auth?.panelToken !== undefined ? { panelToken: next.accessToken } : {}),
    ...(auth?.refresh !== undefined ? { refresh: next.refreshToken } : {}),
    metadata: { ...(auth?.metadata ?? {}), accessToken: next.accessToken, panelToken: next.accessToken, refreshToken: next.refreshToken },
  }
  try {
    if (typeof input?.client?.auth?.set === "function") {
      await input.client.auth.set({ path: { id: PROVIDER }, body: updated })
    } else if (typeof input?.setAuth === "function") {
      await input.setAuth(updated)
    } else if (typeof input?.auth?.set === "function") {
      await input.auth.set({ path: { id: PROVIDER }, body: updated })
    }
  } catch {}
}

// 与网页「使用 API 密钥」相同，先定位当前 key，再看它的分组平台。
// 不把 key 放进查询串，不把另一把 key 的分组当成当前 key；私密清单不进入公开模板缓存。
async function findPanelKey({ panelBase, auth, ua, input }) {
  let token = panelTokenOf(auth)
  let renewed = false
  const pageSize = 100
  for (let page = 1; page <= 100; page++) {
    const read = () => panelRequest(panelBase, `/keys?page=${page}&page_size=${pageSize}`, { token, ua })
    let res = await read()
    if (res.status === 401 && !renewed) {
      renewed = true
      const next = await refreshPanelSession(panelBase, panelRefreshTokenOf(auth), ua)
      if (!next) throw new Error("Xingchi web session expired")
      token = next.accessToken
      await persistPanelTokens(input, auth, next)
      res = await read()
    }
    if (!panelSucceeded(res) || !Array.isArray(res.data?.items)) {
      throw new Error("Could not read Xingchi's API key page")
    }
    const key = res.data.items.find((item) => item?.key === auth.key.trim())
    if (key) return key
    const pages = res.data.pages
    const lastPage = Number.isSafeInteger(pages) && pages >= 0 ? page >= pages : res.data.items.length < pageSize
    if (lastPage) break
  }
  return null
}

function checkinStatusVerdict(status) {
  if (!status || typeof status !== "object") return "invalid"
  if (status.enabled === false) return "inactive"
  if (status.claimed_today === true || status.checked_in === true || status.can_checkin === false) return "done"
  return "claim"
}

function alreadyClaimed(reason, message) {
  return reason === "CHECKIN_ALREADY_CLAIMED" || /已签|already/i.test(String(message ?? ""))
}

// 查状态 → 没签就领 → 映射成宿主要的 outcome（inactive / done / claimed / failed）。
async function runPanelCheckin({ panelBase, ua, auth, input }) {
  let token = panelTokenOf(auth)
  if (!token) return { outcome: "inactive", message: "该账号没有网页令牌，无法签到：请用「Xingchi 网页令牌」方式登录" }

  const read = () => panelRequest(panelBase, "/user/checkin", { token, ua })
  let state
  try {
    state = await read()
  } catch (err) {
    return { outcome: "failed", message: `无法访问面板：${err?.message ?? err}` }
  }
  if (state.status === 401) {
    const renewed = await refreshPanelSession(panelBase, panelRefreshTokenOf(auth), ua)
    if (!renewed) return { outcome: "failed", message: "网页会话已过期且无法续期，请重新登录（magpie plugin login xingchi）" }
    token = renewed.accessToken
    await persistPanelTokens(input, auth, renewed)
    try {
      state = await read()
    } catch (err) {
      return { outcome: "failed", message: `无法访问面板：${err?.message ?? err}` }
    }
  }
  if (!panelSucceeded(state)) return { outcome: "failed", message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}` }

  const status = state.data && typeof state.data === "object" ? state.data : {}
  const verdict = checkinStatusVerdict(status)
  if (verdict === "invalid") return { outcome: "failed", message: "签到状态返回异常" }
  if (verdict === "inactive") return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
  if (verdict === "done") {
    const total = typeof status.total_count === "number" ? status.total_count : undefined
    return {
      outcome: "done",
      ...(typeof status.streak === "number" ? { streak: status.streak } : {}),
      message: `今天已签到${total ? `，累计 ${total} 次` : ""}`,
    }
  }

  let claim
  try {
    claim = await panelRequest(panelBase, "/user/checkin", { method: "POST", token, ua })
  } catch (err) {
    return { outcome: "failed", message: `无法访问面板：${err?.message ?? err}` }
  }
  if (alreadyClaimed(claim.reason, claim.message)) return { outcome: "done", message: "今天已经签过到了" }
  if (!panelSucceeded(claim)) return { outcome: "failed", message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}` }

  const amount = Number(claim.data?.amount ?? status.amount)
  const result = {
    outcome: "claimed",
    ...(Number.isFinite(amount) ? { credit: amount } : {}),
    message: `签到成功，获得 ${Number.isFinite(amount) ? amount : 0} 额度`,
  }
  if (typeof status.next_claim_at === "string" && status.next_claim_at) result.until = status.next_claim_at
  return result
}

// 账号标识：面板 /auth/me 不给 email 时用令牌指纹（只留前 16 位十六进制，不存令牌本身），
// 同一令牌重登得到同一个 id，多账号不会撞在一起。
async function tokenFingerprintId(token) {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token)))
    const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
    return `token-${hex.slice(0, 16)}`
  } catch {
    return undefined
  }
}

// 网页会话保存在账号的 localStorage 令牌里，用于读取当前 API key 对应的密钥脚本；API key 用于实际请求。
function tokenLoginMethod({ panelBase, ua }) {
  return {
    type: "api",
    label: "Xingchi 网页令牌（可自动签到）",
    prompts: [
      { type: "password", key: "accessToken", message: "网页 access_token", placeholder: "localStorage 的 auth_token" },
      { type: "password", key: "refreshToken", message: "refresh_token（可选，用于自动续期）", placeholder: "localStorage 的 refresh_token" },
      { type: "password", key: "apiKey", message: "API key（发请求用，必填）", placeholder: "sk-…" },
    ],
    async authorize(inputs) {
      const accessToken = String(inputs?.accessToken ?? "").trim()
      const refreshToken = String(inputs?.refreshToken ?? "").trim()
      const key = String(inputs?.apiKey ?? "").trim()
      if (!accessToken) return { type: "failed", error: "缺少 access_token" }
      if (!key) return { type: "failed", error: "缺少 API key（签到用网页令牌，发请求用 API key）" }

      let email
      try {
        const me = await panelRequest(panelBase, "/auth/me", { token: accessToken, ua })
        if (!panelSucceeded(me)) return { type: "failed", error: `网页令牌无效：${me.message ?? `HTTP ${me.status}`}` }
        email = typeof me.data?.email === "string" ? me.data.email : undefined
      } catch (err) {
        return { type: "failed", error: `无法访问面板：${err?.message ?? err}` }
      }

      const accountId = email ?? (await tokenFingerprintId(accessToken))
      return {
        type: "success",
        key,
        ...(accountId ? { accountId } : {}),
        metadata: { ...(email ? { email } : {}), accessToken, panelToken: accessToken, refreshToken },
      }
    },
  }
}

export const _internal = {
  normalizeResponsesBody,
  pickUserAgent,
  resolveUserAgent,
  clientUserAgent,
  fallbackUserAgents,
  uaToken,
  probeToolSupport,
  mapWithLimit,
  ALLOWED_UA_TOKENS,
  UA_PRESETS,
  DEFAULT_UA,
  prepareRequestBody,
  resolveTurnGuard,
  segmentTurns,
  TURN_GUARD_DEFAULTS,
  TURN_LIMIT_RE,
  conversationKey,
  markEscalated,
  resetEscalations,
}

export const XingchiPlugin = async (input, options) => {
  const baseUrl = options?.baseUrl ?? BASE_URL
  // options.userAgent：预设名或完整 UA 字符串，作为拿不到真实 UA 或真实 UA
  // 被拒时的回退值；请求里能拿到的客户端真实 UA 总是优先原样发送。
  const userAgent = resolveUserAgent(options?.userAgent)
  // options.turnGuard：false 关闭轮次折叠；对象覆盖阈值等参数（见 README）。
  const turnGuard = resolveTurnGuard(options?.turnGuard)
  const modelLimits = options?.modelLimits
  const loadTemplate = createTemplateLoader()
  const panelBase = panelBaseFrom(baseUrl)
  // options.checkinEnabled：false 时宿主调签到直接返回 inactive，不发请求。
  const checkinEnabled = options?.checkinEnabled !== false

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // 此钩子也会在宿主加载其他插件时运行；等到列出星驰模型时才联网。
      cfg.provider[PROVIDER] ??= {
        name: "星驰 Xingchi",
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
        { type: "api", label: "Xingchi API key", placeholder: "sk-…" },
        tokenLoginMethod({ panelBase, ua: pickUserAgent(null, userAgent) }),
      ],
      // 每日签到：宿主每个北京日调一次。只有带网页令牌的账号能签。
      async checkin(getAuth) {
        if (!checkinEnabled) return { outcome: "inactive", message: "已在插件选项里关闭自动签到（checkinEnabled=false）" }
        return runPanelCheckin({ panelBase, ua: pickUserAgent(null, userAgent), auth: await getAuth(), input })
      },
      // 网关额度：/v1/usage 返回 quota {limit, used, remaining, unit}
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return { error: "没有登录", windows: [] }
        try {
          const res = await fetch(`${baseUrl}/usage`, {
            headers: { authorization: `Bearer ${auth.key}`, "user-agent": pickUserAgent(null, userAgent) },
          })
          if (!res.ok) return { error: `星驰 answered ${res.status}`, windows: [] }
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
        return {
          baseURL: baseUrl,
          apiKey: auth.key,
          headers: { "User-Agent": pickUserAgent(null, userAgent) },
          async fetch(input, init) {
            let headers = new Headers(init?.headers)
            if (!headers.get("authorization")) headers.set("authorization", `Bearer ${auth.key}`)

            // 客户端真实 UA 优先原样透传；已知会被网关拒的（旧 OpenCode、Claude Code、
            // 不在白名单的客户端）先用规则挡掉，不白吃一次 403；拿不到真实 UA（Magpie
            // 翻译时写成 magpie/<版本>，或客户端没带 UA）时同样走配置 UA / 默认 UA。
            const incomingUa = headers.get("user-agent")
            const realUa = clientUserAgent(incomingUa)
            let sentUa = realUa && isAcceptableUserAgent(realUa) ? realUa : pickUserAgent(null, userAgent)
            headers.set("user-agent", sentUa)

            let body = init?.body
            // 无 body 的请求（GET 等）没有可重放内容，403 回退也要能重试。
            let replayable = body == null
            let requestText = null
            const bodyIsText = typeof body === "string"
            if (body != null && !headers.get("content-type")?.includes("multipart")) {
              const text = bodyIsText ? body : new TextDecoder().decode(body)
              requestText = prepareRequestBody(text, turnGuard)
              body = encodeBody(requestText, bodyIsText)
              replayable = true
            }

            let res = await fetch(input, { ...init, headers, body })

            // 真实 UA 被网关拒绝时，按原先逻辑回退到配置的 UA、再回退默认 UA。
            if (res.status === 403 && replayable && (await isClientNotAllowedResponse(res))) {
              for (const fallbackUa of fallbackUserAgents(sentUa, userAgent)) {
                const retryHeaders = new Headers(headers)
                retryHeaders.set("user-agent", fallbackUa)
                headers = retryHeaders
                sentUa = fallbackUa
                res = await fetch(input, { ...init, headers, body })
                if (!(await isClientNotAllowedResponse(res))) break
              }
            }

            // 网关判轮数超限：紧急折叠重试，仍超限就交回宿主压缩（见 handleTurnLimit）。
            const turnLimited = await handleTurnLimit(res, { input, init, headers, requestText, bodyIsText, turnGuard })
            return turnLimited ?? res
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth, refresh = false } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        const ua = pickUserAgent(null, userAgent)
        let data
        let templateModels
        let fromKeyScript = false
        let templateAttempted = false

        // 通过网页会话登录时，以当前 key 的「使用 API 密钥 → OpenCode」脚本为准，
        // 不再让 /v1/models 的短清单把脚本里的模型裁掉。本站脚本按分组平台生成。
        if (panelTokenOf(auth)) {
          try {
            const key = await findPanelKey({ panelBase, auth, ua, input })
            if (key?.group?.platform === "openai" && key.group.claude_code_only !== true) {
              templateAttempted = true
              templateModels = await loadTemplate(refresh)
              data = Object.keys(templateModels)
              fromKeyScript = true
            } else {
              console.warn("[xingchi] 网页未找到当前 API key 的 OpenAI 使用脚本，退回 /v1/models。")
            }
          } catch {
            console.warn("[xingchi] 无法读取当前 API key 的网页使用脚本，退回 /v1/models；请检查网页会话。")
          }
        }

        // 没有网页会话、匹配不到当前 key 或脚本读取失败时，保持原来的清单逻辑。
        if (!fromKeyScript) {
          try {
            data = await fetchModelRows(auth.key, { baseUrl, ua })
          } catch {
            return provider.models
          }
          if (!templateAttempted) {
            try {
              templateModels = await loadTemplate(refresh)
            } catch {
              console.warn("[xingchi] 无法读取星驰 OpenCode 模板，暂用网关提供的规格或保守默认值。")
            }
          }
        }
        const out = modelCatalog(data, modelLimits, templateModels)

        // 逐个实测工具调用能力（缓存 6 小时）。探测失败就保持原值。
        // 探测是真请求，一次最多几个并发，别把网关打出限流。
        await mapWithLimit(Object.keys(out), 4, async (id) => {
          const cached = cachedProbe(baseUrl, auth.key, id)
          if (cached !== undefined) {
            out[id].tool_call = cached
            return
          }
          const probed = await probeToolSupport(baseUrl, auth.key, id, ua)
          if (probed === null) return
          rememberProbe(baseUrl, auth.key, id, probed)
          out[id].tool_call = probed
        })

        // 可选展示模板中其他型号。只探测清单确认的模型，避免为未开通的型号发请求。
        if (!fromKeyScript && options?.includeTemplateModels === true && templateModels) {
          const listed = new Set(data.map((row) => typeof row === "string" ? row : row?.id))
          const extra = Object.keys(templateModels).filter((id) => !listed.has(id))
          for (const model of Object.values(modelCatalog(extra, modelLimits, templateModels))) {
            out[model.id] = { ...model, name: `${model.name}（仅模板）`, tag: "当前 key 未列出" }
          }
        }
        return out
      },
    },
  }
}
