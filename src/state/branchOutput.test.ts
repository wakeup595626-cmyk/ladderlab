import { describe, expect, it } from 'vitest'
import { compile } from '../engine/compile'
import { createRuntime, step, writeRuntimeValue } from '../engine/simulate'
import type { Program } from '../engine/types'
import { parseProgramText, serializeProgram } from '../lib/io'
import { commitInlineOperand, inlineEditTarget } from '../lib/operandCommit'
import { cloneNodesForPaste, closeOpenBranchAt, duplicateRung, insertNodeAt, insertOutputAt, makeNetworkEditable, openBranchAtSlot, updateContact, updateOutputAt, nextInstanceName } from './programOps'

function source(): Program {
  return {
    schema: 1, name: 'branch output', profile: 'v21',
    tags: [
      { id: 'a', name: 'A', address: '%I0.0', kind: 'BOOL', initial: false, comment: '' },
      { id: 'b', name: 'B', address: '%I0.1', kind: 'BOOL', initial: false, comment: '' },
      { id: 'q', name: 'Q', address: '%Q0.0', kind: 'BOOL', initial: false, comment: '' },
      { id: 'n', name: 'N', address: '%MW10', kind: 'INT', initial: 0, comment: '' },
    ],
    rungs: [{ id: 'r', label: 'r', nodes: [{ type: 'parallel', id: 'p', branches: [
      [{ type: 'contact', id: 'ca', kind: 'NO', tag: 'A' }],
      [{ type: 'contact', id: 'cb', kind: 'NO', tag: 'B' }],
    ] }], output: { id: 'qout', kind: 'COIL', tag: 'Q' } }],
  }
}

