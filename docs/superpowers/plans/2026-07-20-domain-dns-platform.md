# 域名商用解析平台 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一个可操作、可持久化的域名商用解析高保真前端原型，覆盖统一阿里云域名池、客户订阅、线下收款、自动续费和 DNS 记录管理。

**Architecture:** 单页 React 应用通过角色视角切换提供客户端和管理端。纯函数领域模块处理价格、日期、订单状态与 DNS 校验，React 状态容器负责 `localStorage` 持久化，页面组件只组合状态和触发明确动作。阿里云同步使用异步模拟适配器，接口形状可由后端真实 API 替换。

**Tech Stack:** React 19、TypeScript、Vite、Vitest、Lucide React、原生 CSS

## Global Constraints

- 只有一个管理员视角，不实现多角色权限。
- 统一阿里云账号凭据不得出现在浏览器代码中；首版仅模拟 `DescribeDomains` 同步结果。
- 二级域名解析定价为 ¥6/月、¥60/年，最多 10 条记录。
- 主域名解析定价为 ¥29/月、¥299/年，最多 100 条记录。
- 支持 `A`、`AAAA`、`CNAME`、`MX`、`TXT`、`NS`、`CAA`。
- 线下收款确认后才激活或续期订阅。
- 数据使用 `localStorage` 持久化，并提供恢复演示数据操作。
- UI 桌面优先、移动端可用、支持键盘和 `prefers-reduced-motion`。

---

### Task 1: 工程骨架与领域规则

**Files:**
- Create: `package.json`
- Create: `vite.config.ts`
- Create: `tsconfig.json`
- Create: `index.html`
- Create: `src/domain/types.ts`
- Create: `src/domain/rules.ts`
- Test: `src/domain/rules.test.ts`

**Interfaces:**
- Produces: `priceFor(plan, cycle)`, `nextExpiry(start, cycle)`, `validateDnsRecord(input)` and all shared domain types.

- [ ] **Step 1: Write failing domain tests**

```ts
import { describe, expect, it } from 'vitest'
import { nextExpiry, priceFor, validateDnsRecord } from './rules'

describe('commercial DNS rules', () => {
  it('prices both plans for month and year', () => {
    expect(priceFor('subdomain', 'monthly')).toBe(6)
    expect(priceFor('subdomain', 'yearly')).toBe(60)
    expect(priceFor('root', 'monthly')).toBe(29)
    expect(priceFor('root', 'yearly')).toBe(299)
  })

  it('advances monthly and yearly expiries', () => {
    expect(nextExpiry('2026-07-20', 'monthly')).toBe('2026-08-20')
    expect(nextExpiry('2026-07-20', 'yearly')).toBe('2027-07-20')
  })

  it.each([
    ['A', '1.1.1.1'],
    ['AAAA', '2001:db8::1'],
    ['CNAME', 'target.example.com'],
    ['MX', 'mail.example.com'],
    ['TXT', 'v=spf1 include:_spf.example.com ~all'],
    ['NS', 'ns1.example.com'],
    ['CAA', '0 issue letsencrypt.org'],
  ])('accepts a valid %s record', (type, value) => {
    expect(validateDnsRecord({ type, host: '@', value, ttl: 600, priority: type === 'MX' ? 10 : undefined })).toEqual({})
  })
})
```

- [ ] **Step 2: Run the test and verify RED**

Run: `npm test -- --run src/domain/rules.test.ts`

Expected: FAIL because `rules.ts` does not exist.

- [ ] **Step 3: Implement the domain functions and types**

Implement string unions for plan, cycle, order status and DNS record type. `priceFor` must map the four fixed prices, `nextExpiry` must use calendar month/year arithmetic, and `validateDnsRecord` must return a field-to-message map using native URL/IP-safe validation helpers.

- [ ] **Step 4: Run the test and verify GREEN**

Run: `npm test -- --run src/domain/rules.test.ts`

Expected: 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add package.json vite.config.ts tsconfig.json index.html src/domain
git commit -m "feat: add commercial dns domain rules"
```

### Task 2: 演示状态、持久化与业务动作

**Files:**
- Create: `src/data/seed.ts`
- Create: `src/state/store.ts`
- Create: `src/state/store.test.ts`
- Create: `src/services/aliyun.ts`

**Interfaces:**
- Consumes: domain types and date/price helpers from Task 1.
- Produces: `createDemoState()`, `reduceState(state, action)`, `loadState()`, `saveState(state)`, `syncAliyunDomains()`.

- [ ] **Step 1: Write failing state transition tests**

```ts
import { describe, expect, it } from 'vitest'
import { createDemoState } from '../data/seed'
import { reduceState } from './store'

