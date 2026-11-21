import { parseProgramText, serializeProgram } from './io'
import { FIELD_LIMITS } from './limits'
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  PROJECT_LIBRARY_PROJECT_PREFIX,
  PROJECT_LIBRARY_SCHEMA,
  PROJECT_LIBRARY_TOMBSTONE_PREFIX,
  decodeLegacyAccountProjectRecord,
  decodeLegacyAccountTombstone,
  ensureGuestLibraryReady,
  isLegacyAccountStorageKey,
  type SavedProject,
} from './projectLibrary'

/**
 * 账号功能下线后的一次性数据合并：把旧版按账号分区保存的工程、草稿和恢复副本
 * 复制进游客项目库，然后清掉认证与云端配置残留。
 *
 * 三条硬约束：
 * 1. 原始账号键一律保留，作为回滚源；完成标记只阻止重复导入。
 * 2. 游客已有的同 ID 工程、同名工程、草稿和活动项目都不覆盖。
 * 3. 任一写入失败就撤回本次写入的全部目标键，原账号键与游客键保持原样。
 */
export const LEGACY_ACCOUNT_MIGRATION_MARKER = 'ladderlab.legacy-account-migration.v1'
export const LEGACY_AUTH_STORAGE_KEY = 'ladderlab.auth.v1'
export const LEGACY_CLOUD_CONFIG_STORAGE_KEY = 'ladderlab.cloud.config.v1'

const GUEST_MIRROR_KEY = 'ladderlab.project.v1.mirror.v2'
const GUEST_TAB_KEY = 'ladderlab.project.v1.tab.v2'
const GUEST_RECOVERY_PREFIX = 'ladderlab.project.v1.recovery.'
const LEGACY_MIRROR_PREFIX = `${GUEST_MIRROR_KEY}@`
const LEGACY_TAB_PREFIX = `${GUEST_TAB_KEY}@`
const LEGACY_RECOVERY_PREFIX = `${GUEST_RECOVERY_PREFIX}@`
const LEGACY_ACTIVE_PREFIX = `${ACTIVE_PROJECT_STORAGE_KEY}@`
/** 恢复副本键尾部的时间戳；scope 与时间戳之间没有分隔符，必须反向识别。 */
const ISO_STAMP = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)(-\d+)?$/
const MAX_NAME_ATTEMPTS = 100

export interface LegacyAccountMigrationSummary {
  /** 真正并入游客项目库的工程数量。 */
  projects: number
  /** 因为重名而改名的工程数量。 */
  renamed: number
  /** 是否有旧账号草稿被提升为当前游客草稿。 */
  draftMoved: boolean
  /** 转存成游客恢复副本的旧账号草稿/恢复副本数量。 */
  recoveries: number
  /** 已删除或读不出来、因此没有迁移的记录数量。 */
  skipped: number
}

export type LegacyAccountMigrationOutcome =
  | { status: 'none' }
  | { status: 'migrated'; summary: LegacyAccountMigrationSummary }
  | { status: 'already'; summary: LegacyAccountMigrationSummary | null }
  | { status: 'failed'; message: string; skipped: number }

export interface LegacyAccountMigrationNotice {
  message: string
  tone: 'info' | 'error'
}

/**
 * 启动提示先挂在模块里，等 React 挂载后由 App 一次性取走显示。
 * 放在模块里而不是 URL 或 localStorage，刷新页面不会反复弹出同一条成功提示。
 */
let pendingNotice: LegacyAccountMigrationNotice | null = null

export function consumeLegacyAccountMigrationNotice(): LegacyAccountMigrationNotice | null {
  const notice = pendingNotice
  pendingNotice = null
  return notice
}

interface PendingWrite {
  storage: Storage
  key: string
  value: string
}

interface AppliedWrite extends PendingWrite {
  original: string | null
}

interface SourceProject {
  key: string
  scope: string
  project: SavedProject
}

function listKeys(storage: Storage, prefix: string): string[] {
  const keys: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (key !== null && key.startsWith(prefix)) keys.push(key)
  }
  return keys
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase()
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '本机浏览器存储不可用'
}

