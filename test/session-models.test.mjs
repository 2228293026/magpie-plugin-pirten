import { expect, test } from "bun:test"
import { XingchiPlugin } from "../index.mjs"

const BASE = "https://api.xingchiapi.com"
const KEY = "sk-session-test"
const WEB_MODELS = {
  "web-coder": { name: "Web Coder", limit: { context: 765432, output: 54321 }, variants: { low: {}, high: {} } },
  "web-reasoner": { name: "Web Reasoner", limit: { context: 400000, output: 64000 }, variants: { high: {} } },
}
const sessionAuth = (metadata = {}) => ({ type: "api", key: KEY, metadata: { accessToken: "web-token", ...metadata } })
const keys = (items, pages = 1) => Response.json({ code: 0, data: { items, pages } })
const currentKey = (group = { platform: "openai" }) => ({ key: KEY, group })

async function withSources(respond, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const call = { ...init, url, headers: new Headers(init?.headers) }
    calls.push(call)
    const response = await respond(call)
    if (response) return response
    if (url.startsWith("https://xingchiapi.com/")) {
      expect(call.headers.has("authorization") || call.headers.has("cookie")).toBe(false)
      expect(call.credentials).toBe("omit")
      switch (new URL(url).pathname) {
        case "/": return new Response('<script src="/assets/index-session.js"></script>')
        case "/assets/index-session.js": return new Response('import("./KeysView-session.js")')
        case "/assets/KeysView-session.js":
          return new Response(`function config(p,h){const models=${JSON.stringify(WEB_MODELS)};p==="openai"?h[p].models=models:0;}`)
      }
    }
    if (url.startsWith(`${BASE}/api/v1/keys?`)) return keys([currentKey()])
    if (url === `${BASE}/v1/models`) return Response.json({ data: [{ id: "gateway-only", context_window: 220000, max_output_tokens: 32000 }] })
    // 探测失败不应移除网页脚本里的型号，也不把本测试结果写入工具能力缓存。
    if (url === `${BASE}/v1/responses`) return new Response(null, { status: 503 })
    throw new Error(`Unexpected request ${url}`)
  }
  try {
    return await run(calls)
  } finally {
    globalThis.fetch = original
  }
}

test("网页会话按当前 key 的使用脚本列全模型，不再请求或取交集 /v1/models", async () => {
  await withSources(() => undefined, async (calls) => {
    const plugin = await XingchiPlugin({}, { modelLimits: { "web-coder": { context: 900000 } } })
    const models = await plugin.provider.models({ models: {} }, { auth: sessionAuth() })
    expect(Object.keys(models)).toEqual(Object.keys(WEB_MODELS))
    expect(models["web-coder"]).toMatchObject({ name: "Web Coder", limit: { context: 900000, output: 54321 }, variants: { low: {}, high: {} } })
    expect(models["web-reasoner"].limit).toEqual({ context: 400000, output: 64000 })
    expect(models["web-reasoner"].tag).toBeUndefined()
    expect(calls.some((call) => call.url.endsWith("/v1/models"))).toBe(false)
    const panel = calls.filter((call) => call.url.includes("/api/v1/"))
    expect(panel).toHaveLength(1)
    expect(panel[0].headers.get("authorization")).toBe("Bearer web-token")
    expect(panel[0].redirect).toBe("error")
    expect(calls.every((call) => !call.url.includes(KEY))).toBe(true)
    for (const probe of calls.filter((call) => call.url.endsWith("/responses"))) {
      expect(probe.headers.get("authorization")).toBe(`Bearer ${KEY}`)
      expect(probe.headers.has("cookie")).toBe(false)
    }
  })
})

test("网页会话令牌放在账号顶层或 metadata 都启用脚本，凭据不发到公开脚本或模型接口", async () => {
  for (const extra of [
    { metadata: { accessToken: "web-token" } },
    { metadata: { panelToken: "web-token" } },
    { panelToken: "web-token" },
  ]) {
    await withSources(() => undefined, async (calls) => {
      const plugin = await XingchiPlugin({}, {})
      const models = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: KEY, ...extra } })
      expect(Object.keys(models)).toEqual(Object.keys(WEB_MODELS))
      expect(calls.some((call) => call.url.includes("/api/v1/keys?") && call.headers.get("authorization") === "Bearer web-token")).toBe(true)
      expect(calls.some((call) => call.url.endsWith("/v1/models"))).toBe(false)
      for (const call of calls.slice(1)) {
        expect(call.headers.get("authorization")).toBe(call.url.endsWith("/responses") ? `Bearer ${KEY}` : null)
      }
    })
  }
})

