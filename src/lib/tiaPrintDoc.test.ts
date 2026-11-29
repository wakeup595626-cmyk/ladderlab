import { describe, expect, it } from 'vitest'
import {
  PRINT_EXPORT_SCALES,
  TIA_PRINT_LIMITS,
  assertPrintPageCount,
  assertPrintScale,
  blockDisplayName,
  blockLikelyMatches,
  detectBlockHeading,
  detectNetworkNumbers,
  detectNetworkTerm,
  detectPrintSourceKind,
  groupPrintPages,
  isPrintImageName,
  labelPrintPages,
  printPageFileName,
  printStamp,
  sanitizeFilePart,
} from './tiaPrintDoc'

describe('博图打印稿：块标题识别', () => {
  it('认出「名称 [FC2]」写法', () => {
    expect(detectBlockHeading('MotorCtrlB [FC2]\n程序段 1')).toEqual({
      name: 'MotorCtrlB',
      type: 'FC',
      number: 2,
    })
  })

  it('认出「FC2 - 名称」写法', () => {
    expect(detectBlockHeading('FC2 - MotorCtrlB')).toEqual({ name: 'MotorCtrlB', type: 'FC', number: 2 })
  })

  it('认出「块：名称（FC2）」写法', () => {
    expect(detectBlockHeading('块：MotorCtrlB（FC2）')).toEqual({
      name: 'MotorCtrlB',
      type: 'FC',
      number: 2,
    })
  })

  it('块标题里没有类型时只返回名字', () => {
    expect(detectBlockHeading('块：主程序')).toEqual({ name: '主程序', type: '', number: null })
  })

  it('页眉里零散出现的 FC2 也能兜住', () => {
    expect(detectBlockHeading('LadderLabCompare · 项目  MotorCtrlB (FC 2)')).toMatchObject({
      name: 'MotorCtrlB',
      type: 'FC',
      number: 2,
    })
  })

  it('连续页的纯页码文本认不出块标题', () => {
    expect(detectBlockHeading('第 2 页 / 共 3 页\n程序段 4')).toBeNull()
    expect(detectBlockHeading('')).toBeNull()
  })

  it('块名里的正则元字符不会让匹配崩掉', () => {
    expect(blockLikelyMatches('调用 FB_电机(1) 块', 'FB_电机(1)')).toBe(true)
    expect(blockLikelyMatches('别的块', 'FB_电机(1)')).toBe(false)
    expect(blockLikelyMatches('任何文本', '')).toBe(false)
  })
})

describe('博图打印稿：程序段号', () => {
  it('中英文两种写法都认', () => {
    expect(detectNetworkNumbers('程序段 1\n程序段 2\nNetwork 7')).toEqual([1, 2, 7])
  })

  it('中文博图打印稿里的「网络 N」也认', () => {
    expect(detectNetworkNumbers('网络 1\n网络 2')).toEqual([1, 2])
    expect(detectNetworkNumbers('MotorCtrlB [FC2]\n网络 3 :\n网络 4 :')).toEqual([3, 4])
  })

  it('博图把中文逐字拆进文字层时也能认', () => {
    const page = 'MotorCtrlB [FC2]\n网\n络\n1：\n%I0.1\n%I0.0\n网\n络\n2：\n%Q0.0'
    expect(detectNetworkNumbers(page)).toEqual([1, 2])
    expect(detectNetworkTerm(page)).toBe('网络')
    expect(detectNetworkNumbers('程\n序\n段\n3')).toEqual([3])
    expect(detectNetworkTerm('程\n序\n段\n3')).toBe('程序段')
  })

  it('去重并排序', () => {
    expect(detectNetworkNumbers('程序段 5 程序段 3 程序段 5')).toEqual([3, 5])
  })

  it('忽略 0 和空文本', () => {
    expect(detectNetworkNumbers('程序段 0')).toEqual([])
    expect(detectNetworkNumbers('')).toEqual([])
  })
})

