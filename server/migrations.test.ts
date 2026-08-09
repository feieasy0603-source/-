import { readFile } from 'node:fs/promises'

import type { PoolConnection } from 'mysql2/promise'
import { describe, expect, it, vi } from 'vitest'
import { runMigrationStatements, runMigrationStatementsWithProgress } from './migration-runner.js'

describe('domain pool removal migration', () => {
  it('resumes after the last durably recorded statement', async () => {
    const query = vi.fn(async () => [[], []])
    const completed: number[] = []
    const connection = { query } as unknown as PoolConnection

    await runMigrationStatementsWithProgress(connection, '031_resume.sql', 'SELECT 1; SELECT 2; SELECT 3;', {
      completedStatements: new Set([0, 1]),
      onStatementComplete: async index => { completed.push(index) },
    })

    expect(query).toHaveBeenCalledOnce()
    expect(query).toHaveBeenCalledWith('SELECT 3')
    expect(completed).toEqual([2])
  })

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

describe('domain catalog profile migration', () => {
  it('can be retried after all profile columns and the portal index were added', async () => {
    const sql = await readFile(new URL('./migrations/027_domain_catalog_profile.sql', import.meta.url), 'utf8')
    const duplicateColumn = () => Object.assign(new Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' })
    const duplicateIndex = Object.assign(new Error('duplicate index'), { code: 'ER_DUP_KEYNAME' })
    const query = vi.fn()
      .mockRejectedValueOnce(duplicateColumn())
      .mockResolvedValueOnce([[{ COLUMN_TYPE: "enum('unknown','unfiled','filed')", IS_NULLABLE: 'NO', COLUMN_DEFAULT: 'unknown', EXTRA: '' }], []])
      .mockRejectedValueOnce(duplicateColumn())
      .mockResolvedValueOnce([[{ COLUMN_TYPE: 'varchar(120)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '' }], []])
      .mockRejectedValueOnce(duplicateColumn())
      .mockResolvedValueOnce([[{ COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '' }], []])
      .mockRejectedValueOnce(duplicateColumn())
      .mockResolvedValueOnce([[{ COLUMN_TYPE: 'tinyint(1)', IS_NULLABLE: 'NO', COLUMN_DEFAULT: '1', EXTRA: '' }], []])
      .mockRejectedValueOnce(duplicateIndex)
      .mockResolvedValueOnce([[
        { SEQ_IN_INDEX: 1, COLUMN_NAME: 'removed_at', NON_UNIQUE: 1, SUB_PART: null },
        { SEQ_IN_INDEX: 2, COLUMN_NAME: 'portal_visible', NON_UNIQUE: 1, SUB_PART: null },
        { SEQ_IN_INDEX: 3, COLUMN_NAME: 'status', NON_UNIQUE: 1, SUB_PART: null },
        { SEQ_IN_INDEX: 4, COLUMN_NAME: 'name', NON_UNIQUE: 1, SUB_PART: null },
      ], []])
    const connection = { query } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '027_domain_catalog_profile.sql', sql)).resolves.toBeUndefined()
    expect(query.mock.calls.filter(([statement]) => String(statement).startsWith('ALTER TABLE'))).toHaveLength(5)
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'), ['domains', 'portal_visible'])
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INFORMATION_SCHEMA.STATISTICS'), ['domains', 'idx_domains_portal'])
  })
})

describe('payment settings migration', () => {
  it('uses an idempotent singleton table and seed row', async () => {
    const sql = await readFile(new URL('./migrations/028_payment_settings.sql', import.meta.url), 'utf8')
    const query = vi.fn().mockResolvedValue([[], []])
    const connection = { query } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '028_payment_settings.sql', sql)).resolves.toBeUndefined()
    expect(query.mock.calls.map(([statement]) => String(statement))).toEqual(expect.arrayContaining([
      expect.stringContaining('CREATE TABLE IF NOT EXISTS payment_settings'),
      expect.stringContaining('INSERT IGNORE INTO payment_settings'),
    ]))
    expect(sql).toContain('credentials_ciphertext MEDIUMTEXT')
    expect(sql).toContain('public_base_url VARCHAR(255)')
  })

  it('retries the PC payment seller column and creates the refund message receipt table', async () => {
    const sql = await readFile(new URL('./migrations/029_alipay_pc_payment.sql', import.meta.url), 'utf8')
    const duplicateColumn = Object.assign(new Error('duplicate column'), { code: 'ER_DUP_FIELDNAME' })
    const query = vi.fn()
      .mockRejectedValueOnce(duplicateColumn)
      .mockResolvedValueOnce([[{ COLUMN_TYPE: 'varchar(32)', IS_NULLABLE: 'NO', COLUMN_DEFAULT: '', EXTRA: '' }], []])
      .mockResolvedValueOnce([[], []])
    const connection = { query } as unknown as PoolConnection

    await expect(runMigrationStatements(connection, '029_alipay_pc_payment.sql', sql)).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'), ['payment_settings', 'seller_id'])
    expect(query).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS alipay_message_receipts'))
  })

  it('adds manual review and cumulative refund tracking to payment transactions', async () => {
    const sql = await readFile(new URL('./migrations/030_payment_reconciliation.sql', import.meta.url), 'utf8')
    const query = vi.fn().mockResolvedValue([[], []])
    const connection = { query } as unknown as PoolConnection
    await expect(runMigrationStatements(connection, '030_payment_reconciliation.sql', sql)).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledWith(expect.stringContaining("manual_review"))
    expect(query).toHaveBeenCalledWith(expect.stringContaining('refunded_amount'))
  })
})

describe('admin operations migration', () => {
  it('is replayable when a process exits after DDL but before progress is recorded', async () => {
    const sql = await readFile(new URL('./migrations/032_admin_operations.sql', import.meta.url), 'utf8')
    const connection = { query: vi.fn(async () => [[], []]) } as unknown as PoolConnection
    let interrupted = false
    await expect(runMigrationStatementsWithProgress(connection, '032_admin_operations.sql', sql, { onStatementComplete: async () => { if (!interrupted) { interrupted = true; throw new Error('simulated crash after statement') } } })).rejects.toThrow('simulated crash')
    await expect(runMigrationStatements(connection, '032_admin_operations.sql', sql)).resolves.toBeUndefined()
    expect(sql.match(/CREATE TABLE IF NOT EXISTS/g)?.length).toBe(4)
    expect(sql).toContain('INSERT IGNORE INTO admin_role_assignments')
  })
})

describe('operations hardening migration', () => {
  it('uses an idempotent alert singleton and declares replay-validated search indexes', async () => {
    const sql = await readFile(new URL('./migrations/033_operations_hardening.sql', import.meta.url), 'utf8')
    const query = vi.fn().mockResolvedValue([[], []])
    await expect(runMigrationStatements({ query } as unknown as PoolConnection, '033_operations_hardening.sql', sql)).resolves.toBeUndefined()
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS operations_alert_settings')
    expect(sql).toContain('INSERT IGNORE INTO operations_alert_settings')
    expect(sql).toContain('webhook_ciphertext MEDIUMTEXT')
    expect(sql).toContain('idx_records_domain_host')
    expect(query.mock.calls.filter(([statement]) => String(statement).startsWith('ALTER TABLE'))).toHaveLength(4)
  })
})
