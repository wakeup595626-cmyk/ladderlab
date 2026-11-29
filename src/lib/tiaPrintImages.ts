import { unzipSync } from 'fflate'
import { TIA_PRINT_LIMITS, isPrintImageName } from './tiaPrintDoc'
import { inspectZipCentralDirectory, type ZipEntryInfo } from './tiaProjectZip'

/**
 * 读取「博图打印稿」的图片通道。
 *
 * 博图本身只能打印，不能直接把梯形图存成一张张图片。常见的替代做法是：
 * 在博图里截图，或者用别的工具把打印稿拆成图片，再打成 ZIP 导入。
 * 这里只做解包和校验，不解析图像内容——显示的是原图，因此不会走形。
 *
 * 所有解包都在内存里完成，不落磁盘。解包前先读中央目录，拒绝加密、符号链接、
 * 路径穿越、非标准压缩和超限膨胀，规则与 Openness 导入包一致。
 */

export type TiaPrintArchiveErrorCode =
  | 'too-large'
  | 'too-many-images'
  | 'corrupt-archive'
  | 'unsafe-archive'
  | 'empty-archive'
  | 'unsupported-content'
  | 'project-not-supported'

export class TiaPrintArchiveError extends Error {
  readonly code: TiaPrintArchiveErrorCode

  constructor(code: TiaPrintArchiveErrorCode, message: string) {
    super(message)
    this.name = 'TiaPrintArchiveError'
    this.code = code
  }
}

export interface TiaPrintImage {
  /** 压缩包内的原始路径，用来提示“第几张图来自哪个文件”。 */
  name: string
  /** MIME 类型，例如 image/png。 */
  type: string
  bytes: Uint8Array
}

export type TiaPrintArchive =
  | { kind: 'pdf'; pdf: { name: string; bytes: Uint8Array } }
  | { kind: 'images'; images: TiaPrintImage[] }

const TIA_PROJECT_EXTENSIONS = new Set(['.ap21', '.ap20', '.ap19', '.zap21', '.zap20', '.zap19'])

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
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

export function imageMimeType(path: string): string {
  return IMAGE_MIME[extensionOf(path)] ?? 'application/octet-stream'
}

/**
 * 图片顺序必须按页码“自然”排：page2 要排在 page10 前面。
 * 直接用字符串排序会把第 10 页排到第 2 页前面，导出的图就乱了。
 */
export function naturalCompare(left: string, right: string): number {
  const chunk = /(\d+)|(\D+)/g
  const leftChunks = left.toLowerCase().match(chunk) ?? []
  const rightChunks = right.toLowerCase().match(chunk) ?? []
  const length = Math.min(leftChunks.length, rightChunks.length)
  for (let index = 0; index < length; index += 1) {
    const a = leftChunks[index]
    const b = rightChunks[index]
    if (a === b) continue
    const aNumber = /^\d+$/.test(a)
    const bNumber = /^\d+$/.test(b)
    if (aNumber && bNumber) {
      const difference = Number(a) - Number(b)
      if (difference !== 0) return difference
      // 007 与 7 数值相同，按长度更短的在前，保证结果稳定。
      if (a.length !== b.length) return a.length - b.length
      continue
    }
    if (aNumber !== bNumber) return aNumber ? -1 : 1
    return a < b ? -1 : 1
  }
  if (leftChunks.length !== rightChunks.length) return leftChunks.length - rightChunks.length
  return left === right ? 0 : left < right ? -1 : 1
}

function assertSafePath(name: string): void {
  if (name.startsWith('/') || name.startsWith('\\')) {
    throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${name}”是绝对路径，已拒绝。`)
  }
  if (/^[A-Za-z]:/.test(name)) {
    throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${name}”带 Windows 盘符，已拒绝。`)
  }
  // oxlint-disable-next-line no-control-regex -- 这里专门拒绝 ZIP 条目名里的控制字符
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new TiaPrintArchiveError('unsafe-archive', 'ZIP 条目名含有控制字符，已拒绝。')
  }
  for (const segment of name.split('/')) {
    if (segment === '..') {
      throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${name}”包含 ../ 路径穿越，已拒绝。`)
    }
    if (segment === '.') {
      throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${name}”包含 ./ 路径，已拒绝。`)
    }
  }
}

function assertSafeEntries(entries: readonly ZipEntryInfo[]): void {
  if (entries.length === 0) {
    throw new TiaPrintArchiveError('empty-archive', 'ZIP 里没有任何文件。')
  }
  let total = 0
  for (const entry of entries) {
    assertSafePath(entry.name)
    if ((entry.flags & 0x1) !== 0) {
      throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${entry.name}”已加密，请导入未加密的压缩包。`)
    }
    if ((entry.unixMode & 0xf000) === 0xa000) {
      throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${entry.name}”是符号链接，已拒绝。`)
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new TiaPrintArchiveError('unsafe-archive', `ZIP 条目“${entry.name}”使用了不支持的压缩方式。`)
    }
    if (entry.isDirectory) continue
    if (entry.uncompressedSize > TIA_PRINT_LIMITS.bytes) {
      throw new TiaPrintArchiveError(
        'too-large',
        `ZIP 条目“${entry.name}”解压后超过 ${Math.round(TIA_PRINT_LIMITS.bytes / (1024 * 1024))} MB 上限。`,
      )
    }
    total += entry.uncompressedSize
    if (total > TIA_PRINT_LIMITS.totalBytes) {
      throw new TiaPrintArchiveError(
        'too-large',
        `ZIP 解压后总大小超过 ${Math.round(TIA_PRINT_LIMITS.totalBytes / (1024 * 1024))} MB 上限。`,
      )
    }
  }
}

