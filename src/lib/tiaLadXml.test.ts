import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseProgramText } from './io'
import {
  convertTiaLadBlock,
  parseTiaTagTables,
  TiaImportError,
  type TiaImportErrorCode,
} from './tiaLadXml'

const fixture = (name: string) => readFileSync(new URL(`../../tests/fixtures/tia/${name}`, import.meta.url), 'utf8')
const realBlock = fixture('MotorCtrlB.xml')
const realTags = fixture('Tags.xml')

/* ------------------------------------------------------------------ */
/* 测试用 FlgNet 生成器：只拼接线，不做任何语义推断。                    */
/* ------------------------------------------------------------------ */

type ChainItem =
  | { type: 'contact'; tag: string; negated?: boolean; edge?: boolean }
  | { type: 'parallel'; branches: ChainItem[][] }

type Endpoint =
  | { type: 'power' }
  | { type: 'name'; uid: string; pin: string }
  | { type: 'ident'; uid: string }

interface CoilSpec {
  tag: string
  kind?: 'Coil' | 'SCoil' | 'RCoil' | 'SetCoil' | 'ResetCoil'
  negated?: boolean
}

class NetworkBuilder {
  private uid = 0
  private readonly parts: string[] = []
  private readonly wires: string[] = []
  private readonly accesses = new Set<string>()

  private nextUid(): string {
    this.uid += 1
    return String(this.uid)
  }

  private access(tag: string, scope = 'GlobalVariable'): string {
    const uid = this.nextUid()
    this.accesses.add(tag)
    const components = tag.replace(/^#/, '').split('.')
    const resolvedScope = tag.startsWith('#') ? 'LocalVariable' : scope
    this.parts.push(
      `<Access Scope="${resolvedScope}" UId="${uid}"><Symbol>`
      + components.map((name) => `<Component Name="${escapeXml(name)}" />`).join('')
      + '</Symbol></Access>',
    )
    return uid
  }

  private part(name: string, body = ''): string {
    const uid = this.nextUid()
    this.parts.push(`<Part Name="${name}" UId="${uid}">${body}</Part>`)
    return uid
  }

  private wire(...endpoints: Endpoint[]): void {
    const body = endpoints.map((endpoint) => {
      if (endpoint.type === 'power') return '<Powerrail />'
      if (endpoint.type === 'ident') return `<IdentCon UId="${endpoint.uid}" />`
      return `<NameCon UId="${endpoint.uid}" Name="${endpoint.pin}" />`
    }).join('')
    this.wires.push(`<Wire UId="${this.nextUid()}">${body}</Wire>`)
  }

  /**
   * 还原真实 Openness 的接线习惯：并联合流时所有分支入口写在同一条 Wire 里
   * （Powerrail / 上一级 out 与多个 in 共线），单个输出引脚不会出现在两条 Wire。
   */
  private compileChain(
    chain: ChainItem[],
    start: Endpoint[] | null,
  ): { ends: Endpoint[]; entries: Endpoint[] } {
    let net: Endpoint[] | null = start
    let entries: Endpoint[] | null = null
    for (const item of chain) {
      if (item.type === 'contact') {
        const uid = this.part('Contact', item.negated ? '<Negated Name="operand" />' : '')
        const entry: Endpoint = { type: 'name', uid, pin: 'in' }
        if (net) this.wire(...net, entry)
        else entries = [entry]
        this.wire({ type: 'ident', uid: this.access(item.tag) }, { type: 'name', uid, pin: 'operand' })
        if (item.edge) {
          // 把边沿模板补到刚生成的 Part 上（真实导出里与 Contact 同级）。
          const index = this.parts.findIndex((value) => value.includes(`UId="${uid}"`))
          this.parts[index] = this.parts[index]
            .replace('<Negated Name="operand" />', '')
            .replace(`<Part Name="Contact" UId="${uid}">`, `<Part Name="Contact" UId="${uid}"><TemplateValue Name="Edge" Type="Edge">Rising</TemplateValue>`)
        }
        net = [{ type: 'name', uid, pin: 'out' }]
        continue
      }
      const merge = this.part('O', `<TemplateValue Name="Card" Type="Cardinality">${item.branches.length}</TemplateValue>`)
      const branchEntries: Endpoint[] = []
      item.branches.forEach((branch, index) => {
        const built = this.compileChain(branch, null)
        branchEntries.push(...built.entries)
        this.wire(...built.ends, { type: 'name', uid: merge, pin: `in${index + 1}` })
      })
      if (net) this.wire(...net, ...branchEntries)
      else entries = branchEntries
      net = [{ type: 'name', uid: merge, pin: 'out' }]
    }
    return { ends: net ?? [], entries: entries ?? [] }
  }

  build(chain: ChainItem[], coil: CoilSpec): string {
    const { ends } = this.compileChain(chain, [{ type: 'power' }])
    const coilUid = this.part(
      coil.kind ?? 'Coil',
      coil.negated ? '<Negated Name="operand" />' : '',
    )
    this.wire(...ends, { type: 'name', uid: coilUid, pin: 'in' })
    this.wire({ type: 'ident', uid: this.access(coil.tag) }, { type: 'name', uid: coilUid, pin: 'operand' })
    return `<FlgNet xmlns="http://www.siemens.com/automation/Openness/SW/NetworkSource/FlgNet/v5">`
      + `<Parts>${this.parts.join('')}</Parts><Wires>${this.wires.join('')}</Wires></FlgNet>`
  }

  get tagNames(): string[] {
    return [...this.accesses]
  }
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function contact(tag: string, negated = false): ChainItem {
  return { type: 'contact', tag, negated }
}

function parallel(...branches: ChainItem[][]): ChainItem {
  return { type: 'parallel', branches }
}

function unit(
  flgNet: string | null,
  options: { title?: string; rawTitle?: boolean; language?: string } = {},
): string {
  const { title = '', rawTitle = false, language = 'LAD' } = options
  const source = flgNet === null ? '' : `<NetworkSource>${flgNet}</NetworkSource>`
  const titleXml = title
    ? `<MultilingualText ID="9" CompositionName="Title"><ObjectList>`
      + `<MultilingualTextItem ID="A" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture>`
      + `<Text>${rawTitle ? title : escapeXml(title)}</Text></AttributeList></MultilingualTextItem></ObjectList></MultilingualText>`
    : ''
  return `<SW.Blocks.CompileUnit ID="${Math.random().toString(16).slice(2, 6)}" CompositionName="CompileUnits">`
    + `<AttributeList>${source}<ProgrammingLanguage>${language}</ProgrammingLanguage></AttributeList>`
    + `<ObjectList>${titleXml}</ObjectList></SW.Blocks.CompileUnit>`
}

function blockXml(
  units: string[],
  options: { name?: string; language?: string; body?: string } = {},
): string {
  const { name = 'TestBlock', language = 'LAD', body } = options
  return `<?xml version="1.0" encoding="utf-8"?><Document><Engineering version="V21" />`
    + `<SW.Blocks.FC ID="0"><AttributeList><MemoryLayout>Optimized</MemoryLayout>`
    + (name ? `<Name>${escapeXml(name)}</Name>` : '')
    + `<Number>1</Number><ProgrammingLanguage>${language}</ProgrammingLanguage></AttributeList>`
    + `<ObjectList>${body ?? units.join('')}</ObjectList></SW.Blocks.FC></Document>`
}

function tagXml(tags: Array<{ name: string; address?: string; type?: string; comment?: string }>): string {
  const items = tags.map((tag, index) => {
    const comment = tag.comment
      ? `<ObjectList><MultilingualText ID="c${index}" CompositionName="Comment"><ObjectList>`
        + `<MultilingualTextItem ID="ci${index}" CompositionName="Items"><AttributeList><Culture>zh-CN</Culture>`
        + `<Text>${escapeXml(tag.comment)}</Text></AttributeList></MultilingualTextItem></ObjectList></MultilingualText>`
        + '</ObjectList>'
      : ''
    return `<SW.Tags.PlcTag ID="${index + 1}" CompositionName="Tags"><AttributeList>`
      + `<DataTypeName>${tag.type ?? 'Bool'}</DataTypeName>`
      + `<LogicalAddress>${tag.address ?? `%M${index}.0`}</LogicalAddress>`
      + `<Name>${escapeXml(tag.name)}</Name></AttributeList>${comment}</SW.Tags.PlcTag>`
  }).join('')
  return `<?xml version="1.0" encoding="utf-8"?><Document><SW.Tags.PlcTagTable ID="0">`
    + `<AttributeList><Name>Tags</Name></AttributeList><ObjectList>${items}</ObjectList>`
    + '</SW.Tags.PlcTagTable></Document>'
}

/** 常见单段程序：A·B → coil。 */
function simpleNetwork(coil: CoilSpec = { tag: 'Y' }): string {
  const net = new NetworkBuilder()
  return net.build([contact('A'), contact('B')], coil)
}

function convert(xml: string, tagXmls: string[] = [], allowPartial = false) {
  return convertTiaLadBlock({ blockXml: xml, tagXmls, allowPartial })
}

/** 直接转换并断言成功；失败时把每个程序段的拒绝原因带进错误消息，方便定位。 */
function convertChecked(xml: string, tagXmls: string[] = [], allowPartial = false) {
  try {
    return convert(xml, tagXmls, allowPartial)
  } catch (error) {
    if (error instanceof TiaImportError) {
      throw new Error(`${error.code}: ${error.message}\n${error.details.join('\n')}`)
    }
    throw error
  }
}

function expectTiaError(fn: () => unknown, code?: TiaImportErrorCode): TiaImportError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(TiaImportError)
    const typed = error as TiaImportError
    if (code) expect(typed.code).toBe(code)
    return typed
  }
  throw new Error('预期抛错，实际转换成功')
}

