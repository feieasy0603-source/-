# Domain Pool Removal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow every domain to leave the saleable pool while preserving business history, with an explicit choice to keep or delete all Aliyun DNS records.

**Architecture:** Add a nullable `domains.removed_at` tombstone and filter it only from inventory and new-sale paths; historical joins continue using the retained domain row. Preserve-mode removal only sets the tombstone, while delete-mode resolves the owning provider, reconciles each remote deletion with local DNS state, and tombstones the domain only after all remaining remote records are gone. Explicit re-import clears the tombstone and refreshes records; ordinary sync never clears it.

**Tech Stack:** TypeScript, Express, React 19, MySQL 8, mysql2, Vitest, Supertest, Vite, Lucide React.

## Global Constraints

- Existing orders, subscriptions, customers, namespaces, grants, DNS requests, and audit history must not be deleted or detached.
- Preserve mode is the default and must not call Aliyun.
- Delete mode means deleting all current Aliyun DNS records, not merely local rows.
- Disabled accounts, unavailable credentials, and non-Aliyun sources cannot use delete mode, but can always use preserve mode.
- Removed domains must be unavailable to every new-sale or new-grant path, including stale clients and concurrent requests.
- Ordinary source sync must not restore removed domains; explicit selection in the import list may restore them.
- Do not perform destructive browser verification against a real domain; use fake providers and automated integration data.
- Reuse the existing source lock, DNS compensation helpers, `Modal`, `Button`, form controls, and Lucide icons; add no dependency.
- UI remains WCAG 2.2 AA, keyboard operable, mobile-safe, and consistent with `PRODUCT.md` and `DESIGN.md`.

---

## File Map

- Create `server/migrations/008_domain_pool_removal.sql`: additive tombstone column and pool-query index.
- Modify `server/platform-data.ts`: hide removed domains and their local DNS cache from inventory while retaining order/subscription history.
- Modify `server/order-integrity.ts`: reject removed domains at the shared order creation boundary.
- Modify `server/routes/portal-domains.ts`: hide removed sale inventory and reject stale availability requests.
- Modify `server/routes/grants.ts`: reject new root grants for removed domains while preserving existing grants.
- Modify `server/routes/domain-assets.ts`: implement preserve/delete removal modes and audit details.
- Modify `server/app.ts`: inject the provider resolver into domain removal routes.
- Modify `server/routes/domain-sources.ts`: expose removed zones as restorable, exclude them from sync, and restore them explicitly.
- Modify `server/aliyun-accounts.ts`: return a safe DNS-management capability without failing the entire account list when one credential envelope is unavailable.
- Modify `src/domain/types.ts`: add DNS action, account capability, restorable zone state, and restored import results.
- Modify `src/api/client.ts`: send the DNS action on removal.
- Modify `src/apps/AdminApp.tsx`: pass the action and show precise success feedback.
- Modify `src/pages/admin/AdminDomains.tsx`: always-open removal action and the two-mode confirmation UI.
- Modify `src/pages/admin/accountSelection.ts`: treat restored domains as completed imports in selection cleanup.
- Modify `src/styles.css`: removal choice, summary, risk acknowledgement, focus, and mobile layout styles.
- Test `server/domain-assets.test.ts`, `server/domain-sources.test.ts`, `server/e2e.test.ts`, and `src/apps/entries.test.tsx`.

---

### Task 1: Tombstone Schema And New-Business Guards

**Files:**
- Create: `server/migrations/008_domain_pool_removal.sql`
- Modify: `server/platform-data.ts`
- Modify: `server/order-integrity.ts`
- Modify: `server/routes/portal-domains.ts`
- Modify: `server/routes/grants.ts`
- Test: `server/e2e.test.ts`

**Interfaces:**
- Produces: `domains.removed_at DATETIME(6) NULL` where `NULL` means in-pool and non-`NULL` means removed.
- Produces: every new-sale lookup requires `d.removed_at IS NULL`.
- Preserves: order/subscription/history queries intentionally do not filter `removed_at`.

- [ ] **Step 1: Write the failing migration and visibility tests**

Add an integration case inside the main sequential API suite in `server/e2e.test.ts`:

```ts
it('hides a removed domain from inventory and new sales while preserving history', async () => {
  await pool.query("UPDATE domains SET removed_at=UTC_TIMESTAMP(6) WHERE public_id='domain-1'")
  try {
    const bootstrap = (await admin.get('/api/bootstrap')).body
    expect(bootstrap.domains.some((domain: { id: string }) => domain.id === 'domain-1')).toBe(false)
    expect(bootstrap.orders.some((order: { domainId: string }) => order.domainId === 'domain-1')).toBe(true)
    expect(bootstrap.subscriptions.some((subscription: { domainId: string }) => subscription.domainId === 'domain-1')).toBe(true)
    expect((await first.get('/api/portal/domains')).body.some((domain: { id: string }) => domain.id === 'domain-1')).toBe(false)

    const staleOrder = await admin.post('/api/orders').send({
      customerId: 'customer-1', domainId: 'domain-1', plan: 'root', cycle: 'monthly',
    })
    expect(staleOrder.status).toBe(404)
    expect(staleOrder.body.error.code).toBe('DOMAIN_NOT_FOUND')
  } finally {
    await pool.query("UPDATE domains SET removed_at=NULL WHERE public_id='domain-1'")
  }
})
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run:

```bash
npm test -- --run server/e2e.test.ts -t "removed domain"
```

Expected: FAIL because migration 008 does not exist and current managed-domain queries do not check `removed_at`.

- [ ] **Step 3: Add the migration and minimal query filters**

Create `server/migrations/008_domain_pool_removal.sql`:

```sql
ALTER TABLE domains
  ADD COLUMN removed_at DATETIME(6) NULL AFTER synced_at,
  ADD INDEX idx_domains_pool (removed_at, status);