/**
 * 读一个打印稿压缩包：里面可以是单份 PDF，也可以是一组图片。
 *
 * 两者同时存在时优先用 PDF：PDF 带文字层，能认出块名和程序段号；
 * 图片只能按文件名排序，认不出块名。
 */
export function readTiaPrintArchive(bytes: Uint8Array, fileName = '打印稿.zip'): TiaPrintArchive {
  if (bytes.byteLength === 0) {
    throw new TiaPrintArchiveError('empty-archive', '压缩包是空的。')
  }
  if (bytes.byteLength > TIA_PRINT_LIMITS.bytes) {
    throw new TiaPrintArchiveError(
      'too-large',
      `压缩包超过 ${Math.round(TIA_PRINT_LIMITS.bytes / (1024 * 1024))} MB 上限，`
      + '请只打包需要的块，或先把打印稿拆成几次导出。',
    )
  }

  let entries: ZipEntryInfo[]
  try {
    entries = inspectZipCentralDirectory(bytes)
  } catch (reason) {
    throw new TiaPrintArchiveError(
      'corrupt-archive',
      reason instanceof Error ? `“${fileName}”不是有效的 ZIP：${reason.message}` : `“${fileName}”不是有效的 ZIP。`,
    )
  }
  assertSafeEntries(entries)

  if (entries.some((entry) => TIA_PROJECT_EXTENSIONS.has(extensionOf(entry.name)))) {
    throw new TiaPrintArchiveError(
      'project-not-supported',
      '这是 TIA 工程包（.ap21/.zap21），浏览器读不了博图的私有格式。'
      + '请在博图里把 LAD 块打印成 PDF，再导入这个 PDF。',
    )
  }

  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(bytes)
  } catch {
    throw new TiaPrintArchiveError('corrupt-archive', 'ZIP 解压失败，文件可能已损坏或不是标准 ZIP。')
  }

  let decompressedTotal = 0
  for (const [path, content] of Object.entries(unzipped)) {
    decompressedTotal += content.byteLength
    if (content.byteLength > TIA_PRINT_LIMITS.bytes) {
      throw new TiaPrintArchiveError('too-large', `ZIP 条目“${path}”实际解压后超过大小上限。`)
    }
  }
  if (decompressedTotal > TIA_PRINT_LIMITS.totalBytes) {
    throw new TiaPrintArchiveError('too-large', 'ZIP 实际解压后总大小超过上限。')
  }

  const pdfPaths = Object.keys(unzipped)
    .filter((path) => !path.endsWith('/') && extensionOf(path) === '.pdf')
    .sort(naturalCompare)
  const imagePaths = Object.keys(unzipped)
    .filter((path) => !path.endsWith('/') && extensionOf(path) !== '.pdf' && isPrintImageName(path))
    .sort(naturalCompare)

  if (pdfPaths.length > 1) {
    throw new TiaPrintArchiveError(
      'unsupported-content',
      `ZIP 里有 ${pdfPaths.length} 份 PDF，一次只能看一份打印稿。`
      + '请把多个块合并打印成一份 PDF，或者分开导入。',
    )
  }

  if (pdfPaths.length === 1) {
    const path = pdfPaths[0]
    return { kind: 'pdf', pdf: { name: path, bytes: unzipped[path] } }
  }

  if (imagePaths.length === 0) {
    const present = Object.keys(unzipped).filter((path) => !path.endsWith('/'))
    const sample = present.slice(0, 3).map((path) => `“${fileNameOf(path)}”`).join('、')
    throw new TiaPrintArchiveError(
      'unsupported-content',
      present.length === 0
        ? 'ZIP 里没有任何文件。'
        : `ZIP 里没有可用的图片（找到 ${sample || '其它文件'}）。支持 .png / .jpg / .jpeg / .webp，或者一份 .pdf。`,
    )
  }

  if (imagePaths.length > TIA_PRINT_LIMITS.images) {
    throw new TiaPrintArchiveError(
      'too-many-images',
      `ZIP 里有 ${imagePaths.length} 张图片，超过 ${TIA_PRINT_LIMITS.images} 张上限。请拆成几个包分次导入。`,
    )
  }

  return {
    kind: 'images',
    images: imagePaths.map((path) => ({
      name: path,
      type: imageMimeType(path),
      bytes: unzipped[path],
    })),
  }
}

/** 直接拖进来的单张图片。 */
export function readTiaPrintImage(bytes: Uint8Array, fileName: string): TiaPrintImage {
  if (bytes.byteLength === 0) {
    throw new TiaPrintArchiveError('empty-archive', '这个图片文件是空的。')
  }
  if (bytes.byteLength > TIA_PRINT_LIMITS.bytes) {
    throw new TiaPrintArchiveError(
      'too-large',
      `图片超过 ${Math.round(TIA_PRINT_LIMITS.bytes / (1024 * 1024))} MB 上限。`,
    )
  }
  if (!isPrintImageName(fileName)) {
    throw new TiaPrintArchiveError('unsupported-content', '只支持 .png / .jpg / .jpeg / .webp 图片。')
  }
  return { name: fileName, type: imageMimeType(fileName), bytes }
}
