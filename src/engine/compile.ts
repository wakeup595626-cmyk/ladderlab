import { getProfile, supportsContact, supportsOutput } from './profiles'
import { contentRungs } from './rungInvariant'
import { describeOverlap, parseAddress, rangesOverlap, type PlcAddress } from './address'
import {
  normalizeReference,
  parseBitAddress,
  parseByteAddress,
  splitReference,
} from './references'
import type {
  CompileResult,
  ContactKind,
  LadderNode,
  NetworkElement,
  Problem,
  Program,
  TagDef,
} from './types'

const NAME_RE = /^[\p{L}_][\p{L}\p{N}_]*$/u
const CONTACT_LABELS: Record<ContactKind, string> = {
  NO: '常开触点',
  NC: '常闭触点',
  P: '上升沿触点',
  N: '下降沿触点',
  CMP: '比较触点',
}

interface Ctx {
  program: Program
  errors: Problem[]
  warnings: Problem[]
  tags: Map<string, TagDef>
  timers: Set<string>
  counters: Set<string>
  drives: Map<string, DriveWriter[]>
  guards: Map<string, Guard>
}

interface Drive {
  label: string
  continuous: boolean
}

interface DriveWriter extends Drive {
  /** 同一个输出可能同时写多个字段；同一写入者不得对自己报冲突。 */
  writer: string
  /** 该程序段的串联条件，用于排除“复位/启动”这类互斥分支的误报。 */
  guard: Guard
}

interface GuardTerm {
  trueRefs: Set<string>
  falseRefs: Set<string>
  compares: Map<string, Array<{ op: string; value: number }>>
}

interface Guard {
  /**
   * 串联条件按并联支路展开成若干“同时成立”的组合。
   * 只有任意两组组合都互斥时，两个程序段才算互斥，避免把
   * 「SD 松开才入库」和「SD 保持才循环」误判成同时通电。
   */
  terms: GuardTerm[]
  /** 条件组合被截断时，不能据不完整的守卫条件静默抑制写冲突。 */
  truncated: boolean
}

function push(ctx: Ctx, severity: 'error' | 'warning', message: string, rungId?: string, nodeId?: string) {
  const list = severity === 'error' ? ctx.errors : ctx.warnings
  list.push({ id: `${severity}-${list.length}`, severity, message, rungId, nodeId })
}

function error(ctx: Ctx, message: string, rungId?: string, nodeId?: string) {
  push(ctx, 'error', message, rungId, nodeId)
}

function warning(ctx: Ctx, message: string, rungId?: string, nodeId?: string) {
  push(ctx, 'warning', message, rungId, nodeId)
}

const MAX_GUARD_TERMS = 24
const MAX_GUARD_DEPTH = 3

function newGuardTerm(): GuardTerm {
  return { trueRefs: new Set(), falseRefs: new Set(), compares: new Map() }
}

function cloneGuardTerm(term: GuardTerm): GuardTerm {
  return {
    trueRefs: new Set(term.trueRefs),
    falseRefs: new Set(term.falseRefs),
    compares: new Map(Array.from(term.compares, ([ref, list]) => [ref, [...list]])),
  }
}

function applyContact(term: GuardTerm, node: Extract<LadderNode, { type: 'contact' }>) {
  const ref = normalizeReference(node.tag)
  if (!ref) return
  if (node.kind === 'NO' || node.kind === 'P') term.trueRefs.add(ref)
  else if (node.kind === 'NC' || node.kind === 'N') term.falseRefs.add(ref)
  if (node.kind === 'CMP' && node.compare) {
    const list = term.compares.get(ref) ?? []
    list.push({ op: node.compare.op, value: node.compare.value })
    term.compares.set(ref, list)
  }
}

/**
 * 把一条串联主干展开成若干条件组合。超过组合或嵌套上限时继续扫描后续
 * 串联条件，并明确标记结果不完整，避免为了性能而漏报写冲突。
 */
