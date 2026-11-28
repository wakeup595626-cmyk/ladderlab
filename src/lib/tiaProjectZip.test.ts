import { readFileSync } from 'node:fs'
import { zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { convertTiaLadBlock } from './tiaLadXml'
import {
  inspectZipCentralDirectory,
  readTiaImportArchive,
  TiaZipError,
  ZIP_LIMITS,
  type TiaZipErrorCode,
} from './tiaProjectZip'

const fixture = (name: string) => readFileSync(new URL(`../../tests/fixtures/tia/${name}`, import.meta.url), 'utf8')
const realBlock = fixture('MotorCtrlB.xml')
const realTags = fixture('Tags.xml')

const encoder = new TextEncoder()

type ZippableFiles = Record<string, string | Uint8Array>

function makeZip(files: ZippableFiles, level: 0 | 6 = 6): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [path, content] of Object.entries(files)) {
    input[path] = typeof content === 'string' ? encoder.encode(content) : content
  }
  // level 0 让“已压缩大小”等于原文大小，便于构造压缩包上限用例。
  return zipSync(input, { level })
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function findEocd(bytes: Uint8Array): number {
  const view = viewOf(bytes)
  for (let offset = bytes.byteLength - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset
  }
  throw new Error('测试压缩包里没有 EOCD')
}

/** 逐个遍历中央目录记录，返回每条记录在缓冲区里的起始偏移。 */
function centralRecordOffsets(bytes: Uint8Array): number[] {
  const view = viewOf(bytes)
  const eocd = findEocd(bytes)
  const total = view.getUint16(eocd + 10, true)
  const offsets: number[] = []
  let offset = view.getUint32(eocd + 16, true)
  for (let index = 0; index < total; index += 1) {
    offsets.push(offset)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    offset += 46 + nameLength + extraLength + commentLength
  }
  return offsets
}

function patchZip(bytes: Uint8Array, patch: (view: DataView, records: number[], eocd: number) => void): Uint8Array {
  const copy = bytes.slice()
  patch(viewOf(copy), centralRecordOffsets(copy), findEocd(copy))
  return copy
}

function expectZipError(fn: () => unknown, code: TiaZipErrorCode): TiaZipError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(TiaZipError)
    const typed = error as TiaZipError
    expect(typed.code).toBe(code)
    return typed
  }
  throw new Error('预期抛错，实际读取成功')
}

const ladderlabJson = JSON.stringify({
  schema: 1,
  name: '演示工程',
  profile: 'v21',
  tags: [{ id: 't001', name: 'Motor', address: '%Q0.0', kind: 'BOOL', initial: false, comment: '' }],
  rungs: [{ id: 'r001', label: '', nodes: [], output: { id: 'o001', kind: 'COIL', tag: '' } }],
})

/* ------------------------------------------------------------------ */

