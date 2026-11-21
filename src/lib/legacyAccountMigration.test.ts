import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { starterProgram } from '../engine/samples'
import type { Program } from '../engine/types'
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  PROJECT_LIBRARY_PROJECT_PREFIX,
  PROJECT_LIBRARY_STORAGE_KEY,
  PROJECT_LIBRARY_TOMBSTONE_PREFIX,
  isLegacyAccountStorageKey,
  readProjectLibrary,
} from './projectLibrary'
import {
  LEGACY_ACCOUNT_MIGRATION_MARKER,
  LEGACY_AUTH_STORAGE_KEY,
  LEGACY_CLOUD_CONFIG_STORAGE_KEY,
  consumeLegacyAccountMigrationNotice,
  migrateLegacyAccountData,
} from './legacyAccountMigration'

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>()
  get length(): number { return this.values.size }
  clear(): void { this.values.clear() }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
  removeItem(key: string): void { this.values.delete(key) }
  setItem(key: string, value: string): void { this.values.set(key, String(value)) }
}

let local: MemoryStorage
let session: MemoryStorage

function program(name: string): Program {
  return { ...starterProgram(), name }
}

function projectRecord(id: string, name: string, savedAt: number): string {
  return JSON.stringify({
    schema: 2,
    id,
    createdAt: savedAt - 10,
    savedAt,
    revision: 'test',
    program: program(name),
  })
}

function draftRecord(projectId: string | null, name: string, savedAt: number): string {
  return JSON.stringify({
    schema: 1,
    tabId: 'tab-test',
    projectId,
    baseSavedAt: null,
    savedAt,
    program: program(name),
  })
}

function accountProjectKey(scope: string, id: string): string {
  return `${PROJECT_LIBRARY_PROJECT_PREFIX}@${scope}.${id}`
}

function guestProjectKey(id: string): string {
  return `${PROJECT_LIBRARY_PROJECT_PREFIX}${id}`
}

function accountTombstoneKey(scope: string, id: string): string {
  return `${PROJECT_LIBRARY_TOMBSTONE_PREFIX}@${scope}.${id}`
}

function guestTombstoneKey(id: string): string {
  return `${PROJECT_LIBRARY_TOMBSTONE_PREFIX}${id}`
}

function tombstone(id: string, deletedAt: number): string {
  return JSON.stringify({ schema: 2, id, deletedAt })
}

function guestProjectName(id: string): string | null {
  const raw = local.getItem(guestProjectKey(id))
  if (raw === null) return null
  return JSON.parse(raw).program.name as string
}

function copyKeys(): string[] {
  return [...Array(local.length).keys()]
    .map((index) => local.key(index))
    .filter((key): key is string => (
      key !== null
      && key.startsWith(PROJECT_LIBRARY_PROJECT_PREFIX)
      && !isLegacyAccountStorageKey(key)
    ))
    .sort()
}