describe('platform state transitions', () => {
  it('moves proof-submitted orders to active service after payment confirmation', () => {
    const state = createDemoState()
    const next = reduceState(state, { type: 'confirm-payment', orderId: 'ord-review-1' })
    expect(next.orders.find(order => order.id === 'ord-review-1')?.status).toBe('active')
    expect(next.subscriptions.some(subscription => subscription.orderId === 'ord-review-1')).toBe(true)
  })

  it('imports newly synced Aliyun zones without duplicating existing zones', () => {
    const state = createDemoState()
    const next = reduceState(state, { type: 'sync-domains', domains: [{ remoteId: 'ali-1', name: 'nimbus.cn' }, { remoteId: 'ali-9', name: 'newzone.cn' }] })
    expect(next.domains.filter(domain => domain.name === 'nimbus.cn')).toHaveLength(1)
    expect(next.domains.some(domain => domain.name === 'newzone.cn')).toBe(true)
  })
})
```

- [ ] **Step 2: Run the tests and verify RED**

Run: `npm test -- --run src/state/store.test.ts`

Expected: FAIL because the state modules do not exist.

- [ ] **Step 3: Implement demo data and pure reducer**

Seed at least five customers, eight domain assets, seven orders, four subscriptions, records covering all seven supported DNS types, and recent activity. Implement actions for sync, create order, submit proof, confirm payment, toggle renewal, add/update/delete record, update plan price and reset.

- [ ] **Step 4: Implement safe local persistence and simulated sync**

`loadState()` must catch malformed JSON and return `createDemoState()`. `syncAliyunDomains()` must resolve after a short delay with deterministic domains and never accept or expose an AccessKey.

- [ ] **Step 5: Run all tests and verify GREEN**

Run: `npm test -- --run`

Expected: all domain and state tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/data src/state src/services
git commit -m "feat: add dns platform state flows"
```

### Task 3: 应用界面与完整交互

**Files:**
- Create: `src/main.tsx`
- Create: `src/App.tsx`
- Create: `src/components/AppShell.tsx`
- Create: `src/components/Ui.tsx`
- Create: `src/pages/admin/AdminDashboard.tsx`
- Create: `src/pages/admin/AdminDomains.tsx`
- Create: `src/pages/admin/AdminOrders.tsx`
- Create: `src/pages/admin/AdminCustomers.tsx`
- Create: `src/pages/admin/AdminDns.tsx`
- Create: `src/pages/admin/AdminPlans.tsx`
- Create: `src/pages/customer/Marketplace.tsx`
- Create: `src/pages/customer/MyDns.tsx`
- Create: `src/pages/customer/MyOrders.tsx`

**Interfaces:**
- Consumes: store state/actions, plan price helpers and simulated Aliyun sync.
- Produces: navigable admin/customer UI with working dialogs, drawers, filters and mutations.

- [ ] **Step 1: Build the shared app shell**

Create a semantic sidebar/header shell with icon-and-label navigation, admin/customer segmented switch, mobile navigation drawer and current-page heading. Use Lucide icons and `aria-label` on icon-only controls.

- [ ] **Step 2: Build admin workflows**

Render overview metrics and task queue; searchable customer, order and domain tables; Aliyun sync control with progress/result; payment confirmation dialog; DNS domain selector and editable records; plan price inputs. Every primary action must dispatch a reducer action and show visible feedback.

- [ ] **Step 3: Build customer workflows**

Render the two plans with monthly/yearly segmented control, available domain selection and checkout dialog; subscriptions with renewal toggles and DNS entry; orders with payment-proof submission. Customer-created orders must display source `客户自助` in the admin table.

- [ ] **Step 4: Run type checking and tests**

Run: `npm run typecheck && npm test -- --run`

Expected: both commands exit 0.

- [ ] **Step 5: Commit**

```bash
git add src
git commit -m "feat: build registrar operations console"
```

### Task 4: Visual system, responsive behavior and browser acceptance

**Files:**
- Create: `src/styles.css`
- Create: `public/favicon.svg`
- Modify: `src/components/*.tsx`
- Modify: `src/pages/**/*.tsx`

**Interfaces:**
- Consumes: semantic classes and layout structure from Task 3.
- Produces: accessible production-quality desktop and mobile presentation.

- [ ] **Step 1: Implement design tokens and responsive layout**

Use OKLCH tokens for neutral surfaces, green brand actions, amber attention and red danger. Set stable sidebar, toolbar, table, metric and button dimensions. At widths below 760px, replace the permanent sidebar with a drawer, transform tables into labeled rows and keep dialogs within the viewport.

- [ ] **Step 2: Implement interaction states**

Style hover, focus-visible, active, disabled, loading, empty, error and success states. Ensure dialog focus and Escape close behavior, body text contrast at least 4.5:1, and reduced-motion alternatives.

- [ ] **Step 3: Build and run the local server**

Run: `npm run build && npm run dev -- --host 127.0.0.1`

Expected: production build exits 0 and Vite reports a local URL.

- [ ] **Step 4: Verify desktop workflows in browser**

At 1440x1000, verify admin dashboard, domain sync, order payment confirmation, DNS record creation, customer marketplace purchase and proof submission. Capture screenshots and inspect browser console for runtime errors.

- [ ] **Step 5: Verify mobile layouts in browser**

At 390x844, verify navigation, marketplace, orders, DNS list and dialogs without horizontal overflow or overlapping text.

- [ ] **Step 6: Run final checks and commit**

Run: `npm run typecheck && npm test -- --run && npm run build`

Expected: typecheck exits 0, all tests pass and production build exits 0.

```bash
git add src/styles.css public/favicon.svg src/components src/pages
git commit -m "style: finish responsive dns platform interface"
```
