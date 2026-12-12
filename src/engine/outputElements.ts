import type { NetworkElement, OutputElement, Program } from './types'

/** 所有可执行输出，包括支路中的指令和只读多输出网络。 */
export function outputElements(program: Program): OutputElement[] {
  const outputs: OutputElement[] = []
  const walk = (nodes: NetworkElement[]) => {
    for (const node of nodes) {
      if (node.type === 'output') outputs.push(node)
      else if (node.type === 'parallel') node.branches.forEach(walk)
    }
  }
  for (const rung of program.rungs) {
    walk(rung.nodes)
    walk(rung.network ?? [])
    if (!rung.terminalOpen && rung.output.kind !== 'NETWORK') outputs.push(rung.output)
  }
  return outputs
}
