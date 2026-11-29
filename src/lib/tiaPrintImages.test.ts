import { zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import {
  TiaPrintArchiveError,
  imageMimeType,
  naturalCompare,
  readTiaPrintArchive,
  readTiaPrintImage,
} from './tiaPrintImages'

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n%%EOF\n')

function archive(files: Record<string, Uint8Array>): Uint8Array {
  return zipSync(files, { level: 0 })
}

function expectError(run: () => unknown, code: string): TiaPrintArchiveError {
  try {
    run()
  } catch (reason) {
    expect(reason).toBeInstanceOf(TiaPrintArchiveError)
    const error = reason as TiaPrintArchiveError
    expect(error.code).toBe(code)
    return error
  }
  throw new Error(`期望抛出 ${code}，但没有抛错`)
}

describe('图片顺序', () => {
  it('按页码自然排序，第 2 页在第 10 页前', () => {
    const names = ['page10.png', 'page2.png', 'page1.png']
    expect([...names].sort(naturalCompare)).toEqual(['page1.png', 'page2.png', 'page10.png'])
  })

  it('中文页码同样能排', () => {
    const names = ['第10页.png', '第1页.png', '第2页.png']
    expect([...names].sort(naturalCompare)).toEqual(['第1页.png', '第2页.png', '第10页.png'])
  })

  it('前缀不同时先比前缀，再比数字', () => {
    expect(naturalCompare('b1.png', 'a9.png')).toBeGreaterThan(0)
    expect(naturalCompare('a9.png', 'a10.png')).toBeLessThan(0)
  })

  it('007 与 7 数值相同时短名在前，且自身相等返回 0', () => {
    expect(naturalCompare('a007.png', 'a7.png')).toBeGreaterThan(0)
    expect(naturalCompare('a7.png', 'a7.png')).toBe(0)
  })
})

describe('MIME 类型', () => {
  it('按扩展名给出图片类型', () => {
    expect(imageMimeType('x.PNG')).toBe('image/png')
    expect(imageMimeType('x.jpeg')).toBe('image/jpeg')
    expect(imageMimeType('x.JPG')).toBe('image/jpeg')
    expect(imageMimeType('x.webp')).toBe('image/webp')
    expect(imageMimeType('x.pdf')).toBe('application/pdf')
    expect(imageMimeType('x.txt')).toBe('application/octet-stream')
  })
})

describe('读取打印稿压缩包', () => {
  it('一组图片按自然顺序读出', () => {
    const bundle = readTiaPrintArchive(
      archive({
        'shots/第10页.png': PNG_BYTES,
        'shots/第2页.png': PNG_BYTES,
        'shots/第1页.jpg': PNG_BYTES,
      }),
    )
    expect(bundle.kind).toBe('images')
    if (bundle.kind !== 'images') return
    expect(bundle.images.map((image) => image.name)).toEqual([
      'shots/第1页.jpg',
      'shots/第2页.png',
      'shots/第10页.png',
    ])
    expect(bundle.images[0].type).toBe('image/jpeg')
  })

  it('压缩包里只有一份 PDF 时走 PDF 通道', () => {
    const bundle = readTiaPrintArchive(archive({ 'print/MotorCtrlB.pdf': PDF_BYTES }))
    expect(bundle.kind).toBe('pdf')
    if (bundle.kind !== 'pdf') return
    expect(bundle.pdf.name).toBe('print/MotorCtrlB.pdf')
    expect(bundle.pdf.bytes.byteLength).toBe(PDF_BYTES.byteLength)
  })

  it('PDF 与图片同时存在时优先 PDF（有文字层才能认块名）', () => {
    const bundle = readTiaPrintArchive(
      archive({ 'a.png': PNG_BYTES, 'MotorCtrlB.pdf': PDF_BYTES }),
    )
    expect(bundle.kind).toBe('pdf')
  })

  it('多份 PDF 被拒绝，并说明怎么办', () => {
    const error = expectError(
      () => readTiaPrintArchive(archive({ 'a.pdf': PDF_BYTES, 'b.pdf': PDF_BYTES })),
      'unsupported-content',
    )
    expect(error.message).toContain('2 份 PDF')
    expect(error.message).toContain('合并打印')
  })

  it('没有图片也没有 PDF 时提示支持哪些格式', () => {
    const error = expectError(
      () => readTiaPrintArchive(archive({ 'readme.txt': new TextEncoder().encode('hi') })),
      'unsupported-content',
    )
    expect(error.message).toContain('.png')
    expect(error.message).toContain('readme.txt')
  })

  it('空 ZIP 被拒绝', () => {
    expectError(() => readTiaPrintArchive(archive({})), 'empty-archive')
  })

  it('空字节被拒绝', () => {
    expectError(() => readTiaPrintArchive(new Uint8Array()), 'empty-archive')
  })

  it('不是 ZIP 的文件报损坏', () => {
    expectError(
      () => readTiaPrintArchive(new TextEncoder().encode('这不是压缩包'), '假的.zip'),
      'corrupt-archive',
    )
  })

  it('拒绝 ../ 路径穿越', () => {
    expectError(
      () => readTiaPrintArchive(archive({ '../跑出去.png': PNG_BYTES })),
      'unsafe-archive',
    )
  })

  it('拒绝 TIA 工程包，并指引去打印 PDF', () => {
    const error = expectError(
      () => readTiaPrintArchive(archive({ 'Project/LadderLabCompare.ap21': PNG_BYTES })),
      'project-not-supported',
    )
    expect(error.message).toContain('打印成 PDF')
  })
})

describe('单张图片导入', () => {
  it('正常读入', () => {
    const image = readTiaPrintImage(PNG_BYTES, '第1页.png')
    expect(image.name).toBe('第1页.png')
    expect(image.type).toBe('image/png')
    expect(image.bytes.byteLength).toBe(PNG_BYTES.byteLength)
  })

  it('非图片扩展名被拒绝', () => {
    expectError(() => readTiaPrintImage(PNG_BYTES, 'a.txt'), 'unsupported-content')
  })

  it('空文件被拒绝', () => {
    expectError(() => readTiaPrintImage(new Uint8Array(), 'a.png'), 'empty-archive')
  })
})
