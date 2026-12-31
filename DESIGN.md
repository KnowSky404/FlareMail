# FlareMail Web 设计原则与验收提案

## Web 工作台实现记录

此轮基线为 `6f95bb4`，参考 [KDS 1.6.0 的 Web 规范](https://github.com/KnowSky404/Manifest/tree/f03bbcad1e5f98545ed41ae538aa7b5f6974adcb/tools/kds) 及配色库 0.4.0 的 Mist 方案。沿用 FlareMail 火焰标志、系统字体、Lucide 图标与已有浅深色变量。宽列表采用 56px 常规行，紧凑模式保留更高密度。头像本地生成，选中行、勾选框、未读和星标各自独立。

- 宽屏保留默认列表和分栏偏好。标题只显示已确认范围的统计。刷新失败时保留同范围的可用内容和重试入口。
- 390×844 的中文收件箱默认布局实测首封邮件从 y=250 提前到 y=196。保留搜索、地址、筛选和分类的直接入口及 44px 触控目标。下文 y=176 仍为提案目标。
- 阅读正文和发件人共用页边距。手机保留底部回复区。写信时底部显示当前保存方式，设置页签支持横向翻阅与键盘切换。实际操作见[用户指南](docs/wiki/User-Guide-zh-CN.md)。

## 历史提案与原始测量

**Phase 0 · 原始提案**　基线 `080c130cc0f9fa3a782d6ec0387c2210bd547c56`。本文在原有紧凑工作台、独立品牌、双语与 WCAG 2.1 AA 基础上，提出向 [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/) 迭代的目标。线上的行为和数值仍以当前源码为准。以下保留当时的测量和目标，不能用作当前版本的达标声明。

**先让人看清邮件、知道操作对象、能安全返回。** 收件人打开工作台，先看到来信、范围和未读数。打开一封，主题、发件人和正文应当连续可读。决定回复时，能确认从哪个地址、发给谁、附了什么，以及内容是否已经保存。遇到失败，界面要说清哪些动作已经生效、哪些仍未知。

- 宽屏以可选三栏为重点设计，保留列表默认值和已保存偏好。分栏可能激活首封邮件，不能仅为了展示设计而替用户打开。窄屏在抽屉、列表、详情之间切换，保留滚动位置、选择和草稿。
- 使用现有橙色火焰信封、FlareMail 字标、系统字体和 Lucide。让正文拥有最稳定的白色或深色底。导航只借鉴材质的层次，不模拟系统窗口，不引入 Apple 标志、字体文件、SF Symbols 或第三方远程资源。
- 保留现有 SvelteKit 路由、Svelte 5 控制器、Tailwind 4 和共享控件。先收紧状态契约，再分批改视觉。没有新增依赖、后端契约、表结构、授权或投递方式的需求。

## 1　现状和最先要解决的问题

在 `flaremail-dev` 独立工作树，以仓库的 [合成夹具](scripts/e2e/start-local.ts) 为输入。为避免执行迁移，用空白隔离 D1 加载 [schema.sql](schema.sql)，写入 v52 合成元数据和夹具，使用隔离 R2、local 身份、demo provider 和回环 Worker。通过真实 `/` 登录，进入 48 封收件、5 封草稿的工作台。未接入个人邮箱、外部服务、PRE 或生产。

以下是本地 Chromium 156 的观察。括号里是审计包中的 PNG 文件名，截图不进入产品构建。风险列用来安排改造顺序，不代表所有风险已经发生。

| 优先次序 | 可复现的现象与出处 | 设计决定及验收 |
| --- | --- | --- |
| 先排除数据风险 | [主页面](src/routes/+page.svelte) 的可见阅读器会调用 `ReadActivationController`。分栏的列表选择、草稿点击行为和单栏不同 | 保持默认列表。逐项检查选中、焦点、勾选、已读、当前草稿五种状态的独立性。切换断点不新增写入 |
| P1 可达性 | 1280×893 内容区实际缩放 400%，可用 320×223。列表 `.fm-list-scroll` 高度 0，父容器 171 高且裁剪。另以同尺寸聚焦首封，仍不可见（zoom-400、short-focus）。200% 时列表仅 136 高（zoom-200） | 矮窗取消多层定高和裁剪，整页可滚，工具收合。320×223 仍能用触控和键盘打开第一封、到达最后一封及翻页 |
| P1 操作范围 | 901×800 分栏，列表 289 宽，地址框仅 35 宽，只看得见箭头（split-901）。1440×900 时 440 宽列表承载 814 宽分类（desktop-split） | 优先为当前地址范围留空间。紧凑时显示可展开的范围摘要和分类选择器，七项均可发现。确保地址、分类、批量作用范围不混淆 |
| P1 焦点 | Tab 到分栏按钮，白底实测焦点环 `#9DC1EB`，对比 1.86∶1（desktop-focus）。[styles.ts](src/lib/components/ui/styles.ts) 的环使用 35% 或 40% 透明度。普通字段边线浅/深对底约 1.87/2.33∶1 | 关键边界和焦点用不透明色，逐背景 ≥3∶1。保留形状提示。强制色下以系统 outline 呈现 |
| P1 键盘 | 移动详情点击后、浏览器后退/前进后 URL 正确，焦点均为 BODY（mobile-reader）。[单字符快捷键](src/lib/client/workspace-shortcuts.ts) 排除常用输入，缺少关闭入口和完整 IME、重复按键保护 | 键盘打开转到主题，返回原行，浏览器历史同样恢复。显示偏好增加可关闭的单字符快捷键选项 |
| P2 密度 | 390×844 首行 y=311，顶部占 37%，分类内容中/英宽 751/984（mobile-list、phone-en-list）。同一层两次显示收件箱，恢复工作台提示覆盖底部行 | 合并标题，静默完成正常恢复，默认首行 y≤176。搜索保留明确入口。批量工具仅选择后展开 |
| P2 阅读 | 普通合成短信正文区域从桌面 y=346、手机约 y=380 才出现，前面常驻未启用 AI 的说明（desktop-split、mobile-reader） | 普通短标题、无告警、默认字号下，正文首行桌面 y≤268、手机 y≤240。AI 保留具名入口，详情按需展开，安全提醒例外 |
| P2 触控与反馈 | 1024×768 模拟触控下，导航行和刷新仍高 32（coarse-list）。深色切换早期，关闭图标曾为 `#444746` 对 `#252525`（1.63∶1），稳定后为 `#D4D4D8`（10.37∶1）（mobile-dark-compose、mobile-dark-recheck） | 粗指针独立于屏宽。主题切换同时更新前景和背景，再测即时帧和稳定帧。不能据这一帧断言持续低对比 |
| P2 恢复 | [MessageList](src/lib/components/mail/MessageList.svelte) 用 q 和 filter 判断无匹配，未把仅选分类或身份纳入 `isFiltered`。按钮和提示可能像空邮箱 | 分清无邮件、当前范围无匹配、请求失败。分别提供刷新、清除条件、在原范围重试。此项来自静态分析，补夹具确认 |

已有可复用的行为包括搜索框输入 `cjkr` 不打开写信、帮助关闭后返回触发器、抽屉 Shift+Tab 循环并在 Esc 后返回导航按钮、专注阅读退出回到展开按钮、分栏左键 440→424 后 Enter 复位。已验证目录和页面不能替代后续真实读屏、输入法和触屏设备测试。

## 2　源码地图与功能边界

按 Git 跟踪文件扫描 `src/` 476 个文件（含 118 个测试）、`worker/`、`static/` 和 `tests/e2e/`，提取导入、控件、事件、ARIA、文案键、CSS、断点、请求方法和测试入口，再追踪下表中的交互。共有 72 个 Svelte 文件，含 1 个布局、3 个页面和 68 个组件。78 个 `+server.ts` 包含供其他客户端或机器使用的接口，不能把接口数当页面数。下方省略组件扩展名，目录均可直接打开。

| 入口或状态 | 现有调用路径 | 应守住的行为 |
| --- | --- | --- |
| 所有页面 | [worker/index.ts](worker/index.ts) → [hooks.server.ts](src/hooks.server.ts) → [布局](src/routes/+layout.svelte) 与 [首屏](src/app.html) | Worker 分流 MCP 机器端点。local 与 Cloudflare Access 分开，身份、owner、CSRF、Cookie、缓存和 CSP 继续由服务端约束。语言由布局服务端解析，客户端同步 lang 和系统主题 |
| 工作台 `/` | [+page.server.ts](src/routes/+page.server.ts) → workspace 快照，首批 40 → [+page.svelte](src/routes/+page.svelte) 4,456 行编排 → [client](src/lib/client) | 未登录、运行异常、已登录、失效恢复分支分明。SSR 文件夹与客户端的垃圾箱、设置延迟加载分开。不要把所有状态重写成新路由 |
| 文件夹及筛选 | [workspace-url-controller.ts](src/lib/client/workspace-url-controller.ts)、mailbox-controller、mailbox-selection、cursor-pager、latest-request、navigation-counts、trash-controller | `folder=inbox/sent/drafts/archive/starred/label/trash`，配合 `label/message/identity/q/filter/category`。保留服务端 status 查询与现有映射。历史 push/replace、深链、前后页、跨标签页更新与未保存导航保护一起回归 |
| 设置 | [settings-tabs.ts](src/lib/client/settings-tabs.ts)、profile-draft、mail-resource-list、domain-refresh | `?folder=settings&tab=profile/notifications/telegram/blocked/ai/integrations/diagnostics`，兼容 settings 锚点。独立 `view=domains/addresses`、`domain`、隔离区 cursor/page/direction。切换不清空编辑，单次仅保存当前字段 |
| 独立阅读 | [messages/[id]](src/routes/messages/%5Bid%5D)、[reader.ts](src/lib/server/workspace/reader.ts)、detail-cache-controller、message-flags-controller | 保持返回链接、语言、正文、星标、回执、过期与跨页同步。回复/转发回工作台。401/404/503 是独立错误路径，勿伪装成空收件箱 |
| MCP 授权 | [mcp/authorize](src/routes/mcp/authorize) 的 load 与表单 action | login、invalid、unavailable、consent，显示客户端和目标主机、回环提示、逐项权限、拒绝与同意。附件元数据默认不选。保留校验、一次性事务和 noindex，不隐式授权 |

### 组件 × 操作清单

以下每一行都要复核默认、悬停、按下、键盘焦点、可用性、等待、成功、失败及恢复。没有某状态时在 PR 写明原因。用户能执行的动作应有直接入口或具名的更多菜单，保留权限和功能开关。

| 文件族 | 控件及验收动作 |
| --- | --- |
| [shell](src/lib/components/shell) · BrandMark、AppSidebar、AppTopbar、MobileNavigation | 品牌、折叠、写邮件、带计数文件夹、标签列表及新建、域名、邮箱地址、设置、搜索、显示偏好、导航抽屉。当前文件夹 `aria-current=page`，折叠后名称仍可查，角标报范围 |
| AccountMenu、AboutDialog、LanguageSwitcher、DeliveryNotificationsMenu | 当前账号摘要、关于/版本/仓库链接、退出；语言跟随浏览器/中/英。通知待处理/历史、类型、刷新、打开邮件、加载更多、确认与全部确认、诊断。当前账号菜单不提供多账号切换，发件身份另选 |
| [mail](src/lib/components/mail) · LoginView、RuntimeUnavailableView、AuthExpiredNotice | 用户名、密码、自动填充、配置未好、验证中、错误、运行时详情 ID、重试、只读诊断、另页登录、手动恢复。Access 页面不增加本地密码后门 |
| FolderHeader、MailSearchBar、MailFilterBar、InboxCategoryTabs、EmptyMailbox | 标题、已读范围、布局、刷新、搜索/清除、域与地址、全部/未读/星标/已发送待处理、全部及六分类、无结果恢复 |
| MessageList、MessageListItem、主页面批量条和标签对话框 | 会话或单封、勾选及半选、星标、已读、归档/移回、移入垃圾箱、翻页、管理标签、重命名/删除、分类/恢复自动、批量范围。已加载邮件不等于所有查询结果 |
| MessageDetail、MessageHeader、MessageMetadata、MessageBody、MessageViewControls | 返回、专注、新窗口、主题展开、回复/回复全部/转发、继续草稿、星标、标签、读状态、归档、删除/恢复、更多、联系人、实际投递、技术头、会话、纯文本/安全 HTML、远图风险、打印、报告、原件、重载 |
| AttachmentList、DeliveryTimeline、MessageUnsubscribe、BlockSenderDialog | 附件名/大小/内联/下载可用性，投递时间线、刷新、处理、符合条件的重试；退订目标和确认结果、网站入口、屏蔽。隔离信保留限制 |
| MailAiPanel、MailAiTranslation | 具名开关、摘要等视图、生成/重算、分类建议与应用、翻译语言、隐私确认、截断和失败。折叠不触发生成 |
| ComposeWindow、ComposeModal、RecipientChip | 新建/续写/回复/回复全部/转发，移动、调整、最小化、恢复、最大化、关闭。地址选择、建议、收件人删除、抄送/密送、主题、正文、可选 HTML、附件、草稿、冲突、取消与发送 |
| ProfilePane、[settings](src/lib/components/mail/settings) 中的 SettingsHeader、SettingsSection、CloudflareUsagePanel | 七页签、个人资料、签名、附加信息、通知、全局投递诊断、资源用量/套餐、采样时间、刷新和垃圾箱入口。服务商细节留在此处 |
| MailIdentityManager、MailDomainSetup、MailIdentityDiagnostics | 域接入、地址新建、筛选/分页、收发开关、默认发件、同步、校验、路由归属、冲突、删除预览、未知写入核对。保留离开确认 |
| TelegramNotificationPanel、BlockedSendersPanel | 绑定、复制、确认、权限逐项选择、保存、测试、历史和重试、解绑。屏蔽规则增删、隔离展开/分页、明确释放。切页停止不需要的轮询 |
| MailAiSettingsPanel、settings/MailAiProviderList、settings/MailAiProviderDialog、McpIntegrationPanel | 提供方详情/新增/编辑/密钥/默认/删除、路由、语言、分类同意、配置冲突。MCP 连接说明、复制端点、策略、授权客户端、活动页、撤销单个/全部 |

## 3　需求 × 设计参数 × 原始依据

Apple HIG 提供设计取舍。Web 语义以原生 HTML、[WAI-ARIA 1.2](https://www.w3.org/TR/wai-aria-1.2/) 和 WCAG 为准。[APG](https://www.w3.org/WAI/ARIA/apg/patterns/) 是交互示例，采用复合角色就要补全相应键盘行为。下表数值是项目预算，不能将 Apple 的 pt 直接等同 CSS px。

| 需求 | Apple HIG 原文 | Web 决定与测量 | WCAG 2.2 / APG |
| --- | --- | --- | --- |
| 让用户决定阅读方式 | [设计原则](https://developer.apple.com/design/human-interface-guidelines/design-principles)、[macOS](https://developer.apple.com/design/human-interface-guidelines/designing-for-macos) | 多窗口、鼠标与键盘并重。保存显示偏好，选中和焦点可各自移动 | 2.1.1、3.2.1、3.2.2 |
| 宽窄连续 | [布局](https://developer.apple.com/design/human-interface-guidelines/layout)、[侧栏](https://developer.apple.com/design/human-interface-guidelines/sidebars) | nav、main 和具名区域，提供跳转到邮件列表、正文的链接。320 宽可重排；可点击调宽，另有键盘 | 1.3.1、1.4.10、2.4.1、2.5.7、[分隔条](https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/) |
| 命令可发现 | [工具栏](https://developer.apple.com/design/human-interface-guidelines/toolbars)、[按钮](https://developer.apple.com/design/human-interface-guidelines/buttons)、[菜单](https://developer.apple.com/design/human-interface-guidelines/menus) | 常用动作靠近目标，危险项隔开，图标附名称。一般用有名 group；使用 toolbar 时单一 Tab 入口加方向键 | 2.5.3、2.5.8、4.1.2、[工具栏](https://www.w3.org/WAI/ARIA/apg/patterns/toolbar/)、[菜单按钮](https://www.w3.org/WAI/ARIA/apg/patterns/menu-button/) |
| 从焦点判断下一次操作 | [焦点与选择](https://developer.apple.com/design/human-interface-guidelines/focus-and-selection)、[辅助功能](https://developer.apple.com/design/human-interface-guidelines/accessibility) | 2 px 实线外环、2 px 间隔，焦点全可见。键盘与触控有等价路径，单字符可关闭 | 2.1.2、2.1.4、2.4.3、2.4.7、2.4.11、[模态对话框](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/) |
| 快速缩小搜索范围 | [搜索栏](https://developer.apple.com/design/human-interface-guidelines/search-fields) | searchbox 有真实标签、清除和可见语法帮助。保留 IME，250 ms 防抖。筛选、分类、建议使用不同语义 | 3.3.2、4.1.3、[组合框](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/)、[页签](https://www.w3.org/WAI/ARIA/apg/patterns/tabs/) |
| 两种主题都能读 | [颜色](https://developer.apple.com/design/human-interface-guidelines/color)、[深色](https://developer.apple.com/design/human-interface-guidelines/dark-mode)、[材质](https://developer.apple.com/design/human-interface-guidelines/materials) | 正文和浮层实色。普通字与占位符 ≥4.5∶1，大字和关键图形 ≥3∶1。图形、文字、形状冗余表达 | 1.4.1、1.4.3、1.4.11 |
| 跨语言阅读和编辑 | [排版](https://developer.apple.com/design/human-interface-guidelines/typography)、[写作](https://developer.apple.com/design/human-interface-guidelines/writing) | 系统字体，200% 文本与自定行距。动词写明对象、范围和后果。标题、可访问名称、错误均翻译 | 1.4.4、1.4.12、3.1.1、3.3.1、3.3.3 |
| 知道系统正在做什么 | [动态效果](https://developer.apple.com/design/human-interface-guidelines/motion)、[加载](https://developer.apple.com/design/human-interface-guidelines/loading)、[进度](https://developer.apple.com/design/human-interface-guidelines/progress-indicators) | 立即反馈，超过 200 ms 再显等待提示。已知量用 progress，未知量用文字，减弱动态时无位移 | 2.2.2、4.1.3 |
| 可恢复且不重复提交 | [反馈](https://developer.apple.com/design/human-interface-guidelines/feedback)、[警告](https://developer.apple.com/design/human-interface-guidelines/alerts)、[撤销与重做](https://developer.apple.com/design/human-interface-guidelines/undo-and-redo) | 常规保存就地通报，重大风险才中断。仅当存在可靠逆操作才显示撤销。确认默认焦点放安全选项 | 2.2.1、3.3.4、3.3.8、4.1.3 |

## 4　视觉系统

[app.css](src/app.css) 当前以 4 px 为间距步长，圆角 4/6/8/12/pill，控件 30/36/40，动画 120/160 ms。浅色画布/主色为 `#F6F8FC/#0B57D0`，深色为 `#1D1D1D/#7AB5FF`。14 px body，正文 15 px、行高 1.8、最大 86ch。局部 CSS、Tailwind 工具类和 [共享样式](src/lib/components/ui/styles.ts) 同时决定最终高度、颜色和焦点。下表拟收敛到同一语义源，实施后仍由 CSS 维护真实数值。

| 语义（按顺序配对） | 浅色 | 深色 |
| --- | --- | --- |
| canvas / surface / subtle | `#F5F6F8` / `#FFFFFF` / `#F0F2F6` | `#14161A` / `#1C1F24` / `#24282F` |
| hover / pressed / selected | `#EDF1F6` / `#D5E5FB` / `#E0EDFF` | `#2A3039` / `#303D50` / `#203958` |
| text / secondary / muted | `#191E26` / `#364254` / `#576373` | `#F4F6FA` / `#D7DFEA` / `#B0BDCF` |
| primary / hover / pressed / inverse | `#0056C7` / `#0049AC` / `#003E94` / `#FFFFFF` | `#88BCFF` / `#A5CDFF` / `#73ACF5` / `#121C2C` |
| 装饰分隔 / 控件边界 / focus | `#DFE4EB` / `#697688` / `#0056C7` | `#383E48` / `#95A4B9` / `#88BCFF` |
| 品牌图形 / 品牌文字 | `#F48120` / `#A94000` | `#FF9A45` / `#FFB574` |
| success / soft | `#056345` / `#E5F6ED` | `#70DFAD` / `#15372C` |
| warning / soft | `#824500` / `#FFF3D9` | `#FFD083` / `#412E16` |
| danger / soft | `#B42318` / `#FDECEA` | `#FF9C92` / `#422427` |
| 遮罩 / 浮层阴影颜色 | `rgb(15 23 42 / 32%)` / `rgb(15 23 42 / 16%)` | `rgb(0 0 0 / 58%)` / `rgb(0 0 0 / 40%)` |

- info 跟随 primary，primary-soft 跟随 selected。搜索和导航使用 subtle，写信标题使用 surface，写邮件和发送使用 primary + inverse。品牌橙仅作图形。示例对比度为白底主色 6.65∶1、浅选中底 muted 5.16∶1、深选中底 muted 6.17∶1。危险按钮使用同主题 danger + inverse，hover/pressed 加 6%/12% text 混色后复测。
- 字体采用 `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`。下列字号/行高按根 16 换成 rem，行高用比例。主题 24/32·650，手机主题和页标题 20/28·650，正文与编辑 16/26·400，发件人 15/20·600，列表主题 14/20·500，控件 14/20·500，摘要 13/18·400，日期与辅助说明 12/16·500。未读加到 650 并加点。数字等宽，正文上限 72ch，中文约 38em 封顶。可编辑输入触控时 ≥16。
- 间距序列 0/4/8/12/16/20/24/32/40。圆角小控件 6、按钮和字段 8、菜单 12、对话框 16、圆形头像 50%。平面无阴影，菜单 `0 4px 16px`，对话框和浮动写信 `0 16px 48px`。层级正文 0、粘性栏 10、菜单 20、遮罩/弹层 40/41，嵌套每层 +10，内部提示随所在层。通知不穿透模态。
- 默认无模糊。只在滚动内容下的导航栏可试用 94% surface 和 8 px backdrop blur。无支持、强制色、高对比、减少透明或预算不达标时实色。正文、工具提示、风险确认始终不透明。浏览器无法可靠复现原生 Liquid Glass。
- 颜色过渡 100 ms，菜单淡入 120 ms，抽屉 180 ms（最多平移 8 px），关闭 120 ms，统一 `cubic-bezier(.2,0,0,1)`。按下立即变色，不缩放目标。主题切换、焦点、拖动无过渡。减少动态时停用位移、闪烁、旋转和滚动动画，以静态文字补充等待状态。

### [共享组件](src/lib/components/ui)状态契约

| 组件 | 正常及交互 | 边界与反馈 |
| --- | --- | --- |
| Button、IconButton、Tooltip | primary 每个任务区最多一个，secondary/outline 次级，ghost 用于工具，link 用于弱动作，danger 写明后果。高度 32/36/40，粗指针与主要触控目标 ≥44×44，间隔 ≥4。Lucide 16/18/20，线宽 1.75，currentColor | hover 仅作为增强，按下见 pressed，focus-visible 独立。禁用用 disabled 和邻近原因，忙时防重入、保留宽度与名称、aria-busy。图标需有可访问名称。提示悬停 400 ms 或聚焦出现，可移入、Esc 关闭，无操作项 |
| TextField、TextArea、Select、Checkbox、Switch | label 绑定，帮助和错误以 describedby 关联。无效时 aria-invalid。复选含半选，开关报 checked。复选图形 16，连同 label 计命中区 | 聚焦与错误并存，保留输入和光标，错误指向字段。原生控件优先，单选方向键遵循 radio-navigation。禁用不靠透明度解释原因 |
| DropdownMenu、Dialog、Drawer、ReaderDialog、ConfirmDialog | 菜单 Enter/Space 打开，方向键、Home/End、Esc、Tab 退出。表单弹出层用 dialog。模态有标题、描述和初焦，Tab 双向循环。关闭仅处理最上层 | 延用 overlay 栈及滚动锁。ReaderDialog 有 inert 处理，其他模态统一隔离背景并还原原状态。禁止穿透。子层关闭回父触发器，已移除则回最近有效目标。等待期间关闭不代表取消写入 |
| Avatar、Badge、StatusBadge、Panel、Banner | 首字或本地标识，不拉远程头像。面板按标题组织，用间距和分隔线。状态图形配文字，传明确 tone | 业态按枚举映射，不依靠翻译后子串猜测。重要警告就地持续显示，不能靠颜色、悬停或短暂通知传达 |
| Skeleton、EmptyState、Pagination、Toast、ToastRegion | 占位匹配真实行高，区域 aria-busy，翻页按游标、标出页码。一般成功用单一 polite status，紧急错误才 alert | 保留缓存并标明陈旧。普通提示约 5 s，可操作提示聚焦/悬停不消失，失败持久且可关。不要重复朗读，避免盖住下一步操作 |

## 5　工作区与详细交互

### 空间分配

当前顶栏 48/52，侧栏 232/64，≤900 切换视图。列表偏好 440，范围 280–480，分隔条 8，阅读最小 360。写信另以 640 为界。拟将布局决策放在可用空间和输入方式上，以下尺寸为 CSS px，按可见内容自然增高。

| 可用宽度 | 导航与邮件内容 | 重点 |
| --- | --- | --- |
| ≥1200 | 52 顶栏，224 侧栏，可收至 64。分栏新偏好建议 384，范围 320–480，8 分隔，正文至少 440 | 正文左右 32，列表 16。保留列表模式，展示分栏入口。既存宽度优先，在当前空间临时限幅 |
| 901–1199 | 64 导航轨，可展开抽屉。分栏列表 320–400，阅读至少 400，余量不够转单栏 | 不覆盖用户的展开或宽度偏好。折叠保留标签、新建及管理入口 |
| 641–900 | 52 顶栏，抽屉宽 min(336, 视口减 48)，列表或详情单独显示 | 返回恢复原查询、位置和焦点，旋转不触发加载或重开。正文左右 24 |
| 320–640 | 52 顶栏，抽屉、列表、详情、全屏写信，正文左右 16 | 底部动作留 safe-area，输入法展开可滚至光标和提交。小于 360 时附件操作另起一行 |
| 高 ≤480 或放大后可用空间不足 | 覆盖上述定高规则，标题和工具可随内容滚走，筛选折叠，改为单一纵向滚动容器 | 至少能滚动展示一个完整条目，底部栏不可压缩内容至零。验证 320×223、640×446、390×430 |

- [布局偏好](src/lib/client/layout-preferences.ts) 的 `flaremail-layout-v1`、`flaremail-theme` 和 `flaremail-locale` 继续兼容。保留 280–319 的旧值，显示时限幅，只有明确调整才写回。分隔条视觉线 1 px，键盘方向键每次 16、Home/End 边界、Enter 复位；显示偏好补窄/标准/宽按钮，提供单击等价操作。aria-valuemin/max/now 与实际宽度一致。
- 侧栏文件夹行标准 36、紧凑 32。列表模式行高最小 48/40，分栏三行最小 80/68，触控 84。主内容预留 32 选择区与 32 星标区，触控各 44。1440×900 标准分栏至少 8 个完整普通行，390×844 至少 7 个。放大、长词和错误状态允许自然增高。按文字重要性先省略摘要，再截断主题，详情可展开全文。
- 默认列表只保留一行标题和搜索入口、一行筛选与选择。宽列表可保留完整分类 tablist，方向键/Home/End，面板关联。容器不够时换具名原生选择器或筛选对话框，显示当前值，不并存两组可聚焦控件。地址框可用宽度不足 144 时使用范围按钮，可查完整地址；明确标出非默认范围。

### 搜索、列表与快捷键

1. 搜索紧邻当前范围。保留 [查询语法](src/lib/domain/mail/search-query.ts)，提供 `from:`、`subject:`、`label:`、`date:`、`attachment:yes` 示例及清除。输入开头去空白、最多 200 个 UTF-16 单元、不拆代理对。组合输入结束再请求，旧响应不能替换新范围。URL 保持原有 q 约定，不把搜索词放进新增日志、分析或跨窗消息。
2. 筛选按钮组成具名 group 并报 pressed。分类为全部、主要往来、交易账务、账号安全、服务通知、订阅资讯、营销推广，保留旧 social/forums 映射。人工选择优先于已获授权的自动分类，最后才是规则，分类不代表可信程度。标签与分类独立。
3. 保留 list/listitem 及独立打开按钮、复选框、星标和行操作，避免嵌套按钮。当前项用 aria-current，未读用点、字重和朗读文本。会话打开当前范围最新邮件。草稿、垃圾箱、星标、标签按现有单封路径。返回恢复行和页内位置；行已移除时选下一行或列表标题。换页替换记录，失败保留已提交页。
4. 批量条写清数量、作用范围和当前身份。默认只处理明确选中项，区分 selected、filtered、owner。禁止混淆身份，批量标签仅作用于当前页已选邮件。删除标签仅移除关联。单封移入垃圾箱已有 8 s 撤销，保留垃圾箱恢复路径。归档通过移回收件箱恢复。永久删除、清空及不可逆操作写明对象和数量，安全选项先获焦，绝不伪造可撤销状态。
   - **2D.1 选择范围。** 计数、勾选与直接提交使用同一份当前页可见行清单。会话行只代表本行展示的邮件，刷新后失去独立行的勾选作废，同时恢复 selected。扩大范围后，即使勾选 ID 不变，任一对应会话键变化也恢复 selected。批量已读或未读等待单封标记写入后，在提交前复核登录状态及代次、邮箱范围、查询、页码、可见勾选集合和扩展范围。失配时不提交，提示重选或优先显示登录失效。状态区播报数量和地址范围。filtered 提示可能跨页，owner 提示可能跨地址和文件夹。两者都不扩展标签和分类。半选时可直接取消，焦点回到总复选框（不可用时回列表区域）。操作进行中锁定选择、范围、菜单和重复提交，失败后保留仍有效的选择。验证 320 宽、44 触控目标、键盘顺序和请求目标一致性。
   - **2D.2 批量标签回执。** 只有 processed 与提交的目标数完全相等才清除选择，焦点回到批量工具栏。处理数不等于实际变更数。回执不足时显示确认数和提交数，不推测具体成功项。响应丢失、服务端错误或计数异常时明确结果未知。保留仍可见的勾选，弹窗只提供关闭与刷新列表核对，不自动重发。只有批量标签接口明确拒绝的状态码和业务码组合保留编辑入口，登录失效优先。其他异常 4xx 也按结果未知处理。同一范围内关闭重开、仅调整部分勾选或刷新失败均保留核对提示。用户主动刷新成功或清空选择后可重新操作。切换地址、查询或页码时不沿用旧范围的回执。
5. 保留 `/`、`?`、`c`、`j/k`、`r/a/f`、`g i/s/d`（前缀 900 ms）。关闭单字符键后仍可通过按钮访问所有操作和帮助。输入、可编辑区、组合框、菜单、模态、组合输入及键码 229、重复键、已消费事件不触发全局动作。尊重浏览器修饰键。Esc 逐层处理建议、菜单、对话框、详情，不同时退出多层。

### 阅读与写信的不可退让条件

- **已读。** 沿用 [ReadActivationController](src/lib/client/message-flags-controller.ts) 和页面的可见性条件。仅在当前会话、有效列表范围、前台可见阅读器内，由用户点击邮件、J/K、显式专注阅读或合法详情链接主动打开未读 inbox 邮件时才产生自动已读更新。垃圾箱及 is:trash 搜索不写入。默认分栏预览、自动替换、刷新、恢复会话、骨架、悬停、Tab、勾选、预取均不构成打开。同一次主动打开至多一次，手动改回未读后须实际离开并重新主动打开。后台页面等待前台可见，不因单纯切换窗口而重新武装。不引入两秒定时器，也不把正文请求完成当成第二次打开。保留同封串行、按字段版本回滚和跨页同步。
- **跨窗口更新。** 工作区中已打开的活动邮件收到同步信号时，核验期间撤下正文、附件和邮件操作。定向事件核对当前账号下的来源、文件夹和 ID。全局刷新可采用新列表中完全匹配的记录。筛选、归档或分页造成的缺行不能证明删除。只有当前打开代次的活动元数据明确返回对应的不存在错误才退出阅读，分栏保持空白。正文对象缺失保留阅读器，身份或状态无法确认时只允许返回或重试核验。垃圾箱沿用独立的读取范围。
- **正文。** 首屏依次为操作、可展开主题、发件人和真实地址、正文。手机将回复、回复全部（适用时）、转发放到底部可达区域，短窗口随内容滚动。技术详情、打印、显示报告、原始邮件等低频项保留具名菜单。投递证据和隔离限制不可被摘要遮盖。附件显示文件名、格式、大小、内联标志、可用性和下载动作，长名可展开，失败能返回原邮件。
- **隐私。** [安全 HTML 端点](src/routes/api/workspace/messages/%5Bid%5D/html/+server.ts) 与 [正文组件](src/lib/components/mail/MessageBody.svelte) 保持纯文本初始视图、服务端净化、sandbox、no-referrer、私有 no-store 和脚本/表单禁用。仅显式允许当前邮件的远端 HTTPS 图片，并说明 IP 和时间风险。切换邮件重置许可。不得以原始 MIME 作为可执行预览，不向第三方取头像。保留 CID、附件和原件的归属校验。退订明确目标，未确认结果不得显示成功。
- **发件人和收件人。** [ComposeModal](src/lib/components/mail/ComposeModal.svelte) 与 [ComposeWindow](src/lib/components/mail/ComposeWindow.svelte) 保持懒加载。桌面浮窗保留键盘移动/缩放和最小化，增加单击定位/尺寸预设；手机为全屏模态。发件身份及阻断原因常显。失效身份不静默替换。To 建议用 combobox/listbox，方向键、Enter、Esc；逐项删除有姓名和邮箱。已有 Cc/Bcc 不折叠隐藏，回复全部不泄露密送。转发附件要明确导入或排除。
- **保存和附件。** [草稿控制器](src/lib/client/compose-controller.ts) 与 [保存序列](src/lib/client/compose-save-sequence.ts) 沿用停止输入 1500 ms 后自动保存的行为。保留 draftId、expectedUpdatedAt、bodyRevision、attachmentRevision 和代次。旧响应只合并有效元数据，不吞掉新输入。未提交地址不显示已保存。上传保留选择、拖放、粘贴、进度、取消、失败重试和移除，当前文案为最多 10 个、单个 8 MB、合计 12 MB，最终按现有校验。上传、转发导入、验证和冲突阻断发送。关闭脏草稿提供继续编辑、保存并关闭、放弃；冲突区分载入服务端、副本、明确覆盖和保存结果未知。
- **发送。** 网页通过 [workspace-api.ts](src/lib/client/workspace-api.ts) 的 submitMessage 调用 `POST /api/send`，不改接其他版本的 composition 接口。按钮和 Ctrl/⌘+Enter 共用同步锁、校验及同一次写信的 Idempotency-Key；仅在当前可见写信窗且无 IME、重复键及确认层时响应。超时或回执不明只核对已有记录，不自动重发、不私换幂等键。区分已提交、已发送、已送达、延迟、退信、失败和抑制。重试只用既有允许入口，明确提示后单次执行。

### 设置、认证与提示的具体布局

- 设置在内容区 ≥960 时用 208 宽的页签导航和最大 760 宽的表单。垂直页签用上/下键，窄屏改用具名选择器并保留当前章节标题。主要保存按钮跟随章节，不让不同页签共用一个含义不明的“保存”。只读诊断用定义列表，长 ID 可换行、可选择。
- 域名、邮箱地址和提供方列表按容器宽度决定形态。≥760 用带列标题的表格，行高至少 52，第一列为名称与地址，末列为具名操作。更窄时每条按名称、状态、原因、操作排列，保持筛选、页码和完整操作顺序。状态文本与诊断解释同源。
- 登录与授权分别限制在 400 和 480 宽，左右最少 16。登录允许密码管理器与粘贴；错误保留用户名，聚焦错误摘要并可转到字段。授权主机名换行展示，不允许省略到无法辨认。阻断错误页保留请求标识和既有恢复路径。普通提示只讲下一步，避免在通知里显示邮件正文。
- 普通对话框宽度 400/520/680，上限为视口减 32；内边距 20，区间距 16，按钮间距 8。正文可滚，标题和操作在矮窗按需进入同一滚动区。移动写信工具条每行至少 44，附件按钮有数量，保存状态给出时间或可执行的故障原因。

### 失败与权限

| 类型 | 给用户的反馈与恢复 | 回归约束 |
| --- | --- | --- |
| 无缓存加载 / 后台刷新 | 先显示结构，已有内容原位保留并标明刷新中。失败说明范围、上次内容和重试 | [latest-request](src/lib/client/latest-request.ts) 和缓存按请求/身份隔离。切换后迟到响应不得串页 |
| 401、Access 登录跳转、离线、403、5xx | [api.ts](src/lib/client/api.ts) 与 auth-session 区分认证和网络。过期暂停写操作，保留当前编辑，另页登录并手动核对；普通失败显示可理解原因和详情 ID | 仅已有恢复读取可在过期时放行。登出和换身份清理敏感状态。不得重放未决写操作 |
| 设置及资源写入 | 明确启用对象与影响。未知结果先重新读取，再决定是否重试。错误示例为“无法确认是否已保存。请先核对草稿。” | 保留个人资料字段合并、导航保护、删除预览、隔离释放核对、权限逐项选择。AI、Telegram、MCP 不因展开、预览或换主题而新增授权、外发或自动生成 |
| 调试和证据 | 仅合成数据；普通成功不展示 Cookie、D1、框架内部信息。敏感详情仅在可信边界内显示 | [workspace-sync](src/lib/client/workspace-sync.ts) 只传已有变更信号。禁止把正文、地址、密钥、授权码和附件写入新增持久化、遥测、日志、截图或 PR |

请求核对从 [工作区 API](src/routes/api/workspace) 和 [会话校验](src/lib/server/workspace-api.ts) 两端进行。列表、metrics、labels、正文、附件和 delivery 按身份读取；attention/summary 当前使用 POST，不能仅按 HTTP 动词推断业务效果。flags、mailbox/mutate、mailbox/categories、labels、trash、drafts、drafts 下的附件和 [send](src/routes/api/send) 各自有写入语义。配置入口分别核对 profile、mail-identities、cloudflare-usage、notifications/telegram、blocked-senders、quarantine、ai/settings 与 integrations/mcp。不得为展示预览触发测试、同步、重试、授权、释放或删除。

## 6　概念与实测的差异

概念图仅表达层级和节奏，合成内容不代表真实账号。图片中的字样、图标与业务状态冲突时，以现有合法资产、双语文案、真实权限和以上契约为准。

| 画面简报 | 对照结果及下一轮修正 |
| --- | --- |
| concept-desktop · 浅色 1440×900，左侧火焰字标、写邮件与文件夹，中间九行工作室往来，右侧打开《周五的展览清单》，一个 PDF 和回复动作 | 相比 desktop-split，筛选和分类更紧凑，正文先于可选功能。实施恢复仓库 BrandMark、计数、行复选、布局切换、已读状态和 AI 入口。样图的“未读”筛选、蓝点和标签颜色只作示意，不增加颜色字段 |
| concept-mobile · 两个 390×844 独立视图，浅色阅读与深色写信，正文、文件、AI 披露、回复工具及保存状态 | 相比 mobile-reader，少一行重复动作。相比 mobile-dark-recheck，抄送入口与收件人同排。保留回复全部、真实身份、可展开地址、必填、HTML 和上传失败详情。样图“新邮件”和回复主题需按真实模式统一，不能从图推断已保存或可发送 |

## 7　评审、预算与分批验收

### 基线与复测方法

Browser 插件未提供。使用 Playwright 1.64.1、系统 Chromium 156、Node 24.22.3、Bun 1.4.4、cf 1.0.0-rc.1。仓库 [Playwright 配置](playwright.config.ts) 的默认启动会执行本地迁移，本次只复用浏览器项目和用例，指向独立夹具 Worker。用 `/` 登录后无布局偏好、1440×900、zh-CN、浅色、无网络/CPU 降速、拦截外部请求且禁用浏览器 HTTP 缓存，连续导航五次。networkidle 后约 130 ms 采样，记录导航与资源条目、LCP 和无近期输入的布局偏移总和。以下是实验室快照，不能代表真实用户分位数。

| 指标 | 本次基线 | 每批同机同输入预算 |
| --- | --- | --- |
| 入口请求 | 33 项含文档。API 为 labels、attention/summary、readiness 共 3 次 | ≤33 项、≤3 次同类 API。无额外外域请求、轮询或预取写入 |
| 入口 JS / CSS | 21 / 7 个，解码 666,937 / 92,038 B。总 transferSize 825,396 B | 解码各 ≤700,284 / 96,640 B，总传输 ≤866,666 B。写信和管理继续懒加载 |
| 首屏 | LCP 1000、824、608、716、992 ms，中位 824 ms。TTFB 中位 127 ms。五次观测布局偏移均 0 | 同机交错重跑基线/候选各 ≥5 次，LCP 中位增幅 ≤10%，布局偏移 ≤0.05。超预算先复测并定位资源 |
| 交互（待建对照） | 本轮未采集 INP、真实设备帧率或长列表尾延迟 | 每个关键动作至少 20 次，事件到首个可见反馈 p95 ≤100 ms；本地列表到缓存正文 p95 ≤200 ms。拖动连续采样 5 s，超过 50 ms 的主线程任务逐一解释 |

### 截图与回归矩阵

审计包按下列名称索引。JSON 记录 URL、标题、主题、焦点、几何和请求数，缩放单列记录。样本包含首屏提示和切换瞬间，后续需同时比稳定帧。不同状态不做像素差结论。

| 维度 | 已取样 | 后续必须补测 |
| --- | --- | --- |
| 宽屏 | desktop-list/split/compose/focus、dark-split、dark-html（HTML 邮件的文本视图）、safe-html、reader-overlay、standalone | 1280/1440/1920，浅深×紧凑/标准×列表/分栏，长主题、长地址、50+ 会话、深链、邮件错误 |
| 断点 | split-899/900/901/1024/1280，resize-* 保留写信窗，coarse-* 1024×768，tablet-* 768×1024 深色 | 639/640/641、767/768、899/900/901、1199/1200、折叠及拖宽、鼠标/触控切换、横竖屏、分屏 |
| 手机与缩放 | narrow-* 320×720、mobile-* 390×844、phone-en-* 英文深色、mobile-short-compose、zoom-200/400、short-focus、text200-list/reader（根字号模拟） | 真机软键盘、刘海、200% 文字与自定字距、强制色、减少动态、RTL 邮件内容、读屏与输入法 |
| 功能和反馈 | login、schema-unavailable、account、about、display、notifications、help、bulk、label-dialog、compose-r/a/f、search-empty、loading、error、sent/drafts/archive/starred/trash | 模拟登录失效、409 草稿冲突、上传失败、网络中断、一次点击多次触发、跨标签并发、撤销过期、永久删除确认、身份混选拒绝 |
| 配置 | settings-* 七页签及 domains、addresses，mcp 不可用页 | local 和 Access 模拟、授权拒绝/过期、空/满配置、脏状态导航、权限不足和未知写入。禁止真实绑定、真实投递和外部供应商 |

本次 5 个 axe 样本（桌面列表、分栏、深色 HTML 邮件文本视图、写信、手机列表）未报告自动违规，存在需人工检查项，尤其是颜色和 ARIA。网络错误用例有预期的 503，安全 HTML 框有浏览器拦截脚本提示，未观察到页面异常或外域请求。自动检查无法证明 WCAG 合规或读屏体验。

### 分批交付清单

以 [研发工作流](docs/WORKFLOW.md) 为准。每批从已核验 main 建独立候选，保留回退点，按实际最高风险定级。不要把视觉确认代替代码、安全或正式环境验收。

- [x] 0 · 盘点、测量、规范与概念草案。仅更新本文，无产品操作或 Wiki 变更。
- [ ] 0R · 独立复核清单、默认布局、读写语义、隐私边界、参数与样图偏差。记录结论后才进入实现。
- [ ] 1 · 共享颜色、排版、焦点、命中区、表单、叠层与反馈。先验证 320×223 不可达问题。避免同时改业务控制器。
- [ ] 2 · 侧栏/抽屉、布局、分隔条、列表、搜索、选择、分类和标签。验证键盘、范围、深链、分页和历史，保留列表默认。
- [ ] 3 · 阅读、专注与独立页、附件、回执、AI 和隔离信息。证明无多余已读写入、无远图泄露、无权限扩张。
- [ ] 4 · 写信、回复与转发。覆盖身份失效、复制/覆盖冲突、并发保存、附件取消、IME 和发送幂等。用 mock 断言写请求数量。
- [ ] 5 · 设置、身份管理、登录、Access 异常、MCP 授权、通知和空态。逐项核对中英文、关闭返回、权限和错误恢复。
- [ ] 6 · 按矩阵统一复测和微调。保留 `bun run check`、`test:unit`、`test:integration`、`test:remaining`、构建及相关声明检查；执行 [浏览器用例](tests/e2e) 的 Chromium、WebKit、Firefox 和 a11y 组，另做真实读屏与键盘走查。未运行的项目单列。

证据按 base/head/tree、工具版本、夹具、设备、语言、主题、输入方式、操作步骤、预期/实际、前后截图和未覆盖项记录。每个交互核对可见反馈、焦点去向、可访问名称、请求次数和失败后的数据状态。后续运行时 PR 同步实际受影响的中英文 Wiki，按风险独立复核，PRE、生产、迁移和真实投递另行授权。
