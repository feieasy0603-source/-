# Node.js + MySQL 内部部署后端设计规格

## 目标

将现有域名解析平台原型升级为可在现有服务器 Node.js 进程中运行的内部部署 MVP。前端继续使用 React + Vite，Node.js 同时托管构建产物和 `/api`，MySQL 保存所有业务数据，浏览器不再承担业务状态的权威存储。

## 范围

本阶段包含：

- 单管理员登录、退出和会话校验。
- MySQL schema、迁移、种子数据和事务化业务 API。
- 可配置域名来源 Provider，首个实现为阿里云云解析 DNS。
- 客户、域名资产、套餐、订单、订阅、DNS 记录和活动日志 API。
- 前端从 API 加载和变更数据，保留当前管理端与客户端交互。
- Node 进程托管 `dist` 静态资源和 API。

明确不包含注册局 EPP、实名认证、在线支付回调、发票、财务对账、多管理员和客户独立账号体系。这些作为后续独立项目。

## 技术方案

- Node.js 22+、Express、mysql2/promise。
- 不使用 ORM；SQL 文件和参数化查询保持可读、可审计、易部署。
- 密码使用 Node `crypto.scrypt` 哈希，每次登录使用随机 salt。
- 会话使用随机不透明 token，数据库保存 token hash、过期时间和撤销时间；浏览器只收到 HttpOnly、SameSite=Lax Cookie。
- `helmet`、JSON body 限制、CORS 同源、统一错误格式和基础请求日志。
- Provider 层定义 `listZones`、`listRecords`、`createRecord`、`updateRecord`、`deleteRecord`，真实 AccessKey 只在服务端环境变量中读取。

## MySQL 数据模型

- `admins`：邮箱、密码哈希、状态、最后登录时间。
- `sessions`：token hash、管理员、创建与过期时间、撤销时间。
- `customers`：客户资料与状态。
- `domain_sources`：来源类型、名称、配置摘要、同步状态和最后错误；AccessKey 密钥不入库。
- `domains`：来源远端 ID、域名、状态、客户、同步时间。
- `plans`：主域名/二级域名、月价、年价、记录额度。
- `orders`：订单号、客户、域名、服务名、套餐、周期、金额、来源、状态、付款凭证。
- `subscriptions`：订单、客户、域名、服务名、周期、状态、到期时间和自动续费。
- `dns_records`：远端记录 ID、域名、类型、主机记录、值、TTL、优先级、状态和来源。
- `activities`：关键业务动作、详情和创建时间。

所有外键使用 InnoDB，金额使用 `DECIMAL(10,2)`，时间统一 UTC 存储并在前端格式化。

## API 边界

认证：`POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/me`。

运营：`GET /api/dashboard`、`GET /api/customers`、`GET/PATCH /api/plans`、`GET /api/domains`、`POST /api/domains/sync`、`GET/POST /api/orders`、`POST /api/orders/:id/payment-confirm`。

客户视角：`GET /api/my/orders`、`POST /api/my/orders/:id/payment-proof`、`GET /api/my/subscriptions`、`PATCH /api/my/subscriptions/:id/renewal`。

DNS：`GET /api/domains/:id/records`、`POST/PATCH/DELETE /api/domains/:id/records`。

错误格式统一为 `{ error: { code, message, fields? } }`。无效输入返回 400，未登录返回 401，资源不存在返回 404，业务冲突返回 409，Provider 或数据库异常返回 502/500。

## 配置与部署

通过环境变量配置：`PORT`、`MYSQL_URL`、`SESSION_SECRET`、`ADMIN_EMAIL`、`ADMIN_PASSWORD`、`ALIYUN_ACCESS_KEY_ID`、`ALIYUN_ACCESS_KEY_SECRET`。

提供：

- `npm run db:migrate`：按序执行 SQL migration。
- `npm run db:seed`：创建默认管理员、套餐和演示数据；若记录已存在则不重复插入。
- `npm run server`：生产模式托管 `dist` 与 API。
- `npm run dev:server`：开发模式 API 与前端 Vite 并行使用。

首次部署顺序为安装依赖、创建 MySQL 数据库、执行 migration、执行 seed、构建前端、启动 Node 进程。反向代理、HTTPS 和进程守护由现有服务器负责。

## 安全与数据一致性

- 所有 SQL 使用参数化查询。
- 登录失败统一返回，不暴露邮箱是否存在；登录接口加基础频率限制。
- 订单确认收款在事务内更新订单、域名分配、订阅和活动日志。
- DNS 记录变更先完成 Provider 操作，再写入本地；Provider 失败时本地数据不变。
- session cookie 使用 `httpOnly`、`sameSite=lax`、生产环境 `secure`。
- 不在日志、API 响应或前端 bundle 输出 AccessKeySecret、密码或 session token。

## 测试验收

单元测试覆盖密码哈希、会话 token、订单确认事务、二级域名不锁定整域名、SQL 参数调用和 Provider 适配器响应映射。API 集成测试使用独立测试数据库，覆盖登录、鉴权、订单、收款、DNS CRUD 和错误状态。

浏览器验收覆盖登录、刷新保持会话、管理端同步、确认收款、客户端提交付款凭证和 DNS 编辑。生产构建必须通过 TypeScript 检查和前端测试。
