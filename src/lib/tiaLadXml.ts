import type { LadderNode, OutputKind, Program, Rung, TagDef } from '../engine/types'
import { FIELD_LIMITS, STRUCTURE_LIMITS } from './limits.ts'

/**
 * 把 TIA Portal Openness 导出的 SimaticML LAD 块 XML 还原成 LadderLab 工程。
 *
 * 这里只处理「块 XML + 变量表 XML」，不读 .ap21/.zap21 工程文件，也不生成
 * 任何 TIA 能下载的产物。遇到无法可靠还原的元件一律报错；宁可整段拒绝，
 * 也不输出一张看起来像、实际接错的梯形图。
 */

export type TiaImportErrorCode =
  | 'malformed-xml'
  | 'invalid-document'
  | 'unsupported-networks'
  | 'verification-failed'

export class TiaImportError extends Error {
  readonly code: TiaImportErrorCode
  readonly details: string[]
  readonly partial: TiaLadConversion | null

  constructor(
    code: TiaImportErrorCode,
    message: string,
    options: { details?: string[]; partial?: TiaLadConversion | null } = {},
  ) {
    super(message)
    this.name = 'TiaImportError'
    this.code = code
    this.details = options.details ?? []
    this.partial = options.partial ?? null
  }
}

export interface SkippedNetwork {
  /** 博图里的程序段序号，从 1 开始。 */
  number: number
  reason: string
}

export interface TiaLadConversion {
  program: Program
  blockName: string
  warnings: string[]
  skipped: SkippedNetwork[]
  totalNetworks: number
}

export interface ConvertTiaBlockOptions {
  blockXml: string
  tagXmls?: readonly string[]
  /** 覆盖工程名；默认取块名。 */
  name?: string
  /** 明确允许跳过无法还原的程序段；默认 false，整份拒绝。 */
  allowPartial?: boolean
}

/* ------------------------------------------------------------------ */
/* 最小 XML 解析器                                                     */
/* ------------------------------------------------------------------ */

interface XmlNode {
  name: string
  local: string
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}

const XML_LIMITS = {
  nodes: 200_000,
  depth: 256,
} as const

/** 单个程序段接线图的上限：先卡住规模，再做真值表自检，避免超大图拖死页面。 */
const NETWORK_LIMITS = {
  parts: 4_000,
  wires: 8_000,
} as const

function xmlError(message: string): never {
  throw new TiaImportError('malformed-xml', `XML 解析失败：${message}`)
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    const hex = body.startsWith('#x') || body.startsWith('#X')
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole
    try {
      return String.fromCodePoint(code)
    } catch {
      return whole
    }
  })
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    attrs[match[1]] = decodeEntities(match[2] ?? match[3] ?? '')
  }
  return attrs
}

function findTagEnd(source: string, start: number): number {
  let quote = ''
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return index
    }
  }
  return -1
}

/** 解析 XML 文档；返回带 localName 的树，命名空间前缀会被忽略。 */
export function parseSimaticXml(source: string): XmlNode {
  const root: XmlNode = { name: '#document', local: '#document', attrs: {}, children: [], text: '' }
  const stack: XmlNode[] = [root]
  let index = source.charCodeAt(0) === 0xfeff ? 1 : 0
  let nodeCount = 0
  let sawDoctype = false

  const appendText = (value: string) => {
    if (!value) return
    if (stack.length === 1 && value.trim()) {
      xmlError('根元素之外还有文本内容')
    }
    stack[stack.length - 1].text += decodeEntities(value)
  }

  while (index < source.length) {
    const lt = source.indexOf('<', index)
    if (lt === -1) {
      appendText(source.slice(index))
      break
    }
    appendText(source.slice(index, lt))

    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt)
      if (end === -1) xmlError('处理指令没有闭合')
      index = end + 2
      continue
    }
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt)
      if (end === -1) xmlError('注释没有闭合')
      index = end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt)
      if (end === -1) xmlError('CDATA 没有闭合')
      stack[stack.length - 1].text += source.slice(lt + 9, end)
      index = end + 3
      continue
    }
    if (source.startsWith('<!DOCTYPE', lt) || source.startsWith('<!doctype', lt)) {
      // DOCTYPE 可以声明外部实体；本项目只接受自包含的 SimaticML，一律拒绝。
      sawDoctype = true
      xmlError('文档包含 DOCTYPE 声明，出于安全原因拒绝导入')
    }
    if (source.startsWith('<!', lt)) {
      const end = source.indexOf('>', lt)
      if (end === -1) xmlError('文档类型声明没有闭合')
      index = end + 1
      continue
    }

    const gt = findTagEnd(source, lt)
    if (gt === -1) xmlError('标签没有闭合')
    const raw = source.slice(lt + 1, gt).trim()
    if (!raw) xmlError('出现空的标签')

    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim()
      const current = stack.pop()
      if (!current || current.name !== name) {
        xmlError(`结束标签不匹配：</${name}>`)
      }
      index = gt + 1
      continue
    }

    const selfClosing = raw.endsWith('/')
    const body = selfClosing ? raw.slice(0, -1).trim() : raw
    const nameMatch = /^([^\s/>]+)([\s\S]*)$/.exec(body)
    if (!nameMatch) xmlError('起始标签无法解析')
    const name = nameMatch[1]
    if (!/^[A-Za-z_:][-A-Za-z0-9_:.]*$/.test(name)) xmlError(`标签名不合法：${name}`)

    nodeCount += 1
    if (nodeCount > XML_LIMITS.nodes) xmlError(`节点数量超过 ${XML_LIMITS.nodes} 个上限`)
    if (stack.length >= XML_LIMITS.depth) xmlError(`嵌套层数超过 ${XML_LIMITS.depth} 层上限`)

    const node: XmlNode = {
      name,
      local: name.split(':').pop() ?? name,
      attrs: parseAttributes(nameMatch[2]),
      children: [],
      text: '',
    }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) stack.push(node)
    index = gt + 1
  }

  if (stack.length !== 1) {
    throw new TiaImportError(
      'malformed-xml',
      `XML 解析失败：还有 ${stack.length - 1} 个标签没有闭合（最后是 ${stack[stack.length - 1].name}）`,
    )
  }
  if (sawDoctype) xmlError('文档包含 DOCTYPE 声明，出于安全原因拒绝导入')
  if (root.children.length === 0) xmlError('文档里没有任何元素')
  if (root.children.length > 1) {
    xmlError(`文档有 ${root.children.length} 个根元素，只接受单个根元素`)
  }
  return root
}

