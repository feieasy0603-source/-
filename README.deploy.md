# 澄域 DNS 配置与上线指南

本文面向单机或小规模生产部署。应用由一个 Node.js 进程同时提供客户门户、管理端、`/api` 和后台任务，MySQL 保存业务数据与持久化任务，Nginx 负责 HTTPS 和反向代理。

## 1. 部署架构

```text
浏览器 / 支付宝回调
          |
       HTTPS :443
          |
        Nginx
          |
  127.0.0.1:4173
          |
  Node.js + 后台任务
          |
       MySQL 8.0+
```

- 客户门户：`/` 或 `/portal.html`
- 管理端：`/admin.html`
- 存活检查：`/api/health`
- 就绪检查：`/api/ready`
- 前端构建产物：`dist/`
- 服务端构建产物：`dist-server/`
- 生产入口：`scripts/start-production.mjs`，标准命令为 `npm start`（`npm run server` 兼容同一入口）

生产环境未设置 `HOST` 时默认监听 `0.0.0.0:4173`，适合容器和云平台；同机 Nginx 反代必须显式设置 `HOST=127.0.0.1`。静态页面与 API 必须使用同一版本发布。

## 2. 环境要求

- Linux 服务器，建议至少 2 核 CPU、2 GB 内存
- Node.js 22 或更高版本
- MySQL 8.0 或更高版本，数据库与应用主机时钟已同步
- Nginx、Caddy 或等价 HTTPS 网关
- systemd、PM2 或等价进程守护工具
- 可解析到服务器的域名和有效 TLS 证书
- 服务器可访问 MySQL、阿里云 DNS API、SMTP 服务及支付宝网关

从 Git 源码现场构建需要 TypeScript、Vite 和 `tsx` 等开发依赖，因此安装阶段使用 `npm ci --include=dev`。通过 `npm run package:deploy` 生成的压缩部署包已携带构建产物和编译后的迁移工具，服务器只需 `npm ci --omit=dev`。

## 3. 创建数据库

以下权限覆盖应用运行与仓库内全部迁移。若数据库位于其他主机，将 `127.0.0.1` 改为应用服务器的固定内网地址；不要使用 `%`。

```sql
CREATE DATABASE chengyu_dns
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

CREATE USER 'chengyu_dns'@'127.0.0.1'
  IDENTIFIED BY 'replace-with-a-strong-database-password';

GRANT SELECT, INSERT, UPDATE, DELETE,
      CREATE, ALTER, INDEX, REFERENCES, CREATE TEMPORARY TABLES
ON chengyu_dns.* TO 'chengyu_dns'@'127.0.0.1';

FLUSH PRIVILEGES;
```

MySQL 连接串中的用户名或密码若包含 `@`、`:`、`/`、`#`、`?` 等字符，必须先进行 URL 编码。

## 4. 环境变量

从模板创建运行配置并限制读取权限：

```bash
cp .env.example .env
chmod 600 .env
```

生产参考配置：

```env
NODE_ENV=production
HOST=127.0.0.1
PORT=4173
TRUST_PROXY=loopback
PUBLIC_BASE_URL=https://dns.example.com
ALLOWED_ORIGINS=https://dns.example.com,https://admin.example.net
VITE_DEMO_MODE=false

MYSQL_URL=mysql://chengyu_dns:replace-with-a-strong-password@127.0.0.1:3306/chengyu_dns
APP_SECRET=replace-with-at-least-32-random-characters
SEED_DEMO_DATA=false
SETUP_TOKEN=

ALIYUN_ACCOUNT_NAME=生产阿里云账号
ALIYUN_ACCESS_KEY_ID=
ALIYUN_ACCESS_KEY_SECRET=

ALIPAY_APP_ID=
ALIPAY_PRIVATE_KEY=
ALIPAY_PUBLIC_KEY=
ALIPAY_GATEWAY=https://openapi.alipay.com/gateway.do

SMTP_HOST=
SMTP_PORT=465
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=
```

### 变量说明

