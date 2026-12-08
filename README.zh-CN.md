# FlareMail

[English](./README.md) | 简体中文

<p align="center">
  <img src="./static/brand/flaremail-logo.svg" alt="FlareMail 标志" width="286" />
</p>

部署在 Cloudflare Workers 上的个人自托管邮件工作区。在一个响应式邮箱中管理多个域名和邮件地址，支持英文与简体中文界面。

## 功能

- **邮件收发**：通过 Cloudflare Email Routing 收件、Resend 发件，支持附件和投递状态跟踪。
- **邮件身份管理**：同步已有 Cloudflare 路由配置，管理域名和邮箱地址，支持域名批量检查、页面自动刷新，选择发件身份与签名。
- **邮件整理**：收件分类、标签、星标、归档、垃圾箱、发件人黑名单与可恢复隔离区、高级搜索和批量操作。
- **随处阅读与写信**：适配桌面和手机，支持分栏预览、专注阅读、回复、转发和草稿自动保存。侧栏数字显示未读收件和草稿。
- **访问与数据管理**：支持本地用户名/密码或 Cloudflare Access 认证，D1 保存结构化数据，R2 保存邮件原文与附件。
- **消息通知**：在工作区顶部查看、确认投递异常并查阅历史。可选 Telegram 通知支持隐私设置与投递重试。
- **在 Telegram 中处理邮件**：按需授权后，可在绑定的私聊中阅读纯文本、确认回复、修改分类、管理黑名单及整理单封邮件。[Telegram 配置与权限](./docs/TELEGRAM.md)

## 开始使用

自托管可按 [首次部署指南](./DEPLOY.md#first-self-hosted-deployment) 操作，也可以 [复制提示词交给 Codex 等 agent](./docs/DEPLOY_WITH_AGENT.md#简体中文)。需要 Cloudflare 账号、用于 Email Routing 的域名和用于发信的 Resend。所选源码版本对应的 Bun、Node.js 和全局 `cf` 版本见部署指南。

本地 Bun、测试数据和演示服务见[开发指南](./docs/DEVELOPMENT.md)。GitHub Actions 在推送稳定版本标签时执行发布检查。

邮件地址是由同一工作区 Owner 管理的收发资源；登录凭据和资料邮箱单独配置。

研发使用独立 worktree，按 [研发工作流](./docs/WORKFLOW.md) 确定本地检查、独立审查和 PRE 门禁。PRE 与生产部署分别授权。

## Remote MCP

Owner 可在 **设置 → 集成** 启用只读邮箱访问，并通过 OAuth 连接 ChatGPT 或其他 MCP 客户端。参见 [MCP 配置与验收](docs/MCP.md)。

## 文档

| 指南 | 内容 |
| --- | --- |
| [使用指南](./docs/USER_GUIDE.md) | 日常邮件操作、邮件身份、搜索与设置 |
| [本地开发](./docs/DEVELOPMENT.md) | 环境准备、管理员初始化与验证 |
| [部署指南](./DEPLOY.md) | 首次部署、升级与回滚 |
| [维护与恢复](./docs/DEPLOYMENT.md) | 备份、搜索索引、清理与故障恢复 |
| [收信可靠性](./docs/specs/inbound-delivery-reliability.md) | 收信锁冲突、子地址、路由范围与验证边界 |
| [Telegram](./docs/TELEGRAM.md) | Bot 配置、通知、邮件操作与权限 |
| [Logo 下载](./docs/brand/README.md) | Telegram 头像、SVG/PNG/JPG/PDF 与品牌资源 ZIP |
| [全部文档](./docs/README.md) | API、架构、预览、设计与发布记录 |

详细指南目前包含英文和中文，语言标注见[文档索引](./docs/README.md)。

## 许可证

FlareMail 采用 [GNU Affero General Public License](./LICENSE) 第 3 版，
或（由你选择）任何更高版本（`AGPL-3.0-or-later`）。

## HTML 邮件阅读

阅读器通过分段控件切换纯文本和安全 HTML。安全 HTML 在隔离的浅色画布中保留常用字体、
配色、表格布局和按宽度响应的样式，并阻止远程图片。可从「显示选项」为当前邮件加载
HTTPS 图片，也可再次阻止。切换邮件后恢复默认选择。两种 HTML 模式均经过内容清洗，
继续阻止脚本、表单、框架和 CSS 资源请求。模式说明收纳在工具栏的信息图标中，支持悬停、
键盘和触屏查看；发件人、投递及技术详情通过邮件顶部的紧凑入口展开，为正文留出更多空间。
写信清洗策略保持不变。
详见 [HTML 安全边界](docs/API.md#html-safety-boundary)。

实现参考 [Roundcube](https://github.com/roundcube/roundcubemail/blob/master/program/lib/Roundcube/rcube_washtml.php)
和 [SnappyMail](https://github.com/the-djmaze/snappymail/blob/master/dev/Common/Html.js) 对排版与 CSS 清洗的处理，
使用 [CSSTree](https://github.com/csstree/csstree) 解析及验证 CSS，
并用 [parse5](https://github.com/inikulin/parse5) 规范化 HTML5 结构，避免畸形表格逃出正文容器。

可选的共享 AI 摘要、工作区输出语言、单独授权的 Telegram 自动摘要与六类新邮件自动分类：[启用、隐私及排错指南](docs/AI.md)。默认关闭；可在「设置 → AI 设置」修改模型和 Key，支持 Chat Completions 与 Responses API。