```

In `server/platform-data.ts`, replace only the inventory, record-cache, and error-domain SQL strings with these predicates:

```ts
db.query<RowDataPacket[]>('SELECT d.public_id, d.remote_id, d.name, d.status, c.public_id AS customer_public_id, s.public_id AS subscription_public_id, d.record_count, d.synced_at, ds.public_id AS source_public_id, ds.name AS source_name, ds.provider AS source_provider, ds.status AS source_status FROM domains d JOIN domain_sources ds ON ds.id=d.source_id LEFT JOIN customers c ON c.id = d.customer_id LEFT JOIN subscriptions s ON s.id = d.subscription_id WHERE d.removed_at IS NULL ORDER BY d.id')
db.query<RowDataPacket[]>('SELECT r.public_id, d.public_id AS domain_public_id, r.remote_id, r.type, r.host, r.value, r.ttl, r.priority, r.enabled, r.updated_at, r.source FROM dns_records r JOIN domains d ON d.id = r.domain_id WHERE d.removed_at IS NULL ORDER BY r.updated_at DESC')
db.query<RowDataPacket[]>("SELECT name FROM domains WHERE status='error' AND removed_at IS NULL ORDER BY name")
```

Use these exact lookup conditions at the new-business boundaries:

```ts
// server/order-integrity.ts
WHERE d.public_id=? AND d.removed_at IS NULL LIMIT 1 FOR UPDATE
WHERE d.id=? AND d.removed_at IS NULL LIMIT 1 FOR UPDATE

// server/routes/portal-domains.ts
WHERE d.removed_at IS NULL AND d.status='available' AND ds.provider='aliyun' AND ds.status='connected'
WHERE d.public_id=? AND d.removed_at IS NULL AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1

// server/routes/grants.ts
WHERE d.public_id=? AND d.removed_at IS NULL AND d.status='available' AND ds.provider='aliyun' AND ds.status='connected' LIMIT 1 FOR UPDATE
```

Do not add the predicate to existing namespace/grant accessors or order/subscription history queries.

- [ ] **Step 4: Run the focused tests and verify GREEN**

Run:

```bash
npm test -- --run server/e2e.test.ts -t "removed domain"
```

Expected: PASS, with removed inventory hidden and historical rows still returned.

- [ ] **Step 5: Commit the schema and guard boundary**

```bash
git add server/migrations/008_domain_pool_removal.sql server/platform-data.ts server/order-integrity.ts server/routes/portal-domains.ts server/routes/grants.ts server/e2e.test.ts
git commit -m "feat: add domain pool tombstones"
```

---

### Task 2: Preserve-Mode Soft Removal

**Files:**
- Modify: `server/routes/domain-assets.ts`
- Test: `server/domain-assets.test.ts`

**Interfaces:**
- Produces initially: `removeDomainAsset(db, publicId, actorId)` soft-removes any source without contacting a provider; Task 3 extends this exact function with provider and DNS-action parameters.
- Produces: idempotent `204` behavior for an already removed domain.
- Produces: `domain.removed` audit details with `dnsAction: 'preserve'` and relationship counts.

- [ ] **Step 1: Replace physical-delete expectations with failing soft-removal tests**

Update the fixture to return a locked domain with `removed_at`, `record_count`, and a relationship summary. Add:

```ts
it.each(['has_orders', 'has_subscriptions', 'has_namespaces', 'has_grants', 'has_requests'] as const)(
  'soft-removes a domain even when %s is present',
  async field => {
    const { db, sql, connection } = fixture({ dependencies: { [field]: 1 } })
    await expect(removeDomainAsset(db, 'domain-1', 3)).resolves.toBeUndefined()
    expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
    expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(false)
    expect(connection.commit).toHaveBeenCalledOnce()
  },
)

it('soft-removes an active manual domain without provider access', async () => {
  const { db, sql } = fixture({ domain: { provider: 'manual', source_status: 'connected' } })
  await removeDomainAsset(db, 'manual-active', 3)
  expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
})