function expandGuardTerms(
  chain: LadderNode[],
  terms: GuardTerm[],
  depth: number,
): { terms: GuardTerm[]; truncated: boolean } {
  let current = terms
  let truncated = false
  for (const node of chain) {
    if (node.type === 'contact') {
      for (const term of current) applyContact(term, node)
      continue
    }
    if (node.type === 'output') continue
    if (depth >= MAX_GUARD_DEPTH) {
      truncated = true
      continue
    }
    const next: GuardTerm[] = []
    // 未闭合分支的草稿还没接进电路，判断互锁时只看主线。
    const activeBranches = node.open === true ? node.branches.slice(0, 1) : node.branches
    for (const term of current) {
      for (const branch of activeBranches) {
        const copy = cloneGuardTerm(term)
        const expanded = expandGuardTerms(branch, [copy], depth + 1)
        next.push(...expanded.terms)
        if (expanded.truncated) truncated = true
        if (next.length > MAX_GUARD_TERMS) break
      }
      if (next.length > MAX_GUARD_TERMS) break
    }
    // 组合数失控时保留前若干组，继续处理后续串联条件，并禁止据此
    // 判定互斥；这样最坏只会多报，不会把真实写冲突藏掉。
    if (next.length > MAX_GUARD_TERMS) truncated = true
    current = next.slice(0, MAX_GUARD_TERMS)
  }
  return { terms: current, truncated }
}

function guardFor(ctx: Ctx, rungId: string): Guard {
  const cached = ctx.guards.get(rungId)
  if (cached) return cached
  const terms = [newGuardTerm()]
  const rung = ctx.program.rungs.find((item) => item.id === rungId)
  const expanded = expandGuardTerms(rung?.nodes ?? [], terms, 0)
  const hasInlineOutput = (nodes: LadderNode[]): boolean => nodes.some((node) => (
    node.type === 'output' || (node.type === 'parallel' && node.branches.some(hasInlineOutput))
  ))
  // 线路中途的输出不受后续触点约束，整段守卫不能用于证明互斥。
  const guard: Guard = { terms: expanded.terms, truncated: expanded.truncated || hasInlineOutput(rung?.nodes ?? []) }
  ctx.guards.set(rungId, guard)
  return guard
}

function compareDisjoint(
  left: { op: string; value: number },
  right: { op: string; value: number },
): boolean {
  // 等值判断单独处理：== 5 与 <> 6 可以同时成立，== 5 与 == 5 也可以
  // （同一条件写两处输出正是需要提醒的写冲突），只有真正覆盖不到同一个整数时才互斥。
  if (left.op === '==') return equalityDisjoint(left, right)
  if (right.op === '==') return equalityDisjoint(right, left)

  const below = (op: string) => op === '<' || op === '<='
  const above = (op: string) => op === '>' || op === '>='
  if (below(left.op) && above(right.op)) return boundDisjoint(left, right)
  if (above(left.op) && below(right.op)) return boundDisjoint(right, left)
  return false
}

function equalityDisjoint(
  equality: { op: string; value: number },
  other: { op: string; value: number },
): boolean {
  // 比较触点按整数语义工作；非整数等值条件没有任何可达值，整条守卫恒为假。
  if (!Number.isInteger(equality.value)) return true
  switch (other.op) {
    case '==': return equality.value !== other.value
    case '<>': return equality.value === other.value
    case '<': return equality.value >= other.value
    case '<=': return equality.value > other.value
    case '>': return equality.value <= other.value
    case '>=': return equality.value < other.value
    default: return false
  }
}

/** below 是上界（< / <=），above 是下界（> / >=）；按整数区间判断两者是否完全不重叠。 */
function boundDisjoint(
  below: { op: string; value: number },
  above: { op: string; value: number },
): boolean {
  // 触点值是可落地的整数。先把开区间边界收拢到第一个/最后一个可达整数，
  // 否则 >4.5 与 <5.1 会被误算成 5.5 > 4.1，漏掉两者都包含 5 的写冲突。
  const lowest = above.op === '>' ? Math.floor(above.value) + 1 : Math.ceil(above.value)
  const highest = below.op === '<' ? Math.ceil(below.value) - 1 : Math.floor(below.value)
  return lowest > highest
}

function termExclusive(left: GuardTerm, right: GuardTerm): boolean {
  for (const ref of left.trueRefs) if (right.falseRefs.has(ref)) return true
  for (const ref of left.falseRefs) if (right.trueRefs.has(ref)) return true
  for (const [ref, leftCompares] of left.compares) {
    const rightCompares = right.compares.get(ref)
    if (!rightCompares) continue
    for (const a of leftCompares) {
      for (const b of rightCompares) {
        if (compareDisjoint(a, b)) return true
      }
    }
  }
  return false
}

/** 两个程序段的串联条件如果出现相反极性或互相排斥的比较，就永远不会同时通电。 */
function obviouslyExclusive(left: Guard, right: Guard): boolean {
  if (left.truncated || right.truncated) return false
  return left.terms.every((a) => right.terms.every((b) => termExclusive(a, b)))
}

