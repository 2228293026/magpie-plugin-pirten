// Magpie 把 Codex 的远程压缩转换为普通 Responses 摘要请求。直接由
// Codex 发起的摘要请求也带这份元数据，有些版本只通过请求头传递。
function requestKind(metadata) {
  if (typeof metadata !== "string") return metadata?.request_kind
  try {
    return JSON.parse(metadata)?.request_kind
  } catch {
    return undefined
  }
}

export function isCompactionRequest(body, headers) {
  if (!Array.isArray(body?.input)) return false
  const prompt = body.input.at(-1)
  const kind = requestKind(body.client_metadata?.["x-codex-turn-metadata"]) ??
    requestKind(headers.get("x-codex-turn-metadata"))
  // Codex v2 原始请求的末项是专用触发器，Magpie 转换后才是普通 user 提示。
  if (prompt?.type === "compaction_trigger") return !kind || kind === "compaction"
  if (prompt?.role !== "user") return false
  if (kind) return kind === "compaction"

  // 元数据缺失时只认无工具、末条消息为标准交接提示的请求。
  if (body.tools?.length) return false
  const content = prompt.content
  const text = Array.isArray(content) && content.length === 1 ? content[0]?.text : content
  return typeof text === "string" &&
    text.startsWith("You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.") &&
    text.trimEnd().endsWith("Be concise, structured, and focused on helping the next LLM seamlessly continue the work.")
}

// 在 passthrough 模式下，Magpie 将自己的 UTF-8 摘要以 magpie1: + Base64
// 回放给插件。只展开这种已知格式，其他提供方的原生条目交回原流程。
export function expandMagpieSummary(item) {
  if (item?.type !== "compaction" || typeof item.encrypted_content !== "string") return item
  const prefix = "magpie1:"
  if (!item.encrypted_content.startsWith(prefix)) return item
  try {
    const encoded = item.encrypted_content.slice(prefix.length).replace(/-/g, "+").replace(/_/g, "/")
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    if (!text.trim()) return item
    return { type: "message", role: "user", content: [{ type: "input_text", text }] }
  } catch {
    return item
  }
}

// 仅供 Codex 压缩请求使用。普通对话直接返回上游响应。
export function compactionResponse({ model, stream, input }, text) {
  const id = crypto.randomUUID().replaceAll("-", "")
  const native = input?.at(-1)?.type === "compaction_trigger"
  const part = { type: "output_text", text, annotations: [] }
  const item = native
    ? { type: "compaction", id: "cmp_" + id, encrypted_content: "magpie1:" + Buffer.from(text).toString("base64url") }
    : { type: "message", id: "msg_" + id, role: "assistant", status: "completed", content: [part] }
  const response = {
    id: "resp_" + id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: "completed",
    output: [item],
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }
  if (!stream) return Response.json(response)

  const position = { item_id: item.id, output_index: 0, content_index: 0 }
  const textEvents = native ? [] : [
    { type: "response.content_part.added", ...position, part: { ...part, text: "" } },
    { type: "response.output_text.delta", ...position, delta: text },
    { type: "response.output_text.done", ...position, text },
    { type: "response.content_part.done", ...position, part },
  ]
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
    { type: "response.output_item.added", output_index: 0, item: native ? item : { ...item, status: "in_progress", content: [] } },
    ...textEvents,
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ]
  const sse = events.map((event, sequence_number) =>
    `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`
  ).join("")
  return new Response(sse, { headers: { "content-type": "text/event-stream" } })
}
