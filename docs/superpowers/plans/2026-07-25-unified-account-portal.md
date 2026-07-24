# Unified Account Portal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver one customer-first application entry where normal customers can maintain their account and linked administrators can use customer features then switch to the administration view.

**Architecture:** Keep the separate `admins`, `users`, `sessions`, and `user_sessions` trust boundaries. Add a one-to-one `users.admin_id` link so every administrator has a normal `customerId` for portal data ownership. A unified React root discovers both session cookies, renders portal mode by default, and passes the shared identity/settings controls into the existing portal and administration views.

**Tech Stack:** React 19, TypeScript, Vite, Vitest, Express 5, mysql2/promise, MySQL, Lucide.

## Global Constraints

- Keep `chengyu_session` for administrator authorization and `chengyu_portal_session` for portal authorization; both remain HttpOnly and SameSite=Lax.
- A portal route always derives ownership from `customerId`; it must never accept an administrator ID as a replacement.
- A linked administrator gets exactly one active `users` row and one `customers` row, both created atomically on first successful administrator login or portal switch.
- Normal customers can edit only their own display name, email, and password.
- Do not add avatar upload, avatar selection, file storage, or an editable avatar field. Use the first display-name character only as the existing account mark.
- Email and password changes require the current password. Email change additionally requires a six-digit code delivered to the proposed new email; successful email/password changes revoke both session types.
- All SQL uses parameter placeholders. Do not expose password hashes, session tokens, credentials, or raw verification codes in responses or logs.
- Retain `portal.html` and `admin.html` as compatibility URLs, but mount the same unified root from all three HTML entries.

---

### Task 1: Add the linked-account and email-change schema

**Files:**
- Create: `server/migrations/009_unified_account_portal.sql`
- Modify: `server/migrations.test.ts`

**Interfaces:**
- Produces `users.admin_id` as the one-to-one administrator link.
- Produces `email_change_requests` for unverified proposed email addresses.
- Consumes the existing `admins(id)` and `users(id)` foreign-key targets.

- [ ] **Step 1: Write the failing migration-shape test**

Add a test that reads the new migration and asserts the exact schema protections before adding the SQL:

```ts
it('defines an administrator-linked portal user and expiring email-change requests', async () => {
  const sql = await readFile(new URL('./migrations/009_unified_account_portal.sql', import.meta.url), 'utf8')

  expect(sql).toContain('ADD COLUMN admin_id BIGINT UNSIGNED NULL')
  expect(sql).toContain('ADD UNIQUE KEY uq_users_admin (admin_id)')
  expect(sql).toContain('FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE')
  expect(sql).toContain('CREATE TABLE IF NOT EXISTS email_change_requests')
  expect(sql).toContain('FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE')
  expect(sql).toContain('INDEX idx_email_change_active (user_id, consumed_at, expires_at, id)')
})
```

- [ ] **Step 2: Run the migration test to verify it fails**

Run: `npm test -- --run server/migrations.test.ts`

Expected: FAIL because `009_unified_account_portal.sql` does not exist.

- [ ] **Step 3: Add the minimal migration**

Create the migration with this exact DDL:

```sql
ALTER TABLE users
  ADD COLUMN admin_id BIGINT UNSIGNED NULL AFTER customer_id,
  ADD UNIQUE KEY uq_users_admin (admin_id),
  ADD CONSTRAINT fk_users_admin FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS email_change_requests (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  new_email VARCHAR(255) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  consumed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  CONSTRAINT fk_email_change_requests_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_email_change_active (user_id, consumed_at, expires_at, id),
  INDEX idx_email_change_new_email (new_email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

Do not add a nullable `pending_email` column to `users`; the request table keeps an unverified address outside the active account identity.

- [ ] **Step 4: Run the migration test to verify it passes**

Run: `npm test -- --run server/migrations.test.ts`

Expected: PASS, including the existing replay-safety coverage for migration 008.

- [ ] **Step 5: Commit the schema task**

```bash
git add server/migrations/009_unified_account_portal.sql server/migrations.test.ts
git commit -m "feat: add unified account schema"
```

### Task 2: Build tested linked-identity and session primitives

**Files:**
- Create: `server/account-identity.ts`
- Create: `server/account-identity.test.ts`
- Modify: `server/routes/auth.ts`

**Interfaces:**
- Produces `AccountProfile`, `ensureAdminPortalUser`, and `resolvePortalProfile`.
- `server/routes/auth.ts` produces `issuePortalSession`, `issueAdminSession`, `revokePortalSessions`, and `revokeAdminSessions`.
- Consumes `Pool`, `PoolConnection`, `createSessionToken`, `hashSessionToken`, `hashPassword`, and `verifyPassword`.
- `ensureAdminPortalUser(db, admin)` returns `{ userId, customerId, email, displayName, adminId, canManagePlatform: true }` and sets no HTTP cookies itself.

- [ ] **Step 1: Write failing unit tests for idempotent administrator provisioning and profile validation**

Start with pure validation behavior. The real administrator-provisioning behavior is covered against MySQL in Task 3:

```ts
describe('linked account identity', () => {
  it('rejects display names outside the 2-120 character range', () => {
    expect(() => validateDisplayName('A')).toThrow('用户名长度需为 2 到 120 个字符')
    expect(validateDisplayName(' 澄域管理员 ')).toBe('澄域管理员')
  })

})
```

- [ ] **Step 2: Run the identity tests to verify they fail**

Run: `npm test -- --run server/account-identity.test.ts`

Expected: FAIL because `account-identity.ts` does not exist.

- [ ] **Step 3: Implement a focused identity service**

In `server/account-identity.ts`, define the transport-neutral types and service contract:

```ts
import { randomUUID } from 'node:crypto'
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise'