function noteDrive(ctx: Ctx, ref: string, drive: Drive, rungId: string, outputId: string) {
  const writer = rungId + ':' + outputId
  const guard = guardFor(ctx, rungId)
  const previousWriters = ctx.drives.get(ref)
  if (!previousWriters) {
    ctx.drives.set(ref, [{ ...drive, writer, guard }])
    return
  }
  // 一个指令同时写目标变量和步号时，若两者恰好指向同一地址，只算一次写入。
  if (previousWriters.some((item) => item.writer === writer)) return
  // 多个 SET/RESET 共同锁存同一变量是常见写法，只有连续写或混合写才构成冲突。
  const previous = previousWriters.find((item) => (item.continuous || drive.continuous)
    && !obviouslyExclusive(item.guard, guard))
  previousWriters.push({ ...drive, writer, guard })
  if (!previous) return
  const sources = previous.label === drive.label ? previous.label : `${previous.label} 与 ${drive.label}`
  const message = previous.label === '线圈' && drive.label === '线圈'
    ? `变量“${ref}”被多个线圈驱动，扫描顺序靠后的线圈生效。`
    : `变量“${ref}”被多处输出驱动（${sources}），扫描顺序靠后的输出生效。`
  warning(ctx, message, rungId, outputId)
}

function walkChain(chain: LadderNode[], visit: (node: LadderNode) => void) {
  for (const node of chain) {
    visit(node)
    if (node.type === 'parallel') {
      for (const branch of node.branches) walkChain(branch, visit)
    }
  }
}

function walkNetwork(chain: NetworkElement[], visit: (node: NetworkElement) => void) {
  for (const node of chain) {
    visit(node)
    if (node.type === 'parallel') {
      for (const branch of node.branches) walkNetwork(branch, visit)
    }
  }
}

/**
 * 节点 ID 既是 React 列表身份，也是撤销、定位和运行时状态的索引；
 * 所有触点与并联节点都必须全局唯一。
 */
function validateIds(ctx: Ctx) {
  const tagIds = new Map<string, string>()
  const rungIds = new Map<string, string>()
  const nodeIds = new Map<string, string>()
  const outputIds = new Map<string, string>()

  const check = (
    seen: Map<string, string>,
    scope: string,
    id: string,
    label: string,
    rungId?: string,
    nodeId?: string,
  ) => {
    const key = normalizeReference(id)
    if (!key) {
      error(ctx, `${label}缺少${scope} ID。`, rungId, nodeId)
      return
    }
    const previous = seen.get(key)
    if (previous) {
      error(ctx, `${scope} ID“${key}”重复（${previous} 与 ${label}）。`, rungId, nodeId)
      return
    }
    seen.set(key, label)
  }

  ctx.program.tags.forEach((tag, index) => {
    check(tagIds, '变量', tag.id, `变量 #${index + 1}“${normalizeReference(tag.name) || '未命名'}”`)
  })
  for (const rung of ctx.program.rungs) {
    const rungLabel = `程序段“${rung.label || normalizeReference(rung.id) || '未命名'}”`
    check(rungIds, '程序段', rung.id, rungLabel)
    walkChain(rung.nodes, (node) => {
      if (node.type === 'output') {
        check(outputIds, '输出', node.id, `${node.kind} 输出“${node.tag || node.id}”`, rung.id, node.id)
        return
      }
      const label = node.type === 'contact'
        ? `${CONTACT_LABELS[node.kind]}“${node.id || '无 ID'}”`
        : `并联节点“${node.id || '无 ID'}”`
      check(nodeIds, '节点', node.id, label, rung.id, node.id)
    })
    walkNetwork(rung.network ?? [], (node) => {
      const label = node.type === 'contact'
        ? `${CONTACT_LABELS[node.kind]}“${node.id || '无 ID'}”`
        : node.type === 'parallel'
          ? `并联节点“${node.id || '无 ID'}”`
          : `${node.kind} 输出“${node.tag || node.id || '无 ID'}”`
      if (node.type === 'output') {
        check(outputIds, '输出', node.id, label, rung.id, node.id)
      } else {
        check(nodeIds, '节点', node.id, label, rung.id, node.id)
      }
    })
    const outputLabel = `${rung.output.kind} 输出“${rung.output.tag || rung.output.id || '无 ID'}”`
    check(outputIds, '输出', rung.output.id, outputLabel, rung.id, rung.output.id)
  }
}

