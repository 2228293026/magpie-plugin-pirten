import { parse } from "acorn"
import { ancestor } from "acorn-walk"

const SITE = "https://xingchiapi.com"
const MAX_BYTES = 2 * 1024 * 1024
const CACHE_MS = 15 * 60 * 1000

// 只读对象字面量、数字、字符串和同一作用域内的常量。网页代码不在插件宿主里执行。
// 例如：const shared = {limit: {context: 105e4, ...}}, models = {"id": {name: "…", ...shared}}
function literal(node, constants, depth = 0) {
  if (!node || depth > 16) return
  if (node.type === "Literal" && ["number", "string"].includes(typeof node.value)) return node.value
  if (node.type === "Identifier") return constants.get(node.name)
  if (node.type !== "ObjectExpression") return
  const object = Object.create(null)
  for (const prop of node.properties) {
    if (prop.type === "SpreadElement") {
      const shared = literal(prop.argument, constants, depth + 1)
      if (shared && typeof shared === "object") Object.assign(object, shared)
    } else if (!prop.computed && prop.kind === "init" && !prop.method) {
      const key = prop.key.name ?? prop.key.value
      if (typeof key === "string") object[key] = literal(prop.value, constants, depth + 1)
    }
  }
  return object
}

// 以 openai 分支的 .models 赋值定位目标，不依赖压缩后的变量名、模型名或其他平台的模板。
export function parseOpenCodeTemplate(source) {
  const tree = parse(source, { sourceType: "module", ecmaVersion: "latest" })
  const models = Object.create(null)
  function visitBranch(node, parents) {
    const test = node.test ?? node.left
    if (test.type !== "BinaryExpression" || !["===", "=="].includes(test.operator)) return
    if (test.left.value !== "openai" && test.right.value !== "openai") return
    const branch = node.consequent ?? node.right
    const expressions = branch.type === "SequenceExpression" ? branch.expressions : [branch]
    const assign = expressions.find((item) => item.type === "AssignmentExpression" && item.operator === "=" &&
      item.left.type === "MemberExpression" && item.left.property.name === "models")
    if (!assign) return

    const constants = new Map()
    const scope = [...parents].reverse().find((p) => p.type === "BlockStatement" || p.type === "Program")
    for (const statement of scope.body) {
      if (statement.start >= assign.start) break
      if (statement.type !== "VariableDeclaration" || statement.kind !== "const") continue
      for (const { id, init } of statement.declarations) {
        if (id.type === "Identifier") constants.set(id.name, literal(init, constants))
      }
    }
    const table = literal(assign.right, constants)
    for (const [id, spec] of Object.entries(table ?? {})) {
      const { context, output } = spec?.limit ?? {}
      if (!Number.isSafeInteger(context) || !Number.isSafeInteger(output) || output <= 0 || output >= context) continue
      // 只带回需要的元数据。不要把网页提供的请求选项、地址、鉴权或变体内容传给宿主。
      models[id] = {
        name: typeof spec.name === "string" && !spec.name.includes("{") ? spec.name : id,
        limit: { context, output },
        variants: Object.fromEntries(Object.keys(spec.variants ?? {}).map((level) => [level, {}])),
      }
    }
  }
  ancestor(tree, {
    ConditionalExpression: visitBranch,
    LogicalExpression(node, parents) {
      if (node.operator === "&&") visitBranch(node, parents)
    },
  })
  if (!Object.keys(models).length) throw new Error("Could not find the OpenCode model catalog on Xingchi's key page")
  return models
}

// 三个资源共用一个超时。只请求固定站点下的入口和两个带版本号的脚本，不携带账号信息。
export async function fetchXingchiOpenCodeModels({ fetchImpl = fetch } = {}) {
  const signal = AbortSignal.timeout(8000)
  async function asset(path) {
    const response = await fetchImpl(SITE + path, { credentials: "omit", redirect: "error", signal })
    if (!response.ok || !response.body) throw new Error(`Xingchi template: HTTP ${response.status}`)
    const decoder = new TextDecoder()
    let text = ""
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.byteLength
      if (bytes > MAX_BYTES) throw new Error("Xingchi template resource is too large")
      text += decoder.decode(chunk, { stream: true })
    }
    return text + decoder.decode()
  }
  const html = await asset("/")
  const entry = html.match(/<script\b[^>]*\bsrc\s*=\s*["'](?:https:\/\/xingchiapi\.com)?(\/assets\/index-[\w-]+\.js)["']/i)?.[1]
  if (!entry) throw new Error("Invalid page script URL on Xingchi's website")
  const index = await asset(entry)
  const page = index.match(/["'](?:\.\/|\/?assets\/)(KeysView-[\w-]+\.js)["']/)?.[1]
  if (!page) throw new Error("Could not find Xingchi's API key page")
  return parseOpenCodeTemplate(await asset(`/assets/${page}`))
}

// 缓存只包含公开模板；账号清单、手动覆盖和工具探测结果都在缓存之后合并。
export function createTemplateLoader(fetchImpl = fetch) {
  let lastGood
  let expires = 0
  let pending
  return async function load(refresh = false) {
    if (!refresh && lastGood && Date.now() < expires) return lastGood
    pending ??= fetchXingchiOpenCodeModels({ fetchImpl }).then((models) => {
      expires = Date.now() + CACHE_MS
      lastGood = models
      return models
    }).catch((error) => {
      if (!lastGood) throw error
      expires = Date.now() + 60000
      return lastGood
    }).finally(() => { pending = undefined })
    return pending
  }
}
