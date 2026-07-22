# DNS Selection And Legacy Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every connected-Aliyun imported domain selectable in administrator DNS, and locally remove unreferenced domains from disabled legacy manual sources.

**Architecture:** A small frontend helper owns the DNS eligibility rule for both the workspace and asset-table actions. The existing transactional removal service keeps its source lock and all dependency checks, but permits the narrowly-defined disabled-manual legacy source class. No removal code calls a DNS provider.

**Tech Stack:** TypeScript, React, Express 5, MySQL 8, Vitest, Supertest, existing source advisory locks.

## Global Constraints

- DNS selection requires `sourceProvider === 'aliyun'` and `sourceStatus === 'connected'`.
- Domain status never gates DNS selection; available, assigned, syncing, and error domains remain eligible.
- Asset removal never calls a DNS provider or modifies a remote domain or remote DNS record.
- A disabled `manual` source is removable only after the current ownership and dependency checks are clear.
- Connected or non-manual non-Aliyun sources remain non-removable.
- Customer, subscription, order, namespace, root-grant, DNS-request, and local-record blockers remain mandatory.
- Do not add dependencies, tables, or migrations.

---

### Task 1: Shared DNS Eligibility And Workspace Selection

**Files:**
- Create: `src/pages/admin/dnsEligibility.ts`
- Create: `src/pages/admin/dnsEligibility.test.ts`
- Modify: `src/pages/admin/AdminDns.tsx:1-25`

**Interfaces:**
- Consumes: `DomainAsset` from `src/domain/types.ts`.
- Produces: `dnsEligibilityReason(domain: DomainAsset): string | undefined` and `dnsEligibleDomains(domains: DomainAsset[], allowedDomainIds?: string[]): DomainAsset[]`.
- Produces: an `AdminDns` workspace that preserves an eligible requested domain and renders a non-actionable empty state when none exists.

- [ ] **Step 1: Write the failing eligibility tests**

Create `src/pages/admin/dnsEligibility.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { createDemoState } from '../../data/seed'
import { dnsEligibilityReason, dnsEligibleDomains } from './dnsEligibility'

describe('administrator DNS eligibility', () => {
  it('includes every status from a connected Aliyun source', () => {
    const base = createDemoState().domains[0]
    const domains = ['available', 'assigned', 'syncing', 'error'].map(status => ({ ...base, id: status, status: status as typeof base.status, sourceProvider: 'aliyun' as const, sourceStatus: 'connected' as const }))

    expect(dnsEligibleDomains(domains).map(domain => domain.id)).toEqual(['available', 'assigned', 'syncing', 'error'])
  })

  it('rejects manual, disabled, and abnormal sources while preserving an allowed-ID subset', () => {
    const base = createDemoState().domains[0]
    const domains = [
      { ...base, id: 'eligible', sourceProvider: 'aliyun' as const, sourceStatus: 'connected' as const },
      { ...base, id: 'manual', sourceProvider: 'manual' as const, sourceStatus: 'connected' as const },
      { ...base, id: 'disabled', sourceProvider: 'aliyun' as const, sourceStatus: 'disabled' as const },
      { ...base, id: 'error', sourceProvider: 'aliyun' as const, sourceStatus: 'error' as const },
    ]

    expect(dnsEligibleDomains(domains, ['eligible', 'manual']).map(domain => domain.id)).toEqual(['eligible'])
    expect(dnsEligibilityReason(domains[1])).toContain('阿里云')
    expect(dnsEligibilityReason(domains[2])).toContain('停用')
    expect(dnsEligibilityReason(domains[3])).toContain('异常')
  })
})
```

- [ ] **Step 2: Run the focused test to verify RED**

Run: `npm test -- --run src/pages/admin/dnsEligibility.test.ts`

Expected: FAIL because `dnsEligibility.ts` does not exist.

- [ ] **Step 3: Implement the shared rule and consume it in the workspace**

Create `src/pages/admin/dnsEligibility.ts`:

```ts
import type { DomainAsset } from '../../domain/types'

export function dnsEligibilityReason(domain: DomainAsset): string | undefined {
  if (domain.sourceProvider !== 'aliyun') return '该域名不属于阿里云导入来源'
  if (domain.sourceStatus === 'disabled') return '所属阿里云账号已停用'
  if (domain.sourceStatus !== 'connected') return '所属阿里云账号异常'
  return undefined
}

export function dnsEligibleDomains(domains: DomainAsset[], allowedDomainIds?: string[]) {
  return domains.filter(domain => (!allowedDomainIds || allowedDomainIds.includes(domain.id)) && !dnsEligibilityReason(domain))
}
```

In `AdminDns.tsx`, replace the assigned-only state with this derived selection:

