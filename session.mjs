// 自动交接按宿主会话记录上游 ID、上下文窗口和历史边界。
const SESSION_HEADERS = ["session-id", "session_id", "x-session-id", "x-codex-session-id"]
const THREAD_HEADERS = ["thread-id", "thread_id"]
const CODEX_METADATA = "x-codex-turn-metadata"
const WINDOW_ID = "x-codex-window-id"
const MAX_HANDOFFS = 500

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

export function sessionKey(body, headers) {
  const client = body.client_metadata
  const session = firstHeader(headers, SESSION_HEADERS) || client?.session_id || body.session_id
  if (typeof session === "string" && session) return session
  const metadata = readMetadata(client?.[CODEX_METADATA] ?? headers.get(CODEX_METADATA))
  const fallback = metadata?.session_id || firstHeader(headers, THREAD_HEADERS) ||
    client?.thread_id || metadata?.thread_id || body.thread_id || headers.get("x-magpie-session") || body.prompt_cache_key
  return typeof fallback === "string" && fallback ? fallback : null
}

export function nextSession(handoffs, key, sent) {
  const current = handoffs.get(key)
  // 并发请求可能同时收到旧会话的 400，只建立一个后继会话。
  if (current && current !== sent) return current
  const handoff = { id: crypto.randomUUID() }
  if (key) {
    handoffs.delete(key)
    handoffs.set(key, handoff)
    if (handoffs.size > MAX_HANDOFFS) handoffs.delete(handoffs.keys().next().value)
  }
  return handoff
}

// Codex 的窗口序号、窗口 UUID 和会话 ID 是不同字段。新会话从第 0 个窗口
// 开始，同一窗口的后续请求仍使用同一个 UUID。独立子线程保留自己的窗口。
function sessionWindow(body, headers, key, handoff) {
  const client = body.client_metadata
  const meta = readMetadata(client?.[CODEX_METADATA] ?? headers.get(CODEX_METADATA))
  const windowId = client?.[WINDOW_ID] ?? headers.get(WINDOW_ID) ?? meta?.window_id
  if (meta?.thread_id && meta.thread_id !== key) return
  const suffix = typeof windowId === "string" && windowId.startsWith(key + ":")
    ? windowId.slice(key.length + 1) : ""
  const number = /^\d+$/.test(suffix) ? Number(suffix) : meta?.window_number
  if (!Number.isSafeInteger(number) || number < 0) return
  handoff.firstWindow ??= number
  const offset = Math.max(0, number - handoff.firstWindow)
  if (handoff.window?.number !== offset) {
    handoff.window = { number: offset, id: handoff.id + ":" + offset, contextId: crypto.randomUUID() }
  }
  return handoff.window
}

// 只同步引用原会话的字段。设备、独立请求、工具调用的 ID 各自保留。
export function applySession(body, headers, key, handoff, rotateCacheKey) {
  const { id } = handoff
  const window = sessionWindow(body, headers, key, handoff)

  function replace(value) {
    if (!key || typeof value !== "string") return value
    if (value === key) return id
    if (value.startsWith(key + ":")) return id + value.slice(key.length)
    return value
  }

  function updateMetadata(value) {
    const metadata = readMetadata(value)
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return value
    for (const field of ["session_id", "thread_id"]) {
      if (field in metadata) metadata[field] = replace(metadata[field])
    }
    if ("window_id" in metadata) metadata.window_id = window?.id ?? replace(metadata.window_id)
    if (window) {
      if ("window_number" in metadata) metadata.window_number = window.number
      if ("context_window_id" in metadata) metadata.context_window_id = window.contextId
      if ("history_initialization" in metadata) metadata.history_initialization = "new"
    }
    return typeof value === "string" ? JSON.stringify(metadata) : metadata
  }

  // Codex 还会在 x-client-request-id 中复用会话 ID，其他客户端可使用独立请求 ID。
  for (const name of [...SESSION_HEADERS, ...THREAD_HEADERS, "x-client-request-id"]) {
    if (headers.has(name)) headers.set(name, replace(headers.get(name)))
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
    if (field in body) body[field] = replace(body[field])
  }
  if (rotateCacheKey && body.prompt_cache_key) body.prompt_cache_key = id
}
