import { useRef, useState } from 'react'
import type { DragEvent } from 'react'
import { contentRungs } from '../engine/rungInvariant'
import type { LadderNode, Program } from '../engine/types'
import {
  createLatestRequestGate,
  MAX_IMPORT_BYTES,
  parseProgramStructure,
  parseProgramStructureText,
} from '../lib/io'
import type { ProgramIssue } from '../lib/io'
import { convertTiaLadBlock, TiaImportError } from '../lib/tiaLadXml'
import type { SkippedNetwork } from '../lib/tiaLadXml'
import { detectPrintSourceKind, TIA_PRINT_LIMITS } from '../lib/tiaPrintDoc'
import { readTiaPrintArchive, TiaPrintArchiveError } from '../lib/tiaPrintImages'
import { readTiaImportArchive, TiaZipError } from '../lib/tiaProjectZip'
import { useModalFocus } from '../lib/useModalFocus'
import { usePresence } from '../lib/usePresence'
import { CloseIcon, ImportIcon } from './Icons'
import './ProjectImportDialog.css'

interface ProjectImportDialogProps {
  open: boolean
  onClose: () => void
  onImport: (program: Program) => void
  /** 博图打印稿（PDF / 图片 / 含图片的 ZIP）不解析成梯形图，交给原样查看器。 */
  onOpenPrint: (file: File) => void
}

interface TiaPreviewInfo {
  blockName: string
  totalNetworks: number
  skipped: SkippedNetwork[]
  warnings: string[]
  tagTableCount: number
}

interface ImportPreview {
  program: Program
  issues: ProgramIssue[]
  source: string
  size: number | null
  tia: TiaPreviewInfo | null
}

/** 严格模式失败时保留原始输入，用户确认后才用部分导出入口重试。 */
interface PartialOfferView {
  message: string
  details: string[]
  convertibleRungs: number
  totalNetworks: number
  skipped: SkippedNetwork[]
  warnings: string[]
  blockXml: string
  tagXmls: string[]
  source: string
  size: number | null
}