```ts
const eligibleDomains = useMemo(() => dnsEligibleDomains(state.domains, allowedDomainIds), [state.domains, allowedDomainIds])
const [domainId, setDomainId] = useState(initialDomainId && eligibleDomains.some(domain => domain.id === initialDomainId) ? initialDomainId : eligibleDomains[0]?.id ?? '')
const selectedDomainId = eligibleDomains.some(domain => domain.id === domainId) ? domainId : initialDomainId && eligibleDomains.some(domain => domain.id === initialDomainId) ? initialDomainId : eligibleDomains[0]?.id ?? ''
const domain = eligibleDomains.find(item => item.id === selectedDomainId)
const records = useMemo(() => state.records.filter(item => item.domainId === selectedDomainId && `${item.host}${item.type}${item.value}`.toLowerCase().includes(query.toLowerCase())), [state.records, selectedDomainId, query])
```

Use `selectedDomainId` for the select value and the `RecordEditor` `domainId`. Before the current workspace markup, add:

```tsx
if (!eligibleDomains.length) return <section className="dns-workspace panel"><EmptyState title="没有可管理的阿里云域名" description="从已连接的阿里云账号勾选导入域名后，即可管理 DNS 解析。" /></section>
```

- [ ] **Step 4: Run focused tests to verify GREEN**

Run: `npm test -- --run src/pages/admin/dnsEligibility.test.ts src/apps/entries.test.tsx`

Expected: PASS with the new eligibility tests and all existing entry tests.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/pages/admin/dnsEligibility.ts src/pages/admin/dnsEligibility.test.ts src/pages/admin/AdminDns.tsx
git commit -m "feat: show connected Aliyun domains in DNS"
```

### Task 2: Asset-Table DNS Guidance And Legacy Removal UI

**Files:**
- Modify: `src/pages/admin/AdminDomains.tsx:1-155`
- Modify: `src/apps/entries.test.tsx:1-157`

**Interfaces:**
- Consumes: `dnsEligibilityReason` from `src/pages/admin/dnsEligibility.ts`.
- Produces: disabled DNS actions with an accessible reason for ineligible assets.
- Produces: `domainRemovalReason` that allows unreferenced domains from disabled manual sources.

- [ ] **Step 1: Write failing frontend tests**

Append these tests to `src/apps/entries.test.tsx`:

```ts
it('offers DNS only for connected Aliyun assets and retains the reason for legacy assets', () => {
  const state = createDemoState()
  const connected = { ...state.domains[0], id: 'connected', sourceProvider: 'aliyun' as const, sourceStatus: 'connected' as const, status: 'available' as const }
  const legacy = { ...state.domains[0], id: 'legacy', sourceProvider: 'manual' as const, sourceStatus: 'disabled' as const }

  expect(dnsEligibilityReason(connected)).toBeUndefined()
  expect(dnsEligibilityReason(legacy)).toContain('阿里云')
})

it('allows removal of an unreferenced disabled legacy asset', () => {
  const state = createDemoState()
  const legacy = { ...state.domains[0], id: 'legacy', sourceProvider: 'manual' as const, sourceStatus: 'disabled' as const, customerId: undefined, subscriptionId: undefined, recordCount: 0 }

  expect(domainRemovalReason({ ...state, orders: [], subscriptions: [], records: [] }, legacy)).toBeUndefined()
})
```

- [ ] **Step 2: Run the focused test to verify RED**

Run: `npm test -- --run src/apps/entries.test.tsx`

Expected: FAIL because disabled manual domains still receive the non-Aliyun removal reason.

- [ ] **Step 3: Apply the shared DNS and removal rules**

In `AdminDomains.tsx`, use this source check before the current direct-association and dependency checks:

```ts
function removableLocalSource(domain: DomainAsset) {
  return domain.sourceProvider === 'aliyun' || (domain.sourceProvider === 'manual' && domain.sourceStatus === 'disabled')
}

export function domainRemovalReason(state: PlatformState, domain: DomainAsset): string | undefined {
  if (!removableLocalSource(domain)) return '仅阿里云导入域名或已停用的旧手动域名可以移出域名池'
  if (domain.customerId || domain.subscriptionId) return '域名仍有关联客户或订阅'
  if (state.orders.some(order => order.domainId === domain.id)) return '域名仍有关联订单'
  if (state.subscriptions.some(subscription => subscription.domainId === domain.id)) return '域名仍有关联订阅'
  if (domain.recordCount || state.records.some(record => record.domainId === domain.id)) return '域名仍有关联解析记录'
  return undefined
}
```

For every asset row, calculate `dnsReason = dnsEligibilityReason(domain)`. Disable both DNS-navigation controls when it exists, use `无法打开 ${domain.name} 的 DNS 解析：${dnsReason}` as the disabled control's accessible name, and retain a wrapper title with the same reason. Eligible controls keep their current names and click behavior.

Update the removal-modal description to `只会从平台域名池移除；不会删除任何远端域名或线上解析记录。`.

- [ ] **Step 4: Run focused tests to verify GREEN**

Run: `npm test -- --run src/apps/entries.test.tsx src/pages/admin/dnsEligibility.test.ts`

Expected: PASS; only the disabled, dependency-free legacy source becomes removable.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/pages/admin/AdminDomains.tsx src/apps/entries.test.tsx
git commit -m "fix: guide DNS access and legacy asset removal"
```