| 变量 | 生产要求 | 默认值/示例 | 说明 |
| --- | --- | --- | --- |
| `NODE_ENV` | 必填 | `production` | 控制 Secure Cookie、CSRF 和生产配置校验。 |
| `HOST` | 建议显式设置 | 生产默认 `0.0.0.0` | 容器/云平台使用 `0.0.0.0`；Nginx 与应用同机时设置 `127.0.0.1`。 |
| `PORT` | 建议显式设置 | `4173` | Node.js 监听端口。 |
| `TRUST_PROXY` | 必填 | `loopback` | 仅一层本机代理时使用；代理在其他网段时按 Express 可信代理规则精确配置，禁止无条件使用 `true`。 |
| `PUBLIC_BASE_URL` | 公网部署必填 | `https://dns.example.com` | 门户公开地址，也是支付宝回调和返回地址的基址；其 Origin 会自动加入可信来源。 |
| `ALLOWED_ORIGINS` | 多入口时必填 | 逗号分隔的完整 Origin | 列出客户门户与管理端的协议、域名和非默认端口，不带路径和末尾 `/`。 |
| `VITE_DEMO_MODE` | 必须为 `false` | `false` | 构建期变量；生产环境禁止构建演示数据模式。 |
| `MYSQL_URL` | 必填 | `mysql://.../chengyu_dns` | MySQL 连接串，连接池上限当前为每进程 10。 |
| `APP_SECRET` | 必填 | 32 字符以上随机值 | 自动派生会话签名与 AES-256-GCM 凭据密钥。必须备份且不可随意轮换，否则现有会话失效且已保存凭据无法解密。 |
| `SEED_DEMO_DATA` | 必须为 `false` | `false` | 生产环境设置为 `true` 会拒绝迁移、初始化或启动。 |
| `SETUP_TOKEN` | 可选 | 空 | 空值时启动日志自动生成安装码；显式配置时至少 16 个字符，日志不会打印其值。安装码仅在管理员表为空时有效。 |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | 旧版兼容 | 空 | 同时配置时 seed 创建管理员；新安装建议留空并使用 `/admin.html` 安装向导，密码至少 8 个字符。 |
| `SESSION_SECRET` | 旧版兼容 | 空 | 已有部署保留原值并优先于 `APP_SECRET` 的会话派生值。 |
| `CREDENTIAL_ENCRYPTION_KEYS` / `CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID` | 旧版兼容 | 空 | 已有部署必须保留原密钥环；显式配置后优先于 `APP_SECRET` 派生的凭据密钥。 |
| `ALIYUN_ACCOUNT_NAME` | 可选 | `生产阿里云账号` | 首次初始化时显示的账号名称。 |
| `ALIYUN_ACCESS_KEY_ID` | 可选，需成对 | 空 | 与 Secret 同时配置时，`db:seed` 将其加密写入数据库。 |
| `ALIYUN_ACCESS_KEY_SECRET` | 可选，需成对 | 空 | 初始化后可从环境移除，但凭据加密密钥必须保留。 |
| `ALIPAY_APP_ID` | 启用支付宝时必填 | 空 | 支付宝开放平台应用 ID。 |
| `ALIPAY_PRIVATE_KEY` | 启用支付宝时必填 | 空 | 应用 RSA2 PKCS#8 私钥，可用包含 `\n` 的单行形式。 |
| `ALIPAY_PUBLIC_KEY` | 启用支付宝时必填 | 空 | 支付宝公钥，不是应用公钥。 |
| `ALIPAY_GATEWAY` | 可选 | 正式网关 | 沙箱测试时才替换为沙箱网关。 |
| `SMTP_HOST` | 可选 | 空 | 可在首次登录后的“通知与安全”中配置。未配置时邮件任务保留但不会发送。 |
| `SMTP_PORT` | 可选 | `465` | `465` 自动使用 TLS；其他端口是否加密可在管理端邮件设置中配置。 |
| `SMTP_USER` | 按服务商要求 | 发信账号 | SMTP 登录用户名。 |
| `SMTP_PASSWORD` | 按服务商要求 | 授权码 | 优先使用专用授权码，不使用邮箱登录密码。 |
| `SMTP_FROM` | 启用邮件时必填 | `澄域 DNS <dns@example.com>` | 地址域名应与 SPF/DKIM 对齐。 |

若使用旧版环境变量导入管理员，生产环境会拒绝 `admin@example.com`、`change-me-on-first-login`、`replace-with-*` 等占位值。

### 生成密钥

```bash
# APP_SECRET（复制输出到 .env）
openssl rand -hex 32
```