function childrenNamed(node: XmlNode | null | undefined, local: string): XmlNode[] {
  return node ? node.children.filter((child) => child.local === local) : []
}

function childNamed(node: XmlNode | null | undefined, local: string): XmlNode | null {
  return node ? node.children.find((child) => child.local === local) ?? null : null
}

function descendants(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const child of node.children) {
    if (child.local === local) out.push(child)
    descendants(child, local, out)
  }
  return out
}

function textOf(node: XmlNode | null | undefined): string {
  return node ? node.text.trim() : ''
}

function compositionText(node: XmlNode, compositionName: string): string {
  const holder = descendants(node, 'MultilingualText')
    .find((item) => item.attrs.CompositionName === compositionName)
  if (!holder) return ''
  for (const item of descendants(holder, 'Text')) {
    const value = textOf(item)
    if (value) return value
  }
  return ''
}

/* ------------------------------------------------------------------ */
/* 变量表                                                              */
/* ------------------------------------------------------------------ */

interface RawTag {
  name: string
  address: string
  dataType: string
  comment: string
}

interface ParsedTagTables {
  tags: RawTag[]
  unsupported: Map<string, string>
  warnings: string[]
}

const SUPPORTED_DATA_TYPES = new Map([
  ['Bool', 'BOOL'],
  ['Int', 'INT'],
] as const)

function checkTagName(name: string): string {
  if (name.length > FIELD_LIMITS.tagName) {
    throw new TiaImportError(
      'invalid-document',
      `变量名“${name.slice(0, 16)}…”超过 LadderLab 的 ${FIELD_LIMITS.tagName} 字符上限，请先在 TIA 里缩短。`,
    )
  }
  return name
}

function parseTiaTagXml(xml: string, sourceLabel: string, result: ParsedTagTables): void {
  const document = parseSimaticXml(xml)
  const tagNodes = descendants(document, 'SW.Tags.PlcTag')
  if (tagNodes.length === 0) {
    result.warnings.push(`${sourceLabel} 里没有任何 SW.Tags.PlcTag，已忽略。`)
    return
  }
  for (const tagNode of tagNodes) {
    const attrs = childNamed(tagNode, 'AttributeList')
    const name = textOf(childNamed(attrs, 'Name'))
    if (!name) continue
    checkTagName(name)
    let address = textOf(childNamed(attrs, 'LogicalAddress'))
    if (/^[MIQmiq](?:\d|B|W|D)/.test(address)) address = `%${address}`
    if (address.length > FIELD_LIMITS.address) {
      throw new TiaImportError(
        'invalid-document',
        `变量“${name}”的地址“${address}”超过 LadderLab 的 ${FIELD_LIMITS.address} 字符上限。`,
      )
    }
    const dataType = textOf(childNamed(attrs, 'DataTypeName'))
    let comment = compositionText(tagNode, 'Comment')
    if (comment.length > FIELD_LIMITS.tagComment) {
      comment = comment.slice(0, FIELD_LIMITS.tagComment)
      result.warnings.push(`变量“${name}”的注释超过 ${FIELD_LIMITS.tagComment} 字符，已截断。`)
    }
    const kind = SUPPORTED_DATA_TYPES.get(dataType as 'Bool' | 'Int')
    if (!kind) {
      if (!result.unsupported.has(name)) result.unsupported.set(name, dataType || '(空)')
      continue
    }
    if (result.tags.some((tag) => tag.name === name)) {
      const previous = result.tags.find((tag) => tag.name === name)
      if (previous && previous.address !== address) {
        result.warnings.push(
          `变量“${name}”在多张变量表里重复，地址 ${previous.address} / ${address} 不一致，保留第一个。`,
        )
      }
      continue
    }
    result.tags.push({ name, address, dataType, comment })
  }
}

export function parseTiaTagTables(
  tagXmls: readonly string[],
  sources: readonly string[] = [],
): ParsedTagTables {
  const result: ParsedTagTables = { tags: [], unsupported: new Map(), warnings: [] }
  tagXmls.forEach((xml, index) => {
    parseTiaTagXml(xml, sources[index] ?? `变量表 ${index + 1}`, result)
  })
  return result
}

