# Domain Pool Safe Removal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow administrators to remove an unused imported domain from the local saleable pool without deleting or modifying anything in Aliyun DNS.

**Architecture:** A focused administrator route resolves the domain's source, acquires the existing per-source operation lock, then revalidates and deletes the local row in one transaction. The React domain table derives obvious blockers from bootstrap state, presents an explicit confirmation dialog, calls the new endpoint, and refreshes bootstrap plus account counts after success.

**Tech Stack:** TypeScript, Express 5, MySQL 8, React, Vitest, Supertest, native `<dialog>`, existing `withSourceOperationLock` helper.

## Global Constraints

- Removing a domain must never call an Aliyun or other DNS Provider method.
- Removing a domain must never delete or modify an Aliyun domain or remote DNS record.
- Only Aliyun-imported domains are removable.
- Any customer, subscription, order, namespace, root grant, DNS request, or local DNS record blocks removal.
- The source operation lock must be acquired before the domain row lock.
- No new dependency, table, migration, or abstraction is added.
- Existing uncommitted account-selection UI work must be preserved.

---

### Task 1: Atomic Local Domain Removal Route

**Files:**
- Create: `server/routes/domain-assets.ts`
- Create: `server/domain-assets.test.ts`
- Modify: `server/app.ts:8-64`
- Test: `server/e2e.test.ts`

**Interfaces:**
- Consumes: `withSourceOperationLock(db: Pool, sourceId: number, work: (connection: PoolConnection) => Promise<T>): Promise<T>` from `server/aliyun-accounts.ts`.
- Produces: `domainAssetRoutes(db: Pool | null): Router` mounted at `/api/domains` and `removeDomainAsset(db: Pool, publicId: string, actorId: number | null): Promise<void>`.

- [ ] **Step 1: Write failing service tests for successful local-only removal and every blocker**

Create `server/domain-assets.test.ts` with a reusable fake pool/connection. The successful fixture must return, in order, the source lookup, `GET_LOCK`, locked domain row, zero dependency flags, audit insert, delete result, and `RELEASE_LOCK`.

```ts
import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'mysql2/promise'
import { removeDomainAsset } from './routes/domain-assets.js'

const clearDependencies = {
  has_orders: 0, has_subscriptions: 0, has_namespaces: 0,
  has_grants: 0, has_requests: 0, has_records: 0,
}

function fixture(overrides: {
  source?: Array<{ source_id: number; provider: string }>
  domain?: Partial<{ id: number; source_id: number; provider: string; name: string; customer_id: number | null; subscription_id: number | null }>
  dependencies?: Partial<typeof clearDependencies>
  affectedRows?: number
} = {}) {
  const sql: string[] = []
  const domain = { id: 11, source_id: 7, provider: 'aliyun', name: 'remove.example', customer_id: null, subscription_id: null, ...overrides.domain }
  const connection = {
    beginTransaction: vi.fn(async () => undefined), commit: vi.fn(async () => undefined), rollback: vi.fn(async () => undefined),
    release: vi.fn(), destroy: vi.fn(),
    query: vi.fn(async (statement: string) => {
      sql.push(statement)
      if (statement.includes('GET_LOCK')) return [[{ acquired: 1 }], []]
      if (statement.includes('RELEASE_LOCK')) return [[{ released: 1 }], []]
      if (statement.includes('FOR UPDATE')) return [[domain], []]
      if (statement.includes('has_orders')) return [[{ ...clearDependencies, ...overrides.dependencies }], []]
      if (statement.startsWith('DELETE FROM domains')) return [{ affectedRows: overrides.affectedRows ?? 1 }, []]
      return [[], []]
    }),
  }
  const db = {
    query: vi.fn(async () => [overrides.source ?? [{ source_id: 7, provider: 'aliyun' }], []]),
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool
  return { db, connection, sql }
}

describe('domain asset removal', () => {
  it('deletes only the local domain under its source lock', async () => {
    const { db, connection, sql } = fixture()

    await removeDomainAsset(db, 'domain/remove-me', 3)

    expect(sql.find(statement => statement.includes('FROM domains d'))).toContain('FOR UPDATE')
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(true)
    expect(sql.some(statement => statement.includes('INSERT INTO audit_logs'))).toBe(true)
    expect(connection.commit).toHaveBeenCalledOnce()
  })

  it.each([
    ['has_orders', '订单'], ['has_subscriptions', '订阅'],
    ['has_namespaces', '二级域名'], ['has_grants', '主域名授权'],
    ['has_requests', 'DNS 申请'], ['has_records', '解析记录'],
  ] as const)('rejects a domain with %s', async (field, label) => {
    const { db, connection } = fixture({ dependencies: { [field]: 1 } })

    await expect(removeDomainAsset(db, 'domain-1', 3)).rejects.toMatchObject({
      status: 409, code: 'DOMAIN_IN_USE', message: expect.stringContaining(label),
    })
    expect(connection.rollback).toHaveBeenCalledOnce()
  })

  it('rejects direct ownership and source changes', async () => {
    await expect(removeDomainAsset(fixture({ domain: { customer_id: 2 } }).db, 'domain-1', 3)).rejects.toMatchObject({ code: 'DOMAIN_IN_USE' })
    await expect(removeDomainAsset(fixture({ domain: { subscription_id: 4 } }).db, 'domain-1', 3)).rejects.toMatchObject({ code: 'DOMAIN_IN_USE' })
    await expect(removeDomainAsset(fixture({ source: [] }).db, 'missing', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_FOUND' })
    await expect(removeDomainAsset(fixture({ source: [{ source_id: 7, provider: 'manual' }] }).db, 'manual', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_REMOVABLE' })
    await expect(removeDomainAsset(fixture({ domain: { source_id: 8 } }).db, 'changed', 3)).rejects.toMatchObject({ code: 'DOMAIN_SOURCE_CHANGED' })
    await expect(removeDomainAsset(fixture({ affectedRows: 0 }).db, 'changed', 3)).rejects.toMatchObject({ code: 'DOMAIN_CHANGED' })
  })
})
```

