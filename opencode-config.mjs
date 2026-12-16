import { fetchXingchiOpenCodeModels } from "./xingchi-template.mjs"

export const BASE_URL = "https://api.xingchiapi.com/v1"
// 星驰现在只放行较新的 OpenCode（实测 2026-12-16：2.5.1 起放行，2.4.0/2.4.5/2.5.0 被 403）。
export const DEFAULT_USER_AGENT = "opencode/2.5.1"
const FALLBACK = { context: 128000, output: 32768 }

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/
const NON_TEXT_MODEL = /^(?:gpt-image|dall-e|text-embedding|embedding|whisper|tts|sora|omni-moderation)(?:-|$)/i

function isTextModel(id, row) {
  if (typeof id !== "string" || !MODEL_ID.test(id) || NON_TEXT_MODEL.test(id)) return false
  if (id === "prototype" || Object.hasOwn(Object.prototype, id)) return false
  return [row?.modalities?.input, row?.modalities?.output].every(
    (types) => !Array.isArray(types) || !types.length || types.includes("text"),
  )
}

function gatewayLimit(row) {
  const context = row?.limit?.context ?? row?.context ?? row?.context_window ?? row?.context_length
  const output = row?.limit?.output ?? row?.output ?? row?.max_output_tokens
  if (!Number.isSafeInteger(context) || context <= 1) return FALLBACK
  if (Number.isSafeInteger(output) && output > 0 && output < context) return { context, output }
  return { context, output: Math.min(FALLBACK.output, Math.floor(context / 2)) }
}

function modelLimit(id, override = {}, defaults) {
  if (
    !override || typeof override !== "object" || Array.isArray(override) ||
    Object.keys(override).some((key) => !["context", "input", "output"].includes(key))
  ) {
    throw new Error(`modelLimits[${JSON.stringify(id)}] must contain only context, input, output`)
  }
  // Magpie 会把显式 input 作为 OpenCode 的窗口，不要从总窗口预扣输出上限。
  const { context = defaults.context, output = defaults.output, input } = override
  const limit = { context, output }
  if (input !== undefined) limit.input = input
  if (!Object.values(limit).every((n) => Number.isSafeInteger(n) && n > 0) || output >= context) {
    throw new Error(`modelLimits[${JSON.stringify(id)}] must use positive safe integers with output < context`)
  }
  if (input !== undefined && input > context - output) {
    throw new Error(`modelLimits[${JSON.stringify(id)}] requires input + output <= context`)
  }
  return limit
}

// Magpie 和直连导出共用过滤、去重、限额和推理档位；只在 Magpie 侧探测工具。
export function modelCatalog(rows, modelLimits = {}, templateModels = {}) {
  if (!Array.isArray(rows)) throw new Error("Xingchi returned an invalid model list")
  if (!modelLimits || typeof modelLimits !== "object" || Array.isArray(modelLimits)) {
    throw new Error("modelLimits must be an object keyed by model ID")
  }
  const models = {}
  for (const row of rows) {
    const id = typeof row === "string" ? row : row?.id
    if (!isTextModel(id, row) || Object.hasOwn(models, id)) continue
    const spec = templateModels[id]
    // 导出后 OpenCode 会展开 {env:...} / {file:...}，不要把网关提供的占位符写进配置。
    const name = [spec?.name, row?.display_name].find((v) => typeof v === "string" && v.trim() && !v.includes("{"))
    const levels = Array.isArray(row?.reasoning_levels) ? row.reasoning_levels : []
    const templateLevels = Object.keys(spec?.variants ?? {})
    const variants = (templateLevels.length ? templateLevels : levels).filter(
      (v) => typeof v === "string" && /^[a-z][a-z0-9_-]{0,31}$/i.test(v) && !Object.hasOwn(Object.prototype, v),
    )
    const input = Array.isArray(row?.modalities?.input)
      ? row.modalities.input.filter((value) => ["text", "image", "pdf", "audio", "video"].includes(value))
      : []
    models[id] = {
      id,
      name: name?.trim() ?? id,
      limit: modelLimit(id, modelLimits[id], spec?.limit ?? gatewayLimit(row)),
      reasoning: variants.some((level) => level !== "none") || row?.reasoning === true,
      tool_call: row?.tool_call !== false,
      modalities: { input: input.length ? input : ["text"] },
      variants: Object.fromEntries(variants.map((level) => [level, {}])),
    }
  }
  return models
}

export function buildOpenCodeConfig(rows, { modelLimits, templateModels = {} } = {}) {
  const models = {}
  for (const entry of Object.values(modelCatalog(rows, modelLimits, templateModels))) {
    const { id, name, limit, variants, modalities } = entry
    const effort = Object.keys(variants).filter((level) => level !== "none")
    const reasoning = { supported: entry.reasoning }
    if (variants.none) reasoning.toggle = true
    if (effort.length) reasoning.effort = effort
    models[id] = {
      name,
      limit,
      body: { store: false },
      capabilities: { tools: entry.tool_call, input: modalities.input, output: ["text"], reasoning },
    }
  }
  const ids = Object.keys(models)
  if (!ids.length) throw new Error("This API key has no usable text models in its Xingchi account group")

  return {
    $schema: "https://opencode.ai/config.json",
    model: `xingchi/${ids[0]}`,
    providers: {
      xingchi: {
        name: "星驰 Xingchi",
        package: "@opencode/ai/providers/openai/responses",
        env: ["XINGCHI_API_KEY"],
        settings: { baseURL: BASE_URL },
        headers: { "User-Agent": DEFAULT_USER_AGENT },
        models,
      },
    },
  }
}

export async function fetchModelRows(apiKey, { baseUrl = BASE_URL, ua = DEFAULT_USER_AGENT, fetchImpl = fetch } = {}) {
  if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey.trim())) {
    throw new Error("Enter a valid Xingchi API key")
  }
  const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
    credentials: "omit",
    headers: { authorization: `Bearer ${apiKey.trim()}`, "user-agent": ua },
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Xingchi rejected the API key (HTTP ${response.status})`)
    }
    throw new Error(`Could not load Xingchi models (HTTP ${response.status})`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error("Xingchi returned an invalid model-list response")
  }
  if (!Array.isArray(payload?.data)) throw new Error("Xingchi returned an invalid model list")
  return payload.data
}

export async function fetchOpenCodeConfig(apiKey, { fetchImpl, modelLimits, templateOnly = false } = {}) {
  const rows = templateOnly ? null : await fetchModelRows(apiKey, { fetchImpl })
  if (rows?.length === 0) throw new Error("This API key has no usable text models in its Xingchi account group")
  let templateModels = {}
  try {
    templateModels = await fetchXingchiOpenCodeModels({ fetchImpl })
  } catch (error) {
    // --template 没有网关行可退；正常导出退回网关返回的规格。
    if (templateOnly) throw error
  }
  return buildOpenCodeConfig(rows ?? Object.keys(templateModels), { modelLimits, templateModels })
}