/* ------------------------------------------------------------------ */
/* FlgNet 网络模型                                                     */
/* ------------------------------------------------------------------ */

class UnsupportedNetwork extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedNetwork'
  }
}

interface AccessInfo {
  uid: string
  scope: string
  components: string[]
}

interface PartInfo {
  uid: string
  name: string
  negated: boolean
  templates: Map<string, string>
  card: number
  pins: Map<string, string>
}

interface NetworkModel {
  parts: Map<string, PartInfo>
  powerNet: string
  operandName(part: PartInfo): string
  inputPartsOnNet(net: string): PartInfo[]
  coilsOnNet(net: string): PartInfo[]
  outNet(part: PartInfo): string
  findMerge(consumers: PartInfo[]): PartInfo | null
  mergeInputNets(part: PartInfo): Set<string>
}

class UnionFind {
  private readonly parent = new Map<string, string>()

  add(key: string): void {
    if (!this.parent.has(key)) this.parent.set(key, key)
  }

  find(key: string): string {
    this.add(key)
    let root = key
    while (this.parent.get(root) !== root) root = this.parent.get(root) as string
    let current = key
    while (this.parent.get(current) !== current) {
      const next = this.parent.get(current) as string
      this.parent.set(current, root)
      current = next
    }
    return root
  }

  union(left: string, right: string): void {
    const a = this.find(left)
    const b = this.find(right)
    if (a !== b) this.parent.set(b, a)
  }
}

const COIL_NAMES = new Map<string, OutputKind>([
  ['Coil', 'COIL'],
  ['SCoil', 'SET'],
  ['SetCoil', 'SET'],
  ['RCoil', 'RESET'],
  ['ResetCoil', 'RESET'],
])

function isContact(part: PartInfo): boolean {
  return part.name === 'Contact'
}

function isOr(part: PartInfo): boolean {
  return part.name === 'O'
}

function isCoil(part: PartInfo): boolean {
  return COIL_NAMES.has(part.name)
}

function isNegated(part: PartInfo): boolean {
  if (part.negated) return true
  const template = part.templates.get('Negated')
  return template === 'true' || template === '1'
}

function accessComponents(node: XmlNode): string[] {
  const symbol = childNamed(node, 'Symbol')
  if (!symbol) return []
  return childrenNamed(symbol, 'Component')
    .map((component) => component.attrs.Name ?? '')
    .filter(Boolean)
}

