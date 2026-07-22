# Aliyun Account And Domain Selection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let administrators configure multiple encrypted Aliyun accounts, fetch each account's zones, explicitly select zones to import, and route later sync and DNS writes through the owning account.

**Architecture:** Keep `domain_sources` as the public account record, isolate encrypted AccessKey material in a one-to-one credentials table, and construct `AliyunDnsProvider` instances through an account-aware resolver. Replace global/manual import endpoints with per-source account, preview, import, and sync routes. The React Domain Assets page gains Domain Pool and Aliyun Accounts views plus native-dialog account and checkbox import flows.

**Tech Stack:** TypeScript, Node.js `crypto` AES-256-GCM, Express 5, MySQL 8 / `mysql2`, React, Vite, Vitest, Supertest, existing Lucide and UI components. Add no runtime dependency.

## Global Constraints

- Multiple Aliyun accounts are supported; account credentials must never be returned, logged, or stored in browser persistence.
- Encrypt credentials with AES-256-GCM using `CREDENTIAL_ENCRYPTION_KEYS` and `CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID`.
- Remove free-text domain creation and account-wide automatic import.
- Sync only zones already imported from the selected source; newly discovered zones stay unimported.
- Do not delete local domains or their orders, subscriptions, namespaces, grants, or records during import, sync, source disable, or migration.
- A source with imported domains cannot be deleted; disabling it blocks provider operations while retaining data.
- Preserve existing DNS compensation, advisory locking, error provenance, tenant isolation, native-dialog focus behavior, and 320px mobile support.
- Use test-driven development for every behavior and commit each task separately.

---

### Task 1: Credential Vault, Configuration, And Migration

**Files:**
- Create: `server/credential-vault.ts`
- Create: `server/credential-vault.test.ts`
- Create: `server/migrations/007_aliyun_source_credentials.sql`
- Modify: `server/config.ts`
- Modify: `server/config.test.ts`
- Modify: `server/routes.test.ts`
- Modify: `.env.example`
- Modify: `README.deploy.md`
- Test: `server/credential-vault.test.ts`

**Interfaces:**
- Produces: `CredentialEnvelope`, `CredentialVault.encrypt()`, `CredentialVault.decrypt()`, `maskAccessKeyId()`, and new `ServerConfig` fields.
- Consumes: Node `createCipheriv`, `createDecipheriv`, `randomBytes`, and existing `ApiError`.

- [ ] **Step 1: Write failing vault and config tests**

Add tests proving round-trip encryption, distinct random IVs, tamper rejection, key selection, safe masks, malformed key-ring rejection, and no plaintext in the envelope:

```ts
import { describe, expect, it } from 'vitest'
import { CredentialVault, maskAccessKeyId } from './credential-vault.js'

const keys = { v1: Buffer.alloc(32, 1).toString('base64'), v2: Buffer.alloc(32, 2).toString('base64') }

describe('Aliyun credential vault', () => {
  it('encrypts credentials with the active key and decrypts them', () => {
    const vault = new CredentialVault(keys, 'v2')
    const first = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    const second = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    expect(first.keyId).toBe('v2')
    expect(first.ciphertext).not.toContain('LTAI-test-id')
    expect(first.iv).not.toBe(second.iv)
    expect(vault.decrypt(first)).toEqual({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
  })

  it('rejects tampered ciphertext without leaking credential detail', () => {
    const vault = new CredentialVault(keys, 'v1')
    const envelope = vault.encrypt({ accessKeyId: 'LTAI-test-id', accessKeySecret: 'secret-value' })
    envelope.ciphertext = `${envelope.ciphertext.slice(0, -2)}AA`
    expect(() => vault.decrypt(envelope)).toThrow(expect.objectContaining({ code: 'CREDENTIALS_UNAVAILABLE', status: 503 }))
  })

  it('masks access key ids', () => {
    expect(maskAccessKeyId('LTAI1234567890')).toBe('LTAI********7890')
  })
})
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- --run server/credential-vault.test.ts`

Expected: FAIL because `server/credential-vault.ts` does not exist.

- [ ] **Step 3: Implement the minimal standard-library vault**

Create these exact public types and methods:

