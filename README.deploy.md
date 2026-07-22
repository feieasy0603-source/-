# 澄域 DNS 内部部署

## 环境要求

- Node.js 22 或更高版本
- MySQL 8.0 或更高版本
- HTTPS 反向代理（Nginx、Caddy 或现有网关）
- 进程守护工具（systemd、PM2 或现有平台）

## 创建数据库

```sql
CREATE DATABASE chengyu_dns CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'chengyu_dns'@'127.0.0.1' IDENTIFIED BY 'replace-with-a-strong-password';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON chengyu_dns.* TO 'chengyu_dns'@'127.0.0.1';
FLUSH PRIVILEGES;
```

## 配置环境变量

在项目根目录创建 `.env`：

```env
NODE_ENV=production
PORT=4173
HOST=127.0.0.1
TRUST_PROXY=loopback
MYSQL_URL=mysql://chengyu_dns:replace-with-a-strong-password@127.0.0.1:3306/chengyu_dns
SESSION_SECRET=replace-with-at-least-32-random-characters
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=replace-with-a-strong-initial-password
CREDENTIAL_ENCRYPTION_KEYS={"v1":"replace-with-generated-base64-key"}
CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID=v1
PUBLIC_BASE_URL=https://dns.example.com
ALIPAY_APP_ID=your-app-id
ALIPAY_PRIVATE_KEY=your-pkcs8-private-key
ALIPAY_PUBLIC_KEY=alipay-public-key
ALIPAY_GATEWAY=https://openapi.alipay.com/gateway.do
SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_USER=dns@example.com
SMTP_PASSWORD=replace-with-smtp-password
SMTP_FROM=澄域 DNS <dns@example.com>
```

可使用以下命令生成 `SESSION_SECRET`：

```bash
openssl rand -hex 32
```

使用以下命令生成凭据加密密钥：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Rotate credentials by adding the new and old key to the JSON map, setting the new active ID, re-saving account credentials through the admin UI, then removing the old key only after no credential row references it.

阿里云 RAM 用户只授予云解析所需操作：`DescribeDomains`、`DescribeDomainRecords`、`AddDomainRecord`、`UpdateDomainRecord` 和 `DeleteDomainRecord`。不要使用主账号 AccessKey。

支付宝应用使用电脑网站支付 RSA2 密钥。异步通知地址由 `PUBLIC_BASE_URL` 自动生成：`/api/payments/alipay/callback`。该地址必须从公网 HTTPS 可访问，反向代理不得缓存、改写请求体或拦截支付宝 POST；服务验签并按支付宝交易号幂等处理。`.env` 中多行密钥可写成包含 `\n` 的单行值。

自动续费会在到期前 7 天自动生成一张续费订单并发送邮件，不会在未签署支付宝代扣协议时自动扣款。客户仍需在订单中心完成支付宝支付或提交线下付款凭证。

## 初始化与启动

```bash
npm ci
npm run db:migrate
npm run db:seed
npm run build
npm run server
```

服务默认监听 `127.0.0.1:4173`，同时提供前端页面和 `/api`。`TRUST_PROXY=loopback` 表示只信任来自本机反向代理的转发头；该配置假设应用前只有一层位于本机的 Nginx、Caddy 或网关。若代理不在本机，必须按实际可信代理网段调整该值，不能直接信任任意来源。健康检查地址：

```text
GET http://127.0.0.1:4173/api/health
```

开发环境需要两个进程：

```bash
npm run dev:server
npm run dev
```

Vite 会把 `/api` 代理到 `127.0.0.1:4173`。

## Nginx 示例

```nginx
server {
    listen 443 ssl http2;
    server_name dns.example.com;

    location / {
        proxy_pass http://127.0.0.1:4173;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

独立入口：客户门户为 `/` 或 `/portal.html`，运营管理端为 `/admin.html`。生产环境使用独立管理域名时，在该域名增加 `location = / { return 302 /admin.html; }`，并限制为内部网络访问。

生产环境必须通过 HTTPS 访问，否则浏览器不会发送 Secure 会话 Cookie。

## systemd 示例

```ini
[Unit]
Description=Chengyu DNS Platform
After=network.target mysql.service

[Service]
Type=simple
WorkingDirectory=/opt/chengyu-dns
EnvironmentFile=/opt/chengyu-dns/.env
ExecStart=/usr/bin/npm run server
Restart=always
RestartSec=5
User=chengyu-dns

[Install]
WantedBy=multi-user.target
```

## 安全维护

- 修改 `SESSION_SECRET` 会使现有会话失效，所有管理员需要重新登录。
- 修改 `.env` 中的 `ADMIN_PASSWORD` 不会覆盖现有管理员密码。需要重置时，先删除对应 `admins` 记录，再运行 `npm run db:seed`。
- 可通过 `UPDATE sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE revoked_at IS NULL;` 强制退出所有登录会话。
- 不要把 `.env`、数据库备份、AccessKey 或日志提交到 Git。
- 上线前由反向代理限制管理入口 IP，并配置数据库与文件备份。
