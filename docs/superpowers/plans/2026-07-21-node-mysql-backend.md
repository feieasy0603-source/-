# Node.js + MySQL 内部部署后端 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为现有域名解析平台增加可运行在单个 Node.js 进程中的 Express + MySQL API、管理员登录、阿里云 Provider 边界和前端远程状态接入。

**Architecture:** Node 进程在生产中托管 `dist` 和 `/api`。MySQL 是业务数据唯一来源，前端通过 API 读取和提交变更；本地没有后端时保留现有演示数据作为开发降级。会话使用 MySQL 中的随机 token hash，阿里云调用隔离在 Provider 适配器中。

**Tech Stack:** Node.js 22、Express、mysql2/promise、helmet、dotenv、TypeScript、React、Vitest、MySQL 8+

## Global Constraints

- Node.js 进程直接运行，不创建 Docker 或容器配置。
- MySQL 使用 InnoDB、UTC 时间、`DECIMAL(10,2)` 金额和参数化 SQL。
- 管理员密码只保存 `crypto.scrypt` 哈希，登录使用 HttpOnly SameSite Cookie。
- 阿里云 AccessKey 只从服务端环境变量读取，绝不进入前端 bundle、日志或 API 响应。
- 首阶段不实现 EPP、实名认证、支付回调、发票、财务对账和多管理员。
- 没有 API 服务时前端继续使用当前演示数据，避免本地预览不可用。

---

### Task 1: 后端配置、迁移与安全工具

**Files:**
- Modify: `package.json`
- Create: `.env.example`
- Create: `server/config.ts`
- Create: `server/db.ts`
- Create: `server/auth.ts`
- Create: `server/auth.test.ts`
- Create: `server/migrations/001_initial.sql`
- Create: `server/migrate.ts`

**Interfaces:**
- Produces: `loadConfig()`, `pool`, `hashPassword()`, `verifyPassword()`, `createSessionToken()`, `hashSessionToken()` and MySQL schema.

- [ ] **Step 1: Add failing security tests**

```ts
import { describe, expect, it } from 'vitest'
import { createSessionToken, hashPassword, hashSessionToken, verifyPassword } from './auth'

describe('server authentication primitives', () => {
  it('verifies a scrypt password and rejects a different password', async () => {
    const encoded = await hashPassword('correct horse battery staple')
    expect(await verifyPassword('correct horse battery staple', encoded)).toBe(true)
    expect(await verifyPassword('wrong password', encoded)).toBe(false)
  })

  it('creates non-reversible session token hashes', () => {
    const token = createSessionToken()
    expect(token).toHaveLength(64)
    expect(hashSessionToken(token)).not.toBe(token)
    expect(hashSessionToken(token)).toBe(hashSessionToken(token))
  })
})
```

- [ ] **Step 2: Run the test and verify RED**

Run: `npm test -- --run server/auth.test.ts`

Expected: FAIL because `server/auth.ts` does not exist.

- [ ] **Step 3: Add dependencies and implement configuration/security**

Add `express`, `mysql2`, `helmet`, `dotenv`, `supertest`, `@types/express`, `@types/node`, `@types/supertest` and scripts `server`, `dev:server`, `db:migrate`, `db:seed`. Implement scrypt with a random 16-byte salt and a constant-time `timingSafeEqual`; session token generation uses `randomBytes(32).toString('hex')`, while the database stores `sha256` only.

- [ ] **Step 4: Add the MySQL schema and migration runner**

Create tables `schema_migrations`, `admins`, `sessions`, `customers`, `domain_sources`, `domains`, `plans`, `orders`, `subscriptions`, `dns_records`, `activities`; use foreign keys, indexes on status and customer/domain IDs, `DECIMAL(10,2)` for prices, and `utf8mb4`. `server/migrate.ts` reads numbered SQL files, records applied filenames and exits non-zero when `MYSQL_URL` is missing.

- [ ] **Step 5: Run tests and migration type checks**

Run: `npm test -- --run server/auth.test.ts && npm run typecheck`

Expected: 2 security tests pass and TypeScript exits 0.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json .env.example server
git commit -m "feat: add mysql schema and session security"
```

### Task 2: API routes and provider boundary

**Files:**
- Create: `server/app.ts`
- Create: `server/server.ts`
- Create: `server/provider.ts`
- Create: `server/aliyun-provider.ts`
- Create: `server/routes/auth.ts`
- Create: `server/routes/platform.ts`
- Create: `server/routes/customer.ts`
- Create: `server/routes/dns.ts`
- Create: `server/routes.test.ts`

**Interfaces:**
- Consumes: `pool`, auth helpers and migrated tables from Task 1.
- Produces: Express `app`, authenticated API routes and `AliyunDnsProvider` methods `listZones`, `listRecords`, `createRecord`, `updateRecord`, `deleteRecord`.

- [ ] **Step 1: Write failing route tests**

```ts
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'

