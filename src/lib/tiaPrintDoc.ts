/**
 * 「博图打印稿」的纯逻辑：从 PDF / 图片里认出分页、块名和导出文件名。
 *
 * 这条通道不重新绘制梯形图，而是直接使用博图自己打印出来的画面，
 * 因此指令再复杂也不会因为转换器不认识而缺段。这里只做三件事：
 * 卡住输入规模、给每页起一个能读懂的名字、生成稳定的导出文件名。
 */

export const TIA_PRINT_LIMITS = {
  /** 单个 PDF / 图片压缩包的大小上限。 */
  bytes: 80 * 1024 * 1024,
  /** 一次最多处理多少页。 */
  pages: 600,
  /** 图片压缩包里最多多少张图。 */
  images: 600,
  /** 压缩包解压后的总大小上限。 */
  totalBytes: 240 * 1024 * 1024,
} as const

export const TIA_PRINT_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'] as const

export type TiaPrintSourceKind = 'pdf' | 'images' | 'archive' | 'unsupported'

/** 博图不同语言/版本对“程序段”的叫法，用来把提示写成打印稿上的原话。 */
export type TiaPrintNetworkTerm = '程序段' | '网络' | 'Network' | 'Netzwerk'

export interface TiaPrintBlockHeading {
  /** 块名，例如 MotorCtrlB。 */
  name: string
  /** OB / FB / FC / DB。 */
  type: string
  /** 块号，例如 2。识别不到时为 null。 */
  number: number | null
}

export interface TiaPrintPageLabel {
  /** 从 1 开始的页码。 */
  page: number
  block: TiaPrintBlockHeading
  /** 这一页上出现的程序段号，用来提示“第几段在第几页”。 */
  networks: number[]
  /** 打印稿里实际用的叫法，例如中文博图打印成「网络 1」时为“网络”。 */
  networkTerm: TiaPrintNetworkTerm
  /** 块名是否为上一页延续（本页没有出现块标题）。 */
  continued: boolean
}

export interface TiaPrintBlockGroup {
  block: TiaPrintBlockHeading
  pages: number[]
}

const BLOCK_TYPES = 'OB|FB|FC|DB'

