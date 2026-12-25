import test from "node:test"
import assert from "node:assert/strict"

import { PirtenPlugin, _internal } from "../index.mjs"
import { BASE_URL, buildOpenCodeConfig, fetchModelRows, modelCatalog } from "../opencode-config.mjs"

const { prepareRequestBody, resolveTurnGuard } = _internal
const testUrl = "https://pirten.invalid/v1"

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
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) })
    return Response.json({ data: [{ id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra" }] })
  }
  const rows = await fetchModelRows("sk-local-test", { baseUrl: testUrl, fetchImpl })
  assert.deepEqual(rows.map(row => row.id), ["gpt-6.3-astra"])
  assert.equal(calls[0].url, testUrl + "/models")
  assert.equal(calls[0].headers.get("authorization"), "Bearer sk-local-test")
  assert.equal(Object.keys(modelCatalog(rows))[0], "gpt-6.3-astra")
  assert.equal(buildOpenCodeConfig(rows).model, "pirten/gpt-6.3-astra")
})

test("registers the Pirten provider with API-key login", async () => {
  const plugin = await PirtenPlugin({}, {})
  const cfg = { provider: {} }
  await plugin.config(cfg)
  assert.equal(cfg.provider.pirten.api, BASE_URL)
  assert.equal(plugin.auth.provider, "pirten")
  assert.equal(plugin.auth.methods.length, 1)
  assert.equal(plugin.auth.options.find(option => option.key === "websocket").default, false)
})

test("provider headers apply to models, quota and HTTP with case-insensitive overrides", async (t) => {
  const seen = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    seen.push([url, new Headers(init.headers)])
    return Response.json({ data: [], quota: {} })
  })
  const auth = { type: "api", key: "fixture" }
  const plugin = await PirtenPlugin({}, {
    baseUrl: testUrl, headers: { "X-Route": "local", "User-Agent": "custom" },
  })
  await plugin.provider.models({}, { auth })
  await plugin.auth.usage(async () => auth)
  const client = await plugin.auth.loader(async () => auth)
  await client.fetch(testUrl + "/responses", {
    method: "POST", headers: { "x-route": "agent", "user-agent": "agent" }, body: JSON.stringify(responseTurns(1)),
  })
  assert.deepEqual(seen.map(([url]) => url), ["/models", "/usage", "/responses"].map(path => testUrl + path))
  for (const [, headers] of seen) {
    assert.equal(headers.get("x-route"), "local")
    assert.equal(headers.get("user-agent"), "custom")
    assert.equal(headers.get("authorization"), "Bearer fixture")
  }
})

async function socketFixture(t, connect) {
  const sockets = []
  t.mock.method(globalThis, "WebSocket", function (url, { headers }) {
    const socket = {
      url,
      headers: new Headers(headers),
      close() { this.closed = true },
      reply(event) { this.onmessage({ data: JSON.stringify(event) }) },
    }
    sockets.push(socket)
    queueMicrotask(() => connect(socket))
    return socket
  })
  const http = t.mock.method(globalThis, "fetch", async () => Response.json({ http: true }))
  const magpie = { option: (provider, key) => provider === "pirten" && key === "websocket" }
  const plugin = await PirtenPlugin({ magpie }, { baseUrl: testUrl, headers: { "X-Route": "local" } })
  const client = await plugin.auth.loader(async () => ({ type: "api", key: "fixture" }))
  function send(signal) {
    return client.fetch(testUrl + "/responses", {
      method: "POST", signal, headers: { "x-magpie-work-dir": "private", "session-id": "original" },
      body: JSON.stringify({ ...responseTurns(1), stream: true }),
    })
  }
  return { send, sockets, http, magpie }
}