function buildNetworkModel(flgNet: XmlNode): NetworkModel {
  const partsHolder = childNamed(flgNet, 'Parts')
  if (!partsHolder) throw new UnsupportedNetwork('FlgNet 里没有 Parts')
  const wiresHolder = childNamed(flgNet, 'Wires')
  if (!wiresHolder) throw new UnsupportedNetwork('FlgNet 里没有 Wires')
  if (partsHolder.children.length > NETWORK_LIMITS.parts) {
    throw new UnsupportedNetwork(
      `程序段有 ${partsHolder.children.length} 个元件，超过 ${NETWORK_LIMITS.parts} 个上限，请先在 TIA 里拆分程序段`,
    )
  }
  if (wiresHolder.children.length > NETWORK_LIMITS.wires) {
    throw new UnsupportedNetwork(
      `程序段有 ${wiresHolder.children.length} 条接线，超过 ${NETWORK_LIMITS.wires} 条上限，请先在 TIA 里拆分程序段`,
    )
  }

  const accesses = new Map<string, AccessInfo>()
  const parts = new Map<string, PartInfo>()

  for (const item of partsHolder.children) {
    const uid = item.attrs.UId
    if (!uid) continue
    if (item.local === 'Access') {
      if (accesses.has(uid) || parts.has(uid)) {
        throw new UnsupportedNetwork(`元件 UId ${uid} 重复出现，接线图已损坏`)
      }
      accesses.set(uid, {
        uid,
        scope: item.attrs.Scope ?? '',
        components: accessComponents(item),
      })
      continue
    }
    if (item.local !== 'Part') continue
    if (parts.has(uid) || accesses.has(uid)) {
      throw new UnsupportedNetwork(`元件 UId ${uid} 重复出现，接线图已损坏`)
    }
    const negated = new Set(
      childrenNamed(item, 'Negated').map((node) => node.attrs.Name ?? ''),
    )
    const templates = new Map<string, string>()
    for (const template of childrenNamed(item, 'TemplateValue')) {
      templates.set(template.attrs.Name ?? '', textOf(template))
    }
    const card = Number.parseInt(templates.get('Card') ?? '', 10)
    parts.set(uid, {
      uid,
      name: item.attrs.Name ?? '',
      negated: negated.has('operand'),
      templates,
      card: Number.isFinite(card) && card > 0 ? card : 2,
      pins: new Map(),
    })
  }

  const uf = new UnionFind()
  const portEndpoints: Array<{ uid: string; pin: string }> = []
  const accessEndpoints: string[] = []
  const seenWireIds = new Set<string>()
  const seenPorts = new Set<string>()

  for (const wire of wiresHolder.children) {
    if (wire.local !== 'Wire') throw new UnsupportedNetwork(`Wires 下出现未知节点 ${wire.local}`)
    const wireId = wire.attrs.UId
    if (wireId) {
      if (seenWireIds.has(wireId)) {
        throw new UnsupportedNetwork(`接线 UId ${wireId} 重复出现，接线图已损坏`)
      }
      seenWireIds.add(wireId)
    }
    const keys: string[] = []
    for (const endpoint of wire.children) {
      if (endpoint.local === 'Powerrail') {
        if (keys.includes('POWER')) throw new UnsupportedNetwork('同一条接线重复连接电源母线')
        keys.push('POWER')
      } else if (endpoint.local === 'NameCon') {
        const uid = endpoint.attrs.UId
        const pin = endpoint.attrs.Name
        if (!uid || !pin) throw new UnsupportedNetwork('NameCon 缺少 UId 或 Name')
        const key = `PORT:${uid}:${pin}`
        if (seenPorts.has(key)) {
          throw new UnsupportedNetwork(`元件 UId ${uid} 的引脚 ${pin} 被重复接线，接线图已损坏`)
        }
        seenPorts.add(key)
        keys.push(key)
        portEndpoints.push({ uid, pin })
      } else if (endpoint.local === 'IdentCon') {
        const uid = endpoint.attrs.UId
        if (!uid) throw new UnsupportedNetwork('IdentCon 缺少 UId')
        keys.push(`ACCESS:${uid}`)
        accessEndpoints.push(uid)
      } else if (endpoint.local === 'OpenCon') {
        throw new UnsupportedNetwork('网络里有 OpenCon（分支未闭合），不能转换')
      } else {
        throw new UnsupportedNetwork(`Wire 下出现未知端点 ${endpoint.local}`)
      }
    }
    if (keys.length < 2) {
      throw new UnsupportedNetwork('有一条接线少于两个端点，接线图已损坏')
    }
    for (const key of keys) uf.add(key)
    for (let index = 1; index < keys.length; index += 1) uf.union(keys[0], keys[index])
  }

  for (const endpoint of portEndpoints) {
    const part = parts.get(endpoint.uid)
    if (!part) throw new UnsupportedNetwork(`接线引用了不存在的元件 UId ${endpoint.uid}`)
    part.pins.set(endpoint.pin, uf.find(`PORT:${endpoint.uid}:${endpoint.pin}`))
  }

  const netAccess = new Map<string, string>()
  for (const uid of accessEndpoints) {
    const net = uf.find(`ACCESS:${uid}`)
    const previous = netAccess.get(net)
    if (previous && previous !== uid) {
      throw new UnsupportedNetwork(`同一接线网络连了两个变量（UId ${previous} / ${uid}）`)
    }
    netAccess.set(net, uid)
  }

  const pinNet = (part: PartInfo, pin: string): string | undefined => part.pins.get(pin)

  const operandName = (part: PartInfo): string => {
    const net = pinNet(part, 'operand')
    if (!net) throw new UnsupportedNetwork(`元件 UId ${part.uid}（${part.name}）没有连接操作数变量`)
    const accessUid = netAccess.get(net)
    if (!accessUid) {
      throw new UnsupportedNetwork(`元件 UId ${part.uid}（${part.name}）没有连接操作数变量`)
    }
    const access = accesses.get(accessUid)
    if (!access) throw new UnsupportedNetwork(`元件 UId ${part.uid} 的操作数 UId ${accessUid} 不存在`)
    if (access.components.length === 0) {
      throw new UnsupportedNetwork(`元件 UId ${part.uid} 的操作数没有符号名（可能是常量）`)
    }
    if (access.components.length > 1) {
      throw new UnsupportedNetwork(
        `结构化变量“${access.components.join('.')}”暂不支持，只支持单层符号名`,
      )
    }
    if (access.scope === 'Constant' || access.scope === 'TypedConstant') {
      throw new UnsupportedNetwork('常量操作数暂不支持，请先在 TIA 里改成变量')
    }
    const name = access.components[0]
    return access.scope === 'LocalVariable' ? `#${name}` : name
  }

  const inputPartsOnNet = (net: string): PartInfo[] => {
    const result: PartInfo[] = []
    for (const part of parts.values()) {
      for (const [pin, pinNetValue] of part.pins) {
        if (pinNetValue === net && /^in\d*$/.test(pin)) {
          result.push(part)
          break
        }
      }
    }
    return result
  }

  const coilsOnNet = (net: string): PartInfo[] => [...parts.values()]
    .filter((part) => isCoil(part) && pinNet(part, 'in') === net)

  const outNet = (part: PartInfo): string => {
    const net = pinNet(part, 'out')
    if (!net) throw new UnsupportedNetwork(`元件 UId ${part.uid}（${part.name}）没有 out 接线`)
    return net
  }

  const reachableOrs = (part: PartInfo): Set<PartInfo> => {
    const found = new Set<PartInfo>()
    const queue = [outNet(part)]
    const visited = new Set<string>()
    while (queue.length > 0) {
      const net = queue.shift() as string
      if (visited.has(net)) continue
      visited.add(net)
      for (const next of inputPartsOnNet(net)) {
        if (isCoil(next)) continue
        if (isOr(next)) found.add(next)
        if (isContact(next) || isOr(next)) queue.push(outNet(next))
      }
    }
    return found
  }

  const distanceToOr = (part: PartInfo, target: PartInfo): number => {
    const queue: Array<{ net: string; distance: number }> = [{ net: outNet(part), distance: 0 }]
    const visited = new Set<string>()
    while (queue.length > 0) {
      const { net, distance } = queue.shift() as { net: string; distance: number }
      if (visited.has(net)) continue
      visited.add(net)
      for (const next of inputPartsOnNet(net)) {
        if (isCoil(next)) continue
        if (next === target) return distance + 1
        if (isContact(next) || isOr(next)) {
          queue.push({ net: outNet(next), distance: distance + 1 })
        }
      }
    }
    return Number.POSITIVE_INFINITY
  }

  const findMerge = (consumers: PartInfo[]): PartInfo | null => {
    if (consumers.length === 0) return null
    const sets = consumers.map((part) => reachableOrs(part))
    const common = [...sets[0]].filter((candidate) => sets.every((set) => set.has(candidate)))
    let best: PartInfo | null = null
    let bestScore: [number, number] | null = null
    for (const candidate of common) {
      const distances = consumers.map((part) => distanceToOr(part, candidate))
      if (distances.some((distance) => !Number.isFinite(distance))) continue
      const score: [number, number] = [
        Math.max(...distances),
        distances.reduce((sum, value) => sum + value, 0),
      ]
      if (
        bestScore === null
        || score[0] < bestScore[0]
        || (score[0] === bestScore[0] && score[1] < bestScore[1])
      ) {
        best = candidate
        bestScore = score
      }
    }
    return best
  }

  const mergeInputNets = (part: PartInfo): Set<string> => {
    const nets = new Set<string>()
    for (let index = 1; index <= part.card; index += 1) {
      const net = pinNet(part, `in${index}`)
      if (net) nets.add(net)
    }
    return nets
  }

  return {
    parts,
    powerNet: uf.find('POWER'),
    operandName,
    inputPartsOnNet,
    coilsOnNet,
    outNet,
    findMerge,
    mergeInputNets,
  }
}