it('treats an already removed domain as an idempotent success', async () => {
  const { db, sql } = fixture({ domain: { removed_at: new Date() } })
  await removeDomainAsset(db, 'already-removed', 3)
  expect(sql.some(statement => statement.includes('INSERT INTO audit_logs'))).toBe(false)
})
```

- [ ] **Step 2: Run the backend unit test and verify RED**

Run:

```bash
npm test -- --run server/domain-assets.test.ts
```

Expected: FAIL because blockers and `DELETE FROM domains` still implement physical deletion.

- [ ] **Step 3: Implement the smallest preserve-mode transaction**

In `server/routes/domain-assets.ts`:

```ts
interface LockedDomain extends RowDataPacket {
  id: number
  source_id: number
  provider: string
  source_status: string
  name: string
  customer_id: number | null
  subscription_id: number | null
  record_count: number
  removed_at: Date | null
}

interface RelationshipSummary extends RowDataPacket {
  order_count: number
  subscription_count: number
  namespace_count: number
  grant_count: number
  request_count: number
}
```

Delete `removableSource`, `Dependencies`, `blockers`, and the blocker exception. Under the existing source lock:

```ts
if (domain.removed_at) {
  await connection.commit()
  return
}

const detail = {
  name: domain.name,
  sourceId,
  dnsAction: 'preserve',
  recordCount: Number(domain.record_count),
  relationships: {
    orders: Number(summary.order_count),
    subscriptions: Number(summary.subscription_count),
    namespaces: Number(summary.namespace_count),
    grants: Number(summary.grant_count),
    requests: Number(summary.request_count),
  },
}
await connection.query(
  "INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, detail) VALUES ('admin', ?, 'domain.removed', 'domain', ?, ?)",
  [actorId, publicId, JSON.stringify(detail)],
)
const [updated] = await connection.query<ResultSetHeader>(
  'UPDATE domains SET removed_at=UTC_TIMESTAMP(6) WHERE id=? AND removed_at IS NULL',
  [domain.id],
)
if (updated.affectedRows !== 1) throw new ApiError(409, 'DOMAIN_CHANGED', '域名已发生变化，请重试')
```

Keep the source-change check and transaction rollback behavior.

- [ ] **Step 4: Run the unit test and verify GREEN**

Run:

```bash
npm test -- --run server/domain-assets.test.ts
```

Expected: PASS with no `DELETE FROM domains` call.

- [ ] **Step 5: Commit preserve-mode removal**

```bash
git add server/routes/domain-assets.ts server/domain-assets.test.ts
git commit -m "feat: soft-remove domain assets"
```

---

### Task 3: Explicit Remote DNS Deletion

**Files:**
- Modify: `server/routes/domain-assets.ts`
- Modify: `server/app.ts`
- Modify: `src/domain/types.ts`
- Modify: `src/api/client.ts`
- Test: `server/domain-assets.test.ts`

**Interfaces:**
- Produces: `type DomainRemovalDnsAction = 'preserve' | 'delete'`.
- Produces: `removeDomainAsset(db, providers, publicId, actorId, dnsAction): Promise<{ deletedRecords: number }>`.
- Produces: `DELETE /api/domains/:domainId?dns=preserve|delete`, defaulting to `preserve`.
- Consumes: `DnsProviderResolver.withDomainProvider`, `DnsProvider.listRecords`, `compensateDelete`, and `dnsTransactionOnConnection`.

- [ ] **Step 1: Add failing action-validation and provider tests**

Add parser coverage in `server/domain-assets.test.ts`:

```ts
expect(domainRemovalDnsAction(undefined)).toBe('preserve')
expect(domainRemovalDnsAction('preserve')).toBe('preserve')
expect(domainRemovalDnsAction('delete')).toBe('delete')
expect(() => domainRemovalDnsAction('unknown')).toThrowError(expect.objectContaining({ code: 'INVALID_INPUT' }))
```

Define the resolver fixture and add provider behavior in `server/domain-assets.test.ts`:

```ts
function provider(overrides: Partial<DnsProvider> = {}): DnsProvider {
  return {
    listZones: vi.fn(async () => []),
    listRecords: vi.fn(async () => []),
    createRecord: vi.fn(),
    updateRecord: vi.fn(),
    deleteRecord: vi.fn(async () => undefined),
    ...overrides,
  } as DnsProvider
}

function providerResolver(dns = provider()): DnsProviderResolver {
  return {
    withDomainProvider: vi.fn(async (_domainId, work) => work(dns)),
    withSourceProvider: vi.fn(async (_sourceId, work) => work(dns)),
  }
}

it('preserves DNS without resolving a provider', async () => {
  const { db } = fixture()
  const providers = providerResolver()
  await removeDomainAsset(db, providers, 'domain-1', 3, 'preserve')
  expect(providers.withDomainProvider).not.toHaveBeenCalled()
})

it('deletes fresh remote records before soft-removing the domain', async () => {
  const { db, sql } = fixture()
  const dns = provider({
    listRecords: vi.fn(async () => [
      { remoteId: 'rr-1', type: 'A', host: '@', value: '192.0.2.1', ttl: 600 },
      { remoteId: 'rr-2', type: 'TXT', host: '@', value: 'verify', ttl: 600 },
    ]),
  })
  await removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, 'delete')
  expect(dns.deleteRecord).toHaveBeenCalledTimes(2)
  expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(true)
})