test("没有网页会话时保持原逻辑，不触发密钥页面查询", async () => {
  for (const auth of [
    { type: "api", key: KEY },
    { type: "api", key: KEY, cookie: "ignored=value" },
    { type: "api", key: KEY, panelToken: "  " },
    { type: "api", key: KEY, metadata: { accessToken: "  " } },
    { type: "api", key: KEY, metadata: { panelToken: "" } },
  ]) {
    await withSources(() => undefined, async (calls) => {
      const plugin = await XingchiPlugin({}, {})
      const models = await plugin.provider.models({ models: {} }, { auth })
      expect(Object.keys(models)).toEqual(["gateway-only"])
      expect(calls[0].url).toBe(`${BASE}/v1/models`)
      expect(calls.some((call) => call.url.includes("/api/v1/"))).toBe(false)
    })
  }
})

test("逐页精确匹配当前 API key，不使用第一页其他 key 的分组", async () => {
  await withSources((call) => {
    if (!call.url.includes("/api/v1/keys?")) return
    return new URL(call.url).searchParams.get("page") === "1"
      ? keys([{ key: "sk-another-key", group: { platform: "gemini" } }], 2)
      : keys([currentKey()], 2)
  }, async (calls) => {
    const plugin = await XingchiPlugin({}, {})
    expect(Object.keys(await plugin.provider.models({ models: {} }, { auth: sessionAuth() }))).toEqual(Object.keys(WEB_MODELS))
    expect(calls.filter((call) => call.url.includes("/api/v1/keys?")).map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"])
  })
})

test("匹配不到 key、不适用 OpenAI 脚本或仅限 Claude Code 时保持原逻辑", async () => {
  for (const items of [
    [{ key: "sk-someone-else", group: { platform: "openai" } }],
    [currentKey({ platform: "gemini" })],
    [currentKey({ platform: "openai", claude_code_only: true })],
    [currentKey(null)],
  ]) {
    await withSources((call) => call.url.includes("/api/v1/keys?") ? keys(items) : undefined, async (calls) => {
      const plugin = await XingchiPlugin({}, {})
      const models = await plugin.provider.models({ models: {} }, { auth: sessionAuth() })
      expect(Object.keys(models)).toEqual(["gateway-only"])
      expect(calls.filter((call) => call.url.endsWith("/v1/models"))).toHaveLength(1)
    })
  }
})

test("网页会话过期后续期一次并写回，保持 API key 与已有账号信息", async () => {
  const written = []
  await withSources((call) => {
    if (call.url === `${BASE}/api/v1/auth/refresh`) {
      expect(JSON.parse(call.body)).toEqual({ refresh_token: "old-refresh" })
      return Response.json({ code: 0, data: { access_token: "fresh-token", refresh_token: "fresh-refresh" } })
    }
    if (call.url.includes("/api/v1/keys?") && call.headers.get("authorization") === "Bearer web-token") {
      return Response.json({ code: "TOKEN_EXPIRED" }, { status: 401 })
    }
  }, async (calls) => {
    const plugin = await XingchiPlugin({ client: { auth: { set: async (payload) => written.push(payload) } } }, {})
    const models = await plugin.provider.models({ models: {} }, { auth: sessionAuth({ refreshToken: "old-refresh", custom: "kept" }) })
    expect(Object.keys(models)).toEqual(Object.keys(WEB_MODELS))
    expect(calls.slice(0, 3).map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/keys", "/api/v1/auth/refresh", "/api/v1/keys"])
    expect(calls[2].headers.get("authorization")).toBe("Bearer fresh-token")
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ path: { id: "xingchi" }, body: { key: KEY, metadata: { accessToken: "fresh-token", panelToken: "fresh-token", refreshToken: "fresh-refresh", custom: "kept" } } })
  })
})

