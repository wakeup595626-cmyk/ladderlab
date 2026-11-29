import { unzipSync } from 'fflate'

/**
 * 读取「TIA Openness 只读导出包」。
 *
 * 支持：一个 LAD 块 XML + 一个或多个 PLC 标签表 XML，放在 ZIP 的任意子目录里。
 * 也支持 ZIP 里只有一个 LadderLab 工程 JSON 的情况。
 *
 * 不支持：.ap21/.zap21 工程文件、整个 TIA 项目目录、以及任何可写回 TIA 的产物。
 * 所有解包都在内存里完成，不落磁盘；解包前先读中央目录，拒绝加密、符号链接、
 * 路径穿越、非标准压缩和超限膨胀。
 */

export type TiaZipErrorCode =
  | 'too-large'
  | 'corrupt-archive'
  | 'unsafe-path'
  | 'unsafe-entry'
  | 'too-many-files'
  | 'project-not-supported'
  | 'missing-block'
  | 'multiple-blocks'
  | 'missing-tags'
  | 'empty-archive'
  | 'ambiguous-content'

export class TiaZipError extends Error {
  readonly code: TiaZipErrorCode

  constructor(code: TiaZipErrorCode, message: string) {
    super(message)
    this.name = 'TiaZipError'
    this.code = code
  }
}

export const ZIP_LIMITS = {
  /** 压缩包本身的大小上限。 */
  archiveBytes: 8 * 1024 * 1024,
  files: 200,
  singleEntryBytes: 4 * 1024 * 1024,
  totalEntryBytes: 16 * 1024 * 1024,
} as const

export interface ZipEntryInfo {
  name: string
  compressedSize: number
  uncompressedSize: number
  flags: number
  method: number
  unixMode: number
  isDirectory: boolean
}

type BinaryReader = DataView

function findEndOfCentralDirectory(view: BinaryReader): number {
  const minOffset = Math.max(0, view.byteLength - 22 - 0xffff)
  for (let offset = view.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset
  }
  throw new TiaZipError('corrupt-archive', '这不是有效的 ZIP 文件（找不到中央目录结束记录）。')
}

function decodeName(bytes: Uint8Array): string {
  // ZIP 的 CP437 文件名在 TIA 导出里极少出现；非 UTF-8 时宽松解码，
  // 后续路径检查仍然生效，真正要读的 XML/JSON 内容会单独做 UTF-8 校验。
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

/**
 * 只读中央目录：拿到真实文件名、解压后大小、加密标志和 Unix 权限位。
 * 这一步不解压任何内容，所以能在解压炸弹生效前就拒绝它。
 */
export function inspectZipCentralDirectory(bytes: Uint8Array): ZipEntryInfo[] {
  if (bytes.byteLength < 22) {
    throw new TiaZipError('corrupt-archive', '这不是有效的 ZIP 文件（内容太短）。')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEndOfCentralDirectory(view)
  const diskNumber = view.getUint16(eocd + 4, true)
  const cdStartDisk = view.getUint16(eocd + 6, true)
  const entriesOnDisk = view.getUint16(eocd + 8, true)
  const totalEntries = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)

  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new TiaZipError('corrupt-archive', '暂不支持 ZIP64 压缩包，请用普通 ZIP 重新打包。')
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new TiaZipError('corrupt-archive', '不支持分卷 ZIP，请打成一个普通 ZIP。')
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new TiaZipError('corrupt-archive', 'ZIP 中央目录超出了文件范围，压缩包已损坏。')
  }

  const entries: ZipEntryInfo[] = []
  let offset = cdOffset
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > cdOffset + cdSize) {
      throw new TiaZipError('corrupt-archive', 'ZIP 中央目录记录不完整，压缩包已损坏。')
    }
    if (view.getUint32(offset, true) !== 0x02014b50) {
      throw new TiaZipError('corrupt-archive', 'ZIP 中央目录记录签名不正确，压缩包已损坏。')
    }
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const externalAttributes = view.getUint32(offset + 38, true)
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength
    if (recordEnd > cdOffset + cdSize) {
      throw new TiaZipError('corrupt-archive', 'ZIP 中央目录条目越界，压缩包已损坏。')
    }
    const name = decodeName(bytes.subarray(offset + 46, offset + 46 + nameLength))
    const unixMode = externalAttributes >>> 16
    entries.push({
      name,
      compressedSize,
      uncompressedSize,
      flags,
      method,
      unixMode,
      isDirectory: name.endsWith('/') || (externalAttributes & 0x10) !== 0,
    })
    offset = recordEnd
  }
  return entries
}

