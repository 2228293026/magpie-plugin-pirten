// Pirten is a standard OpenAI Responses-compatible endpoint.
export const BASE_URL = "https://free.pirten.com/v1"
export const DEFAULT_USER_AGENT = "opencode/2.5.1"
const FALLBACK = { context: 128000, output: 32768 }
const ASTRA_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]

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
  if (!Array.isArray(rows)) throw new Error("Pirten returned an invalid model list")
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
    // Pirten 的 /models 可能只给出 Astra 的名称，Magpie 的插件默认档位会漏掉持续模式。
    if (id === "gpt-6.3-astra" && row?.reasoning !== false && !variants.length) {
      variants.push(...ASTRA_REASONING_LEVELS)
    }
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
  if (!ids.length) throw new Error("This API key has no usable text models in Pirten")

  return {
    $schema: "https://opencode.ai/config.json",
    model: `pirten/${ids[0]}`,
    providers: {
      pirten: {
        name: "Pirten Free API",
        package: "@opencode/ai/providers/openai/responses",
        env: ["PIRTEN_API_KEY"],
        settings: { baseURL: BASE_URL },
        headers: { "User-Agent": DEFAULT_USER_AGENT },
        models,
      },
    },
  }
}

// 供应商设置优先于客户端同名请求头。未指定时保留客户端的身份。
export function pirtenHeaders(apiKey, { ua = DEFAULT_USER_AGENT, headers } = {}, incoming) {
  const result = new Headers(incoming)
  if (!result.get("authorization")) result.set("authorization", `Bearer ${apiKey}`)
  const agent = result.get("user-agent")
  if (!agent || /^magpie\//i.test(agent)) result.set("user-agent", ua)
  for (const [name, value] of new Headers(headers)) result.set(name, value)
  return result
}

export async function fetchModelRows(apiKey, { baseUrl = BASE_URL, ua, headers, fetchImpl = fetch } = {}) {
  if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey.trim())) {
    throw new Error("Enter a valid Pirten API key")
  }
  const response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, {
    credentials: "omit",
    headers: pirtenHeaders(apiKey.trim(), { ua, headers }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Pirten rejected the API key (HTTP ${response.status})`)
    }
    throw new Error(`Could not load Pirten models (HTTP ${response.status})`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error("Pirten returned an invalid model-list response")
  }
  if (!Array.isArray(payload?.data)) throw new Error("Pirten returned an invalid model list")
  return payload.data
}

export async function fetchOpenCodeConfig(apiKey, { fetchImpl, modelLimits, templateOnly = false, baseUrl = BASE_URL } = {}) {
  if (templateOnly) throw new Error("Pirten model specs are supplied by the models endpoint")
  const rows = await fetchModelRows(apiKey, { fetchImpl, baseUrl })
  if (rows.length === 0) throw new Error("This API key has no usable text models in Pirten")
  return buildOpenCodeConfig(rows, { modelLimits })
}
