import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { downloadBlob } from '../lib/io'
import {
  assertPrintPageCount,
  blockDisplayName,
  groupPrintPages,
  labelPrintPages,
  printPageFileName,
  printStamp,
  sanitizeFilePart,
  type TiaPrintPageLabel,
} from '../lib/tiaPrintDoc'
import {
  readTiaPrintArchive,
  readTiaPrintImage,
  TiaPrintArchiveError,
  type TiaPrintImage,
} from '../lib/tiaPrintImages'
import { useModalFocus } from '../lib/useModalFocus'
import { usePresence } from '../lib/usePresence'
import { CloseIcon } from './Icons'
import './TiaPrintViewer.css'

export interface TiaPrintViewerProps {
  open: boolean
  file: File | null
  onClose: () => void
}

interface LoadedImage extends TiaPrintImage {
  url: string
  extension: 'png' | 'jpg' | 'webp'
}

type PrintPhase = 'loading' | 'ready' | 'error'
type ZoomChoice = 'fit' | '100' | '150' | '200'

interface ExportProgress {
  current: number
  total: number
}

/** A4 在 96dpi 下约 794px 宽；100% / 150% / 200% 以它为基准。 */
const A4_WIDTH_AT_96_DPI = 794
/**
 * 全部页面打包时的像素预算。单页 4× A4 约 800 万像素，
 * 320 MP 能装下几十页，又不会让浏览器因为一批位图直接崩溃。
 */
const MAX_ARCHIVE_PIXELS = 320_000_000
const MAX_CANVAS_EDGE = 12_000

let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null

/**
 * PDF.js 只在真正打开打印稿时加载；worker 用 Vite 的 `?url` 产物，
 * 部署到 GitHub Pages 的子路径下也能找到。
 */
function loadPdfjs(): Promise<typeof import('pdfjs-dist')> {
  pdfjsPromise ??= (async () => {
    const pdfjs = await import('pdfjs-dist')
    const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default
    return pdfjs
  })().catch((error) => {
    pdfjsPromise = null
    throw error
  })
  return pdfjsPromise
}

function projectNameFromFile(name: string): string {
  const base = name.replace(/\.[^.]+$/, '').trim()
  const cleaned = base
    .replace(/[-_ ](?:print|printout|打印稿?|PDF)$/i, '')
    .trim()
  return cleaned || '博图打印稿'
}

function extensionForMime(type: string): 'png' | 'jpg' | 'webp' {
  if (type === 'image/jpeg') return 'jpg'
  if (type === 'image/webp') return 'webp'
  return 'png'
}

function toLoadedImage(image: TiaPrintImage, urls: string[]): LoadedImage {
  const url = URL.createObjectURL(new Blob([new Uint8Array(image.bytes)], { type: image.type }))
  urls.push(url)
  return { ...image, url, extension: extensionForMime(image.type) }
}

function imageDisplayName(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? path : path.slice(index + 1)
}

function describeError(reason: unknown): string {
  if (reason instanceof TiaPrintArchiveError) return reason.message
  if (reason instanceof Error) {
    if (reason.name === 'PasswordException') {
      return '这份 PDF 有密码保护，请先在博图里打印一份不加密的 PDF。'
    }
    if (reason.name === 'InvalidPDFException') {
      return '这份 PDF 已损坏，或不是有效的 PDF 文件。请在博图里重新打印。'
    }
    return reason.message || '打印稿读取失败。'
  }
  return '打印稿读取失败。'
}

function formatNetworks(numbers: readonly number[], term = '程序段'): string {
  if (numbers.length === 0) return `${term}号未标出`
  const sorted = [...new Set(numbers)].sort((a, b) => a - b)
  const parts: string[] = []
  let start = sorted[0]
  let previous = start
  for (const value of sorted.slice(1)) {
    if (value === previous + 1) {
      previous = value
      continue
    }
    parts.push(start === previous ? String(start) : `${start}–${previous}`)
    start = value
    previous = value
  }
  parts.push(start === previous ? String(start) : `${start}–${previous}`)
  const shown = parts.slice(0, 4).join('、')
  return `${term} ${shown}${parts.length > 4 ? '…' : ''}`
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0))
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('PNG 编码失败，请改用更低的导出倍率再试。'))
      }, 'image/png')
    } catch {
      reject(new Error('PNG 编码失败，请改用更低的导出倍率再试。'))
    }
  })
}