```ts
export interface AliyunCredentials { accessKeyId: string; accessKeySecret: string }
export interface CredentialEnvelope { keyId: string; ciphertext: string; iv: string; authTag: string }

export class CredentialVault {
  private readonly keys: Map<string, Buffer>
  constructor(encodedKeys: Record<string, string>, private readonly activeKeyId: string) { /* validate every key is 32 bytes */ }
  encrypt(credentials: AliyunCredentials): CredentialEnvelope { /* random 12-byte IV, aes-256-gcm, base64 fields */ }
  decrypt(envelope: CredentialEnvelope): AliyunCredentials { /* key lookup, auth tag, JSON shape validation */ }
}

export function maskAccessKeyId(value: string): string {
  return value.length <= 8 ? '********' : `${value.slice(0, 4)}${'*'.repeat(Math.max(4, value.length - 8))}${value.slice(-4)}`
}
```

`decrypt` must catch cryptographic and JSON errors and throw only `new ApiError(503, 'CREDENTIALS_UNAVAILABLE', '阿里云账号凭据暂不可用')`.

Extend `ServerConfig` with:

```ts
credentialEncryptionKeys: Record<string, string>
credentialEncryptionActiveKeyId: string
```

Parse `CREDENTIAL_ENCRYPTION_KEYS` as a JSON object in `loadConfig`. Development may start with an empty key ring, but credential routes must return `CREDENTIALS_UNAVAILABLE` until configured. Production startup validation requires a valid 32-byte active key. Config tests must cover malformed JSON, non-object JSON, a missing active ID, and invalid base64 or decoded key length without including key material in the error.

Remove `aliyunAccessKeyId` and `aliyunAccessKeySecret` from `ServerConfig`, `loadConfig`, `.env.example`, deployment docs, and direct test fixtures. Account-aware code must never fall back to `ALIYUN_ACCESS_KEY_ID` or `ALIYUN_ACCESS_KEY_SECRET`.

- [ ] **Step 4: Add migration 007**

Create:

```sql
CREATE TABLE IF NOT EXISTS domain_source_credentials (
  source_id BIGINT UNSIGNED PRIMARY KEY,
  key_id VARCHAR(64) NOT NULL,
  ciphertext TEXT NOT NULL,
  iv VARCHAR(64) NOT NULL,
  auth_tag VARCHAR(64) NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_source_credentials_source FOREIGN KEY (source_id) REFERENCES domain_sources(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE domain_sources
  ADD UNIQUE KEY uq_domain_sources_provider_name (provider, name);

UPDATE domain_sources
SET provider = 'manual', status = 'disabled', last_error = '请在管理端添加阿里云账号并重新选择域名'
WHERE provider = 'aliyun'
  AND JSON_UNQUOTE(JSON_EXTRACT(config_summary, '$.credentials')) = 'environment';

UPDATE domains d
JOIN domain_sources s ON s.id = d.source_id
SET d.status = 'error', d.error_source = 'sync'
WHERE s.provider = 'manual' AND d.status = 'available';
```

Do not delete existing manual sources, environment-backed Aliyun sources, or domains. Reclassify the old `config_summary.credentials='environment'` source as disabled legacy/manual inventory; no runtime path may continue using environment AK variables. Preserve assigned and DNS-error rows exactly; only previously available legacy rows become read-only inventory until a selected Aliyun zone reconnects them. Add a true 001-006 to 007 upgrade test covering both legacy source forms, sale exclusion, source reclassification, and relationship preservation. If legacy data already contains duplicate `(provider, name)` source labels, stop migration with a clear preflight error instead of renaming or deleting rows.

- [ ] **Step 5: Document key generation and rotation**