describe('博图打印稿：程序段叫法', () => {
  it('按打印稿原文认出叫法', () => {
    expect(detectNetworkTerm('网络 1')).toBe('网络')
    expect(detectNetworkTerm('程序段 2')).toBe('程序段')
    expect(detectNetworkTerm('程序段号 2')).toBe('程序段')
    expect(detectNetworkTerm('Network 3')).toBe('Network')
    expect(detectNetworkTerm('Netzwerk 4')).toBe('Netzwerk')
    expect(detectNetworkTerm('这一段没有编号')).toBeNull()
  })

  it('续页沿用上一页的叫法', () => {
    const labels = labelPrintPages(['MotorCtrlB [FC2]\n网络 1', '网络 2'])
    expect(labels.map((label) => label.networkTerm)).toEqual(['网络', '网络'])
    expect(labels[1].networks).toEqual([2])
  })
})

describe('博图打印稿：按页贴块名', () => {
  it('续页沿用上一页块名并标记 continued', () => {
    const labels = labelPrintPages(['MotorCtrlB [FC2]\n程序段 1', '程序段 2', '程序段 3'])
    expect(labels.map((label) => label.block.name)).toEqual(['MotorCtrlB', 'MotorCtrlB', 'MotorCtrlB'])
    expect(labels.map((label) => label.continued)).toEqual([false, true, true])
    expect(labels[1].networks).toEqual([2])
  })

  it('换块时重新识别，并保持页码从 1 开始', () => {
    const labels = labelPrintPages([
      'MotorCtrlB [FC2]\n程序段 1',
      'MainOB [OB1]\n程序段 1',
    ])
    expect(labels.map((label) => label.page)).toEqual([1, 2])
    expect(labels[1].block).toEqual({ name: 'MainOB', type: 'OB', number: 1 })
    expect(labels[1].continued).toBe(false)
  })

  it('整份都认不出块名时用兜底名', () => {
    const labels = labelPrintPages(['程序段 1', '程序段 2'], '车间打印稿')
    expect(labels.every((label) => label.block.name === '车间打印稿')).toBe(true)
    expect(labels[0].continued).toBe(false)
  })
})

describe('博图打印稿：按块分组', () => {
  it('跨页的同一个块合成一组，顺序按首次出现', () => {
    const labels = labelPrintPages([
      'MotorCtrlB [FC2]\n程序段 1',
      '程序段 2',
      'Conveyor [FB3]\n程序段 1',
      '程序段 2',
      'MotorCtrlB [FC2]\n程序段 9',
    ])
    const groups = groupPrintPages(labels)
    expect(groups.map((group) => group.block.name)).toEqual(['MotorCtrlB', 'Conveyor'])
    expect(groups[0].pages).toEqual([1, 2, 5])
    expect(groups[1].pages).toEqual([3, 4])
  })
})

