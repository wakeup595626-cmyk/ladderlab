/**
 * 命令行转换器和网页端必须给出同一个结果。
 *
 * 这里直接以子进程跑 scripts/tia-lad-to-ladderlab.mjs，钉住四件事：
 * 真实 Openness 导出能转换、严格模式不写半份文件、--allow-partial 只写可转换段、
 * .ap21 工程包不会被当成块 XML 硬啃。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./tia-lad-to-ladderlab.mjs', import.meta.url))
const fixture = (name) => fileURLToPath(new URL(`../tests/fixtures/tia/${name}`, import.meta.url))
const block = fixture('MotorCtrlB.xml')
const mixedBlock = fixture('MotorCtrlMixed.xml')
const tags = fixture('Tags.xml')

function workDir() {
  return mkdtempSync(join(tmpdir(), 'ladderlab-tia-cli-'))
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

describe('TIA Openness 命令行转换器', () => {
  it('真实 V21 块 + 标签表转换成两段工程', () => {
    const out = join(workDir(), 'MotorCtrlB.ladderlab.json')
    const result = run(['--block', block, '--tags', tags, '--out', out])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('程序段：2 / 2（跳过 0 段）')
    expect(result.stdout).toContain('变量：4')

    const program = JSON.parse(readFileSync(out, 'utf8'))
    expect(program.name).toBe('MotorCtrlB')
    expect(program.rungs).toHaveLength(2)
    expect(program.tags.map((tag) => tag.address)).toEqual(['%I0.0', '%I0.1', '%Q0.0', '%Q0.1'])

    const [first, second] = program.rungs
    expect(first.nodes[0]).toMatchObject({ type: 'contact', kind: 'NC', tag: 'StopBtn' })
    expect(first.nodes[1]).toMatchObject({ type: 'parallel' })
    expect(first.nodes[1].branches.map((branch) => branch[0].tag)).toEqual(['StartBtn', 'Motor'])
    expect(first.output).toMatchObject({ kind: 'COIL', tag: 'Motor' })
    expect(second.output).toMatchObject({ kind: 'COIL', tag: 'Lamp' })
  })

  it('严格模式下有不支持的段就整份失败，不留半份文件', () => {
    const out = join(workDir(), 'strict.ladderlab.json')
    const result = run(['--block', mixedBlock, '--tags', tags, '--out', out])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('定时器')
    expect(result.stderr).toContain('--allow-partial')
    expect(existsSync(out)).toBe(false)
  })

  it('--allow-partial 只写可转换的两段，并在 stderr 说明跳过了哪段', () => {
    const out = join(workDir(), 'partial.ladderlab.json')
    const result = run(['--block', mixedBlock, '--tags', tags, '--out', out, '--allow-partial'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('程序段：2 / 3（跳过 1 段）')
    expect(result.stderr).toContain('跳过程序段 3')

    const program = JSON.parse(readFileSync(out, 'utf8'))
    expect(program.name).toBe('MotorCtrlMixed')
    expect(program.rungs).toHaveLength(2)
    expect(program.rungs.map((rung) => rung.output.tag)).toEqual(['Motor', 'Lamp'])
  })

  it('把 .ap21 工程包当块 XML 传进来时直接拒绝，不生成输出', () => {
    const dir = workDir()
    const fakeProject = join(dir, 'Demo.ap21')
    const out = join(dir, 'ap21.ladderlab.json')
    writeFileSync(fakeProject, 'not-a-block-xml', 'utf8')

    const result = run(['--block', fakeProject, '--tags', tags, '--out', out])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('TIA 工程文件（.ap21）')
    expect(existsSync(out)).toBe(false)
  })

  it('--help 打印用法并说明只接受 Openness 导出物', () => {
    const result = run(['--help'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('--allow-partial')
    expect(result.stdout).toContain('不能读取 .ap21/.zap21 工程包')
  })
})