/* ------------------------------------------------------------------ */

describe('真实 TIA Portal V21 导出金样', () => {
  it('还原块名、变量和全部程序段', () => {
    const result = convert(realBlock, [realTags])
    expect(result.blockName).toBe('MotorCtrlB')
    expect(result.totalNetworks).toBe(2)
    expect(result.skipped).toEqual([])
    expect(result.program.name).toBe('MotorCtrlB')
    expect(result.program.rungs).toHaveLength(2)
    expect(result.program.tags.map((tag) => [tag.name, tag.address, tag.kind])).toEqual([
      ['StartBtn', '%I0.0', 'BOOL'],
      ['StopBtn', '%I0.1', 'BOOL'],
      ['Motor', '%Q0.0', 'BOOL'],
      ['Lamp', '%Q0.1', 'BOOL'],
    ])
  })

  it('还原起保停段：常闭停止 + (启动 或 自锁) 并联', () => {
    const rung = convert(realBlock, [realTags]).program.rungs[0]
    expect(rung.nodes[0]).toMatchObject({ type: 'contact', kind: 'NC', tag: 'StopBtn' })
    const merge = rung.nodes[1]
    expect(merge.type).toBe('parallel')
    if (merge.type !== 'parallel') throw new Error('第二个节点应为并联')
    expect(merge.branches.map((branch) => branch.map((node) => node.type === 'contact' && node.tag))).toEqual([
      ['StartBtn'],
      ['Motor'],
    ])
    expect(rung.output).toMatchObject({ kind: 'COIL', tag: 'Motor' })
  })

  it('还原第二段的 Motor → Lamp 输出', () => {
    const rung = convert(realBlock, [realTags]).program.rungs[1]
    expect(rung.nodes).toHaveLength(1)
    expect(rung.nodes[0]).toMatchObject({ type: 'contact', kind: 'NO', tag: 'Motor' })
    expect(rung.output).toMatchObject({ kind: 'COIL', tag: 'Lamp' })
  })

  it('生成的工程能通过 LadderLab 自身的严格导入校验', () => {
    const program = convert(realBlock, [realTags]).program
    const reloaded = parseProgramText(JSON.stringify(program))
    expect(reloaded.rungs.slice(0, 2).map((rung) => rung.output.tag)).toEqual(['Motor', 'Lamp'])
    // LadderLab 的工程格式总会补一个末尾空程序段，重新导入后是第 3 段。
    expect(reloaded.rungs[2]?.output.tag).toBe('')
  })

  it('未填写的程序段标题回退为「程序段 N」', () => {
    expect(convert(realBlock, [realTags]).program.rungs.map((rung) => rung.label)).toEqual([
      '程序段 1',
      '程序段 2',
    ])
  })

  it('真实样例不需要占位变量，也不产生跳过警告', () => {
    const result = convert(realBlock, [realTags])
    expect(result.warnings).toEqual([])
    expect(result.program.tags.every((tag) => tag.address !== '')).toBe(true)
  })
})