it('keeps the domain in-pool when a later remote deletion fails', async () => {
  const { db, sql } = fixture()
  const dns = provider({ deleteRecord: vi.fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new ApiError(502, 'PROVIDER_ERROR', 'delete failed')) })
  await expect(removeDomainAsset(db, providerResolver(dns), 'domain-1', 3, 'delete'))
    .rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
  expect(sql.some(statement => statement.startsWith('UPDATE domains SET removed_at'))).toBe(false)
})
```

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```bash
npm test -- --run server/domain-assets.test.ts
```

Expected: FAIL because the route has no action parser/provider injection and delete mode is absent.

- [ ] **Step 3: Implement the action parser and provider-backed loop**

In `server/routes/domain-assets.ts`:

```ts
export type DomainRemovalDnsAction = 'preserve' | 'delete'

export function domainRemovalDnsAction(value: unknown): DomainRemovalDnsAction {
  if (value === undefined || value === 'preserve') return 'preserve'
  if (value === 'delete') return 'delete'
  throw new ApiError(400, 'INVALID_INPUT', '解析处理方式无效')
}
```

For delete mode, resolve the provider for the locked domain, fetch fresh records, and process each record sequentially. `withDomainProvider` already holds the source operation lock for the full callback, so none of the helpers called from that callback may acquire the source lock again:

```ts
const zone = { remoteId: domain.remote_id, name: domain.name }
const records = await provider.listRecords(zone)
let deletedRecords = 0
for (const record of records) {
  await compensateDelete({
    provider,
    zone,
    remoteId: record.remoteId,
    previous: record,
    remove: () => deleteLocalRecord(db, domain.id, record.remoteId),
    restoreRemoteId: replacementId => restoreLocalRemoteId(db, domain.id, record.remoteId, replacementId),
    markError: () => markDomainDnsError(db, domain.id),
  })
  deletedRecords += 1
}
await softRemoveAfterProviderLock(db, publicId, domain.source_id, actorId, 'delete', records.length, deletedRecords)
return { deletedRecords }
```

Implement the local helpers with the existing DNS transaction primitive:

```ts
async function deleteLocalRecord(db: Pool, domainId: number, remoteId: string): Promise<void> {
  const connection = await db.getConnection()
  try {
    await dnsTransactionOnConnection(connection, async local => {
      await local.query('DELETE FROM dns_records WHERE domain_id=? AND remote_id=?', [domainId, remoteId])
      await local.query('UPDATE domains SET record_count=(SELECT COUNT(*) FROM dns_records WHERE domain_id=?) WHERE id=?', [domainId, domainId])
    })
  } finally {
    connection.release()
  }
}

async function restoreLocalRemoteId(db: Pool, domainId: number, previousRemoteId: string, replacementRemoteId: string): Promise<void> {
  await db.query('UPDATE dns_records SET remote_id=? WHERE domain_id=? AND remote_id=?', [replacementRemoteId, domainId, previousRemoteId])
}

async function markDomainDnsError(db: Pool, domainId: number): Promise<void> {
  await db.query("UPDATE domains SET status='error', error_source='dns' WHERE id=?", [domainId])
}
```

`softRemoveAfterProviderLock` opens a database transaction, locks the domain row, rechecks `source_id` and `removed_at`, reads the relationship summary, writes the audit row with `remoteRecordCount` and `deletedRecords`, updates `removed_at`, and commits. It must not call `withSourceOperationLock`, because `withDomainProvider` still owns that lock. Preserve mode continues through `withSourceOperationLock`, returns `{ deletedRecords: 0 }`, and never resolves the provider. Pass `providerResolver` from `server/app.ts`:

```ts
app.use('/api/domains', requireAdmin(options.db, config.sessionSecret), domainAssetRoutes(options.db, providerResolver))
```

Parse `request.query.dns`, return `204`, and keep the backend as the authority for disabled/unmanaged/unavailable sources.

Update `src/api/client.ts`:

```ts
removeDomainAsset: (domainId: string, dns: DomainRemovalDnsAction) =>
  request<void>(`/api/domains/${encodeURIComponent(domainId)}?dns=${dns}`, { method: 'DELETE' }),
