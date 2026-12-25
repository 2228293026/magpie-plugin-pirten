// Magpie 调用插件的 fetch，并按 HTTP/SSE 消费回复。每轮独立发送完整历史。
const END_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete", "response.cancelled", "error"])
const HANDSHAKE_TIMEOUT = 8000
const RETRY_AFTER = 10 * 60 * 1000

function handshakeHeaders(headers) {
  const result = new Headers()
  for (const [name, value] of headers) {
    // WebSocket 不经过宿主的 fetch 包装器，工作目录、会话等内部信息须在这里剔除。
    if (/^(x-magpie-|sec-websocket-|content-)/i.test(name)) continue
    if (/^(host|connection|upgrade|transfer-encoding|accept|accept-encoding)$/i.test(name)) continue
    result.set(name, value)
  }
  if (!result.get("openai-beta")?.includes("responses_websockets=")) {
    result.append("openai-beta", "responses_websockets=2026-02-06")
  }
  return Object.fromEntries(result)
}

function exchange(socket, body, signal) {
  return new Promise((resolve, reject) => {
    socket.binaryType = "arraybuffer"
    let sent = false
    let closed = false
    let stream
    const timer = setTimeout(() => finish(new Error("Pirten WebSocket 握手超时")), HANDSHAKE_TIMEOUT)
    const abort = () => finish(signal.reason ?? new DOMException("Aborted", "AbortError"), true)
    signal?.addEventListener("abort", abort, { once: true })

    function finish(error, cancelled = false) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      socket.close()
      if (stream) {
        if (error) stream.error(error)
        else if (!cancelled) stream.close()
      } else if (error) {
        // 只在握手失败时回退。发出 response.create 后重放会重复计费或执行工具。
        if (!sent && !cancelled) resolve(null)
        else reject(error)
      }
    }

    socket.onopen = () => {
      if (closed) return
      clearTimeout(timer)
      const { stream: _, ...request } = body
      try {
        socket.send(JSON.stringify({ ...request, type: "response.create" }))
        sent = true
      } catch (err) {
        finish(err)
      }
    }
    socket.onerror = () => finish(new Error("Pirten WebSocket 连接失败"))
    socket.onclose = () => finish(new Error("Pirten WebSocket 在回复完成前断开"))
    socket.onmessage = ({ data }) => {
      if (closed) return
      try {
        const event = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data))
        if (typeof event?.type !== "string" || !/^[a-z0-9_.-]+$/i.test(event.type)) {
          throw new Error("Pirten WebSocket 事件无效")
        }
        // 首帧报错仍交给现有的 HTTP 错误处理，包括账号暂停和历史超限。
        if (!stream && event.type === "error") {
          const status = Number(event.status ?? event.status_code)
          resolve(Response.json(event, {
            status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502,
            headers: event.headers,
          }))
          finish()
          return
        }
        if (!stream) {
          const readable = new ReadableStream({
            start(controller) { stream = controller },
            cancel() { finish(null, true) },
          })
          resolve(new Response(readable, { headers: { "content-type": "text/event-stream" } }))
        }
        const frame = "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"
        stream.enqueue(new TextEncoder().encode(frame))
        if (END_EVENTS.has(event.type)) finish()
      } catch (err) {
        finish(err)
      }
    }
  })
}

export function responsesSocket() {
  let retryAt = 0
  return async (input, headers, body, signal) => {
    if (Date.now() < retryAt || typeof WebSocket !== "function") return null
    const url = new URL(input.url ?? input)
    if (!/^https?:$/.test(url.protocol) || !/\/responses\/?$/.test(url.pathname)) return null
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    signal?.throwIfAborted()
    let socket
    try {
      socket = new WebSocket(url.href, { headers: handshakeHeaders(headers) })
    } catch {
      retryAt = Date.now() + RETRY_AFTER
      return null
    }
    const response = await exchange(socket, body, signal)
    if (!response) retryAt = Date.now() + RETRY_AFTER
    return response
  }
}