Extend `server/routes.test.ts` to prove the route remains behind administrator authentication:

```ts
it('requires administrator authentication to remove a domain asset', async () => {
  const response = await request(createApp({ db: null })).delete('/api/domains/domain-1')
  expect(response.status).toBe(401)
  expect(response.body.error.code).toBe('UNAUTHORIZED')
})
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- --run server/domain-assets.test.ts`

Expected: FAIL because `server/routes/domain-assets.ts` does not exist.

- [ ] **Step 3: Implement the minimal transactional removal service and router**

Create `server/routes/domain-assets.ts` with these exact boundaries:

```ts
import { Router as createRouter, type Request } from 'express'
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import { withSourceOperationLock } from '../aliyun-accounts.js'
import { ApiError } from '../errors.js'

interface SourceLookup extends RowDataPacket { source_id: number; provider: string }
interface LockedDomain extends RowDataPacket {
  id: number; source_id: number; provider: string; name: string
  customer_id: number | null; subscription_id: number | null
}
interface Dependencies extends RowDataPacket {
  has_orders: number; has_subscriptions: number; has_namespaces: number
  has_grants: number; has_requests: number; has_records: number
}

const blockers: Array<[keyof Dependencies, string]> = [
  ['has_orders', '订单'], ['has_subscriptions', '订阅'],
  ['has_namespaces', '二级域名'], ['has_grants', '主域名授权'],
  ['has_requests', 'DNS 申请'], ['has_records', '解析记录'],
]

const dependencySql = `
  SELECT EXISTS(SELECT 1 FROM orders WHERE domain_id=?) AS has_orders,
         EXISTS(SELECT 1 FROM subscriptions WHERE domain_id=?) AS has_subscriptions,
         EXISTS(SELECT 1 FROM domain_namespaces WHERE domain_id=?) AS has_namespaces,
         EXISTS(SELECT 1 FROM root_domain_grants WHERE domain_id=?) AS has_grants,
         EXISTS(SELECT 1 FROM dns_change_requests WHERE domain_id=?) AS has_requests,
         EXISTS(SELECT 1 FROM dns_records WHERE domain_id=?) AS has_records`

async function removeOnConnection(connection: PoolConnection, publicId: string, sourceId: number, actorId: number | null) {
  await connection.beginTransaction()
  try {
    const [rows] = await connection.query<LockedDomain[]>(
      `SELECT d.id, d.source_id, d.name, d.customer_id, d.subscription_id, s.provider
       FROM domains d JOIN domain_sources s ON s.id=d.source_id
       WHERE d.public_id=? LIMIT 1 FOR UPDATE`, [publicId])
    const domain = rows[0]
    if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
    if (domain.source_id !== sourceId) throw new ApiError(409, 'DOMAIN_SOURCE_CHANGED', '域名来源正在变更，请稍后重试')
    if (domain.provider !== 'aliyun') throw new ApiError(409, 'DOMAIN_NOT_REMOVABLE', '仅阿里云导入域名可以移出域名池')
    if (domain.customer_id || domain.subscription_id) throw new ApiError(409, 'DOMAIN_IN_USE', '域名仍有关联客户或订阅，不能移除')

    const [dependencies] = await connection.query<Dependencies[]>(dependencySql, [domain.id, domain.id, domain.id, domain.id, domain.id, domain.id])
    const blocked = blockers.find(([field]) => Boolean(dependencies[0]?.[field]))
    if (blocked) throw new ApiError(409, 'DOMAIN_IN_USE', `域名仍有关联${blocked[1]}，不能移除`)

    await connection.query("INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'domain.removed', 'domain', ?, ?)", [actorId, publicId, JSON.stringify({ name: domain.name, sourceId })])
    const [deleted] = await connection.query<ResultSetHeader>('DELETE FROM domains WHERE id=?', [domain.id])
    if (deleted.affectedRows !== 1) throw new ApiError(409, 'DOMAIN_CHANGED', '域名已发生变化，请重试')
    await connection.commit()
  } catch (error) {
    await connection.rollback()
    throw error
  }
}

export async function removeDomainAsset(db: Pool, publicId: string, actorId: number | null): Promise<void> {
  const [rows] = await db.query<SourceLookup[]>('SELECT d.source_id, s.provider FROM domains d JOIN domain_sources s ON s.id=d.source_id WHERE d.public_id=? LIMIT 1', [publicId])
  const domain = rows[0]
  if (!domain) throw new ApiError(404, 'DOMAIN_NOT_FOUND', '域名不存在')
  if (domain.provider !== 'aliyun') throw new ApiError(409, 'DOMAIN_NOT_REMOVABLE', '仅阿里云导入域名可以移出域名池')
  await withSourceOperationLock(db, domain.source_id, connection => removeOnConnection(connection, publicId, domain.source_id, actorId))
}

export function domainAssetRoutes(db: Pool | null) {
  const router = createRouter()
  router.delete('/:domainId', async (request, response, next) => {
    try {
      if (!db) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '数据库暂不可用')
      await removeDomainAsset(db, String(request.params.domainId), (request as Request & { adminId?: number }).adminId ?? null)
      response.status(204).end()
    } catch (error) { next(error) }
  })
  return router
}
```

