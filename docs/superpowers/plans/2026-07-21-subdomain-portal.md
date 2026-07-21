# 二级域名销售平台 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将当前单页演示升级为独立管理端与客户门户，支持邮箱账号、二级域名独占购买、主域名一次性授权、支付宝/线下收款、SMTP 通知和 MySQL 审计。

**Architecture:** 两个 Vite HTML 入口复用共享 React 组件：`admin.html` 渲染管理端，`portal.html` 渲染客户门户；Node API 根据管理员或客户 Cookie 隔离资源。MySQL 迁移增加账号、命名空间、授权、支付、验证码、通知和审批表，定时任务处理 30 分钟锁定与邮件重试。

**Tech Stack:** React + Vite + TypeScript、Node.js 22 + Express、MySQL 8、mysql2/promise、Node crypto、SMTP、支付宝回调 Provider

## Global Constraints

- 本系统不是域名注册商，不接入注册局 EPP。
- 管理端与客户门户独立入口、独立 Cookie 和权限中间件。
- 二级域名前缀未占用即可下单，订单锁定 30 分钟。
- 客户可管理已购买二级命名空间及其所有下级主机记录。
- 主域名只能被一个客户独占授权；管理员可直接修改，客户先申请后一次性批准。
- 支付支持支付宝异步回调和线下付款凭证。
- 注册与找回密码通过通用 SMTP 验证码。

---

### Task 1: 客户账号与权限数据层

**Files:**
- Create: `server/migrations/002_portal.sql`
- Create: `server/user-auth.ts`
- Create: `server/user-auth.test.ts`
- Modify: `server/routes/auth.ts`
- Modify: `server/app.ts`

**Interfaces:**
- Produces: `users`, `user_sessions`, `verification_codes`, `requireUser`, `registerUser`, `verifyEmailCode`, `requestPasswordReset`.

- [ ] **Step 1: Write failing user-auth tests**

```ts
it('accepts a normalized unique email and rejects a duplicate', async () => {
  const repository = new MemoryUserRepository()
  await registerUser(repository, 'Customer@Example.com', 'correct horse battery staple')
  await expect(registerUser(repository, 'customer@example.com', 'another password')).rejects.toMatchObject({ code: 'EMAIL_TAKEN' })
})
```

- [ ] **Step 2: Run `npm test -- --run server/user-auth.test.ts` and verify RED**

- [ ] **Step 3: Add MySQL tables and scrypt-backed user registration/login**

Create customer users with email verification state, password hash, role-independent sessions and six-digit codes with expiry/attempt limits. Add `/api/portal/auth/register`, `/verify-email`, `/login`, `/logout`, `/forgot-password`, `/reset-password`, and `/api/portal/me`.

- [ ] **Step 4: Add permission middleware and run tests**

Run: `npm test -- --run server/user-auth.test.ts server/auth.test.ts && npm run typecheck`

Expected: all account and existing admin security tests pass.

- [ ] **Step 5: Commit**

```bash
git add server package.json package-lock.json
git commit -m "feat: add customer accounts and portal sessions"
```

### Task 2: 二级命名空间与主域名授权

**Files:**
- Create: `server/migrations/003_namespaces.sql`
- Create: `server/namespace-rules.ts`
- Create: `server/namespace-rules.test.ts`
- Create: `server/routes/portal-domains.ts`
- Create: `server/routes/grants.ts`
- Modify: `server/routes/platform.ts`
- Modify: `server/routes/dns.ts`

**Interfaces:**
- Produces: `normalizeNamespace()`, `reserveNamespace()`, `releaseExpiredReservations()`, `requestRootGrant()`, `approveRootGrant()`.

- [ ] **Step 1: Write failing namespace tests**

```ts
it('allows a free prefix, rejects duplicate prefixes, and releases after 30 minutes', () => {
  expect(reserveNamespace('domain-1', ' Shop ', new Date('2026-07-21T10:00:00Z')).status).toBe('pending')
  expect(reserveNamespace('domain-1', 'shop', new Date('2026-07-21T10:01:00Z')).status).toBe('occupied')
  expect(releaseExpiredReservations(new Date('2026-07-21T10:30:01Z'))).toContain('shop')
})
```

- [ ] **Step 2: Run namespace tests and verify RED**

- [ ] **Step 3: Add unique namespace, root grant and DNS request tables**

Use a unique key `(domain_id, normalized_prefix)`. Root grants have one active row per domain. Add server routes for availability, reservation, order creation, root grant request/approval, and ownership-scoped record reads/writes. RR values for `www.shop.example.com` map to `www.shop` in the parent Aliyun zone.

- [ ] **Step 4: Add transaction tests for ownership and root exclusivity**

Run: `npm test -- --run server/namespace-rules.test.ts server/routes.test.ts && npm run typecheck`

Expected: a second customer cannot reserve the same prefix or receive a root grant already held by another customer.

- [ ] **Step 5: Commit**

```bash
git add server
git commit -m "feat: add subdomain namespaces and root grants"
```