export interface AccountProfile {
  userId: number
  customerId: number
  displayName: string
  email: string
  adminId: number | null
  canManagePlatform: boolean
}

export interface AdminCredential {
  id: number
  email: string
  passwordHash: string
  status: 'active' | 'disabled'
}

export class AccountIdentityError extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}

interface LinkedUserRow extends RowDataPacket {
  user_id: number
  customer_id: number
  display_name: string
  email: string
}

export function validateDisplayName(input: string): string {
  const value = input.trim()
  if (value.length < 2 || value.length > 120) throw new AccountIdentityError('INVALID_NAME', '用户名长度需为 2 到 120 个字符')
  return value
}

export async function ensureAdminPortalUser(db: Pool, admin: AdminCredential): Promise<AccountProfile> {
  const connection = await db.getConnection()
  try {
    await connection.beginTransaction()
    const [linked] = await connection.query<LinkedUserRow[]>('SELECT u.id AS user_id, u.customer_id, c.name AS display_name, u.email FROM users u JOIN customers c ON c.id=u.customer_id WHERE u.admin_id=? LIMIT 1 FOR UPDATE', [admin.id])
    if (linked[0]) {
      await connection.query('UPDATE customers SET email=? WHERE id=?', [admin.email, linked[0].customer_id])
      await connection.commit()
      return { userId: linked[0].user_id, customerId: linked[0].customer_id, displayName: linked[0].display_name, email: admin.email, adminId: admin.id, canManagePlatform: true }
    }
    const [collision] = await connection.query<RowDataPacket[]>('SELECT id FROM users WHERE email=? LIMIT 1 FOR UPDATE', [admin.email])
    if (collision[0]) throw new AccountIdentityError('EMAIL_TAKEN', '该邮箱已被其他客户账号使用')
    const [customer] = await connection.query<ResultSetHeader>('INSERT INTO customers (public_id, name, company, email, phone, status) VALUES (?, ?, ?, ?, ?, ?)', [`customer-${randomUUID()}`, admin.email.split('@')[0], '', admin.email, '', 'active'])
    const [user] = await connection.query<ResultSetHeader>("INSERT INTO users (public_id, customer_id, admin_id, email, password_hash, status, email_verified_at) VALUES (?, ?, ?, ?, ?, 'active', UTC_TIMESTAMP(6))", [`user-${randomUUID()}`, customer.insertId, admin.id, admin.email, admin.passwordHash])
    await connection.commit()
    return { userId: user.insertId, customerId: customer.insertId, displayName: admin.email.split('@')[0], email: admin.email, adminId: admin.id, canManagePlatform: true }
  } catch (error) {
    await connection.rollback()
    throw error
  } finally { connection.release() }
}
```

Implement the MySQL path with a transaction and `SELECT ... FOR UPDATE` on linked user lookup. New linked rows have `status='active'`, `email_verified_at=UTC_TIMESTAMP(6)`, matching administrator email/password hash, `customers.name` equal to the local part of the email, and `users.admin_id=admins.id`.

Move cookie parsing and cookie-option construction into exported helpers in `server/routes/auth.ts` so the service remains HTTP-independent. Add `issuePortalSession`, `issueAdminSession`, `revokePortalSessions`, and `revokeAdminSessions`; each stores only a HMAC token hash and never returns the raw token from a service API.

- [ ] **Step 4: Run the identity tests to verify they pass**

Run: `npm test -- --run server/account-identity.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit the identity task**

```bash
git add server/account-identity.ts server/account-identity.test.ts server/routes/auth.ts
git commit -m "feat: link administrators to portal identities"
```

### Task 3: Integrate dual-session login and preserve authorization boundaries

**Files:**
- Modify: `server/routes/auth.ts`
- Modify: `server/app.ts`
- Modify: `server/routes.test.ts`
- Modify: `server/e2e.test.ts`

**Interfaces:**
- Produces `GET /api/session`, `POST /api/session/logout`, and `POST /api/account/switch-to-portal`.
- `GET /api/session` responds with `{ profile: AccountProfile, canManagePlatform: boolean }` for an active portal session, and 401 otherwise.
- `POST /api/account/switch-to-portal` requires an administrator session, provisions a linked portal user, sets `chengyu_portal_session`, and responds with `{ profile: AccountProfile }`.

- [ ] **Step 1: Write failing route and integration tests**

