import { expect, test } from "bun:test"

import { createTemplateLoader, fetchXingchiOpenCodeModels, parseOpenCodeTemplate } from "../xingchi-template.mjs"

const html = '<script type="module" crossorigin src="/assets/index-current123.js"></script>'
const index = 'const page=()=>import("./KeysView-current456.js")'
const keyPage = `function Ie(r,u,p,b){const h={[r]:{options:{baseURL:u,apiKey:p}}},L={limit:{context:160e4,output:192e3},options:{store:!1},variants:{low:{},medium:{},high:{},max:{}}},O={"gpt-6.3-astra":{name:"Astra from the current template",...L},"model-added-this-week":{name:"New Model",limit:{context:765432,output:54321},variants:{low:{},high:{}}}};r==="openai"?h[r].models=O:0;}`

function fixtureFetch(overrides = {}) {
  const calls = []
  const responses = new Map([
    ["https://xingchiapi.com/", html],
    ["https://xingchiapi.com/assets/index-current123.js", index],
    ["https://xingchiapi.com/assets/KeysView-current456.js", keyPage],
    ...Object.entries(overrides),
  ])
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), credentials: init.credentials, redirect: init.redirect, headers: new Headers(init.headers) })
    const value = responses.get(String(url))
    if (value instanceof Response) return value.clone()
    return new Response(value ?? "not found", { status: value === undefined ? 404 : 200 })
  }
  return { fetchImpl, calls }
}

test("reads current model names, limits, variants, and shared object spreads from the website", async () => {
  const { fetchImpl, calls } = fixtureFetch()
  const models = await fetchXingchiOpenCodeModels({ fetchImpl })

  expect(Object.keys(models)).toEqual(["gpt-6.3-astra", "model-added-this-week"])
  expect(models["gpt-6.3-astra"]).toEqual({
    name: "Astra from the current template",
    limit: { context: 1600000, output: 192000 },
    variants: { low: {}, medium: {}, high: {}, max: {} },
  })
  expect(models["model-added-this-week"].limit).toEqual({ context: 765432, output: 54321 })
  expect(calls.map(({ url }) => url)).toEqual([
    "https://xingchiapi.com/",
    "https://xingchiapi.com/assets/index-current123.js",
    "https://xingchiapi.com/assets/KeysView-current456.js",
  ])
  for (const call of calls) {
    expect(call.credentials).toBe("omit")
    expect(call.redirect).toBe("error")
    expect(call.headers.has("authorization") || call.headers.has("cookie")).toBe(false)
  }
})

test("uses only the OpenAI branch and plain data, without applying web request options", () => {
  const models = parseOpenCodeTemplate(`
    function config(platform, out) {
      const shared = { limit: { context: 8e5, output: 64e3 }, options: { baseURL: 'ignored' } }
      const other = { unrelated: { ...shared } }
      const more = {
        'a-model': { ...shared, name: '{env:IGNORED}', variants: { high: { body: 'ignored' } } },
        'missing-limit': { limit: getDynamicValue() },
        'bad-limit': { limit: { context: 10, output: 20 } }
      }
      platform === 'gemini' ? out[platform].models = other : 'openai' === platform && (out[platform].models = more)
    }
  `)
  expect(Object.keys(models)).toEqual(["a-model"])
  expect(models["a-model"]).toEqual({ name: "a-model", limit: { context: 800000, output: 64000 }, variants: { high: {} } })
})

test("deduplicates simultaneous requests, follows manual refresh and keeps the last good public template", async () => {
  const fixture = fixtureFetch()
  let page = keyPage
  const load = createTemplateLoader(async (url, init) => {
    const res = await fixture.fetchImpl(url, init)
    if (url.includes("KeysView-")) return new Response(page)
    return res
  })
  const [first, second] = await Promise.all([load(), load()])
  expect(first).toEqual(second)
  expect(fixture.calls).toHaveLength(3)
  page = keyPage.replace("160e4", "210e4")
  expect((await load())["gpt-6.3-astra"].limit.context).toBe(1600000)
  expect((await load(true))["gpt-6.3-astra"].limit.context).toBe(2100000)
  page = "/* no template here */"
  expect((await load(true))["gpt-6.3-astra"].limit.context).toBe(2100000)
})

test("fails closed if the template points at another host or changes format", async () => {
  const crossOrigin = fixtureFetch({
    "https://xingchiapi.com/": '<script src="https://attacker.example/assets/index-evil.js"></script>',
  })
  await expect(fetchXingchiOpenCodeModels({ fetchImpl: crossOrigin.fetchImpl })).rejects.toThrow("Invalid page script URL")

  const changedFormat = fixtureFetch({
    "https://xingchiapi.com/assets/KeysView-current456.js": "function renderKeys() { return {}; }",
  })
  await expect(fetchXingchiOpenCodeModels({ fetchImpl: changedFormat.fetchImpl })).rejects.toThrow("Could not find the OpenCode model catalog")
})