不要把 `.env`、密钥、AccessKey、SMTP 授权码或数据库备份提交到 Git。

## 5. 首次上线

从 Git 仓库或完整源码目录首次部署：

```bash
cd /opt/chengyu-dns
npm ci --include=dev
npm run typecheck
npm test -- --run
npm run build
npm run db:migrate
npm run db:seed
npm start
```

顺序说明：

1. `db:migrate` 使用 MySQL 命名锁串行执行迁移，可安全应对多个发布实例同时启动迁移。
2. `db:seed` 初始化默认套餐和已配置的域名源；仅在显式提供旧版 `ADMIN_EMAIL` 与 `ADMIN_PASSWORD` 时创建管理员。
3. 生产 seed 不写入示例客户、订单、订阅、域名或 DNS 记录。
4. `build` 同时生成 `dist/`、`dist-server/`，并把 SQL 迁移复制到服务端构建目录。
5. `npm start` 会在启动服务前再次幂等检查迁移，避免上传新代码后漏跑数据库升级。
6. 管理员表为空时，启动日志显示临时安装码；打开 `/admin.html` 输入安装码、邮箱和密码创建唯一的首个管理员。
7. 进程启动后，先确认 `/api/ready` 返回 `200`，再接入流量。

不需要在生产机器执行测试时，可以在 CI 中完成 `typecheck`、测试和构建，但发布包必须使用同一次提交生成的前端、服务端和迁移文件。

### 源码压缩上传部署

不要手工压缩桌面目录，也不要复用旧 `dist/`。在最新源码根目录执行：

```bash
npm ci --include=dev
npm run package:deploy
```

生成文件：

```text
artifacts/chengyu-dns-deploy-0.1.0.zip
```

该 ZIP 同时包含源码、`dist/`、`dist-server/`、编译后的 SQL 迁移、锁文件和部署说明，并固定排除 `.env`、`.git`、`node_modules`、日志、旧压缩包及其他本地文件。服务器解压后执行：

```bash
cp .env.example .env
# 编辑 .env，至少替换 MYSQL_URL、PUBLIC_BASE_URL、APP_SECRET
chmod 600 .env
npm ci --omit=dev
npm run deploy:init   # 仅首次部署或全新数据库执行
npm start
```

启动后查看日志中的 `One-time setup code`，访问 `https://你的域名/admin.html` 完成管理员创建。若平台不便查看启动日志，可预先在 `.env` 设置至少 16 字符的 `SETUP_TOKEN`；服务只提示使用已配置安装码，不会打印其内容。创建成功后安装接口立即关闭，后续重启也不会再次进入安装向导。

后续覆盖上传无需再次 seed，只需保留服务器原有 `.env`，然后执行：

```bash
npm ci --omit=dev
npm start
```

`npm start` 会自动执行幂等迁移，再启动 API、前端静态资源和后台 worker。容器/云平台设置 `HOST=0.0.0.0`；同机 Nginx 设置 `HOST=127.0.0.1`。上传平台若提供独立配置栏，应把 `.env` 内容录入平台密钥变量，不要把真实 `.env` 塞进压缩包。

## 6. Nginx HTTPS 反向代理

```nginx
server {
    listen 80;
    server_name dns.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name dns.example.com;

    ssl_certificate     /etc/letsencrypt/live/dns.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dns.example.com/privkey.pem;

    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Connection "";
        proxy_read_timeout 60s;
    }
}
```

若管理端使用 `admin.example.net`，为该域名单独建立相同 upstream 的 HTTPS `server`，并加入：

```nginx
location = / {
    return 302 /admin.html;
}
```

同时把 `https://admin.example.net` 加入 `ALLOWED_ORIGINS`。完整 Origin 必须包含协议及非默认端口，否则写请求会返回“请求来源不受信任”。生产环境必须全程 HTTPS，否则浏览器不会发送 Secure 会话 Cookie。

支付宝回调 `POST /api/payments/alipay/callback` 必须公网可达。代理不得缓存回调、改写表单请求体或将 POST 重定向到登录页。

## 7. systemd 服务

创建 `/etc/systemd/system/chengyu-dns.service`：