Add tests for the observable security contract:

```ts
it('gives an administrator both sessions and a portal customer identity after login', async () => {
  const response = await request(app).post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })

  expect(response.status).toBe(200)
  expect(response.headers['set-cookie'].join(';')).toContain('chengyu_session=')
  expect(response.headers['set-cookie'].join(';')).toContain('chengyu_portal_session=')
  const session = await request(app).get('/api/session').set('Cookie', response.headers['set-cookie'])
  expect(session.body).toMatchObject({ canManagePlatform: true, profile: { adminId: expect.any(Number), customerId: expect.any(Number) } })
})

it('does not create a second portal identity on a later administrator login', async () => {
  const first = await request(app).post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })
  const second = await request(app).post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword })

  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  const [rows] = await pool.query<{ count: number }[]>('SELECT COUNT(*) AS count FROM users WHERE admin_id=(SELECT id FROM admins WHERE email=?)', [config.adminEmail])
  expect(rows[0].count).toBe(1)
})

it('does not grant a normal portal user access to administration routes', async () => {
  const customer = await loggedInPortalAgent('customer@example.com')
  expect((await customer.get('/api/bootstrap')).status).toBe(401)
  expect((await customer.get('/api/session')).body.canManagePlatform).toBe(false)
})

it('rejects an existing linked portal session after its administrator is disabled', async () => {
  const admin = await loggedInAdminAgent()
  await pool.query("UPDATE admins SET status='disabled' WHERE email=?", [config.adminEmail])
  expect((await admin.get('/api/portal/domains')).status).toBe(401)
})
```

Restore administrator status in the test cleanup so test order cannot leak state.

- [ ] **Step 2: Run the focused server tests to verify they fail**

Run: `npm test -- --run server/routes.test.ts server/e2e.test.ts`

Expected: FAIL because administrator login currently creates only `chengyu_session`, `/api/session` does not exist, and linked session validity is not checked.

- [ ] **Step 3: Implement the login, session, and guard changes**

Make these changes together:

```ts
// In the administrator login success branch.
const profile = await ensureAdminPortalUser(options.db, { id: admin.id, email: admin.email, passwordHash: admin.password_hash, status: admin.status })
setAdminCookie(response, await issueAdminSession(options.db, admin.id, options.sessionSecret), options.cookieSecure)
setPortalCookie(response, await issuePortalSession(options.db, profile.userId, options.sessionSecret), options.cookieSecure)
response.json({ user: { id: admin.id, email: admin.email }, profile })
```

For `POST /api/portal/auth/login`, first attempt a normal portal login. When the authenticated user has a non-null `adminId`, load that active administrator and issue both the portal and administrator cookies. If normal portal login fails with invalid credentials, attempt an active administrator login with the same normalized email/password; on success provision the linked portal user and set both cookies. Do not disclose which table matched when both attempts fail. Extend `StoredUser`, `UserRow`, and the MySQL user query with `adminId` so this branch has no client-supplied role flag.

Before `POST /api/portal/auth/register` creates a customer, query `admins` for the normalized email and return the existing `EMAIL_TAKEN` error when it belongs to an administrator. When a linked portal user attempts login after its administrator has been disabled, return `ACCOUNT_DISABLED` before issuing either cookie.

Change `requireUser` to join `users` to `admins` and reject a linked record when its administrator is not active:

```sql
SELECT s.user_id, u.customer_id, u.admin_id
FROM user_sessions s
JOIN users u ON u.id=s.user_id
LEFT JOIN admins a ON a.id=u.admin_id
WHERE s.token_hash=?
  AND s.revoked_at IS NULL
  AND s.expires_at>UTC_TIMESTAMP(6)
  AND u.status='active'
  AND (u.admin_id IS NULL OR a.status='active')
LIMIT 1
```

Attach `userId`, `customerId`, and `linkedAdminId` to the request as before; do not attach an administrator principal to portal handlers.

Mount `GET /api/session` before administrator-only `/api` middleware. It resolves the portal session profile and includes `canManagePlatform` only when the linked administrator session cookie is separately valid. `POST /api/session/logout` revokes hashes from both cookies and clears both cookie names. `POST /api/account/switch-to-portal` uses `requireAdmin`, `ensureAdminPortalUser`, and `issuePortalSession`.

Make legacy `POST /api/auth/logout` and `POST /api/portal/auth/logout` call the same linked-account revocation helper when either cookie identifies a linked administrator; normal-customer portal logout still revokes only that customer's portal session. This prevents a visible logout from leaving an administrator's companion session usable.

- [ ] **Step 4: Run the focused server tests to verify they pass**