function assertSafePath(name: string): void {
  if (!name) throw new TiaZipError('unsafe-path', 'ZIP 里有空文件名。')
  if (name.includes('\\')) {
    throw new TiaZipError('unsafe-path', `ZIP 条目“${name}”使用了反斜杠路径，已拒绝。`)
  }
  if (name.startsWith('/') || name.startsWith('\\')) {
    throw new TiaZipError('unsafe-path', `ZIP 条目“${name}”是绝对路径，已拒绝。`)
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new TiaZipError('unsafe-path', `ZIP 条目“${name}”带 Windows 盘符，已拒绝。`)
  }
  // 控制字符常被用来伪装扩展名或绕过路径检查。
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new TiaZipError('unsafe-path', 'ZIP 条目名含有控制字符，已拒绝。')
  }
  for (const segment of name.split('/')) {
    if (segment === '..') {
      throw new TiaZipError('unsafe-path', `ZIP 条目“${name}”包含 ../ 路径穿越，已拒绝。`)
    }
    if (segment === '.') {
      throw new TiaZipError('unsafe-path', `ZIP 条目“${name}”包含 ./ 路径，已拒绝。`)
    }
    if (segment.length === 0 && !name.endsWith('/')) {
      throw new TiaZipError('unsafe-path', `ZIP 条目“${name}”包含空路径段，已拒绝。`)
    }
  }
}

function assertSafeEntries(entries: readonly ZipEntryInfo[]): void {
  if (entries.length === 0) {
    throw new TiaZipError('empty-archive', 'ZIP 里没有任何文件。')
  }
  if (entries.length > ZIP_LIMITS.files) {
    throw new TiaZipError(
      'too-many-files',
      `ZIP 里有 ${entries.length} 个条目，超过 ${ZIP_LIMITS.files} 个上限。请只打包块 XML 和标签表 XML。`,
    )
  }
  let total = 0
  for (const entry of entries) {
    assertSafePath(entry.name)
    if ((entry.flags & 0x1) !== 0) {
      throw new TiaZipError('unsafe-entry', `ZIP 条目“${entry.name}”已加密，请导出未加密的压缩包。`)
    }
    if ((entry.unixMode & 0xf000) === 0xa000) {
      throw new TiaZipError('unsafe-entry', `ZIP 条目“${entry.name}”是符号链接，已拒绝。`)
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new TiaZipError('unsafe-entry', `ZIP 条目“${entry.name}”使用了不支持的压缩方式。`)
    }
    if (entry.isDirectory) continue
    if (entry.uncompressedSize > ZIP_LIMITS.singleEntryBytes) {
      throw new TiaZipError(
        'too-large',
        `ZIP 条目“${entry.name}”解压后超过 ${ZIP_LIMITS.singleEntryBytes / (1024 * 1024)} MB 上限。`,
      )
    }
    total += entry.uncompressedSize
    if (total > ZIP_LIMITS.totalEntryBytes) {
      throw new TiaZipError(
        'too-large',
        `ZIP 解压后总大小超过 ${ZIP_LIMITS.totalEntryBytes / (1024 * 1024)} MB 上限。`,
      )
    }
  }
}

function fileNameOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

function extensionOf(path: string): string {
  const name = fileNameOf(path).toLowerCase()
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index)
}

const TIA_PROJECT_EXTENSIONS = new Set(['.ap21', '.ap20', '.ap19', '.zap21', '.zap20', '.zap19'])

export interface TiaImportFile {
  path: string
  text: string
}

export type TiaImportBundle =
  | {
    kind: 'ladderlab'
    fileName: string
    json: TiaImportFile
    ignored: string[]
  }
  | {
    kind: 'tia-openness'
    fileName: string
    block: TiaImportFile
    tagTables: TiaImportFile[]
    ignored: string[]
  }

function decodeUtf8(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // GBK 等非 UTF-8 导出在 TIA 里很常见；用宽松解码后交给 XML/JSON 校验报错。
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    if (text.includes('\ufffd')) {
      throw new TiaZipError('unsafe-entry', `ZIP 条目“${path}”不是 UTF-8 文本，请用 TIA 重新导出。`)
    }
    return text
  }
}

function looksLikeLadderLabProgram(text: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object') return false
  const record = parsed as Record<string, unknown>
  return record.schema === 1 && Array.isArray(record.tags) && Array.isArray(record.rungs)
}

/**
 * 解析 ZIP 并分类内容。调用方拿到文本后再交给 LadderLab 工程解析器或
 * `convertTiaLadBlock`，这里不做二次语义转换。
 */