function cleanName(value: string): string {
  return value
    // oxlint-disable-next-line no-control-regex -- 控制字符正是要从标题里清掉的目标
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/^[\s|·—–:：,，;；]+/, '')
    .replace(/[\s|·—–:：,，;；]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 从一页文本里认出块标题。
 *
 * 博图的打印版式随语言和打印设置变化，常见有三种写法：
 *   MotorCtrlB [FC2]
 *   FC2 - MotorCtrlB
 *   块：MotorCtrlB（FC2）
 * 三种都认，认不出来就让调用方沿用上一页的块名。
 */
export function detectBlockHeading(text: string): TiaPrintBlockHeading | null {
  if (!text) return null
  const lines = text.split(/\r?\n/)

  for (const raw of lines) {
    const line = cleanName(raw)
    if (!line) continue

    const bracketed = line.match(new RegExp(`^(.*?)\\[\\s*(${BLOCK_TYPES})\\s*(\\d+)\\s*\\]`, 'i'))
    if (bracketed) {
      const name = cleanName(bracketed[1])
      if (name) {
        return { name, type: bracketed[2].toUpperCase(), number: Number(bracketed[3]) }
      }
    }

    const dashed = line.match(new RegExp(`^(${BLOCK_TYPES})\\s*(\\d+)\\s*[-–—:：]\\s*(.+)$`, 'i'))
    if (dashed) {
      const name = cleanName(dashed[3])
      if (name) {
        return { name, type: dashed[1].toUpperCase(), number: Number(dashed[2]) }
      }
    }

    const prefixed = line.match(new RegExp(`^(?:Block|块|Baustein)\\s*[:：]\\s*(.+)$`, 'i'))
    if (prefixed) {
      const inner = prefixed[1]
      const withType = inner.match(new RegExp(`^(.*?)[\\s(（\\[]*(${BLOCK_TYPES})\\s*(\\d+)[\\s)）\\]]*$`, 'i'))
      if (withType) {
        const name = cleanName(withType[1])
        if (name) {
          return { name, type: withType[2].toUpperCase(), number: Number(withType[3]) }
        }
      }
      const name = cleanName(inner)
      if (name) return { name, type: '', number: null }
    }
  }

  // 退一步：整页里只要出现 “FC2” 且同一行还有别的文字，就当成块标题。
  const loose = text.match(new RegExp(`(\\S[^\\r\\n]{0,60}?)\\s*[\\[(（]\\s*(${BLOCK_TYPES})\\s*(\\d+)\\s*[\\])）]`, 'i'))
  if (loose) {
    const name = trailingNamePart(loose[1])
    if (name) return { name, type: loose[2].toUpperCase(), number: Number(loose[3]) }
  }
  return null
}

/**
 * 页眉常写成「项目名 · 项目  MotorCtrlB (FC2)」，直接取整行会把项目名也吃进块名。
 * 博图的块名不允许空格，所以按分隔符和连续空格切到最后一截就是块名。
 */
function trailingNamePart(raw: string): string {
  const segments = raw.split(/[·|•●]/)
  const tail = segments[segments.length - 1] ?? raw
  // 先按“连续空格”切，再清理：cleanName 会把连续空格压成一个，顺序反了就切不开。
  const wide = tail.split(/\s{2,}/).map(cleanName).filter(Boolean)
  return wide.length > 0 ? wide[wide.length - 1] : ''
}

/**
 * 一页里出现的程序段号；博图打印会在每段前写「程序段 N」「网络 N」或「Network N」。
 * 中文博图的打印稿用的是「网络」，早期版本和英文版用「程序段」「Network」。
 *
 * 博图把中文逐字放进文字层，PDF.js 取出来是「网\n络\n1：」，所以关键字内部
 * 也要允许空白；否则真实打印稿会被误判成「没有程序段号」。
 */
const NETWORK_TERM_SOURCE = '(?:程\\s*序\\s*段\\s*号|程\\s*序\\s*段|网\\s*络|Network|Netzwerk)'

export function detectNetworkNumbers(text: string): number[] {
  if (!text) return []
  const found = new Set<number>()
  const pattern = new RegExp(`${NETWORK_TERM_SOURCE}\\s*(\\d{1,4})`, 'gi')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const value = Number(match[1])
    if (Number.isFinite(value) && value > 0) found.add(value)
  }
  return [...found].sort((a, b) => a - b)
}

/** 认出这份打印稿用的是哪种叫法；没有程序段号时返回 null。 */
export function detectNetworkTerm(text: string): TiaPrintNetworkTerm | null {
  if (!text) return null
  const match = text.match(new RegExp(`(${NETWORK_TERM_SOURCE})\\s*\\d{1,4}`, 'i'))
  if (!match) return null
  const word = match[1].replace(/\s+/g, '')
  if (/^netzwerk$/i.test(word)) return 'Netzwerk'
  if (/^network$/i.test(word)) return 'Network'
  if (word === '网络') return '网络'
  return '程序段'
}

/**
 * 给每页贴块名。块跨页时，后续页没有标题就沿用上一页，并标记 continued。
 */
export function labelPrintPages(
  pageTexts: readonly string[],
  fallbackName = '博图打印稿',
): TiaPrintPageLabel[] {
  const labels: TiaPrintPageLabel[] = []
  let current: TiaPrintBlockHeading = { name: fallbackName, type: '', number: null }
  let currentTerm: TiaPrintNetworkTerm = '程序段'

  pageTexts.forEach((text, index) => {
    const heading = detectBlockHeading(text)
    const continued = heading === null && labels.length > 0
    if (heading) current = heading
    const term = detectNetworkTerm(text)
    if (term) currentTerm = term
    labels.push({
      page: index + 1,
      block: current,
      networks: detectNetworkNumbers(text),
      networkTerm: currentTerm,
      continued,
    })
  })

  return labels
}