describe('博图打印稿：文件名', () => {
  it('块显示名带类型和块号', () => {
    expect(blockDisplayName({ name: 'MotorCtrlB', type: 'FC', number: 2 })).toBe('MotorCtrlB [FC2]')
    expect(blockDisplayName({ name: 'MotorCtrlB', type: 'FB', number: null })).toBe('MotorCtrlB [FB]')
    expect(blockDisplayName({ name: 'MotorCtrlB', type: '', number: null })).toBe('MotorCtrlB')
  })

  it('去掉 Windows / macOS 都不接受的字符', () => {
    expect(sanitizeFilePart('A/B\\C:D*E?F"G<H>I|J')).toBe('A-B-C-D-E-F-G-H-I-J')
  })

  it('空名用兜底值，超长名截到 80 字', () => {
    expect(sanitizeFilePart('   ', '未命名')).toBe('未命名')
    expect(sanitizeFilePart('.')).toBe('未命名')
    expect(sanitizeFilePart('长'.repeat(120))).toHaveLength(80)
  })

  it('导出文件名包含项目、块、页码和倍率', () => {
    const labels = labelPrintPages(['MotorCtrlB [FC2]\n程序段 1'])
    expect(printPageFileName({ projectName: '装配线', page: 3, label: labels[0], scale: 3 })).toBe(
      '装配线-MotorCtrlB [FC2]-第03页-3x.png',
    )
    expect(
      printPageFileName({ projectName: '装配线', page: 3, label: labels[0], scale: 1.5, extension: 'jpg' }),
    ).toBe('装配线-MotorCtrlB [FC2]-第03页-1.5x.jpg')
  })

  it('文件名里的非法字符来自项目名时也会被清理', () => {
    const labels = labelPrintPages(['MotorCtrlB [FC2]'])
    expect(
      printPageFileName({ projectName: '2026/11 装配线', page: 1, label: labels[0], scale: 2 }),
    ).toBe('2026-11 装配线-MotorCtrlB [FC2]-第01页-2x.png')
  })

  it('认不出块名时不重复项目名', () => {
    const labels = labelPrintPages(['第1页'], '第1页')
    expect(
      printPageFileName({ projectName: '第1页', page: 1, label: labels[0], scale: 1, original: true }),
    ).toBe('第1页-第01页-原图.png')
  })

  it('时间戳是紧凑且无冒号的格式', () => {
    expect(printStamp(new Date(2026, 0, 5, 7, 3))).toBe('20260105-0703')
  })
})

describe('博图打印稿：来源识别', () => {
  it('按扩展名区分 PDF / 图片 / 压缩包', () => {
    expect(detectPrintSourceKind('MotorCtrlB.PDF')).toBe('pdf')
    expect(detectPrintSourceKind('第1页.png')).toBe('images')
    expect(detectPrintSourceKind('第1页.JPEG')).toBe('images')
    expect(detectPrintSourceKind('打印稿.zip')).toBe('archive')
    expect(detectPrintSourceKind('x.ap21')).toBe('unsupported')
    expect(detectPrintSourceKind('没有扩展名')).toBe('unsupported')
  })

  it('只把真正的图片当图片', () => {
    expect(isPrintImageName('a/b/c.PNG')).toBe(true)
    expect(isPrintImageName('c.webp')).toBe(true)
    expect(isPrintImageName('c.pdf')).toBe(false)
    expect(isPrintImageName('c.svg')).toBe(false)
  })
})

describe('博图打印稿：输入上限', () => {
  it('页面数必须为正整数且不超过上限', () => {
    expect(assertPrintPageCount(1)).toBe(1)
    expect(assertPrintPageCount(TIA_PRINT_LIMITS.pages)).toBe(TIA_PRINT_LIMITS.pages)
    expect(() => assertPrintPageCount(0)).toThrow('没有可显示的页面')
    expect(() => assertPrintPageCount(1.5)).toThrow('没有可显示的页面')
    expect(() => assertPrintPageCount(TIA_PRINT_LIMITS.pages + 1)).toThrow('超过 600 页上限')
  })

  it('导出倍率限制在 1× 到 6×', () => {
    expect(PRINT_EXPORT_SCALES).toEqual([2, 3, 4])
    for (const scale of PRINT_EXPORT_SCALES) expect(assertPrintScale(scale)).toBe(scale)
    expect(() => assertPrintScale(0.5)).toThrow('1× 到 6×')
    expect(() => assertPrintScale(7)).toThrow('1× 到 6×')
    expect(() => assertPrintScale(Number.NaN)).toThrow('1× 到 6×')
  })

  it('上限数值本身是产品承诺，改动时要同步文档', () => {
    expect(TIA_PRINT_LIMITS).toEqual({
      bytes: 80 * 1024 * 1024,
      pages: 600,
      images: 600,
      totalBytes: 240 * 1024 * 1024,
    })
  })
})