test("the live provider switch sends normalized Responses over WebSocket and returns SSE", async (t) => {
  const { send, sockets, http, magpie } = await socketFixture(t, socket => {
    socket.send = text => { socket.body = JSON.parse(text) }
    socket.onopen()
    socket.reply({ type: "response.created" })
    socket.reply({ type: "response.completed" })
  })
  const result = await send()
  const [socket] = sockets
  assert.equal(socket.url, "wss://pirten.invalid/v1/responses")
  assert.equal(socket.headers.get("authorization"), "Bearer fixture")
  assert.equal(socket.headers.get("x-route"), "local")
  assert.equal(socket.headers.get("session-id"), "original")
  assert.equal(socket.headers.has("x-magpie-work-dir"), false)
  assert.equal(socket.body.type, "response.create")
  assert.equal(socket.body.store, false)
  assert.equal(socket.body.previous_response_id, undefined)
  assert.equal(socket.body.stream, undefined)
  assert.match(await result.text(), /event: response.created.*event: response.completed/s)
  assert.equal(socket.closed, true)
  assert.equal(http.mock.callCount(), 0)
  magpie.option = () => false
  await send()
  assert.equal(http.mock.callCount(), 1)
})

test("a failed upgrade falls back to HTTP for ten minutes", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const { send, sockets, http } = await socketFixture(t, socket => socket.onerror())
  await send()
  await send()
  assert.equal(sockets.length, 1)
  now += 600001
  await send()
  assert.equal(sockets.length, 2)
  assert.equal(http.mock.callCount(), 3)
})