```

- [ ] **Step 4: Run focused tests and verify GREEN**

Run:

```bash
npm test -- --run server/domain-assets.test.ts
```

Expected: PASS; preserve mode has zero provider calls, delete mode uses fresh remote records, and partial failure leaves `removed_at` unset.

- [ ] **Step 5: Commit remote deletion mode**

```bash
git add server/routes/domain-assets.ts server/app.ts server/domain-assets.test.ts src/domain/types.ts src/api/client.ts
git commit -m "feat: choose DNS handling during domain removal"
```

---

### Task 4: Sync Tombstones And Explicit Restoration

**Files:**
- Modify: `server/routes/domain-sources.ts`
- Modify: `src/domain/types.ts`
- Modify: `src/pages/admin/accountSelection.ts`
- Test: `server/domain-sources.test.ts`
- Test: `server/e2e.test.ts`
- Test: `src/apps/entries.test.tsx`

**Interfaces:**
- Produces: `AliyunZoneChoice.state` includes `'removed'`.
- Produces: `ImportDomainsResult.restored: string[]`.
- Produces: import of a removed exact match clears `removed_at` on the same domain ID and refreshes local DNS rows.
- Preserves: sync only processes `removed_at IS NULL` rows.

- [ ] **Step 1: Write failing sync and restoration tests**

In `server/domain-sources.test.ts`, include `removed_at` in local row fixtures and assert:

```ts
expect(zoneChoices(sourceId, zones, domains)).toContainEqual({
  remoteId: 'zone-removed', name: 'removed.example', state: 'removed',
})
```

In `server/e2e.test.ts`:

```ts
it('does not sync removed domains and restores them only by explicit import', async () => {
  await pool.query("UPDATE domains SET removed_at=UTC_TIMESTAMP(6) WHERE public_id='domain-1'")
  dns.zones = [{ remoteId: 'zone-1', name: 'example.com' }]
  dns.records = [{ remoteId: 'rr-current', type: 'A', host: '@', value: '192.0.2.8', ttl: 600 }]

  await admin.post('/api/domain-sources/aliyun/source-aliyun-a/sync').send()
  const [stillRemoved] = await pool.query<(mysql.RowDataPacket & { removed_at: Date | null })[]>(
    "SELECT removed_at FROM domains WHERE public_id='domain-1'",
  )
  expect(stillRemoved[0].removed_at).not.toBeNull()

  const restored = await admin.post('/api/domain-sources/aliyun/source-aliyun-a/import')
    .send({ remoteIds: ['zone-1'] })
  expect(restored.body.restored).toEqual(['example.com'])
  expect((await admin.get('/api/bootstrap')).body.domains.some((domain: { id: string }) => domain.id === 'domain-1')).toBe(true)
})
```

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```bash
npm test -- --run server/domain-sources.test.ts server/e2e.test.ts src/apps/entries.test.tsx -t "removed|restor"
```

Expected: FAIL because removed rows are currently treated as imported and sync includes every source row.

- [ ] **Step 3: Implement removed ownership and explicit restore**

Extend `LocalDomainRow` with `removed_at: Date | null` and `ZoneOwnership` with:

```ts
| { state: 'removed'; domain: LocalDomainRow }
```

When an exact source/remote or same-source/name match has `removed_at`, return `removed`. Extend the result:

```ts
const result: ImportDomainsResult = {
  imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [],
}
```

For `removed`, use this concrete cache refresh helper and branch:

```ts
async function refreshLocalRecords(connection: PoolConnection, provider: DnsProvider, domainId: number, zone: TrustedZone): Promise<void> {
  const records = await provider.listRecords({ remoteId: zone.remoteId, name: zone.name })
  await connection.query('DELETE FROM dns_records WHERE domain_id=?', [domainId])
  for (const record of records) {
    await connection.query(
      "INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, priority, enabled, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'provider')",
      [`record-${randomUUID()}`, domainId, record.remoteId, record.type, record.host, record.value, record.ttl, record.priority ?? null],
    )
  }
  await connection.query('UPDATE domains SET record_count=? WHERE id=?', [records.length, domainId])
}

```

```ts
await connection.query(
  "UPDATE domains SET removed_at=NULL, remote_id=?, name=?, synced_at=UTC_TIMESTAMP(6), status=IF(customer_id IS NULL,'available','assigned'), error_source=NULL WHERE id=?",
  [zone.remoteId, zone.name, state.domain.id],
)
await refreshLocalRecords(connection, provider, state.domain.id, zone)
result.restored.push(zone.name)
```

Pass the already-resolved provider into `importSelectedDomains`. `refreshLocalRecords` must replace local DNS cache rows for only the restored domain and recalculate `record_count` in the same transaction.

Change sync attachment queries to:

```sql
SELECT remote_id FROM domains WHERE source_id=? AND removed_at IS NULL
```

and ensure sync status updates include `removed_at IS NULL`.

Update TypeScript unions, `isSelectableZone`, import status labels, import outcome formatting, and selection cleanup for `restored`. `ImportDomainsResult` is exactly `{ imported: string[]; reconnected: string[]; restored: string[]; alreadyImported: string[]; conflicts: Array<{ remoteId: string; name: string; sourceName: string }> }` in both server and client types.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run:

```bash
npm test -- --run server/domain-sources.test.ts server/e2e.test.ts src/apps/entries.test.tsx -t "removed|restor"
```

Expected: PASS; sync leaves tombstones intact, explicit import restores the original row, and DNS cache matches the provider.

- [ ] **Step 5: Commit restoration semantics**

```bash
git add server/routes/domain-sources.ts server/domain-sources.test.ts server/e2e.test.ts src/domain/types.ts src/pages/admin/accountSelection.ts src/apps/entries.test.tsx
git commit -m "feat: restore explicitly reimported domains"
```

---

### Task 5: Account Capability And Removal Confirmation UI

**Files:**
- Modify: `server/aliyun-accounts.ts`
- Modify: `server/aliyun-accounts.test.ts`
- Modify: `src/domain/types.ts`
- Modify: `src/apps/AdminApp.tsx`
- Modify: `src/pages/admin/AdminDomains.tsx`
- Modify: `src/styles.css`
- Test: `src/apps/entries.test.tsx`

**Interfaces:**
- Produces: `AliyunAccount.dnsManagementAvailable: boolean`.
- Produces: `AdminDomains.onRemoveDomain(domain, dnsAction)`.
- Produces: `DomainRemovalModal` with preserve/delete radio modes and delete acknowledgement.
- Consumes: `DomainRemovalDnsAction` and `api.removeDomainAsset(domainId, dnsAction)`.

- [ ] **Step 1: Write failing capability and modal tests**

In `server/aliyun-accounts.test.ts`, verify an unavailable credential envelope does not hide all accounts:

```ts
expect(await repository.list()).toContainEqual(expect.objectContaining({
  id: 'source-unavailable',
  maskedAccessKeyId: '凭据不可用',
  dnsManagementAvailable: false,
}))
```

In `src/apps/entries.test.tsx`, add this fixture before the new assertions, replace the disabled-order assertion, and add:

```ts
function domainProps(state = createDemoState()): Parameters<typeof AdminDomains>[0] {
  return {
    state,
    accounts: [],
    onOpenDns: () => undefined,
    onSaveAccount: async () => undefined,
    onTestAccount: async () => undefined,
    onSetAccountStatus: async () => undefined,
    onDeleteAccount: async () => undefined,
    onSyncAccount: async () => undefined,
    onLoadZones: async () => [],
    onImportDomains: async () => ({ imported: [], reconnected: [], restored: [], alreadyImported: [], conflicts: [] }),
    onRemoveDomain: async () => undefined,
  }
}