### Task 3: 独立管理端与客户门户入口

**Files:**
- Create: `admin.html`
- Create: `portal.html`
- Create: `src/admin-main.tsx`
- Create: `src/portal-main.tsx`
- Create: `src/apps/AdminApp.tsx`
- Create: `src/apps/PortalApp.tsx`
- Create: `src/components/PortalAuthScreen.tsx`
- Modify: `vite.config.ts`
- Modify: `src/App.tsx`
- Modify: `src/components/AppShell.tsx`

**Interfaces:**
- Produces: separate admin and portal bundles with no view-switch control and independent auth bootstrapping.

- [ ] **Step 1: Write failing entry tests**

```ts
it('renders the portal without an admin navigation switch', () => {
  const html = renderToStaticMarkup(<PortalApp initialState={createDemoState()} />)
  expect(html).toContain('客户门户')
  expect(html).not.toContain('管理端')
})
```

- [ ] **Step 2: Run entry tests and verify RED**

- [ ] **Step 3: Configure Vite multi-page inputs**

Add `admin.html` and `portal.html` entries. `AdminApp` renders the existing operational pages with admin auth; `PortalApp` renders marketplace, namespace DNS and customer orders with portal auth. Remove the shared `管理端/客户端` segmented control from both production shells.

- [ ] **Step 4: Connect portal registration/login and namespace checkout UI**

Add registration, email-code verification, password reset, prefix availability feedback, 30-minute reservation countdown, Alipay/line-payment selection, and root grant request status. Use the existing visual tokens and table/modal vocabulary.

- [ ] **Step 5: Run frontend tests, typecheck and build**

Run: `npm test -- --run src/App.test.tsx src/apps && npm run typecheck && npm run build`

Expected: both `dist/admin.html` and `dist/portal.html` exist and neither entry contains the opposite navigation.

- [ ] **Step 6: Commit**

```bash
git add admin.html portal.html src vite.config.ts
git commit -m "feat: split admin and customer portal entries"
```

### Task 4: 支付、SMTP 通知与后台任务

**Files:**
- Create: `server/payment/alipay.ts`
- Create: `server/payment/alipay.test.ts`
- Create: `server/notifications/mailer.ts`
- Create: `server/notifications/worker.ts`
- Create: `server/jobs.ts`
- Create: `server/migrations/004_payments_notifications.sql`
- Modify: `server/routes/platform.ts`
- Modify: `server/server.ts`
- Modify: `.env.example`
- Modify: `README.deploy.md`

**Interfaces:**
- Produces: `AlipayProvider.createOrder()`, `AlipayProvider.verifyCallback()`, `enqueueNotification()`, `runMaintenanceJobs()`.

- [ ] **Step 1: Write failing callback and expiry tests**

```ts
it('accepts a valid Alipay callback only once', async () => {
  const callback = validSignedCallback({ trade_no: '202607210001', trade_status: 'TRADE_SUCCESS' })
  expect(await verifyAndApplyCallback(callback)).toMatchObject({ applied: true })
  expect(await verifyAndApplyCallback(callback)).toMatchObject({ applied: false, reason: 'duplicate' })
})
```

- [ ] **Step 2: Run tests and verify RED**

- [ ] **Step 3: Implement signed Alipay adapter and callback transaction**

Use configurable `ALIPAY_APP_ID`, `ALIPAY_PRIVATE_KEY`, `ALIPAY_PUBLIC_KEY`, `ALIPAY_GATEWAY`. Store payment transaction IDs uniquely, verify signatures before activation, and make repeated callbacks no-ops.

- [ ] **Step 4: Implement SMTP queue and maintenance jobs**

Use `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`. Persist notification jobs, retry failed mail with capped exponential backoff, release namespace orders older than 30 minutes, send expiry reminders and mark expired subscriptions without deleting DNS records.

- [ ] **Step 5: Run all tests and document production callbacks**

Run: `npm test -- --run server/payment server/notifications && npm run typecheck && npm run build`

Expected: callback idempotency, notification retries and namespace release pass.

- [ ] **Step 6: Commit**

```bash
git add server .env.example README.deploy.md
git commit -m "feat: add alipay smtp notifications and jobs"
```

### Task 5: End-to-end acceptance

**Files:**
- Create: `server/e2e.test.ts`
- Modify: `README.deploy.md`

- [ ] **Step 1: Run a MySQL-backed test database**

Create a dedicated test schema, execute migrations and seed, then run API tests against it; never reuse the production schema.

- [ ] **Step 2: Verify the complete workflow**

Verify customer registration/code/login, prefix availability, 30-minute reservation, duplicate reservation rejection, Alipay callback idempotency, offline proof approval, namespace DNS CRUD, root grant exclusivity, admin direct root DNS change, SMTP retry state, and separate admin/portal session cookies.

- [ ] **Step 3: Run the final suite**

Run: `npm run typecheck && npm test -- --run && npm run build && git diff --check`

Expected: all tests pass, both frontends build, and no credentials appear in generated assets.