Run: `npm test -- --run server/routes.test.ts server/e2e.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit the session-boundary task**

```bash
git add server/routes/auth.ts server/app.ts server/routes.test.ts server/e2e.test.ts
git commit -m "feat: issue linked portal sessions for administrators"
```

### Task 4: Implement account profile and secure credential-change APIs

**Files:**
- Create: `server/routes/account.ts`
- Create: `server/routes/account.test.ts`
- Modify: `server/account-identity.ts`
- Modify: `server/app.ts`
- Modify: `server/notifications/mailer.ts`
- Modify: `server/e2e.test.ts`

**Interfaces:**
- Produces `GET /api/account/profile`, `PATCH /api/account/profile`, `POST /api/account/email-change`, `POST /api/account/email-change/confirm`, and `POST /api/account/password`.
- All account routes require a portal session and use `request.userId` plus `request.customerId`; linked administrator synchronization is resolved server-side from `users.admin_id`.
- `AppOptions.sendVerificationCode` accepts `'change_email'` in addition to existing code purposes.

- [ ] **Step 1: Write failing account-route tests**

Cover the complete state transition with a captured email-code sender:

```ts
const sentCodes = new Map<string, string>()
const app = createApp({
  db: pool,
  config,
  sendVerificationCode: async (email, purpose, code) => { sentCodes.set(`${email}:${purpose}`, code) },
})

it('changes only the logged-in customer display name', async () => {
  const portal = await loggedInPortalAgent('name@example.com')
  const response = await portal.patch('/api/account/profile').send({ displayName: '新的客户名称' })

  expect(response.status).toBe(200)
  expect(response.body.profile.displayName).toBe('新的客户名称')
  expect(await customerNameFor('other@example.com')).not.toBe('新的客户名称')
})

it('keeps an email unchanged until its new-address code is confirmed', async () => {
  const portal = await loggedInPortalAgent('account@example.com')
  expect((await portal.post('/api/account/email-change').send({ currentPassword: password, email: 'new@example.com' })).status).toBe(202)
  expect(await emailFor('account@example.com')).toBe('account@example.com')

  const result = await portal.post('/api/account/email-change/confirm').send({ code: sentCodes.get('new@example.com:change_email') })
  expect(result.status).toBe(200)
  expect(await emailFor('new@example.com')).toBe('new@example.com')
  expect((await portal.get('/api/account/profile')).status).toBe(401)
})

it('synchronizes a linked administrator email and password and revokes both sessions', async () => {
  const admin = await loggedInAdminAgent()
  await admin.post('/api/account/email-change').send({ currentPassword: config.adminPassword, email: 'operator@example.com' })
  await admin.post('/api/account/email-change/confirm').send({ code: sentCodes.get('operator@example.com:change_email') })

  expect(await linkedEmails()).toEqual(['operator@example.com', 'operator@example.com', 'operator@example.com'])
  expect((await admin.get('/api/me')).status).toBe(401)
  expect((await admin.get('/api/portal/domains')).status).toBe(401)
})
```

Add invalid-code, expired-code, reused-code, duplicate-email, wrong-current-password, and weak-password cases. Each must assert that the active email/password remains unchanged.

- [ ] **Step 2: Run the account-route tests to verify they fail**

Run: `npm test -- --run server/routes/account.test.ts server/e2e.test.ts`

Expected: FAIL because `server/routes/account.ts` and the account endpoints do not exist.

- [ ] **Step 3: Implement account services and routes**

Use one transaction for each committed identity mutation. Define the route mounting contract:

```ts
export interface AccountRouteOptions {
  db: Pool | null
  sessionSecret: string
  cookieSecure: boolean
  sendVerificationCode: (email: string, purpose: 'change_email', code: string) => Promise<void>
}

export function accountRoutes(options: AccountRouteOptions): Router
```

Implement these concrete behaviors:

```ts
router.patch('/profile', requirePortalUser, async (request, response, next) => {
  const displayName = validateDisplayName(String(request.body?.displayName ?? ''))
  const profile = await updateDisplayName(db, request.userId!, request.customerId!, displayName)
  response.json({ profile })
})

router.post('/email-change', requirePortalUser, async (request, response, next) => {
  const requestData = await createEmailChangeRequest(db, request.userId!, String(request.body?.currentPassword ?? ''), String(request.body?.email ?? ''), sessionSecret)
  await sendVerificationCode(requestData.email, 'change_email', requestData.code)
  response.status(202).json({ message: '验证码已发送到新邮箱' })
})

router.post('/email-change/confirm', requirePortalUser, async (request, response, next) => {
  await confirmEmailChange(db, request.userId!, String(request.body?.code ?? ''), sessionSecret)
  await clearAllAccountSessions(db, request.userId!, request.linkedAdminId ?? null, sessionSecret)
  clearBothCookies(response, cookieSecure)
  response.status(200).json({ message: '邮箱已更新，请重新登录' })
})
```

For a linked administrator, `confirmEmailChange` locks the user and administrator, checks the proposed email against every unrelated `users` and `admins` row, then updates `users.email`, `customers.email`, and `admins.email` together. `changePassword` verifies the current user password before hashing the new password; for a linked user it updates both password hashes in the same transaction. Do not send a notification if the database request fails. Add `change_email` subject/body text to `server/notifications/mailer.ts`.

- [ ] **Step 4: Run the account-route tests to verify they pass**

Run: `npm test -- --run server/routes/account.test.ts server/e2e.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit the account-settings API task**

