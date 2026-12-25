import { expect, test } from "bun:test"
import { _internal } from "../index.mjs"
import "../page/app.js"

const { DEFAULTS, normalizeTurnGuard, toFormValues, mergeOptions } = globalThis.__pirtenTurnGuardPage
const manifest = JSON.parse(await Bun.file(new URL("../package.json", import.meta.url)).text())

test("页面默认值与插件、manifest 三处一致", () => {
  expect(DEFAULTS).toEqual(_internal.TURN_GUARD_DEFAULTS)
  expect(manifest.magpie.options.turnGuard).toEqual(DEFAULTS)
  expect(toFormValues(undefined)).toMatchObject({ onLimit: "preserve", rotateCacheKey: false })
  const saved = { onLimit: "fold", rotateCacheKey: true }
  expect(toFormValues(saved)).toMatchObject(saved)
  expect(_internal.resolveTurnGuard(saved)).toEqual(toFormValues(saved))
})

test("manifest 声明了设置页，且页面文件都在 files 里", () => {
  expect(manifest.magpie.page.file).toBe("page/index.html")
  for (const file of ["page/index.html", "page/app.js", "page/style.css"]) {
    expect(manifest.files).toContain(file)
  }
})

test("表单值按插件同一套规则钳制", () => {
  // 表单里 number input 给的是字符串。
  expect(normalizeTurnGuard({ maxTurns: "80", keepRecentTurns: "25" })).toMatchObject({
    maxTurns: 80,
    keepRecentTurns: 25,
  })
  expect(normalizeTurnGuard({ maxTurns: 999 }).maxTurns).toBe(98)
  expect(normalizeTurnGuard({ maxTurns: 40, keepRecentTurns: 500 }).keepRecentTurns).toBe(35)
  expect(normalizeTurnGuard({ maxTurns: "abc" }).maxTurns).toBe(DEFAULTS.maxTurns)
  expect(normalizeTurnGuard({ onLimit: "nonsense", digest: "nonsense", mode: "nonsense" })).toMatchObject({
    onLimit: "preserve",
    digest: "summary",
    mode: "checkpoint",
  })
  expect(normalizeTurnGuard({ enabled: false, log: false, rotateCacheKey: false })).toMatchObject({
    enabled: false,
    log: false,
    rotateCacheKey: false,
  })
})

test("turnGuard: false 是整体关闭，不会被当成空对象", () => {
  expect(toFormValues(false)).toEqual({ ...DEFAULTS, enabled: false })
  expect(toFormValues(undefined)).toEqual(DEFAULTS)
  expect(toFormValues({ maxTurns: 90 }).maxTurns).toBe(90)
})

test("保存只覆盖 turnGuard：其他选项与页面没暴露的键都保留", () => {
  const current = {
    userAgent: "claude",
    baseUrl: "https://example.test/v1",
    turnGuard: { log: true, futureKnob: 7 },
  }
  const next = mergeOptions(current, normalizeTurnGuard({ maxTurns: 90 }))
  expect(next.userAgent).toBe("claude")
  expect(next.baseUrl).toBe("https://example.test/v1")
  expect(next.turnGuard.futureKnob).toBe(7)
  expect(next.turnGuard.maxTurns).toBe(90)
  // 合并不能改到原对象。
  expect(current.turnGuard.maxTurns).toBeUndefined()
})

test("turnGuard 是 false 或缺失时也能合并", () => {
  expect(mergeOptions({ turnGuard: false }, { enabled: true }).turnGuard).toEqual({ enabled: true })
  expect(mergeOptions(undefined, { enabled: true })).toEqual({ turnGuard: { enabled: true } })
})