it('allows every domain to open removal confirmation', () => {
  const html = renderToStaticMarkup(<AdminDomains {...domainProps(createDemoState())} />)
  expect(html).not.toContain('无法移出 nimbus.cn')
  expect(html).toContain('aria-label="移出 nimbus.cn"')
})

it('defaults to preserving DNS and explains disabled remote deletion', () => {
  const html = renderToStaticMarkup(
    <DomainRemovalModal
      domain={createDemoState().domains[0]}
      orderCount={1}
      subscriptionCount={1}
      deleteDnsAvailable={false}
      deleteDnsReason="阿里云账号已停用"
      busy={false}
      error=""
      onClose={() => undefined}
      onConfirm={async () => undefined}
    />,
  )
  expect(html).toContain('保留线上解析')
  expect(html).toContain('阿里云账号已停用')
  expect(html).toContain('移出并保留解析')
  expect(html).toContain('订单')
  expect(html).toContain('订阅')
})

expect(domainRemovalSubmitDisabled('delete', false, true, false)).toBe(true)
expect(domainRemovalSubmitDisabled('delete', true, true, false)).toBe(false)
```

- [ ] **Step 2: Run account and UI tests and verify RED**

Run:

```bash
npm test -- --run server/aliyun-accounts.test.ts src/apps/entries.test.tsx
```

Expected: FAIL because account capability, always-enabled removal, two modes, and acknowledgement do not exist.

- [ ] **Step 3: Implement safe capability reporting**

Add `dnsManagementAvailable` to account summaries. In `MySqlAliyunAccountRepository.list()`, decrypt each row independently:

```ts
let accessKeyId: string | undefined
try { accessKeyId = this.vault.decrypt(envelope(row)).accessKeyId } catch { accessKeyId = undefined }
return {
  id: row.id,
  name: row.name,
  status: row.status,
  maskedAccessKeyId: accessKeyId ? maskAccessKeyId(accessKeyId) : '凭据不可用',
  dnsManagementAvailable: Boolean(accessKeyId && row.status === 'connected'),
  domainCount: Number(row.domain_count),
  ...(lastSyncAt ? { lastSyncAt } : {}),
  ...(row.last_error ? { lastError: row.last_error } : {}),
}
```

Create/update/summary responses set the same boolean from known decryptable credentials and source status.

- [ ] **Step 4: Implement the confirmation interaction**

Remove order/subscription/source blocking from the row action. Derive account capability from `domain.sourceId` and `accounts`.

Use these pure rules:

```ts
export function domainRemovalSubmitDisabled(
  action: DomainRemovalDnsAction,
  acknowledged: boolean,
  deleteDnsAvailable: boolean,
  busy: boolean,
) {
  return busy || (action === 'delete' && (!deleteDnsAvailable || !acknowledged))
}
```

`DomainRemovalModal` keeps `action` (default `preserve`) and `acknowledged` state, renders:

```tsx
<fieldset className="removal-options">
  <legend>线上解析处理</legend>
  <label className="removal-option">
    <input type="radio" name="dns-action" value="preserve" checked={action === 'preserve'} onChange={() => setAction('preserve')} />
    <span><strong>保留线上解析</strong><small>域名移出后，阿里云 DNS 继续运行。</small></span>
  </label>
  <label className="removal-option">
    <input type="radio" name="dns-action" value="delete" checked={action === 'delete'} disabled={!deleteDnsAvailable} onChange={() => setAction('delete')} />
    <span><strong>删除线上解析</strong><small>{deleteDnsAvailable ? '删除阿里云当前全部 DNS 记录。' : deleteDnsReason}</small></span>
  </label>
