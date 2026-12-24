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

test("folds old request history and disables Responses chaining", () => {
  const body = responseTurns(90)
  const result = JSON.parse(prepareRequestBody(JSON.stringify(body), resolveTurnGuard()))
  assert.equal(result.store, false)
  assert.equal("previous_response_id" in result, false)
  assert.ok(result.input.length < body.input.length)
  assert.match(JSON.stringify(result.input), /turn-guard-checkpoint/)
})