function validateTagTable(ctx: Ctx) {
  const seenNames = new Set<string>()
  const seenAddresses: Array<{ name: string; tag: TagDef; address: PlcAddress }> = []

  for (const tag of ctx.program.tags) {
    const name = normalizeReference(tag.name)
    if (!name) {
      error(ctx, '变量名不能为空。')
      continue
    }
    if (name !== tag.name) {
      warning(ctx, `变量名“${tag.name}”首尾含空格，将按“${name}”解析。`)
    }
    if (!NAME_RE.test(name)) {
      error(ctx, `变量名“${name}”不合法：只能使用字母、数字、下划线，且不能以数字开头。`)
    }
    if (seenNames.has(name)) {
      error(ctx, `变量名“${name}”重复。`)
    }
    seenNames.add(name)

    if (tag.kind === 'BOOL' && typeof tag.initial !== 'boolean') {
      error(ctx, `BOOL 变量“${name}”的初始值必须是 TRUE 或 FALSE。`)
    }
    if (tag.firstScan && tag.kind !== 'BOOL') {
      error(ctx, `变量“${name}”的 firstScan 标记只能用于 BOOL 变量。`)
    }
    if (tag.kind === 'INT' && !Number.isFinite(tag.initial)) {
      error(ctx, `INT 变量“${name}”的初始值必须是有效数字。`)
    } else if (tag.kind === 'INT' && typeof tag.initial === 'number') {
      if (!Number.isInteger(tag.initial)) {
        warning(ctx, `INT 变量“${name}”的初始值不是整数，仿真时会取整。`)
      }
      if (tag.initial < -32768 || tag.initial > 32767) {
        error(ctx, `INT 变量“${name}”的初始值必须在 -32768～32767 之间。`)
      }
    }

    if (tag.bitOf) {
      const bitOf = normalizeReference(tag.bitOf)
      const byte = ctx.tags.get(bitOf)
      const bitAddress = parseBitAddress(tag.address)
      const byteAddress = byte ? parseByteAddress(byte.address) : null
      if (tag.kind !== 'BOOL' || !byte || byte.kind !== 'INT') {
        error(ctx, `位别名“${name}”的 bitOf 必须引用一个 INT 字节变量。`)
      } else if (!bitAddress) {
        error(ctx, `位别名“${name}”必须使用 %M6.0 形式的 0～7 位地址。`)
      } else if (!byteAddress) {
        error(ctx, `位别名“${name}”引用的“${bitOf}”必须使用 %MB6、%MW6 或 %MD6 形式的地址。`)
      } else if (bitAddress.area !== byteAddress.area || bitAddress.byte !== byteAddress.byte) {
        error(ctx, `位别名“${name}”的地址 ${tag.address.trim()} 与字节变量“${bitOf}”的地址 ${byte.address.trim()} 不在同一字节。`)
      }
    }

    const address = parseAddress(tag.address)
    if (address) {
      for (const previous of seenAddresses) {
        // 位别名本来就在其 INT 字节里占一个位，是同一块存储的显式映射。
        const previousOwner = normalizeReference(previous.tag.bitOf ?? '')
        const currentOwner = normalizeReference(tag.bitOf ?? '')
        const aliasPair = previousOwner === name || currentOwner === previous.name
        if (!aliasPair && rangesOverlap(previous.address, address)) {
          error(
            ctx,
            `变量“${previous.name}”与“${name}”地址重叠（${describeOverlap(previous.address, address)}）。`,
          )
        }
      }
      seenAddresses.push({ name, tag, address })
    }
  }
}

function collectInstances(ctx: Ctx) {
  const seen = new Map<string, string>()
  for (const rung of contentRungs(ctx.program)) {
    const outputs = [rung.output]
    walkChain(rung.nodes, (node) => {
      if (node.type === 'output') outputs.push(node)
    })
    walkNetwork(rung.network ?? [], (node) => {
      if (node.type === 'output') outputs.push(node)
    })
    for (const output of outputs) {
      if (output.kind === 'TON' || output.kind === 'TOF' || output.kind === 'TONR') {
        ctx.timers.add(normalizeReference(output.tag))
      }
      if (output.kind === 'CTU') {
        ctx.counters.add(normalizeReference(output.tag))
      }
      if (output.kind === 'TON' || output.kind === 'TOF' || output.kind === 'TONR'
        || output.kind === 'CTU' || output.kind === 'R_TRIG') {
        const name = normalizeReference(output.tag)
        if (!name) continue
        const previous = seen.get(name)
        if (previous) {
          error(ctx, `指令实例名“${name}”重复（${previous} 与 ${rung.label || rung.id}）。`, rung.id, output.id)
        } else {
          seen.set(name, rung.label || rung.id)
        }
        if (ctx.tags.has(name)) {
          error(ctx, `指令实例名“${name}”与变量表重名，请换一个名称。`, rung.id, output.id)
        }
      }
    }
  }
}