test("WebSocket disconnects after sending and cancelled handshakes never replay the turn", async (t) => {
  const { send, sockets, http } = await socketFixture(t, socket => {
    socket.send = () => {}
    socket.onopen()
    socket.onclose()
  })
  await assert.rejects(send(), /WebSocket/)
  const controller = new AbortController()
  const pending = send(controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(sockets[1].closed, true)
  assert.equal(http.mock.callCount(), 0)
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

test("explicit folding shortens history and disables Responses chaining", () => {
  const body = responseTurns(90)
  const result = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard({ onLimit: "fold" })))
  assert.equal(result.store, false)
  assert.equal("previous_response_id" in result, false)
  assert.ok(result.input.length < body.input.length)
  assert.match(JSON.stringify(result.input), /turn-guard-checkpoint/)
})

async function testTransport(t, turnGuard, respond = () => Response.json({ upstream: true })) {
  const plugin = await PirtenPlugin({}, { baseUrl: testUrl, turnGuard })
  const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-local-test" }))
  const forwarded = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, testUrl + "/responses")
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

function magpieSummary(text) {
  return { type: "compaction", encrypted_content: "magpie1:" + Buffer.from(text).toString("base64url") }
}

test("default requests retain the full native history and session beyond 100 calls", async (t) => {
  const meta = { session_id: "original", thread_id: "original", turn_id: "turn", request_kind: "turn" }
  const headers = {
    "session-id": "original", "thread-id": "original", "x-magpie-session": "original",
    "x-codex-turn-metadata": JSON.stringify(meta), "x-codex-window-id": "original:3",
  }
  const { send, forwarded } = await testTransport(t, undefined, (body, actual) => {
    for (const [name, value] of Object.entries(headers)) assert.equal(actual.get(name), value)
    return Response.json({ ok: true })
  })
  const body = {
    ...responseTurns(0), stream: true, prompt_cache_key: "original", client_metadata: meta,
    tools: [{ type: "function", name: "read" }], reasoning: { effort: "persistent" },
  }
  for (let i = 0; i < 101; i++) {
    body.input.push(
      { type: "function_call", name: "read", arguments: "{}", call_id: "read-" + i },
      { type: "function_call_output", call_id: "read-" + i, output: "result " + i },
      { role: "assistant", content: "progress " + i },
      { role: "user", content: "follow-up " + i },
    )
    await send(body, headers)
  }
  assert.equal(forwarded.length, 101)
  for (const [i, sent] of forwarded.entries()) {
    assert.equal(sent.prompt_cache_key, "original")
    assert.deepEqual(sent.client_metadata, meta)
    assert.equal(sent.input.length, 1 + (i + 1) * 4)
  }
  assert.deepEqual(forwarded.at(-1).input, body.input)
  assert.deepEqual(forwarded.at(-1).tools, body.tools)
  assert.deepEqual(forwarded.at(-1).reasoning, body.reasoning)
})

test("preserve mode keeps chat tools and leaves a history rejection intact", async (t) => {
  const { send, forwarded } = await testTransport(t, { maxTurns: 20 }, () => invalidRequest("当前会话模型已回复 100 轮"))
  const messages = [{ role: "user", content: "check" }]
  for (let i = 0; i < 24; i++) {
    const id = "call-" + i
    messages.push(
      { role: "assistant", tool_calls: [{ id, function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: "checked" },
    )
  }
  const result = await send({ messages })
  assert.equal((await result.json()).error.code, "invalid_request_error")
  assert.deepEqual(forwarded, [{ messages }])
})

test("session limits, rate limits and service errors pass through once in every history mode", async (t) => {
  const errors = [
    [400, sessionLimit], [429, sessionLimit], [429, "当前出口网络并发请求数已达上限，请稍后再试"],
    [429, "账号每日累计调用已达 100 次上限"], [503, "billing service unavailable"],
  ]
  for (const onLimit of ["preserve", "fold", "compact"]) {
    let calls = 0
    const { send, forwarded } = await testTransport(t, { onLimit }, (body, headers) => {
      assert.equal(headers.get("session-id"), "original")
      const [status, message] = errors[calls++]
      return Response.json({ error: { message } }, { status, headers: { "retry-after": "45" } })
    })
    for (const [status, message] of errors) {
      const response = await send(responseTurns(2), { "session-id": "original", "x-magpie-caller-agent": "codex" })
      assert.equal(response.status, status)
      assert.equal(response.headers.get("retry-after"), "45")
      assert.equal((await response.json()).error.message, message)
    }
    assert.equal(forwarded.length, errors.length)
  }
})

const paused = "Pirten Free API: 账号因长期对话通过率过低已暂停 API 调用，如有误判请联系管理员解封"

test("a WebSocket suspension enters the same cooldown as HTTP", async (t) => {
  const { send, sockets, http } = await socketFixture(t, socket => {
    socket.send = () => {}
    socket.onopen()
    socket.reply({ type: "error", status: 403, error: { message: paused } })
  })
  assert.equal((await send()).status, 403)
  assert.equal((await (await send()).json()).error.message, paused)
  assert.equal(sockets.length, 1)
  assert.equal(http.mock.callCount(), 0)
})

test("an account suspension stops reconnects across threads while local compaction remains available", async (t) => {
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const { send, forwarded } = await testTransport(t, undefined, () => {
    if (forwarded.length === 1) return Response.json({ error: { message: paused } }, { status: 403 })
    return Response.json({ ok: true })
  })
  const request = id => send({ ...responseTurns(1), stream: true }, { "session-id": id })
  const first = await request("one")
  assert.equal(first.status, 403)
  assert.equal((await first.json()).error.message, paused)
  const replies = await Promise.all([request("one"), request("two"), request("three")])
  for (const reply of replies) {
    assert.equal(reply.status, 403)
    assert.equal((await reply.json()).error.message, paused)
  }
  const compact = await send({ input: [...responseTurns(1).input, compactPrompt] }, compactMetadata)
  assert.match((await compact.json()).output[0].content[0].text, /answer 1/)
  assert.equal(forwarded.length, 1)
  now += 120_001
  assert.equal((await request("one")).status, 200)
  assert.equal(forwarded.length, 2)
})

test("suspensions are isolated by login and unrelated permission errors are not cached", async (t) => {
  const plugin = await PirtenPlugin({}, { baseUrl: testUrl })
  const login = key => plugin.auth.loader(async () => ({ type: "api", key }))
  const one = await login("first")
  const two = await login("second")
  const replies = [paused, "model access denied"]
  let count = 0
  t.mock.method(globalThis, "fetch", async () => {
    const message = replies[count++]
    if (message) return Response.json({ error: { message } }, { status: 403 })
    return Response.json({ ok: true })
  })
  const ask = client => client.fetch(testUrl + "/responses", { method: "POST", body: JSON.stringify(responseTurns(1)) })
  assert.equal((await ask(one)).status, 403)
  assert.equal((await (await ask(two)).json()).error.message, "model access denied")
  assert.equal((await ask(two)).status, 200)
  assert.equal((await (await ask(one)).json()).error.message, paused)
  assert.equal(count, 3)
})

test("model discovery uses the model list alone", async (t) => {
  const urls = []
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(url)
    return Response.json({ data: [{ id: "gpt-6.3-astra" }] })
  })
  const plugin = await PirtenPlugin({}, { baseUrl: testUrl })
  await plugin.provider.models({}, { auth: { type: "api", key: "fixture" } })
  assert.deepEqual(urls, [testUrl + "/models"])
})

test("a history turn limit retries within the same session and can still escalate to host compaction", async (t) => {
  const sessions = []
  const { send, forwarded } = await testTransport(t, { onLimit: "fold" }, (body, headers) => {
    sessions.push(headers.get("session-id"))
    if (sessions.length === 1) return invalidRequest("当前会话模型已回复 100 轮")
    return Response.json({ error: { code: "turn_limit", message: "Limit reached" } }, { status: 400 })
  })
  const result = await send(responseTurns(20), { "session-id": "same-thread" })
  assert.deepEqual(sessions, ["same-thread", "same-thread"])
  assert.equal(forwarded[1].input.filter(item => item.role === "assistant").length, 12)
  assert.equal((await result.json()).error.code, "context_length_exceeded")
})

test("an emergency fold stops immediately on a cumulative limit", async (t) => {
  const errors = ["当前会话模型已回复 100 轮", sessionLimit]
  const { send, forwarded } = await testTransport(t, { onLimit: "fold" }, () => invalidRequest(errors.shift()))
  const result = await send(responseTurns(21), { "session-id": "original" })
  assert.equal(result.status, 400)
  assert.equal((await result.json()).error.message, sessionLimit)
  assert.equal(forwarded.length, 2)
})

test("compaction of a merged Codex message retains the prior summary and latest user request", async (t) => {
  const { send, forwarded } = await testTransport(t)
  const wrapper = "Another language model started to solve this problem and produced a summary.\n"
  const summary = "会话交接摘要（历史记录，按最新用户要求继续）\n\nprior progress"
  const input = [{ type: "message", role: "user", content: [
    { type: "input_text", text: "already summarized" }, { type: "input_text", text: wrapper + summary },
    { type: "input_text", text: "<environment_context>workspace</environment_context>" },
    { type: "input_text", text: "latest request" },
  ] }, compactPrompt]
  const result = await send({ input }, compactMetadata)
  const text = (await result.json()).output[0].content[0].text
  assert.match(text, /prior progress.*latest request/s)
  assert.doesNotMatch(text, /already summarized|workspace/)
  assert.equal(forwarded.length, 0)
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

test("native Codex v2 receives one compaction item and can replay it without calling Pirten to compact", async (t) => {
  const { send, forwarded } = await testTransport(t)
  const body = responseTurns(1)
  body.input.push({ type: "compaction_trigger" })
  const reply = await send({ ...body, client_metadata: compactMetadata, stream: true })
  const events = (await reply.text()).trim().split("\n\n").map(frame => JSON.parse(frame.split("data: ")[1]))
  assert.deepEqual(events.map(event => event.type), [
    "response.created", "response.output_item.added", "response.output_item.done", "response.completed",
  ])
  const item = events[2].item
  assert.equal(item.type, "compaction")
  assert.match(item.encrypted_content, /^magpie1:/)
  assert.deepEqual(events.at(-1).response.output, [item])
  assert.equal(forwarded.length, 0)
  await send({ model: body.model, input: [item, { role: "user", content: "continue" }] })
  assert.equal(forwarded.length, 1)
  assert.match(forwarded[0].input[0].content[0].text, /initial.*answer 1/s)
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