Mount `domainAssetRoutes(options.db)` at `/api/domains` after `requireAdmin` and before `dnsRoutes` in `server/app.ts`.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run: `npm test -- --run server/domain-assets.test.ts server/routes.test.ts`

Expected: all tests pass with zero Provider calls in domain-removal cases.

- [ ] **Step 5: Add a real-MySQL concurrency regression test**

In `server/e2e.test.ts`, insert an unused domain under `source-aliyun-a`, hold that source lock in a provider-backed sync, start `DELETE /api/domains/domain-remove-barrier`, then release the sync. Assert both requests finish serially, the domain is absent locally, and the provider's zone list still contains the domain.

```ts
const [removedRows] = await pool.query<mysql.RowDataPacket[]>("SELECT id FROM domains WHERE public_id='domain-remove-barrier'")
expect(removedRows).toEqual([])
expect(provider.zones.some(zone => zone.remoteId === 'zone-remove-barrier')).toBe(true)
```

Add a separate successful removal test with `vi.spyOn` wrappers around all five `DnsProvider` methods and assert none are called by the DELETE request:

```ts
const providerMethods = [
  vi.spyOn(provider, 'listZones'), vi.spyOn(provider, 'listRecords'),
  vi.spyOn(provider, 'createRecord'), vi.spyOn(provider, 'updateRecord'),
  vi.spyOn(provider, 'deleteRecord'),
]
expect((await barrierAdmin.delete('/api/domains/domain-remove-provider-free')).status).toBe(204)
for (const method of providerMethods) expect(method).not.toHaveBeenCalled()
```

- [ ] **Step 6: Run backend tests and commit**

Run: `npm test -- --run server/domain-assets.test.ts server/routes.test.ts server/e2e.test.ts`

Expected: all selected tests pass, including the source-lock barrier.