describe('读取正常的 Openness 导出包', () => {
  it('根目录下的块 XML + 标签表 XML 能识别为 TIA 导出包', () => {
    const bundle = readTiaImportArchive(makeZip({ 'MotorCtrlB.xml': realBlock, 'Tags.xml': realTags }))
    expect(bundle.kind).toBe('tia-openness')
    if (bundle.kind !== 'tia-openness') throw new Error('类型判断错误')
    expect(bundle.block.path).toBe('MotorCtrlB.xml')
    expect(bundle.tagTables.map((file) => file.path)).toEqual(['Tags.xml'])
    expect(bundle.ignored).toEqual([])
  })

  it('子目录里的文件同样能识别（不依赖文件名）', () => {
    const bundle = readTiaImportArchive(makeZip({
      '导出/块/block1.xml': realBlock,
      '导出/变量表/tags1.xml': realTags,
    }))
    if (bundle.kind !== 'tia-openness') throw new Error('类型判断错误')
    expect(bundle.block.path).toBe('导出/块/block1.xml')
    expect(bundle.tagTables).toHaveLength(1)
  })

  it('多张标签表全部保留，并按路径排序保证结果稳定', () => {
    const extraTags = realTags.replace('<Name>Tags</Name>', '<Name>Tags2</Name>')
    const bundle = readTiaImportArchive(makeZip({
      'b-tags.xml': realTags,
      'a-tags.xml': extraTags,
      'block.xml': realBlock,
    }))
    if (bundle.kind !== 'tia-openness') throw new Error('类型判断错误')
    expect(bundle.tagTables.map((file) => file.path)).toEqual(['a-tags.xml', 'b-tags.xml'])
  })

  it('无关文件被列进 ignored 而不是直接报错', () => {
    const bundle = readTiaImportArchive(makeZip({
      'block.xml': realBlock,
      'tags.xml': realTags,
      'readme.txt': '导出说明',
      'preview.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    }))
    if (bundle.kind !== 'tia-openness') throw new Error('类型判断错误')
    expect(bundle.ignored).toEqual(['preview.png', 'readme.txt'])
  })

  it('目录条目不会当成文件参与识别', () => {
    const bundle = readTiaImportArchive(makeZip({
      '导出/': '',
      '导出/block.xml': realBlock,
      '导出/tags.xml': realTags,
    }))
    if (bundle.kind !== 'tia-openness') throw new Error('类型判断错误')
    expect(bundle.block.path).toBe('导出/block.xml')
  })

  it('ZIP 里只有一个 LadderLab 工程 JSON 时按工程导入', () => {
    const bundle = readTiaImportArchive(makeZip({ '项目.ladderlab.json': ladderlabJson }))
    expect(bundle.kind).toBe('ladderlab')
    if (bundle.kind !== 'ladderlab') throw new Error('类型判断错误')
    expect(bundle.json.path).toBe('项目.ladderlab.json')
    expect(JSON.parse(bundle.json.text).name).toBe('演示工程')
  })

  it('端到端：ZIP 里的真实 Openness 导出能转换成两段梯形图', () => {
    const bundle = readTiaImportArchive(makeZip({ 'block.xml': realBlock, 'tags.xml': realTags }))
    if (bundle.kind !== 'tia-openness') throw new Error('类型判断错误')
    const result = convertTiaLadBlock({
      blockXml: bundle.block.text,
      tagXmls: bundle.tagTables.map((file) => file.text),
    })
    expect(result.blockName).toBe('MotorCtrlB')
    expect(result.program.rungs.map((rung) => rung.output.tag)).toEqual(['Motor', 'Lamp'])
  })

  it('inspectZipCentralDirectory 能列出真实文件名和解压后大小', () => {
    const entries = inspectZipCentralDirectory(makeZip({ 'a/b.xml': realBlock }))
    expect(entries.map((entry) => [entry.name, entry.uncompressedSize])).toEqual([
      ['a/b.xml', encoder.encode(realBlock).byteLength],
    ])
  })
})

describe('工程文件与非块内容', () => {
  it('.ap21 工程文件被明确拒绝', () => {
    const error = expectZipError(
      () => readTiaImportArchive(makeZip({ 'PLC_1.ap21': new Uint8Array([1, 2, 3]) })),
      'project-not-supported',
    )
    expect(error.message).toContain('Openness')
  })

  it('.zap21 压缩工程同样被拒绝', () => {
    expectZipError(
      () => readTiaImportArchive(makeZip({ 'archive.zap21': new Uint8Array([1, 2, 3]) })),
      'project-not-supported',
    )
  })

  it('大写扩展名 .AP21 也拦得住', () => {
    expectZipError(
      () => readTiaImportArchive(makeZip({ 'PLC.AP21': new Uint8Array([1]) })),
      'project-not-supported',
    )
  })

  it('SIMATIC SD 文本（.s7dcl）被指出不是接线图 XML', () => {
    expectZipError(
      () => readTiaImportArchive(makeZip({ 'block.s7dcl': 'FUNCTION_BLOCK "X"' })),
      'ambiguous-content',
    )
  })

  it('SimaticML 但不是块或标签表时拒绝', () => {
    const xml = '<?xml version="1.0"?><Document><SW.Types.PlcStruct ID="0" /></Document>'
    expectZipError(() => readTiaImportArchive(makeZip({ 'type.xml': xml })), 'ambiguous-content')
  })

  it('两个 LadderLab 工程 JSON 被拒绝', () => {
    expectZipError(
      () => readTiaImportArchive(makeZip({ 'a.json': ladderlabJson, 'b.json': ladderlabJson })),
      'ambiguous-content',
    )
  })

  it('schema 不对的 JSON 被忽略，随后按缺块报错', () => {
    const other = JSON.stringify({ schema: 2, tags: [], rungs: [] })
    expectZipError(() => readTiaImportArchive(makeZip({ 'x.json': other })), 'missing-block')
  })
})

describe('缺少必要内容', () => {
  it('空 ZIP 报 empty-archive', () => {
    expectZipError(() => readTiaImportArchive(makeZip({})), 'empty-archive')
  })

  it('只有目录条目时按缺块处理', () => {
    expectZipError(() => readTiaImportArchive(makeZip({ '导出/': '' })), 'missing-block')
  })

  it('只有标签表、没有块 XML 时报缺块', () => {
    const error = expectZipError(() => readTiaImportArchive(makeZip({ 'tags.xml': realTags })), 'missing-block')
    expect(error.message).toContain('FC/FB/OB')
  })

  it('只有块 XML、没有标签表时报缺标签表', () => {
    const error = expectZipError(() => readTiaImportArchive(makeZip({ 'block.xml': realBlock })), 'missing-tags')
    expect(error.message).toContain('ExportPlcTagTable')
  })

  it('两个块 XML 报 multiple-blocks 并列出文件名', () => {
    const error = expectZipError(
      () => readTiaImportArchive(makeZip({
        'block1.xml': realBlock,
        'block2.xml': realBlock,
        'tags.xml': realTags,
      })),
      'multiple-blocks',
    )
    expect(error.message).toContain('block1.xml')
    expect(error.message).toContain('block2.xml')
  })
})

describe('ZIP 路径与条目安全', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['路径穿越', '../evil.xml', /路径穿越/],
    ['深层路径穿越', 'a/../../evil.xml', /路径穿越/],
    ['绝对路径', '/etc/passwd', /绝对路径/],
    ['Windows 盘符', 'C:/Windows/evil.xml', /盘符/],
    ['反斜杠路径', 'dir\\evil.xml', /反斜杠/],
    ['当前目录段', './evil.xml', /\.\//],
    ['空路径段', 'a//b.xml', /空路径段/],
    ['控制字符', 'a\u0001b.xml', /控制字符/],
  ]

  for (const [label, path, pattern] of cases) {
    it(`${label}被拒绝`, () => {
      const error = expectZipError(
        () => readTiaImportArchive(makeZip({ [path]: '<Document />' })),
        'unsafe-path',
      )
      expect(error.message).toMatch(pattern)
    })
  }

  it('加密条目被拒绝', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock, 'tags.xml': realTags }), (view, records) => {
      for (const record of records) view.setUint16(record + 8, view.getUint16(record + 8, true) | 0x1, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'unsafe-entry')
    expect(error.message).toContain('加密')
  })

  it('符号链接条目被拒绝', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock, 'tags.xml': realTags }), (view, records) => {
      // 0xa1ff = 符号链接 + 0777
      for (const record of records) view.setUint32(record + 38, 0xa1ff0000, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'unsafe-entry')
    expect(error.message).toContain('符号链接')
  })

  it('不支持的压缩方式被拒绝', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock }), (view, records) => {
      for (const record of records) view.setUint16(record + 10, 12, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'unsafe-entry')
    expect(error.message).toContain('压缩方式')
  })

  it('非 UTF-8 文本条目被拒绝', () => {
    const bytes = makeZip({ 'tags.xml': new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x81]) })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'unsafe-entry')
    expect(error.message).toContain('UTF-8')
  })
})