### Task 3: Transactional Removal For Disabled Legacy Sources

**Files:**
- Modify: `server/routes/domain-assets.ts:6-63`
- Modify: `server/domain-assets.test.ts:5-75`

**Interfaces:**
- Consumes: `withSourceOperationLock`, `ApiError`, and the existing dependency SQL.
- Produces: `removeDomainAsset(db, publicId, actorId)` that accepts Aliyun sources and disabled manual sources without provider calls.

- [ ] **Step 1: Write failing service tests**

Extend fixture source and locked-domain shapes with `source_status`, then add:

```ts
it('deletes an unreferenced disabled legacy manual domain under its source lock', async () => {
  const { db, connection, sql } = fixture({
    source: [{ source_id: 7, provider: 'manual', source_status: 'disabled' }],
    domain: { provider: 'manual', source_status: 'disabled' },
  })

  await expect(removeDomainAsset(db, 'legacy-unused', 3)).resolves.toBeUndefined()
  expect(sql.some(statement => statement.startsWith('DELETE FROM domains'))).toBe(true)
  expect(connection.commit).toHaveBeenCalledOnce()
})

it('rejects an active manual source before starting a source operation', async () => {
  await expect(removeDomainAsset(fixture({
    source: [{ source_id: 7, provider: 'manual', source_status: 'connected' }],
  }).db, 'manual-active', 3)).rejects.toMatchObject({ code: 'DOMAIN_NOT_REMOVABLE' })
})
```

- [ ] **Step 2: Run the focused backend test to verify RED**

Run: `npm test -- --run server/domain-assets.test.ts`

Expected: FAIL because the route rejects every manual source.

- [ ] **Step 3: Implement source-class validation inside the existing lock flow**

Add source status to the lookup types and queries:

```ts
interface SourceLookup extends RowDataPacket { source_id: number; provider: string; source_status: string }
interface LockedDomain extends RowDataPacket { id: number; source_id: number; provider: string; source_status: string; name: string; customer_id: number | null; subscription_id: number | null }

function removableSource(provider: string, status: string) {
  return provider === 'aliyun' || (provider === 'manual' && status === 'disabled')
}
```

Select `s.status AS source_status` in the first lookup and locked-domain query. Replace both provider-only rejections with `!removableSource(provider, source_status)`. Keep one check before acquiring the source lock and one after the source and domain are locked. Do not import, instantiate, or call a provider in this route.

- [ ] **Step 4: Run focused backend tests to verify GREEN**

Run: `npm test -- --run server/domain-assets.test.ts server/routes.test.ts server/e2e.test.ts`

Expected: PASS with all dependency blockers and source-lock coverage still green.

- [ ] **Step 5: Commit Task 3**

```bash
git add server/routes/domain-assets.ts server/domain-assets.test.ts
git commit -m "feat: remove unreferenced disabled legacy domains"
```

### Task 4: Full Verification And Browser Acceptance

**Files:**
- Modify: `.superpowers/sdd/progress.md`

**Interfaces:**
- Consumes: the completed DNS eligibility and removal behaviors.
- Produces: a concise record of automated and browser verification evidence.

- [ ] **Step 1: Run complete automated verification**

Run:

```bash
npm test -- --run
npm run typecheck
npm run build
git diff --check
npm audit --omit=dev
```

Expected: all tests pass, TypeScript and build exit `0`, diff check has no output, and audit reports no production vulnerabilities.

- [ ] **Step 2: Verify the running management UI**

At `http://127.0.0.1:5173/admin.html`:

1. Open Domain Assets and verify `qisarah.cn` is imported from the connected Aliyun account.
2. Open its DNS workspace from the asset row and confirm the selected domain is `qisarah.cn`, not a legacy assigned domain.
3. Verify a disabled manual asset exposes a DNS-unavailable reason instead of navigating to another domain.
4. Verify an unreferenced disabled legacy asset exposes an enabled local-pool removal action; verify a legacy asset with an order or subscription remains disabled with its blocker reason.
5. Do not delete a real user asset solely for browser verification; automated service coverage proves the destructive branch.

- [ ] **Step 3: Record evidence and commit**

Append the passing counts, browser observations, and commit range to `.superpowers/sdd/progress.md`, then run:

```bash
git add .superpowers/sdd/progress.md
git commit -m "docs: record DNS eligibility verification"
```