```bash
git add server/routes/domain-assets.ts server/domain-assets.test.ts server/e2e.test.ts server/app.ts
git commit -m "feat: safely remove domains from local pool"
```

---

### Task 2: API Client and Administrator Removal Flow

**Files:**
- Modify: `src/api/client.ts`
- Modify: `src/api/client.test.ts`
- Modify: `src/apps/AdminApp.tsx`
- Modify: `src/pages/admin/AdminDomains.tsx`
- Modify: `src/apps/entries.test.tsx`
- Modify: `src/styles.css`

**Interfaces:**
- Consumes: `DELETE /api/domains/:domainId` returning HTTP 204.
- Produces: `api.removeDomainAsset(domainId: string): Promise<void>`, `domainRemovalReason(state: PlatformState, domain: DomainAsset): string | undefined`, and `onRemoveDomain(domain: DomainAsset): Promise<void>`.

- [ ] **Step 1: Write failing client and removal-rule tests**

Extend `src/api/client.test.ts`:

```ts
await client.removeDomainAsset('domain/a')
expect(fetcher).toHaveBeenCalledWith('/api/domains/domain%2Fa', expect.objectContaining({ method: 'DELETE' }))
```

Extend `src/apps/entries.test.tsx` with a table-driven test for `domainRemovalReason`:

```ts
expect(domainRemovalReason(state, removable)).toBeUndefined()
expect(domainRemovalReason({ ...state, orders: [{ ...state.orders[0], domainId: removable.id }] }, removable)).toContain('订单')
expect(domainRemovalReason(state, { ...removable, sourceProvider: 'manual' })).toContain('阿里云')
expect(domainRemovalReason(state, { ...removable, recordCount: 1 })).toContain('解析记录')
```

Export `DomainRemovalModal` and assert its static markup names the domain, states that Aliyun data is retained, and exposes `取消` plus `确认移出` buttons:

```ts
const confirmation = renderToStaticMarkup(<DomainRemovalModal domain={removable} busy={false} error="" onClose={() => undefined} onConfirm={async () => undefined} />)
expect(confirmation).toContain(`移出 ${removable.name}`)
expect(confirmation).toContain('阿里云域名和线上解析记录不会被删除')
expect(confirmation).toContain('确认移出')
```

- [ ] **Step 2: Run focused frontend tests and verify RED**

Run: `npm test -- --run src/api/client.test.ts src/apps/entries.test.tsx`

Expected: FAIL because the client method and removal helper do not exist.

- [ ] **Step 3: Add the client method and conservative local blocker helper**

In `src/api/client.ts` add:

```ts
removeDomainAsset: (domainId: string) => request<void>(`/api/domains/${encodeURIComponent(domainId)}`, { method: 'DELETE' }),
```

In `src/pages/admin/AdminDomains.tsx` export:

```ts
export function domainRemovalReason(state: PlatformState, domain: DomainAsset): string | undefined {
  if (domain.sourceProvider !== 'aliyun') return '仅阿里云导入域名可以移出域名池'
  if (domain.customerId || domain.subscriptionId) return '域名仍有关联客户或订阅'
  if (state.orders.some(order => order.domainId === domain.id)) return '域名仍有关联订单'
  if (state.subscriptions.some(subscription => subscription.domainId === domain.id)) return '域名仍有关联订阅'
  if (domain.recordCount || state.records.some(record => record.domainId === domain.id)) return '域名仍有关联解析记录'
  return undefined
}
```

The backend remains authoritative for namespaces, grants, DNS requests, and concurrent changes.

- [ ] **Step 4: Add the confirmation dialog and row action**

Add `onRemoveDomain` to `AdminDomainsProps`, `removalDomain` state, `removalError` state, and a trash icon row action. Wrap blocked buttons in a titled `<span>` so mouse users still receive the blocker tooltip even though the button itself is disabled.

Export a focused `DomainRemovalModal` built from the existing `Modal`, then render it when `removalDomain` is set:

```tsx
export function DomainRemovalModal({ domain, busy, error, onClose, onConfirm }: {
  domain: DomainAsset; busy: boolean; error: string; onClose: () => void; onConfirm: () => Promise<void>
}) {
  return <Modal
  title={`移出 ${domain.name}`}
  description="只会从平台域名池移除；阿里云域名和线上解析记录不会被删除。"
  onClose={onClose}
  footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button variant="danger" loading={busy} onClick={onConfirm}>确认移出</Button>
  </>}
>{error && <div className="inline-error" role="alert">{error}</div>}确认移出后，可稍后从所属阿里云账号重新勾选导入。</Modal>
}
```

