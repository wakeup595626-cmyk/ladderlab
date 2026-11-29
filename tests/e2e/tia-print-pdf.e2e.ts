import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import { unzipSync, zipSync } from 'fflate'
import { openHome, trackPageErrors } from './support'

const PDF_FIXTURE = new URL('../fixtures/tia/MotorCtrlB-print.pdf', import.meta.url)

/** 1×1 透明 PNG，只用来验证图片通道原样显示和原图导出。 */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function openImportDialog(page: Page) {
  await page.getByRole('button', { name: '导入工程文件' }).click()
  const dialog = page.getByRole('dialog', { name: '导入工程' })
  await expect(dialog).toBeVisible()
  return dialog
}

async function importPrintFile(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
) {
  const dialog = await openImportDialog(page)
  await dialog.locator('input[type="file"]').setInputFiles(file)
  await expect(dialog).toBeHidden()
  const viewer = page.getByTestId('tia-print-viewer')
  await expect(viewer).toBeVisible()
  return viewer
}

async function downloadFrom(page: Page, locator: ReturnType<Page['locator']>) {
  const pending = page.waitForEvent('download', { timeout: 60_000 })
  await locator.click()
  const download = await pending
  expect(await download.failure()).toBeNull()
  const path = await download.path()
  expect(path).not.toBeNull()
  return {
    name: download.suggestedFilename(),
    bytes: await readFile(path!),
  }
}

function expectPng(bytes: Buffer, minimum?: { width: number; height: number }) {
  expect(bytes.subarray(0, 8)).toEqual(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  )
  expect(bytes.byteLength).toBeGreaterThan(1_000)
  if (minimum) {
    expect(bytes.readUInt32BE(16)).toBeGreaterThanOrEqual(minimum.width)
    expect(bytes.readUInt32BE(20)).toBeGreaterThanOrEqual(minimum.height)
  }
}

test('博图打印 PDF 原样显示、识别块名和程序段，并能导出单页 PNG 与全部 ZIP', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  const projectBefore = await page.locator('#project-name').inputValue()

  const viewer = await importPrintFile(page, {
    name: 'MotorCtrlB-print.pdf',
    mimeType: 'application/pdf',
    buffer: await readFile(PDF_FIXTURE),
  })

  await expect(viewer.getByRole('heading', { name: '博图打印稿' })).toBeVisible()
  await expect(viewer.getByText('PDF 原件', { exact: true })).toBeVisible()
  await expect(viewer.getByText('2 页', { exact: true })).toBeVisible()
  await expect(viewer.getByTestId('tia-print-page')).toHaveCount(2)

  // 块标题和程序段号来自 PDF 文字层；第 2 页没有块标题，需要沿用第 1 页。
  const firstPage = viewer.getByTestId('tia-print-page').nth(0)
  const secondPage = viewer.getByTestId('tia-print-page').nth(1)
  await expect(firstPage.getByText('MotorCtrlB [FC2]', { exact: true })).toBeVisible()
  // 标签按打印稿原文的叫法显示；这份样例打印的是 Network。
  await expect(firstPage.getByText('Network 1–3', { exact: true })).toBeVisible()
  await expect(secondPage.getByText('MotorCtrlB [FC2]', { exact: true })).toBeVisible()
  await expect(secondPage.getByText('续页', { exact: true })).toBeVisible()
  await expect(secondPage.getByText('Network 4', { exact: true })).toBeVisible()
  await expect(viewer.getByText('程序段号未标出', { exact: true })).toHaveCount(0)
  await expect(viewer.getByRole('navigation', { name: '打印稿目录' })).toContainText('MotorCtrlB [FC2]')
  await expect(viewer.getByRole('navigation', { name: '打印稿目录' })).toContainText('2 页 · 第 1 页起')

  const firstCanvas = firstPage.getByTestId('tia-print-canvas')
  await expect(firstCanvas).toHaveClass(/is-painted/, { timeout: 30_000 })
  const painted = await firstCanvas.evaluate((element) => {
    const canvas = element as HTMLCanvasElement
    const context = canvas.getContext('2d')
    if (!context) return { width: 0, height: 0, darkPixels: 0 }
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    let darkPixels = 0
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index] < 200 && pixels[index + 1] < 200 && pixels[index + 2] < 200) {
        darkPixels += 1
      }
    }
    return { width: canvas.width, height: canvas.height, darkPixels }
  })
  expect(painted.width).toBeGreaterThan(500)
  expect(painted.height).toBeGreaterThan(700)
  expect(painted.darkPixels).toBeGreaterThan(10_000)

  const single = await downloadFrom(page, viewer.getByTestId('tia-print-export-page'))
  expect(single.name).toBe('MotorCtrlB-MotorCtrlB [FC2]-第01页-3x.png')
  expectPng(single.bytes, { width: 1_700, height: 2_400 })
  await expect(viewer.getByTestId('tia-print-status')).toContainText('已导出第 1 页（3× PNG）')

  const all = await downloadFrom(page, viewer.getByTestId('tia-print-export-all'))
  expect(all.name).toMatch(/^MotorCtrlB-博图打印稿-3x-\d{8}-\d{4}\.zip$/)
  const entries = unzipSync(new Uint8Array(all.bytes))
  expect(Object.keys(entries).sort()).toEqual([
    'MotorCtrlB-MotorCtrlB [FC2]-第01页-3x.png',
    'MotorCtrlB-MotorCtrlB [FC2]-第02页-3x.png',
  ])
  for (const bytes of Object.values(entries)) expectPng(Buffer.from(bytes))

  await viewer.getByRole('button', { name: '关闭打印稿' }).click()
  await expect(viewer).toBeHidden()
  await expect(page.locator('#project-name')).toHaveValue(projectBefore)
  expect(errors, errors.join('\n')).toEqual([])
})