function readSummaryFromMarker(raw: string | null): LegacyAccountMigrationSummary | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    if (!value || typeof value !== 'object') return null
    const number = (input: unknown): number => (
      typeof input === 'number' && Number.isFinite(input) ? input : 0
    )
    return {
      projects: number(value.projects),
      renamed: number(value.renamed),
      draftMoved: value.draftMoved === true,
      recoveries: number(value.recoveries),
      skipped: number(value.skipped),
    }
  } catch {
    return null
  }
}

/** 旧账号键 `ladderlab.library.v2.project.@u-xxxx.<id>` → { scope, id }。 */
function splitAccountProjectKey(key: string): { scope: string; id: string } | null {
  const rest = key.slice(PROJECT_LIBRARY_PROJECT_PREFIX.length)
  if (!rest.startsWith('@')) return null
  const dot = rest.indexOf('.')
  if (dot <= 1) return null
  const scope = rest.slice(1, dot)
  const id = rest.slice(dot + 1)
  return scope && id ? { scope, id } : null
}

/** 旧恢复副本键 `...recovery.@u-xxxx2026-01-01T00:00:00.000Z` → { scope, stamp }。 */
function splitAccountRecoveryKey(key: string): { scope: string; stamp: string } | null {
  const rest = key.slice(LEGACY_RECOVERY_PREFIX.length)
  const match = ISO_STAMP.exec(rest)
  if (!match) return null
  const scope = rest.slice(0, match.index)
  if (!scope) return null
  return { scope, stamp: `${match[1]}${match[2] ?? ''}` }
}

function draftSavedAt(raw: string): number {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    const savedAt = value?.savedAt
    return typeof savedAt === 'number' && Number.isFinite(savedAt) ? savedAt : 0
  } catch {
    return 0
  }
}

/** 只改写草稿信封里指向工程的 ID；正文其他字节保持原样。 */
function remapDraftProjectId(raw: string, idMap: Map<string, string>): string {
  if (idMap.size === 0) return raw
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return raw
  const envelope = value as Record<string, unknown>
  const projectId = envelope.projectId
  if (typeof projectId !== 'string') return raw
  const mapped = idMap.get(projectId)
  if (!mapped || mapped === projectId) return raw
  return JSON.stringify({ ...envelope, projectId: mapped })
}

function sameProgramExceptName(left: SavedProject, right: SavedProject): boolean {
  if (left.savedAt !== right.savedAt || left.createdAt !== right.createdAt) return false
  return JSON.stringify({ ...left.program, name: '' }) === JSON.stringify({ ...right.program, name: '' })
}

function uniqueRecoveryKey(storage: Storage, preferred: string, reserved: Set<string>): string {
  if (storage.getItem(preferred) === null && !reserved.has(preferred)) return preferred
  let attempt = 2
  for (;;) {
    const candidate = `${preferred}-${attempt}`
    if (storage.getItem(candidate) === null && !reserved.has(candidate)) return candidate
    attempt += 1
  }
}

function hasIdenticalRecovery(storage: Storage, raw: string, planned: PendingWrite[] = []): boolean {
  // 同一轮里已经排队的副本也算“已存在”，否则一次迁移会把同一份内容写两遍。
  if (planned.some((write) => (
    write.storage === storage
    && write.key.startsWith(GUEST_RECOVERY_PREFIX)
    && write.value === raw
  ))) return true
  for (const key of listKeys(storage, GUEST_RECOVERY_PREFIX)) {
    // 旧账号恢复副本本身就带 `@scope` 前缀，不能被当成“游客已经有了”。
    if (key.startsWith(LEGACY_RECOVERY_PREFIX)) continue
    if (storage.getItem(key) === raw) return true
  }
  return false
}