/* ------------------------------------------------------------------ */
/* 结构还原                                                            */
/* ------------------------------------------------------------------ */

function createIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>()
  return (prefix: string) => {
    const value = (counters.get(prefix) ?? 0) + 1
    counters.set(prefix, value)
    return `${prefix}${String(value).padStart(3, '0')}`
  }
}

function countNodeTree(nodes: LadderNode[]): number {
  let total = 0
  for (const node of nodes) {
    total += 1
    if (node.type === 'parallel') {
      for (const branch of node.branches) total += countNodeTree(branch)
    }
  }
  return total
}

function contactNode(model: NetworkModel, part: PartInfo, nextId: (prefix: string) => string): LadderNode {
  return {
    type: 'contact',
    id: nextId('n'),
    kind: isNegated(part) ? 'NC' : 'NO',
    tag: model.operandName(part),
  }
}

function buildChain(
  model: NetworkModel,
  startNet: string,
  stopNets: Set<string>,
  nextId: (prefix: string) => string,
  depth = 0,
): LadderNode[] {
  if (depth > 32) throw new UnsupportedNetwork('并联嵌套超过 32 层，超出 LadderLab 上限')
  const nodes: LadderNode[] = []
  let net = startNet
  const visited = new Set<string>()

  for (;;) {
    if (stopNets.has(net)) return nodes
    if (visited.has(net)) throw new UnsupportedNetwork('网络出现回路，无法还原成梯形图')
    visited.add(net)

    const coils = model.coilsOnNet(net)
    if (coils.length > 0) {
      throw new UnsupportedNetwork('程序段内出现多个线圈输出，当前版本只转换单输出程序段')
    }

    const consumers = model.inputPartsOnNet(net)
    if (consumers.length === 0) throw new UnsupportedNetwork('有一路线索在到达线圈前断开了')

    if (consumers.length === 1) {
      const part = consumers[0]
      if (isContact(part)) {
        if (part.templates.has('Edge') && part.templates.get('Edge')) {
          throw new UnsupportedNetwork('边沿触点暂不支持（只支持普通常开/常闭触点）')
        }
        nodes.push(contactNode(model, part, nextId))
        net = model.outNet(part)
        continue
      }
      if (isOr(part)) {
        throw new UnsupportedNetwork('并联汇合块直接接在当前网络上（空并联支路），暂不支持')
      }
      throw new UnsupportedNetwork(`不支持的元件 ${part.name || '(无名)'}（UId ${part.uid}）`)
    }

    const merge = model.findMerge(consumers)
    if (!merge) {
      throw new UnsupportedNetwork('并联支路找不到共同的汇合点（可能是多输出或桥式接线）')
    }
    const stop = model.mergeInputNets(merge)
    const branches: LadderNode[][] = []
    for (const part of consumers) {
      if (!isContact(part)) {
        throw new UnsupportedNetwork(`并联支路里出现不支持的元件 ${part.name || '(无名)'}`)
      }
      if (part.templates.has('Edge') && part.templates.get('Edge')) {
        throw new UnsupportedNetwork('边沿触点暂不支持（只支持普通常开/常闭触点）')
      }
      const branch = [contactNode(model, part, nextId)]
      branch.push(...buildChain(model, model.outNet(part), stop, nextId, depth + 1))
      branches.push(branch)
    }
    nodes.push({ type: 'parallel', id: nextId('p'), branches })
    net = model.outNet(merge)
  }
}