/* 复杂工程不只看单段能不能转，还要看多段组合、部分失败和边界规模下的一致性。 */
describe('复杂工程的组合与边界', () => {
  const boolTags = (names: string[]) => tagXml(names.map((name, index) => ({
    name,
    address: `%M${index}.0`,
  })))

  it('300 段交替置位/复位线圈时输出种类逐段保持', () => {
    const units = Array.from({ length: 300 }, (_, index) => {
      const net = new NetworkBuilder()
      return unit(net.build([contact(`In${index % 10}`)], {
        tag: `Out${index % 10}`,
        kind: index % 2 === 0 ? 'SCoil' : 'RCoil',
      }))
    })
    const names = [
      ...Array.from({ length: 10 }, (_, index) => `In${index}`),
      ...Array.from({ length: 10 }, (_, index) => `Out${index}`),
    ]
    const result = convertChecked(blockXml(units), [boolTags(names)])

    expect(result.skipped).toEqual([])
    expect(result.program.rungs).toHaveLength(300)
    expect(result.program.rungs[0].output).toMatchObject({ kind: 'SET', tag: 'Out0' })
    expect(result.program.rungs[299].output).toMatchObject({ kind: 'RESET', tag: 'Out9' })
    expect(result.program.rungs.filter((rung) => rung.output.kind === 'SET')).toHaveLength(150)
    expect(result.program.rungs.filter((rung) => rung.output.kind === 'RESET')).toHaveLength(150)
  })

  it('200 段中间夹一个定时器段时，部分导入保留 199 段且跳过编号准确', () => {
    const units = Array.from({ length: 200 }, (_, index) => {
      const net = new NetworkBuilder()
      const body = net.build([contact(`In${index % 8}`)], { tag: `Out${index % 8}` })
      return unit(
        index === 137 ? body.replace('Name="Contact"', 'Name="TON"') : body,
        { title: `第 ${index + 1} 段` },
      )
    })
    const names = [
      ...Array.from({ length: 8 }, (_, index) => `In${index}`),
      ...Array.from({ length: 8 }, (_, index) => `Out${index}`),
    ]
    const result = convertChecked(blockXml(units), [boolTags(names)], true)

    expect(result.totalNetworks).toBe(200)
    expect(result.program.rungs).toHaveLength(199)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].number).toBe(138)
    expect(result.skipped[0].reason).toContain('定时器')
    expect(result.program.rungs[136].label).toBe('第 137 段')
    expect(result.program.rungs[137].label).toBe('第 139 段')
  })

  it('500 个变量的标签表全部保留，200 段引用不产生占位变量', () => {
    const names = Array.from({ length: 500 }, (_, index) => `M${index}`)
    const units = Array.from({ length: 200 }, (_, index) => {
      const net = new NetworkBuilder()
      return unit(net.build([contact(names[index])], { tag: names[index + 250] }))
    })
    const result = convertChecked(blockXml(units), [boolTags(names)])

    expect(result.program.tags).toHaveLength(500)
    expect(result.program.tags.every((tag) => tag.address !== '')).toBe(true)
    expect(result.warnings).toEqual([])
    expect(result.program.rungs[199].output.tag).toBe('M449')
  })

  it('标签表恰好 1000 个变量可以通过，1001 个被拒绝', () => {
    const names = Array.from({ length: 1000 }, (_, index) => `M${index}`)
    const net = new NetworkBuilder()
    const ok = convertChecked(blockXml([unit(net.build([contact('M0')], { tag: 'M999' }))]), [boolTags(names)])
    expect(ok.program.tags).toHaveLength(1000)

    const over = names.concat('M1000')
    const error = expectTiaError(
      () => convert(blockXml([unit(new NetworkBuilder().build([contact('M0')], { tag: 'M999' }))]), [boolTags(over)]),
      'invalid-document',
    )
    expect(error.message).toContain('1000')
  })

  it('三层并联、每层三条支路时层级与分支数都不丢', () => {
    const net = new NetworkBuilder()
    const inner = parallel([contact('C')], [contact('D')], [contact('E')])
    const middle = parallel([contact('B')], [contact('B2'), inner])
    const outer = parallel([contact('A')], [contact('B1'), middle], [contact('F', true)])
    const node = convertChecked(
      blockXml([unit(net.build([outer], { tag: 'Y' }))]),
      [boolTags(['A', 'B', 'B1', 'B2', 'C', 'D', 'E', 'F', 'Y'])],
    ).program.rungs[0].nodes[0]

    if (node.type !== 'parallel') throw new Error('应为并联')
    expect(node.branches).toHaveLength(3)
    const second = node.branches[1][1]
    if (second.type !== 'parallel') throw new Error('第二层应为并联')
    expect(second.branches).toHaveLength(2)
    const third = second.branches[1][1]
    if (third.type !== 'parallel') throw new Error('第三层应为并联')
    expect(third.branches.map((branch) => branch[0].type === 'contact' && branch[0].tag)).toEqual(['C', 'D', 'E'])
    expect(node.branches[2][0]).toMatchObject({ type: 'contact', kind: 'NC', tag: 'F' })
  })

  it('32 层并联嵌套能转换并通过 LadderLab 自身的结构校验', () => {
    let chain: ChainItem[] = [contact('In0')]
    for (let depth = 1; depth <= 32; depth += 1) {
      chain = [contact(`In${depth}`), parallel(chain, [contact(`In${depth + 1}`, true)])]
    }
    const names = Array.from({ length: 34 }, (_, index) => `In${index}`).concat('Out0')
    const result = convertChecked(
      blockXml([unit(new NetworkBuilder().build(chain, { tag: 'Out0' }))]),
      [boolTags(names)],
    )

    expect(result.skipped).toEqual([])
    let node: unknown = result.program.rungs[0].nodes[1]
    let layers = 0
    while (node && (node as { type?: string }).type === 'parallel') {
      layers += 1
      const firstBranch = (node as { branches: ChainItem[][] }).branches[0]
      node = firstBranch.find((item) => item.type === 'parallel') ?? firstBranch[0]
    }
    expect(layers).toBe(32)
    // 生成结果必须能重新被 LadderLab 打开，否则等于导出了一份打不开的工程。
    const reloaded = parseProgramText(JSON.stringify(result.program))
    expect(reloaded.rungs).toHaveLength(2)
    expect(reloaded.rungs[0].output.tag).toBe('Out0')
  })

  it('并联夹在长串联中间时前后触点顺序完整', () => {
    const net = new NetworkBuilder()
    const chain: ChainItem[] = [
      contact('A'), contact('B'), contact('C'),
      parallel([contact('D', true)], [contact('E'), contact('F')]),
      contact('G'), contact('H'),
    ]
    const nodes = convertChecked(
      blockXml([unit(net.build(chain, { tag: 'Y' }))]),
      [boolTags(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'Y'])],
    ).program.rungs[0].nodes

    expect(nodes.map((node) => node.type === 'contact' ? node.tag : 'OR')).toEqual([
      'A', 'B', 'C', 'OR', 'G', 'H',
    ])
    expect(nodes[3]).toMatchObject({ type: 'parallel' })
  })

  it('并联内常开与常闭混用时真值表自检通过', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([
      contact('A'),
      parallel([contact('B', true), contact('C')], [contact('D', true)]),
    ], { tag: 'Y' }))])
    const result = convertChecked(xml, [boolTags(['A', 'B', 'C', 'D', 'Y'])])

    expect(result.skipped).toEqual([])
    expect(result.warnings.some((warning) => warning.includes('真值表不一致'))).toBe(false)
  })

  it('同一变量在 100 段中反复使用，变量表仍只有两条', () => {
    const units = Array.from({ length: 100 }, (_, index) => {
      const net = new NetworkBuilder()
      return unit(net.build([contact('A')], { tag: 'Y' }), { title: `段 ${index + 1}` })
    })
    const result = convertChecked(blockXml(units), [boolTags(['A', 'Y'])])
    expect(result.program.tags.map((tag) => tag.name)).toEqual(['A', 'Y'])
    expect(result.program.rungs).toHaveLength(100)
  })

  it('局部变量 #Temp 出现在多个段时只建一个占位变量', () => {
    const first = new NetworkBuilder()
    const second = new NetworkBuilder()
    const result = convertChecked(blockXml([
      unit(first.build([contact('A')], { tag: '#Temp' })),
      unit(second.build([contact('B')], { tag: '#Temp' })),
    ]), [boolTags(['A', 'B'])])

    const placeholders = result.program.tags.filter((tag) => tag.name === '#Temp')
    expect(placeholders).toHaveLength(1)
    expect(placeholders[0].address).toBe('')
    expect(result.warnings.filter((warning) => warning.includes('#Temp'))).toHaveLength(2)
  })

  it('中文变量名与中文注释完整保留并可用于触点', () => {
    const net = new NetworkBuilder()
    const result = convertChecked(
      blockXml([unit(net.build([contact('启动按钮'), contact('停止按钮', true)], { tag: '电机' }))]),
      [tagXml([
        { name: '启动按钮', address: '%I0.0', comment: '绿色按钮' },
        { name: '停止按钮', address: '%I0.1', comment: '红色按钮' },
        { name: '电机', address: '%Q0.0', comment: '主电机接触器' },
      ])],
    )
    expect(result.program.rungs[0].nodes.map((node) => node.type === 'contact' && [node.tag, node.kind]))
      .toEqual([['启动按钮', 'NO'], ['停止按钮', 'NC']])
    expect(result.program.tags.map((tag) => tag.comment)).toEqual(['绿色按钮', '红色按钮', '主电机接触器'])
  })

  it('同一输入连续转换两次生成完全相同的工程', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([
      unit(net.build([contact('A'), parallel([contact('B')], [contact('C', true)])], { tag: 'Y' }), { title: '自锁' }),
      unit(new NetworkBuilder().build([contact('Y')], { tag: 'Z' })),
    ])
    const tagTables = [boolTags(['A', 'B', 'C', 'Y', 'Z'])]
    expect(JSON.stringify(convertChecked(xml, tagTables))).toBe(JSON.stringify(convertChecked(xml, tagTables)))
  })

  it('50 段、每段 20 个串联触点（共 1000 个节点）全部还原', () => {
    const names = Array.from({ length: 20 }, (_, index) => `In${index}`)
    const units = Array.from({ length: 50 }, (_, index) => {
      const net = new NetworkBuilder()
      return unit(net.build(names.map((name) => contact(name)), { tag: `Out${index % 5}` }))
    })
    const tagNames = names.concat(Array.from({ length: 5 }, (_, index) => `Out${index}`))
    const startedAt = performance.now()
    const result = convertChecked(blockXml(units), [boolTags(tagNames)])
    const elapsed = performance.now() - startedAt

    expect(result.program.rungs).toHaveLength(50)
    expect(result.program.rungs.every((rung) => rung.nodes.length === 20)).toBe(true)
    expect(result.program.rungs[49].nodes.map((node) => node.type === 'contact' && node.tag)).toEqual(names)
    expect(elapsed).toBeLessThan(8000)
  })

  it('单段 1000 个触点仍在元件上限内并保持顺序', () => {
    const names = Array.from({ length: 1000 }, (_, index) => `N${index}`)
    const net = new NetworkBuilder()
    const result = convertChecked(
      blockXml([unit(net.build(names.map((name) => contact(name)), { tag: 'N0' }))]),
      [tagXml(names.map((name, index) => ({ name, address: `%M${index}.0` })))],
    )
    expect(result.program.rungs[0].nodes).toHaveLength(1000)
    expect(result.program.rungs[0].nodes[999]).toMatchObject({ type: 'contact', tag: 'N999' })
    expect(result.program.tags).toHaveLength(1000)
  })
})