function uniqueProjectName(desired: string, taken: Set<string>): string {
  const limit = FIELD_LIMITS.programName
  const base = (desired.trim() || '未命名工程').slice(0, limit)
  if (!taken.has(normalizeName(base))) return base
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
    const suffix = attempt === 1 ? '（旧账号）' : `（旧账号 ${attempt}）`
    const candidate = `${base.slice(0, Math.max(1, limit - suffix.length))}${suffix}`.slice(0, limit)
    if (!taken.has(normalizeName(candidate))) return candidate
  }
  return `${base.slice(0, Math.max(1, limit - 12))}（旧账号）`.slice(0, limit)
}

/**
 * 执行一次迁移。任何异常都收敛成失败结果，绝不把异常抛进启动流程。
 */
export function migrateLegacyAccountData(): LegacyAccountMigrationOutcome {
  const fail = (message: string, skipped = 0): LegacyAccountMigrationOutcome => {
    pendingNotice = { message, tone: 'error' }
    return { status: 'failed', message, skipped }
  }
  let local: Storage
  let session: Storage
  try {
    local = window.localStorage
    session = window.sessionStorage
    // 访问器本身在隐私模式下就可能抛错。
    void local.length
    void session.length
  } catch (error) {
    return fail(`无法访问本机浏览器存储：${errorMessage(error)}`)
  }

  let accountProjectKeys: string[] = []
  let accountTombstoneKeys: string[] = []
  let accountDraftKeys: { mirror: string[]; tab: string[]; recovery: string[] } = {
    mirror: [],
    tab: [],
    recovery: [],
  }
  let accountActiveKeys: string[] = []
  let hasAccountData = false
  try {
    accountProjectKeys = listKeys(local, PROJECT_LIBRARY_PROJECT_PREFIX)
      .filter((key) => isLegacyAccountStorageKey(key))
    // 只有删除记录也算旧账号数据：它们决定了哪些工程不该被复活。
    accountTombstoneKeys = listKeys(local, PROJECT_LIBRARY_TOMBSTONE_PREFIX)
      .filter((key) => isLegacyAccountStorageKey(key))
    accountDraftKeys = {
      mirror: listKeys(local, LEGACY_MIRROR_PREFIX),
      tab: listKeys(session, LEGACY_TAB_PREFIX),
      recovery: listKeys(local, LEGACY_RECOVERY_PREFIX),
    }
    accountActiveKeys = listKeys(session, LEGACY_ACTIVE_PREFIX)
    hasAccountData = accountProjectKeys.length > 0
      || accountTombstoneKeys.length > 0
      || accountDraftKeys.mirror.length > 0
      || accountDraftKeys.tab.length > 0
      || accountDraftKeys.recovery.length > 0
      || accountActiveKeys.length > 0
  } catch (error) {
    return fail(`无法扫描本机旧账号数据：${errorMessage(error)}`)
  }

  const hasAuthResidue = (() => {
    try {
      return local.getItem(LEGACY_AUTH_STORAGE_KEY) !== null
        || local.getItem(LEGACY_CLOUD_CONFIG_STORAGE_KEY) !== null
    } catch {
      return false
    }
  })()

  const marker = (() => {
    try {
      return local.getItem(LEGACY_ACCOUNT_MIGRATION_MARKER)
    } catch {
      return null
    }
  })()

  // 没有旧数据也不留完成标记：保持和升级前完全一样的行为。
  if (!hasAccountData) {
    // 只有登录态/云端配置残留、没有任何工程数据时，直接清掉这些无用凭据。
    if (hasAuthResidue) clearAuthResidue(local)
    return marker ? { status: 'already', summary: readSummaryFromMarker(marker) } : { status: 'none' }
  }

  if (marker) {
    // 完成标记只阻止重复导入；认证残留仍要收尾，密钥本身不会出现在日志或提示里。
    clearAuthResidue(local)
    return { status: 'already', summary: readSummaryFromMarker(marker) }
  }

  const ready = ensureGuestLibraryReady()
  if (!ready.ok) {
    return fail(`本机项目库暂时无法写入，旧账号数据保持原样：${ready.message}。请先导出工程 JSON 备份。`)
  }

  try {
    const outcome = runMigration({ local, session, accountProjectKeys, accountDraftKeys, accountActiveKeys })
    if (outcome.status === 'migrated' && outcome.summary.projects > 0) {
      pendingNotice = {
        message: `账号功能已下线，旧账号里的 ${outcome.summary.projects} 个工程已合并到本机项目库`
          + (outcome.summary.renamed > 0 ? `（${outcome.summary.renamed} 个重名已加后缀）` : '')
          + '。',
        tone: 'info',
      }
    } else if (outcome.status === 'failed') {
      pendingNotice = { message: outcome.message, tone: 'error' }
    }
    return outcome
  } catch (error) {
    return fail(`旧账号数据合并没有完成：${errorMessage(error)}。原始数据仍保留在原键，请先导出工程 JSON 备份后再试。`)
  }
}

