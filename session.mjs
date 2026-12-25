// 每个登录独立记录宿主会话对应的上游调用次数、窗口和历史边界。
const SESSION_HEADERS = ["session-id", "session_id", "x-session-id", "x-codex-session-id"]
const THREAD_HEADERS = ["thread-id", "thread_id"]
const CODEX_METADATA = "x-codex-turn-metadata"
const WINDOW_ID = "x-codex-window-id"
const MAX_SESSIONS = 500
// Pirten 建议在第 78–80 次调用时交接，给并发请求和已有会话留出余量。
const CODEX_HANDOFF_AFTER = 80

function readMetadata(value) {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function firstHeader(headers, names) {
  for (const name of names) {
    const value = headers.get(name)
    if (value) return value
  }
}

function sessionKey(body, headers, codex) {
  const client = body.client_metadata
  const metadata = readMetadata(client?.[CODEX_METADATA] ?? headers.get(CODEX_METADATA))
  const thread = client?.thread_id || metadata?.thread_id || firstHeader(headers, THREAD_HEADERS) || body.thread_id
  // Codex 的子线程可能共享父会话 ID，但会分别回放不同的历史。
  if (codex && typeof thread === "string" && thread) return thread
  const session = firstHeader(headers, SESSION_HEADERS) || client?.session_id || body.session_id
  if (typeof session === "string" && session) return session
  const fallback = metadata?.session_id || thread || headers.get("x-magpie-session") || body.prompt_cache_key
  return typeof fallback === "string" && fallback ? fallback : null
}

function remember(sessions, key, upstream) {
  if (key) {
    sessions.delete(key)
    sessions.set(key, upstream)
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
  }
  return upstream
}

export function sessionForRequest(sessions, body, headers, digest, newSession) {
  const codex = Array.isArray(body.input) && Boolean(body.client_metadata?.[CODEX_METADATA] ||
    body.client_metadata?.[WINDOW_ID] || headers.has(CODEX_METADATA) || headers.has(WINDOW_ID) ||
    headers.get("x-magpie-caller-agent") === "codex" || /^codex(?:[_/-]|$)/i.test(headers.get("user-agent")))
  const key = sessionKey(body, headers, codex)
  let upstream = newSession ?? sessions.get(key)
  if (codex && key && !upstream) upstream = remember(sessions, key, { calls: 0 })
  if (codex && upstream?.calls >= CODEX_HANDOFF_AFTER) {
    upstream = nextSession(sessions, { key, upstream }, digest === "summary")
  }
  return { key, upstream, codex }
}

export function nextSession(sessions, { key, upstream }, fresh = false) {
  const current = sessions.get(key)
  // 并发请求可能同时收到旧会话的 400，只建立一个后继会话。
  if (current && current !== upstream) return current
  return remember(sessions, key, { calls: 0, id: crypto.randomUUID(), fresh })
}

// Codex 的窗口序号、窗口 UUID 和会话 ID 是不同字段。新会话从第 0 个窗口
// 开始，同一窗口的后续请求仍使用同一个 UUID。独立子线程保留自己的窗口。
function sessionWindow(body, headers, handoff) {
  const client = body.client_metadata
  const meta = readMetadata(client?.[CODEX_METADATA] ?? headers.get(CODEX_METADATA))
  const windowId = client?.[WINDOW_ID] ?? headers.get(WINDOW_ID) ?? meta?.window_id
  const suffix = typeof windowId === "string" && /:(\d+)$/.exec(windowId)
  const number = suffix ? Number(suffix[1]) : meta?.window_number
  if (!Number.isSafeInteger(number) || number < 0) return
  handoff.firstWindow ??= number
  const offset = Math.max(0, number - handoff.firstWindow)
  if (handoff.window?.number !== offset) {
    handoff.window = { number: offset, id: handoff.id + ":" + offset, contextId: crypto.randomUUID() }
  }
  return handoff.window
}

// 交接发生在工具调用过程中时，后续工具请求仍属于同一轮。保留首轮
// 的映射，后续独立轮次直接使用客户端给出的新 ID。
function rebaseTurn(metadata, handoff) {
  if (!handoff.turns && metadata.turn_id) {
    const ids = new Set([metadata.turn_id, metadata.root_turn_id].filter(Boolean))
    handoff.turns = new Map(Array.from(ids, id => [id, crypto.randomUUID()]))
  }
  for (const field of ["turn_id", "root_turn_id"]) {
    const replacement = handoff.turns?.get(metadata[field])
    if (replacement) metadata[field] = replacement
  }
}

// Codex 的每个线程有自己的后继会话。设备、独立请求、工具调用的 ID 各自保留。
export function applySession(body, headers, key, handoff, rotateCacheKey) {
  const { id } = handoff
  const window = sessionWindow(body, headers, handoff)

  function replace(value) {
    if (!key || typeof value !== "string") return value
    if (value === key) return id
    if (value.startsWith(key + ":")) return id + value.slice(key.length)
    return value
  }

  function sessionId(value) {
    return handoff.fresh ? id : replace(value)
  }

  function updateMetadata(value) {
    const metadata = readMetadata(value)
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return value
    for (const field of ["session_id", "thread_id"]) {
      if (field in metadata) metadata[field] = sessionId(metadata[field])
    }
    if (handoff.fresh) rebaseTurn(metadata, handoff)
    if ("window_id" in metadata) metadata.window_id = window?.id ?? replace(metadata.window_id)
    if ("history_initialization" in metadata) metadata.history_initialization = "new"
    if (window) {
      if ("window_number" in metadata) metadata.window_number = window.number
      if ("context_window_id" in metadata) metadata.context_window_id = window.contextId
    }
    return typeof value === "string" ? JSON.stringify(metadata) : metadata
  }

  // Codex 还会在 x-client-request-id 中复用会话 ID，其他客户端可使用独立请求 ID。
  const requestId = headers.get("x-client-request-id")
  if (requestId) {
    const session = firstHeader(headers, SESSION_HEADERS) || body.client_metadata?.session_id
    headers.set("x-client-request-id", requestId === session ? id : replace(requestId))
  }
  for (const name of [...SESSION_HEADERS, ...THREAD_HEADERS, "x-magpie-session"]) {
    if (headers.has(name)) headers.set(name, sessionId(headers.get(name)))
  }
  headers.set("session-id", id)
  if (headers.has(WINDOW_ID)) headers.set(WINDOW_ID, window?.id ?? replace(headers.get(WINDOW_ID)))
  // Responses 的旧服务端会话和路由状态不可用于新会话的全量回放。
  headers.delete("x-codex-turn-state")
  if ("input" in body) delete body.conversation
  if (headers.has(CODEX_METADATA)) headers.set(CODEX_METADATA, updateMetadata(headers.get(CODEX_METADATA)))
  const client = body.client_metadata
  if (client && typeof client === "object") {
    if (CODEX_METADATA in client) client[CODEX_METADATA] = updateMetadata(client[CODEX_METADATA])
    if (WINDOW_ID in client) client[WINDOW_ID] = window?.id ?? replace(client[WINDOW_ID])
    updateMetadata(client)
  }
  for (const field of ["session_id", "thread_id"]) {
    if (field in body) body[field] = sessionId(body[field])
  }
  if (rotateCacheKey && body.prompt_cache_key) body.prompt_cache_key = id
}