</fieldset>
```

When `action === 'delete'`, render a danger-toned checkbox labelled `我了解该域名解析将立即停止`. The footer label is dynamic and submit is disabled by `domainRemovalSubmitDisabled`.

Show an unframed relationship summary for order, subscription, and record counts. Keep touch targets at least 44px, preserve visible focus, and add no nested cards.

Update `AdminApp.removeDomain(domain, action)` to send the action and show one of:

```ts
`${domain.name} 已移出，线上解析已保留`
`${domain.name} 的线上解析已删除并移出域名池`
```

- [ ] **Step 5: Run account and UI tests and verify GREEN**

Run:

```bash
npm test -- --run server/aliyun-accounts.test.ts src/apps/entries.test.tsx
```

Expected: PASS with all row removal buttons enabled and delete mode gated by capability plus acknowledgement.

- [ ] **Step 6: Commit the management UI**

```bash
git add server/aliyun-accounts.ts server/aliyun-accounts.test.ts src/domain/types.ts src/apps/AdminApp.tsx src/pages/admin/AdminDomains.tsx src/styles.css src/apps/entries.test.tsx
git commit -m "feat: add DNS-aware domain removal confirmation"
```

---

### Task 6: End-To-End Safety And Browser Verification

**Files:**
- Modify: `server/e2e.test.ts`
- Verify without additional production-file changes after Tasks 1-5

**Interfaces:**
- Verifies the complete HTTP contract, source locking, audit detail, inventory behavior, restoration, and responsive interaction.

- [ ] **Step 1: Add complete HTTP integration cases**

Use isolated test domains and `MemoryDnsProvider` only. Add spies with `vi.spyOn`, insert each domain under `source-aliyun-a`, and clean each case in `finally`. Add these concrete assertions (the existing fixture supplies logged-in `admin`, `first`, `pool`, and the provider resolver):

```ts
it('soft-removes an assigned domain without deleting history or remote DNS', async () => {
  const domainId = 'domain-remove-preserve'
  await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, record_count) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-preserve','remove-preserve.example','assigned',1)", [domainId])
  await pool.query("INSERT INTO dns_records (public_id, domain_id, remote_id, type, host, value, ttl, enabled, source) VALUES ('record-remove-preserve',(SELECT id FROM domains WHERE public_id=?),'rr-preserve','A','@','192.0.2.20',600,TRUE,'provider')", [domainId])
  const listRecords = vi.spyOn(dns, 'listRecords')
  const deleteRecord = vi.spyOn(dns, 'deleteRecord')
  try {
    const response = await admin.delete(`/api/domains/${domainId}?dns=preserve`)
    expect(response.status).toBe(204)
    expect(listRecords).not.toHaveBeenCalled()
    expect(deleteRecord).not.toHaveBeenCalled()
    const [rows] = await pool.query<(mysql.RowDataPacket & { removed: number; records: number })[]>("SELECT removed_at IS NOT NULL AS removed, (SELECT COUNT(*) FROM dns_records WHERE domain_id=d.id) AS records FROM domains d WHERE public_id=?", [domainId])
    expect(rows).toEqual([{ removed: 1, records: 1 }])
    expect((await admin.get('/api/bootstrap')).body.domains.some((domain: { id: string }) => domain.id === domainId)).toBe(false)
    expect((await first.get('/api/portal/domains')).body.some((domain: { id: string }) => domain.id === domainId)).toBe(false)
  } finally {
    listRecords.mockRestore(); deleteRecord.mockRestore()
    await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
  }
})

it('deletes all current remote records and then soft-removes', async () => {
  const domainId = 'domain-remove-delete'
  await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status, record_count) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-delete','remove-delete.example','available',99)", [domainId])
  dns.records = [
    { remoteId: 'rr-delete-a', type: 'A', host: '@', value: '192.0.2.21', ttl: 600 },
    { remoteId: 'rr-delete-b', type: 'TXT', host: '@', value: 'verify', ttl: 600 },
  ]
  const deleteRecord = vi.spyOn(dns, 'deleteRecord')
  try {
    expect((await admin.delete(`/api/domains/${domainId}?dns=delete`)).status).toBe(204)
    expect(deleteRecord.mock.calls.map(call => call[1])).toEqual(['rr-delete-a', 'rr-delete-b'])
    const [rows] = await pool.query<(mysql.RowDataPacket & { removed: number; record_count: number; local_records: number })[]>("SELECT removed_at IS NOT NULL AS removed, record_count, (SELECT COUNT(*) FROM dns_records WHERE domain_id=d.id) AS local_records FROM domains d WHERE public_id=?", [domainId])
    expect(rows).toEqual([{ removed: 1, record_count: 0, local_records: 0 }])
    const [audits] = await pool.query<(mysql.RowDataPacket & { detail: string })[]>("SELECT detail FROM audit_logs WHERE action='domain.removed' AND resource_id=? ORDER BY id DESC LIMIT 1", [domainId])
    expect(JSON.parse(audits[0].detail)).toMatchObject({ dnsAction: 'delete', remoteRecordCount: 2, deletedRecords: 2 })
  } finally {
    deleteRecord.mockRestore(); dns.records = []
    await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
  }
})