describe('基本位逻辑', () => {
  const withTags = (xml: string, extra: Array<{ name: string; type?: string }> = []) => (
    convert(xml, [tagXml([
      { name: 'A' }, { name: 'B' }, { name: 'Y' }, { name: 'Z' },
      ...extra,
    ])])
  )

  it('常开触点串联到线圈', () => {
    const result = withTags(blockXml([unit(simpleNetwork())]))
    expect(result.program.rungs[0].nodes.map((node) => node.type === 'contact' && node.kind)).toEqual(['NO', 'NO'])
    expect(result.program.rungs[0].output.kind).toBe('COIL')
  })

  it('通过 Negated 子节点识别常闭触点', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A', true), contact('B')], { tag: 'Y' }))])
    expect(withTags(xml).program.rungs[0].nodes.map((node) => node.type === 'contact' && node.kind)).toEqual(['NC', 'NO'])
  })

  it('SCoil 映射为置位', () => {
    const net = new NetworkBuilder()
    expect(withTags(blockXml([unit(net.build([contact('A')], { tag: 'Y', kind: 'SCoil' }))])).program.rungs[0].output.kind)
      .toBe('SET')
  })

  it('RCoil 映射为复位', () => {
    const net = new NetworkBuilder()
    expect(withTags(blockXml([unit(net.build([contact('A')], { tag: 'Y', kind: 'RCoil' }))])).program.rungs[0].output.kind)
      .toBe('RESET')
  })

  it('SetCoil / ResetCoil 别名同样识别', () => {
    const set = new NetworkBuilder()
    const reset = new NetworkBuilder()
    const xml = blockXml([
      unit(set.build([contact('A')], { tag: 'Y', kind: 'SetCoil' })),
      unit(reset.build([contact('B')], { tag: 'Z', kind: 'ResetCoil' })),
    ])
    expect(withTags(xml).program.rungs.map((rung) => rung.output.kind)).toEqual(['SET', 'RESET'])
  })

  it('两段程序分别保留各自的线圈与变量', () => {
    const first = new NetworkBuilder()
    const second = new NetworkBuilder()
    const xml = blockXml([
      unit(first.build([contact('A')], { tag: 'Y' }), { title: '启动' }),
      unit(second.build([contact('B')], { tag: 'Z' }), { title: '停止' }),
    ])
    const result = withTags(xml)
    expect(result.program.rungs.map((rung) => [rung.label, rung.output.tag])).toEqual([
      ['启动', 'Y'],
      ['停止', 'Z'],
    ])
  })

  it('程序段标题里的 XML 实体被解码', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([
      unit(net.build([contact('A')], { tag: 'Y' }), { title: 'A &lt; B &amp; C &#65;', rawTitle: true }),
    ])
    expect(withTags(xml).program.rungs[0].label).toBe('A < B & C A')
  })

  it('带命名空间前缀的 Document/块节点仍可解析', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A')], { tag: 'Y' }))])
      .replace('<Document>', '<ns:Document xmlns:ns="urn:test">')
      .replace('</Document>', '</ns:Document>')
      .replace('<Engineering', '<ns:Engineering')
      .replace('/><SW.Blocks.FC', '/><ns:SW.Blocks.FC')
      .replace('</SW.Blocks.FC>', '</ns:SW.Blocks.FC>')
    expect(withTags(xml).program.rungs).toHaveLength(1)
  })

  it('接受 UTF-8 BOM 与 XML 注释', () => {
    const net = new NetworkBuilder()
    const xml = `\uFEFF<!-- 导出 -->${blockXml([unit(net.build([contact('A')], { tag: 'Y' }))])}`
    expect(withTags(xml).program.rungs).toHaveLength(1)
  })

  it('块名缺失时使用默认名', () => {
    const net = new NetworkBuilder()
    expect(convert(blockXml([unit(net.build([contact('A')], { tag: 'Y' }))], { name: '' })).program.name)
      .toBe('TIA 程序块')
  })

  it('显式工程名覆盖块名', () => {
    const net = new NetworkBuilder()
    const result = convertTiaLadBlock({
      blockXml: blockXml([unit(net.build([contact('A')], { tag: 'Y' }))]),
      name: '  我的工程  ',
    })
    expect(result.blockName).toBe('TestBlock')
    expect(result.program.name).toBe('我的工程')
  })
})

