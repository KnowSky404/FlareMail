# Telegram 与 Remote MCP

## Telegram

通过 BotFather 创建 Bot，保存不带 `@` 的用户名。配置 `TELEGRAM_ENABLED`、`TELEGRAM_BOT_USERNAME` 和准确的 HTTPS `APP_BASE_URL`。将 `TELEGRAM_BOT_TOKEN` 作为 Worker Secret 管理，可选独立的 `TELEGRAM_WEBHOOK_SECRET`。按当前版本应用有序迁移并核对认证后的就绪状态。

在 FlareMail 设置的 Telegram 页面点击连接或更新 Webhook，检查 Bot 身份与 Webhook 状态。生成绑定链接，在私人聊天发送 `/start`，回到 FlareMail 确认绑定，再选择通知内容。检查已绑定会话、Webhook、outbox 和 Cron。自动 AI 摘要需单独同意，详情见 [AI 指南](AI)。完整配置与排错见 [Telegram 英文手册](Telegram)。

## Remote MCP

1. 为邮箱和 MCP 选择同一个 HTTPS 源。将 `MCP_PUBLIC_URL` 设为 `APP_BASE_URL` 加 `/mcp`。
2. 按环境配置独立 OAuth KV，在私有目标配置中填写 `oauthKvId`，按照发布流程应用 `0043_mcp_integration.sql`。启用 ChatGPT CIMD 时，既有私有目标须包含 `global_fetch_strictly_public`。
3. 使用 Cloudflare Access 时，按 [MCP 英文手册](Remote-MCP) 的精确路径与方法表配置机器端点，保留 Owner 授权页的登录保护。
4. Owner 进入「设置 → 集成」，核对端点、开启服务并选择允许的只读权限，然后用右上角保存。按需展开已授权客户端、工具活动或连接 ChatGPT。在 ChatGPT 自定义应用或其他 MCP 客户端填写端点并选择 OAuth，使用服务端支持的 CIMD 或 DCR，核对回调地址与请求权限后批准。
5. 使用合成邮件验证授权、查询、引用和撤销。应用授权可独立撤销；关闭 MCP 会撤销所有客户端访问。附件只在明确获得对应权限后提供元数据。