```ini
[Unit]
Description=Chengyu DNS Platform
After=network-online.target mysql.service
Wants=network-online.target

[Service]
Type=simple
User=chengyu-dns
Group=chengyu-dns
WorkingDirectory=/opt/chengyu-dns
EnvironmentFile=/opt/chengyu-dns/.env
ExecStart=/usr/bin/node /opt/chengyu-dns/scripts/start-production.mjs
ExecStartPost=/bin/sh -c 'for i in $(seq 1 30); do /usr/bin/curl --fail --silent http://127.0.0.1:4173/api/ready >/dev/null && exit 0; sleep 1; done; exit 1'
Restart=on-failure
RestartSec=5
TimeoutStartSec=45
TimeoutStopSec=35
KillSignal=SIGTERM
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

确认本机 `node` 和 `curl` 的实际路径后再启用：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now chengyu-dns
sudo systemctl status chengyu-dns
journalctl -u chengyu-dns -f
```

应用收到 `SIGTERM`/`SIGINT` 后停止领取新任务，等待 HTTP 请求和正在执行的后台任务，最长等待 30 秒；因此 systemd 的 `TimeoutStopSec` 应至少为 35 秒。直接运行 Node 入口可以确保停止信号传给应用进程。

## 8. 外部服务配置

### 阿里云 RAM

使用独立 RAM 用户，不要使用主账号 AccessKey。当前代码实际调用以下动作：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "alidns:DescribeDomains",
        "alidns:DescribeDomainRecords",
        "alidns:AddDomainRecord",
        "alidns:UpdateDomainRecord",
        "alidns:DeleteDomainRecord"
      ],
      "Resource": "*"
    }
  ]
}
```

首次 seed 可通过环境导入 AccessKey；也可以上线后从管理端配置。数据库只保存 AES-256-GCM 密文。导入完成后可移除环境中的 `ALIYUN_ACCESS_KEY_ID` 和 `ALIYUN_ACCESS_KEY_SECRET`，但必须保留用于派生密钥的 `APP_SECRET`；旧部署还必须保留仍被密文引用的 `CREDENTIAL_ENCRYPTION_KEYS`。

### 支付宝

- 使用电脑网站支付和 RSA2 密钥。
- 异步通知地址为：`PUBLIC_BASE_URL + /api/payments/alipay/callback`。
- 同步返回地址为：`PUBLIC_BASE_URL + /portal.html`。
- 在支付宝开放平台配置同一地址，并确保公网 HTTPS 可访问。
- 服务会验签、核对金额，并按支付宝交易号幂等处理重复通知。
- 未配置完整的 App ID、应用私钥和支付宝公钥时，门户只保留线下支付能力。

### SMTP 与邮件送达

SMTP 不再阻塞首次启动。创建管理员并登录后，可在管理端邮件配置页填写服务器、保存 SMTP 密码、发送测试邮件并维护通知模板；数据库中的 SMTP 密码使用应用凭据密钥加密。SMTP 完整配置前，注册验证码和重置密码邮件不会发出，因此正式开放门户注册前必须先完成邮件测试。

为降低进入垃圾邮件的概率：

- `SMTP_FROM` 使用自有域名地址，不伪造公共邮箱发件人。
- 为发件域名配置 SPF，并只授权实际 SMTP 服务商。
- 在服务商启用 DKIM，确认选择器对应的 TXT 记录生效。
- 配置 DMARC，先用 `p=none` 观察报告，再逐步调整为 `quarantine` 或 `reject`。
- 保持 From 域、DKIM 签名域和退信域尽量对齐，设置有效 PTR/rDNS（自建 SMTP 时）。
- 用真实收件箱测试纯文本和 HTML 两部分，并监控退信、投诉和发送频率。

邮件 worker 每 5 秒领取最多 20 条到期通知；失败后指数退避，最多尝试 5 次。修复 SMTP 后可在管理端保存邮件设置，系统会将失败通知重新置为待发送。

## 9. 后台任务与续费逻辑

| 任务 | 周期 | 说明 |
| --- | --- | --- |
| 邮件通知 | 5 秒 | 领取持久化通知，失败重试并记录错误。 |
| 维护与续费 | 60 秒 | 释放过期预留、更新订阅状态、生成续费订单和到期提醒。 |
| DNS 对账 | 60 秒 | 对不确定的远端 DNS 变更进行持久化对账。 |
| 整域远端删除 outbox | 60 秒 | 持续执行整域删除，进程重启后自动恢复。 |

任务使用 MySQL 命名锁避免多个应用实例重复跑同一批，并使用数据库租约、唯一约束或幂等键保护重试。

订阅在到期前 30 天进入 `expiring`。开启自动续费后，系统只会幂等生成一张待付款续费订单并发送邮件，不会自动代扣；客户仍需在订单中心完成支付宝付款或提交线下付款凭证。

选择“删除线上解析并移出域名池”时，删除意图会先写入 `domain_removal_jobs`。远端失败或进程退出后，worker 使用租约和指数退避继续执行；完成前该域名拒绝新的 DNS 写入。选择“保留线上解析”会持久化取消尚未执行的删除任务。

## 10. 健康检查与上线验收

```bash
curl --fail http://127.0.0.1:4173/api/health
curl --fail http://127.0.0.1:4173/api/ready
curl --fail https://dns.example.com/api/ready
```

- `/api/health` 只表示 Node.js 进程存活。
- `/api/ready` 会查询 MySQL，并确认迁移 `025_customer_audit_and_namespace_coexistence.sql` 已登记；数据库不可用或迁移未完成时返回 `503`。
- 负载均衡器和发布系统必须使用 `/api/ready`，不能使用 `/api/health` 接流量。

上线前逐项确认：

- `npm run typecheck`、`npm test -- --run`、`npm run build` 均成功。
- `/api/ready` 返回 `{"ok":true}`。
- HTTPS 证书有效，HTTP 自动跳转 HTTPS。
- 客户账号可注册、收到验证码、登录和退出。
- 管理员可从门户切换到管理端，普通用户不能访问管理 API。
- 门户和管理端写操作均不出现来源或 CSRF 错误。
- 管理端测试邮件到达收件箱，SPF/DKIM/DMARC 通过。
- 支付宝测试订单可回调并只激活一次；未启用支付宝时线下流程可完成。
- 使用测试域名完成一条 DNS 新增、修改、删除与对账。
- 创建再取消一次整域远端删除测试，确认 outbox 状态符合预期。
- systemd 重启后 readiness 恢复，正在排队的通知和持久化任务继续处理。

## 11. 更新、备份与回滚

### 更新步骤

1. 记录当前 Git 提交号并备份数据库。
2. 在独立目录拉取新版本，执行 `npm ci --include=dev`、测试和构建。
3. 暂停接入新流量或进入维护窗口。
4. 执行 `npm run db:migrate`。
5. 原子切换发布目录并重启服务。
6. 等待 `/api/ready` 返回 `200`，再恢复流量。
7. 完成门户、管理端、邮件和 DNS 冒烟检查。

迁移包含 DDL，MySQL 可能隐式提交，不能假设失败时所有结构变更都会自动回滚。生产迁移前必须创建可恢复备份。

### 备份

```bash
umask 077
mysqldump \
  --single-transaction \
  --routines \
  --triggers \
  --set-gtid-purged=OFF \
  chengyu_dns > chengyu_dns-YYYYMMDD-HHMMSS.sql