test('单张截图按原图显示和导出，图片 ZIP 按页打包且不改当前工程', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)
  const projectBefore = await page.locator('#project-name').inputValue()

  const imageViewer = await importPrintFile(page, {
    name: '第1页.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  })
  await expect(imageViewer.getByText('截图原图', { exact: true })).toBeVisible()
  await expect(imageViewer.getByText('1 页', { exact: true })).toBeVisible()
  await expect(imageViewer.getByTestId('tia-print-image')).toHaveCount(1)
  await expect(imageViewer.getByLabel('导出清晰度')).toBeDisabled()

  const original = await downloadFrom(page, imageViewer.getByTestId('tia-print-export-page'))
  expect(original.name).toBe('第1页-第01页-原图.png')
  expect(original.bytes).toEqual(TINY_PNG)

  await imageViewer.getByRole('button', { name: '关闭打印稿' }).click()
  await expect(imageViewer).toBeHidden()

  const imageZip = Buffer.from(zipSync({
    'shots/第10页.png': TINY_PNG,
    'shots/第2页.png': TINY_PNG,
  }, { level: 0 }))
  const zipViewer = await importPrintFile(page, {
    name: '打印截图.zip',
    mimeType: 'application/zip',
    buffer: imageZip,
  })
  await expect(zipViewer.getByText('图片压缩包', { exact: true })).toBeVisible()
  await expect(zipViewer.getByText('2 页', { exact: true })).toBeVisible()
  await expect(zipViewer.getByTestId('tia-print-image')).toHaveCount(2)

  const zipped = await downloadFrom(page, zipViewer.getByTestId('tia-print-export-all'))
  expect(zipped.name).toMatch(/^打印截图-博图打印稿-原图-\d{8}-\d{4}\.zip$/)
  const entries = unzipSync(new Uint8Array(zipped.bytes))
  expect(Object.keys(entries).sort()).toEqual([
    '打印截图-第01页-原图.png',
    '打印截图-第02页-原图.png',
  ])

  await zipViewer.getByRole('button', { name: '关闭打印稿' }).click()
  await expect(zipViewer).toBeHidden()
  await expect(page.locator('#project-name')).toHaveValue(projectBefore)
  expect(errors, errors.join('\n')).toEqual([])
})

test('损坏的 PDF 给出中文错误和重新打印指引', async ({ page }) => {
  const errors = trackPageErrors(page)
  await openHome(page)

  const viewer = await importPrintFile(page, {
    name: '坏掉的打印稿.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('这不是一个 PDF，只是一段普通文字。'),
  })

  const alert = viewer.getByRole('alert')
  await expect(alert).toContainText('这份打印稿打不开', { timeout: 20_000 })
  await expect(alert).toContainText('PDF')
  await expect(alert).toContainText('在博图里选中 LAD 块，使用「打印」输出 PDF')
  await expect(viewer.getByTestId('tia-print-page')).toHaveCount(0)
  expect(errors, errors.join('\n')).toEqual([])
})
