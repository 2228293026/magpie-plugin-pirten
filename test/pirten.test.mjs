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

async function testTransport(t, turnGuard) {
  const plugin = await PirtenPlugin({}, { turnGuard })
  const client = await plugin.auth.loader(async () => ({ type: "api", key: "sk-local-test" }))
  const forwarded = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const text = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)
    forwarded.push(JSON.parse(text))
    return Response.json({ upstream: true })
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

  const replay = { type: "compaction", encrypted_content: "magpie1:" + Buffer.from(summary).toString("base64url") }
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