async function renderPdfPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  scale: number,
  signal?: { cancelled: boolean },
): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageNumber)
  if (signal?.cancelled) throw new Error('已取消导出')
  const viewport = page.getViewport({ scale })
  if (
    viewport.width > MAX_CANVAS_EDGE
    || viewport.height > MAX_CANVAS_EDGE
    || viewport.width * viewport.height > 80_000_000
  ) {
    throw new Error('这一页按当前倍率导出会超过浏览器画布上限，请改用更低的倍率。')
  }
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil(viewport.width))
  canvas.height = Math.max(1, Math.ceil(viewport.height))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('浏览器无法创建导出画布，请关闭其他大页面后重试。')
  // PDF 背景可能是透明的；先铺白纸，导出的 PNG 放到 PPT 里才不会变黑。
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas, viewport }).promise
  return canvas
}

export default function TiaPrintViewer({ open, file, onClose }: TiaPrintViewerProps) {
  const { present, closing } = usePresence(open, 180)
  if (!present) return null
  return (
    <TiaPrintViewerContent
      open={open}
      closing={closing}
      file={file}
      onClose={onClose}
    />
  )
}

function TiaPrintViewerContent({
  open,
  closing,
  file,
  onClose,
}: TiaPrintViewerProps & { closing: boolean }) {
  const titleRef = useRef<HTMLHeadingElement>(null)
  const dialogRef = useModalFocus<HTMLElement>(open, onClose, titleRef)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pageAnchors = useRef(new Map<number, HTMLElement>())
  const pdfRef = useRef<PDFDocumentProxy | null>(null)
  const loadGeneration = useRef(0)
  const exportSignal = useRef({ cancelled: false, running: false })
  const scrollFrame = useRef<number | null>(null)

  const [phase, setPhase] = useState<PrintPhase>('loading')
  const [error, setError] = useState('')
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null)
  const [images, setImages] = useState<LoadedImage[] | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [labels, setLabels] = useState<TiaPrintPageLabel[]>([])
  const [projectName, setProjectName] = useState('博图打印稿')
  const [zoom, setZoom] = useState<ZoomChoice>('fit')
  const [exportScale, setExportScale] = useState(3)
  const [activePage, setActivePage] = useState(1)
  const [exporting, setExporting] = useState<ExportProgress | null>(null)
  const [notice, setNotice] = useState('')
  const [viewportWidth, setViewportWidth] = useState(0)

  useEffect(() => {
    if (!file) return
    const generation = loadGeneration.current + 1
    loadGeneration.current = generation
    let cancelled = false
    const urls: string[] = []
    const isCurrent = () => !cancelled && loadGeneration.current === generation

    // oxlint-disable-next-line react/set-state-in-effect -- 换文件时必须先回到加载态，避免显示上一份打印稿
    setPhase('loading')
    setError('')
    setNotice('')
    setPdfDoc(null)
    setImages(null)
    setPageCount(0)
    setLabels([])
    setActivePage(1)
    setProjectName(projectNameFromFile(file.name))

    const openPdf = async (bytes: Uint8Array, fallbackName: string) => {
      const pdfjs = await loadPdfjs()
      if (!isCurrent()) return
      const loadingTask = pdfjs.getDocument({ data: bytes })
      let doc: PDFDocumentProxy
      try {
        doc = await loadingTask.promise
      } catch (reason) {
        void loadingTask.destroy()
        throw reason
      }
      if (!isCurrent()) {
        void doc.destroy()
        return
      }
      try {
        assertPrintPageCount(doc.numPages)
      } catch (reason) {
        void doc.destroy()
        throw reason
      }
      pdfRef.current = doc
      setPdfDoc(doc)
      setPageCount(doc.numPages)
      setPhase('ready')

      // 先按文件名显示，随后逐页抽文字层，把块名和程序段号补到页卡和目录上。
      const texts: string[] = new Array(doc.numPages).fill('')
      setLabels(labelPrintPages(texts, fallbackName))
      for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
        if (!isCurrent()) return
        try {
          const page = await doc.getPage(pageNumber)
          const content = await page.getTextContent()
          texts[pageNumber - 1] = content.items
            .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
            .join('\n')
        } catch {
          // 单页没有文字层不影响显示；图片型打印稿本来就没有可抽取文字。
        }
        if (!isCurrent()) return
        if (pageNumber % 2 === 0 || pageNumber === doc.numPages) {
          setLabels(labelPrintPages(texts, fallbackName))
        }
        await yieldToMain()
      }
    }

    const load = async () => {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (!isCurrent()) return
      const fallbackName = projectNameFromFile(file.name)
      const lower = file.name.toLowerCase()

      if (lower.endsWith('.pdf')) {
        await openPdf(bytes, fallbackName)
        return
      }
      if (lower.endsWith('.zip')) {
        const archive = readTiaPrintArchive(bytes, file.name)
        if (!isCurrent()) return
        if (archive.kind === 'pdf') {
          await openPdf(archive.pdf.bytes, fallbackName)
          return
        }
        const loaded = archive.images.map((image) => toLoadedImage(image, urls))
        if (!isCurrent()) return
        setImages(loaded)
        setPageCount(loaded.length)
        setLabels(labelPrintPages(loaded.map((image) => imageDisplayName(image.name)), fallbackName))
        setPhase('ready')
        return
      }

      const image = readTiaPrintImage(bytes, file.name)
      if (!isCurrent()) return
      const loaded = [toLoadedImage(image, urls)]
      setImages(loaded)
      setPageCount(1)
      setLabels(labelPrintPages(loaded.map((item) => imageDisplayName(item.name)), fallbackName))
      setPhase('ready')
    }

    load().catch((reason) => {
      if (!isCurrent()) return
      setPhase('error')
      setError(describeError(reason))
    })

    return () => {
      cancelled = true
      urls.forEach((url) => URL.revokeObjectURL(url))
      const doc = pdfRef.current
      pdfRef.current = null
      if (doc) void doc.destroy()
    }
  }, [file])

  useEffect(() => {
    const host = scrollRef.current
    if (!host || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? host.clientWidth
      setViewportWidth(width)
    })
    observer.observe(host)
    setViewportWidth(host.clientWidth)
    return () => observer.disconnect()
  }, [phase])

  useEffect(() => () => {
    if (scrollFrame.current !== null) window.cancelAnimationFrame(scrollFrame.current)
    exportSignal.current.cancelled = true
  }, [])

  const groups = useMemo(() => groupPrintPages(labels), [labels])
  const fitWidth = Math.min(Math.max(viewportWidth - 56, 280), 1400)
  const pageWidth = zoom === 'fit'
    ? fitWidth
    : Math.round(A4_WIDTH_AT_96_DPI * Number(zoom) / 100)

  const registerPage = useCallback((page: number, node: HTMLElement | null) => {
    if (node) pageAnchors.current.set(page, node)
    else pageAnchors.current.delete(page)
  }, [])

  const jumpToPage = useCallback((page: number) => {
    const host = scrollRef.current
    const node = pageAnchors.current.get(page)
    if (!host || !node) return
    host.scrollTo({ top: Math.max(0, node.offsetTop - 12), behavior: 'smooth' })
    setActivePage(page)
  }, [])

  const handleScroll = useCallback(() => {
    if (scrollFrame.current !== null) return
    scrollFrame.current = window.requestAnimationFrame(() => {
      scrollFrame.current = null
      const host = scrollRef.current
      if (!host) return
      const threshold = host.getBoundingClientRect().top + 120
      let current = 1
      for (const [page, node] of pageAnchors.current) {
        if (node.getBoundingClientRect().top <= threshold) current = Math.max(current, page)
      }
      setActivePage((previous) => (previous === current ? previous : current))
    })
  }, [])

  const labelFor = (page: number): TiaPrintPageLabel => (
    labels[page - 1] ?? {
      page,
      block: { name: projectName, type: '', number: null },
      networks: [],
      networkTerm: '程序段',
      continued: false,
    }
  )

  const exportSinglePage = async (page: number) => {
    if (exportSignal.current.running || phase !== 'ready') return
    exportSignal.current = { cancelled: false, running: true }
    setNotice('')
    setExporting({ current: 1, total: 1 })
    try {
      const label = labelFor(page)
      if (images) {
        const image = images[page - 1]
        if (!image) throw new Error('这张图片已经不在内存里，请重新导入。')
        downloadBlob(
          printPageFileName({
            projectName,
            page,
            label,
            scale: 1,
            extension: image.extension,
            original: true,
          }),
          new Blob([new Uint8Array(image.bytes)], { type: image.type }),
        )
        setNotice(`已导出第 ${page} 页原图。`)
        return
      }
      if (!pdfDoc) return
      const canvas = await renderPdfPage(pdfDoc, page, exportScale, exportSignal.current)
      try {
        const blob = await canvasToBlob(canvas)
        downloadBlob(
          printPageFileName({ projectName, page, label, scale: exportScale }),
          blob,
        )
        setNotice(`已导出第 ${page} 页（${exportScale}× PNG）。`)
      } finally {
        canvas.width = 0
        canvas.height = 0
      }
    } catch (reason) {
      if (!exportSignal.current.cancelled) setError(describeError(reason))
    } finally {
      exportSignal.current.running = false
      setExporting(null)
    }
  }

  const exportAllPages = async () => {
    if (exportSignal.current.running || phase !== 'ready' || pageCount === 0) return
    exportSignal.current = { cancelled: false, running: true }
    setNotice('')
    setExporting({ current: 0, total: pageCount })
    try {
      const { zipSync } = await import('fflate')
      const entries: Record<string, Uint8Array> = {}
      if (images) {
        images.forEach((image, index) => {
          const page = index + 1
          entries[printPageFileName({
            projectName,
            page,
            label: labelFor(page),
            scale: 1,
            extension: image.extension,
            original: true,
          })] = image.bytes
        })
      } else if (pdfDoc) {
        let totalPixels = 0
        for (let page = 1; page <= pageCount; page += 1) {
          const proxy = await pdfDoc.getPage(page)
          const viewport = proxy.getViewport({ scale: exportScale })
          totalPixels += viewport.width * viewport.height
          if (totalPixels > MAX_ARCHIVE_PIXELS) {
            throw new Error(
              `全部 ${pageCount} 页按 ${exportScale}× 导出会超过浏览器安全上限。`
              + '请改用 2×，或分批逐页导出。',
            )
          }
        }

        for (let page = 1; page <= pageCount; page += 1) {
          if (exportSignal.current.cancelled) throw new Error('已取消导出')
          setExporting({ current: page, total: pageCount })
          const canvas = await renderPdfPage(pdfDoc, page, exportScale, exportSignal.current)
          try {
            const blob = await canvasToBlob(canvas)
            entries[printPageFileName({
              projectName,
              page,
              label: labelFor(page),
              scale: exportScale,
            })] = new Uint8Array(await blob.arrayBuffer())
          } finally {
            canvas.width = 0
            canvas.height = 0
          }
          await yieldToMain()
        }
      }

      if (exportSignal.current.cancelled) throw new Error('已取消导出')
      const bytes = zipSync(entries, { level: 0 })
      downloadBlob(
        `${sanitizeFilePart(projectName)}-博图打印稿-${images ? '原图' : `${exportScale}x`}-${printStamp()}.zip`,
        new Blob([bytes], { type: 'application/zip' }),
      )
      setNotice(`已导出 ${pageCount} 页。`)
    } catch (reason) {
      if (!exportSignal.current.cancelled) setError(describeError(reason))
      else setNotice('已取消导出。')
    } finally {
      exportSignal.current.running = false
      setExporting(null)
    }
  }

  const cancelExport = () => {
    exportSignal.current.cancelled = true
  }

  const activeGroup = groups.findIndex((group) => group.pages.includes(activePage))
  const currentLabel = labelFor(activePage)

  return (
    <div
      className={`tia-print-backdrop${closing ? ' is-closing' : ''}`}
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
        className="tia-print-viewer"
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        aria-labelledby="tia-print-title"
        inert={closing}
        tabIndex={-1}
        data-testid="tia-print-viewer"
      >
        <header className="tia-print-head">
          <div className="tia-print-head-main">
            <h2 id="tia-print-title" ref={titleRef} tabIndex={-1}>博图打印稿</h2>
            <p className="tia-print-file" title={file?.name}>{file?.name ?? '打印稿'}</p>
            <div className="tia-print-badges">
              <span>{images ? (file?.name.toLowerCase().endsWith('.zip') ? '图片压缩包' : '截图原图') : 'PDF 原件'}</span>
              {pageCount > 0 && <span>{pageCount} 页</span>}
              <span className="is-local">本地读取，不上传</span>
            </div>
          </div>
          <button type="button" className="icon-button tia-print-close" aria-label="关闭打印稿" onClick={onClose}>
            <CloseIcon />
          </button>
        </header>

        {phase === 'loading' && (
          <div className="tia-print-loading" role="status">
            <span className="tia-print-spinner" aria-hidden="true" />
            正在打开打印稿…
          </div>
        )}

        {phase === 'error' && (
          <div className="tia-print-error" role="alert">
            <strong>这份打印稿打不开</strong>
            <p>{error}</p>
            <p className="tia-print-error-hint">
              请在博图里选中 LAD 块，使用「打印」输出 PDF，再重新导入。
            </p>
            <button type="button" className="button secondary" onClick={onClose}>关闭</button>
          </div>
        )}

        {phase === 'ready' && (
          <>
            <div className="tia-print-toolbar">
              <label className="tia-print-field">
                <span>缩放</span>
                <select
                  aria-label="缩放"
                  value={zoom}
                  onChange={(event) => setZoom(event.target.value as ZoomChoice)}
                >
                  <option value="fit">适应宽度</option>
                  <option value="100">100%</option>
                  <option value="150">150%</option>
                  <option value="200">200%</option>
                </select>
              </label>

              <label className="tia-print-field">
                <span>清晰度</span>
                <select
                  aria-label="导出清晰度"
                  value={exportScale}
                  disabled={Boolean(exporting) || Boolean(images)}
                  onChange={(event) => setExportScale(Number(event.target.value))}
                >
                  <option value={2}>2×</option>
                  <option value={3}>3×（推荐）</option>
                  <option value={4}>4×</option>
                </select>
              </label>

              <label className="tia-print-field tia-print-jump">
                <span>跳到</span>
                <select
                  aria-label="跳到程序块"
                  value={activeGroup >= 0 ? String(activeGroup) : ''}
                  onChange={(event) => {
                    const group = groups[Number(event.target.value)]
                    if (group?.pages[0]) jumpToPage(group.pages[0])
                  }}
                >
                  {groups.map((group, index) => (
                    <option key={`${blockDisplayName(group.block)}-${index}`} value={index}>
                      {blockDisplayName(group.block)} · 第 {group.pages[0]} 页
                    </option>
                  ))}
                </select>
              </label>

              <div className="tia-print-actions">
                <button
                  type="button"
                  className="button secondary"
                  data-testid="tia-print-export-page"
                  disabled={Boolean(exporting)}
                  onClick={() => void exportSinglePage(activePage)}
                >
                  导出当前页 PNG
                </button>
                <button
                  type="button"
                  className="button primary"
                  data-testid="tia-print-export-all"
                  disabled={Boolean(exporting)}
                  onClick={() => void exportAllPages()}
                >
                  全部页面 ZIP
                </button>
                {exporting && (
                  <button type="button" className="button ghost" onClick={cancelExport}>
                    取消
                  </button>
                )}
              </div>
            </div>

            <div className="tia-print-status-line" role="status" data-testid="tia-print-status">
              {exporting
                ? `正在导出第 ${Math.max(1, exporting.current)} / ${exporting.total} 页…`
                : notice}
            </div>

            {error && phase === 'ready' && (
              <div className="tia-print-inline-error" role="alert">
                {error}
                <button type="button" onClick={() => setError('')} aria-label="关闭错误提示">×</button>
              </div>
            )}

            <div className="tia-print-body">
              <nav className="tia-print-index" aria-label="打印稿目录">
                <p className="tia-print-index-title">块目录</p>
                <ul>
                  {groups.map((group, index) => (
                    <li key={`${blockDisplayName(group.block)}-${index}`}>
                      <button
                        type="button"
                        className={index === activeGroup ? 'is-active' : ''}
                        onClick={() => jumpToPage(group.pages[0])}
                      >
                        <strong>{blockDisplayName(group.block)}</strong>
                        <span>{group.pages.length} 页 · 第 {group.pages[0]} 页起</span>
                      </button>
                    </li>
                  ))}
                </ul>
                <p className="tia-print-index-hint">
                  这里显示的是博图打印出来的原页面。复杂指令不会被重新绘制，所以不会因为网站不认识而生缺失。
                </p>
              </nav>

              <div
                className="tia-print-scroll"
                ref={scrollRef}
                onScroll={handleScroll}
                data-testid="tia-print-scroll"
              >
                <div className="tia-print-pages">
                  {pageCount === 0 && (
                    <p className="tia-print-empty">这份打印稿没有可显示的页面。</p>
                  )}
                  {Array.from({ length: pageCount }, (_, index) => {
                    const page = index + 1
                    const label = labelFor(page)
                    const image = images?.[index]
                    return (
                      <article
                        key={page}
                        className="tia-print-page"
                        data-testid="tia-print-page"
                        data-page={page}
                        ref={(node) => registerPage(page, node)}
                      >
                        <header className="tia-print-page-head">
                          <div className="tia-print-page-title">
                            <strong>{blockDisplayName(label.block)}</strong>
                            <span>第 {page} / {pageCount} 页</span>
                            {label.continued && <span className="tia-print-continued">续页</span>}
                            <span>{formatNetworks(label.networks, label.networkTerm)}</span>
                          </div>
                          <button
                            type="button"
                            className="button ghost tia-print-page-export"
                            disabled={Boolean(exporting)}
                            onClick={() => void exportSinglePage(page)}
                          >
                            导出本页
                          </button>
                        </header>
                        <div className="tia-print-paper">
                          {image ? (
                            <img
                              src={image.url}
                              alt={`${blockDisplayName(label.block)} 第 ${page} 页`}
                              width={pageWidth}
                              data-testid="tia-print-image"
                            />
                          ) : pdfDoc ? (
                            <PdfPageCanvas
                              doc={pdfDoc}
                              pageNumber={page}
                              cssWidth={pageWidth}
                              alt={`${blockDisplayName(label.block)} 第 ${page} 页`}
                            />
                          ) : null}
                        </div>
                      </article>
                    )
                  })}
                  <p className="tia-print-footnote">
                    共 {pageCount} 页 · 导出文件名会写明块名、页码和倍率
                    {currentLabel.networks.length > 0 ? ` · 当前第 ${activePage} 页` : ''}
                  </p>
                </div>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  )
}

interface PdfPageCanvasProps {
  doc: PDFDocumentProxy
  pageNumber: number
  cssWidth: number
  alt: string
}

function PdfPageCanvas({ doc, pageNumber, cssWidth, alt }: PdfPageCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(false)
  const [painted, setPainted] = useState(false)
  const [failed, setFailed] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const host = hostRef.current
    if (!host || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const root = host.closest('.tia-print-scroll')
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      setVisible(true)
      observer.disconnect()
    }, { root: root instanceof HTMLElement ? root : null, rootMargin: '800px 0px' })
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible || cssWidth <= 0) return
    let cancelled = false
    let renderTask: { cancel: () => void } | null = null
    ;(async () => {
      const page = await doc.getPage(pageNumber)
      if (cancelled) return
      const base = page.getViewport({ scale: 1 })
      const displayScale = cssWidth / base.width
      const deviceScale = Math.min(window.devicePixelRatio || 1, 2)
      const scale = Math.min(
        displayScale * deviceScale,
        MAX_CANVAS_EDGE / Math.max(base.width, base.height),
      )
      const viewport = page.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return
      canvas.width = Math.max(1, Math.floor(viewport.width))
      canvas.height = Math.max(1, Math.floor(viewport.height))
      canvas.style.width = `${cssWidth}px`
      canvas.style.height = `${cssWidth * base.height / base.width}px`
      const task = page.render({ canvas, viewport })
      renderTask = task
      await task.promise
      if (!cancelled) setPainted(true)
    })().catch((reason) => {
      if (cancelled) return
      if (reason instanceof Error && reason.name === 'RenderingCancelledException') return
      setFailed('这一页显示失败，可以点重试；导出仍可单独再试。')
    })
    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [attempt, cssWidth, doc, pageNumber, visible])

  return (
    <div className="tia-print-canvas-host" ref={hostRef} style={{ width: `${cssWidth}px` }}>
      <canvas
        ref={canvasRef}
        className={painted ? 'is-painted' : ''}
        aria-label={alt}
        role="img"
        data-testid="tia-print-canvas"
      />
      {!painted && !failed && (
        <div className="tia-print-placeholder" style={{ aspectRatio: '1 / 1.414' }} aria-hidden="true">
          <span className="tia-print-spinner" />
        </div>
      )}
      {failed && (
        <div className="tia-print-page-failed">
          <span>{failed}</span>
          <button
            type="button"
            className="button ghost"
            onClick={() => {
              setFailed('')
              setAttempt((value) => value + 1)
            }}
          >
            重试
          </button>
        </div>
      )}
    </div>
  )
}