/* ------------------------------------------------------------------ */
/* 等价性自检                                                          */
/* ------------------------------------------------------------------ */

const MAX_TRUTH_TABLE_VARIABLES = 12

function evaluateTree(nodes: LadderNode[], states: Map<string, boolean>): boolean {
  return nodes.every((node) => {
    if (node.type === 'contact') {
      const value = states.get(node.tag) ?? false
      return node.kind === 'NC' ? !value : value
    }
    return node.type === 'output' || node.branches.some((branch) => evaluateTree(branch, states))
  })
}

/** 用接线图的布尔传播结果对比生成树的真值表，抓出还原方向或汇合点错误。 */
function verifyRungEquivalence(
  model: NetworkModel,
  coil: PartInfo,
  nodes: LadderNode[],
): { checked: boolean; reason?: string } {
  const coilNet = coil.pins.get('in')
  if (!coilNet) return { checked: false, reason: '线圈没有 in 接线' }

  const contacts = [...model.parts.values()].filter(isContact)
  const names = new Set<string>()
  for (const part of contacts) {
    try {
      names.add(model.operandName(part))
    } catch {
      // 没接操作数的悬空触点不参与任何一路输出，真值表里忽略即可。
    }
  }
  if (names.size > MAX_TRUTH_TABLE_VARIABLES) {
    return { checked: false, reason: `${names.size} 个变量超过真值表上限 ${MAX_TRUTH_TABLE_VARIABLES}` }
  }
  const tagList = [...names]

  const evaluateGraph = (states: Map<string, boolean>): boolean => {
    const memo = new Map<string, boolean>()
    const visiting = new Set<string>()
    const energized = (net: string): boolean => {
      if (net === model.powerNet) return true
      const cached = memo.get(net)
      if (cached !== undefined) return cached
      if (visiting.has(net)) return false
      visiting.add(net)
      let value = false
      for (const part of model.parts.values()) {
        if (value) break
        if (part.pins.get('out') !== net) continue
        if (isContact(part)) {
          const inputNet = part.pins.get('in')
          if (!inputNet || !energized(inputNet)) continue
          let tag = ''
          try {
            tag = model.operandName(part)
          } catch {
            continue
          }
          const closed = isNegated(part) ? !states.get(tag) : Boolean(states.get(tag))
          if (closed) value = true
        } else if (isOr(part)) {
          for (let index = 1; index <= part.card; index += 1) {
            const inputNet = part.pins.get(`in${index}`)
            if (inputNet && energized(inputNet)) {
              value = true
              break
            }
          }
        }
      }
      visiting.delete(net)
      memo.set(net, value)
      return value
    }
    return energized(coilNet)
  }

  for (let mask = 0; mask < (1 << tagList.length); mask += 1) {
    const states = new Map<string, boolean>()
    tagList.forEach((tag, index) => states.set(tag, (mask & (1 << index)) !== 0))
    const graph = evaluateGraph(states)
    const tree = evaluateTree(nodes, states)
    if (graph !== tree) {
      const combination = tagList.map((tag) => `${tag}=${states.get(tag) ? '1' : '0'}`).join(', ')
      return { checked: false, reason: `真值表不一致（${combination}）：博图接线为 ${graph ? '1' : '0'}，生成图为 ${tree ? '1' : '0'}` }
    }
  }
  return { checked: true }
}

/* ------------------------------------------------------------------ */
/* 块 -> 工程                                                          */
/* ------------------------------------------------------------------ */

function findBlock(document: XmlNode): XmlNode {
  const found = descendants(document, 'SW.Blocks.FC')
    .concat(descendants(document, 'SW.Blocks.FB'), descendants(document, 'SW.Blocks.OB'))
  if (found.length === 0) {
    throw new TiaImportError(
      'invalid-document',
      '这份 XML 里没有找到 LAD 程序块（SW.Blocks.FC / FB / OB）。',
    )
  }
  if (found.length > 1) {
    throw new TiaImportError(
      'invalid-document',
      `这份 XML 里有 ${found.length} 个程序块，请一次只导出一个块。`,
    )
  }
  return found[0]
}

function readBlockName(block: XmlNode): string {
  const attrs = childNamed(block, 'AttributeList')
  return textOf(childNamed(attrs, 'Name'))
}

function readBlockLanguage(block: XmlNode): string {
  const attrs = childNamed(block, 'AttributeList')
  return textOf(childNamed(attrs, 'ProgrammingLanguage'))
}

function unsupportedParts(model: NetworkModel): string[] {
  const names = new Set<string>()
  for (const part of model.parts.values()) {
    if (!isContact(part) && !isOr(part) && !isCoil(part) && part.name) names.add(part.name)
  }
  return [...names]
}

const KNOWN_UNSUPPORTED_PARTS: Array<{ match: RegExp; label: string }> = [
  { match: /^(TON|TOF|TP|TONR|RT|Timer)$/i, label: '定时器' },
  { match: /^(Eq|Ne|Gt|Ge|Lt|Le|Cmp|Compare)$/i, label: '比较指令' },
  { match: /^Move$/i, label: 'MOVE 赋值' },
  { match: /^(Call|CallFB|CallFC|CallMulti|BlockMove|CallBlock)$/i, label: 'FC/FB 块调用' },
  { match: /^(PContact|NContact|PBox|NBox)$/i, label: '边沿检测' },
  { match: /^(Invert|Not)$/i, label: '取反指令' },
]

