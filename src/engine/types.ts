export type ProfileId = 'v14' | 'v21'

export type TagKind = 'BOOL' | 'INT'

export type ContactKind = 'NO' | 'NC' | 'P' | 'N' | 'CMP'

export type OutputKind = 'COIL' | 'SET' | 'RESET' | 'TON' | 'TOF' | 'TONR' | 'CTU' | 'MOVE' | 'ADD' | 'SUB' | 'SHL' | 'ROL' | 'PATTERN' | 'NETWORK' | 'R_TRIG'

export type CompareOp = '==' | '<>' | '>' | '>=' | '<' | '<='

export interface CompareSpec {
  op: CompareOp
  value: number
}

export interface TagDef {
  id: string
  name: string
  address: string
  kind: TagKind
  initial: boolean | number
  comment: string
  /** INT 字节的 BOOL 位别名，例如 ShiftByte=%MB6、Step1=%M6.0。 */
  bitOf?: string
  /**
   * 由“插入指令”顺手带出的变量，尚未被用户手动编辑。
   * 只有这类变量在引用清零后才会被自动回收；手写变量和导入工程的变量一律保留。
   */
  auto?: boolean
  /** 教学仿真的“首次扫描”标记：建运行时时为 TRUE，第一次扫描结束后清 FALSE。 */
  firstScan?: boolean
}

export interface ContactNode {
  type: 'contact'
  id: string
  kind: ContactKind
  tag: string
  compare?: CompareSpec
}

export interface ParallelNode {
  type: 'parallel'
  id: string
  branches: LadderNode[][]
  /**
   * 博途式「打开分支」还没闭合时的状态：第一条支路是主线，
   * 其余支路是草稿。此时不合并不折叠，仿真只走主线。
   */
  open?: boolean
  /** 打开草稿时自动新建的变量；取消这条分支且没人再引用时一并回收。 */
  autoTagId?: string
  /** 主线为空时保留贯通导线，其余支路仍可执行指令。 */
  passThrough?: boolean
}

export type LadderNode = ContactNode | ParallelNode | NetworkOutputNode

export interface OutputElement {
  id: string
  kind: OutputKind
  tag: string
  pt?: number
  pv?: number
  resetTag?: string
  qTag?: string
  valueTag?: string
  sourceTag?: string
  value?: number
  /** PATTERN 的输入脉冲、当前步号（可选）和灯字序列。 */
  pulseTag?: string
  stepTag?: string
  pattern?: number[]
}

/** 多输出网络里的一个输出节点，字段与普通程序段输出完全一致。 */
export interface NetworkOutputNode extends OutputElement {
  type: 'output'
}

export interface NetworkParallelNode {
  type: 'parallel'
  id: string
  branches: NetworkElement[][]
  open?: boolean
  autoTagId?: string
  passThrough?: boolean
}

export type NetworkElement = ContactNode | NetworkParallelNode | NetworkOutputNode

export interface Rung {
  id: string
  label: string
  nodes: LadderNode[]
  output: OutputElement
  /** 末尾输出已移到可编辑线路中，线路末端无需额外的固定输出。 */
  terminalOpen?: boolean
  /**
   * PPT 里一个程序段可以同时驱动多个输出。nodes 仍是母线后的串联前置条件，
   * network 保存随后的触点、并联和任意数量输出；普通单输出工程不写此字段。
   */
  network?: NetworkElement[]
}

export interface Program {
  schema: 1
  name: string
  profile: ProfileId
  tags: TagDef[]
  rungs: Rung[]
}

export type Severity = 'error' | 'warning'

export interface Problem {
  id: string
  severity: Severity
  message: string
  rungId?: string
  nodeId?: string
}

export interface CompileResult {
  errors: Problem[]
  warnings: Problem[]
}

export interface TimerState {
  et: number
  q: boolean
  prevIn: boolean
}

export interface CounterState {
  cv: number
  q: boolean
  prevIn: boolean
}

export interface Runtime {
  bools: Record<string, boolean>
  ints: Record<string, number>
  edges: Record<string, boolean>
  timers: Record<string, TimerState>
  counters: Record<string, CounterState>
  /** 通用序列功能盒保存下一拍索引和上一拍脉冲，不绑定具体实验。 */
  patterns: Record<string, { index: number; prevIn: boolean }>
  nodePower: Record<string, boolean>
  outputPower: Record<string, boolean>
  rungPower: Record<string, boolean>
  scanCount: number
  simTime: number
}

export interface Selection {
  rungId: string
  path: number[] | null
  /** 整个程序段被选中（点段标题）；与选中输出时的 path:null 区分。 */
  wholeRung?: boolean
  /** 选中线路时记录所属链路径与插入位；此时 path 仍为 null，表示没有选中元件。 */
  wire?: { chain: number[]; index: number } | null
  /** Ctrl/Shift 多选的全部元件路径；path 仍指向主选中对象。 */
  paths?: number[][] | null
}
