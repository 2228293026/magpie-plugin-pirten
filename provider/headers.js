const editor = document.getElementById("editor")
const rows = document.getElementById("rows")
const statusText = document.getElementById("status")
const save = document.getElementById("save")

function report(message, error = false) {
  statusText.textContent = message
  statusText.classList.toggle("error", error)
}

function changed() {
  save.disabled = false
  report("待保存")
}

function addRow(name = "", value = "") {
  const row = document.getElementById("header").content.firstElementChild.cloneNode(true)
  const [key, field] = row.querySelectorAll("input")
  key.value = name
  field.value = value
  row.querySelector("button").onclick = () => {
    row.remove()
    changed()
  }
  rows.append(row)
  return key
}

function readHeaders() {
  const headers = new Headers()
  for (const row of rows.children) {
    const [key, field] = row.querySelectorAll("input")
    const name = key.value.trim()
    const value = field.value.trim()
    if (!name && !value) continue
    const invalid = (message) => {
      key.focus()
      throw new Error(message)
    }
    if (!name) invalid("请填写请求头名称")
    if (/^(host|content-length|connection|upgrade|transfer-encoding)$|^(sec-websocket-|x-magpie-)/i.test(name)) {
      invalid("该请求头由连接或宿主管理")
    }
    let duplicate
    try {
      duplicate = headers.has(name)
      headers.set(name, value)
    } catch {
      invalid("请求头名称或值无效")
    }
    if (duplicate) invalid("请求头名称重复")
  }
  return Object.fromEntries(headers)
}

async function init() {
  await magpie.ready
  const options = await magpie.options.get()
  for (const [name, value] of Object.entries(options?.headers ?? {})) addRow(name, value)
  if (!rows.children.length) addRow()
  editor.disabled = false
}

rows.oninput = changed
document.getElementById("add").onclick = () => addRow().focus()
save.onclick = async () => {
  try {
    const headers = readHeaders()
    editor.disabled = true
    // options.set 覆盖整包，保存时重新读取其他选项。
    const current = await magpie.options.get()
    await magpie.options.set({ ...current, headers })
    save.disabled = true
    report("已保存")
  } catch (err) {
    report(err.message, true)
  } finally {
    editor.disabled = false
  }
}

init().catch(() => report("读取请求头失败，请重新打开供应商设置", true))