describe('支路中输出指令', () => {
  it('可插入并编辑 MOVE，保存导入后按支路条件执行并继续传递能流', () => {
    const inserted = insertOutputAt(source(), 'r', { chain: [0, 0], index: 1 }, 'MOVE')
    expect(inserted).not.toBeNull()
    const edited = updateOutputAt(inserted!.program, 'r', [0, 0, 1], { tag: 'N', value: 7 })
    const loaded = parseProgramText(serializeProgram(edited))
    expect(compile(loaded).errors).toEqual([])
    const idle = step(loaded, createRuntime(loaded), 10)
    expect(idle.ints.N).toBe(0)
    expect(idle.bools.Q).toBe(false)
    const active = step(loaded, writeRuntimeValue(loaded, idle, 'A', true), 10)
    expect(active.ints.N).toBe(7)
    expect(active.bools.Q).toBe(true)
    const bypass = step(loaded, writeRuntimeValue(loaded, writeRuntimeValue(loaded, active, 'A', false), 'B', true), 10)
    expect(bypass.bools.Q).toBe(true)
    expect(bypass.ints.N).toBe(7)
  })

  it('插入多个定时器时为每个实例分配不同名称', () => {
    const first = insertOutputAt(source(), 'r', { chain: [0, 0], index: 1 }, 'TON')!
    const second = insertOutputAt(first.program, 'r', { chain: [0, 1], index: 1 }, 'TON')!
    expect(nextInstanceName(second.program, 'T')).toBe('T3')
    expect(compile(second.program).errors).toEqual([])
  })

  it('复制含定时器的支路和程序段时重新命名实例及其内部引用', () => {
    const inserted = insertOutputAt(source(), 'r', { chain: [0, 0], index: 1 }, 'TON')!
    const withReference = insertNodeAt(inserted.program, 'r', { chain: [0, 0], index: 2 }, {
      type: 'contact', id: 'timer-ref', kind: 'NO', tag: 'T1.Q',
    })
    const root = withReference.rungs[0].nodes[0]
    if (root.type !== 'parallel') throw new Error('expected parallel')
    const fragment = cloneNodesForPaste(root.branches[0].slice(1), withReference)
    expect(fragment[0]).toMatchObject({ type: 'output', tag: 'T2' })
    expect(fragment[1]).toMatchObject({ type: 'contact', tag: 'T2.Q' })
    const duplicated = duplicateRung(withReference, 'r')
    const copied = duplicated.rungs[1].nodes[0]
    if (copied.type !== 'parallel') throw new Error('expected parallel')
    expect(copied.branches[0][1]).toMatchObject({ type: 'output', tag: 'T2' })
    expect(copied.branches[0][2]).toMatchObject({ type: 'contact', tag: 'T2.Q' })
    expect(compile(duplicated).errors).toEqual([])
  })

  it.each(['COIL', 'SET', 'RESET', 'TON', 'TOF', 'TONR', 'CTU', 'MOVE', 'ADD', 'SUB', 'SHL', 'ROL', 'PATTERN', 'R_TRIG'] as const)(
    '%s 可放在分支内并保存导入', (kind) => {
      const inserted = insertOutputAt(source(), 'r', { chain: [0, 0], index: 1 }, kind)
      expect(inserted).not.toBeNull()
      const loaded = parseProgramText(serializeProgram(inserted!.program))
      expect(compile(loaded).errors).toEqual([])
    },
  )

  it.each(['COIL', 'SET', 'RESET', 'TON', 'TOF', 'TONR', 'CTU', 'MOVE', 'ADD', 'SUB', 'SHL', 'ROL', 'PATTERN', 'R_TRIG'] as const)(
    '%s 放入线路后的多次扫描结果与段末执行一致', (kind) => {
      const made = insertOutputAt(source(), 'r', { chain: [0, 0], index: 1 }, kind)!.program
      const group = made.rungs[0].nodes[0]
      if (group.type !== 'parallel') throw new Error('expected parallel')
      const node = group.branches[0][1]
      if (node.type !== 'output') throw new Error('expected output')
      const { type: _type, ...output } = node
      const contact = group.branches[0][0]
      const reference: Program = { ...made, rungs: [{ ...made.rungs[0], nodes: [contact], output }] }
      const inline: Program = { ...made, rungs: [{ ...made.rungs[0], nodes: [contact, node], terminalOpen: true,
        output: { id: 'empty', kind: 'COIL', tag: '' } }] }
      let left = createRuntime(reference)
      let right = createRuntime(inline)
      for (const power of [false, true, true, false, true]) {
        left = step(reference, writeRuntimeValue(reference, left, 'A', power), 1000)
        right = step(inline, writeRuntimeValue(inline, right, 'A', power), 1000)
        expect(right.bools).toEqual(left.bools)
        expect(right.ints).toEqual(left.ints)
        expect(right.timers).toEqual(left.timers)
        expect(right.counters).toEqual(left.counters)
        expect(right.patterns).toEqual(left.patterns)
      }
    },
  )

  it('支路指令操作数可就地修改，不影响程序段末尾输出', () => {
    const inserted = insertOutputAt(source(), 'r', { chain: [0, 0], index: 1 }, 'MOVE')!
    const target = inlineEditTarget(inserted.program, { rungId: 'r', path: [0, 0, 1] })
    expect(target).toEqual({ kind: 'output', path: [0, 0, 1] })
    const changed = commitInlineOperand(inserted.program, 'r', target!, 'NewCount')
    expect(changed.ok).toBe(true)
    if (!changed.ok) return
    const split = changed.program.rungs[0].nodes[0]
    if (split.type !== 'parallel') throw new Error('expected parallel')
    expect(split.branches[0][1]).toMatchObject({ kind: 'MOVE', tag: 'NewCount' })
    expect(changed.program.rungs[0].output).toMatchObject({ kind: 'COIL', tag: 'Q' })
  })

  it('末尾分支回接到空主线后，直通主线并按条件执行支路中的 MOVE', () => {
    const opened = openBranchAtSlot(source(), 'r', { chain: [], index: 1 })!
    const condition = updateContact(opened.program, 'r', [1, 1, 0], { tag: 'A' })
    const inserted = insertOutputAt(condition, 'r', { chain: [1, 1], index: 1 }, 'MOVE')!
    const edited = updateOutputAt(inserted.program, 'r', [1, 1, 1], { tag: 'N', value: 9 })
    const closed = closeOpenBranchAt(edited, 'r', [1], 0)!
    const loaded = parseProgramText(serializeProgram(closed))
    const split = loaded.rungs[0].nodes[1]
    expect(split).toMatchObject({ type: 'parallel', passThrough: true })
    expect(compile(loaded).errors).toEqual([])
    const active = step(loaded, writeRuntimeValue(loaded, createRuntime(loaded), 'A', true), 10)
    expect(active.ints.N).toBe(9)
    expect(active.bools.Q).toBe(true)
  })

  it('固定输出之后也能打开分支，保存导入后原输出继续运行', () => {
    const opened = openBranchAtSlot(source(), 'r', { chain: [], index: 2 })!
    expect(opened).not.toBeNull()
    const condition = updateContact(opened.program, 'r', [2, 1, 0], { tag: 'A' })
    const inserted = insertOutputAt(condition, 'r', { chain: [2, 1], index: 1 }, 'MOVE')!
    const edited = updateOutputAt(inserted.program, 'r', [2, 1, 1], { tag: 'N', value: 11 })
    const closed = closeOpenBranchAt(edited, 'r', [2], 0)!
    const loaded = parseProgramText(serializeProgram(closed))
    expect(loaded.rungs[0].terminalOpen).toBe(true)
    expect(compile(loaded).errors).toEqual([])
    const active = step(loaded, writeRuntimeValue(loaded, createRuntime(loaded), 'A', true), 10)
    expect(active.bools.Q).toBe(true)
    expect(active.ints.N).toBe(11)
  })

  it('嵌套直通分支保留自身主线和支路动作', () => {
    const original = source()
    original.rungs[0].nodes = [{ type: 'parallel', id: 'outer', branches: [
      [{ type: 'parallel', id: 'inner', passThrough: true, branches: [
        [],
        [{ type: 'contact', id: 'ca', kind: 'NO', tag: 'A' }, { type: 'output', id: 'move', kind: 'MOVE', tag: 'N', value: 6 }],
      ] }],
      [{ type: 'contact', id: 'cb', kind: 'NO', tag: 'B' }],
    ] }]
    const loaded = parseProgramText(serializeProgram(original))
    expect(compile(loaded).errors).toEqual([])
    const idle = step(loaded, createRuntime(loaded), 10)
    expect(idle.bools.Q).toBe(true)
    expect(idle.ints.N).toBe(0)
    const active = step(loaded, writeRuntimeValue(loaded, idle, 'A', true), 10)
    expect(active.bools.Q).toBe(true)
    expect(active.ints.N).toBe(6)
  })

  it('输出后的触点不能用于错误地证明输出互斥', () => {
    const program = source()
    program.rungs = [
      { id: 'first', label: 'first', nodes: [
        { type: 'contact', id: 'a1', kind: 'NO', tag: 'A' },
        { type: 'output', id: 'q1', kind: 'COIL', tag: 'Q' },
        { type: 'contact', id: 'a2', kind: 'NC', tag: 'A' },
      ], terminalOpen: true, output: { id: 'empty', kind: 'COIL', tag: '' } },
      { id: 'second', label: 'second', nodes: [{ type: 'contact', id: 'a3', kind: 'NO', tag: 'A' }],
        output: { id: 'q2', kind: 'COIL', tag: 'Q' } },
    ]
    expect(compile(program).warnings.some((warning) => warning.message.includes('多个线圈驱动'))).toBe(true)
  })

  it('旧多输出网络转换后保留元件、各支路执行结果和可编辑插入点', () => {
    const original = source()
    original.rungs[0].nodes = [{ type: 'contact', id: 'ca', kind: 'NO', tag: 'A' }]
    original.rungs[0].output = { id: 'network', kind: 'NETWORK', tag: '' }
    original.rungs[0].network = [{ type: 'parallel', id: 'net-p', branches: [
      [{ type: 'output', id: 'move', kind: 'MOVE', tag: 'N', value: 5 }],
      [{ type: 'contact', id: 'cb', kind: 'NO', tag: 'B' }, { type: 'output', id: 'coil', kind: 'COIL', tag: 'Q' }],
    ] }]
    const editable = makeNetworkEditable(original, 'r')
    expect(editable.rungs[0].network).toBeUndefined()
    expect(editable.rungs[0].terminalOpen).toBe(true)
    const loaded = parseProgramText(serializeProgram(editable))
    expect(compile(loaded).errors).toEqual([])
    for (const a of [false, true]) for (const b of [false, true]) {
      const prior = writeRuntimeValue(original, writeRuntimeValue(original, createRuntime(original), 'A', a), 'B', b)
      const before = step(original, prior, 10)
      const after = step(loaded, prior, 10)
      expect(after.ints.N).toBe(before.ints.N)
      expect(after.bools.Q).toBe(before.bools.Q)
    }
    expect(insertOutputAt(loaded, 'r', { chain: [1, 1], index: 1 }, 'ADD')).not.toBeNull()
  })
})