describe('并联与嵌套', () => {
  const tags = tagXml(['A', 'B', 'C', 'D', 'E', 'Y'].map((name) => ({ name })))

  it('两路并联还原成 parallel 双分支', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([parallel([contact('A')], [contact('B')])], { tag: 'Y' }))])
    const node = convert(xml, [tags]).program.rungs[0].nodes[0]
    expect(node.type).toBe('parallel')
    if (node.type !== 'parallel') throw new Error('应为并联')
    expect(node.branches).toHaveLength(2)
  })

  it('三路并联保留三个分支', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([parallel([contact('A')], [contact('B')], [contact('C')])], { tag: 'Y' }))])
    const node = convert(xml, [tags]).program.rungs[0].nodes[0]
    expect(node.type === 'parallel' && node.branches.length).toBe(3)
  })

  it('分支内的串联保持顺序', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([parallel([contact('A'), contact('B')], [contact('C')])], { tag: 'Y' }))])
    const node = convert(xml, [tags]).program.rungs[0].nodes[0]
    if (node.type !== 'parallel') throw new Error('应为并联')
    expect(node.branches[0].map((item) => item.type === 'contact' && item.tag)).toEqual(['A', 'B'])
    expect(node.branches[1].map((item) => item.type === 'contact' && item.tag)).toEqual(['C'])
  })

  it('嵌套并联还原为 parallel 里的 parallel', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([
      unit(net.build([
        contact('A'),
        parallel([contact('B'), parallel([contact('C')], [contact('D')])], [contact('E')]),
      ], { tag: 'Y' })),
    ])
    const nodes = convertChecked(xml, [tags]).program.rungs[0].nodes
    expect(nodes[0].type).toBe('contact')
    const outer = nodes[1]
    if (outer.type !== 'parallel') throw new Error('应为外层并联')
    const inner = outer.branches[0][1]
    expect(inner.type).toBe('parallel')
  })

  it('并联前后串联的触点都保留', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([
      unit(net.build([contact('A'), parallel([contact('B')], [contact('C')]), contact('D')], { tag: 'Y' })),
    ])
    const nodes = convert(xml, [tags]).program.rungs[0].nodes
    expect(nodes).toHaveLength(3)
    expect(nodes[0].type === 'contact' && nodes[0].tag).toBe('A')
    expect(nodes[2].type === 'contact' && nodes[2].tag).toBe('D')
  })

  it('长串联链保持 8 个触点顺序', () => {
    const net = new NetworkBuilder()
    const chain = ['A', 'B', 'C', 'D', 'E', 'A', 'B', 'C'].map((name) => contact(name))
    const nodes = convert(blockXml([unit(net.build(chain, { tag: 'Y' }))]), [tags]).program.rungs[0].nodes
    expect(nodes.map((node) => node.type === 'contact' && node.tag)).toEqual(['A', 'B', 'C', 'D', 'E', 'A', 'B', 'C'])
  })

  it('超过 12 个变量时跳过真值表自检并明确提示', () => {
    const net = new NetworkBuilder()
    const names = Array.from({ length: 13 }, (_, index) => `M${index}`)
    const xml = blockXml([unit(net.build(names.map((name) => contact(name)), { tag: 'Y' }))])
    const result = convert(xml, [tagXml([...names, 'Y'].map((name) => ({ name })))])
    expect(result.warnings.some((warning) => warning.includes('未做真值表自检'))).toBe(true)
  })

  it('12 个变量以内通过真值表自检，不产生该提示', () => {
    const net = new NetworkBuilder()
    const names = Array.from({ length: 12 }, (_, index) => `M${index}`)
    const xml = blockXml([unit(net.build(names.map((name) => contact(name)), { tag: 'Y' }))])
    const result = convert(xml, [tagXml([...names, 'Y'].map((name) => ({ name })))])
    expect(result.warnings.some((warning) => warning.includes('未做真值表自检'))).toBe(false)
  })
})

describe('变量表与占位变量', () => {
  it('解析变量注释', () => {
    const parsed = parseTiaTagTables([tagXml([{ name: 'A', comment: '启动按钮' }])])
    expect(parsed.tags[0].comment).toBe('启动按钮')
  })

  it('地址缺少百分号时自动补齐', () => {
    const parsed = parseTiaTagTables([tagXml([{ name: 'A', address: 'I0.3' }])])
    expect(parsed.tags[0].address).toBe('%I0.3')
  })

  it('Int 变量保留为 INT，但不参与触点', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A')], { tag: 'Y' }))])
    const result = convert(xml, [tagXml([{ name: 'A' }, { name: 'Count', type: 'Int' }, { name: 'Y' }])])
    expect(result.program.tags.find((tag) => tag.name === 'Count')).toMatchObject({ kind: 'INT', initial: 0 })
  })

  it('不支持的变量类型被记录，不混进变量表', () => {
    const parsed = parseTiaTagTables([tagXml([{ name: 'A' }, { name: 'Real1', type: 'Real' }])])
    expect(parsed.tags.map((tag) => tag.name)).toEqual(['A'])
    expect(parsed.unsupported.get('Real1')).toBe('Real')
  })

  it('重复变量地址不一致时保留第一个并提示', () => {
    const parsed = parseTiaTagTables([
      tagXml([{ name: 'A', address: '%M0.0' }]),
      tagXml([{ name: 'A', address: '%M9.9' }]),
    ])
    expect(parsed.tags).toHaveLength(1)
    expect(parsed.tags[0].address).toBe('%M0.0')
    expect(parsed.warnings[0]).toContain('地址')
  })

  it('空标签表给出提示而不是静默通过', () => {
    const parsed = parseTiaTagTables(['<Document><SW.Tags.PlcTagTable ID="0" /></Document>'])
    expect(parsed.warnings[0]).toContain('没有任何')
  })

  it('变量不在标签表时建空地址占位变量并提示', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('Unknown')], { tag: 'Y' }))])
    const result = convert(xml, [tagXml([{ name: 'Y' }])])
    const placeholder = result.program.tags.find((tag) => tag.name === 'Unknown')
    expect(placeholder).toMatchObject({ address: '', kind: 'BOOL' })
    expect(result.warnings.some((warning) => warning.includes('Unknown'))).toBe(true)
  })

  it('局部变量 #Param 建占位变量且只提示一次', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A')], { tag: '#Out' }))])
    const result = convert(xml, [tagXml([{ name: 'A' }])])
    expect(result.program.tags.find((tag) => tag.name === '#Out')?.address).toBe('')
    expect(result.warnings.filter((warning) => warning.includes('#Out'))).toHaveLength(2)
  })

  it('同一变量出现在多个程序段时只保留一份', () => {
    const first = new NetworkBuilder()
    const second = new NetworkBuilder()
    const xml = blockXml([
      unit(first.build([contact('A')], { tag: 'Y' })),
      unit(second.build([contact('A')], { tag: 'Y' })),
    ])
    const result = convert(xml, [tagXml([{ name: 'A' }, { name: 'Y' }])])
    expect(result.program.tags).toHaveLength(2)
  })
})

