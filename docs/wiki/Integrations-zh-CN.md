# Telegram 与 Remote MCP

## Telegram

通过 BotFather 创建 Bot，保存不带 `@` 的用户名。配置 `TELEGRAM_ENABLED`、`TELEGRAM_BOT_USERNAME` 和准确的 HTTPS `APP_BASE_URL`。将 `TELEGRAM_BOT_TOKEN` 作为 Worker Secret 管理，可选独立的 `TELEGRAM_WEBHOOK_SECRET`。按当前版本应用有序迁移并核对认证后的就绪状态。

在 FlareMail 设置的 Telegram 页面点击连接或更新 Webhook，检查 Bot 身份与 Webhook 状态。生成绑定链接，在私人聊天发送 `/start`，回到 FlareMail 确认绑定，再选择通知内容。检查已绑定会话、Webhook、outbox 和 Cron。自动 AI 摘要需单独同意，详情见 [AI 指南](AI)。完整配置与排错见 [Telegram 英文手册](Telegram)。

### 邮件交互

在 Telegram 设置中展开「邮件交互」，按需开启总开关、查看全文、快捷回复、整理邮件及黑名单管理。五项开关默认关闭。机器人语言可选简体中文或英文。隐私模式只发送最小提醒和正常登录后的 Web 阅读入口。Bot 私聊由 Telegram 处理，无法使用端到端加密的 Secret Chat。关闭权限会阻止后续操作，已经传到 Telegram 的正文与回复仍可能留在聊天记录中。

- 点「查看全文」分页阅读纯文本，已读状态通过单独按钮修改。完整 HTML 和附件在 FlareMail 中打开。
- 点「快捷回复」后回复 Bot 的输入提示，或使用 Telegram 原生回复指向一条有效来信通知。检查发件地址、收件地址、主题和正文，选择确认、编辑或取消。发信使用原收件的托管地址。供应商接收请求后，在 FlareMail 发件箱查看最终投递状态。结果未知时先检查已存在的投递记录，从发件箱执行受保护的恢复。
- 在收件箱中选择分类或恢复自动分类。分类反映邮件用途，一封邮件可同时有多个 Owner 标签。
- 添加黑名单先核对并确认发件地址。后续匹配邮件进入隔离区，规则对 Owner 管理的所有邮箱地址生效。已有邮件位置保持原样，解除黑名单也不会自动放行隔离区内已有邮件。
- 按当前邮件状态标记已读或未读、加星或取消星标、归档或取消归档。移入垃圾箱前须确认，符合条件时可恢复。

`/help` 和 `/start` 提供绑定指引。单独发送 `/stop` 撤销绑定。按钮过期或邮件已不可操作时，在 FlareMail 打开邮件查看当前状态。

输入回复后若中断且未出现预览，可从来信重新打开「快捷回复」并输入正文。如果「继续编辑」未打开新提示，预览到期前仍可重试编辑或取消。发送只使用新的确认预览。已点过确认发送时，先查发件箱的原投递记录。

### 已有部署升级

先按授权计划升级到兼容的 Worker，并应用迁移 `0044_telegram_interactive_mail.sql`。检查旧绑定的通知和认证后的就绪状态。再在设置中点连接或更新 Webhook，使当前 Bot 接收 `message` 与 `callback_query`。设置中的注册状态记录 FlareMail 最近一次成功注册，实际事件类型通过经授权的 `getWebhookInfo` 核对。每个环境使用自己的 Bot 和邮件存储。详见 [升级和回退](Telegram#schema-44-rollout-and-rollback)。

## Remote MCP

1. 为邮箱和 MCP 选择同一个 HTTPS 源。将 `MCP_PUBLIC_URL` 设为 `APP_BASE_URL` 加 `/mcp`。
2. 按环境配置独立 OAuth KV，在私有目标配置中填写 `oauthKvId`，按照发布流程应用 `0043_mcp_integration.sql`。启用 ChatGPT CIMD 时，既有私有目标须包含 `global_fetch_strictly_public`。
3. 使用 Cloudflare Access 时，按 [MCP 英文手册](Remote-MCP) 的精确路径与方法表配置机器端点，保留 Owner 授权页的登录保护。
4. Owner 进入「设置 → 集成」，核对端点、开启服务并选择允许的只读权限，然后用右上角保存。按需展开已授权客户端、工具活动或连接 ChatGPT。在 ChatGPT 自定义应用或其他 MCP 客户端填写端点并选择 OAuth，使用服务端支持的 CIMD 或 DCR，核对回调地址与请求权限后批准。
5. 使用合成邮件验证授权、查询、引用和撤销。应用授权可独立撤销；关闭 MCP 会撤销所有客户端访问。附件只在明确获得对应权限后提供元数据。
