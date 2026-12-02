# TODO

## Telegram 邮件交互 v1

- 已纳入候选的功能包括可选正文分页、确认后回复、收件分类、黑名单及单封邮件整理。迁移 0044 和权限生命周期见 [Telegram 指南](docs/TELEGRAM.md)与[架构决策](docs/adr/0016-telegram-interactive-mail.md)。
- 待远端验收的是独立 PRE 的 Webhook 更新和旧绑定兼容性、Telegram Desktop/iOS/Android 的按钮与长文本体验，以及真实 Resend 接收与投递状态。每项保留对应版本和脱敏证据。
- 远端阻塞项是独立测试 Bot、D1/R2、测试 Owner、当前候选的本地验证与必要审查，以及获准的迁移、签名回调和真实供应商操作。缺少这些条件时保留本地隔离测试证据。
- 后续功能候选为主动查阅未读邮件、Reply All/转发，以及受控附件阅读。

## 已完成，待操作者在隔离 preview / production 验证

- 投递异常关注：顶部 Owner 提醒、待处理筛选、确认与重开、历史及独立系统健康。远程 rollout 需核对 schema 42 的兼容切换与回退边界。[投递异常 Spec](docs/specs/delivery-attention-lifecycle.md)

- `0011`–`0017` append-only migrations：多收件人、R2 正文分层、统一垃圾箱、入站技术元数据、owner-scoped FTS5、草稿/外发附件，以及 lease/retry/manual-review R2 cleanup queue。
- To/CC/BCC 地址数组、Reply / Reply All / Forward、RFC threading headers，以及不污染正文的结构化 provider envelope。
- D1 UTF-8 byte 边界、大正文 R2 canonical storage、列表正文隔离、bounded detail cache 和 typed runtime unavailable state。
- Trash / restore / permanent delete / undo 基础闭环，以及默认 dry-run 的 retention、body/attachment orphan inventory。
- FTS5 高级搜索、受限 snippet、稳定 cursor、owner isolation、rebuild/repair 命令和备份/恢复说明。
- 默认纯文本、安全 HTML sandbox、远程图片单封授权、CID ownership route、打印视图和显示问题报告。
- 草稿/外发附件上传、刷新恢复、重命名、取消、失败重试、draft-to-sent 转换、下载与转发包含原附件。
- typed toast、真实全局指标、delivery filter、客户端状态 controller 拆分、LRU/TTL 缓存和显式 snapshot identity。
- 入站附件 SHA-256 写入与强制下载校验、legacy bounded repair、canonical key/owner scope，以及默认 report-only 的 integrity CLI。
- RC-1 clean-checkout CI、只读 preflight、完整且互不重叠的 Bun 分组、typegen/build/dry-run/search/migration 门禁、Chromium、axe 与 Desktop/iPhone/iPad WebKit smoke。
- cleanup bounded drain、原子 claim、lease recovery、指数 backoff、最大 attempts、manual review、幂等完成记录、health/backlog 摘要与无 PII 事件。
- 确定性 near-limit runtime fixtures、本地 parser 测量、Preview correlation workflow、生产 checklist、release record 与建议性 SLO。
- reading-space UI：可持久化侧栏折叠、280–480 px 键盘可调且按 Enter 可复位的列表栏、详情区最小空间约束、标准/紧凑密度、近全屏专注阅读、`/messages/[id]` owner-scoped reader、同源窗口状态同步，以及 zh-CN/en SSR-safe locale（含跟随浏览器选项）。尺寸与浏览器证据见 [docs/READING_SPACE_QA.md](./docs/READING_SPACE_QA.md)。
- Owner 标签：`0027` append-only migration、Owner 范围的创建/重命名/删除、跨文件夹邮件关联与标签分页视图已完成本地测试；仓库实现不表示远端 D1 已迁移，生产应用仍需单独授权与迁移前备份。
- 邮件身份与会话可靠性：当前视图批量操作的服务端范围约束、地址路由删除指纹/对账/恢复租约、schema 25 的 Cloudflare/Resend 独立只读续检、schema 26 的删除预览与三种删除策略、仅本地运行的历史地址 plan/apply/verify、筛选感知的 From 默认与逐封回复身份，以及 Access 过期后的草稿保留和安全 GET 恢复。仍需在独立环境验证调度、provider、浏览器 Access 会话边缘行为与经授权的生产回填；`docs/PRODUCTION_CHECKLIST.md` 保留相应门禁。

仓库不会自动执行远程 migration、生产部署或真实邮件 smoke。操作者仍需在隔离 preview 测量近上限 MIME/附件的 CPU、内存和 subrequest，再按 `docs/DEPLOYMENT.md` 完成生产检查。

## MCP 接入验收

- 在隔离 PRE 核对 OAuth、Owner 同意、只读工具和撤销。保留真实 ChatGPT 连接及刷新证据。具体门禁见 [MCP 接入指南](docs/MCP.md)。

## 下一阶段核心能力

### 邮箱效率

- 保存搜索与智能文件夹；标签的跨文件夹计数和批量效率仍可继续完善。
- 联系人、最近/常用收件人、地址自动补全和安全 CSV 导入导出。
- 真正的 Command Palette、跨设备设置同步。
- 可访问的移动端 swipe actions，以及真实 iPhone/iPad Safari 设备矩阵。

### 写信与投递

- 纯文本 + sanitized HTML 富文本写信、双格式签名和发送前完整预览。
- Durable outbox、Cloudflare Queue、publisher repair、bounded retry、DLQ 与人工 requeue。
- Undo Send、定时发送、取消与修改时间；测试使用 fake clock/provider。
- 多发件身份仅允许服务端 allowlist 中的已配置 sender。

### 内容与运维

- 完整 MIME 结构树、本地 `.eml` 只读预览。
- 图片/PDF/受限文本附件预览和内存安全的批量下载；Office、压缩包、SVG 与未知二进制保持下载-only。
- `scheduled()` maintenance：Telegram outbox 与 Cloudflare/Resend 健康续检独立隔离；domain check 使用 due 索引、短租约和有界工作。R2/outbox/stale-claim/session/FTS/trash/orphan/audit retention 等后续 maintenance 项仍未全部接入；破坏操作默认 dry-run。
- 密码修改、session 管理、append-only 安全审计与安全导出。
- 只读发件域 / webhook / Queue / Cron readiness checklist 和生产 SLO/告警。

## 后续增强

- Snooze、规则、模板、PWA 安全壳层、Web Push、受限导出、Passkey/Turnstile。
- 规则默认不得永久删除；PWA/Service Worker 不缓存 authenticated API、正文、附件或 raw MIME。
- 不引入开放注册、营销群发或复杂多租户/RBAC。

## 已知上线前人工门禁

- 历史 checksum-null 附件仍按 ownership 与实际 size 兼容下载；上线前需在隔离 Preview 运行 bounded integrity report/repair，并持续压低 legacy backlog。
- R2 长期不可用、删除成功但 D1 finalize 暂时失败、或不安全 legacy key 会保留 retry/manual-review 证据；生产需由操作者配置 backlog 监控，RC-1 不自动创建 Cron 或告警。
- Linux Playwright WebKit 不能证明真实 iOS/iPadOS Safari；safe-area、IME、文件选择、下载与 focus restoration 保留真实设备人工门禁。
- 近上限 MIME/附件的 Workers CPU、内存、subrequest 与 invocation outcome 必须在独立 Preview 实测；本地 wall time 不构成生产容量证据。