export function readTiaImportArchive(bytes: Uint8Array, fileName = '导入包.zip'): TiaImportBundle {
  if (bytes.byteLength === 0) {
    throw new TiaZipError('empty-archive', 'ZIP 文件是空的。')
  }
  if (bytes.byteLength > ZIP_LIMITS.archiveBytes) {
    throw new TiaZipError(
      'too-large',
      `压缩包超过 ${ZIP_LIMITS.archiveBytes / (1024 * 1024)} MB 上限，请只导出需要的块和标签表。`,
    )
  }

  const entries = inspectZipCentralDirectory(bytes)
  assertSafeEntries(entries)

  const projectFiles = entries.filter((entry) => TIA_PROJECT_EXTENSIONS.has(extensionOf(entry.name)))
  if (projectFiles.length > 0) {
    throw new TiaZipError(
      'project-not-supported',
      '这是 TIA 工程文件（.ap21/.zap21），不是 Openness 导出的块 XML。LadderLab 不能直接读取整个 TIA 工程。'
      + '想要和博图里一模一样的画面：在博图里选中 LAD 块 → 打印 → 存成 PDF，再导入这个 PDF。'
      + '想要在网页里继续编辑梯形图：用 Openness 导出单个 LAD 块 XML 和 PLC 标签表 XML，打包成 ZIP 再导入。',
    )
  }

  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(bytes)
  } catch {
    throw new TiaZipError('corrupt-archive', 'ZIP 解压失败，文件可能已损坏或不是标准 ZIP。')
  }

  let decompressedTotal = 0
  for (const [path, content] of Object.entries(unzipped)) {
    decompressedTotal += content.byteLength
    if (content.byteLength > ZIP_LIMITS.singleEntryBytes) {
      throw new TiaZipError('too-large', `ZIP 条目“${path}”实际解压后超过大小上限。`)
    }
  }
  if (decompressedTotal > ZIP_LIMITS.totalEntryBytes) {
    throw new TiaZipError('too-large', 'ZIP 实际解压后总大小超过上限。')
  }

  const jsonFiles: TiaImportFile[] = []
  const blockFiles: TiaImportFile[] = []
  const tagFiles: TiaImportFile[] = []
  const ignored: string[] = []

  for (const path of Object.keys(unzipped).sort()) {
    if (path.endsWith('/')) continue
    const extension = extensionOf(path)
    if (extension !== '.json' && extension !== '.xml' && extension !== '.s7dcl' && extension !== '.s7res') {
      ignored.push(path)
      continue
    }
    if (extension === '.s7dcl' || extension === '.s7res') {
      throw new TiaZipError(
        'ambiguous-content',
        `ZIP 里有 SIMATIC SD 文本（${path}），它不是 LAD 接线图 XML。请在 TIA 里用 Openness 导出 XML 格式的块。`,
      )
    }
    const text = decodeUtf8(unzipped[path], path)
    if (extension === '.json') {
      if (looksLikeLadderLabProgram(text)) jsonFiles.push({ path, text })
      else ignored.push(path)
      continue
    }
    if (text.includes('SW.Tags.PlcTag')) {
      tagFiles.push({ path, text })
    } else if (text.includes('SW.Blocks.FC') || text.includes('SW.Blocks.FB') || text.includes('SW.Blocks.OB')) {
      blockFiles.push({ path, text })
    } else if (text.includes('SimaticML') || text.includes('<Document')) {
      // 属于 SimaticML 但既不是块也不是标签表：多半是导出错了对象。
      throw new TiaZipError(
        'ambiguous-content',
        `ZIP 里的“${path}”是 SimaticML，但不是 LAD 块或标签表。请导出 FC/FB/OB 的块 XML。`,
      )
    } else {
      ignored.push(path)
    }
  }

  if (jsonFiles.length > 1) {
    throw new TiaZipError(
      'ambiguous-content',
      `ZIP 里有 ${jsonFiles.length} 个 LadderLab 工程 JSON，请一次只打包一个。`,
    )
  }
  if (jsonFiles.length === 1) {
    return {
      kind: 'ladderlab',
      fileName,
      json: jsonFiles[0],
      ignored,
    }
  }

  if (blockFiles.length === 0) {
    throw new TiaZipError(
      'missing-block',
      'ZIP 里没有找到 LAD 块 XML。请在 TIA 里用 Openness 导出 FC/FB/OB 的块（XML 格式）后再打包。',
    )
  }
  if (blockFiles.length > 1) {
    throw new TiaZipError(
      'multiple-blocks',
      `ZIP 里有 ${blockFiles.length} 个块 XML（${blockFiles.map((file) => fileNameOf(file.path)).join('、')}），`
      + '目前一次只能导入一个块，请分成多个 ZIP 或只导出其中一个块。',
    )
  }
  if (tagFiles.length === 0) {
    throw new TiaZipError(
      'missing-tags',
      'ZIP 里没有找到 PLC 标签表 XML。请同时在 TIA 里导出 PLC 变量表（ExportPlcTagTable），否则地址和数据类型无法核对。',
    )
  }

  return {
    kind: 'tia-openness',
    fileName,
    block: blockFiles[0],
    tagTables: tagFiles,
    ignored,
  }
}