describe('ZIP 规模与格式限制', () => {
  it('条目数超过 200 被拒绝', () => {
    const files: ZippableFiles = {}
    for (let index = 0; index < ZIP_LIMITS.files + 1; index += 1) files[`f${index}.txt`] = ''
    const error = expectZipError(() => readTiaImportArchive(makeZip(files)), 'too-many-files')
    expect(error.message).toContain(String(ZIP_LIMITS.files))
  })

  it('单条解压后超过 4 MB 被拒绝', () => {
    const bytes = patchZip(makeZip({ 'big.xml': '<Document />' }), (view, records) => {
      view.setUint32(records[0] + 24, ZIP_LIMITS.singleEntryBytes + 1, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'too-large')
    expect(error.message).toContain('4 MB')
  })

  it('解压后总量超过 16 MB 被拒绝', () => {
    const files: ZippableFiles = {}
    for (let index = 0; index < 5; index += 1) files[`f${index}.xml`] = '<Document />'
    const bytes = patchZip(makeZip(files), (view, records) => {
      for (const record of records) view.setUint32(record + 24, ZIP_LIMITS.singleEntryBytes, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'too-large')
    expect(error.message).toContain('16 MB')
  })

  it('压缩包本身超过 8 MB 被拒绝', () => {
    const bytes = new Uint8Array(ZIP_LIMITS.archiveBytes + 1)
    const error = expectZipError(() => readTiaImportArchive(bytes), 'too-large')
    expect(error.message).toContain('8 MB')
  })

  it('ZIP64 被明确拒绝', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock }), (view, _records, eocd) => {
      view.setUint16(eocd + 10, 0xffff, true)
      view.setUint16(eocd + 8, 0xffff, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'corrupt-archive')
    expect(error.message).toContain('ZIP64')
  })

  it('分卷 ZIP 被拒绝', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock }), (view, _records, eocd) => {
      view.setUint16(eocd + 4, 1, true)
    })
    const error = expectZipError(() => readTiaImportArchive(bytes), 'corrupt-archive')
    expect(error.message).toContain('分卷')
  })

  it('中央目录偏移越界被识别为损坏', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock }), (view, _records, eocd) => {
      view.setUint32(eocd + 16, 0xffffff, true)
    })
    expect(expectZipError(() => readTiaImportArchive(bytes), 'corrupt-archive').message).toContain('超出')
  })

  it('中央目录签名被破坏时报损坏', () => {
    const bytes = patchZip(makeZip({ 'block.xml': realBlock }), (view, records) => {
      view.setUint32(records[0], 0xdeadbeef, true)
    })
    expect(expectZipError(() => readTiaImportArchive(bytes), 'corrupt-archive').message).toContain('签名')
  })

  it('随机字节不是 ZIP', () => {
    const bytes = new Uint8Array(64).fill(0x41)
    expect(expectZipError(() => readTiaImportArchive(bytes), 'corrupt-archive').message).toContain('ZIP')
  })

  it('不足 22 字节的文件不是 ZIP', () => {
    expect(expectZipError(() => readTiaImportArchive(new Uint8Array(10)), 'corrupt-archive').message)
      .toContain('太短')
  })

  it('0 字节文件按空包处理', () => {
    expectZipError(() => readTiaImportArchive(new Uint8Array(0)), 'empty-archive')
  })

  it('压缩数据损坏时解压失败而不是崩溃', () => {
    const bytes = makeZip({ 'block.xml': realBlock, 'tags.xml': realTags })
    const view = viewOf(bytes)
    const record = centralRecordOffsets(bytes)[0]
    const nameLength = view.getUint16(record + 28, true)
    const extraLength = view.getUint16(record + 30, true)
    const localOffset = view.getUint32(record + 42, true)
    // 本地头的文件名/扩展区和中央目录一致；改掉压缩数据首字节再读。
    const dataStart = localOffset + 30 + nameLength + extraLength
    bytes[dataStart] = (bytes[dataStart] ^ 0xff) & 0xff
    const error = expectZipError(() => readTiaImportArchive(bytes), 'corrupt-archive')
    expect(error.message).toContain('解压失败')
  })
})