describe('明确拒绝不支持的元件与接法', () => {
  function replacePart(xml: string, from: string, to: string): string {
    return xml.replace(`Name="${from}"`, `Name="${to}"`)
  }

  function unsupportedPart(partName: string, expected: RegExp): void {
    const net = new NetworkBuilder()
    const xml = replacePart(blockXml([unit(net.build([contact('A')], { tag: 'Y' }))]), 'Contact', partName)
    const error = expectTiaError(() => convert(xml, []), 'unsupported-networks')
    expect(error.details.join('\n')).toMatch(expected)
  }

  it('定时器 TON 被拒绝', () => unsupportedPart('TON', /定时器/))
  it('比较指令 Eq 被拒绝', () => unsupportedPart('Eq', /比较指令/))
  it('MOVE 被拒绝', () => unsupportedPart('Move', /MOVE/))
  it('FC/FB 调用被拒绝', () => unsupportedPart('Call', /块调用/))
  it('未知元件被拒绝', () => unsupportedPart('FooBar', /不支持的元件 FooBar/))

  it('取反线圈被拒绝', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A')], { tag: 'Y', negated: true }))])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('取反线圈')
  })

  it('同一段两个线圈被拒绝', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts>'
      + '<Access Scope="GlobalVariable" UId="1"><Symbol><Component Name="A" /></Symbol></Access>'
      + '<Access Scope="GlobalVariable" UId="2"><Symbol><Component Name="Y" /></Symbol></Access>'
      + '<Access Scope="GlobalVariable" UId="3"><Symbol><Component Name="Z" /></Symbol></Access>'
      + '<Part Name="Contact" UId="4" /><Part Name="Coil" UId="5" /><Part Name="Coil" UId="6" />'
      + '</Parts><Wires>'
      + '<Wire UId="7"><Powerrail /><NameCon UId="4" Name="in" /></Wire>'
      + '<Wire UId="8"><IdentCon UId="1" /><NameCon UId="4" Name="operand" /></Wire>'
      + '<Wire UId="9"><NameCon UId="4" Name="out" /><NameCon UId="5" Name="in" /><NameCon UId="6" Name="in" /></Wire>'
      + '<Wire UId="A"><IdentCon UId="2" /><NameCon UId="5" Name="operand" /></Wire>'
      + '<Wire UId="B"><IdentCon UId="3" /><NameCon UId="6" Name="operand" /></Wire>'
      + '</Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('2 个线圈')
  })

  it('边沿触点被拒绝', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([{ type: 'contact', tag: 'A', edge: true }], { tag: 'Y' }))])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('边沿')
  })

  it('OpenCon（未闭合分支）被拒绝', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /></Parts><Wires>'
      + '<Wire UId="2"><Powerrail /><NameCon UId="1" Name="in" /><OpenCon /></Wire>'
      + '</Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('OpenCon')
  })

  it('常量操作数被拒绝', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /><Access Scope="Constant" UId="2"><ConstantValue>1</ConstantValue></Access>'
      + '<Part Name="Coil" UId="3" /><Access Scope="GlobalVariable" UId="4"><Symbol><Component Name="Y" /></Symbol></Access></Parts><Wires>'
      + '<Wire UId="5"><Powerrail /><NameCon UId="1" Name="in" /></Wire>'
      + '<Wire UId="6"><IdentCon UId="2" /><NameCon UId="1" Name="operand" /></Wire>'
      + '<Wire UId="7"><NameCon UId="1" Name="out" /><NameCon UId="3" Name="in" /></Wire>'
      + '<Wire UId="8"><IdentCon UId="4" /><NameCon UId="3" Name="operand" /></Wire>'
      + '</Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('常量')
  })

  it('结构化变量被拒绝', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('Struct.Member')], { tag: 'Y' }))])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('结构化变量')
  })

  it('Int 变量作为触点被拒绝', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('Count')], { tag: 'Y' }))])
    const error = expectTiaError(() => convert(xml, [tagXml([{ name: 'Count', type: 'Int' }, { name: 'Y' }])]))
    expect(error.details.join('\n')).toContain('不能作为触点')
  })

  it('未支持类型的变量作为操作数被拒绝', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('Real1')], { tag: 'Y' }))])
    const error = expectTiaError(() => convert(xml, [tagXml([{ name: 'Real1', type: 'Real' }, { name: 'Y' }])]))
    expect(error.details.join('\n')).toContain('Real')
  })

  it('线圈悬空（没有输入接线）被拒绝', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Coil" UId="1" /><Access Scope="GlobalVariable" UId="2"><Symbol><Component Name="Y" /></Symbol></Access></Parts>'
      + '<Wires><Wire UId="3"><IdentCon UId="2" /><NameCon UId="1" Name="operand" /></Wire></Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('没有连接输入')
  })

  it('纯触点段（没有线圈）被拒绝', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" />'
      + '<Access Scope="GlobalVariable" UId="2"><Symbol><Component Name="A" /></Symbol></Access></Parts><Wires>'
      + '<Wire UId="3"><Powerrail /><NameCon UId="1" Name="in" /></Wire>'
      + '<Wire UId="4"><IdentCon UId="2" /><NameCon UId="1" Name="operand" /></Wire>'
      + '</Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml, []), 'unsupported-networks').details.join('\n')).toContain('没有线圈')
  })

  it('分支找不到汇合点（桥式接线）被拒绝', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts>'
      + '<Part Name="Contact" UId="1" /><Part Name="Contact" UId="2" /><Part Name="Contact" UId="3" />'
      + '<Part Name="Coil" UId="7" />'
      + '<Access Scope="GlobalVariable" UId="4"><Symbol><Component Name="A" /></Symbol></Access>'
      + '<Access Scope="GlobalVariable" UId="5"><Symbol><Component Name="B" /></Symbol></Access>'
      + '<Access Scope="GlobalVariable" UId="6"><Symbol><Component Name="C" /></Symbol></Access>'
      + '<Access Scope="GlobalVariable" UId="8"><Symbol><Component Name="Y" /></Symbol></Access>'
      + '</Parts><Wires>'
      + '<Wire UId="9"><Powerrail /><NameCon UId="1" Name="in" /></Wire>'
      + '<Wire UId="A"><IdentCon UId="4" /><NameCon UId="1" Name="operand" /></Wire>'
      + '<Wire UId="B"><NameCon UId="1" Name="out" /><NameCon UId="2" Name="in" /><NameCon UId="3" Name="in" /></Wire>'
      + '<Wire UId="C"><IdentCon UId="5" /><NameCon UId="2" Name="operand" /></Wire>'
      + '<Wire UId="D"><IdentCon UId="6" /><NameCon UId="3" Name="operand" /></Wire>'
      + '<Wire UId="E"><NameCon UId="2" Name="out" /><NameCon UId="7" Name="in" /></Wire>'
      + '<Wire UId="F"><IdentCon UId="8" /><NameCon UId="7" Name="operand" /></Wire>'
      + '</Wires></FlgNet>',
    )])
    const error = expectTiaError(() => convert(xml, []), 'unsupported-networks')
    expect(error.details.join('\n')).toMatch(/断开|汇合|没有 out 接线/)
  })
})