```bash
git add server/account-identity.ts server/routes/account.ts server/routes/account.test.ts server/app.ts server/notifications/mailer.ts server/e2e.test.ts
git commit -m "feat: add secure account settings APIs"
```

### Task 5: Add typed client support for unified sessions and account settings

**Files:**
- Modify: `src/domain/types.ts`
- Modify: `src/api/client.ts`
- Modify: `src/api/client.test.ts`

**Interfaces:**
- Produces browser types `AccountProfile`, `UnifiedSession`, and `AccountEmailChangeInput`.
- Produces API client methods `session`, `logoutSession`, `accountProfile`, `updateAccountProfile`, `requestEmailChange`, `confirmEmailChange`, `changeAccountPassword`, and `switchToPortal`.

- [ ] **Step 1: Write failing API-client tests**

```ts
it('uses the unified session and account-settings endpoints with credentials', async () => {
  const fetcher = vi.fn().mockResolvedValue(jsonResponse({ profile: { displayName: '客户', email: 'customer@example.com', customerId: 1, adminId: null, canManagePlatform: false } }))
  const client = createApiClient(fetcher)

  await client.session()
  await client.updateAccountProfile('新的名称')
  await client.requestEmailChange({ currentPassword: 'correct horse battery staple', email: 'new@example.com' })
  await client.confirmEmailChange('123456')
  await client.changeAccountPassword({ currentPassword: 'correct horse battery staple', password: 'another correct horse battery staple' })
  await client.logoutSession()

  expect(fetcher).toHaveBeenCalledWith('/api/session', expect.objectContaining({ credentials: 'include' }))
  expect(fetcher).toHaveBeenCalledWith('/api/account/profile', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ displayName: '新的名称' }) }))
  expect(fetcher).toHaveBeenCalledWith('/api/account/email-change/confirm', expect.objectContaining({ method: 'POST', body: JSON.stringify({ code: '123456' }) }))
})
```

- [ ] **Step 2: Run the API-client tests to verify they fail**

Run: `npm test -- --run src/api/client.test.ts`

Expected: FAIL because the new client methods and browser types do not exist.

- [ ] **Step 3: Implement the types and methods**

Add these types to `src/domain/types.ts`:

```ts
export interface AccountProfile {
  userId: number
  customerId: number
  displayName: string
  email: string
  adminId: number | null
  canManagePlatform: boolean
}

export interface UnifiedSession { profile: AccountProfile; canManagePlatform: boolean }
export interface AccountEmailChangeInput { currentPassword: string; email: string }
export interface AccountPasswordChangeInput { currentPassword: string; password: string }
```

Use the existing `request` helper so every new call has `credentials: 'include'` and JSON encoding:

```ts
session: () => request<UnifiedSession>('/api/session'),
logoutSession: () => request<void>('/api/session/logout', { method: 'POST' }),
accountProfile: () => request<{ profile: AccountProfile }>('/api/account/profile'),
updateAccountProfile: (displayName: string) => request<{ profile: AccountProfile }>('/api/account/profile', { method: 'PATCH', body: JSON.stringify({ displayName }) }),
requestEmailChange: (input: AccountEmailChangeInput) => request<{ message: string }>('/api/account/email-change', { method: 'POST', body: JSON.stringify(input) }),
confirmEmailChange: (code: string) => request<{ message: string }>('/api/account/email-change/confirm', { method: 'POST', body: JSON.stringify({ code }) }),
changeAccountPassword: (input: AccountPasswordChangeInput) => request<{ message: string }>('/api/account/password', { method: 'POST', body: JSON.stringify(input) }),
switchToPortal: () => request<{ profile: AccountProfile }>('/api/account/switch-to-portal', { method: 'POST' }),
```

- [ ] **Step 4: Run the API-client tests to verify they pass**

Run: `npm test -- --run src/api/client.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit the client task**

```bash
git add src/domain/types.ts src/api/client.ts src/api/client.test.ts
git commit -m "feat: expose unified account APIs to the client"
```

### Task 6: Add the shared settings control and settings modal

**Files:**
- Create: `src/components/AccountSettingsModal.tsx`
- Create: `src/components/AccountSettingsModal.test.tsx`
- Modify: `src/components/AppShell.tsx`
- Modify: `src/styles.css`

**Interfaces:**
- `AccountSettingsModal` consumes `profile: AccountProfile`, `view: 'portal' | 'admin'`, `onProfileChanged`, `onSwitchView`, and `onSessionInvalidated`.
- `AppShell` consumes `onOpenSettings?: () => void` and renders a top-right Lucide `Settings` icon with accessible tooltip text.

- [ ] **Step 1: Write failing static-render tests**

```tsx
it('renders name, email, and password controls without avatar controls', () => {
  const html = renderToStaticMarkup(<AccountSettingsModal profile={customerProfile} view="portal" onClose={() => undefined} onProfileChanged={() => undefined} onSwitchView={() => undefined} onSessionInvalidated={() => undefined} />)

  expect(html).toContain('账户设置')
  expect(html).toContain('用户名')
  expect(html).toContain('修改邮箱')
  expect(html).toContain('修改密码')
  expect(html).not.toContain('头像')
  expect(html).not.toContain('切换到管理端')
})

