UPDATE notification_templates
SET subject = '请完成邮箱验证',
    body = '您好，

您正在验证邮箱地址，本次验证码为：{{code}}
验证码 10 分钟内有效，请勿转发给他人。

如果这不是您的操作，可以安全地忽略本邮件。'
WHERE template_key = 'verify_email'
  AND subject = '澄域 DNS 邮箱验证码'
  AND body = '您的注册验证码是 {{code}}，10 分钟内有效。';

UPDATE notification_templates
SET subject = '您正在重置登录密码',
    body = '您好，

我们收到了您的密码重置请求，本次验证码为：{{code}}
验证码 10 分钟内有效，请勿转发给他人。

如果不是您本人操作，请忽略本邮件，您的密码不会被更改。'
WHERE template_key = 'reset_password'
  AND subject = '澄域 DNS 密码重置验证码'
  AND body = '您的密码重置验证码是 {{code}}，10 分钟内有效。';

UPDATE notification_templates
SET subject = '付款成功，解析服务已生效',
    body = '您好，

订单 {{orderNumber}} 已成功付款，解析服务 {{serviceName}} 现已生效。
本次支付金额：¥{{amount}}

感谢您的使用，可前往客户门户查看服务详情。'
WHERE template_key = 'payment_success'
  AND subject = '澄域 DNS 付款成功'
  AND body = '订单 {{orderNumber}} 已付款成功，解析服务 {{serviceName}} 已生效。';

UPDATE notification_templates
SET subject = '收款已确认，解析服务已生效',
    body = '您好，

订单 {{orderNumber}} 的线下款项已确认，解析服务 {{serviceName}} 现已生效。
确认金额：¥{{amount}}

感谢您的配合，可前往客户门户查看服务详情。'
WHERE template_key = 'offline_payment_confirmed'
  AND subject = '澄域 DNS 线下付款已确认'
  AND body = '订单 {{orderNumber}} 已确认收款，解析服务 {{serviceName}} 已生效。';

UPDATE notification_templates
SET subject = '订单已创建，请确认服务信息',
    body = '您好，

您的订单 {{orderNumber}} 已创建。
解析服务：{{serviceName}}
订单金额：¥{{amount}}

请前往客户门户完成后续操作。如果您已完成付款，可忽略本提醒。'
WHERE template_key = 'order_created'
  AND subject = '澄域 DNS 订单已创建'
  AND body = '订单 {{orderNumber}} 已创建，服务为 {{serviceName}}，金额 ¥{{amount}}。';

UPDATE notification_templates
SET subject = '主域名授权状态已更新',
    body = '您好，

主域名 {{domainName}} 的授权状态已更新为：{{status}}。

可前往客户门户查看授权详情。如对此次变更有疑问，请联系平台管理员。'
WHERE template_key = 'grant_updated'
  AND subject = '澄域 DNS 主域名授权状态更新'
  AND body = '主域名 {{domainName}} 的授权状态已更新为 {{status}}。';

UPDATE notification_templates
SET subject = '解析服务即将到期',
    body = '您好，

您的解析服务 {{serviceName}} 将于 {{expiresAt}} 到期。

为避免解析服务中断，请在到期前前往客户门户完成续费。如果您已续费，请忽略本提醒。'
WHERE template_key = 'expiry_reminder'
  AND subject = '澄域 DNS 服务即将到期'
  AND body = '解析服务 {{serviceName}} 将于 {{expiresAt}} 到期，请及时续费。';