/** 按块归组，保持首次出现的顺序，方便侧栏按块翻页。 */
export function groupPrintPages(labels: readonly TiaPrintPageLabel[]): TiaPrintBlockGroup[] {
  const groups: TiaPrintBlockGroup[] = []
  const index = new Map<string, TiaPrintBlockGroup>()
  for (const label of labels) {
    const key = `${label.block.type}#${label.block.number ?? ''}#${label.block.name}`
    let group = index.get(key)
    if (!group) {
      group = { block: label.block, pages: [] }
      index.set(key, group)
      groups.push(group)
    }
    group.pages.push(label.page)
  }
  return groups
}

export function blockDisplayName(block: TiaPrintBlockHeading): string {
  if (block.type && block.number !== null) return `${block.name} [${block.type}${block.number}]`
  if (block.type) return `${block.name} [${block.type}]`
  return block.name
}

/** Windows / macOS 都不接受的文件名字符。 */
export function sanitizeFilePart(value: string, fallback = '未命名'): string {
  const cleaned = value
    // oxlint-disable-next-line no-control-regex -- Windows 文件名不允许控制字符
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
  return cleaned || fallback
}

export interface TiaPrintExportOptions {
  projectName: string
  page: number
  label: TiaPrintPageLabel
  /** 像素倍率，写进文件名便于区分清晰度。 */
  scale: number
  extension?: 'png' | 'jpg' | 'webp'
  /** 图片通道直接复用原文件，没有“倍率”可言，文件名写“原图”。 */
  original?: boolean
}

export function printPageFileName(options: TiaPrintExportOptions): string {
  const page = String(options.page).padStart(2, '0')
  const block = sanitizeFilePart(blockDisplayName(options.label.block))
  const project = sanitizeFilePart(options.projectName)
  const extension = options.extension ?? 'png'
  const scale = options.original
    ? '原图'
    : Number.isInteger(options.scale)
      ? `${options.scale}x`
      : `${options.scale.toFixed(1)}x`
  // 截图和没有文字层的打印稿认不出块名，兜底名就是文件名本身；
  // 这时不要再重复一遍「打印截图-打印截图-…」。
  const prefix = block === project ? project : `${project}-${block}`
  return `${prefix}-第${page}页-${scale}.${extension}`
}

export function detectPrintSourceKind(fileName: string): TiaPrintSourceKind {
  const lower = fileName.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const extension = dot === -1 ? '' : lower.slice(dot)
  if (extension === '.pdf') return 'pdf'
  if (extension === '.zip') return 'archive'
  if ((TIA_PRINT_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) return 'images'
  return 'unsupported'
}

export function isPrintImageName(path: string): boolean {
  const lower = path.toLowerCase()
  return (TIA_PRINT_IMAGE_EXTENSIONS as readonly string[]).includes(
    lower.slice(lower.lastIndexOf('.')),
  )
}

/** 导出倍率：太小会糊，太大浏览器画布会爆。 */
export const PRINT_EXPORT_SCALES = [2, 3, 4] as const
export type PrintExportScale = (typeof PRINT_EXPORT_SCALES)[number]

export function assertPrintScale(scale: number): number {
  if (!Number.isFinite(scale) || scale < 1 || scale > 6) {
    throw new Error('导出倍率需要在 1× 到 6× 之间。')
  }
  return scale
}

export function assertPrintPageCount(count: number): number {
  if (!Number.isInteger(count) || count <= 0) {
    throw new Error('这份打印稿里没有可显示的页面。')
  }
  if (count > TIA_PRINT_LIMITS.pages) {
    throw new Error(`打印稿有 ${count} 页，超过 ${TIA_PRINT_LIMITS.pages} 页上限。请分块打印后再导入。`)
  }
  return count
}

/** 提示文字里用的相对时间，避免导出文件名出现冒号。 */
export function printStamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

/** 仅用于测试与调试：把块名里的正则元字符转义后再匹配。 */
export function blockLikelyMatches(text: string, blockName: string): boolean {
  if (!blockName) return false
  return new RegExp(escapeRegExp(blockName), 'i').test(text)
}