describe('严格模式与部分导入', () => {
  function mixedXml(): string {
    const good = new NetworkBuilder()
    const bad = new NetworkBuilder()
    const timerNet = bad.build([contact('A')], { tag: 'Y' }).replace('Name="Contact"', 'Name="TON"')
    return blockXml([
      unit(good.build([contact('A')], { tag: 'Y' }), { title: '可转换' }),
      unit(timerNet, { title: '定时器段' }),
    ])
  }

  it('默认严格模式整份拒绝，并带回可转换部分', () => {
    const error = expectTiaError(() => convert(mixedXml(), [], false), 'unsupported-networks')
    expect(error.partial?.program.rungs).toHaveLength(1)
    expect(error.partial?.skipped).toHaveLength(1)
    expect(error.details[0]).toContain('程序段 2')
  })

  it('allowPartial 保留可转换段并列出跳过原因', () => {
    const result = convert(mixedXml(), [], true)
    expect(result.program.rungs).toHaveLength(1)
    expect(result.program.rungs[0].label).toBe('可转换')
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].reason).toContain('定时器')
    expect(result.totalNetworks).toBe(2)
  })

  it('全部段都无法转换时即使 allowPartial 也报错', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A')], { tag: 'Y' }).replace('Name="Contact"', 'Name="TON"'))])
    const error = expectTiaError(() => convert(xml, [], true), 'unsupported-networks')
    expect(error.partial).toBeNull()
  })

  it('空程序段跳过但不阻止其余段转换', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([
      unit(null),
      unit(net.build([contact('A')], { tag: 'Y' })),
    ])
    const result = convert(xml, [])
    expect(result.program.rungs).toHaveLength(1)
    expect(result.skipped).toHaveLength(0)
    expect(result.warnings.some((warning) => warning.includes('空程序段'))).toBe(true)
  })

  it('程序段语言不是 LAD 时跳过并给出原因', () => {
    const stlNet = new NetworkBuilder()
    const ladNet = new NetworkBuilder()
    const xml = blockXml([
      unit(stlNet.build([contact('A')], { tag: 'Y' }), { language: 'STL' }),
      unit(ladNet.build([contact('B')], { tag: 'Z' })),
    ])
    const result = convertChecked(xml, [], true)
    expect(result.skipped[0].reason).toContain('STL')
    expect(result.program.rungs).toHaveLength(1)
  })
})

describe('XML 与文档结构安全', () => {
  it('未闭合标签报 malformed-xml', () => {
    expect(expectTiaError(() => convert('<Document><SW.Blocks.FC></Document>'), 'malformed-xml').message)
      .toContain('结束标签不匹配')
  })

  it('多余结束标签报错', () => {
    expectTiaError(() => convert('<Document></Document></Document>'), 'malformed-xml')
  })

  it('多个根元素被拒绝', () => {
    expect(expectTiaError(() => convert('<A /><B />'), 'malformed-xml').message).toContain('根元素')
  })

  it('DOCTYPE 被拒绝', () => {
    expect(expectTiaError(
      () => convert('<!DOCTYPE Document [<!ENTITY x SYSTEM "file:///c:/secret">]><Document>&x;</Document>'),
      'malformed-xml',
    ).message).toContain('DOCTYPE')
  })

  it('根元素外的文本被拒绝', () => {
    expect(expectTiaError(() => convert('hello<Document />'), 'malformed-xml').message).toContain('根元素之外')
  })

  it('节点嵌套超过 256 层被拒绝', () => {
    const xml = `<Document>${'<A>'.repeat(300)}${'</A>'.repeat(300)}</Document>`
    expect(expectTiaError(() => convert(xml), 'malformed-xml').message).toContain('嵌套层数')
  })

  it('没有元素时报错', () => {
    expectTiaError(() => convert('<?xml version="1.0"?>'), 'malformed-xml')
  })

  it('重复的 Part UId 被发现', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /><Part Name="Contact" UId="1" /></Parts><Wires /></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('重复')
  })

  it('Part 与 Access 共用 UId 被发现', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /><Access Scope="GlobalVariable" UId="1"><Symbol><Component Name="A" /></Symbol></Access></Parts><Wires /></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('重复')
  })

  it('重复的接线 UId 被发现', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /></Parts><Wires>'
      + '<Wire UId="9"><Powerrail /><NameCon UId="1" Name="in" /></Wire>'
      + '<Wire UId="9"><Powerrail /><NameCon UId="1" Name="out" /></Wire></Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('接线 UId 9 重复')
  })

  it('同一引脚被重复接线被发现', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /></Parts><Wires>'
      + '<Wire UId="2"><Powerrail /><NameCon UId="1" Name="in" /></Wire>'
      + '<Wire UId="3"><Powerrail /><NameCon UId="1" Name="in" /></Wire></Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('重复接线')
  })

  it('少于两个端点的接线被发现', () => {
    const xml = blockXml([unit('<FlgNet><Parts /><Wires><Wire UId="1"><Powerrail /></Wire></Wires></FlgNet>')])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('少于两个端点')
  })

  it('缺失 Parts 被发现', () => {
    const xml = blockXml([unit('<FlgNet><Wires /></FlgNet>')])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('没有 Parts')
  })

  it('接线引用不存在的元件被发现', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" /></Parts><Wires>'
      + '<Wire UId="2"><Powerrail /><NameCon UId="99" Name="in" /></Wire></Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('不存在的元件')
  })

  it('同一网络连两个操作数被发现', () => {
    const xml = blockXml([unit(
      '<FlgNet><Parts><Part Name="Contact" UId="1" />'
      + '<Access Scope="GlobalVariable" UId="2"><Symbol><Component Name="A" /></Symbol></Access>'
      + '<Access Scope="GlobalVariable" UId="3"><Symbol><Component Name="B" /></Symbol></Access>'
      + '</Parts><Wires>'
      + '<Wire UId="4"><Powerrail /><NameCon UId="1" Name="in" /></Wire>'
      + '<Wire UId="5"><IdentCon UId="2" /><IdentCon UId="3" /><NameCon UId="1" Name="operand" /></Wire>'
      + '</Wires></FlgNet>',
    )])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('两个变量')
  })

  it('没有块时报 invalid-document', () => {
    expect(expectTiaError(() => convert('<Document><Foo /></Document>'), 'invalid-document').message).toContain('没有找到')
  })

  it('同一文档两个块被拒绝', () => {
    const block = '<SW.Blocks.FC ID="0"><AttributeList><Name>A</Name><ProgrammingLanguage>LAD</ProgrammingLanguage></AttributeList></SW.Blocks.FC>'
    expect(expectTiaError(() => convert(`<Document>${block}${block}</Document>`), 'invalid-document').message)
      .toContain('2 个程序块')
  })

  it('非 LAD 块被拒绝', () => {
    expect(expectTiaError(
      () => convert(blockXml([], { language: 'STL' })),
      'invalid-document',
    ).message).toContain('不是 LAD')
  })

  it('没有程序段的块被拒绝', () => {
    expect(expectTiaError(() => convert(blockXml([])), 'invalid-document').message).toContain('没有任何程序段')
  })

  it('块名超过上限时提示用 --name 指定', () => {
    expect(expectTiaError(
      () => convert(blockXml([], { name: 'X'.repeat(80) })),
      'invalid-document',
    ).message).toContain('--name')
  })

  it('程序段标题超过 120 字符时该段被跳过', () => {
    const net = new NetworkBuilder()
    const xml = blockXml([unit(net.build([contact('A')], { tag: 'Y' }), { title: 'T'.repeat(130) })])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('标题')
  })

  it('单个程序段超过 4000 个元件时被拒绝', () => {
    const parts = Array.from({ length: 4001 }, (_, index) => `<Part Name="Contact" UId="${index + 1}" />`).join('')
    const xml = blockXml([unit(`<FlgNet><Parts>${parts}</Parts><Wires /></FlgNet>`)])
    expect(expectTiaError(() => convert(xml), 'unsupported-networks').details.join()).toContain('4000')
  })
})