Use a dedicated submit function rather than the account-action `run()` helper, because `run()` intentionally catches errors and would close the modal after a failed deletion:

```tsx
async function confirmRemoval() {
  if (!removalDomain) return
  setBusyAction(`remove:${removalDomain.id}`)
  setRemovalError('')
  try {
    await props.onRemoveDomain(removalDomain)
    setRemovalDomain(undefined)
  } catch (error) {
    setRemovalError(error instanceof Error ? error.message : '域名移除失败')
  } finally {
    setBusyAction('')
  }
}
```

Keep the existing DNS-open action and use a compact `row-actions` container so desktop and 320px mobile layouts do not overflow.

- [ ] **Step 5: Wire AdminApp mutation and refresh**

Add this handler in `src/apps/AdminApp.tsx`:

```ts
async function removeDomain(domain: DomainAsset) {
  try {
    await api.removeDomainAsset(domain.id)
    setToast(`${domain.name} 已移出域名池`)
  } catch (error) {
    setToast(error instanceof Error ? error.message : '域名移除失败')
    throw error
  }
  try {
    await refreshDomainAssets()
  } catch {
    setToast(`${domain.name} 已移出，但列表刷新失败，请重新进入域名资产`)
  }
}
```

Pass `onRemoveDomain={removeDomain}` to `AdminDomains`. A failed mutation rejects and keeps the confirmation open; a successful mutation always resolves and closes it, even if the follow-up refresh fails. Preserve the account-mutation refresh semantics already being hardened in the dirty Task 6 work.

- [ ] **Step 6: Run focused tests and commit**

Run: `npm test -- --run src/api/client.test.ts src/apps/entries.test.tsx src/App.test.tsx`

Expected: all selected tests pass.

```bash
git add src/api/client.ts src/api/client.test.ts src/apps/AdminApp.tsx src/pages/admin/AdminDomains.tsx src/apps/entries.test.tsx src/styles.css
git commit -m "feat: remove unused domains from admin pool"
```

---

### Task 3: End-to-End Verification and Operational Finish

**Files:**
- Modify: `.superpowers/sdd/progress.md`

**Interfaces:**
- Consumes: completed backend route and administrator UI.
- Produces: browser-verified removal flow with services left running.

- [ ] **Step 1: Run complete automated verification**

Run:

```bash
npm test -- --run
npm run typecheck
npm run build
git diff --check
npm audit --omit=dev
```

Expected: tests, typecheck, build, diff check, and production dependency audit all exit zero.

- [ ] **Step 2: Verify the real local database flow**

Use a currently unused imported Aliyun domain or import one specifically for the test. In the administrator UI:

1. Open `域名资产`.
2. Confirm an associated domain has a disabled removal button and a meaningful tooltip.
3. Remove an unused domain and confirm the warning explicitly says Aliyun data is retained.
4. Confirm the domain disappears from the local pool and the source account count decreases.
5. Open the source account import list and confirm the same remote domain is now `可导入`.
6. Re-import it so the user's test data is restored.

- [ ] **Step 3: Verify responsive and accessible behavior**

Use browser viewports `1440x900`, `768x1024`, `390x844`, and `320x568`. Confirm the row actions, confirmation footer, error feedback, focus order, and touch targets do not overlap or overflow. Inspect the page console and network failures without reading cookies or browser storage.

- [ ] **Step 4: Request independent review and fix Critical/Important findings**

Review the diff from `f786b03` through the final feature commit against `docs/superpowers/specs/2026-07-22-domain-pool-removal-design.md`. Re-run the focused tests after every accepted fix.

- [ ] **Step 5: Record progress and commit final corrections**

Add the completed task, verification commands, browser matrix, and review result to `.superpowers/sdd/progress.md`.

```bash
git add .superpowers/sdd/progress.md
git commit -m "docs: record domain removal verification"
```

- [ ] **Step 6: Restart and leave services running**

Run `npm run dev:server` and `npm run dev` in persistent sessions. Verify:

```text
GET http://127.0.0.1:4173/api/health -> {"ok":true}
GET http://127.0.0.1:5173/admin.html -> HTTP 200
```

Report the administrator URL and account without exposing AccessKeys or credential-encryption values.
