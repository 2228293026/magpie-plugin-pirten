import { expect, test } from "bun:test"

import { XingchiPlugin } from "../index.mjs"
import { buildOpenCodeConfig, fetchOpenCodeConfig, modelCatalog } from "../opencode-config.mjs"
import { parseArgs, pluginModelLimits } from "../scripts/export-opencode-config.mjs"

const templateModels = {
  "gpt-6.3-astra": {
    name: "GPT-6.3 Astra",
    limit: { context: 1050000, output: 128000 },
    options: { store: false },
    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
  "gpt-6-sol": {
    name: "GPT-6 Sol",
    limit: { context: 1050000, output: 128000 },
    options: { store: false },
    variants: { none: {}, low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", limit: { context: 400000, output: 128000 }, variants: { low: {}, medium: {}, high: {} } },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", limit: { context: 128000, output: 32000 }, variants: { low: {}, medium: {}, high: {} } },
}

function fetchWithCurrentTemplate(url, init) {
  const headers = new Headers(init.headers)
  if (init.credentials !== "omit" || headers.has("authorization") || headers.has("cookie")) {
    throw new Error("The public template must not receive account credentials")
  }
  switch (url) {
    case "https://xingchiapi.com/": return new Response('<script src="/assets/index-fixture.js"></script>')
    case "https://xingchiapi.com/assets/index-fixture.js": return new Response('import("./KeysView-fixture.js")')
    case "https://xingchiapi.com/assets/KeysView-fixture.js":
      return new Response(`function config(p,h){const models=${JSON.stringify(templateModels)};p==="openai"?h[p].models=models:0;}`)
    default: throw new Error(`Unexpected request ${url}`)
  }
}

test("the current website catalog supplies Astra's context and output limits", () => {
  const config = buildOpenCodeConfig([{ id: "gpt-6.3-astra" }], { templateModels })
  const entry = config.providers.xingchi.models["gpt-6.3-astra"]

  expect(config.model).toBe("xingchi/gpt-6.3-astra")
  expect(entry.limit).toStrictEqual({ context: 1050000, output: 128000 })
  expect(entry.body).toEqual({ store: false })
  expect(entry.capabilities.reasoning.effort).toEqual(["low", "medium", "high", "xhigh", "max"])
})

test("OpenCode import lists only text models returned by this API key", () => {
  const config = buildOpenCodeConfig([
    { id: "gpt-6.3-astra", display_name: "Astra", modalities: { input: ["text"], output: ["text"] } },
    { id: "gpt-image-2", display_name: "Image", modalities: { input: ["text"], output: ["image"] } },
    { id: "gpt-audio-only", modalities: { input: ["audio"], output: ["audio"] } },
    { id: "sample/coder", display_name: "Custom coder", modalities: { input: ["text"] } },
    { id: "sample/coder", display_name: "Duplicate" },
  ], { templateModels })

  expect(Object.keys(config.providers.xingchi.models)).toEqual(["gpt-6.3-astra", "sample/coder"])
  expect(config.providers.xingchi.models["sample/coder"].name).toBe("Custom coder")
  expect(config.providers.xingchi.models["sample/coder"].limit).toEqual({
    context: 128000, output: 32768,
  })
  expect(JSON.stringify(config)).not.toContain("gpt-image-2")
})

test("OpenCode V2 uses names, reasoning levels, and limits from the current template", () => {
  const config = buildOpenCodeConfig(["gpt-6-sol"], { templateModels })
  const provider = config.providers.xingchi
  expect(config.model).toBe("xingchi/gpt-6-sol")
  expect(provider.package).toBe("@opencode/ai/providers/openai/responses")
  expect(provider.env).toEqual(["XINGCHI_API_KEY"])
  expect(provider.settings).toEqual({ baseURL: "https://api.xingchiapi.com/v1" })
  expect(provider.headers["User-Agent"]).toMatch(/^opencode\//)
  expect(provider.models["gpt-6-sol"].capabilities.reasoning.toggle).toBe(true)
})

test("model limit overrides are validated and fit the input/output budget", () => {
  const config = buildOpenCodeConfig(["gpt-6.3-astra"], {
    templateModels,
    modelLimits: { "gpt-6.3-astra": { context: 500000, output: 64000 } },
  })
  expect(config.providers.xingchi.models["gpt-6.3-astra"].limit).toEqual({
    context: 500000, output: 64000,
  })
  expect(() => buildOpenCodeConfig(["gpt-6.3-astra"], {
    templateModels,
    modelLimits: { "gpt-6.3-astra": { context: 100, input: 80, output: 80 } },
  })).toThrow("input + output <= context")
  expect(() => buildOpenCodeConfig(["new-model"], { templateModels, modelLimits: { "new-model": { output: -1 } } }))
    .toThrow("positive safe integers")
  expect(() => buildOpenCodeConfig(["new-model"], { templateModels, modelLimits: { "new-model": { context: 32768 } } }))
    .toThrow("output < context")
})

test("new model IDs and token limits follow changes in the live template", () => {
  const liveTemplate = {
    ...templateModels,
    "gpt-6.3-astra": { ...templateModels["gpt-6.3-astra"], limit: { context: 1600000, output: 192000 } },
    "model-added-this-week": {
      name: "Model added this week",
      limit: { context: 765432, output: 54321 },
      variants: { low: {}, high: {} },
    },
  }
  const models = modelCatalog(["gpt-6.3-astra", "model-added-this-week"], {}, liveTemplate)
  expect(models["gpt-6.3-astra"].limit).toEqual({ context: 1600000, output: 192000 })
  expect(models["model-added-this-week"]).toMatchObject({
    name: "Model added this week",
    limit: { context: 765432, output: 54321 },
    variants: { low: {}, high: {} },
  })
})

test("input window is limited only when the user specifies it", () => {
  const id = "gpt-6.3-astra"
  for (const override of [{}, { input: 922000 }]) {
    const models = modelCatalog([{ id }], { [id]: override }, templateModels)
    expect(models[id].limit).toStrictEqual({ context: 1050000, output: 128000, ...override })
  }
})

test("invalid rows and OpenCode placeholders are not copied into the config", () => {
  const config = buildOpenCodeConfig([
    null, { id: 123 }, "__proto__", "constructor", "{env:OTHER}",
    { id: "custom:run", display_name: "{file:example.txt}", tool_call: false },
  ])
  expect(Object.keys(config.providers.xingchi.models)).toEqual(["custom:run"])
  expect(config.providers.xingchi.models["custom:run"].name).toBe("custom:run")
  expect(config.providers.xingchi.models["custom:run"].capabilities.tools).toBe(false)
})

test("API-key export only sends the key to the gateway and enriches its list from the public template", async () => {
  const calls = []
  const config = await fetchOpenCodeConfig("sk-private-test", {
    fetchImpl: async (url, init) => {
      if (url.startsWith("https://xingchiapi.com/")) return fetchWithCurrentTemplate(url, init)
      const headers = new Headers(init.headers)
      calls.push({ url: String(url), authorization: headers.get("authorization"), ua: headers.get("user-agent"), credentials: init.credentials })
      return Response.json({ data: [{ id: "gpt-6.3-astra" }, { id: "gpt-image-2" }] })
    },
  })

  expect(calls).toEqual([{
    url: "https://api.xingchiapi.com/v1/models", authorization: "Bearer sk-private-test", ua: expect.stringMatching(/^opencode\//), credentials: "omit",
  }])
  expect(Object.keys(config.providers.xingchi.models)).toEqual(["gpt-6.3-astra"])
  expect(config.providers.xingchi.models["gpt-6.3-astra"].limit.context).toBe(1050000)
  expect(JSON.stringify(config)).not.toContain("sk-private-test")
})

test("template-only export includes every template model without a key or account lookup", async () => {
  const config = await fetchOpenCodeConfig(undefined, { fetchImpl: fetchWithCurrentTemplate, templateOnly: true })
  expect(Object.keys(config.providers.xingchi.models)).toEqual(Object.keys(templateModels))
  expect(config.providers.xingchi.models["gpt-5.4-mini"].limit).toEqual({ context: 400000, output: 128000 })
  expect(config.providers.xingchi.env).toEqual(["XINGCHI_API_KEY"])
})

test("API-key config export returns actionable auth, response, and empty-catalog errors", async () => {
  await expect(fetchOpenCodeConfig("bad-key", {
    fetchImpl: async () => new Response("secret should not be returned", { status: 401 }),
  })).rejects.toThrow("HTTP 401")
  await expect(fetchOpenCodeConfig("sk-key", {
    fetchImpl: async () => Response.json({ data: [] }),
  })).rejects.toThrow("no usable text models")
  await expect(fetchOpenCodeConfig("sk-key", {
    fetchImpl: async () => Response.json({ data: {} }),
  })).rejects.toThrow("invalid model list")
  await expect(fetchOpenCodeConfig("sk-key", {
    fetchImpl: async () => new Response("not JSON"),
  })).rejects.toThrow("invalid model-list response")
})

test("Magpie and direct export apply the same overrides; only Magpie probes tools, once per id", async () => {
  const originalFetch = globalThis.fetch
  const rows = [{ id: "gpt-6.3-astra" }, { id: "gpt-6.3-astra" }, { id: "gpt-image-2" }, { id: "other" }]
  const options = {
    baseUrl: "https://example.test/v1",
    modelLimits: { "gpt-6.3-astra": { context: 500000, output: 64000 }, other: { context: 220000, input: 160000 } },
  }
  const probes = []
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith("https://xingchiapi.com/")) return fetchWithCurrentTemplate(url, init)
      if (url === `${options.baseUrl}/models`) return Response.json({ data: rows })
      if (url === `${options.baseUrl}/responses`) {
        probes.push(JSON.parse(init.body).model)
        return Response.json({ output: [] })
      }
      throw new Error(`Unexpected request ${String(url)}`)
    }
    const plugin = await XingchiPlugin({}, options)
    const provider = {}
    await plugin.config({ provider })
    expect(provider.xingchi.models).toEqual({})

    const models = await plugin.provider.models(provider.xingchi, { auth: { type: "api", key: "sk-test" } })
    const exported = buildOpenCodeConfig(rows, { ...options, templateModels }).providers.xingchi.models
    expect(Object.keys(models)).toEqual(["gpt-6.3-astra", "other"])
    expect(probes.sort()).toEqual(["gpt-6.3-astra", "other"])
    expect(models["gpt-6.3-astra"].limit).toEqual({ context: 500000, output: 64000 })
    expect(models.other.limit).toEqual({ context: 220000, input: 160000, output: 32768 })
    for (const id of Object.keys(models)) expect(models[id].limit).toEqual(exported[id].limit)
    globalThis.fetch = async () => new Response(null, { status: 503 })
    expect(await plugin.provider.models(provider.xingchi, { auth: { type: "api", key: "sk-test" } }))
      .toBe(provider.xingchi.models)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("full template mode distinguishes account models and skips probes for template-only models", async () => {
  const originalFetch = globalThis.fetch
  const probes = []
  try {
    globalThis.fetch = async (url, init) => {
      if (url.endsWith("/models")) {
        const id = init.headers.authorization === "Bearer one" ? "gpt-6-sol" : "gpt-5.4-mini"
        return Response.json({ data: [{ id }, { id: "gpt-image-2" }] })
      }
      if (url.endsWith("/responses")) {
        probes.push(JSON.parse(init.body).model)
        return Response.json({ output: [] })
      }
      return fetchWithCurrentTemplate(url, init)
    }
    const plugin = await XingchiPlugin({}, { includeTemplateModels: true })
    const list = (key) => plugin.provider.models({ models: {} }, { auth: { type: "api", key } })
    const one = await list("one")
    const two = await list("two")
    expect(Object.keys(one).sort()).toEqual(Object.keys(templateModels).sort())
    expect(one["gpt-6-sol"].tag).toBeUndefined()
    expect(two["gpt-6-sol"].name).toContain("仅模板")
    expect(two["gpt-5.4-mini"].tag).toBeUndefined()
    expect(one["gpt-5.4-mini"].tag).toBe("当前 key 未列出")
    expect(probes).toEqual(["gpt-6-sol", "gpt-5.4-mini"])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("models new to the gateway retain their limits even before the template lists them", () => {
  const models = modelCatalog([
    { id: "new", limit: { context: 660000, output: 96000 } },
    { id: "small", context_window: 8192 },
    { id: "coder", context_length: 190000, max_output_tokens: 7000, reasoning_levels: ["low", "{env:OTHER}"] },
  ], {}, templateModels)
  expect(models.new.limit).toEqual({ context: 660000, output: 96000 })
  expect(models.small.limit.context).toBe(8192)
  expect(models.small.limit.output).toBeLessThan(8192)
  expect(models.coder.limit).toEqual({ context: 190000, output: 7000 })
  expect(models.coder.variants).toEqual({ low: {} })
})

test("a user-defined Magpie provider is left intact", async () => {
  const plugin = await XingchiPlugin({}, {})
  const config = { provider: { xingchi: { name: "custom", models: { custom: {} } } } }
  await plugin.config(config)
  expect(config.provider.xingchi).toEqual({ name: "custom", models: { custom: {} } })
})

test("config exporter accepts a password prompt and a path, never a command-line key", () => {
  expect(parseArgs([])).toEqual({ output: undefined, templateOnly: false })
  expect(parseArgs(["--template", "--output", "opencode.xingchi.jsonc"])).toEqual({ output: "opencode.xingchi.jsonc", templateOnly: true })
  expect(parseArgs(["--help"])).toEqual({ help: true })
  expect(() => parseArgs(["--key", "sk-secret"])).toThrow("Unknown argument")
})

test("config exporter honors only the installed Xingchi plugin's model limits", () => {
  const pluginPath = "./local-checkout"
  expect(pluginModelLimits({ plugins: [
    { spec: "some-other-provider", options: { modelLimits: { "gpt-6.3-astra": { context: 1 } } } },
    { spec: "fork/magpie-plugin-xingchi", options: { modelLimits: { "gpt-6.3-astra": { context: 777000 } } } },
    { spec: pluginPath, options: { modelLimits: { "gpt-6.3-astra": { context: 640000 } } } },
  ] }, pluginPath)).toEqual({ "gpt-6.3-astra": { context: 640000 } })
  expect(pluginModelLimits({ plugins: [
    { spec: "postdare/magpie-plugin-xingchi", off: true, options: { modelLimits: { "gpt-6.3-astra": { context: 2 } } } },
    { spec: "fork/magpie-plugin-xingchi", options: { modelLimits: { "gpt-6.3-astra": { context: 777000 } } } },
  ] }, pluginPath)).toEqual({ "gpt-6.3-astra": { context: 777000 } })
})

test("模板读取失败时正常导出退回网关返回的规格", async () => {
  const config = await fetchOpenCodeConfig("sk-key", {
    fetchImpl: async (url) => {
      if (String(url).startsWith("https://xingchiapi.com/")) return new Response("down", { status: 500 })
      return Response.json({ data: [{ id: "gpt-6.3-astra", limit: { context: 900000, output: 64000 } }] })
    },
  })
  expect(config.providers.xingchi.models["gpt-6.3-astra"].limit).toEqual({ context: 900000, output: 64000 })
})

test("--template 导出没有网关行可退，模板失败仍报错", async () => {
  await expect(
    fetchOpenCodeConfig(undefined, {
      templateOnly: true,
      fetchImpl: async () => new Response("down", { status: 500 }),
    }),
  ).rejects.toThrow("HTTP 500")
})
