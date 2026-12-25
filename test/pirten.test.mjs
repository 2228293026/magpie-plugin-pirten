import test from "node:test"
import assert from "node:assert/strict"

import { PirtenPlugin, _internal } from "../index.mjs"
import { BASE_URL, buildOpenCodeConfig, fetchModelRows, modelCatalog } from "../opencode-config.mjs"

const { prepareRequestBody, resolveTurnGuard } = _internal

function responseTurns(count) {
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "initial" }] }]
  for (let i = 1; i <= count; i++) {
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${i}` }] })
    input.push({ type: "message", role: "user", content: [{ type: "input_text", text: `next ${i}` }] })
  }
  return { model: "gpt-6.3-astra", input, store: true, previous_response_id: "old-response" }
}

test("defaults to Pirten and discovers the model list", async () => {
  assert.equal(BASE_URL, "https://free.pirten.com/v1")
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) })
    return Response.json({ data: [{ id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra" }] })
  }
  try {
    const rows = await fetchModelRows("sk-local-test")
    assert.deepEqual(rows.map(row => row.id), ["gpt-6.3-astra"])
    assert.equal(calls[0].url, `${BASE_URL}/models`)
    assert.equal(calls[0].headers.get("authorization"), "Bearer sk-local-test")
    assert.equal(Object.keys(modelCatalog(rows))[0], "gpt-6.3-astra")
    assert.equal(buildOpenCodeConfig(rows).model, "pirten/gpt-6.3-astra")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("registers the Pirten provider with API-key login", async () => {
  const plugin = await PirtenPlugin({}, {})
  const cfg = { provider: {} }
  await plugin.config(cfg)
  assert.equal(cfg.provider.pirten.api, BASE_URL)
  assert.equal(plugin.auth.provider, "pirten")
  assert.equal(plugin.auth.methods.length, 1)
})

test("Astra advertises persistent effort when Pirten omits reasoning levels", () => {
  const id = "gpt-6.3-astra"
  const rows = [{ id, display_name: "GPT-6.3 Astra" }, "another-model"]
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
  const catalog = modelCatalog(rows)
  assert.equal(catalog[id].reasoning, true)
  assert.deepEqual(Object.keys(catalog[id].variants), levels)
  assert.deepEqual(buildOpenCodeConfig(rows).providers.pirten.models[id].capabilities.reasoning.effort, levels)
  assert.deepEqual(catalog["another-model"].variants, {})
  assert.deepEqual(modelCatalog([{ id, reasoning: false }])[id].variants, {})
  assert.deepEqual(modelCatalog([{ id, reasoning_levels: ["high"] }])[id].variants, { high: {} })
})

test("folds old request history and disables Responses chaining", () => {
  const body = responseTurns(90)
  const result = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard()))
  assert.equal(result.store, false)
  assert.equal("previous_response_id" in result, false)
  assert.ok(result.input.length < body.input.length)
  assert.match(JSON.stringify(result.input), /turn-guard-checkpoint/)
})

async function testTransport(t, turnGuard, respond = () => Response.json({ upstream: true })) {
  const plugin = await PirtenPlugin({}, { turnGuard })
  const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-local-test" }))
  const forwarded = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const text = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)
    const body = JSON.parse(text)
    forwarded.push(body)
    return respond(body, init.headers)
  })
  function send(body, headers = {}) {
    const text = JSON.stringify(body)
    return client.fetch(client.baseURL + "/responses", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: body.stream ? new TextEncoder().encode(text) : text,
    })
  }
  return { send, forwarded }
}

const compactMetadata = { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction" }) }
const compactPrompt = { type: "message", role: "user", content: [{ type: "input_text", text: "Create the handoff now" }] }

const sessionLimit = "Pirten Free API: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响） (HTTP 400, invalid_request_error)"

function invalidRequest(message) {
  return Response.json({ error: { code: "invalid_request_error", message, type: "invalid_request_error" } }, { status: 400 })
}

test("a cumulative call limit starts one new Pirten session even with short, compacted history", async (t) => {
  const calls = []
  const { send } = await testTransport(t, { onLimit: "compact" }, (body, headers) => {
    calls.push({ body, headers })
    if (headers.get("session-id") === "old") return invalidRequest(sessionLimit)
    return Response.json({ ok: true })
  })
  const meta = {
    session_id: "old", thread_id: "old", window_id: "old:16", turn_id: "turn-1", installation_id: "device",
    window_number: 16, context_window_id: "previous-window", history_initialization: "resumed", request_kind: "turn",
  }
  const metadata = JSON.stringify(meta)
  const headers = {
    "session-id": "old", "thread-id": "old", "x-client-request-id": "old",
    "x-codex-window-id": "old:16", "x-codex-turn-metadata": metadata, "x-codex-turn-state": "old-route",
  }
  const body = {
    ...responseTurns(1), stream: true, prompt_cache_key: "old", conversation: "old-conversation",
    client_metadata: { session_id: "old", thread_id: "old", "x-codex-turn-metadata": metadata, "x-codex-window-id": "old:16" },
  }
  assert.equal((await send(body, headers)).status, 200)
  assert.equal(calls.length, 2)
  const retry = calls[1]
  const id = retry.headers.get("session-id")
  assert.ok(id && id !== "old")
  assert.equal(retry.headers.get("thread-id"), id)
  assert.equal(retry.headers.get("x-client-request-id"), id)
  assert.equal(retry.headers.get("x-codex-window-id"), id + ":0")
  assert.equal(retry.body.client_metadata["x-codex-window-id"], id + ":0")
  assert.equal(retry.headers.has("x-codex-turn-state"), false)
  assert.equal("conversation" in retry.body, false)
  assert.equal(retry.headers.get("authorization"), calls[0].headers.get("authorization"))
  assert.equal(retry.body.prompt_cache_key, id)
  assert.equal(retry.body.client_metadata.session_id, id)
  assert.equal(retry.body.client_metadata.thread_id, id)
  assert.match(retry.body.input[0].content[0].text, /会话交接摘要.*initial.*answer 1/s)
  assert.deepEqual(retry.body.input.slice(1), body.input.slice(-1))
  const contextId = JSON.parse(retry.headers.get("x-codex-turn-metadata")).context_window_id
  assert.ok(contextId && contextId !== meta.context_window_id)
  for (const value of [retry.headers.get("x-codex-turn-metadata"), retry.body.client_metadata["x-codex-turn-metadata"]]) {
    assert.deepEqual(JSON.parse(value), {
      ...meta, session_id: id, thread_id: id, window_id: id + ":0", window_number: 0,
      context_window_id: contextId, history_initialization: "new",
    })
  }
  await send(body, headers)
  assert.equal(JSON.parse(calls[2].headers.get("x-codex-turn-metadata")).context_window_id, contextId)
  await send({ ...body, input: [...body.input, compactPrompt], client_metadata: compactMetadata }, headers)
  const next = { "x-codex-window-id": "old:17", "x-codex-turn-metadata": JSON.stringify({ ...meta, window_number: 17, window_id: "old:17" }) }
  await send({ ...body, input: [{ role: "user", content: "Continue" }], client_metadata: next }, { ...headers, ...next })
  assert.equal(calls.length, 4)
  assert.equal(calls[3].headers.get("session-id"), id)
  assert.equal(calls[3].headers.get("x-codex-window-id"), id + ":1")
  assert.notEqual(JSON.parse(calls[3].headers.get("x-codex-turn-metadata")).context_window_id, contextId)
  assert.equal(calls[0].headers.get("session-id"), "old")
})

test("session handoff summarizes completed work from the original input and stops at the second error", async (t) => {
  const { send, forwarded } = await testTransport(t, {}, () => invalidRequest(sessionLimit.replace("累计调用", "累计\n调用")))
  const body = responseTurns(100)
  body.prompt_cache_key = "client-session"
  body.input.push(
    { type: "function_call", name: "read", call_id: "last", arguments: "{}" },
    { type: "function_call_output", call_id: "last", output: "latest output" },
    { role: "user", content: "Continue the work" },
  )
  const result = await send(body)
  assert.equal(result.status, 400)
  assert.equal((await result.json()).error.code, "invalid_request_error")
  assert.equal(forwarded.length, 2)
  const last = forwarded[1]
  assert.notEqual(last.prompt_cache_key, forwarded[0].prompt_cache_key)
  assert.deepEqual(last.input.slice(1), body.input.slice(-1))
  assert.match(last.input[0].content[0].text, /initial.*answer 100.*latest output/s)
  assert.doesNotMatch(JSON.stringify(last.input), /turn-guard-checkpoint/)
})

function magpieSummary(text) {
  return { type: "compaction", encrypted_content: "magpie1:" + Buffer.from(text).toString("base64url") }
}

function codexHeaders(session) {
  return { "session-id": session, "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", session_id: session }) }
}

test("two real-shaped 400s end the Codex stream locally and a new thread can claim the summary", async (t) => {
  const { send, forwarded } = await testTransport(t, {}, (body, headers) =>
    headers.get("session-id") === "fresh" ? Response.json({ ok: true }) : invalidRequest(sessionLimit))
  const body = {
    model: "gpt-6.3-astra", stream: true,
    input: [
      { role: "user", content: "duplicate old request" }, magpieSummary("original objective"),
      { type: "agent_message", content: [{ type: "input_text", text: "review complete" }] },
      { role: "user", content: "finish verification" },
    ],
  }
  const result = await send(body, codexHeaders("source"))
  assert.equal(forwarded.length, 2)
  assert.equal(result.status, 200)
  const frames = (await result.text()).trim().split("\n\n")
  const done = JSON.parse(frames.at(-1).split("data: ")[1])
  assert.equal(done.type, "response.completed")
  assert.equal(done.response.usage.total_tokens, 0)
  const note = done.response.output[0].content[0].text
  assert.match(note, /本轮任务已暂停.*\/new/s)
  assert.doesNotMatch(note, /original objective|review complete/)
  const command = note.match(/Pirten 续接 [0-9a-f-]{36}/)[0]
  // A real Codex /new reaches the plugin as a single message with both parts.
  const env = { type: "input_text", text: "<environment_context>fresh project</environment_context>" }
  const input = [{ type: "message", role: "user", content: [env, { type: "input_text", text: command }] }]
  const resume = { ...body, input, stream: false }
  const same = await send(resume, codexHeaders("source"))
  assert.match(await same.text(), /请先输入/)
  assert.equal(forwarded.length, 2)
  await send(resume, codexHeaders("fresh"))
  assert.equal(forwarded.length, 3)
  assert.deepEqual(forwarded[2].input[0].content, [env])
  const first = JSON.stringify(forwarded[2].input)
  assert.match(first, /original objective/)
  assert.match(first, /review complete/)
  assert.match(first, /finish verification/)
  assert.doesNotMatch(first, /duplicate old request|Pirten 续接|magpie1:/)
  const other = await send(resume, codexHeaders("another"))
  assert.match(await other.text(), /失效/)
  assert.equal(forwarded.length, 3)

  input.push({ role: "assistant", content: "new progress" }, { role: "user", content: "test again" })
  await send(resume, codexHeaders("fresh"))
  assert.deepEqual(forwarded[3].input, [...forwarded[2].input, ...input.slice(1)])
  const compact = await send({ ...resume, input: [...input, compactPrompt], client_metadata: compactMetadata }, codexHeaders("fresh"))
  const summary = (await compact.json()).output[0].content[0].text
  assert.match(summary, /original objective.*new progress/s)
  assert.doesNotMatch(summary, /Pirten 续接/)
  const followUp = { role: "user", content: "after compact" }
  await send({ ...resume, input: [input[0], magpieSummary(summary), followUp] }, codexHeaders("fresh"))
  assert.equal(forwarded.length, 5)
  assert.deepEqual(forwarded[4].input[0].content, [env])
  assert.equal(forwarded[4].input[1].content[0].text, summary)
  assert.deepEqual(forwarded[4].input.slice(2), [followUp])
})

test("manual Codex handoffs are local, isolated, and leave ordinary prompts alone", async (t) => {
  const { send, forwarded } = await testTransport(t)
  const issue = async (id) => {
    const input = [{ role: "user", content: [
      { type: "input_text", text: "goal " + id }, { type: "input_text", text: "Pirten 交接" },
    ] }]
    const result = await send({ input }, codexHeaders(id))
    const note = (await result.json()).output[0].content[0].text
    assert.doesNotMatch(note, /两次返回/)
    return note.match(/Pirten 续接 [0-9a-f-]{36}/)[0]
  }
  const [one, two] = await Promise.all([issue("first"), issue("second")])
  assert.notEqual(one, two)
  assert.equal(forwarded.length, 0)
  await send({ input: [{ role: "user", content: two }] }, codexHeaders("second-new"))
  await send({ input: [{ role: "user", content: one }] }, codexHeaders("first-new"))
  assert.match(JSON.stringify(forwarded[0]), /goal second/)
  assert.doesNotMatch(JSON.stringify(forwarded[0]), /goal first/)
  assert.match(JSON.stringify(forwarded[1]), /goal first/)
  assert.doesNotMatch(JSON.stringify(forwarded[1]), /goal second/)
  const unknown = await send({ input: [{ role: "user", content: "Pirten 续接 " + crypto.randomUUID() }] }, codexHeaders("another"))
  assert.match(await unknown.text(), /失效/)
  await send({ input: [{ role: "user", content: "如何使用 Pirten 交接？" }] }, codexHeaders("other"))
  await send({ input: [{ role: "user", content: "Pirten 交接" }] }, { "session-id": "plain" })
  assert.equal(forwarded.length, 4)
})

test("an unrelated rejection after handoff keeps the upstream error even on Codex", async (t) => {
  let count = 0
  const { send } = await testTransport(t, {}, () => invalidRequest(++count === 1 ? sessionLimit : "invalid tool"))
  const result = await send({ ...responseTurns(2), stream: true }, codexHeaders("session"))
  assert.equal(result.status, 400)
  assert.equal((await result.json()).error.message, "invalid tool")
  assert.equal(count, 2)
})

test("a temporary upstream failure leaves the resume command available for retry", async (t) => {
  let attempts = 0
  const { send, forwarded } = await testTransport(t, {}, () => {
    attempts++
    if (attempts === 1) return Response.json({ error: { code: "billing_service_error" } }, { status: 503 })
    if (attempts === 2) throw new Error("disconnected")
    return Response.json({ ok: true })
  })
  const body = { input: [{ role: "user", content: "the work" }, { role: "user", content: "Pirten 交接" }] }
  const note = (await (await send(body, codexHeaders("source"))).json()).output[0].content[0].text
  const command = note.match(/Pirten 续接 [0-9a-f-]{36}/)[0]
  const resume = { input: [{ role: "user", content: command }] }
  assert.equal((await send(resume, codexHeaders("unavailable"))).status, 503)
  await assert.rejects(send(resume, codexHeaders("interrupted")), /disconnected/)
  assert.equal((await send(resume, codexHeaders("working"))).status, 200)
  assert.equal(attempts, 3)
  for (const request of forwarded) {
    assert.match(JSON.stringify(request.input), /the work/)
    assert.doesNotMatch(JSON.stringify(request.input), /Pirten 续接/)
  }
})

test("concurrent attempts cannot claim one summary from different Codex sessions", async (t) => {
  let finish
  const upstream = new Promise(resolve => { finish = resolve })
  const { send, forwarded } = await testTransport(t, {}, () => upstream)
  const input = [{ role: "user", content: "goal" }, { role: "user", content: "Pirten 交接" }]
  const result = await send({ input }, codexHeaders("source"))
  const note = (await result.json()).output[0].content[0].text
  const command = note.match(/Pirten 续接 [0-9a-f-]{36}/)[0]
  const resume = { input: [{ role: "user", content: command }] }
  const pending = send(resume, codexHeaders("first"))
  const other = send(resume, codexHeaders("second"))
  assert.equal(forwarded.length, 1)
  finish(Response.json({ ok: true }))
  assert.match(await (await other).text(), /失效/)
  assert.equal((await pending).status, 200)
})

test("a merged Codex environment, summary and task get separate boundaries on handoff", async (t) => {
  const { send, forwarded } = await testTransport(t, {}, (body, headers) =>
    headers.get("session-id") === "old" ? invalidRequest(sessionLimit) : Response.json({ ok: true }))
  const summary = "会话交接摘要（历史记录，按最新用户要求继续）\n\nprior progress"
  const prefix = "Another language model started to solve this problem and produced a summary.\n"
  const env = { type: "input_text", text: "<environment_context>current</environment_context>" }
  const prompt = { type: "input_text", text: "check the latest image" }
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" }
  const input = [{ type: "message", role: "user", content: [
    { type: "input_text", text: "already summarized" }, { type: "input_text", text: prefix + summary }, env, prompt, image,
  ] }]
  await send({ input }, codexHeaders("old"))
  assert.deepEqual(forwarded[0].input, input)
  const retry = forwarded[1].input
  assert.equal(retry.length, 3)
  assert.equal(retry[0].content[0].text, summary)
  assert.deepEqual(retry[1].content, [env])
  assert.deepEqual(retry[2].content, [prompt, image])
})

test("a compacted user-only prefix stays behind the handoff on append and after another Codex compaction", async (t) => {
  const old = Array.from({ length: 34 }, (_, id) => ({ role: "user", content: "already summarized " + id }))
  const headers = { "session-id": "codex", "x-client-request-id": "independent-request" }
  const { send, forwarded } = await testTransport(t, {}, (body, sent) => {
    assert.equal(sent.get("x-client-request-id"), "independent-request")
    // Changing only the session ID cannot satisfy this upstream.
    if (body.input[0].content === old[0].content) return invalidRequest(sessionLimit)
    return Response.json({ ok: true })
  })
  const env = { role: "user", content: "<environment_context>current workspace</environment_context>" }
  const latest = { role: "user", content: "continue the task" }
  const input = [
    ...old, magpieSummary("会话交接摘要（历史记录，按最新用户要求继续）\n\noriginal goal"),
    { role: "developer", content: "current rules" }, env,
    { type: "agent_message", content: [{ type: "input_text", text: "review completed" }] }, latest,
  ]
  const body = { model: "gpt-6.3-astra", input, stream: true }
  assert.equal((await send(body, headers)).status, 200)
  const retry = forwarded[1]
  assert.equal(retry.instructions, "current rules")
  assert.deepEqual(retry.input.slice(1), [env, latest])
  assert.match(retry.input[0].content[0].text, /original goal.*review completed/s)
  assert.doesNotMatch(JSON.stringify(retry), /already summarized|magpie1:/)

  const extra = [{ role: "assistant", content: "new progress" }, { role: "user", content: "next step" }]
  input.push(...extra)
  await send(body, headers)
  assert.deepEqual(forwarded[2].input, [...retry.input, ...extra])

  const result = await send({ ...body, stream: false, input: [...input, compactPrompt], client_metadata: compactMetadata }, headers)
  const summary = (await result.json()).output[0].content[0].text
  const followUp = { role: "user", content: "verify" }
  await send({ ...body, input: [...old, latest, magpieSummary(summary), followUp] }, headers)
  assert.equal(forwarded.length, 4)
  assert.deepEqual(forwarded[3].input.slice(1), [followUp])
  const resumed = forwarded[3].input[0].content[0].text
  assert.equal(resumed, summary)
  assert.match(resumed, /review completed.*new progress/s)
  assert.doesNotMatch(resumed, /already summarized/)
})

test("a handoff with many tool rounds keeps the current request and overlapping calls with their outputs", async (t) => {
  const { send, forwarded } = await testTransport(t, { maxDigestChars: 2000 }, (body, headers) =>
    headers.get("session-id") === "old" ? invalidRequest(sessionLimit) : Response.json({ ok: true }))
  const task = { role: "user", content: [
    { type: "input_text", text: "current task" },
    { type: "input_image", image_url: "data:image/png;base64,AAAA" },
  ] }
  const input = [
    ...Array.from({ length: 57 }, () => ({ role: "user", content: "past conversation" })),
    magpieSummary("original goal " + "x".repeat(4000)), task,
  ]
  for (let i = 0; i < 13; i++) {
    input.push(
      { type: "function_call", name: "read", call_id: "read" + i, arguments: "{}" },
      { type: "function_call_output", call_id: "read" + i, output: "result " + i + "-".repeat(12000) },
    )
  }
  const current = [
    { type: "reasoning", summary: [] },
    { type: "function_call", name: "read", call_id: "late", arguments: "{}" },
    { type: "function_call", name: "read", call_id: "first", arguments: "{}" },
    { type: "function_call_output", call_id: "first", output: "first result" },
    { type: "custom_tool_call", name: "edit", call_id: "active", input: "change" },
    { type: "custom_tool_call_output", call_id: "active", output: "changed" },
  ]
  await send({ input: [...input, ...current] }, { "session-id": "old" })
  const retry = forwarded[1].input
  assert.deepEqual(retry.slice(1), [task, ...current.slice(-2)])
  assert.ok(retry[0].content[0].text.length <= 2000)
  assert.match(retry[0].content[0].text, /original goal.*result 12/s)
  assert.doesNotMatch(retry[0].content[0].text, /past conversation|current task/)
  current.push({ type: "function_call_output", call_id: "late", output: "late result" })
  await send({ input: [...input, ...current] }, { "session-id": "old" })
  assert.deepEqual(forwarded[2].input.slice(1), [task, ...current])
})

test("lossless handoff keeps one archive even above the normal threshold and reuses Magpie's session", async (t) => {
  const { send, forwarded } = await testTransport(t, { digest: "lossless" }, (body, headers) =>
    headers.has("session-id") ? Response.json({ ok: true }) : invalidRequest(sessionLimit))
  const body = responseTurns(100)
  const attachment = { type: "input_image", image_url: "data:image/png;base64,AAAA" }
  body.input[0].content.push(attachment)
  const headers = { "x-magpie-session": "local" }
  await send({ ...body, prompt_cache_key: "old-key" }, headers)
  const retry = forwarded[1]
  assert.equal(retry.input.length, 2)
  assert.deepEqual(retry.input[1], body.input.at(-1))
  const content = retry.input[0].content
  const archived = JSON.parse(content[1].text)
  assert.equal(archived.length, body.input.length - 1)
  assert.equal(archived[0].content[1].archived_attachment, 1)
  assert.deepEqual(content.at(-1), attachment)
  await send({ ...body, prompt_cache_key: "new-key" }, headers)
  assert.equal(forwarded.length, 3)
  assert.equal(forwarded[2].prompt_cache_key, retry.prompt_cache_key)
  assert.deepEqual(forwarded[2].input, retry.input)
})

test("chat handoff preserves system rules, rebases edited history and leaves independent cache keys alone", async (t) => {
  const { send, forwarded } = await testTransport(t, { rotateCacheKey: false }, (body, headers) =>
    headers.get("session-id") === "old" ? invalidRequest(sessionLimit) : Response.json({ ok: true }))
  const messages = [
    { role: "system", content: "rules" }, { role: "user", content: "original task" },
    { role: "assistant", content: "progress" }, { role: "user", content: "latest" },
    { role: "assistant", tool_calls: [{ id: "a", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: "result" },
  ]
  const body = { messages, prompt_cache_key: "cache" }
  await send(body, { "session-id": "old" })
  const retry = forwarded[1]
  assert.equal(retry.prompt_cache_key, "cache")
  assert.deepEqual(retry.messages[0], messages[0])
  assert.match(retry.messages[1].content, /original task.*progress/s)
  assert.deepEqual(retry.messages.slice(2), messages.slice(3))
  messages.splice(1, 2, { role: "user", content: "revised task" })
  await send(body, { "session-id": "old" })
  assert.match(forwarded[2].messages[1].content, /revised task/)
  assert.doesNotMatch(JSON.stringify(forwarded[2]), /original task/)
  assert.deepEqual(forwarded[2].messages.slice(2), messages.slice(2))
})

test("concurrent failures share one successor, isolated from other conversations", async (t) => {
  const expired = new Set(["original"])
  const { send } = await testTransport(t, {}, (body, headers) => {
    const id = headers.get("session-id")
    return expired.has(id) ? invalidRequest(sessionLimit) : Response.json({ id })
  })
  const request = async (id) => (await (await send(responseTurns(1), { "session-id": id })).json()).id
  const [first, second] = await Promise.all([request("original"), request("original")])
  assert.ok(first && first !== "original")
  assert.equal(second, first)
  assert.equal(await request("independent"), "independent")
  expired.add(first)
  const next = await request("original")
  assert.ok(next && next !== first)
  assert.equal(await request("original"), next)
})

test("other quotas and a disabled guard do not start a new session", async (t) => {
  const ordinary = await testTransport(t, {}, () => invalidRequest("账号每日累计调用已达 100 次上限"))
  assert.equal((await ordinary.send(responseTurns(20))).status, 400)
  assert.equal(ordinary.forwarded.length, 1)
  const disabled = await testTransport(t, false, () => invalidRequest(sessionLimit))
  assert.equal((await disabled.send(responseTurns(20))).status, 400)
  assert.equal(disabled.forwarded.length, 1)
})

test("a history turn limit retries within the same session and can still escalate to host compaction", async (t) => {
  const sessions = []
  const { send, forwarded } = await testTransport(t, {}, (body, headers) => {
    sessions.push(headers.get("session-id"))
    if (sessions.length === 1) return invalidRequest("当前会话模型已回复 100 轮")
    return Response.json({ error: { code: "turn_limit", message: "Limit reached" } }, { status: 400 })
  })
  const result = await send(responseTurns(20), { "session-id": "same-thread" })
  assert.deepEqual(sessions, ["same-thread", "same-thread"])
  assert.equal(forwarded[1].input.filter(item => item.role === "assistant").length, 12)
  assert.equal((await result.json()).error.code, "context_length_exceeded")
})

test("a cache-key-only conversation keeps its successor as the fold epoch changes", async (t) => {
  const { send, forwarded } = await testTransport(t, {}, (body, headers) => {
    if (!headers.has("session-id")) return invalidRequest(sessionLimit)
    return Response.json({ ok: true })
  })
  await send({ ...responseTurns(85), prompt_cache_key: "cache-identity" })
  await send({ ...responseTurns(86), prompt_cache_key: "cache-identity" })
  assert.equal(forwarded.length, 3)
  assert.notEqual(forwarded[1].prompt_cache_key, "cache-identity")
  assert.equal(forwarded[2].prompt_cache_key, forwarded[1].prompt_cache_key)
})

test("Codex compaction streams a local summary before folding and replays Magpie's summary on the next turn", async (t) => {
  const { send, forwarded } = await testTransport(t)
  const body = responseTurns(100)
  body.input.unshift({ role: "developer", content: "private developer instruction" })
  body.input.push(compactPrompt)
  const result = await send({ ...body, stream: true, client_metadata: compactMetadata })
  assert.equal(result.status, 200)
  assert.match(result.headers.get("content-type"), /text\/event-stream/)
  const events = (await result.text()).trim().split("\n\n").map((frame) => {
    const [name, data] = frame.split("\n")
    const event = JSON.parse(data.slice("data: ".length))
    assert.equal(name, "event: " + event.type)
    return event
  })
  assert.equal(events[0].type, "response.created")
  assert.equal(events.at(-1).type, "response.completed")
  const response = events.at(-1).response
  const summary = response.output[0].content[0].text
  assert.equal(events.find(event => event.type === "response.output_text.delta").delta, summary)
  assert.match(summary, /initial/)
  assert.match(summary, /answer 26/)
  assert.match(summary, /answer 100/)
  assert.doesNotMatch(summary, /developer instruction|Create the handoff|turn-guard-checkpoint/)
  assert.equal(forwarded.length, 0)

  const replay = magpieSummary(summary)
  const followUp = { role: "user", content: "Continue" }
  await send({ model: body.model, input: [replay, followUp] })
  assert.equal(forwarded.length, 1)
  assert.equal(forwarded[0].input[0].role, "user")
  assert.equal(forwarded[0].input[0].content[0].text, summary)
  assert.deepEqual(forwarded[0].input[1], followUp)
})

test("a second compaction keeps the previous summary and new tool results without duplicating the replayed turns", async (t) => {
  const { send, forwarded } = await testTransport(t, { onLimit: "compact", digest: "lossless" })
  const body = responseTurns(100)
  body.input.push(compactPrompt)
  const first = await (await send(body, compactMetadata)).json()
  const summary = first.output[0].content[0].text
  assert.ok(summary.length > 1200)
  const wrapper = "Another language model started to solve this problem and produced a summary of its thinking process.\n"
  const input = [
    { role: "user", content: "initial" },
    { role: "user", content: wrapper + summary },
    { role: "user", content: "请检查最新文件" },
    { type: "function_call", name: "read", call_id: "f1", arguments: '{"path":"app.js"}' },
    { type: "function_call_output", call_id: "f1", output: "Output:\nread succeeded" },
    compactPrompt,
  ]
  const second = await (await send({ model: body.model, input }, compactMetadata)).json()
  const text = second.output[0].content[0].text
  assert.ok(text.startsWith(summary))
  assert.match(text, /请检查最新文件/)
  assert.match(text, /app\.js/)
  assert.match(text, /read succeeded/)
  assert.equal(forwarded.length, 0)
})

test("short conversations compact below the turn threshold within the configured character budget", async (t) => {
  const { send, forwarded } = await testTransport(t, { maxDigestChars: 2000 })
  const body = responseTurns(3)
  body.input[0].content[0].text = "first goal " + "长".repeat(3000)
  body.input[2].content[0].text = "多".repeat(1500)
  body.input.push(compactPrompt)
  const result = await (await send(body, compactMetadata)).json()
  const text = result.output[0].content[0].text
  assert.ok(text.length <= 2000)
  assert.match(text, /first goal/)
  assert.match(text, /next 3/)
  assert.match(text, /answer 3/)
  assert.equal(forwarded.length, 0)
})

test("ordinary requests and disabled compaction pass through even with a checkpoint prompt", async (t) => {
  const { send, forwarded } = await testTransport(t)
  const body = responseTurns(2)
  body.input.push({ role: "user", content: [
    "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
    "Be concise, structured, and focused on helping the next LLM seamlessly continue the work.",
  ].join("\n\n") })
  await send(body)
  assert.equal(forwarded.length, 0)
  await send(body, { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn" }) })
  const unknown = { type: "compaction", encrypted_content: "other-format" }
  const broken = { type: "compaction", encrypted_content: "magpie1:!" }
  await send({ ...body, input: [...body.input, unknown, broken, { role: "user", content: "What is /compact?" }] })
  assert.equal(forwarded.length, 2)
  assert.deepEqual(forwarded[1].input.slice(-3, -1), [unknown, broken])

  const disabled = await testTransport(t, false)
  await disabled.send(body, compactMetadata)
  assert.equal(disabled.forwarded.length, 1)
})