```

至少备份：

- MySQL 全库，包括 `schema_migrations`、通知、DNS 操作和删除 outbox。
- `.env` 或其密钥管理系统版本。
- 所有仍被数据库密文引用的凭据加密密钥。
- 当前应用版本号、Nginx 与 systemd 配置。

仅有数据库备份而没有对应的 `APP_SECRET`（或旧部署的 `CREDENTIAL_ENCRYPTION_KEYS`），阿里云和 SMTP 密文将无法恢复。备份应加密、异地保存并定期演练恢复。

### 回滚

- 仅前端/服务端代码回滚：切回上一完整发布目录，重启并检查 readiness。
- 已执行向前兼容迁移：优先保留新数据库结构，仅回滚应用代码。
- 不兼容迁移或数据损坏：停止应用，恢复迁移前数据库备份，再切回对应代码版本。
- 不要手工删除 `schema_migrations` 记录来伪造回滚。

## 12. 旧版凭据密钥轮换

以下流程适用于仍显式配置 `CREDENTIAL_ENCRYPTION_KEYS` 的升级部署。仅使用 `APP_SECRET` 的新部署不要直接更换该值；它同时影响会话与数据库密文，需先设计带旧密钥兼容的迁移方案。

1. 生成新 32 字节 Base64 密钥，例如 `v2`。
2. 在 `CREDENTIAL_ENCRYPTION_KEYS` 中同时保留旧、新密钥：`{"v1":"旧密钥","v2":"新密钥"}`。
3. 将 `CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID` 改为 `v2` 并重启，先确认 readiness 正常。
4. 在管理端重新保存每个阿里云账号凭据和 SMTP 密码，使其使用 `v2` 加密。
5. 查询仍引用旧 key ID 的记录：

```sql
SELECT COUNT(*) AS aliyun_old_keys
FROM domain_source_credentials
WHERE key_id = 'v1';

