// Pirten 百轮守护设置页。宿主通过 _magpie/bridge.js 注入全局 magpie：
//   await magpie.ready
//   magpie.options.get()  → 当前整包选项
//   magpie.options.set(整包)
// 选项是整包覆盖写的，所以保存必须 读 → 只改 turnGuard → 整体写回，
// 否则会把用户已设的 userAgent / baseUrl 抹掉。

const DEFAULTS = {
  enabled: true,
  onLimit: "preserve",
  digest: "summary",
  mode: "checkpoint",
  maxTurns: 85,
  keepRecentTurns: 30,
  emergencyKeepTurns: 12,
  maxDigestChars: 18000,
  rotateCacheKey: false,
  log: false,
}

function clampInt(value, fallback, min, max) {
  const n = typeof value === "number" ? Math.trunc(value) : parseInt(String(value ?? ""), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback
}

// 表单值 / 已存选项 → 合法的 turnGuard，钳制规则与插件的 resolveTurnGuard 一致。
function normalizeTurnGuard(values) {
  const src = values && typeof values === "object" ? values : {}
  const mode = oneOf(src.mode, ["checkpoint", "handoff"], DEFAULTS.mode)
  const maxTurns = clampInt(src.maxTurns, DEFAULTS.maxTurns, 20, 98)
  return {
    enabled: src.enabled !== false,
    onLimit: oneOf(src.onLimit, ["preserve", "fold", "compact"], DEFAULTS.onLimit),
    digest: oneOf(src.digest, ["summary", "lossless"], DEFAULTS.digest),
    mode,
    maxTurns,
    keepRecentTurns: clampInt(src.keepRecentTurns, mode === "handoff" ? 12 : 30, 4, Math.max(4, maxTurns - 5)),
    emergencyKeepTurns: clampInt(src.emergencyKeepTurns, DEFAULTS.emergencyKeepTurns, 2, 60),
    maxDigestChars: clampInt(src.maxDigestChars, DEFAULTS.maxDigestChars, 2000, 60000),
    rotateCacheKey: src.rotateCacheKey === true,
    log: src.log === true,
  }
}

// 已存的 turnGuard → 表单值。`turnGuard: false` 是"整体关闭"，不能当成空对象。
function toFormValues(saved) {
  if (saved === false) return { ...DEFAULTS, enabled: false }
  return normalizeTurnGuard(saved)
}

// 只覆盖 turnGuard：其他顶层选项原样保留，turnGuard 里页面没暴露的键也保留。
function mergeOptions(current, turnGuard) {
  const base = current && typeof current === "object" ? current : {}
  const existing = base.turnGuard && typeof base.turnGuard === "object" ? base.turnGuard : {}
  return { ...base, turnGuard: { ...existing, ...turnGuard } }
}

function readForm() {
  return {
    enabled: document.getElementById("enabled").checked,
    onLimit: document.querySelector('input[name="onLimit"]:checked')?.value,
    digest: document.querySelector('input[name="digest"]:checked')?.value,
    mode: document.querySelector('input[name="mode"]:checked')?.value,
    maxTurns: document.getElementById("max-turns").value,
    keepRecentTurns: document.getElementById("keep-recent").value,
    emergencyKeepTurns: document.getElementById("emergency-keep").value,
    maxDigestChars: document.getElementById("max-digest").value,
    rotateCacheKey: document.getElementById("rotate-cache-key").checked,
    log: document.getElementById("log").checked,
  }
}

function fillForm(values) {
  const v = normalizeTurnGuard(values)
  document.getElementById("enabled").checked = v.enabled
  for (const [name, value] of [
    ["onLimit", v.onLimit],
    ["digest", v.digest],
    ["mode", v.mode],
  ]) {
    const radio = document.querySelector(`input[name="${name}"][value="${value}"]`)
    if (radio) radio.checked = true
  }
  document.getElementById("max-turns").value = String(v.maxTurns)
  document.getElementById("keep-recent").value = String(v.keepRecentTurns)
  document.getElementById("emergency-keep").value = String(v.emergencyKeepTurns)
  document.getElementById("max-digest").value = String(v.maxDigestChars)
  document.getElementById("rotate-cache-key").checked = v.rotateCacheKey
  document.getElementById("log").checked = v.log
  syncUI()
}

function syncUI() {
  const enabled = document.getElementById("enabled").checked
  const pill = document.getElementById("status-pill")
  pill.textContent = enabled ? "已启用" : "已暂停"
  pill.className = enabled ? "pill pill-on" : "pill pill-off"

  const onLimit = document.querySelector('input[name="onLimit"]:checked')?.value
  document.getElementById("compact-hint").hidden = onLimit !== "compact"
  for (const control of document.querySelectorAll("[data-fold-options]")) {
    control.hidden = onLimit !== "fold"
  }

  const maxTurns = clampInt(document.getElementById("max-turns").value, DEFAULTS.maxTurns, 20, 98)
  const keepMax = Math.max(4, maxTurns - 5)
  const keepInput = document.getElementById("keep-recent")
  keepInput.max = String(keepMax)
  const mode = document.querySelector('input[name="mode"]:checked')?.value
  document.getElementById("keep-hint").textContent =
    `折叠后原样保留的完整轮数，上限 ${keepMax}。` + (mode === "handoff" ? "handoff 模式默认 12，这里填的值优先。" : "")
}

function toast(message) {
  const el = document.getElementById("toast")
  if (!el) return
  el.textContent = message
  setTimeout(() => {
    if (el.textContent === message) el.textContent = ""
  }, 2600)
}

async function save(values) {
  if (typeof magpie === "undefined" || !magpie.options) {
    toast("未检测到 Magpie 宿主，未保存")
    return
  }
  try {
    await magpie.ready
    // 读失败必须中止：拿不到现有选项就写回，会把 userAgent / baseUrl 等一起抹掉。
    const current = (await magpie.options.get()) ?? {}
    await magpie.options.set(mergeOptions(current, normalizeTurnGuard(values)))
    toast("已保存，下一个请求起生效")
  } catch (err) {
    // 读或写失败都不能静默：否则用户点了保存既没提示也没报错。
    toast(`保存失败：${err?.message ?? err}`)
  }
}

async function init() {
  let saved
  if (typeof magpie !== "undefined") {
    try {
      await magpie.ready
      saved = await magpie.options.get()
    } catch {}
  }
  fillForm(toFormValues(saved?.turnGuard))

  document.getElementById("enabled").addEventListener("change", syncUI)
  document.getElementById("max-turns").addEventListener("input", syncUI)
  document.querySelectorAll('input[name="onLimit"], input[name="mode"]').forEach((radio) => {
    radio.addEventListener("change", syncUI)
  })

  document.getElementById("save").addEventListener("click", () => {
    fillForm(readForm())
    void save(readForm())
  })
  document.getElementById("reset").addEventListener("click", () => {
    fillForm(DEFAULTS)
    void save(DEFAULTS)
  })
}

// 纯函数挂在全局上给测试用；页面本身只跑 init。
globalThis.__pirtenTurnGuardPage = { DEFAULTS, clampInt, normalizeTurnGuard, toFormValues, mergeOptions }

if (typeof document !== "undefined") {
  void init().catch((err) => toast(`页面初始化失败：${err?.message ?? err}`))
}