it('keeps the domain visible after a partial provider failure and succeeds on retry', async () => {
  const domainId = 'domain-remove-retry'
  await pool.query("INSERT INTO domains (public_id, source_id, remote_id, name, status) VALUES (?,(SELECT id FROM domain_sources WHERE public_id='source-aliyun-a'),'zone-remove-retry','remove-retry.example','available')", [domainId])
  dns.records = [
    { remoteId: 'rr-retry-a', type: 'A', host: '@', value: '192.0.2.22', ttl: 600 },
    { remoteId: 'rr-retry-b', type: 'TXT', host: '@', value: 'retry', ttl: 600 },
  ]
  const originalDelete = dns.deleteRecord.bind(dns)
  let failed = false
  const deletion = vi.spyOn(dns, 'deleteRecord').mockImplementation(async (zone, remoteId) => {
    if (remoteId === 'rr-retry-b' && !failed) { failed = true; throw new ApiError(502, 'PROVIDER_ERROR', 'delete failed') }
    return originalDelete(zone, remoteId)
  })
  try {
    const firstAttempt = await admin.delete(`/api/domains/${domainId}?dns=delete`)
    expect(firstAttempt.status).toBe(502)
    const [visible] = await pool.query<(mysql.RowDataPacket & { removed_at: Date | null })[]>('SELECT removed_at FROM domains WHERE public_id=?', [domainId])
    expect(visible[0].removed_at).toBeNull()
    expect(dns.records.map(record => record.remoteId)).toEqual(['rr-retry-b'])
    expect((await admin.delete(`/api/domains/${domainId}?dns=delete`)).status).toBe(204)
    expect(dns.records).toEqual([])
  } finally {
    deletion.mockRestore(); dns.records = []
    await pool.query('DELETE FROM domains WHERE public_id=?', [domainId])
  }
})

```

In the existing `serializes local domain removal behind an in-flight provider-backed sync` test, replace its physical-deletion assertion:

```ts
const [removedRows] = await pool.query<(mysql.RowDataPacket & { removed: number })[]>(
  "SELECT removed_at IS NOT NULL AS removed FROM domains WHERE public_id='domain-remove-barrier'",
)
expect(removedRows).toEqual([{ removed: 1 }])
expect(provider.zones.some(zone => zone.remoteId === 'zone-remove-barrier')).toBe(true)
```

- [ ] **Step 2: Run the complete automated verification**

Run:

```bash
npm test -- --run
npm run typecheck
npm run build
npm audit --omit=dev
git diff --check
```

Expected: 0 failed tests, typecheck/build exit 0, audit reports 0 vulnerabilities, and diff check is clean.

- [ ] **Step 3: Apply the additive migration to the local test service**

Run:

```bash
npm run db:migrate
```

Expected: `Applied 008_domain_pool_removal.sql` once, or no pending migrations on a repeated run.

- [ ] **Step 4: Restart the production test server on port 4174**

Build first, stop only the existing process listening on `127.0.0.1:4174`, then start from this worktree:

```bash
PORT=4174 npm run server
```

Expected health response:

```json
{"ok":true}
```

- [ ] **Step 5: Inspect the UI in-browser without removing a real domain**

Check `http://127.0.0.1:4174/admin.html` at desktop and 509px-wide mobile viewports:

- `nimbus.cn` trash action is enabled despite its order and subscription.
- The modal defaults to “保留线上解析”.
- The summary shows its order/subscription/record counts.
- Its disabled source makes “删除线上解析” unavailable with a clear reason.
- Preserve submit remains enabled.
- Delete acknowledgement appears only in delete mode on a connected test account.
- No overlap, clipping, text overflow, inaccessible focus, or modal-footer breakage.

Do not submit removal for `nimbus.cn` or any real imported domain during visual verification.

- [ ] **Step 6: Commit integration coverage**

```bash
git add server/e2e.test.ts
git commit -m "test: cover complete domain removal workflow"
```

---

## Final Verification Checklist

- [ ] Every production behavior was preceded by a failing test and observed RED.
- [ ] Preserve mode never resolves or calls an Aliyun provider.
- [ ] Delete mode uses fresh remote records and does not hide the domain on partial failure.
- [ ] Orders, subscriptions, namespaces, grants, and DNS requests remain attached.
- [ ] Removed domains cannot enter any new order or grant flow.
- [ ] Sync does not clear `removed_at`; explicit import restores the same domain row.
- [ ] Account credential failure disables remote deletion without blocking preserve removal.
- [ ] All automated verification commands pass.
- [ ] Desktop and mobile modal states are visually inspected.
- [ ] No destructive browser test was run against real DNS data.