describe('API boundary', () => {
  it('returns a consistent unauthorized response', async () => {
    const response = await request(createApp({ db: null })).get('/api/me')
    expect(response.status).toBe(401)
    expect(response.body.error.code).toBe('UNAUTHORIZED')
  })

  it('reports health without exposing credentials', async () => {
    const response = await request(createApp({ db: null })).get('/api/health')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true })
    expect(JSON.stringify(response.body)).not.toContain('AccessKey')
  })
})
```

- [ ] **Step 2: Run the test and verify RED**

Run: `npm test -- --run server/routes.test.ts`

Expected: FAIL because `server/app.ts` and the route modules do not exist.

- [ ] **Step 3: Implement app middleware and auth routes**

Create `createApp({ db })` with JSON body limit 1mb, `helmet`, health route, cookie parsing, request error normalization and `requireAdmin` middleware. Implement login transaction: look up admin by email, verify scrypt, create a session row with a 30-day expiry, set the cookie, and return `{ user }`. Logout revokes the session row and clears the cookie.

- [ ] **Step 4: Implement platform/customer/DNS routes**

Use parameterized SQL and transactions. Implement bootstrap/dashboard reads, domain listing and sync, customer and plan reads, order creation, payment confirmation, proof submission, renewal toggle, and DNS CRUD. Payment confirmation updates `orders`, `domains` only for root plans, `subscriptions`, and `activities` in one transaction. DNS mutations call the provider first and write local rows only after success.

- [ ] **Step 5: Implement the Provider interface and Aliyun signer**

`AliyunDnsProvider` sends POST form requests to `https://alidns.aliyuncs.com/` with `DescribeDomains`, `DescribeDomainRecords`, `AddDomainRecord`, `UpdateDomainRecord`, and `DeleteDomainRecord`, following the signing logic used by `klsf/kldns`. Missing credentials throw a typed configuration error; response error codes become 502 API errors.

- [ ] **Step 6: Run route tests and type checks**

Run: `npm test -- --run server/routes.test.ts && npm run typecheck`

Expected: route tests pass and TypeScript exits 0.

- [ ] **Step 7: Commit**

```bash
git add server package.json package-lock.json
git commit -m "feat: add authenticated platform api"
```

### Task 3: Frontend API client and login gate

**Files:**
- Create: `src/api/client.ts`
- Create: `src/components/LoginScreen.tsx`
- Modify: `src/App.tsx`
- Modify: `src/state/store.ts`
- Create: `src/api/client.test.ts`

**Interfaces:**
- Consumes: JSON API routes from Task 2.
- Produces: `api.getSession()`, `api.login()`, `api.logout()`, `api.getBootstrap()` and mutation methods used by `App`.

- [ ] **Step 1: Write failing API client tests**

```ts
import { describe, expect, it, vi } from 'vitest'
import { ApiError, createApiClient } from './client'

describe('frontend API client', () => {
  it('normalizes API errors and sends cookies', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '请先登录' } }), { status: 401 }))
    const client = createApiClient(fetcher)
    await expect(client.getSession()).rejects.toBeInstanceOf(ApiError)
    expect(fetcher).toHaveBeenCalledWith('/api/me', expect.objectContaining({ credentials: 'include' }))
  })
})
```

- [ ] **Step 2: Run the test and verify RED**

Run: `npm test -- --run src/api/client.test.ts`

Expected: FAIL because `src/api/client.ts` does not exist.

- [ ] **Step 3: Implement API client and login screen**

Create a small fetch wrapper with `credentials: 'include'`, JSON parsing, `ApiError`, and methods for auth, bootstrap and platform mutations. Login screen contains email/password fields, inline errors, loading state and a first-login environment note.

- [ ] **Step 4: Connect App to remote state without breaking demo fallback**

On mount, call `getSession()` then `getBootstrap()`. If the API returns 401, render LoginScreen; if the request fails because no server exists, use the existing demo state. When authenticated, replace local reducer actions with the matching API call and refresh bootstrap; keep local reducer only for offline demo mode. Remove unconditional `localStorage` writes for authenticated state.

- [ ] **Step 5: Run client tests and browser build**

Run: `npm test -- --run src/api/client.test.ts src/App.test.tsx && npm run typecheck && npm run build`

Expected: API client, application, typecheck and build all pass.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "feat: connect frontend to authenticated api"
```

### Task 4: Seed, deployment scripts and final acceptance

**Files:**
- Create: `server/seed.ts`
- Create: `README.deploy.md`
- Modify: `package.json`
- Modify: `.gitignore`

**Interfaces:**
- Consumes: migrations and API from Tasks 1-3.
- Produces: repeatable internal deployment commands and documented environment contract.

- [ ] **Step 1: Write seed idempotency test**

Add a pure `seedPlanRows()` helper test asserting two runs produce the same plan keys and do not duplicate rows.

- [ ] **Step 2: Implement idempotent seed and deployment scripts**

Seed the administrator from `ADMIN_EMAIL` and `ADMIN_PASSWORD`, default plans, five demo customers, synced domains and sample records using `INSERT ... ON DUPLICATE KEY UPDATE`. Add `npm run server` to run `dist/server/server.js`, `npm run dev:server` for TypeScript development, and `npm run db:migrate` / `npm run db:seed`.

- [ ] **Step 3: Document Node process deployment**

Document Node 22+, MySQL 8+, database creation, environment variables, migration/seed order, `npm run build`, `npm run server`, reverse proxy HTTPS requirement, health check URL and how to rotate `SESSION_SECRET` or revoke sessions.

- [ ] **Step 4: Run the complete verification suite**

Run: `npm run typecheck && npm test -- --run && npm run build && git diff --check`

Expected: all tests pass, TypeScript exits 0, Vite build exits 0 and diff check is clean.

- [ ] **Step 5: Commit**

```bash
git add server README.deploy.md package.json package-lock.json .gitignore
git commit -m "docs: add internal node mysql deployment"
```
