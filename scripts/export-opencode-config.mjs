import { readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

import { fetchOpenCodeConfig } from "../opencode-config.mjs"

export function pluginModelLimits(document, pluginPath) {
  if (!Array.isArray(document?.plugins)) return {}
  const enabled = document.plugins.filter((p) => typeof p?.spec === "string" && !p.off)
  const local = enabled.find((p) => relative(pluginPath, p.spec) === "")
  const pkg = /^(?:(?:github:|https:\/\/github\.com\/)?[\w.-]+\/|npm:)?magpie-plugin-xingchi(?:\.git)?(?:[@#].*)?$/i
  const plugin = local ?? enabled.find((p) => pkg.test(p.spec))
  return plugin?.options?.modelLimits ?? {}
}

async function installedModelLimits() {
  const configRoot = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  try {
    const contents = await readFile(join(configRoot, "magpie", "plugins.json"), "utf8")
    return pluginModelLimits(JSON.parse(contents), fileURLToPath(new URL("..", import.meta.url)))
  } catch (error) {
    if (error.code === "ENOENT") return {}
    throw new Error("Could not read Magpie plugin options from plugins.json")
  }
}

async function readApiKey() {
  if (process.env.XINGCHI_API_KEY) return process.env.XINGCHI_API_KEY
  if (!process.stdin.isTTY) {
    throw new Error("Set XINGCHI_API_KEY or run in an interactive terminal")
  }

  // 不设置 output，终端按键交给 readline 处理，不回显密钥。
  const prompt = createInterface({ input: process.stdin, terminal: true, historySize: 0 })
  try {
    process.stderr.write("Xingchi API key (hidden): ")
    return await new Promise((resolveKey, reject) => {
      prompt.once("line", resolveKey)
      prompt.once("close", () => reject(new Error("Canceled")))
    })
  } finally {
    prompt.close()
    process.stderr.write("\n")
  }
}

export function parseArgs(args) {
  if (args.includes("--help") || args.includes("-h")) return { help: true }
  let output
  let templateOnly = false
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--template") {
      templateOnly = true
      continue
    }
    if (args[index] !== "--output" && args[index] !== "-o") {
      throw new Error("Unknown argument. Use --help for usage.")
    }
    if (!args[index + 1] || args[index + 1].startsWith("-")) {
      throw new Error("--output requires a file path")
    }
    if (output !== undefined) throw new Error("Specify --output only once")
    output = args[++index]
  }
  return { output, templateOnly }
}

async function main() {
  const { help, output, templateOnly } = parseArgs(process.argv.slice(2))
  if (help) {
    console.log("Usage: node scripts/export-opencode-config.mjs [--template] [--output opencode.xingchi.jsonc]")
    console.log("Uses XINGCHI_API_KEY or prompts for a key. Writes OpenCode V2 JSON to stdout or a new file.")
    console.log("--template uses the public OpenCode template without asking for a key or checking model availability.")
    return
  }

  const modelLimits = await installedModelLimits()
  const config = await fetchOpenCodeConfig(templateOnly ? undefined : await readApiKey(), { modelLimits, templateOnly })
  const text = JSON.stringify(config, null, 2) + "\n"
  if (output) {
    await writeFile(resolve(output), text, { encoding: "utf8", flag: "wx", mode: 0o600 })
  } else {
    process.stdout.write(text)
  }
  console.error(`Exported ${Object.keys(config.providers.xingchi.models).length} models. OpenCode will use XINGCHI_API_KEY.`)
  if (templateOnly) console.error("Template only: model availability for your key has not been checked.")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(`Could not export Xingchi config: ${error.message}`)
    process.exitCode = 1
  }
}