Add `.env.example` entries and deployment commands:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
CREDENTIAL_ENCRYPTION_KEYS={"v1":"replace-with-generated-base64-key"}
CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID=v1
```

Document rotation as: add the new and old key to the JSON map, set the new active ID, re-save account credentials through the admin UI, then remove the old key only after no credential row references it.

- [ ] **Step 6: Verify and commit**

Run:

```bash
npm test -- --run server/credential-vault.test.ts server/config.test.ts server/auth.test.ts server/routes.test.ts
npm run typecheck
git diff --check
```

Expected: all pass.

Commit:

```bash
git add server/credential-vault.ts server/credential-vault.test.ts server/config.ts server/config.test.ts server/routes.test.ts server/migrations/007_aliyun_source_credentials.sql .env.example README.deploy.md
git commit -m "feat: encrypt aliyun account credentials"
```

---

### Task 2: Aliyun Account Repository And Provider Resolver

**Files:**
- Create: `server/aliyun-accounts.ts`
- Create: `server/aliyun-accounts.test.ts`
- Modify: `server/provider.ts`
- Modify: `server/app.ts`
- Modify: `server/server.ts`
- Test: `server/aliyun-accounts.test.ts`

**Interfaces:**
- Consumes: `CredentialVault`, `DnsProvider`, `AliyunDnsProvider`, MySQL `Pool | PoolConnection`.
- Produces: `AliyunAccountSummary`, `AliyunProviderFactory`, `DnsProviderResolver`, `MySqlAliyunAccountRepository`, and `FixedDnsProviderResolver`.

- [ ] **Step 1: Write failing repository and resolver tests**

Cover masked serialization, decryption by source, domain-to-source resolution, disabled/manual rejection, and fixed-provider test injection:

```ts
it('resolves a provider using the target domain source credentials', async () => {
  const factory = vi.fn((id: string, secret: string) => provider())
  const resolver = new MySqlDnsProviderResolver(dbWithDomainSourceEnvelope(), vault, factory)
  await resolver.withDomainProvider(42, async resolved => resolved.listZones())
  expect(factory).toHaveBeenCalledWith('LTAI-account-a', 'secret-a')
})