function clearAuthResidue(local: Storage): void {
  for (const key of [LEGACY_AUTH_STORAGE_KEY, LEGACY_CLOUD_CONFIG_STORAGE_KEY]) {
    try {
      local.removeItem(key)
    } catch {
      // 清理失败不影响工程数据；下次启动会再试。
    }
  }
}

function runMigration(input: {
  local: Storage
  session: Storage
  accountProjectKeys: string[]
  accountDraftKeys: { mirror: string[]; tab: string[]; recovery: string[] }
  accountActiveKeys: string[]
}): LegacyAccountMigrationOutcome {
  const { local, session } = input
  let skipped = 0

  // ---- 目标侧现状：游客项目、墓碑与已占用的名称 ----
  const guestIds = new Set<string>()
  const takenNames = new Set<string>()
  for (const key of listKeys(local, PROJECT_LIBRARY_PROJECT_PREFIX)) {
    if (isLegacyAccountStorageKey(key)) continue
    const id = key.slice(PROJECT_LIBRARY_PROJECT_PREFIX.length)
    if (!id) continue
    guestIds.add(id)
    const raw = local.getItem(key)
    if (raw === null) continue
    const decoded = decodeLegacyAccountProjectRecord(raw)
    if (decoded) takenNames.add(normalizeName(decoded.program.name))
  }

  const guestTombstones = new Map<string, number>()
  /** 读不出来的游客墓碑同样占着 ID：宁可换新 ID，也不能写出一个立刻被隐藏的工程。 */
  const guestCorruptTombstoneIds = new Set<string>()
  for (const key of listKeys(local, PROJECT_LIBRARY_TOMBSTONE_PREFIX)) {
    if (isLegacyAccountStorageKey(key)) continue
    const id = key.slice(PROJECT_LIBRARY_TOMBSTONE_PREFIX.length)
    const raw = local.getItem(key)
    if (raw === null || !id) continue
    const tombstone = decodeLegacyAccountTombstone(raw)
    if (!tombstone) {
      guestCorruptTombstoneIds.add(id)
      continue
    }
    const previous = guestTombstones.get(tombstone.id) ?? 0
    if (tombstone.deletedAt > previous) guestTombstones.set(tombstone.id, tombstone.deletedAt)
  }

  // ---- 旧账号工程 ----
  const sources: SourceProject[] = []
  for (const key of input.accountProjectKeys) {
    const split = splitAccountProjectKey(key)
    if (!split) {
      skipped += 1
      continue
    }
    const raw = local.getItem(key)
    if (raw === null) continue
    const project = decodeLegacyAccountProjectRecord(raw)
    if (!project) {
      // 读不出来的旧记录原样留在原键，不猜、不覆盖。
      skipped += 1
      continue
    }
    // 旧账号键里的 ID 必须和正文一致，否则宁可不动。
    if (project.id !== split.id) {
      skipped += 1
      continue
    }
    sources.push({ key, scope: split.scope, project })
  }
  // 较新的保存优先占用原 ID 与原名称；同时间按键名决定顺序，保证每次运行结果一致。
  sources.sort((left, right) => (
    right.project.savedAt - left.project.savedAt || left.key.localeCompare(right.key)
  ))

  const writes: PendingWrite[] = []
  /**
   * 本轮已经规划、但还没写盘的目标键。恢复副本的时间戳可能落在同一毫秒，
   * 只查磁盘会给多个待写副本挑中同一个键，后写的那份会静默覆盖前一份。
   */
  const reservedTargetKeys = new Set<string>()
  const plan = (write: PendingWrite): void => {
    writes.push(write)
    reservedTargetKeys.add(write.key)
  }
  const idMap = new Map<string, string>()
  let migrated = 0
  let renamed = 0

  for (const source of sources) {
    const tombstoneKey = `${PROJECT_LIBRARY_TOMBSTONE_PREFIX}@${source.scope}.${source.project.id}`
    const tombstoneRaw = local.getItem(tombstoneKey)
    if (tombstoneRaw !== null) {
      const tombstone = decodeLegacyAccountTombstone(tombstoneRaw)
      // 删除状态读不出来时也保守跳过，避免把用户已经删掉的工程复活。
      if (!tombstone || tombstone.deletedAt >= source.project.savedAt) {
        skipped += 1
        continue
      }
    }

    let targetId: string | null = null
    let alreadyMigrated = false
    for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
      const candidate = attempt === 1 ? source.project.id : `${source.project.id}~m${attempt}`
      if (guestCorruptTombstoneIds.has(candidate)) continue
      const guestDeletedAt = guestTombstones.get(candidate)
      if (guestDeletedAt !== undefined && guestDeletedAt >= source.project.savedAt) continue
      const existingRaw = local.getItem(`${PROJECT_LIBRARY_PROJECT_PREFIX}${candidate}`)
      if (existingRaw !== null) {
        const existing = decodeLegacyAccountProjectRecord(existingRaw)
        // 上一轮部分写入留下的同一份副本：直接算已迁移，不再复制一份。
        if (existing && sameProgramExceptName(existing, source.project)) {
          alreadyMigrated = true
          idMap.set(source.key, existing.id)
        }
        continue
      }
      if (guestIds.has(candidate)) continue
      targetId = candidate
      break
    }
    if (alreadyMigrated) continue
    if (!targetId) {
      skipped += 1
      continue
    }

    const name = uniqueProjectName(source.project.name, takenNames)
    let program = source.project.program
    if (name !== source.project.name) {
      program = parseProgramText(serializeProgram({ ...program, name }))
      renamed += 1
    }
    const record = {
      schema: PROJECT_LIBRARY_SCHEMA,
      id: targetId,
      createdAt: source.project.createdAt,
      savedAt: source.project.savedAt,
      revision: `legacy-${source.project.savedAt.toString(36)}`,
      program,
    }
    plan({
      storage: local,
      key: `${PROJECT_LIBRARY_PROJECT_PREFIX}${targetId}`,
      value: JSON.stringify(record),
    })
    guestIds.add(targetId)
    takenNames.add(normalizeName(name))
    idMap.set(source.key, targetId)
    migrated += 1
  }

  // ---- 草稿镜像与标签页草稿 ----
  let draftMoved = false
  let recoveries = 0
  const collectDrafts = (
    storage: Storage,
    sourceKeys: string[],
    guestKey: string,
  ): PendingWrite | null => {
    if (sourceKeys.length === 0) return null
    const ordered = [...sourceKeys].sort((left, right) => {
      const leftRaw = storage.getItem(left) ?? ''
      const rightRaw = storage.getItem(right) ?? ''
      return draftSavedAt(rightRaw) - draftSavedAt(leftRaw) || left.localeCompare(right)
    })
    let primary: PendingWrite | null = null
    let guestOccupied = storage.getItem(guestKey) !== null
    for (const key of ordered) {
      const raw = storage.getItem(key)
      if (raw === null) continue
      if (!guestOccupied) {
        guestOccupied = true
        primary = { storage, key: guestKey, value: remapDraftProjectId(raw, idMap) }
        continue
      }
      recoveries += 1
      plan({
        storage: local,
        key: uniqueRecoveryKey(local, `${GUEST_RECOVERY_PREFIX}${new Date().toISOString()}`, reservedTargetKeys),
        value: remapDraftProjectId(raw, idMap),
      })
    }
    return primary
  }

  const mirrorPrimary = collectDrafts(local, input.accountDraftKeys.mirror, GUEST_MIRROR_KEY)
  const tabPrimary = collectDrafts(session, input.accountDraftKeys.tab, GUEST_TAB_KEY)
  if (mirrorPrimary) {
    plan(mirrorPrimary)
    draftMoved = true
  }
  if (tabPrimary) {
    plan(tabPrimary)
    draftMoved = true
  }

  // ---- 旧账号恢复副本：按同一时间戳补空缺，不执行“最多三份”的剪枝 ----
  for (const key of [...input.accountDraftKeys.recovery].sort()) {
    const split = splitAccountRecoveryKey(key)
    const raw = local.getItem(key)
    if (!split || raw === null) {
      skipped += 1
      continue
    }
    if (hasIdenticalRecovery(local, raw, writes)) continue
    plan({
      storage: local,
      key: uniqueRecoveryKey(local, `${GUEST_RECOVERY_PREFIX}${split.stamp}`, reservedTargetKeys),
      value: raw,
    })
    recoveries += 1
  }

  // ---- 活动项目：仅当目标工程确实存在，且游客本标签页还没有活动项目时补上 ----
  if (session.getItem(ACTIVE_PROJECT_STORAGE_KEY) === null) {
    const candidates = [...input.accountActiveKeys].sort()
    for (const key of candidates) {
      const id = session.getItem(key)
      if (!id) continue
      const mapped = idMap.get(`${PROJECT_LIBRARY_PROJECT_PREFIX}@${key.slice(LEGACY_ACTIVE_PREFIX.length)}.${id}`)
      const target = mapped ?? id
      const exists = guestIds.has(target)
        || local.getItem(`${PROJECT_LIBRARY_PROJECT_PREFIX}${target}`) !== null
      if (!exists) continue
      plan({ storage: session, key: ACTIVE_PROJECT_STORAGE_KEY, value: target })
      break
    }
  }

  const summary: LegacyAccountMigrationSummary = {
    projects: migrated,
    renamed,
    draftMoved,
    recoveries,
    skipped,
  }

  const applied: AppliedWrite[] = []
  const rollback = (): boolean => {
    let ok = true
    for (const write of [...applied].reverse()) {
      try {
        if (write.original === null) write.storage.removeItem(write.key)
        else write.storage.setItem(write.key, write.original)
      } catch {
        ok = false
      }
    }
    return ok
  }

  try {
    for (const write of writes) {
      const original = write.storage.getItem(write.key)
      write.storage.setItem(write.key, write.value)
      applied.push({ ...write, original })
    }
    // 写完成标记也属于本次事务：任何一项读回不一致都整体撤回。
    const markerValue = JSON.stringify({ schema: 1, migratedAt: Date.now(), ...summary })
    const markerOriginal = local.getItem(LEGACY_ACCOUNT_MIGRATION_MARKER)
    local.setItem(LEGACY_ACCOUNT_MIGRATION_MARKER, markerValue)
    applied.push({
      storage: local,
      key: LEGACY_ACCOUNT_MIGRATION_MARKER,
      value: markerValue,
      original: markerOriginal,
    })
    for (const write of applied) {
      if (write.storage.getItem(write.key) !== write.value) {
        throw new Error(`写入后读回不一致：${write.key}`)
      }
    }
  } catch (error) {
    const rolledBack = rollback()
    return {
      status: 'failed',
      message: rolledBack
        ? `旧账号数据合并没有完成：${errorMessage(error)}。本次写入已全部撤回，原账号数据与游客数据保持原样；请先导出工程 JSON 备份后再试。`
        : `旧账号数据合并没有完成：${errorMessage(error)}。本次写入未能完全撤回；旧账号原键仍然保留，请先导出工程 JSON 备份，再清理浏览器存储空间后重试。`,
      skipped,
    }
  }

  // 最后才清理认证与云端配置：迁移已经完整落地，这步失败也不影响工程数据。
  clearAuthResidue(local)
  return { status: 'migrated', summary }
}
