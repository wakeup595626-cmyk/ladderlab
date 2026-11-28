#!/usr/bin/env node
/**
 * 把 TIA Portal（Openness 导出）的 LAD 块 XML 转换成 LadderLab 工程 JSON。
 *
 * 输入是「块 XML」而不是 .ap21/.zap21 工程文件：
 *   - 块 XML：TIA Openness ExportBlock 导出的 SimaticML（LAD 语言的 FC/FB/OB）
 *   - 标签 XML：TIA Openness ExportPlcTagTable 导出的 PLC 标签表，可重复传多张
 *
 * 支持 Contact（常开/常闭）、Coil / SCoil / RCoil、串联、并联与嵌套并联。
 * 定时器、比较、MOVE、FC/FB 调用、边沿、取反、多线圈等元件一律报错；
 * 默认只要有一段无法还原就整份拒绝、不写文件。确需部分导入时加 --allow-partial，
 * 跳过的程序段和原因会打到 stderr。
 *
 * 本脚本与网页导入共用 src/lib/tiaLadXml.ts，避免两套解析器各说各话。
 *
 * 用法：
 *   node scripts/tia-lad-to-ladderlab.mjs --block MotorCtrlB.xml --tags Tags.xml --out MotorCtrlB.ladderlab.json
 *
 * 需要 Node 22.18+ 或 24+（原生 TypeScript 类型擦除）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const USAGE = `用法：
  node scripts/tia-lad-to-ladderlab.mjs --block <块.xml> [--tags <标签.xml> ...] [--out <输出.ladderlab.json>]
                                        [--name <工程名>] [--allow-partial] [--quiet]

说明：
  --block           TIA Openness 导出的 LAD 块 XML（FC/FB/OB）
  --tags            可重复；TIA Openness 导出的 PLC 标签表 XML
  --out             默认与块 XML 同目录、同名 .ladderlab.json
  --name            默认取块名
  --allow-partial   遇到不支持的程序段时跳过并继续，默认整份失败、不写文件
  --quiet           只输出错误，不输出转换摘要

只接受 Openness 只读导出物；不能读取 .ap21/.zap21 工程包，
也不会生成任何可以下载回 TIA 的工程文件。
`

function fail(message, code = 1) {
  console.error(`错误：${message}`)
  process.exit(code)
}

function parseArgs(argv) {
  const args = { blocks: [], tags: [], allowPartial: false, quiet: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(USAGE)
      process.exit(0)
    } else if (arg === '--block') {
      const value = argv[index + 1]
      if (!value) fail('--block 后面需要文件路径')
      args.blocks.push(value)
      index += 1
    } else if (arg === '--tags') {
      const value = argv[index + 1]
      if (!value) fail('--tags 后面需要文件路径')
      args.tags.push(value)
      index += 1
    } else if (arg === '--out') {
      args.out = argv[index + 1]
      if (!args.out) fail('--out 后面需要文件路径')
      index += 1
    } else if (arg === '--name') {
      args.name = argv[index + 1]
      if (!args.name) fail('--name 后面需要工程名')
      index += 1
    } else if (arg === '--allow-partial') {
      args.allowPartial = true
    } else if (arg === '--quiet') {
      args.quiet = true
    } else {
      fail(`不认识的参数 ${arg}`)
    }
  }
  if (args.blocks.length !== 1) fail('目前一次只转换一个块，请用 --block 指定一个 XML 文件')
  return args
}

const TIA_PROJECT_EXTENSIONS = new Set(['.ap21', '.ap20', '.ap19', '.zap21', '.zap20', '.zap19'])

function readTextFile(path, label) {
  if (TIA_PROJECT_EXTENSIONS.has(extname(path).toLowerCase())) {
    fail(`${label}是 TIA 工程文件（${extname(path)}），不是 Openness 导出的块 XML。请在 TIA 里导出单个 LAD 块 XML。`)
  }
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    fail(`读不到${label}“${path}”：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function loadConverter() {
  if (!process.features?.typescript) {
    fail('这个脚本直接在 Node 里加载 TypeScript 转换器，需要 Node 22.18+ 或 24+；请升级 Node 后重试。')
  }
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'lib', 'tiaLadXml.ts')).href
  return import(moduleUrl)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const blockPath = resolve(args.blocks[0])
  const tagPaths = args.tags.map((path) => resolve(path))
  const outputPath = args.out
    ? resolve(args.out)
    : join(dirname(blockPath), `${basename(blockPath, extname(blockPath))}.ladderlab.json`)

  const blockXml = readTextFile(blockPath, '块 XML ')
  const tagXmls = tagPaths.map((path, index) => readTextFile(path, `标签表 XML ${index + 1} `))

  const { convertTiaLadBlock, TiaImportError } = await loadConverter()
  let conversion
  try {
    conversion = convertTiaLadBlock({
      blockXml,
      tagXmls,
      name: args.name,
      allowPartial: args.allowPartial,
    })
  } catch (error) {
    if (error instanceof TiaImportError) {
      const lines = [`错误：${error.message}`, ...error.details]
      if (error.partial) {
        lines.push('')
        lines.push(`如果确认只要可转换的 ${error.partial.program.rungs.length} 段，请加 --allow-partial 重跑；`)
        lines.push('跳过的程序段不会补回，导入后需要自行核对。')
      }
      console.error(lines.join('\n'))
      process.exit(1)
    }
    throw error
  }

  const json = `${JSON.stringify(conversion.program, null, 2)}\n`
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, json, 'utf8')

  if (!args.quiet) {
    const lines = [
      `已转换：${basename(blockPath)} → ${outputPath}`,
      `块名：${conversion.blockName}`,
      `程序段：${conversion.program.rungs.length} / ${conversion.totalNetworks}（跳过 ${conversion.skipped.length} 段）`,
      `变量：${conversion.program.tags.length}`,
    ]
    process.stdout.write(`${lines.join('\n')}\n`)
  }
  for (const item of conversion.skipped) {
    console.error(`跳过程序段 ${item.number}：${item.reason}`)
  }
  for (const warning of conversion.warnings) {
    console.error(`提示：${warning}`)
  }
}

await main()
