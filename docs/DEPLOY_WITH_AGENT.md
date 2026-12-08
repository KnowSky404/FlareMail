# Deploy FlareMail with an agent / 用 agent 部署 FlareMail

[简体中文](#简体中文) · [English](#english) · [Deployment guide](../DEPLOY.md)

## 简体中文

把下面整段复制到 Codex 或其他能操作终端的 coding agent。可以在末尾补充自己的域名、版本或已有资源。

```text
请帮我把 FlareMail 部署到我自己的 Cloudflare 账号。仓库是 https://github.com/KnowSky404/FlareMail。先确认是首次安装还是升级、要部署的 Git 版本、Cloudflare 账号、Worker 名称、访问域名、收件域名、Resend 发件域名和登录方式。如果我没指定版本，先核对最新稳定 GitHub Release。

以选定版本里的 DEPLOY.md、cloudflare.deploy.json.example、package.json 和 migrations/ 为准。先在隔离环境安装锁定的依赖，用该版本验证过的工具运行本地构建和 deploy:dry-run。准备 Git 忽略的私有目标文件。请让我通过 Cloudflare/Resend 界面或密钥管理器提供凭据，只记录变量名和配置状态。

先盘点现有 Worker、D1、R2、DNS 和邮件规则，列出需要新建或改动的目标并等我确认，再执行对应的远端步骤。新装时按顺序准备资源、应用迁移、初始化 Owner、配置 Resend 和签名 Webhook、部署 Worker。升级时先核对活动绑定、待执行迁移、现有 Owner、恢复点和可回滚版本。默认关闭自动回复、通知、Telegram、AI 和 Remote MCP，新功能按需配置。已有部署保留现有启用项和密钥。

部署后验证归属正确的访问域名、/api/health、Owner 登录和 /api/readiness?scope=system。确认就绪及路由切换授权后，再接通目标收件地址。只在获准时用测试邮件验证收发，并区分 Resend 已接收请求和签名 Webhook 已确认投递。完成后给我访问地址、部署版本、验证结果和剩余事项。遇到需要我登录、输入密钥或操作 Dashboard 的步骤，请说明具体入口，继续处理可独立完成的部分。
```

## English

Copy the block below into Codex or another coding agent with terminal access. You can append your version, domains, or existing resources.

```text
Help me deploy FlareMail to my own Cloudflare account. The repository is https://github.com/KnowSky404/FlareMail. Confirm whether this is a fresh install or an upgrade, the Git revision, Cloudflare account, Worker name, web hostname, receiving and Resend sending domains, and login mode. If I haven't specified a revision, check the latest stable GitHub Release first.

Follow DEPLOY.md, cloudflare.deploy.json.example, package.json, and migrations/ in the selected revision. Install locked dependencies in an isolated environment and run the local build and deploy:dry-run with the tools verified for that revision. Prepare a Git-ignored private target. Have me enter credentials through the Cloudflare or Resend interface or a secret manager. Report variable names and configuration status only.

Inventory any existing Worker, D1, R2, DNS, and mail rules. List the exact resources and remote changes for my approval, then carry out the approved steps. For a fresh install, prepare resources, apply migrations, initialize the Owner, configure Resend and its signed webhook, and deploy the Worker. For an upgrade, review active bindings, pending migrations, the existing Owner, a recovery point, and a compatible rollback version. Leave automatic replies, notifications, Telegram, AI, and Remote MCP off for a fresh install unless requested. Preserve enabled features and keys for upgrades.

Verify the intended hostname, /api/health, Owner login, and /api/readiness?scope=system. Switch the intended receiving address only after readiness and routing approval. Use test mail only when authorized and distinguish Resend API acceptance from delivery confirmed by a signed webhook. Report the URL, revision, verification results, and any remaining actions. If I need to sign in, enter a secret, or use a Dashboard, name the exact step and keep working on the independent parts.
```