SELECT COUNT(*) AS smtp_old_keys
FROM notification_settings
WHERE password_key_id = 'v1';
```

6. 两项均为 `0` 且备份已更新后，才可从配置中移除 `v1`。

提前删除旧密钥会使对应凭据立即不可解密。旧部署轮换 `SESSION_SECRET` 与上述流程无关，它会强制所有会话重新登录。

## 13. 常见故障

### 请求来源不受信任

- 检查浏览器地址栏的 Origin 是否完整列入 `ALLOWED_ORIGINS`。
- 检查 Nginx 是否正确传递 `Host`、`X-Forwarded-Proto`，以及 `TRUST_PROXY` 是否匹配实际代理。
- 修改 `.env` 后必须重启 Node.js 服务。
- 不要混用 `localhost`、`127.0.0.1`、HTTP、HTTPS 或不同端口。

### readiness 返回 503

```bash
journalctl -u chengyu-dns -n 200 --no-pager
npm run db:migrate
mysql --execute="SELECT name, applied_at FROM chengyu_dns.schema_migrations ORDER BY name;"
```

`database_unavailable` 表示连接串、权限、网络或 MySQL 状态异常；`database_migration_required` 表示最新迁移尚未登记。不要把 readiness 临时改成 health 绕过问题。

### 收不到验证码或通知邮件

- 在管理端发送测试邮件，核对 SMTP 主机、端口、TLS、用户名和授权码。
- 查看 `notifications.status`、`attempts`、`next_attempt_at` 和 `last_error`。
- 检查服务商发送额度、发件地址授权、SPF、DKIM、DMARC 和垃圾邮件目录。
- 注册验证码依赖邮件队列；SMTP 不可用时不要绕过邮箱验证创建用户。

### 支付宝回调失败

- 确认 `PUBLIC_BASE_URL` 是公网 HTTPS 地址，回调路径未被鉴权或代理拦截。
- 区分“支付宝公钥”和“应用公钥”，确认 RSA2 私钥为 PKCS#8 格式。
- 检查支付宝后台通知日志、应用日志、订单金额和交易号。
- 回调必须原样转发 `application/x-www-form-urlencoded` 请求体。

### DNS 对账积压

- 在管理端 DNS 操作页查看 `reconcile_required` 和 `manual_review`。
- 核对阿里云 RAM 权限、AccessKey 状态、出口网络和接口限流。
- `manual_review` 表示本地与远端快照存在歧义，必须人工确认，不能直接批量标记成功。

### 整域删除任务积压

```sql
SELECT public_id, zone_name, status, attempts, next_attempt_at, last_error, updated_at
FROM domain_removal_jobs
WHERE status <> 'succeeded'
ORDER BY updated_at;
```

确认应用进程持续运行、阿里云凭据可解密且删除权限有效。`pending` 会按指数退避自动重试；不要在数据库中直接删除任务行，否则会丢失远端清理意图。

## 14. 安全维护

- 管理员创建后应通过管理端“通知与安全”修改密码；修改或新增 `.env` 中的 `ADMIN_PASSWORD` 不会覆盖现有账号，也不要通过删除 `admins` 记录重置密码。
- 强制退出所有会话可执行：`UPDATE sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE revoked_at IS NULL;`，门户会话需同时按受控流程处理。
- 管理端应限制为公司 VPN、固定 IP 或零信任网关访问。
- 数据库仅开放给应用内网地址，操作系统、防火墙和云安全组同时限制端口。
- 定期轮换数据库密码、SMTP 授权码、阿里云 AccessKey 和凭据加密密钥。
- 监控 readiness、进程重启次数、MySQL 连接、任务积压、邮件失败、DNS 人工复核和支付回调失败。