beforeEach(() => {
  local = new MemoryStorage()
  session = new MemoryStorage()
  vi.stubGlobal('window', { localStorage: local, sessionStorage: session })
  vi.stubGlobal('navigator', {})
  consumeLegacyAccountMigrationNotice()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('legacy account data migration', () => {
  it('merges an account project into the guest library and keeps the source copy', () => {
    const raw = projectRecord('p1', '电机启停', 2_000)
    local.setItem(accountProjectKey('u-a', 'p1'), raw)
    local.setItem(LEGACY_AUTH_STORAGE_KEY, '{"accessToken":"x"}')
    local.setItem(LEGACY_CLOUD_CONFIG_STORAGE_KEY, '{"url":"https://example"}')
    session.setItem(`${ACTIVE_PROJECT_STORAGE_KEY}@u-a`, 'p1')

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.projects).toBe(1)
    expect(guestProjectName('p1')).toBe('电机启停')
    // 原始账号键必须原样保留，作为回滚源。
    expect(local.getItem(accountProjectKey('u-a', 'p1'))).toBe(raw)
    expect(local.getItem(LEGACY_AUTH_STORAGE_KEY)).toBeNull()
    expect(local.getItem(LEGACY_CLOUD_CONFIG_STORAGE_KEY)).toBeNull()
    expect(local.getItem(LEGACY_ACCOUNT_MIGRATION_MARKER)).not.toBeNull()
    expect(session.getItem(ACTIVE_PROJECT_STORAGE_KEY)).toBe('p1')
    expect(consumeLegacyAccountMigrationNotice()?.message).toContain('1 个工程')

    const library = readProjectLibrary()
    expect(library.status === 'ok' && library.projects.map((item) => item.id)).toEqual(['p1'])
  })

  it('keeps the guest project and merges a same-ID copy under a new id', () => {
    local.setItem(guestProjectKey('p1'), projectRecord('p1', '电机启停', 5_000))
    local.setItem(accountProjectKey('u-a', 'p1'), projectRecord('p1', '电机启停', 1_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.renamed).toBe(1)
    expect(guestProjectName('p1')).toBe('电机启停')
    expect(guestProjectName('p1~m2')).toBe('电机启停（旧账号）')
    expect(copyKeys()).toEqual([guestProjectKey('p1'), guestProjectKey('p1~m2')])
  })

  it('does not resurrect a project the account had deleted', () => {
    local.setItem(accountProjectKey('u-a', 'p2'), projectRecord('p2', '旧工程', 1_000))
    local.setItem(accountTombstoneKey('u-a', 'p2'), tombstone('p2', 2_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.projects).toBe(0)
    expect(outcome.status === 'migrated' && outcome.summary.skipped).toBe(1)
    expect(local.getItem(guestProjectKey('p2'))).toBeNull()
    expect(local.getItem(LEGACY_ACCOUNT_MIGRATION_MARKER)).not.toBeNull()
  })

  it('migrates a project saved after the account tombstone', () => {
    local.setItem(accountProjectKey('u-a', 'p3'), projectRecord('p3', '重新保存', 3_000))
    local.setItem(accountTombstoneKey('u-a', 'p3'), tombstone('p3', 1_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.projects).toBe(1)
    expect(guestProjectName('p3')).toBe('重新保存')
  })

  it('gives the original id to the newest account copy', () => {
    local.setItem(accountProjectKey('u-a', 'p9'), projectRecord('p9', '第一份', 1_000))
    local.setItem(accountProjectKey('u-b', 'p9'), projectRecord('p9', '第二份', 3_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.projects).toBe(2)
    expect(guestProjectName('p9')).toBe('第二份')
    expect(guestProjectName('p9~m2')).toBe('第一份')
  })

  it('moves the newest account draft into the empty guest slot and parks the rest', () => {
    local.setItem('ladderlab.project.v1.mirror.v2@u-a', draftRecord('p1', '旧草稿', 1_000))
    local.setItem('ladderlab.project.v1.mirror.v2@u-b', draftRecord('p1', '新草稿', 2_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.draftMoved).toBe(true)
    expect(outcome.status === 'migrated' && outcome.summary.recoveries).toBe(1)
    expect(JSON.parse(local.getItem('ladderlab.project.v1.mirror.v2') ?? '{}').program.name)
      .toBe('新草稿')
    const recoveryKeys = [...Array(local.length).keys()]
      .map((index) => local.key(index))
      .filter((key): key is string => Boolean(key?.startsWith('ladderlab.project.v1.recovery.')))
    expect(recoveryKeys).toHaveLength(1)
    expect(JSON.parse(local.getItem(recoveryKeys[0]) ?? '{}').program.name).toBe('旧草稿')
  })

  it('leaves an existing guest draft untouched', () => {
    const guestDraft = draftRecord(null, '游客草稿', 5_000)
    local.setItem('ladderlab.project.v1.mirror.v2', guestDraft)
    local.setItem('ladderlab.project.v1.mirror.v2@u-a', draftRecord('p1', '账号草稿', 1_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.draftMoved).toBe(false)
    expect(local.getItem('ladderlab.project.v1.mirror.v2')).toBe(guestDraft)
  })

  it('copies account recovery snapshots with their original timestamp', () => {
    const stamp = '2026-01-02T03:04:05.678Z'
    local.setItem(`ladderlab.project.v1.recovery.@u-a${stamp}`, '{"schema":1,"savedAt":5}')

    migrateLegacyAccountData()

    expect(local.getItem(`ladderlab.project.v1.recovery.${stamp}`))
      .toBe('{"schema":1,"savedAt":5}')
  })

  it('does not import twice', () => {
    local.setItem(accountProjectKey('u-a', 'p1'), projectRecord('p1', '电机启停', 1_000))

    expect(migrateLegacyAccountData().status).toBe('migrated')
    const second = migrateLegacyAccountData()

    expect(second.status).toBe('already')
    expect(copyKeys()).toEqual([guestProjectKey('p1')])
  })

  it('keeps unreadable account records in place and reports them as skipped', () => {
    local.setItem(accountProjectKey('u-a', 'p4'), '{not json')

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('migrated')
    expect(outcome.status === 'migrated' && outcome.summary.projects).toBe(0)
    expect(outcome.status === 'migrated' && outcome.summary.skipped).toBe(1)
    expect(local.getItem(accountProjectKey('u-a', 'p4'))).toBe('{not json')
    expect(copyKeys()).toEqual([])
  })

  it('uses a new id when the guest had deleted that id', () => {
    local.setItem(guestTombstoneKey('p5'), tombstone('p5', 9_000))
    local.setItem(accountProjectKey('u-a', 'p5'), projectRecord('p5', '旧工程', 1_000))

    migrateLegacyAccountData()

    expect(local.getItem(guestProjectKey('p5'))).toBeNull()
    expect(guestProjectName('p5~m2')).toBe('旧工程')
  })

  it('stops without touching the library when the legacy whole-library record is corrupt', () => {
    local.setItem(PROJECT_LIBRARY_STORAGE_KEY, '{broken')
    local.setItem(accountProjectKey('u-a', 'p1'), projectRecord('p1', '电机启停', 1_000))

    const outcome = migrateLegacyAccountData()

    expect(outcome.status).toBe('failed')
    expect(outcome.status === 'failed' && outcome.message).toContain('本机项目库暂时无法写入')
    expect(local.getItem(PROJECT_LIBRARY_STORAGE_KEY)).toBe('{broken')
    expect(local.getItem(accountProjectKey('u-a', 'p1'))).not.toBeNull()
    expect(local.getItem(guestProjectKey('p1'))).toBeNull()
    expect(local.getItem(LEGACY_ACCOUNT_MIGRATION_MARKER)).toBeNull()
    expect(consumeLegacyAccountMigrationNotice()?.tone).toBe('error')
  })

  it('does nothing when there is no legacy account data', () => {
    expect(migrateLegacyAccountData().status).toBe('none')
    expect(local.getItem(LEGACY_ACCOUNT_MIGRATION_MARKER)).toBeNull()
  })

  it('clears leftover credentials even without project data', () => {
    local.setItem(LEGACY_AUTH_STORAGE_KEY, '{"accessToken":"x"}')
    local.setItem(LEGACY_CLOUD_CONFIG_STORAGE_KEY, '{"url":"https://example"}')

    expect(migrateLegacyAccountData().status).toBe('none')
    expect(local.getItem(LEGACY_AUTH_STORAGE_KEY)).toBeNull()
    expect(local.getItem(LEGACY_CLOUD_CONFIG_STORAGE_KEY)).toBeNull()
  })

  it('keeps the guest active project when it already has one', () => {
    session.setItem(ACTIVE_PROJECT_STORAGE_KEY, 'guest-project')
    session.setItem(`${ACTIVE_PROJECT_STORAGE_KEY}@u-a`, 'p1')
    local.setItem(accountProjectKey('u-a', 'p1'), projectRecord('p1', '电机启停', 1_000))

    migrateLegacyAccountData()

    expect(session.getItem(ACTIVE_PROJECT_STORAGE_KEY)).toBe('guest-project')
  })
})