/** 指令位宽优先取地址宽度；没有可用地址的 INT 仍按西门子 WORD 处理。 */
function tagBitWidth(tag: TagDef | null): 8 | 16 | 32 {
  const address = tag ? parseAddress(tag.address) : null
  if (address && address.width !== 1) return address.width
  return tag?.kind === 'BOOL' ? 8 : 16
}

function checkContact(ctx: Ctx, rungId: string, node: Extract<LadderNode, { type: 'contact' }>) {
  const profile = getProfile(ctx.program.profile)
  if (!supportsContact(profile.id, node.kind)) {
    error(ctx, `${CONTACT_LABELS[node.kind]}在当前档案 ${profile.shortName} 中不可用。`, rungId, node.id)
  }

  const ref = normalizeReference(node.tag)
  if (!ref) {
    error(ctx, `${CONTACT_LABELS[node.kind]}未绑定变量。`, rungId, node.id)
    return
  }

  const { base, field } = splitReference(ref)
  const fieldName = field?.toUpperCase() ?? null
  if (node.kind === 'CMP') {
    if (!node.compare || !Number.isFinite(node.compare.value)) {
      error(ctx, '比较触点缺少有效的比较值。', rungId, node.id)
    }
    if (fieldName === 'CV') {
      if (!ctx.counters.has(base)) {
        error(ctx, `比较触点引用了不存在的计数器“${base}”。`, rungId, node.id)
      }
    } else if (field === null) {
      const tag = ctx.tags.get(base)
      if (!tag) {
        error(ctx, `比较触点引用了不存在的变量“${ref}”。`, rungId, node.id)
      } else if (tag.kind !== 'INT') {
        error(ctx, `比较触点需要 INT 变量或计数器 .CV，而“${ref}”是 ${tag.kind}。`, rungId, node.id)
      }
    } else {
      error(ctx, `比较触点不支持“.${field}”字段。`, rungId, node.id)
    }
    return
  }

  if (fieldName === 'Q') {
    if (!ctx.timers.has(base) && !ctx.counters.has(base)) {
      error(ctx, `触点引用了不存在的指令实例“${base}”。`, rungId, node.id)
    }
    return
  }
  if (field !== null) {
    error(ctx, `触点引用“${ref}”不合法，只支持变量名或实例的 .Q 位。`, rungId, node.id)
    return
  }
  const tag = ctx.tags.get(base)
  if (!tag) {
    error(ctx, `触点引用了不存在的变量“${ref}”。`, rungId, node.id)
  } else if (tag.kind !== 'BOOL') {
    error(ctx, `触点“${ref}”需要 BOOL 变量，当前类型是 ${tag.kind}。`, rungId, node.id)
  }
}