test("网页会话失效且无法续期时立即回退原逻辑，不循环请求", async () => {
  await withSources((call) => call.url.includes("/api/v1/keys?") ? new Response(null, { status: 401 }) : undefined, async (calls) => {
    const plugin = await XingchiPlugin({}, {})
    const models = await plugin.provider.models({ models: {} }, { auth: sessionAuth() })
    expect(Object.keys(models)).toEqual(["gateway-only"])
    expect(calls.filter((call) => call.url.includes("/api/v1/keys?"))).toHaveLength(1)
  })
})

test("网页会话无效、密钥页面异常或响应格式变化时退回正常清单", async () => {
  for (const response of [
    () => new Response(null, { status: 401 }),
    () => new Response(null, { status: 503 }),
    () => Response.json({ code: 1, data: { items: [currentKey()] } }),
    () => Response.json({ code: 0, data: { items: {} } }),
    () => { throw new Error("Network error") },
  ]) {
    await withSources((call) => call.url.includes("/api/v1/keys?") ? response() : undefined, async (calls) => {
      const plugin = await XingchiPlugin({}, {})
      expect(Object.keys(await plugin.provider.models({ models: {} }, { auth: sessionAuth() }))).toEqual(["gateway-only"])
      expect(calls.filter((call) => call.url.includes("/api/v1/keys?"))).toHaveLength(1)
    })
  }
})

test("续期失败或重试仍然 401 时不循环续期", async () => {
  for (const refreshOK of [false, true]) {
    await withSources((call) => {
      if (call.url.includes("/api/v1/keys?")) return new Response(null, { status: 401 })
      if (call.url.endsWith("/auth/refresh")) {
        return refreshOK ? Response.json({ code: 0, data: { access_token: "still-invalid" } }) : new Response(null, { status: 401 })
      }
    }, async (calls) => {
      const plugin = await XingchiPlugin({}, {})
      expect(Object.keys(await plugin.provider.models({ models: {} }, { auth: sessionAuth({ refreshToken: "refresh" }) }))).toEqual(["gateway-only"])
      expect(calls.filter((call) => call.url.endsWith("/auth/refresh"))).toHaveLength(1)
      expect(calls.filter((call) => call.url.includes("/api/v1/keys?"))).toHaveLength(refreshOK ? 2 : 1)
    })
  }
})

test("脚本无法读取时使用网关规格，只尝试一次脚本请求", async () => {
  await withSources((call) => call.url === "https://xingchiapi.com/" ? new Response(null, { status: 503 }) : undefined, async (calls) => {
    const plugin = await XingchiPlugin({}, {})
    const models = await plugin.provider.models({ models: {} }, { auth: sessionAuth() })
    expect(Object.keys(models)).toEqual(["gateway-only"])
    expect(models["gateway-only"].limit).toEqual({ context: 220000, output: 32000 })
    expect(calls.filter((call) => call.url === "https://xingchiapi.com/")).toHaveLength(1)
  })
})

test("网页脚本和网关都失败时保留宿主上一次模型", async () => {
  await withSources((call) => call.url.startsWith("https://xingchiapi.com/") || call.url.endsWith("/v1/models") ? new Response(null, { status: 503 }) : undefined, async () => {
    const plugin = await XingchiPlugin({}, {})
    const previous = { previous: {} }
    expect(await plugin.provider.models({ models: previous }, { auth: sessionAuth() })).toBe(previous)
  })
})

test("同一插件的不同账号分别匹配 key 和会话，不共享私密清单", async () => {
  await withSources((call) => {
    if (!call.url.includes("/api/v1/keys?")) return
    return call.headers.get("authorization") === "Bearer other-token"
      ? keys([{ key: "sk-other", group: { platform: "gemini" } }])
      : keys([currentKey()])
  }, async (calls) => {
    const plugin = await XingchiPlugin({}, { includeTemplateModels: false })
    const list = (auth) => plugin.provider.models({ models: {} }, { auth })
    expect(Object.keys(await list(sessionAuth()))).toEqual(Object.keys(WEB_MODELS))
    expect(Object.keys(await list({ type: "api", key: "sk-other", metadata: { accessToken: "other-token" } }))).toEqual(["gateway-only"])
    expect(calls.filter((call) => call.url.includes("/api/v1/keys?")).map((call) => call.headers.get("authorization"))).toEqual(["Bearer web-token", "Bearer other-token"])
    expect(calls.filter((call) => call.url === "https://xingchiapi.com/")).toHaveLength(1)
  })
})