it('shows the management switch only for an administrator profile in portal view', () => {
  const html = renderToStaticMarkup(<AccountSettingsModal profile={adminProfile} view="portal" onClose={() => undefined} onProfileChanged={() => undefined} onSwitchView={() => undefined} onSessionInvalidated={() => undefined} />)

  expect(html).toContain('切换到管理端')
})
```

- [ ] **Step 2: Run the component tests to verify they fail**

Run: `npm test -- --run src/components/AccountSettingsModal.test.tsx`

Expected: FAIL because the component does not exist.

- [ ] **Step 3: Implement the modal and topbar trigger**

Structure the modal as three bounded forms, using `Modal`, `Field`, `Button`, and `api`:

```tsx
export function AccountSettingsModal({ profile, view, onClose, onProfileChanged, onSwitchView, onSessionInvalidated }: Props) {
  const [displayName, setDisplayName] = useState(profile.displayName)
  const [emailStep, setEmailStep] = useState<'request' | 'confirm'>('request')
  // Name form: api.updateAccountProfile(displayName), then onProfileChanged(profile).
  // Email request: api.requestEmailChange({ currentPassword, email }), then show six-digit code form.
  // Email confirm and password success: await api call, then onSessionInvalidated().
  // Portal administrators: clear command button calls onSwitchView('admin').
  // Admin view: clear command button calls onSwitchView('portal').
}
```

Keep the management switch as an icon-plus-text command inside settings. In `AppShell`, place the icon-only settings button after `topbar__hint` and before logout:

```tsx
{onOpenSettings && <button className="icon-button" onClick={onOpenSettings} aria-label="账户设置" title="账户设置"><Settings size={17} /></button>}
```

Change `identity` to `{ name: string; detail: string }` and derive the circular mark with `Array.from(identity.name.trim())[0] ?? '用'`; this preserves the existing compact layout without a stored avatar.

Add CSS for `.account-settings`, `.account-settings__section`, `.account-settings__actions`, and `.account-settings__code` using the existing 8px-or-less rounded control language. Add mobile rules so form controls and command buttons use full available width without overflow.

- [ ] **Step 4: Run the component tests to verify they pass**

Run: `npm test -- --run src/components/AccountSettingsModal.test.tsx`

Expected: PASS.

- [ ] **Step 5: Commit the shared settings UI task**

```bash
git add src/components/AccountSettingsModal.tsx src/components/AccountSettingsModal.test.tsx src/components/AppShell.tsx src/styles.css
git commit -m "feat: add shared account settings controls"
```

### Task 7: Make portal and administration views controlled by one session owner

**Files:**
- Modify: `src/apps/PortalApp.tsx`
- Modify: `src/apps/AdminApp.tsx`
- Modify: `src/apps/entries.test.tsx`
- Modify: `src/App.tsx`
- Modify: `src/App.test.tsx`

**Interfaces:**
- `PortalApp` accepts optional managed-session props: `profile`, `onOpenSettings`, `onLogout`, and `onSessionExpired`.
- `AdminApp` accepts the same managed-session props plus `onSwitchToPortal` through the shared settings callback.
- In managed mode neither app independently renders an authentication screen or invokes a second login flow.

- [ ] **Step 1: Write failing view tests for the controlled mode**

Replace the old assertions that prohibit a management switch with these explicit render tests:

```tsx
it('renders a normal customer portal identity without a management command', () => {
  const html = renderToStaticMarkup(<PortalApp initialData={portalData} profile={customerProfile} onOpenSettings={() => undefined} />)
  expect(html).toContain('普通客户')
  expect(html).toContain('账户设置')
  expect(html).not.toContain('平台管理员')
})

it('renders a linked administrator as a portal customer before switching view', () => {
  const html = renderToStaticMarkup(<PortalApp initialData={portalData} profile={adminProfile} onOpenSettings={() => undefined} />)
  expect(html).toContain('运营账户')
  expect(html).toContain('购买二级域名')
  expect(html).not.toContain('经营总览')
})