function checkOutput(ctx: Ctx, rungId: string, output: Program['rungs'][number]['output']) {
  const profile = getProfile(ctx.program.profile)
  if (!supportsOutput(profile.id, output.kind)) {
    error(ctx, `指令 ${output.kind} 在当前档案 ${profile.shortName} 中不可用。`, rungId, output.id)
  }

  // 多输出网络本身是一个容器，真正需要校验的是 network 里的每个输出。
  if (output.kind === 'NETWORK') return

  if (output.kind === 'R_TRIG') {
    const instanceName = normalizeReference(output.tag)
    if (!instanceName) {
      error(ctx, 'R_TRIG 缺少实例名。', rungId, output.id)
    } else if (!NAME_RE.test(instanceName)) {
      error(ctx, `R_TRIG 实例名“${instanceName}”不合法：只能使用字母、数字、下划线，且不能以数字开头。`, rungId, output.id)
    }
    return
  }

  /** 写入目标只能是变量表里的普通变量名，不能使用实例字段或空引用。 */
  const variableRef = (
    ref: string | undefined,
    expected: 'BOOL' | 'INT',
    label: string,
    required = false,
  ): TagDef | null => {
    const normalized = normalizeReference(ref ?? '')
    if (!normalized) {
      if (required) error(ctx, `${label}不能为空。`, rungId, output.id)
      return null
    }
    const { base, field } = splitReference(normalized)
    if (field !== null) {
      error(ctx, `${label}必须是变量名，不能使用“.${field}”字段。`, rungId, output.id)
      return null
    }
    const tag = ctx.tags.get(base)
    if (!tag) {
      error(ctx, `${label}“${normalized}”不存在。`, rungId, output.id)
      return null
    }
    if (tag.kind !== expected) {
      error(ctx, `${label}“${normalized}”必须是 ${expected}，当前是 ${tag.kind}。`, rungId, output.id)
      return null
    }
    return tag
  }

  const boolRef = (ref: string | undefined, label: string, required = false) => {
    const normalized = normalizeReference(ref ?? '')
    if (!normalized) {
      if (required) error(ctx, `${label}不能为空。`, rungId, output.id)
      return
    }
    const { base, field } = splitReference(normalized)
    const fieldName = field?.toUpperCase() ?? null
    if (fieldName === 'Q') {
      if (!ctx.timers.has(base) && !ctx.counters.has(base)) {
        error(ctx, `${label}“${normalized}”引用了不存在的指令实例“${base}”。`, rungId, output.id)
      }
      return
    }
    if (field !== null) {
      error(ctx, `${label}“${normalized}”不合法，只支持变量名或实例的 .Q 位。`, rungId, output.id)
      return
    }
    const tag = ctx.tags.get(base)
    if (!tag) error(ctx, `${label}“${normalized}”不存在。`, rungId, output.id)
    else if (tag.kind !== 'BOOL') error(ctx, `${label}“${normalized}”必须是 BOOL，当前是 ${tag.kind}。`, rungId, output.id)
  }

  if (output.kind === 'COIL' || output.kind === 'SET' || output.kind === 'RESET') {
    const ref = normalizeReference(output.tag)
    if (!ref) {
      error(ctx, '线圈未绑定变量。', rungId, output.id)
      return
    }
    const { base, field } = splitReference(ref)
    if (field !== null) {
      error(ctx, `线圈目标“${ref}”必须是变量名，不能使用“.${field}”字段。`, rungId, output.id)
      return
    }
    const tag = ctx.tags.get(base)
    if (!tag) {
      error(ctx, `线圈引用了不存在的变量“${ref}”。`, rungId, output.id)
      return
    }
    if (tag.kind !== 'BOOL') {
      error(ctx, `线圈“${ref}”需要 BOOL 变量，当前类型是 ${tag.kind}。`, rungId, output.id)
    }
    const label = output.kind === 'COIL' ? '线圈' : output.kind === 'SET' ? 'SET 置位' : 'RESET 复位'
    noteDrive(ctx, ref, { label, continuous: output.kind === 'COIL' }, rungId, output.id)
    return
  }

  if (output.kind === 'TON' || output.kind === 'TOF' || output.kind === 'TONR') {
    const instanceName = normalizeReference(output.tag)
    if (!instanceName) {
      error(ctx, `${output.kind} 缺少实例名。`, rungId, output.id)
    } else if (!NAME_RE.test(instanceName)) {
      error(ctx, `${output.kind} 实例名“${instanceName}”不合法：只能使用字母、数字、下划线，且不能以数字开头。`, rungId, output.id)
    }
    const pt = output.pt ?? NaN
    if (!Number.isFinite(pt) || pt <= 0) {
      error(ctx, `${output.kind} ${output.tag || ''} 的预设时间 PT 必须大于 0。`, rungId, output.id)
    } else if (!Number.isInteger(pt) || pt > 32767) {
      error(
        ctx,
        `${output.kind} ${output.tag || ''} 的预设时间 PT 必须是 1～32767 的整数；ET 按 INT 存储，最多 32767 ms，需要更长延时请级联多个定时器或改用计数器。`,
        rungId,
        output.id,
      )
    }
    if (output.kind === 'TONR') variableRef(output.resetTag, 'BOOL', 'TONR 复位变量')
    const qTag = variableRef(output.qTag, 'BOOL', '状态输出变量')
    if (qTag) {
      noteDrive(
        ctx,
        normalizeReference(qTag.name),
        { label: `${output.kind} 的状态输出`, continuous: true },
        rungId,
        output.id,
      )
    }
    const valueTag = variableRef(output.valueTag, 'INT', '数值输出变量')
    if (valueTag) {
      noteDrive(
        ctx,
        normalizeReference(valueTag.name),
        { label: `${output.kind} 的数值输出`, continuous: true },
        rungId,
        output.id,
      )
    }
    return
  }

  if (output.kind === 'CTU') {
    const instanceName = normalizeReference(output.tag)
    if (!instanceName) {
      error(ctx, 'CTU 缺少实例名。', rungId, output.id)
    } else if (!NAME_RE.test(instanceName)) {
      error(ctx, `CTU 实例名“${instanceName}”不合法：只能使用字母、数字、下划线，且不能以数字开头。`, rungId, output.id)
    }
    if (!Number.isInteger(output.pv) || (output.pv ?? 0) < 1 || (output.pv ?? 0) > 32767) {
      error(ctx, `CTU ${output.tag || ''} 的预设值 PV 必须是 1～32767 的整数。`, rungId, output.id)
    }
    variableRef(output.resetTag, 'BOOL', 'CTU 复位变量')
    const qTag = variableRef(output.qTag, 'BOOL', '状态输出变量')
    if (qTag) {
      noteDrive(
        ctx,
        normalizeReference(qTag.name),
        { label: 'CTU 的状态输出', continuous: true },
        rungId,
        output.id,
      )
    }
    const valueTag = variableRef(output.valueTag, 'INT', '数值输出变量')
    if (valueTag) {
      noteDrive(
        ctx,
        normalizeReference(valueTag.name),
        { label: 'CTU 的数值输出', continuous: true },
        rungId,
        output.id,
      )
    }
    return
  }

  if (output.kind === 'MOVE' || output.kind === 'ADD' || output.kind === 'SUB' || output.kind === 'SHL' || output.kind === 'ROL') {
    let target: TagDef | null = null
    if (!normalizeReference(output.tag)) error(ctx, `${output.kind} 缺少目标 INT 变量。`, rungId, output.id)
    else target = variableRef(output.tag, 'INT', `${output.kind} 目标变量`, true)
    if (target) {
      noteDrive(
        ctx,
        normalizeReference(target.name),
        { label: `${output.kind} 目标变量`, continuous: true },
        rungId,
        output.id,
      )
    }
    if (output.kind === 'MOVE') variableRef(output.sourceTag, 'INT', 'MOVE 源变量')
    else {
      variableRef(output.valueTag, 'INT', `${output.kind} 操作数变量`)
      // ADD/SUB/SHL/ROL 的被操作数可以直接引用变量；引用不存在时仿真是把
      // 未定义变量静默当成 0 参与计算，结果错误却不报错，所以这里必须校验。
      variableRef(output.sourceTag, 'INT', `${output.kind} 源变量`)
    }
    // MOVE 用 sourceTag 或常量；算术指令用 valueTag 或常量，两边的“用常量”
    // 条件不同，不能一律看 sourceTag。
    const usesConstant = output.kind === 'MOVE'
      ? !normalizeReference(output.sourceTag ?? '')
      : !normalizeReference(output.valueTag ?? '')
    if (usesConstant && output.value === undefined) {
      error(ctx, `${output.kind} 需要操作数变量或常量。`, rungId, output.id)
    }
    if (usesConstant && output.value !== undefined) {
      if (!Number.isInteger(output.value) || output.value < -32768 || output.value > 32767) {
        error(ctx, `${output.kind} 的整数常量必须是 -32768～32767 之间的整数。`, rungId, output.id)
      }
    }
    const shiftWidth = tagBitWidth(target)
    if (usesConstant && output.kind === 'SHL' && output.value !== undefined
      && Number.isInteger(output.value) && output.value >= shiftWidth) {
      warning(
        ctx,
        `SHL 的移位次数 N=${output.value} 不小于目标位宽 ${shiftWidth} 位，结果恒为 0。`,
        rungId,
        output.id,
      )
    }
    if (usesConstant && output.kind === 'ROL' && output.value !== undefined
      && Number.isInteger(output.value) && output.value >= shiftWidth) {
      warning(
        ctx,
        `ROL 的移位次数会按目标位宽 ${shiftWidth} 位取模。`,
        rungId,
        output.id,
      )
    }
    if (usesConstant && (output.kind === 'SHL' || output.kind === 'ROL') && output.value !== undefined
      && Number.isInteger(output.value) && output.value < 0) {
      const rule = output.kind === 'SHL' ? '按 0 处理' : `按目标位宽 ${shiftWidth} 位取模`
      warning(ctx, `${output.kind} 的负移位次数 ${output.value} 在运行时${rule}。`, rungId, output.id)
    }
    if ((output.kind === 'SHL' || output.kind === 'ROL') && normalizeReference(output.valueTag ?? '')) {
      const rule = output.kind === 'SHL'
        ? `N 为负或非法时按 0 处理，N 不小于目标位宽 ${shiftWidth} 位时结果为 0`
        : `N 会按目标位宽 ${shiftWidth} 位取模`
      warning(ctx, `${output.kind} 的变量移位次数在运行时${rule}。`, rungId, output.id)
    }
    return
  }

  if (output.kind === 'PATTERN') {
    let target: TagDef | null = null
    if (!normalizeReference(output.tag)) error(ctx, 'PATTERN 输出变量不能为空。', rungId, output.id)
    else target = variableRef(output.tag, 'INT', 'PATTERN 输出变量', true)
    if (target) {
      noteDrive(
        ctx,
        normalizeReference(target.name),
        { label: 'PATTERN 输出变量', continuous: true },
        rungId,
        output.id,
      )
    }
    boolRef(output.pulseTag, 'PATTERN 节拍变量', true)
    const stepTag = variableRef(output.stepTag, 'INT', 'PATTERN 步号变量')
    if (target && stepTag && normalizeReference(target.name) === normalizeReference(stepTag.name)) {
      error(
        ctx,
        `PATTERN 输出变量“${target.name}”与步号变量不能指向同一变量。`,
        rungId,
        output.id,
      )
    }
    if (stepTag) {
      noteDrive(
        ctx,
        normalizeReference(stepTag.name),
        { label: 'PATTERN 步号变量', continuous: true },
        rungId,
        output.id,
      )
    }
    if (!output.pattern?.length) {
      error(ctx, 'PATTERN 至少需要一个灯字（0～255 的整数）。', rungId, output.id)
    } else if (output.pattern.length > 1024) {
      error(ctx, 'PATTERN 最多支持 1024 个灯字。', rungId, output.id)
    } else if (output.pattern.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
      error(ctx, 'PATTERN 的每个灯字都必须是 0～255 的整数。', rungId, output.id)
    }
  }
}

