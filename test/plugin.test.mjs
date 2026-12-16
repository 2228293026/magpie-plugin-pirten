import { expect, test } from "bun:test"
import { _internal, XingchiPlugin } from "../index.mjs"

const {
  normalizeResponsesBody,
  pickUserAgent,
  resolveUserAgent,
  clientUserAgent,
  fallbackUserAgents,
  uaToken,
  probeToolSupport,
  mapWithLimit,
  UA_PRESETS,
  DEFAULT_UA,
} = _internal

test("uaToken 只取斜杠前的客户端名", () => {
  expect(uaToken("omp/18.22.2")).toBe("omp")
  expect(uaToken("opencode/1.0.0 (magpie)")).toBe("opencode")
  expect(uaToken("Bun/1.4.2")).toBe("bun")
  expect(uaToken("omp")).toBe(null)
  expect(uaToken(undefined)).toBe(null)
})

test("白名单内的 UA 保留，其余替换成默认客户端", () => {
  expect(pickUserAgent("cursor/1.0")).toBe("cursor/1.0")
  expect(pickUserAgent("Roo-Code/3.0.0")).toBe("Roo-Code/3.0.0")
  expect(pickUserAgent("Bun/1.4.2")).toBe(DEFAULT_UA)
  expect(pickUserAgent(null)).toBe(DEFAULT_UA)
})

// 网关按版本放行（实测 2026-12-16）：OpenCode 2.5.1 起放行（2.4.0/2.4.5/2.5.0 被 403），
// omp 19.0.0 起放行（18.x 被 403），Claude Code 跨协议被拒。
test("被网关拒绝的旧版本 UA 不再保留", () => {
  expect(pickUserAgent("opencode/1.19.6")).toBe(DEFAULT_UA)
  expect(pickUserAgent("OPENCODE/1.0.0")).toBe(DEFAULT_UA)
  expect(pickUserAgent("opencode/2.4.0")).toBe(DEFAULT_UA)
  expect(pickUserAgent("opencode/2.4.5")).toBe(DEFAULT_UA)
  expect(pickUserAgent("opencode/2.5.0")).toBe(DEFAULT_UA)
  expect(pickUserAgent("omp/18.22.2")).toBe(DEFAULT_UA)
  expect(pickUserAgent("omp/18.99.0")).toBe(DEFAULT_UA)
  expect(pickUserAgent("claude-cli/2.1.327 (external, cli)")).toBe(DEFAULT_UA)
  expect(pickUserAgent("claude-code/2.0.0")).toBe(DEFAULT_UA)
  expect(pickUserAgent("opencode/2.5.1")).toBe("opencode/2.5.1")
  expect(pickUserAgent("omp/19.0.0")).toBe("omp/19.0.0")
})

test("默认 UA 必须是网关当前放行的版本", () => {
  expect(DEFAULT_UA).toBe("opencode/2.5.1")
  expect(pickUserAgent("Bun/1.4.2")).toBe(DEFAULT_UA)
})

test("显式配置的 UA 优先", () => {
  expect(pickUserAgent("claude-cli/2.0.0", "omp/18.22.2")).toBe("omp/18.22.2")
  expect(pickUserAgent("Bun/1.4.2", "omp/18.22.2")).toBe("omp/18.22.2")
})

test("UA 预设名解析成真实客户端的 UA", () => {
  expect(resolveUserAgent("opencode")).toBe(UA_PRESETS.opencode)
  expect(resolveUserAgent("Claude")).toBe(UA_PRESETS.claude)
  expect(resolveUserAgent("cline")).toBe(UA_PRESETS.cline)
})

test("UA 预设名大小写不敏感", () => {
  expect(resolveUserAgent("OMP")).toBe(UA_PRESETS.omp)
  expect(resolveUserAgent("Cursor")).toBe(UA_PRESETS.cursor)
})

test("完整 UA 字符串原样使用，未知值返回 null", () => {
  expect(resolveUserAgent("claude-cli/2.1.327 (external, cli)")).toBe("claude-cli/2.1.327 (external, cli)")
  expect(resolveUserAgent("Bun/1.4.2")).toBe("Bun/1.4.2")
  expect(resolveUserAgent("nonsense")).toBe(null)
  expect(resolveUserAgent(undefined)).toBe(null)
})

test("每个 UA 预设的第一段都在网关白名单里", () => {
  for (const [key, ua] of Object.entries(UA_PRESETS)) {
    expect(uaToken(ua)).not.toBe(null)
    expect(_internal.ALLOWED_UA_TOKENS.has(uaToken(ua))).toBe(true)
  }
})

test("删掉 previous_response_id 并关闭 store", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({ model: "gpt-5.6", previous_response_id: "resp_1", store: true, input: "hi" }),
    ),
  )
  expect(out.previous_response_id).toBeUndefined()
  expect(out.store).toBe(false)
  expect(out.input).toBe("hi")
})