it('renders administration data in controlled mode without a second login screen', () => {
  const html = renderToStaticMarkup(<AdminApp initialState={createDemoState()} profile={adminProfile} onOpenSettings={() => undefined} />)
  expect(html).toContain('经营总览')
  expect(html).toContain('账户设置')
  expect(html).not.toContain('管理员登录')
})
```

- [ ] **Step 2: Run the view tests to verify they fail**

Run: `npm test -- --run src/apps/entries.test.tsx src/App.test.tsx`

Expected: FAIL because `PortalApp` and `AdminApp` currently own disconnected session checks and hard-coded identities.

- [ ] **Step 3: Refactor only the session ownership boundary**

Add a managed prop shape shared by both files:

```ts
interface ManagedViewProps {
  profile?: AccountProfile
  onOpenSettings?: () => void
  onLogout?: () => Promise<void>
  onSessionExpired?: () => void
}
```

In `PortalApp`, when `profile` is provided, initialize as authenticated and skip `api.portalSession()`. Continue loading domains, orders, namespaces, grants, and capabilities through portal APIs; when an API returns `ApiError` 401, invoke `onSessionExpired` rather than silently treating the view as an unrelated customer login. Pass `profile.displayName`, `profile.email`, `onOpenSettings`, and managed `onLogout` into `AppShell`.

In `AdminApp`, when `profile` is provided, initialize the existing administration data flow as authenticated and skip `api.getSession()`. Retain the legacy standalone login flow only when `profile` is absent so existing isolated render tests remain useful. Pass the controlled profile to `AppShell` instead of the hard-coded `平台管理员` identity.

Keep page-specific state, domain mutation behavior, and existing page components unchanged. Update `App.tsx` to remain a thin compatibility wrapper over `AdminApp` for its existing demo-state test instead of introducing another session owner.

- [ ] **Step 4: Run the view tests to verify they pass**

Run: `npm test -- --run src/apps/entries.test.tsx src/App.test.tsx`

Expected: PASS.

- [ ] **Step 5: Commit the controlled-view task**

```bash
git add src/apps/PortalApp.tsx src/apps/AdminApp.tsx src/apps/entries.test.tsx src/App.tsx src/App.test.tsx
git commit -m "refactor: let unified session control application views"
```

### Task 8: Create the unified React root and route all entries through it

**Files:**
- Create: `src/apps/UnifiedApp.tsx`
- Create: `src/apps/UnifiedApp.test.tsx`
- Create: `src/unified-main.tsx`
- Modify: `src/main.tsx`
- Modify: `src/portal-main.tsx`
- Modify: `src/admin-main.tsx`

**Interfaces:**
- `UnifiedApp({ initialMode?: 'portal' | 'admin' })` owns session discovery, active view, settings visibility, unified logout, and post-login refresh.
- `mountUnifiedApp(initialMode)` mounts `UnifiedApp` under `StrictMode` and imports `styles.css` once.

- [ ] **Step 1: Write failing unified-root render tests**

```tsx
it('defaults a linked administrator to portal mode', () => {
  const html = renderToStaticMarkup(<UnifiedApp initialSession={adminSession} initialPortalData={portalData} initialAdminState={createDemoState()} />)
  expect(html).toContain('购买二级域名')
  expect(html).not.toContain('经营总览')
})

it('uses the legacy admin entry only as an initial preference', () => {
  const html = renderToStaticMarkup(<UnifiedApp initialMode="admin" initialSession={adminSession} initialPortalData={portalData} initialAdminState={createDemoState()} />)
  expect(html).toContain('经营总览')
})

it('never honors an admin initial preference for a normal customer', () => {
  const html = renderToStaticMarkup(<UnifiedApp initialMode="admin" initialSession={customerSession} initialPortalData={portalData} />)
  expect(html).toContain('购买二级域名')
  expect(html).not.toContain('经营总览')
})
```

- [ ] **Step 2: Run the unified-root test to verify it fails**

Run: `npm test -- --run src/apps/UnifiedApp.test.tsx`

Expected: FAIL because `UnifiedApp` and `unified-main.tsx` do not exist.

- [ ] **Step 3: Implement the root and entry adapters**

Use one clear mode owner:

```tsx
interface UnifiedAppProps {
  initialMode?: 'portal' | 'admin'
  initialSession?: UnifiedSession
  initialPortalData?: PortalInitialData
  initialAdminState?: PlatformState
}

