import { readFile } from 'node:fs/promises'

import type { PoolConnection } from 'mysql2/promise'
import { describe, expect, it, vi } from 'vitest'
import { runMigrationStatements } from './migration-runner.js'

describe('domain pool removal migration', () => {
  it('can be retried after its DDL has already run', async () => {
    const sql = await readFile(new URL('./migrations/008_domain_pool_removal.sql', import.meta.url), 'utf8')
    const duplicateColumn = Object.assign(new Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' })
    const duplicateIndex = Object.assign(new Error('duplicate index'), { code: 'ER_DUP_KEYNAME' })
    const query = vi.fn()
      .mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[], []])
      .mockRejectedValueOnce(duplicateColumn)
      .mockResolvedValueOnce([[{ COLUMN_TYPE: 'datetime(6)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null }], []])
      .mockRejectedValueOnce(duplicateIndex)
      .mockResolvedValueOnce([[
        { SEQ_IN_INDEX: 1, COLUMN_NAME: 'removed_at', NON_UNIQUE: 1, SUB_PART: null },
        { SEQ_IN_INDEX: 2, COLUMN_NAME: 'status', NON_UNIQUE: 1, SUB_PART: null },
      ], []])
    const connection = { query } as unknown as PoolConnection

    await runMigrationStatements(connection, '008_domain_pool_removal.sql', sql)
    await runMigrationStatements(connection, '008_domain_pool_removal.sql', sql)

    expect(query.mock.calls.filter(([statement]) => String(statement).startsWith('ALTER TABLE')).map(([statement]) => statement)).toEqual([
      'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at',
      'ALTER TABLE domains ADD INDEX idx_domains_pool (removed_at, status)',
      'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at',
      'ALTER TABLE domains ADD INDEX idx_domains_pool (removed_at, status)',
    ])
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'))
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INFORMATION_SCHEMA.STATISTICS'))
  })

  it('rejects a duplicate column whose definition does not match the migration', async () => {
    const duplicateColumn = Object.assign(new Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' })
    const connection = {
      query: vi.fn()
        .mockRejectedValueOnce(duplicateColumn)
        .mockResolvedValueOnce([[{ COLUMN_TYPE: 'datetime(3)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null }], []]),
    } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '008_domain_pool_removal.sql', 'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at')).rejects.toBe(duplicateColumn)
  })

  it('rejects a duplicate index whose definition does not match the migration', async () => {
    const duplicateIndex = Object.assign(new Error('duplicate index'), { code: 'ER_DUP_KEYNAME' })
    const connection = {
      query: vi.fn()
        .mockResolvedValueOnce([[], []])
        .mockRejectedValueOnce(duplicateIndex)
        .mockResolvedValueOnce([[
          { SEQ_IN_INDEX: 1, COLUMN_NAME: 'status', NON_UNIQUE: 1, SUB_PART: null },
          { SEQ_IN_INDEX: 2, COLUMN_NAME: 'removed_at', NON_UNIQUE: 1, SUB_PART: null },
        ], []]),
    } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '008_domain_pool_removal.sql', 'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at; ALTER TABLE domains ADD INDEX idx_domains_pool (removed_at, status)')).rejects.toBe(duplicateIndex)
  })

  it('does not hide unexpected migration failures', async () => {
    const failure = Object.assign(new Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' })
    const connection = { query: vi.fn().mockRejectedValue(failure) } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '009_other.sql', 'ALTER TABLE domains ADD COLUMN removed_at DATETIME(6)')).rejects.toBe(failure)
  })
})

describe('Light/Dark theme migration', () => {
  it('can be retried after the theme column was added before its marker', async () => {
    const sql = await readFile(new URL('./migrations/021_light_dark_theme.sql', import.meta.url), 'utf8')
    const duplicateColumn = Object.assign(new Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' })
    const query = vi.fn()
      .mockRejectedValueOnce(duplicateColumn)
      .mockResolvedValueOnce([[{ COLUMN_TYPE: "enum('light','dark')", IS_NULLABLE: 'NO', COLUMN_DEFAULT: 'light', EXTRA: '' }], []])
    const connection = { query } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '021_light_dark_theme.sql', sql)).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'), ['site_settings', 'theme_mode'])
  })
})