function checkNetwork(ctx: Ctx, rungId: string, rung: Program['rungs'][number]) {
  if (!rung.network?.length) {
    error(ctx, '多输出程序段缺少 network 内容。', rungId, rung.output.id)
    return
  }
  let outputCount = 0
  walkNetwork(rung.network, (node) => {
    if (node.type === 'contact') {
      checkContact(ctx, rungId, node)
      return
    }
    if (node.type === 'parallel') {
      if (node.open !== true && node.branches.some((branch, index) => branch.length === 0 && !(node.passThrough && index === 0))) {
        warning(ctx, `并联节点“${node.id || '无 ID'}”已闭合，但包含空支路；该支路按不通电处理。`, rungId, node.id)
      }
      return
    }
    outputCount += 1
    checkOutput(ctx, rungId, node)
  })
  if (outputCount === 0) {
    error(ctx, '多输出程序段至少要有一个输出元件。', rungId, rung.output.id)
  }
}

export function compile(program: Program): CompileResult {
  const ctx: Ctx = {
    program,
    errors: [],
    warnings: [],
    tags: new Map(program.tags.map((tag) => [normalizeReference(tag.name), tag])),
    timers: new Set(),
    counters: new Set(),
    drives: new Map(),
    guards: new Map(),
  }

  validateTagTable(ctx)
  collectInstances(ctx)
  validateIds(ctx)

  if (contentRungs(program).length === 0) {
    warning(ctx, '程序里还没有程序段，仿真不会执行任何逻辑。')
  }

  for (const rung of contentRungs(program)) {
    // 无条件的程序段是合法的常通能流，MOVE、TON 和 RESET 都可能需要每扫描执行。
    walkChain(rung.nodes, (node) => {
      if (node.type === 'contact') {
        checkContact(ctx, rung.id, node)
      } else if (node.type === 'output') {
        checkOutput(ctx, rung.id, node)
      } else if (node.open !== true && node.branches.some((branch, index) => branch.length === 0 && !(node.passThrough && index === 0))) {
        warning(ctx, `并联节点“${node.id || '无 ID'}”已闭合，但包含空支路；该支路按不通电处理。`, rung.id, node.id)
      }
    })
    if (rung.terminalOpen) {
      // 固定输出已作为普通线路元件参与校验。
    } else if (rung.output.kind === 'NETWORK') {
      checkNetwork(ctx, rung.id, rung)
    } else {
      checkOutput(ctx, rung.id, rung.output)
    }
  }

  return { errors: ctx.errors, warnings: ctx.warnings }
}