export function UnifiedApp({ initialMode = 'portal', initialSession, initialPortalData, initialAdminState }: UnifiedAppProps) {
  const [session, setSession] = useState<UnifiedSession | null>(initialSession ?? null)
  const [status, setStatus] = useState<'checking' | 'unauthenticated' | 'authenticated'>(initialSession ? 'authenticated' : 'checking')
  const [view, setView] = useState<'portal' | 'admin'>('portal')
  const [settingsOpen, setSettingsOpen] = useState(false)

  async function refreshSession() { const next = await api.session(); setSession(next); setView(initialMode === 'admin' && next.canManagePlatform ? 'admin' : 'portal'); setStatus('authenticated') }
  async function logout() { try { await api.logoutSession() } finally { setSession(null); setView('portal'); setStatus('unauthenticated') } }
  if (status !== 'authenticated' || !session) return <PortalAuthScreen checking={status === 'checking'} onAuthenticated={refreshSession} />
  return view === 'admin'
    ? <AdminApp initialState={initialAdminState} profile={session.profile} onOpenSettings={() => setSettingsOpen(true)} onLogout={logout} onSessionExpired={() => setStatus('unauthenticated')} />
    : <PortalApp initialData={initialPortalData} profile={session.profile} onOpenSettings={() => setSettingsOpen(true)} onLogout={logout} onSessionExpired={() => setStatus('unauthenticated')} />
}
```

Render `AccountSettingsModal` adjacent to the selected view. Its `onSwitchView` must reject `'admin'` unless `session.canManagePlatform` is true. For an admin request to portal, call `api.switchToPortal()` only if the portal session is absent, then refresh the session and set portal mode.

Implement `mountUnifiedApp` and replace all three existing entry files with one-line adapters:

```ts
mountUnifiedApp('portal') // main.tsx and portal-main.tsx
mountUnifiedApp('admin')  // admin-main.tsx
```

Retain each HTML URL and title; point each module script at its adapter. Do not add client-side routing dependencies or a separate page reload for view switching.

- [ ] **Step 4: Run the unified-root test to verify it passes**

Run: `npm test -- --run src/apps/UnifiedApp.test.tsx`

Expected: PASS.

- [ ] **Step 5: Commit the unified-root task**

```bash
git add src/apps/UnifiedApp.tsx src/apps/UnifiedApp.test.tsx src/unified-main.tsx src/main.tsx src/portal-main.tsx src/admin-main.tsx
git commit -m "feat: unify portal and administration entries"
```

### Task 9: Verify visual behavior and responsive settings layout

**Files:**
- Modify only files identified by a failed browser check from Tasks 6-8.
- Test: `src/styles.css`, `src/components/AccountSettingsModal.tsx`, `src/apps/UnifiedApp.tsx`

**Interfaces:**
- Produces a visually usable top-right settings control and modal at desktop and mobile breakpoints.
- Consumes the completed unified session APIs and user interface components.

- [ ] **Step 1: Start clean local services and build the frontend**

Run:

```bash
npm run build
npm run dev:server > /tmp/chengyu-api.log 2>&1 &
npm run dev -- --host 127.0.0.1 > /tmp/chengyu-vite.log 2>&1 &
```

Expected: TypeScript build exits 0; API and Vite each report their listening URL.

- [ ] **Step 2: Perform browser acceptance in desktop and mobile viewports**

Use the browser tool to verify these exact flows:

1. Register a normal customer, log in, open the top-right settings icon, change display name, request email change, enter the captured code, and confirm that the UI returns to login.
2. Log in as an administrator through `portal.html`; confirm the first authenticated screen is the customer portal, create or inspect a portal purchase/DNS resource, open settings, and switch to the administration interface without a page reload.
3. From administration settings, return to the portal; confirm data remains associated with the administrator's linked customer identity.
4. Confirm a normal customer has no management command in settings and receives 401 from `/api/bootstrap`.
5. At 390px width, verify topbar icons remain reachable, settings controls have no horizontal overflow, long emails wrap inside their fields, and the modal footer buttons remain visible.

- [ ] **Step 3: Add a regression test before any browser-driven code correction**

For every browser defect found, write the smallest failing Vitest render or behavioral test in the file that owns that behavior. Run it once and confirm the failure names the observed defect before editing implementation code.

- [ ] **Step 4: Apply the smallest visual or interaction correction and re-run the focused test**

Run the exact test added in Step 3.

Expected: PASS. Do not alter data ownership, session guards, or unrelated page layouts in this task.

- [ ] **Step 5: Re-run the browser acceptance checklist**

Expected: All five flows above work at desktop and 390px mobile width with no overlapping text or controls.

- [ ] **Step 6: Commit any browser-verified correction**

```bash
git add src/styles.css src/components/AccountSettingsModal.tsx src/components/AccountSettingsModal.test.tsx src/apps/UnifiedApp.tsx src/apps/UnifiedApp.test.tsx
git commit -m "fix: polish unified account settings flow"
```

### Task 10: Run full verification and document deployment behavior

**Files:**
- Modify: `README.md` only if it currently documents separate authentication entry behavior.
- Test: all server and frontend test files.

**Interfaces:**
- Confirms migration, authorization, API, render, typecheck, production build, and browser acceptance evidence.

- [ ] **Step 1: Run the complete test suite**

Run: `npm test -- --run`

Expected: exit code 0 with no failed test files.

- [ ] **Step 2: Run typecheck and production build**

Run:

```bash
npm run typecheck
npm run build
```

Expected: both commands exit 0.

- [ ] **Step 3: Check the final diff for scope and secrets**

Run:

```bash
BASE_COMMIT=8a46ac2
git diff --check "$BASE_COMMIT"..HEAD
git diff "$BASE_COMMIT"..HEAD -- server src | rg -n "accessKeySecret|password_hash|chengyu_session|chengyu_portal_session" || true
```

Expected: no whitespace errors; any session-cookie or password-hash occurrence is confined to server-side authentication/session code and no credential value appears in a client file.

- [ ] **Step 4: Update deployment documentation only when required**

If `README.md` names separate portal/admin login behavior, replace it with these exact deployment points:

```md
- Run `npm run db:migrate` before deploying the unified account version.
- Existing administrator credentials continue to work; the linked customer identity is created on the first successful administrator login.
- `portal.html`, `index.html`, and `admin.html` remain valid URLs and load the same unified application.
```

- [ ] **Step 5: Commit the final verification/documentation task**

```bash
git add README.md
git commit -m "docs: describe unified account deployment"
```

Skip this commit only when `README.md` needs no change; in that case commit no empty changeset.