describe('标签表边界', () => {
  it('变量名超过 64 字符被拒绝', () => {
    expect(expectTiaError(
      () => parseTiaTagTables([tagXml([{ name: 'N'.repeat(65) }])]),
      'invalid-document',
    ).message).toContain('64')
  })

  it('地址超过 32 字符被拒绝', () => {
    expect(expectTiaError(
      () => parseTiaTagTables([tagXml([{ name: 'A', address: `%${'M'.repeat(40)}` }])]),
      'invalid-document',
    ).message).toContain('地址')
  })

  it('注释超过 500 字符时截断并提示', () => {
    const parsed = parseTiaTagTables([tagXml([{ name: 'A', comment: 'C'.repeat(520) }])])
    expect(parsed.tags[0].comment).toHaveLength(500)
    expect(parsed.warnings.some((warning) => warning.includes('截断'))).toBe(true)
  })

  it('地址两端空白被裁掉', () => {
    const parsed = parseTiaTagTables([tagXml([{ name: 'A', address: '  %M1.0  ' }])])
    expect(parsed.tags[0].address).toBe('%M1.0')
  })
})

/* 真实项目动辄几十上百段，这里用合成块把规模钉住：段序、并联结构、耗时。 */
describe('中大型工程的规模与嵌套', () => {
  const inputs = Array.from({ length: 12 }, (_, index) => `In${index}`)
  const outputs = Array.from({ length: 10 }, (_, index) => `Out${index}`)
  const tags = tagXml([
    ...inputs.map((name, index) => ({ name, address: `%I${index}.0` })),
    ...outputs.map((name, index) => ({ name, address: `%Q${index}.0` })),
  ])

  it('200 段带并联分支的块按顺序全部还原', () => {
    const units = Array.from({ length: 200 }, (_, index) => {
      const net = new NetworkBuilder()
      const first = inputs[index % inputs.length]
      const second = inputs[(index + 3) % inputs.length]
      const third = inputs[(index + 7) % inputs.length]
      return unit(net.build(
        [contact(first), parallel([contact(second)], [contact(third, true), contact(first)])],
        { tag: outputs[index % outputs.length] },
      ), { title: `第 ${index + 1} 段` })
    })

    const startedAt = performance.now()
    const result = convertChecked(blockXml(units), [tags])
    const elapsed = performance.now() - startedAt

    expect(result.totalNetworks).toBe(200)
    expect(result.skipped).toEqual([])
    expect(result.program.rungs).toHaveLength(200)
    expect(result.program.rungs[0].output.tag).toBe('Out0')
    expect(result.program.rungs[199].output.tag).toBe('Out9')
    expect(result.program.rungs[0].label).toBe('第 1 段')
    expect(result.program.rungs[199].label).toBe('第 200 段')
    const middle = result.program.rungs[100]
    expect(middle.nodes[0]).toMatchObject({ type: 'contact', tag: 'In4' })
    expect(middle.nodes[1]).toMatchObject({ type: 'parallel' })
    // 本地跑远低于 1 秒；留足慢机器的余量，只拦数量级退化。
    expect(elapsed).toBeLessThan(8000)
  })

  it('八层并联嵌套按由外到内的顺序保留', () => {
    let chain: ChainItem[] = [contact('In0')]
    for (let depth = 1; depth <= 8; depth += 1) {
      chain = [contact(`In${depth}`), parallel(chain, [contact(`In${depth + 1}`, true)])]
    }
    const net = new NetworkBuilder()
    const result = convertChecked(blockXml([unit(net.build(chain, { tag: 'Out0' }))]), [tags])

    expect(result.skipped).toEqual([])
    let node: unknown = result.program.rungs[0].nodes[1]
    let layers = 0
    while (node && (node as { type?: string }).type === 'parallel') {
      const branch = node as { branches: ChainItem[][] }
      layers += 1
      expect(branch.branches).toHaveLength(2)
      // 第二条支路永远是那个取反触点，第一条才继续往里套。
      expect(branch.branches[1][0]).toMatchObject({ type: 'contact', kind: 'NC' })
      const firstBranch = branch.branches[0]
      // 最内层的第一条支路就是终止触点，没有更深的并联可下钻。
      node = firstBranch.find((item) => item.type === 'parallel') ?? firstBranch[0]
    }
    expect(layers).toBe(8)
    expect(node).toMatchObject({ type: 'contact', tag: 'In0' })
    expect(result.program.rungs[0].output.tag).toBe('Out0')
  })
})
