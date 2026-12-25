// 每个宿主会话只记录新会话的 ID 和交接边界，不缓存聊天内容。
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

// 只同步引用原会话的字段。独立子线程、设备、请求、工具调用的 ID 各自保留。
export function applySession(body, headers, key, id, rotateCacheKey) {
  function replace(value) {
    if (!key || typeof value !== "string") return value
    if (value === key) return id
    if (value.startsWith(key + ":")) return id + value.slice(key.length)
    return value
  }

  function updateMetadata(value) {
    const metadata = readMetadata(value)
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return value
    for (const field of ["session_id", "thread_id", "window_id"]) {
      if (field in metadata) metadata[field] = replace(metadata[field])
    }
    return typeof value === "string" ? JSON.stringify(metadata) : metadata
  }

  // Codex 还会在 x-client-request-id 中复用会话 ID，其他客户端可使用独立请求 ID。
  for (const name of [...SESSION_HEADERS, ...THREAD_HEADERS, WINDOW_ID, "x-client-request-id"]) {
    if (headers.has(name)) headers.set(name, replace(headers.get(name)))
  }
  headers.set("session-id", id)
  if (headers.has(CODEX_METADATA)) headers.set(CODEX_METADATA, updateMetadata(headers.get(CODEX_METADATA)))
  const client = body.client_metadata
  if (client && typeof client === "object") {
    if (CODEX_METADATA in client) client[CODEX_METADATA] = updateMetadata(client[CODEX_METADATA])
    if (WINDOW_ID in client) client[WINDOW_ID] = replace(client[WINDOW_ID])
    updateMetadata(client)
  }
  for (const field of ["session_id", "thread_id"]) {
    if (field in body) body[field] = replace(body[field])
  }
  if (rotateCacheKey && body.prompt_cache_key) body.prompt_cache_key = id
}