test("system / developer 消息提升为 instructions", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({
        model: "gpt-5.6",
        input: [
          { role: "system", content: [{ type: "input_text", text: "sys" }] },
          { role: "developer", content: "dev" },
          { role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
      }),
    ),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hi" }] }])
  expect(out.instructions).toBe("sys\n\ndev")
})

test("只有 system 消息时降级成 user 消息", () => {
  const out = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-5.6", input: [{ role: "system", content: "only" }] })),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "only" }] }])
  expect(out.instructions).toBeUndefined()
})

test("非法 JSON 原样返回", () => {
  expect(normalizeResponsesBody("not json")).toBe("not json")
})

test("mapWithLimit 限制并发", async () => {
  let running = 0
  let peak = 0
  await mapWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async () => {
    running++
    peak = Math.max(peak, running)
    await new Promise((r) => setTimeout(r, 5))
    running--
  })
  expect(peak).toBeLessThanOrEqual(3)
  expect(peak).toBeGreaterThan(1)
})

test("mapWithLimit 全部执行", async () => {
  const seen = []
  await mapWithLimit([1, 2, 3, 4], 2, async (n) => {
    seen.push(n)
  })
  expect(seen.sort()).toEqual([1, 2, 3, 4])
})

test("mapWithLimit 空数组不报错", async () => {
  await mapWithLimit([], 4, async () => {
    throw new Error("不该被调用")
  })
})

test("探测请求必须带 stream: true（网关拒非流式）", async () => {
  const original = globalThis.fetch
  let sent = null
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(init.body)
    return new Response("event: response.created\n", { status: 200 })
  }
  try {
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(true)
    expect(sent.stream).toBe(true)
    expect(sent.tool_choice).toEqual({ type: "function", name: "probe_tool" })
  } finally {
    globalThis.fetch = original
  }
})