const TIA_PROJECT_EXTENSIONS = ['.ap21', '.ap20', '.ap19', '.zap21', '.zap20', '.zap19']

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(bytes < 1024 * 100 ? 1 : 0)} KB`
}

function countNodes(nodes: LadderNode[]): number {
  return nodes.reduce((total, node) => (
    total + 1 + (node.type === 'parallel' ? node.branches.reduce((sum, branch) => sum + countNodes(branch), 0) : 0)
  ), 0)
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index).toLowerCase()
}

export default function ProjectImportDialog({ open, onClose, onImport, onOpenPrint }: ProjectImportDialogProps) {
  const { present, closing } = usePresence(open, 180)
  if (!present) return null
  return (
    <ProjectImportDialogContent
      open={open}
      closing={closing}
      onClose={onClose}
      onImport={onImport}
      onOpenPrint={onOpenPrint}
    />
  )
}

interface ProjectImportDialogContentProps extends Omit<ProjectImportDialogProps, 'open'> {
  open: boolean
  closing: boolean
}

function ProjectImportDialogContent({
  open,
  closing,
  onClose,
  onImport,
  onOpenPrint,
}: ProjectImportDialogContentProps) {
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [partialOffer, setPartialOffer] = useState<PartialOfferView | null>(null)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pastedText, setPastedText] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const firstButtonRef = useRef<HTMLButtonElement>(null)
  // 内容组件只在 present 时挂载，effect 首次运行时容器已经存在。
  const dialogRef = useModalFocus<HTMLElement>(open, onClose, firstButtonRef)
  const requestGate = useRef(createLatestRequestGate()).current

  const resetFailure = () => {
    setPartialOffer(null)
  }

  const inspectText = (text: string, source: string, size: number | null, requestId = requestGate.begin()) => {
    if (!requestGate.isCurrent(requestId)) return false
    try {
      const parsed = parseProgramStructureText(text)
      if (!requestGate.isCurrent(requestId)) return false
      setPreview({ program: parsed.program, issues: parsed.issues, source, size, tia: null })
      setError('')
      resetFailure()
      return true
    } catch (reason) {
      if (!requestGate.isCurrent(requestId)) return false
      setPreview(null)
      resetFailure()
      setError(reason instanceof Error ? reason.message : '工程文件无法读取')
      return false
    }
  }

  const inspectTia = (
    blockXml: string,
    tagXmls: string[],
    source: string,
    size: number | null,
    requestId: number,
    allowPartial: boolean,
  ) => {
    try {
      const conversion = convertTiaLadBlock({ blockXml, tagXmls, allowPartial })
      if (!requestGate.isCurrent(requestId)) return
      const parsed = parseProgramStructure(conversion.program)
      if (!requestGate.isCurrent(requestId)) return
      setPreview({
        program: parsed.program,
        issues: parsed.issues,
        source,
        size,
        tia: {
          blockName: conversion.blockName,
          totalNetworks: conversion.totalNetworks,
          skipped: conversion.skipped,
          warnings: conversion.warnings,
          tagTableCount: tagXmls.length,
        },
      })
      setError('')
      resetFailure()
    } catch (reason) {
      if (!requestGate.isCurrent(requestId)) return
      setPreview(null)
      if (reason instanceof TiaImportError && !allowPartial && reason.partial) {
        const partial = reason.partial
        setPartialOffer({
          message: reason.message,
          details: reason.details,
          convertibleRungs: partial.program.rungs.length,
          totalNetworks: partial.totalNetworks,
          skipped: partial.skipped,
          warnings: partial.warnings,
          blockXml,
          tagXmls,
          source,
          size,
        })
        setError('')
        return
      }
      resetFailure()
      setError(formatTiaError(reason))
    }
  }

  const inspectFile = async (file: File | undefined) => {
    if (!file) return
    const requestId = requestGate.begin()
    try {
      const extension = extensionOf(file.name)
      const printKind = detectPrintSourceKind(file.name)
      if (printKind === 'pdf' || printKind === 'images') {
        if (file.size > TIA_PRINT_LIMITS.bytes) {
          throw new Error(
            `打印稿超过 ${Math.round(TIA_PRINT_LIMITS.bytes / (1024 * 1024))} MB 上限，请分块打印后再导入`,
          )
        }
        // PDF / 截图不转成梯形图，直接进「博图打印稿」查看器原样显示。
        onOpenPrint(file)
        onClose()
        return
      }
      const sizeLimit = extension === '.zip' ? TIA_PRINT_LIMITS.bytes : MAX_IMPORT_BYTES
      if (file.size > sizeLimit) {
        throw new Error(`文件超过 ${Math.round(sizeLimit / (1024 * 1024))} MB 上限，请精简后再导入`)
      }
      if (TIA_PROJECT_EXTENSIONS.includes(extension)) {
        throw new Error(
          '这是 TIA 工程文件（.ap21/.zap21），LadderLab 不能直接读取整个 TIA 工程。'
          + '想要和博图里一模一样的画面：在博图里选中 LAD 块 → 打印 → 存成 PDF，再导入这个 PDF。'
          + '想要在网页里继续编辑梯形图：用 Openness 导出块 XML 和 PLC 标签表 XML，打成 ZIP 后导入。',
        )
      }
      if (extension === '.xml' || extension === '.scl' || extension === '.s7dcl') {
        throw new Error(
          '请把 Openness 导出的块 XML 和标签表 XML 一起打成 ZIP 再导入，这样变量地址和数据类型才能一起核对。',
        )
      }
      if (extension === '.zip') {
        const bytes = new Uint8Array(await file.arrayBuffer())
        if (!requestGate.isCurrent(requestId)) return
        let bundle: ReturnType<typeof readTiaImportArchive> | null = null
        let opennessFailure: unknown = null
        try {
          bundle = readTiaImportArchive(bytes, file.name)
        } catch (reason) {
          opennessFailure = reason
        }
        if (!bundle) {
          // 不是 Openness 导出包，再看它是不是博图打印稿（整份 PDF 或一批截图）。
          try {
            readTiaPrintArchive(bytes, file.name)
          } catch {
            throw opennessFailure
          }
          onOpenPrint(file)
          onClose()
          return
        }
        if (!requestGate.isCurrent(requestId)) return
        if (bundle.kind === 'ladderlab') {
          inspectText(bundle.json.text, `${file.name} · ${bundle.json.path}`, file.size, requestId)
          return
        }
        inspectTia(
          bundle.block.text,
          bundle.tagTables.map((table) => table.text),
          `${file.name} · ${bundle.block.path}`,
          file.size,
          requestId,
          false,
        )
        return
      }
      const text = await file.text()
      if (!requestGate.isCurrent(requestId)) return
      inspectText(text, file.name, file.size, requestId)
    } catch (reason) {
      if (!requestGate.isCurrent(requestId)) return
      setPreview(null)
      resetFailure()
      setError(formatTiaError(reason))
    } finally {
      if (requestGate.isCurrent(requestId) && fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const acceptPartial = () => {
    if (!partialOffer) return
    inspectTia(
      partialOffer.blockXml,
      partialOffer.tagXmls,
      partialOffer.source,
      partialOffer.size,
      requestGate.begin(),
      true,
    )
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragging(false)
    void inspectFile(event.dataTransfer.files[0])
  }

  const elementCount = preview
    ? contentRungs(preview.program).reduce((total, rung) => total + countNodes(rung.nodes) + 1, 0)
    : 0

  return (
    <div
      className={`project-import-backdrop${closing ? ' is-closing' : ''}`}
      data-state={closing ? 'closing' : 'open'}
      role="presentation"
      onPointerDown={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        onClose()
      }}
    >
      <section
        ref={dialogRef}
        className="project-import-dialog"
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        inert={closing}
        aria-labelledby="project-import-title"
        tabIndex={-1}
      >
        <div className="project-import-head">
          <div>
            <h2 id="project-import-title">导入工程</h2>
            <p>可导入博图打印的梯形图 PDF、截图、LadderLab 工程，以及 Openness 导出的梯形图 ZIP。</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭导入工程">
            <CloseIcon size={18} />
          </button>
        </div>

        {!preview && (
          <>
            <div
              className={`project-import-drop${dragging ? ' is-dragging' : ''}`}
              onDragEnter={(event) => {
                event.preventDefault()
                setDragging(true)
              }}
              onDragOver={(event) => event.preventDefault()}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
              }}
              onDrop={handleDrop}
            >
              <span className="project-import-icon" aria-hidden="true"><ImportIcon size={24} /></span>
              <strong>拖入工程文件或打印稿</strong>
              <span>支持 `.pdf`、`.png`、`.jpg`、`.jpeg`、`.webp`、`.zip`，以及 `.ladderlab.json` 工程文件</span>
              <button ref={firstButtonRef} type="button" className="project-import-file" onClick={() => fileInputRef.current?.click()}>
                选择文件
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.ladderlab.json,.zip,.pdf,.png,.jpg,.jpeg,.webp,application/json,application/zip,application/pdf,image/png,image/jpeg,image/webp"
                hidden
                onChange={(event) => void inspectFile(event.target.files?.[0])}
              />
            </div>

            <div className="project-import-paths">
              <div className="project-import-path">
                <strong>要跟博图里一模一样</strong>
                <span>
                  博图里右键 LAD 块 → 打印 → 存成 PDF，导入这个 PDF。
                  网页原样显示博图的画面，可导出 2×/3×/4× PNG。
                </span>
              </div>
              <div className="project-import-path">
                <strong>要能继续编辑梯形图</strong>
                <span>
                  用 Openness 导出块 XML + 变量表 XML，打成 ZIP。
                  定时器、比较、MOVE 等复杂指令导入前会提示跳过。
                </span>
              </div>
            </div>

            <p className="project-import-hint">
              打印稿按文档版式原样显示，不在网页里编辑；要改逻辑请回博图改完重新打印。
              不能直接导入 `.ap21` 工程包，也不会生成能下载回 TIA 的工程。
            </p>

            <details
              className="project-import-paste"
              open={pasteOpen}
              onToggle={(event) => setPasteOpen(event.currentTarget.open)}
            >
              <summary>没有文件？直接粘贴工程 JSON</summary>
              <textarea
                value={pastedText}
                onChange={(event) => setPastedText(event.target.value)}
                placeholder={'把完整的工程 JSON 粘贴到这里'}
                spellCheck={false}
                aria-label="工程 JSON 内容"
              />
              <button
                type="button"
                className="project-import-check"
                disabled={!pastedText.trim()}
                onClick={() => inspectText(pastedText, '粘贴的工程内容', null)}
              >
                检查内容
              </button>
            </details>
          </>
        )}

        {preview && (
          <div className="project-import-preview">
            <div className="project-import-source">
              <ImportIcon size={17} />
              <span>{preview.source}</span>
              {preview.size !== null && <small>{formatBytes(preview.size)}</small>}
            </div>
            <div className="project-import-summary">
              <span>准备导入</span>
              <strong>{preview.program.name}</strong>
              <small>
                {preview.tia ? `TIA Openness · 块 ${preview.tia.blockName}` : 'LadderLab 工程文件'}
                {' · '}
                {preview.program.profile.toUpperCase()} 指令档案
              </small>
            </div>
            <dl className="project-import-metrics">
              <div><dt>程序段</dt><dd>{contentRungs(preview.program).length}</dd></div>
              <div><dt>变量</dt><dd>{preview.program.tags.length}</dd></div>
              <div><dt>元件</dt><dd>{elementCount}</dd></div>
              {preview.tia && <div><dt>标签表</dt><dd>{preview.tia.tagTableCount}</dd></div>}
            </dl>
            {preview.tia && (
              <p className="project-import-meta">
                TIA 原始程序段 {preview.tia.totalNetworks} 段，已跳过 {preview.tia.skipped.length} 段。
              </p>
            )}
            {preview.tia && preview.tia.skipped.length > 0 && (
              <div className="project-import-issues" role="status">
                <strong>已跳过 {preview.tia.skipped.length} 段无法还原的程序段</strong>
                <span>跳过的段不会出现在导入结果里，请在 TIA 里核对这些段。</span>
                <details>
                  <summary>查看跳过原因</summary>
                  <ul>
                    {preview.tia.skipped.map((item) => (
                      <li key={`skip-${item.number}`}>程序段 {item.number}：{item.reason}</li>
                    ))}
                  </ul>
                </details>
              </div>
            )}
            {preview.tia && preview.tia.warnings.length > 0 && (
              <div className="project-import-issues" role="status">
                <strong>{preview.tia.warnings.length} 条转换提示</strong>
                <span>占位变量和未做自检的程序段会在变量表里标出。</span>
                <details>
                  <summary>查看全部提示</summary>
                  <ul>
                    {preview.tia.warnings.map((warning, index) => (
                      <li key={`warning-${index}`}>{warning}</li>
                    ))}
                  </ul>
                </details>
              </div>
            )}
            <p className="project-import-note">导入会替换当前工程，并保留在撤销历史中。</p>
            {preview.issues.length > 0 && (
              <div className="project-import-issues" role="status">
                <strong>{preview.issues.length} 处变量问题待修正</strong>
                <span>工程可以先打开，变量表会标出需要补地址或改引用的位置。</span>
                <details>
                  <summary>查看全部问题</summary>
                  <ul>
                    {preview.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}
                  </ul>
                </details>
              </div>
            )}
            <div className="project-import-actions">
              <button type="button" className="project-import-back" onClick={() => setPreview(null)}>重新选择</button>
              <button type="button" className="project-import-confirm" onClick={() => onImport(preview.program)}>
                {preview.issues.length > 0 ? '仍然导入并打开' : '导入并打开'}
              </button>
            </div>
          </div>
        )}

        {partialOffer && !preview && (
          <div className="project-import-partial" role="alert">
            <strong>{partialOffer.message}</strong>
            <p>
              TIA 原始 {partialOffer.totalNetworks} 段，可转换 {partialOffer.convertibleRungs} 段。
              导入后缺失的程序段不会自动补回。
            </p>
            <details>
              <summary>查看无法转换的程序段</summary>
              <ul>
                {(partialOffer.details.length > 0
                  ? partialOffer.details
                  : partialOffer.skipped.map((item) => `程序段 ${item.number}：${item.reason}`)
                ).map((detail, index) => <li key={`partial-${index}`}>{detail}</li>)}
              </ul>
            </details>
            <div className="project-import-actions">
              <button type="button" className="project-import-back" onClick={resetFailure}>取消</button>
              <button type="button" className="project-import-confirm" onClick={acceptPartial}>
                仍然导入可转换的 {partialOffer.convertibleRungs} 段
              </button>
            </div>
          </div>
        )}

        {error && <p className="project-import-error" role="alert">{error}</p>}
      </section>
    </div>
  )
}

function formatTiaError(reason: unknown): string {
  if (reason instanceof TiaZipError) return reason.message
  if (reason instanceof TiaPrintArchiveError) return reason.message
  if (reason instanceof TiaImportError) {
    if (reason.details.length === 0) return reason.message
    return `${reason.message}\n${reason.details.join('\n')}`
  }
  return reason instanceof Error ? reason.message : '工程文件无法读取'
}
