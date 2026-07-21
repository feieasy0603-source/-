# Production Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate cross-tenant DNS access and harden synchronization, authentication, validation, accessibility, responsive controls, and countdown rendering for production deployment.

**Architecture:** Keep the current Express/React/MySQL structure. Enforce domain-level mutual exclusion in existing transactions, add a small shared DNS compensation helper, extend existing in-memory authentication primitives, and upgrade shared UI components without new dependencies.

**Tech Stack:** Node.js 22, TypeScript, Express 5, MySQL 8, React, Vitest, Supertest, Vite.

## Global Constraints

- Preserve existing public response shapes except for stable new error codes.
- Add no runtime dependencies.
- Root grants and customer namespaces cannot coexist on one domain.
- Do not delete remote domains or records during snapshot reconciliation.
- Every behavioral change starts with a failing test.

---

### Task 1: Enforce Root Grant And Namespace Isolation

**Files:**
- Modify: `server/e2e.test.ts`
- Modify: `server/routes/portal-domains.ts`
- Modify: `server/routes/grants.ts`

**Interfaces:**
- Produces errors `ROOT_DOMAIN_OCCUPIED` and `ROOT_DOMAIN_HAS_NAMESPACES` with HTTP 409.
- Root grant record queries expose only rows where `namespace_id IS NULL`.

- [ ] **Step 1: Write failing end-to-end isolation assertions**

Seed `domain-2` beside `domain-1`. In the existing workflow, assert that requesting a root grant on `domain-1` after activating `shop.example.com` returns 409. Run the successful grant/payment/record flow on `domain-2`. After activation, assert that marketplace availability and namespace ordering on `domain-2` return 409.