it('rejects disabled and manual sources', async () => {
  await expect(disabledResolver.withSourceProvider(7, async () => undefined)).rejects.toMatchObject({ status: 409, code: 'SOURCE_DISABLED' })
  await expect(manualResolver.withSourceProvider(8, async () => undefined)).rejects.toMatchObject({ status: 409, code: 'SOURCE_UNMANAGED' })
})
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- --run server/aliyun-accounts.test.ts`

Expected: FAIL because the account repository and resolver exports do not exist.

- [ ] **Step 3: Define minimal account and resolver contracts**

Add to `server/provider.ts`:

```ts
export interface DnsProviderResolver {
  withDomainProvider<T>(domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T>
  withSourceProvider<T>(sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T>
}

export type AliyunProviderFactory = (accessKeyId: string, accessKeySecret: string) => DnsProvider
```

Create in `server/aliyun-accounts.ts`:

```ts
export interface AliyunAccountSummary {
  id: string
  name: string
  status: 'connected' | 'error' | 'disabled'
  maskedAccessKeyId: string
  domainCount: number
  lastSyncAt?: string
  lastError?: string
}

export class MySqlDnsProviderResolver implements DnsProviderResolver {
  constructor(private readonly db: Pool, private readonly vault: CredentialVault, private readonly factory: AliyunProviderFactory) {}
  async withDomainProvider<T>(domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { /* resolve source, lock, re-read, decrypt, callback */ }
  async withSourceProvider<T>(sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { /* lock, re-read, validate, decrypt, callback */ }
}

export class FixedDnsProviderResolver implements DnsProviderResolver {
  constructor(private readonly provider: DnsProvider) {}
  async withDomainProvider<T>(_domainId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { return work(this.provider) }
  async withSourceProvider<T>(_sourceId: number, work: (provider: DnsProvider) => Promise<T>): Promise<T> { return work(this.provider) }
}
```

Keep account SQL in `MySqlAliyunAccountRepository`; ordinary list queries select the envelope only to decrypt and mask server-side, never return envelope fields.

Implement a shared account-operation advisory lock keyed by internal source ID. The MySQL resolver holds it for the full callback, re-reads source status and the credential envelope after acquisition, and always releases it in `finally`. Account rename, credential replacement, disable/enable, delete, import, sync, and every DNS mutation use this same lock. This is the serialization boundary between provider resolution and account changes.

Add `assertStoredCredentialKeysAvailable(db, vault)` to query only distinct stored `key_id` values and fail without secret detail if any referenced key is absent. Call it in `server/server.ts` before listening so production cannot start with unreadable stored credentials; an empty development key ring remains usable only while no credential rows exist.

- [ ] **Step 4: Wire resolver construction without changing route behavior yet**

Extend `AppOptions`:

```ts
providerResolver?: DnsProviderResolver
aliyunProviderFactory?: AliyunProviderFactory
```

Use `providerResolver` when explicitly injected. Otherwise construct a fixed resolver when `dnsProvider` is injected; otherwise construct `CredentialVault`, `MySqlDnsProviderResolver`, and the default `(id, secret) => new AliyunDnsProvider(id, secret)` factory. Keep `aliyunProviderFactory` independently injectable for temporary create/replace verification only. Pass the resolver to domain-source routes from Task 3 onward and to DNS/grant/portal routes in Task 5. Do not construct an environment-AK fallback in production.

- [ ] **Step 5: Verify and commit**

Run:

```bash
npm test -- --run server/aliyun-accounts.test.ts server/aliyun-provider.test.ts server/routes.test.ts
npm run typecheck
```

Commit:

```bash
git add server/aliyun-accounts.ts server/aliyun-accounts.test.ts server/provider.ts server/app.ts server/server.ts
git commit -m "feat: resolve dns providers by aliyun source"
```

---

### Task 3: Multi-Account Management API

**Files:**
- Create: `server/routes/domain-sources.ts`
- Create: `server/domain-sources.test.ts`
- Modify: `server/app.ts`
- Modify: `server/aliyun-accounts.ts`
- Test: `server/domain-sources.test.ts`

**Interfaces:**
- Consumes: account repository, vault, provider factory, `requireAdmin`, existing `ApiError` response middleware.
- Produces: account list/create/edit/test/status/delete endpoints under `/api/domain-sources/aliyun`.

- [ ] **Step 1: Write failing route tests for account lifecycle**

Use Supertest with an authenticated admin mock and a provider factory. Cover:

```ts
it('tests and stores a new encrypted account without returning secrets', async () => {
  const response = await admin(app).post('/api/domain-sources/aliyun').send({ name: '生产账号', accessKeyId: 'LTAI-account-a', accessKeySecret: 'secret-a' })
  expect(response.status).toBe(201)
  expect(response.body.account).toMatchObject({ name: '生产账号', maskedAccessKeyId: 'LTAI*****nt-a', status: 'connected' })
  expect(JSON.stringify(response.body)).not.toContain('secret-a')
  expect(provider.listZones).toHaveBeenCalledOnce()
})

it('does not persist invalid credentials', async () => {
  provider.listZones.mockRejectedValue(new ApiError(502, 'PROVIDER_ERROR', 'denied'))
  expect((await admin(app).post('/api/domain-sources/aliyun').send(validBody)).status).toBe(502)
  expect(writes).toEqual([])
})

it('prevents deletion when domains reference the account', async () => {
  expect((await admin(app).delete('/api/domain-sources/aliyun/source-a')).body.error.code).toBe('SOURCE_HAS_DOMAINS')
})
```

Also test rename without credentials, credential replacement requiring both fields, test endpoint, disable/enable, duplicate labels including concurrent create/rename attempts, and unauthenticated `401`.

- [ ] **Step 2: Run the route test and verify RED**

Run: `npm test -- --run server/domain-sources.test.ts`

Expected: FAIL with route `404` or missing router export.

- [ ] **Step 3: Implement account routes and repository transactions**

Export:

```ts
export function domainSourceRoutes(options: {
  db: Pool | null
  repository: MySqlAliyunAccountRepository
  vault: CredentialVault
  providerFactory: AliyunProviderFactory
  providers: DnsProviderResolver
}): Router
```

Validate account names as trimmed non-empty strings up to 120 characters. Require both credentials on create and when either credential field appears on patch. Test provider access before opening the write transaction. Store source and envelope atomically and add a secret-free `audit_logs` row containing only source public ID and action.

Status patch accepts only `{ status: 'connected' | 'disabled' }`. Enabling first tests stored credentials. Under the shared source-operation lock, disabling atomically marks only sale-eligible source domains as `error/sync`; enabling restores only `sync` errors to `available` or `assigned` while preserving DNS-origin errors. Delete takes the same lock, locks the source row, and checks `SELECT id FROM domains WHERE source_id=? LIMIT 1` before deleting. Credential replacement and rename also take the source lock. Convert duplicate-key failures from the database uniqueness constraint to `409 SOURCE_NAME_TAKEN`, so concurrent creates and renames cannot produce duplicate labels or leak SQL errors.

- [ ] **Step 4: Mount the authenticated router**

Mount before generic platform routes:

```ts
app.use('/api/domain-sources/aliyun', requireAdmin(options.db, config.sessionSecret), domainSourceRoutes({ db: options.db, repository, vault, providerFactory, providers }))
```

- [ ] **Step 5: Verify and commit**

Run:

```bash
npm test -- --run server/domain-sources.test.ts server/routes.test.ts
npm run typecheck
git diff --check
```

Commit:

```bash
git add server/routes/domain-sources.ts server/domain-sources.test.ts server/aliyun-accounts.ts server/app.ts
git commit -m "feat: manage multiple aliyun accounts"
```

---

### Task 4: Selectable Zone Preview, Import, And Per-Account Sync

**Files:**
- Modify: `server/routes/domain-sources.ts`
- Modify: `server/aliyun-accounts.ts`
- Modify: `server/routes/platform.ts`
- Modify: `server/platform-data.ts`
- Modify: `server/domain-sources.test.ts`
- Modify: `server/e2e.test.ts`
- Test: `server/domain-sources.test.ts`
- Test: `server/e2e.test.ts`

**Interfaces:**
- Produces: `AliyunZoneChoice`, `ImportDomainsResult`, preview/import/sync API behavior, and source metadata on `DomainAsset`.
- Consumes: `DnsProviderResolver.withSourceProvider`, complete provider pagination, existing domain error provenance, MySQL advisory locking.

- [ ] **Step 1: Write failing preview and import classification tests**

Define expected response types in the test:

```ts
interface AliyunZoneChoice {
  remoteId: string
  name: string
  state: 'eligible' | 'imported' | 'legacy' | 'conflict'
  sourceName?: string
}

interface ImportDomainsResult {
  imported: string[]
  reconnected: string[]
  alreadyImported: string[]
  conflicts: Array<{ remoteId: string; name: string; sourceName: string }>
}
```

Tests must prove preview annotates all four states, import refetches zones instead of trusting names, unknown remote IDs return `400 INVALID_ZONE_SELECTION`, and partial conflicts are explicit.

- [ ] **Step 2: Add a failing MySQL legacy-preservation test**

In `server/e2e.test.ts`, capture IDs and relationship counts for a manual domain, import a matching Aliyun zone, then assert:

```ts
expect(after.id).toBe(before.id)
expect(after.source_public_id).toBe(sourcePublicId)
expect(after.remote_id).toBe('aliyun-zone-id')
expect(after.order_count).toBe(before.order_count)
expect(after.record_count).toBe(before.record_count)
```

Capture and assert IDs/counts for orders, subscriptions, namespaces, root grants, and DNS records for both available and assigned legacy domains. Add a concurrent two-source claim test using `Promise.all`; exactly one import owns the normalized name and the other reports conflict. Verify case-only, IDN, and terminal-dot equivalents contend on the same lock and ownership check. Add barrier tests for disable versus import and credential replacement versus sync.

- [ ] **Step 3: Run focused tests and verify RED**

Run:

```bash
npm test -- --run server/domain-sources.test.ts server/e2e.test.ts
```

Expected: FAIL because zones/import/sync endpoints and source-aware domain fields do not exist.

- [ ] **Step 4: Implement trusted preview and import**

Add routes:

```ts
router.get('/:sourceId/zones', async (request, response, next) => { /* provider.listZones + local name/source classification */ })
router.post('/:sourceId/import', async (request, response, next) => { /* refetch, resolve selected IDs, lock names, import */ })
router.post('/:sourceId/sync', async (request, response, next) => { /* reconcile attached rows only */ })
```

Accept `remoteIds` as a unique array of 1 through 1000 non-empty strings. Under `withSourceProvider`, refetch the complete provider snapshot, then revalidate source state before local writes and reject IDs absent from it. Normalize names through one shared helper: trim, remove one terminal dot, convert IDN with `domainToASCII`, validate, and lowercase. Reject duplicate remote IDs or normalized names in a provider response. Sort selected zones by normalized name, acquire every name lock on one dedicated connection, require each `GET_LOCK(...)=1`, then run one ownership transaction; always release acquired locks in reverse order in `finally` before releasing the connection. A timeout returns retryable `409 DOMAIN_IMPORT_BUSY` with no writes. Reassign a matching legacy `provider='manual'` row, including the reclassified environment source, instead of inserting. Never change a row attached to another Aliyun source.

Sync must use this existing status logic per source:

```sql
status=IF(error_source='dns','error',IF(customer_id IS NULL,'available','assigned')),
error_source=IF(error_source='dns','dns',NULL)
```

Mark only imported rows absent from that source's complete snapshot as sync errors. Do not insert snapshot zones not already attached to the source.

- [ ] **Step 5: Expose source metadata in platform state**

Extend `DomainAsset` and the platform query with optional `sourceId`, `sourceName`, and `sourceStatus`. Existing legacy/manual rows remain visible but the portal marketplace listing, availability check, order reservation transaction, admin selector, and admin order API must require both `status='available'` and `domain_sources.provider='aliyun' AND domain_sources.status='connected'`. Reconnecting a selected legacy row restores `available` only when it has no customer; assigned rows stay assigned and DNS-origin errors stay errors. Add direct API tests proving a crafted request cannot order a legacy or disabled-source domain even when its domain row says `available`.

- [ ] **Step 6: Remove global mutation endpoints**

Delete `POST /domains/sync` and `POST /domains/manual` handlers from `platformRoutes`. Keep read-only `/domain-sources` only until the new frontend is wired, then remove it in Task 6. Update old route tests to expect `404` for both removed endpoints.

- [ ] **Step 7: Verify and commit**

Run:

```bash
npm test -- --run server/domain-sources.test.ts server/e2e.test.ts server/routes.test.ts
npm run typecheck
```

Commit:

```bash
git add server/routes/domain-sources.ts server/aliyun-accounts.ts server/routes/platform.ts server/platform-data.ts server/domain-sources.test.ts server/e2e.test.ts server/routes.test.ts src/domain/types.ts
git commit -m "feat: import selected aliyun domains"
```

---

### Task 5: Route DNS Operations Through The Owning Account

**Files:**
- Modify: `server/app.ts`
- Modify: `server/routes/dns.ts`
- Modify: `server/routes/grants.ts`
- Modify: `server/routes/portal-domains.ts`
- Modify: `server/dns-change.test.ts`
- Modify: `server/e2e.test.ts`
- Test: `server/e2e.test.ts`

**Interfaces:**
- Consumes: `DnsProviderResolver.withDomainProvider(domainId, work)` and existing locked compensation helpers.
- Produces: source-aware admin, namespace, and root-grant DNS writes.

- [ ] **Step 1: Write failing provider-isolation tests**

Inject a source-aware resolver fixture mapping two source/domain IDs to two providers and import one domain per source. Create or update records through admin, namespace, and grant routes, then assert each call reaches only its owning provider. Disable source A and assert its writes return `409 SOURCE_DISABLED` while source B still succeeds.

```ts
expect(providerA.updateRecord).toHaveBeenCalledWith(expect.objectContaining({ remoteId: 'zone-a' }), 'rr-a', expect.anything())
expect(providerB.updateRecord).not.toHaveBeenCalledWith(expect.objectContaining({ remoteId: 'zone-a' }), expect.anything(), expect.anything())
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `npm test -- --run server/e2e.test.ts server/dns-change.test.ts`

Expected: FAIL because all routes still receive one global provider.

- [ ] **Step 3: Change route signatures to receive a resolver**

Use:

```ts
export function dnsRoutes(db: Pool | null, providers: DnsProviderResolver)
export function portalGrantRoutes(db: Pool | null, providers: DnsProviderResolver)
export function portalDomainRoutes(db: Pool | null, providers: DnsProviderResolver)
```

Include `source_id` in domain, namespace, grant, and record lookup rows. Perform the initial ownership/authorization lookup without revealing cross-tenant existence, then enter the source-operation lock, revalidate the owned row, and acquire the record advisory lock before the remote mutation. Every route uses the lock order source then record/name; create paths use source then a deterministic create-operation lock.

```ts
await providers.withDomainProvider(row.domain_id, async provider => {
  await compensateUpdate({ provider, zone, remoteId, input, previous, persist, markError })
})
```

The shared source-operation lock must cover provider construction, remote mutation, local compensation, and error marking. Add deterministic barrier tests for disable versus DNS create, credential replacement versus update, and delete versus an in-flight operation; after the first operation releases, the second observes the final source/domain state.

- [ ] **Step 4: Preserve test injection**

In `createApp`, convert `options.dnsProvider` to `new FixedDnsProviderResolver(options.dnsProvider)` and pass the resolver to all DNS routes. Existing focused tests should need only row shape updates, not real encrypted credentials.

- [ ] **Step 5: Verify and commit**

Run:

```bash
npm test -- --run server/e2e.test.ts server/dns-change.test.ts server/routes.test.ts
npm run typecheck
git diff --check
```

Commit:

```bash
git add server/app.ts server/routes/dns.ts server/routes/grants.ts server/routes/portal-domains.ts server/dns-change.test.ts server/e2e.test.ts
git commit -m "feat: route dns by aliyun account"
```

---

### Task 6: Domain Pool And Aliyun Account Management UI

**Files:**
- Modify: `src/domain/types.ts`
- Modify: `src/api/client.ts`
- Modify: `src/api/client.test.ts`
- Modify: `src/apps/AdminApp.tsx`
- Modify: `src/pages/admin/AdminDomains.tsx`
- Modify: `src/apps/entries.test.tsx`
- Modify: `src/styles.css`
- Delete: `src/services/aliyun.ts`
- Test: `src/api/client.test.ts`
- Test: `src/apps/entries.test.tsx`

**Interfaces:**
- Consumes: account list/create/edit/test/status/delete and zones/import/sync API routes.
- Produces: `AliyunAccount`, `AliyunZoneChoice`, `ImportDomainsResult`, account and import dialogs, and refreshed domain/account state.

- [ ] **Step 1: Run the frontend design setup before editing**

Run the Impeccable project context command for `src/pages/admin/AdminDomains.tsx`, read the product register, and preserve the existing operational density, colors, native dialogs, 8px-or-less repeated-item radius, touch targets, and table patterns. Do not add a landing page, nested cards, decorative gradients, or a new icon library.

- [ ] **Step 2: Write failing API client tests**

Add tests asserting exact paths, methods, encoded IDs, and absence of old manual/global methods:

```ts
await client.createAliyunAccount({ name: '生产账号', accessKeyId: 'id', accessKeySecret: 'secret' })
expect(fetcher).toHaveBeenCalledWith('/api/domain-sources/aliyun', expect.objectContaining({ method: 'POST' }))

await client.importAliyunDomains('source/a', ['zone-1'])
expect(fetcher).toHaveBeenCalledWith('/api/domain-sources/aliyun/source%2Fa/import', expect.objectContaining({ method: 'POST' }))
expect('addManualDomains' in client).toBe(false)
expect('syncDomains' in client).toBe(false)
```

- [ ] **Step 3: Write failing component behavior tests**

Render authenticated `AdminApp` or `AdminDomains` and verify:

- Account and Domain Pool tabs.
- Account secret fields use `type="password"` and clear on close.
- Import modal renders checkboxes, disables imported/conflict rows, filters search, paginates locally, selects eligible rows on the current filtered page only, and shows selected count.
- Account delete is absent or disabled when `domainCount > 0`.
- Confirm Import is disabled at zero selection.
- Successful import refreshes bootstrap and account list.

Use accessible queries by role and label rather than class selectors.

- [ ] **Step 4: Run frontend tests and verify RED**

Run:

```bash
npm test -- --run src/api/client.test.ts src/apps/entries.test.tsx
```

Expected: FAIL because types, methods, tabs, and dialogs do not exist.

- [ ] **Step 5: Add frontend types and API methods**

Add:

```ts
export interface AliyunAccount { id: string; name: string; status: 'connected' | 'error' | 'disabled'; maskedAccessKeyId: string; domainCount: number; lastSyncAt?: string; lastError?: string }
export interface AliyunZoneChoice { remoteId: string; name: string; state: 'eligible' | 'imported' | 'legacy' | 'conflict'; sourceName?: string }
export interface ImportDomainsResult { imported: string[]; reconnected: string[]; alreadyImported: string[]; conflicts: Array<{ remoteId: string; name: string; sourceName: string }> }
```

Add `listAliyunAccounts`, `createAliyunAccount`, `updateAliyunAccount`, `testAliyunAccount`, `setAliyunAccountStatus`, `deleteAliyunAccount`, `listAliyunZones`, `importAliyunDomains`, and `syncAliyunAccount`. Remove `syncDomains` and `addManualDomains`.

- [ ] **Step 6: Build the account and checkbox import flows**

Keep the page in `AdminDomains.tsx`; do not introduce a component framework. Use a top-level tablist with `aria-selected`. The account view is a table, not nested cards. Use existing `Modal`, `Field`, `Button`, `Badge`, `search-box`, `table-scroll`, and icon-button patterns.

Account form state:

```ts
type AccountDraft = { name: string; accessKeyId: string; accessKeySecret: string }
const emptyDraft: AccountDraft = { name: '', accessKeyId: '', accessKeySecret: '' }
```

Reset the draft on every close and after success. Keep secrets only in local modal state. The import dialog stores only selected remote IDs in a `Set<string>`, uses a fixed 25-row client-side page size, resets to page 1 when the search changes, and derives current-page eligibility from the filtered zone choices. The header checkbox affects only eligible rows on that current page and exposes its checked/indeterminate state accessibly.

- [ ] **Step 7: Wire AdminApp refresh and remove demo/manual behavior**

Load accounts when authenticated and when entering Domain Assets. After create/edit/status/delete/test/sync/import, refresh accounts; after import or sync also refresh bootstrap. Remove `syncAliyunDomains`, its import, and the old manual-domain callbacks. Update dashboard and domain-page copy from `统一账号` to `多账号域名来源`.

- [ ] **Step 8: Add focused responsive styles**

Add stable styles for the tab bar, account status cell, selectable-zone checkbox column, selected-count footer, and narrow-screen modal table. Use existing tokens. Ensure checkbox labels and buttons meet 44px coarse-pointer targets without increasing compact desktop row height.

- [ ] **Step 9: Verify and commit**

Run:

```bash
npm test -- --run src/api/client.test.ts src/apps/entries.test.tsx src/App.test.tsx
npm run typecheck
npm run build
git diff --check
```

Commit:

```bash
git add src/domain/types.ts src/api/client.ts src/api/client.test.ts src/apps/AdminApp.tsx src/pages/admin/AdminDomains.tsx src/apps/entries.test.tsx src/styles.css src/services/aliyun.ts
git commit -m "feat: select domains from aliyun accounts"
```

---

### Task 7: Full Migration, Security, Browser Acceptance, And Deployment

**Files:**
- Modify: `server/e2e.test.ts`
- Modify: `README.deploy.md`
- Modify: `server/seed.ts`
- Modify: `.env`
- Modify: any focused test file only when acceptance exposes a real regression
- Test: full repository and running local stack

**Interfaces:**
- Consumes: all prior tasks.
- Produces: configured local encryption key, migrated local database, browser-verified management flow, and deployment instructions.

- [ ] **Step 1: Add the final security and migration assertions**

Add tests that scan serialized account responses, audit payloads, and captured logs for both AccessKey ID and Secret. Add fresh-database and legacy-manual-domain migration coverage. Confirm disabled accounts retain rows but disappear from sale and reject DNS mutation.

- [ ] **Step 2: Run full RED/GREEN verification for any added test**

For each new assertion, first run only its test and observe the expected failure before changing implementation. Re-run the focused test after the minimal fix.

- [ ] **Step 3: Configure local encryption and migrate**

Generate one development key and update the ignored local `.env` only:

```bash
KEY=$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))")
# Set CREDENTIAL_ENCRYPTION_KEYS={"dev-v1":"$KEY"}
# Set CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID=dev-v1
npm run db:migrate
```

Do not commit `.env` or print the generated key.

- [ ] **Step 4: Run complete automated verification**

Run:

```bash
npm test -- --run
npm run typecheck
npm run build
npm audit --omit=dev
git diff --check
```

Expected: all commands exit zero and the full test count includes vault, account lifecycle, import, provider isolation, and frontend interaction coverage.

- [ ] **Step 5: Restart the local stack and test through the in-app browser**

Restart backend and Vite so new environment variables and routes are active. Through `http://127.0.0.1:5173/admin.html` verify:

1. administrator login;
2. add two test-provider accounts in the test fixture or use valid operator-provided Aliyun credentials;
3. failed credential test shows inline error and saves nothing;
4. successful account shows only masked AK;
5. zone search, eligible-only select-all, disabled imported/conflict rows, and selected count;
6. selected import refreshes source count and Domain Pool source column;
7. a newly discovered but unselected zone does not appear in Domain Pool after sync;
8. disabling a source preserves rows and blocks its operations;
9. modal focus, Escape close, focus restoration, keyboard checkbox operation, no console errors;
10. no overlap or page-level horizontal overflow at 320x568, 390x844, 768x1024, and desktop.

- [ ] **Step 6: Request independent code review and fix valid findings**

Review the complete diff against the design spec, prioritizing credential exposure, account isolation, import races, legacy data preservation, provider misrouting, and missing tests. Reproduce each valid finding with a failing test before fixing it. Repeat focused verification after each fix.

- [ ] **Step 7: Commit acceptance fixes and confirm a clean tree**

```bash
git add server src README.deploy.md .env.example
git commit -m "fix: harden selectable aliyun import"
git status --short --branch
```

Do not stage `.env`. Run the complete automated verification once more after the final commit.