/**
 * 只要网络里出现不支持的元件就整段拒绝。
 * 即使同段还有线圈，也不能只画出“能画的部分”，否则生成的图会少逻辑。
 */
function assertSupportedParts(model: NetworkModel): void {
  for (const part of model.parts.values()) {
    if (isContact(part) || isOr(part) || isCoil(part)) continue
    const raw = part.name || '(无名)'
    const known = KNOWN_UNSUPPORTED_PARTS.find((item) => item.match.test(part.name))
    throw new UnsupportedNetwork(
      known
        ? `程序段里有${known.label}（${raw}，UId ${part.uid}），当前版本不支持，请先在 TIA 里改用基本位逻辑或拆分程序段`
        : `程序段里有不支持的元件 ${raw}（UId ${part.uid}），当前版本只支持触点、并联和线圈`,
    )
  }
}

export function convertTiaLadBlock(options: ConvertTiaBlockOptions): TiaLadConversion {
  const document = parseSimaticXml(options.blockXml)
  const block = findBlock(document)
  const language = readBlockLanguage(block)
  const blockName = readBlockName(block) || 'TIA 程序块'
  if (language && language !== 'LAD') {
    throw new TiaImportError(
      'invalid-document',
      `这个块的语言是 ${language}，不是 LAD。请在 TIA 里导出梯形图块，或先把块改成 LAD。`,
    )
  }
  if (blockName.length > FIELD_LIMITS.programName) {
    throw new TiaImportError(
      'invalid-document',
      `块名“${blockName}”超过 LadderLab 的 ${FIELD_LIMITS.programName} 字符上限，请先用 --name 指定工程名。`,
    )
  }

  const parsedTags = parseTiaTagTables(options.tagXmls ?? [])
  const warnings = [...parsedTags.warnings]
  const unsupportedTags = parsedTags.unsupported
  if (parsedTags.tags.length > STRUCTURE_LIMITS.tags) {
    throw new TiaImportError(
      'invalid-document',
      `变量表有 ${parsedTags.tags.length} 个变量，超过 LadderLab 的 ${STRUCTURE_LIMITS.tags} 个上限。`,
    )
  }

  const tags: TagDef[] = parsedTags.tags.map((raw, index) => ({
    id: `t${String(index + 1).padStart(3, '0')}`,
    name: raw.name,
    address: raw.address,
    kind: raw.dataType === 'Int' ? 'INT' : 'BOOL',
    initial: raw.dataType === 'Int' ? 0 : false,
    comment: raw.comment,
  }))
  const tagByName = new Map(tags.map((tag) => [tag.name, tag]))
  const localWarned = new Set<string>()

  const ensureTag = (name: string): TagDef => {
    const existing = tagByName.get(name)
    if (existing) return existing
    if (unsupportedTags.has(name)) {
      throw new UnsupportedNetwork(
        `变量“${name}”的数据类型 ${unsupportedTags.get(name)} 暂不支持（只支持 Bool / Int）`,
      )
    }
    const placeholder: TagDef = {
      id: `t${String(tags.length + 1).padStart(3, '0')}`,
      name,
      address: '',
      kind: 'BOOL',
      initial: false,
      comment: '',
    }
    tags.push(placeholder)
    tagByName.set(name, placeholder)
    warnings.push(`变量“${name}”不在变量表 XML 里，已建空地址占位变量，请在 LadderLab 里补地址。`)
    return placeholder
  }

  const compileUnits = descendants(block, 'SW.Blocks.CompileUnit')
  if (compileUnits.length === 0) {
    throw new TiaImportError('invalid-document', '这个块里没有任何程序段（CompileUnit）。')
  }
  if (compileUnits.length > STRUCTURE_LIMITS.rungs) {
    throw new TiaImportError(
      'invalid-document',
      `这个块有 ${compileUnits.length} 个程序段，超过 LadderLab 的 ${STRUCTURE_LIMITS.rungs} 段上限，请先在 TIA 里拆分块。`,
    )
  }

  const nextId = createIdFactory()
  const rungs: Rung[] = []
  const skipped: SkippedNetwork[] = []
  let emptyNetworks = 0

  compileUnits.forEach((compileUnit, index) => {
    const attrs = childNamed(compileUnit, 'AttributeList')
    const unitLanguage = textOf(childNamed(attrs, 'ProgrammingLanguage'))
    const flgNet = descendants(childNamed(attrs, 'NetworkSource') ?? compileUnit, 'FlgNet')[0]

    if (!flgNet) {
      emptyNetworks += 1
      warnings.push(`程序段 ${index + 1} 没有 FlgNet（空程序段），已跳过。`)
      return
    }
    if (unitLanguage && unitLanguage !== 'LAD') {
      skipped.push({ number: index + 1, reason: `语言是 ${unitLanguage}，不是 LAD` })
      return
    }

    try {
      const model = buildNetworkModel(flgNet)
      assertSupportedParts(model)

      // 触点/线圈的操作数必须是 BOOL；先把类型问题挑出来，避免生成后才在变量表里报错。
      for (const part of model.parts.values()) {
        if (!isContact(part) && !isCoil(part)) continue
        const operand = model.operandName(part)
        const declared = tagByName.get(operand)
        if (declared && declared.kind !== 'BOOL') {
          throw new UnsupportedNetwork(
            `变量“${operand}”是 ${declared.kind}，不能作为${isCoil(part) ? '线圈' : '触点'}操作数`,
          )
        }
        if (!declared && unsupportedTags.has(operand)) {
          throw new UnsupportedNetwork(
            `变量“${operand}”的数据类型 ${unsupportedTags.get(operand)} 暂不支持（只支持 Bool / Int）`,
          )
        }
      }

      const coils = [...model.parts.values()].filter(isCoil)
      if (coils.length === 0) {
        const names = unsupportedParts(model)
        throw new UnsupportedNetwork(
          names.length > 0
            ? `没有可转换的线圈输出，检测到不支持的元件：${names.join('、')}`
            : '没有线圈输出（纯触点段或空网络）',
        )
      }
      if (coils.length > 1) {
        throw new UnsupportedNetwork(`有 ${coils.length} 个线圈输出，当前只支持每段一个线圈`)
      }
      const coil = coils[0]
      if (isNegated(coil)) throw new UnsupportedNetwork('取反线圈（NOT 输出）暂不支持')

      const coilNet = coil.pins.get('in')
      if (!coilNet) throw new UnsupportedNetwork('线圈没有连接输入')
      const nodes = buildChain(model, model.powerNet, new Set([coilNet]), nextId)
      const tagName = model.operandName(coil)
      if (tagName.startsWith('#')) {
        if (!localWarned.has(tagName)) {
          localWarned.add(tagName)
          ensureTag(tagName)
          warnings.push(`局部变量“${tagName}”是 FC/FB 接口参数，已建占位变量；请在 LadderLab 里改成实际地址。`)
        }
      } else {
        ensureTag(tagName)
      }
      for (const node of nodes) {
        const walk = (items: LadderNode[]): void => {
          for (const item of items) {
            if (item.type === 'parallel') item.branches.forEach(walk)
            else ensureTag(item.tag)
          }
        }
        walk([node])
      }

      const verdict = verifyRungEquivalence(model, coil, nodes)
      if (!verdict.checked) {
        if (verdict.reason?.includes('真值表不一致')) {
          throw new TiaImportError(
            'verification-failed',
            `程序段 ${index + 1} 的结构自检失败：${verdict.reason}。已停止导入，避免生成错误梯形图。`,
          )
        }
        warnings.push(`程序段 ${index + 1} 未做真值表自检：${verdict.reason}`)
      }

      const title = compositionText(compileUnit, 'Title') || `程序段 ${index + 1}`
      if (title.length > FIELD_LIMITS.rungLabel) {
        throw new UnsupportedNetwork(`程序段标题超过 ${FIELD_LIMITS.rungLabel} 字符`)
      }
      rungs.push({
        id: nextId('r'),
        label: title,
        nodes,
        output: {
          id: nextId('o'),
          kind: COIL_NAMES.get(coil.name) as OutputKind,
          tag: tagName,
        },
      })
    } catch (error) {
      if (error instanceof TiaImportError) throw error
      if (!(error instanceof UnsupportedNetwork)) throw error
      skipped.push({ number: index + 1, reason: error.message })
    }
  })

  const program: Program = {
    schema: 1,
    name: options.name?.trim() || blockName,
    profile: 'v21',
    tags,
    rungs,
  }

  if (program.name.length > FIELD_LIMITS.programName) {
    throw new TiaImportError(
      'invalid-document',
      `工程名超过 LadderLab 的 ${FIELD_LIMITS.programName} 字符上限，请用 --name 指定更短的名字。`,
    )
  }
  if (tags.length > STRUCTURE_LIMITS.tags) {
    throw new TiaImportError(
      'invalid-document',
      `转换后有 ${tags.length} 个变量，超过 LadderLab 的 ${STRUCTURE_LIMITS.tags} 个上限。`,
    )
  }
  const nodeTotal = rungs.reduce((sum, rung) => sum + countNodeTree(rung.nodes), 0)
  if (nodeTotal > STRUCTURE_LIMITS.nodes) {
    throw new TiaImportError(
      'invalid-document',
      `转换后有 ${nodeTotal} 个元件节点，超过 LadderLab 的 ${STRUCTURE_LIMITS.nodes} 个上限。`,
    )
  }
  const conversion: TiaLadConversion = {
    program,
    blockName,
    warnings,
    skipped,
    totalNetworks: compileUnits.length,
  }

  if (rungs.length === 0) {
    throw new TiaImportError(
      'unsupported-networks',
      `这个块里 ${compileUnits.length - emptyNetworks} 个程序段都无法还原成 LadderLab 梯形图。`,
      { details: skipped.map((item) => `程序段 ${item.number}：${item.reason}`), partial: null },
    )
  }

  if (skipped.length > 0 && !options.allowPartial) {
    throw new TiaImportError(
      'unsupported-networks',
      `有 ${skipped.length} 个程序段无法还原，已停止导入（可转换 ${rungs.length} 段）。`,
      { details: skipped.map((item) => `程序段 ${item.number}：${item.reason}`), partial: conversion },
    )
  }

  return conversion
}