test("探测把各种网关回答归类", async () => {
  const original = globalThis.fetch
  const reply = async (status, body) => {
    globalThis.fetch = async () => new Response(body, { status })
  }
  try {
    // 成功 → 支持工具
    await reply(200, JSON.stringify({ output: [{ type: "function_call" }] }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(true)

    // 明确不支持工具 → 不支持
    await reply(400, JSON.stringify({ error: { message: "m requires Responses for tool calls; this account only supports Chat Completions" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(false)

    // 模型已不在账号池里 → 没测出来（不是"不支持工具"）
    await reply(400, JSON.stringify({ error: { message: 'Model "m" is not supported by any configured account in this group' } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 限流 → 没测出来
    await reply(429, JSON.stringify({ error: { message: "Upstream rate limit exceeded" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 上游 5xx → 没测出来
    await reply(503, JSON.stringify({ error: { message: "Service temporarily unavailable" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 网络异常 → 没测出来
    globalThis.fetch = async () => {
      throw new Error("boom")
    }
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)
  } finally {
    globalThis.fetch = original
  }
})

test("clientUserAgent 取客户端真实 UA，忽略 Magpie 自己写的 UA", () => {
  expect(clientUserAgent("opencode/2.5.1")).toBe("opencode/2.5.1")
  expect(clientUserAgent("  claude-cli/2.1.327 (external, cli) ")).toBe("claude-cli/2.1.327 (external, cli)")
  expect(clientUserAgent("magpie/0.1.6302")).toBe(null)
  expect(clientUserAgent("MAGPIE/9.9.9")).toBe(null)
  expect(clientUserAgent(null)).toBe(null)
  expect(clientUserAgent("")).toBe(null)
})

test("fallbackUserAgents 按配置 UA、默认 UA 去重回退", () => {
  expect(fallbackUserAgents("opencode/2.6.1", null)).toEqual([DEFAULT_UA])
  expect(fallbackUserAgents("opencode/1.19.6", "omp/19.6.0")).toEqual(["omp/19.6.0", DEFAULT_UA])
  expect(fallbackUserAgents("omp/19.6.0", "omp/19.6.0")).toEqual([DEFAULT_UA])
  expect(fallbackUserAgents(DEFAULT_UA, "omp/19.6.0")).toEqual(["omp/19.6.0"])
  expect(fallbackUserAgents(DEFAULT_UA, null)).toEqual([])
})

test("config 钩子默认 provider 带 passthrough，且不覆盖用户已有配置", async () => {
  const hooks = await XingchiPlugin({ client: {} }, {})
  const custom = { name: "custom", npm: "x", api: "https://example.test", models: {}, passthrough: false }
  const cfg = { provider: { xingchi: custom } }
  await hooks.config(cfg)
  expect(cfg.provider.xingchi).toEqual(custom)
  expect(cfg.provider.xingchi.passthrough).toBe(false)

  const empty = {}
  await hooks.config(empty)
  expect(empty.provider.xingchi.passthrough).toBe(true)
  expect(empty.provider.xingchi.npm).toBe("@ai-sdk/openai")
})

async function runLoaderFetch(options, incomingHeaders, respond) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_url, init) => {
    const headers = new Headers(init?.headers)
    calls.push({ ua: headers.get("user-agent"), headers })
    return respond(calls.length, headers)
  }
  try {
    const hooks = await XingchiPlugin({ client: {} }, options)
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
    const response = await loader.fetch("https://api.xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", ...incomingHeaders },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", stream: true }),
    })
    const text = await response.text()
    return { status: response.status, text, calls }
  } finally {
    globalThis.fetch = original
  }
}

const clientNotAllowed = () =>
  new Response(JSON.stringify({ error: { code: "client_not_allowed", message: "client not allowed" } }), {
    status: 403,
    headers: { "content-type": "application/json" },
  })

test("loader.fetch 优先原样传出客户端真实 UA，即使配置了 userAgent", async () => {
  const run = await runLoaderFetch({ userAgent: "omp/19.6.0" }, { "user-agent": "opencode/2.5.1" }, () => new Response("ok", { status: 200 }))
  expect(run.status).toBe(200)
  expect(run.calls.map((call) => call.ua)).toEqual(["opencode/2.5.1"])
})

test("拿不到真实 UA 时按原先逻辑使用配置 UA 或默认 UA", async () => {
  let run = await runLoaderFetch({ userAgent: "opencode/2.5.1" }, { "user-agent": "magpie/0.1.6302" }, () => new Response("ok", { status: 200 }))
  expect(run.calls.map((call) => call.ua)).toEqual(["opencode/2.5.1"])

  run = await runLoaderFetch({}, { "user-agent": "magpie/0.1.6302" }, () => new Response("ok", { status: 200 }))
  expect(run.calls.map((call) => call.ua)).toEqual([DEFAULT_UA])

  run = await runLoaderFetch({}, {}, () => new Response("ok", { status: 200 }))
  expect(run.calls.map((call) => call.ua)).toEqual([DEFAULT_UA])
})

test("已知会被拒的真实 UA 发送前就换成配置 UA / 默认 UA，不白吃 403", async () => {
  let run = await runLoaderFetch({}, { "user-agent": "opencode/1.19.6" }, () => new Response("ok", { status: 200 }))
  expect(run.status).toBe(200)
  expect(run.calls.map((call) => call.ua)).toEqual([DEFAULT_UA])

  run = await runLoaderFetch({ userAgent: "omp/19.6.0" }, { "user-agent": "claude-cli/2.1.327 (external, cli)" }, () =>
    new Response("ok", { status: 200 }),
  )
  expect(run.calls.map((call) => call.ua)).toEqual(["omp/19.6.0"])
})

test("看不出问题却被 403 client_not_allowed 拒绝的真实 UA 仍按配置 UA、默认 UA 依次回退", async () => {
  let run = await runLoaderFetch({}, { "user-agent": "opencode/2.6.1" }, (n) =>
    n === 1 ? clientNotAllowed() : new Response("ok", { status: 200 }),
  )
  expect(run.status).toBe(200)
  expect(run.calls.map((call) => call.ua)).toEqual(["opencode/2.6.1", DEFAULT_UA])

  run = await runLoaderFetch({ userAgent: "omp/19.6.0" }, { "user-agent": "opencode/2.6.1" }, (n) =>
    n < 3 ? clientNotAllowed() : new Response("ok", { status: 200 }),
  )
  expect(run.status).toBe(200)
  expect(run.calls.map((call) => call.ua)).toEqual(["opencode/2.6.1", "omp/19.6.0", DEFAULT_UA])
})

test("无 body 的请求被 403 client_not_allowed 拒绝也会回退 UA", async () => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_url, init) => {
    calls.push(new Headers(init?.headers).get("user-agent"))
    return calls.length < 2 ? clientNotAllowed() : new Response("ok", { status: 200 })
  }
  try {
    const hooks = await XingchiPlugin({ client: {} }, {})
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
    const res = await loader.fetch("https://api.xingchiapi.com/v1/models", {
      headers: { "user-agent": "opencode/2.6.1" },
    })
    expect(res.status).toBe(200)
    expect(calls).toEqual(["opencode/2.6.1", DEFAULT_UA])
  } finally {
    globalThis.fetch = original
  }
})

test("其他 403（如 batch_processing_not_allowed）不触发 UA 回退", async () => {
  const run = await runLoaderFetch({}, { "user-agent": "opencode/2.5.1" }, () =>
    new Response(JSON.stringify({ error: { code: "batch_processing_not_allowed", message: "stream only" } }), { status: 403 }),
  )
  expect(run.status).toBe(403)
  expect(run.calls.map((call) => call.ua)).toEqual(["opencode/2.5.1"])
})