```ts
const conflict = await first.post('/api/portal/root-grants').send({
  domainId: 'domain-1', useCase: '整域管理', contact: 'first@example.com',
})
expect(conflict.status).toBe(409)
expect(conflict.body.error.code).toBe('ROOT_DOMAIN_HAS_NAMESPACES')

expect((await second.get('/api/portal/domains/domain-2/availability?prefix=other')).status).toBe(409)
expect((await second.post('/api/portal/domains/orders').send({
  domainId: 'domain-2', prefix: 'other', cycle: 'monthly', paymentMethod: 'offline',
})).status).toBe(409)
```

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- --run server/e2e.test.ts`

Expected: existing code permits the conflicting grant or namespace purchase.

- [ ] **Step 3: Implement transactional mutual exclusion**

Change marketplace, availability, and order domain queries to require `d.status='available'` and no conflicting root grant. Lock the domain before checking grants. In grant request and admin approval transactions, reject any namespace in `reserved`, `active`, or `suspended` state. Add `namespace_id IS NULL` to root-grant record list and mutation queries, and reject an active grant when a legacy namespace conflict exists.

```sql
NOT EXISTS (
  SELECT 1 FROM root_domain_grants g
  WHERE g.domain_id=d.id
    AND g.status IN ('requested','approved','active','suspended')
)
```

- [ ] **Step 4: Run the focused test and verify GREEN**

Run: `npm test -- --run server/e2e.test.ts`

Expected: the conflict path returns 409 and the clean-domain grant path passes.

- [ ] **Step 5: Commit**

```bash
git add server/e2e.test.ts server/routes/portal-domains.ts server/routes/grants.ts
git commit -m "fix: isolate root grants from namespaces"
```

### Task 2: Paginate And Reconcile Aliyun Domain Snapshots

**Files:**
- Modify: `server/aliyun-provider.test.ts`
- Modify: `server/aliyun-provider.ts`
- Modify: `server/routes.test.ts`
- Modify: `server/routes/platform.ts`

**Interfaces:**
- `AliyunDnsProvider.listZones()` and `listRecords()` continue returning complete arrays.
- Aliyun fetches use `AbortSignal.timeout(10_000)`.

- [ ] **Step 1: Write failing pagination tests**

Mock a full first page and a partial second page. Decode `URLSearchParams` from each fetch and assert `PageNumber` advances from 1 to 2 for both domains and records.

```ts
expect(fetcher).toHaveBeenCalledTimes(2)
expect(new URLSearchParams(String(fetcher.mock.calls[1][1].body)).get('PageNumber')).toBe('2')
```

- [ ] **Step 2: Run provider tests and verify RED**

Run: `npm test -- --run server/aliyun-provider.test.ts`

Expected: only one request is made.

- [ ] **Step 3: Implement bounded pagination and timeout**

Add a private page loop that requests until a response page contains fewer entries than the page size. Pass `signal: AbortSignal.timeout(10_000)` to `fetch`.

- [ ] **Step 4: Write a failing snapshot reconciliation route test**

Use a fake pool connection to capture SQL for `/api/domains/sync`; assert that the transaction updates Aliyun-source domains absent from the returned remote IDs to `status='error'` and restores returned errors according to `customer_id`.

- [ ] **Step 5: Run route tests and verify RED**

Run: `npm test -- --run server/routes.test.ts`

Expected: no stale-domain update is issued.

- [ ] **Step 6: Implement complete snapshot reconciliation**

After upserts, issue one parameterized update for absent remote IDs, or update every source domain when the snapshot is empty. On duplicate update, derive status with `IF(customer_id IS NULL,'available','assigned')`.

- [ ] **Step 7: Run focused tests and verify GREEN**

Run: `npm test -- --run server/aliyun-provider.test.ts server/routes.test.ts`

- [ ] **Step 8: Commit**

```bash
git add server/aliyun-provider.test.ts server/aliyun-provider.ts server/routes.test.ts server/routes/platform.ts
git commit -m "fix: reconcile complete aliyun snapshots"
```

### Task 3: Compensate DNS Writes After Local Failures

**Files:**
- Create: `server/dns-change.ts`
- Create: `server/dns-change.test.ts`
- Modify: `server/routes/dns.ts`
- Modify: `server/routes/portal-domains.ts`
- Modify: `server/routes/grants.ts`

**Interfaces:**
- Produces `compensateCreate`, `compensateUpdate`, and `compensateDelete` helpers using `DnsProvider`, `RemoteZone`, and `RecordPayload`.
- Each helper marks the domain error through a supplied callback only when both the local action and remote compensation fail.

- [ ] **Step 1: Write failing helper tests**

Cover remote create followed by local insert failure, remote update followed by local update failure, and remote delete followed by local delete failure. Assert the inverse provider operation runs with the previous payload. Add one case where compensation fails and `markError` runs.

```ts
await expect(compensateCreate({ provider, zone, input, persist, markError })).rejects.toThrow('db failed')
expect(provider.deleteRecord).toHaveBeenCalledWith(zone, 'remote-1')
expect(markError).not.toHaveBeenCalled()
```

- [ ] **Step 2: Run the new test and verify RED**

Run: `npm test -- --run server/dns-change.test.ts`

Expected: module does not exist.

- [ ] **Step 3: Implement the minimal compensation helper**

Keep each helper linear: perform provider action, attempt local action, compensate on failure, mark error only if compensation throws, log an `AggregateError`, then rethrow the original local error.

- [ ] **Step 4: Run helper tests and verify GREEN**

Run: `npm test -- --run server/dns-change.test.ts`

- [ ] **Step 5: Route admin, namespace, and root-grant writes through the helper**

Load complete prior payloads before update/delete. For delete compensation, recreate the record and persist the replacement `remote_id`. Supply `markError` as `UPDATE domains SET status='error' WHERE id=?`.

- [ ] **Step 6: Run all server route and end-to-end tests**

Run: `npm test -- --run server/routes.test.ts server/e2e.test.ts server/dns-change.test.ts`

- [ ] **Step 7: Commit**

```bash
git add server/dns-change.ts server/dns-change.test.ts server/routes/dns.ts server/routes/portal-domains.ts server/routes/grants.ts
git commit -m "fix: compensate partial dns writes"
```

### Task 4: Harden Authentication, Proxy Handling, And Session Reset

**Files:**
- Modify: `server/auth.test.ts`
- Modify: `server/auth.ts`
- Modify: `server/user-auth.test.ts`
- Modify: `server/user-auth.ts`
- Modify: `server/routes.test.ts`
- Modify: `server/routes/auth.ts`
- Modify: `server/config.ts`
- Modify: `server/app.ts`
- Modify: `server/server.ts`
- Modify: `README.deploy.md`

**Interfaces:**
- `ServerConfig` adds `host: string` and `trustProxy: string | boolean`.
- `LoginAttemptLimiter` accepts an optional maximum key count and evicts expired entries.
- `UserAuthRepository` replaces `updatePassword` with `updatePasswordAndRevokeSessions`.

- [ ] **Step 1: Write failing limiter eviction and route throttling tests**

Assert expired limiter keys no longer consume capacity. Send repeated forgot-password requests with `X-Forwarded-For` through a loopback request and assert 429 after the configured threshold; verify a different email has a separate bucket.

- [ ] **Step 2: Run auth tests and verify RED**

Run: `npm test -- --run server/auth.test.ts server/routes.test.ts`

- [ ] **Step 3: Implement proxy-aware bounded limits**

Configure `app.set('trust proxy', config.trustProxy)`. Key login limits by `${request.ip}:${email}` and code-send limits by the same shape. Sweep expired entries before enforcing the maximum map size.

- [ ] **Step 4: Write a failing password-reset session revocation test**

Extend `MemoryUserRepository` with a session counter and assert `resetPassword` calls the atomic repository method exactly once.

```ts
expect(repository.revokedUserIds).toEqual([user.id])
```

- [ ] **Step 5: Run user auth tests and verify RED**

Run: `npm test -- --run server/user-auth.test.ts`

- [ ] **Step 6: Implement atomic password update and session revocation**

In `MySqlUserAuthRepository`, acquire a connection, update `users.password_hash`, revoke active `user_sessions`, and commit. Update the memory repository and service interface.

- [ ] **Step 7: Add host and trust-proxy configuration**

Default `HOST` to `127.0.0.1` and `TRUST_PROXY` to `loopback`. Bind with `app.listen(config.port, config.host, ...)`. Document both variables and the single-proxy assumption.

- [ ] **Step 8: Run focused tests and typecheck**

Run: `npm test -- --run server/auth.test.ts server/user-auth.test.ts server/routes.test.ts && npm run typecheck`

- [ ] **Step 9: Commit**

```bash
git add server/auth.test.ts server/auth.ts server/user-auth.test.ts server/user-auth.ts server/routes.test.ts server/routes/auth.ts server/config.ts server/app.ts server/server.ts README.deploy.md
git commit -m "fix: harden authentication boundaries"
```

### Task 5: Enforce Server-Side Price And DNS Validation

**Files:**
- Modify: `server/routes.test.ts`
- Modify: `server/routes/dns.ts`
- Modify: `server/routes/platform.ts`

**Interfaces:**
- `parseRecordPayload` keeps returning `RecordPayload` and throws `ApiError(400, 'INVALID_DNS_RECORD', ...)` for invalid input.

- [ ] **Step 1: Write failing validation cases**

Add table cases for invalid IPv4, IPv6, CNAME/NS/MX names, missing or out-of-range MX priority, invalid CAA flags/value, invalid host, NaN price, and Infinity price.

- [ ] **Step 2: Run route tests and verify RED**

Run: `npm test -- --run server/routes.test.ts`

- [ ] **Step 3: Implement validation with Node standard library**

Use `isIP` from `node:net` and `domainToASCII` from `node:url`. Validate DNS labels, record-specific values, integer priority bounds, and maximum database lengths. Use `Number.isFinite` for prices and order amounts.

- [ ] **Step 4: Run route tests and verify GREEN**

Run: `npm test -- --run server/routes.test.ts`

- [ ] **Step 5: Commit**

```bash
git add server/routes.test.ts server/routes/dns.ts server/routes/platform.ts
git commit -m "fix: validate dns and monetary inputs"
```

### Task 6: Upgrade Dialog, Navigation, Touch, Contrast, And Countdown Behavior

**Files:**
- Modify: `src/apps/entries.test.tsx`
- Modify: `src/components/Ui.tsx`
- Modify: `src/components/AppShell.tsx`
- Modify: `src/apps/PortalApp.tsx`
- Modify: `src/styles.css`

**Interfaces:**
- `Modal` props remain unchanged.
- Add exported pure helper `hasPendingCountdown(orders: PortalOrder[]): boolean` for timer testing.

- [ ] **Step 1: Write failing semantic markup tests**

Render both applications and assert `aria-current="page"`, `aria-pressed`, and native `<dialog>` markup are present. Test `hasPendingCountdown` with pending and non-pending orders.

- [ ] **Step 2: Run frontend tests and verify RED**

Run: `npm test -- --run src/apps/entries.test.tsx`

- [ ] **Step 3: Implement native modal and drawer behavior**

Use `HTMLDialogElement.showModal()` in an effect, handle `cancel` with `onClose`, close on outside-pointer hit testing, and rely on native focus restoration/inert behavior. Use the same pattern for mobile navigation. Keep desktop sidebar markup unchanged.

- [ ] **Step 4: Add selected-state semantics and conditional countdown timer**

Set `aria-current` on active navigation buttons and `aria-pressed` on cycle/payment segmented buttons. Start the one-second interval only when `hasPendingCountdown(orders)` is true.

- [ ] **Step 5: Fix contrast and coarse-pointer targets**

Darken `--subtle` to an AA-compliant value. Under `@media (pointer: coarse)`, set `.button`, `.icon-button`, segmented buttons, auth links, and toast dismissal to at least 44px in both dimensions.

- [ ] **Step 6: Run frontend tests and typecheck**

Run: `npm test -- --run src/apps/entries.test.tsx src/App.test.tsx && npm run typecheck`

- [ ] **Step 7: Commit**

```bash
git add src/apps/entries.test.tsx src/components/Ui.tsx src/components/AppShell.tsx src/apps/PortalApp.tsx src/styles.css
git commit -m "fix: harden responsive interface semantics"
```

### Task 7: Full Verification And Browser Acceptance

**Files:**
- Modify only if verification reveals a regression.

- [ ] **Step 1: Run complete automated verification**

```bash
npm test -- --run
npm run typecheck
npm run build
npm audit --omit=dev
git diff --check
```

Expected: 0 failing tests, successful typecheck/build, 0 known production dependency vulnerabilities, and no whitespace errors.

- [ ] **Step 2: Run desktop browser acceptance**

Open `admin.html` and `portal.html`. Verify dialog focus starts inside, `Escape` closes, focus returns to the invoker, current navigation is announced, and no console errors occur.

- [ ] **Step 3: Run responsive browser acceptance**

Verify 320x568, 390x844, 768x1024, and desktop widths. Confirm no horizontal overflow, modal/drawer content fits, and coarse-pointer targets compute to at least 44x44.

- [ ] **Step 4: Run the design detector**

Run: `node /Users/easyeasy/.codex/skills/impeccable/scripts/detect.mjs --json src`

Review findings against the product register; do not treat permitted system-font use as a defect.

- [ ] **Step 5: Review final diff and status**

Run: `git diff HEAD~6 --stat && git status --short --branch`

Expected: only scoped production-hardening files changed and the worktree is clean after commits.
