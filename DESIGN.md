# FlareMail 设计系统

> 状态：FlareMail 重构的权威设计规范
>
> 初版调研：2026-08-13 · 设置与阅读工具栏复核：2026-11-30
>
> 产品：FlareMail——部署在 Cloudflare Workers 上的邮件工作台
>
> 视觉参考：当前 Cloudflare Dashboard 的产品设计语言；只做适配与借鉴，不做复制

## 1. 文档目的

本文件定义 FlareMail 的视觉系统、交互模型、响应式行为、可访问性基线和组件规则。

目标是形成一个成熟、任务导向、信息密度适中且可长期维护的产品界面，并体现现代 Cloudflare Dashboard 的关键特征：

- 导航与当前上下文清楚；
- 紧凑但不拥挤；
- 主要用背景、边框和间距建立层级；
- 组件和状态语义一致；
- 键盘与屏幕阅读器操作完整；
- 浅色、深色和跟随系统主题完整；
- 桌面、平板、手机上的邮件工作流都可用。

FlareMail 必须保持独立产品身份。不得复制 Cloudflare 源代码、专有字体、图标、Logo、插画或完整页面构图；不得让用户误认为 FlareMail 是 Cloudflare 官方产品。Cloudflare 只作为产品设计参考。

## 2. 设计原则

### 2.1 任务导向导航

导航按用户要完成的任务组织，不按底层实现和供应商名称组织。

主导航：

- 收件箱
- 星标邮件
- 草稿箱
- 已发送
- 归档
- 垃圾箱
- 域名
- 邮箱地址
- 设置

Cloudflare Email Routing、D1、R2、Resend 等技术信息应放在状态详情、诊断或设置页面中，不应成为主信息架构。

### 2.2 紧凑，但不局促

使用后台产品的紧凑节奏，而不是营销站或杂志排版。

- 常规应用文本使用 14 px。
- 元数据和次级标签使用 12 px。
- 邮件列表行高：桌面标准模式约 88 px，手机约 76 px；紧凑模式约 60 px。
- 用间距分组，但不要把每个区域都包成大卡片。
- 禁止超大标题、空旷 Hero 区和编辑杂志式布局。

### 2.3 先边框，后阴影

默认层级按以下顺序建立：

1. 背景差异；
2. 1 px 边框；
3. 间距；
4. 字体层级；
5. 状态色。

阴影只用于 Dialog、Popover、Menu 等真正悬浮的覆盖层。普通页面区域不得依赖阴影分隔。

### 2.4 语义色，而非装饰色

颜色用于表达状态和操作。

- 蓝色：主要交互、CTA、链接、焦点。
- 橙色：FlareMail 品牌强调、活动提示或选中强调。
- 绿色：成功、已送达。
- 琥珀色：警告、延迟、排队。
- 红色：破坏操作、错误、退信、发送失败。
- 中性灰：结构和默认非激活状态。

亮橙色与白色正文对比不足，不得使用“亮橙底 + 白色小字”。亮橙底使用深色文字；需要白字时使用更深的橙色 token。

### 2.5 通过基础组件保持一致

Button、Field、Badge、Menu、Table、Dialog、Banner 等通用控件必须由共享 UI primitives 实现，不允许在不同邮件组件里分别手写同类控件。邮件分类选项卡统一使用 `InboxCategoryTabs`。

### 2.6 可访问性是发布条件

目标为 WCAG 2.1 AA。

以下核心流程必须可用键盘和屏幕阅读器完成：

- 登录；
- 文件夹导航；
- 邮件列表导航；
- 打开邮件；
- 已读/未读与星标；
- 写信、回复、转发、保存草稿、发送、关闭；
- 编辑资料和设置；
- 重试失败投递；
- 下载附件或原始邮件。

## 3. 品牌和素材规则

- 产品名：`FlareMail`。
- 使用自定义 FlareMail 字标或本地绘制的 `FM` / 火焰信封标记。
- 禁止使用 Cloudflare Logo、云形标记、专有字体、专有图标或复制的插画。
- 禁止把 “Cloudflare” 放入 FlareMail 产品名称。
- 可以事实性展示“Powered by Cloudflare Workers”或“运行于 Cloudflare Workers”。
- 可以用纯文本 Badge 展示 `Cloudflare Email Routing`、`D1`、`R2`、`Resend`，但这些供应商标识不得压过 FlareMail 自身品牌。

## 4. 信息架构

### 4.1 桌面应用壳层

视口宽度 `>= 901px`：

- 桌面全局顶部栏：64 px；工作区高度须扣除同一尺寸 token，避免页尾溢出。
- 主侧边栏：展开 232 px，用户可折叠为 64 px 图标栏。
- 邮件列表栏：默认 440 px，可通过拖拽或键盘方向键调整到 280–480 px；已保存的个人宽度不随默认值更新而改变。
- 邮件详情栏：占据剩余空间，实用最小宽度约 360 px；分栏由详情正文承担唯一纵向滚动。
- 应用占满视口，但各栏独立滚动。不得通过全局 `overflow: hidden` 破坏手机、缩放或小窗口滚动。

推荐层级：

```text
应用壳层
├── 全局顶部栏
│   ├── FlareMail 标识
│   ├── 工作区/账号上下文
│   ├── 全局搜索或命令入口
│   ├── 服务状态
│   └── 主题/个人菜单
├── 侧边栏
│   ├── 写邮件
│   ├── 邮件
│   │   ├── 收件箱
│   │   ├── 草稿箱
│   │   ├── 已发送
│   │   ├── 归档
│   │   └── 垃圾箱
│   ├── 域名
│   ├── 邮箱地址
│   └── 设置
└── 主工作区
    ├── 文件夹标题与筛选
    ├── 邮件/线程列表
    └── 邮件详情
```

### 4.2 平板

视口宽度 `768–900px`：

- 侧边栏折叠为窄图标栏，或使用 Drawer。
- 邮件列表和详情采用两级流程。
- 打开邮件时可以替换列表，但必须提供明显的返回操作。
- 写信使用大尺寸 Dialog 或右侧 Sheet。

### 4.3 手机

视口宽度 `< 768px`：

- 同一时刻只展示一个主工作面板。
- 使用紧凑 App Bar，包含文件夹标题、导航入口、搜索和溢出操作。
- 邮件详情采用可返回的 drill-in 页面。
- 写信使用全屏或近全屏界面。
- 短视口下写信标题与操作栏保持可见，正文和附件在中间区域独立滚动；附件名称、大小与操作按可用宽度成组排列，不让单个图标孤立换行。进入写信时清除旧的非持久、无操作的普通提示，草稿、回复与转发不再叠加重复的模式提示，以标题和内联保存状态提供上下文；保留警告、错误和可撤销操作。
- 触控目标至少 44 × 44 CSS px。
- 禁止页面横向滚动。
- 必要操作不能只依赖 hover 才显示。

### 4.4 阅读空间状态

- 侧栏折叠、列表宽度和标准/紧凑显示密度保存在当前浏览器的版本化 `localStorage`；损坏或不可用时回退到安全默认值。偏好写入完成后，其他同源窗口只接收状态变化信号，不接收正文、地址或凭据。
- 列表与详情之间的 splitter 具有 `separator` 语义、`aria-valuemin/max/now`，支持鼠标拖拽、左右方向键、Home/End 和 Enter 恢复 440 px 默认值。列表偏好保持 280–480 px；详情区保留至少 360 px 和 splitter 空间，窄视口下 splitter 隐藏并进入单面板 drill-in。
- “专注阅读”使用接近全屏的 dialog，锁定背景焦点、支持 `Escape` 关闭并恢复触发控件焦点；详情头提供唯一可见的主题和关闭按钮，正文继续由详情区域独立滚动。
- 独立阅读地址为 `/messages/[id]`。服务端只按当前 session 查询邮件元数据，正文和附件仍通过现有 owner-scoped API 读取；页面响应使用 `private, no-store`，返回工作台时只保留 folder、message、q 和受支持的 filter 参数。
- 语言优先级为显式 locale cookie、跟随浏览器的 locale cookie、`localStorage` 和 `Accept-Language`，最后回退到简体中文；切换器也可选择跟随浏览器，用户内容（主题、地址、正文和附件文件名）不翻译。
- 域名、邮箱地址和设置是三个独立的导航状态。前两者使用 `folder=settings&view=domains|addresses` 深链，不改变现有邮箱文件夹契约；Domains 和 Email addresses 首屏以紧凑、语义化资源表格为主，标题栏提供明确的新增按钮，新增和编辑均按需打开共享 Dialog。域名行显示域名、未删除地址数（包含已停用地址）、启用状态和简短收发状态；地址数量链接进入真正按 `domain` 筛选的地址列表。地址行显示地址、所属域名、独立的生命周期状态和收发状态；删除地址通过现有 delete-preview 安全预检。检查时间、供应商结果、catch-all、路由冲突和排障详情进入诊断 Dialog，不在首屏大面积展开。Refresh 只读取已保存资源；“同步 Cloudflare 配置”是明确的次级操作，用户选择后才调用发现接口并说明可能写入本地身份元数据。若地址已写入 D1 但收信规则配置失败，表格和结果提示必须显示待处理状态并阻止用户误以为应重复创建。汇总只依据现有路由、健康观察和发送门禁，检查过期或不可查询时显示“需重新检查”，不得暗示真实邮件已投递。弹窗关闭、脏表单、菜单焦点、请求竞态和失败恢复遵循 `docs/specs/mail-resource-management.md`。
- 设置页保留连续表单，避免分区切换卸载未保存的资料或通知编辑；分区锚点可用键盘访问，并在滚动时保持可见。手机设置页由主工作区内部滚动，顶栏不随内容离开视口；保存操作固定在表单可视底部，临时通知不得覆盖它。锚点滚动必须为分区标题预留导航高度，且不产生页面级横向溢出。
- 星标邮件使用 `folder=starred` 独立深链和服务端分页，不等同于当前文件夹的 `filter=starred`。它合并 Owner 范围内未删除的收件、归档、已发送和草稿，保留域名/地址筛选、搜索与游标绑定。星标和标签视图可勾选当前页的多封邮件；批量标签添加/移除仅针对明确选中的 Owner 邮件，允许草稿且不扩展会话。已读/未读、星标/取消星标、移入垃圾箱可作用于明确选中的非草稿邮件；归档/移回收件箱只适用于全为收件的选择。服务端仍复核 Owner、地址范围和星标或标签成员关系；混入草稿时只保留批量标签操作，不得静默跳过草稿或扩大到整个会话。

## 5. 布局与间距 Token

使用 4 px 基础网格。

```css
--space-0: 0;
--space-1: 0.25rem;  /* 4 */
--space-2: 0.5rem;   /* 8 */
--space-3: 0.75rem;  /* 12 */
--space-4: 1rem;     /* 16 */
--space-5: 1.25rem;  /* 20 */
--space-6: 1.5rem;   /* 24 */
--space-8: 2rem;     /* 32 */
--space-10: 2.5rem;  /* 40 */
```

推荐控件高度：

- compact button/input：28–30 px；
- default button/input：32–36 px；
- prominent action：36–40 px；
- 手机控件：实际触控区域至少 44 px。

圆角：

```css
--radius-sm: 4px;
--radius-md: 6px;
--radius-lg: 8px;
--radius-xl: 12px; /* 只用于 Dialog 和大型覆盖层 */
--radius-pill: 999px;
```

禁止把所有容器做成胶囊或大圆角。

## 6. 色彩系统

以下是受 Cloudflare Dashboard 行为启发的 FlareMail 语义 token，不声称是 Cloudflare 内部 token。

### 6.1 浅色主题

```css
--fm-canvas: #f7f7f8;
--fm-surface: #ffffff;
--fm-surface-subtle: #f1f3f5;
--fm-surface-hover: #eceff3;
--fm-surface-selected: #eaf2ff;

--fm-border: #d9dde3;
--fm-border-strong: #b7bec8;

--fm-text: #1d1d1f;
--fm-text-secondary: #4f5965;
--fm-text-muted: #5d6978;
--fm-text-inverse: #ffffff;

--fm-primary: #0055dc;
--fm-primary-hover: #003ea8;
--fm-primary-soft: #e5efff;

--fm-brand-orange: #f48120;
--fm-brand-orange-strong: #b54300;
--fm-brand-orange-soft: #fff0e2;

--fm-success: #0b7a53;
--fm-success-soft: #e5f5ee;
--fm-warning: #a15c00;
--fm-warning-soft: #fff2d9;
--fm-danger: #b42318;
--fm-danger-soft: #fdecea;
--fm-info: #0055dc;
--fm-info-soft: #e5efff;

--fm-focus: #0a65cc;
--fm-overlay: rgb(15 23 42 / 0.40);
```

### 6.2 深色主题

```css
--fm-canvas: #1d1d1d;
--fm-surface: #252525;
--fm-surface-subtle: #2d2d2d;
--fm-surface-hover: #363636;
--fm-surface-selected: #17345f;

--fm-border: #444444;
--fm-border-strong: #5d5d5d;

--fm-text: #f4f4f5;
--fm-text-secondary: #d4d4d8;
--fm-text-muted: #a1a1aa;
--fm-text-inverse: #111827;

--fm-primary: #7ab5ff;
--fm-primary-hover: #a3c9ff;
--fm-primary-soft: #183a66;

--fm-brand-orange: #ff9a45;
--fm-brand-orange-strong: #f48120;
--fm-brand-orange-soft: #4a2a13;

--fm-success: #58c79b;
--fm-success-soft: #163d31;
--fm-warning: #f1b85b;
--fm-warning-soft: #493514;
--fm-danger: #ff8a80;
--fm-danger-soft: #4a2220;
--fm-info: #7ab5ff;
--fm-info-soft: #183a66;

--fm-focus: #8bc1ff;
--fm-overlay: rgb(0 0 0 / 0.64);
```

### 6.3 使用规则

- 浅色主按钮：蓝底白字。
- 深色主按钮：浅蓝底深色文字。
- 橙色用于 Logo、选中指示、细小状态强调或品牌点缀，不作为所有 CTA 的默认底色。
- 破坏性操作必须使用明确红色，并在可能丢失数据时提供确认机制。
- 状态不能只靠颜色表达，必须配图标、文字或两者。
- 所有文字/背景组合通过自动化对比度检查。

## 7. 字体排版

使用系统优先的无衬线字体，不使用 Cloudflare 专有字体。

```css
font-family:
  Inter,
  ui-sans-serif,
  system-ui,
  -apple-system,
  BlinkMacSystemFont,
  "Segoe UI",
  "PingFang SC",
  "Hiragino Sans GB",
  "Microsoft YaHei",
  sans-serif;
```

推荐字号：

- 页面标题：20–24 px，600；
- 分区标题：16–18 px，600；
- 常规 UI/正文：14 px，400；
- 列表重点标题：14 px，550–600；
- 元数据：12 px；
- 小 Badge：11–12 px，仅在必要时使用；
- 等宽字体只用于技术 ID、需要对齐的时间戳和诊断信息。

规则：

- 禁止衬线展示字体。
- 中文标签禁止使用大字距全大写风格。
- UI 行高约 1.4–1.6，邮件正文约 1.65–1.8。
- 列表元数据可谨慎截断，但打开邮件后的主题和关键错误必须可完整查看。

## 8. 图标

- 统一使用一套开源图标，优先 `lucide-svelte`，或实现少量本地图标组件。
- 默认 16 px；主导航 18–20 px。
- 描边宽度保持一致。
- 纯图标按钮必须有可访问名称和 Tooltip。
- `IconButton`、菜单触发器与服务状态入口统一使用共享 Tooltip；提示可由鼠标悬停或键盘焦点显示，Escape 关闭，菜单展开时隐藏，同一时刻至多显示一个提示。顶部工具栏的提示向下展开，列表行与写信底栏的提示向上展开，贴近视口左边缘的返回按钮向右展开；折叠侧栏的图标提示向右并使用视口定位，避免被可滚动标签区裁切，滚动时跟随仍可见的触发器或关闭已滚出区域的提示，展开侧栏的文字导航不重复显示提示。提示须在窄屏内校正位置，文字不得因图标按钮的宽度被压成竖排。
- 禁止复制 Cloudflare 专有图标。
- 禁止混用无关的填充、描边、Emoji 风格。

## 9. 核心 UI Primitives

在 `src/lib/components/ui/` 或等价目录创建共享基础组件。

按当前功能维护共享组件；没有调用方的预建组件不保留。通用选项卡、状态点或页码分页有实际复用需求时再实现；当前邮件分类使用 `InboxCategoryTabs`，状态使用 `StatusBadge`，邮件列表使用 cursor loading。

当前组件与实现规则：

- `Button`
  - primary、secondary、ghost、danger；
  - compact/default；
  - loading/disabled。
- `IconButton`
- `Avatar`：28/32/36/40 px 尺寸和主色/中性色变体统一供账号、列表、线程与详情使用；附近已有姓名时头像是装饰内容，不重复读出首字母。
- `TextField`
- `TextArea`
- `Select`
- `Checkbox`
- `Switch`
- `Badge`
- `StatusBadge`
- `Banner` / `Alert`
- `Card` / `Panel`，谨慎使用
- `Table` 或结构化数据列表
- `EmptyState`
- `Skeleton`
- `Dialog`
- `Drawer` / `Sheet`
- `DropdownMenu`
- `Tooltip`
- `Toast`
- `ConfirmDialog`
- cursor loading
- `CommandPalette` 或快捷键帮助面板（如实现）

组件要求：

- variant 样式只有一个来源；
- 完整键盘支持；
- 可见 focus；
- 正确 disabled 语义；
- loading 时控件宽度不应突然变化；
- 异步成功/失败按需要使用 `aria-live`；
- feature 组件不得重复粘贴同类控件的大段 Tailwind class。

## 10. 应用组件

建议组件结构：

```text
src/lib/components/
├── ui/
├── shell/
│   ├── AppTopbar.svelte
│   ├── AppSidebar.svelte
│   ├── MobileNavigation.svelte
│   └── ServiceStatusMenu.svelte
└── mail/
    ├── FolderHeader.svelte
    ├── MailSearchBar.svelte
    ├── MailFilterBar.svelte
    ├── MessageList.svelte
    ├── MessageListItem.svelte
    ├── MessageDetail.svelte
    ├── MessageHeader.svelte
    ├── MessageBody.svelte
    ├── AttachmentList.svelte
    ├── DeliveryTimeline.svelte
    ├── ComposeDialog.svelte
    └── EmptyMailbox.svelte
```

名称可以调整，但职责必须拆分清楚。

## 11. 邮件工作区行为

### 11.1 文件夹标题区

每个文件夹视图应包含：

- 标题与数量；
- 搜索；
- 相关筛选；
- 刷新；
- 可选排序；
- 必要时显示简洁的服务/错误 Banner。

主标题栏不得长期铺满 D1、R2 等技术状态 Chip。详细 provider health 放入状态菜单或设置/诊断。

### 11.2 邮件/线程列表

每行展示：

- 未读状态；
- 发件人或收件人；
- 主题；
- 简短预览；
- 时间；
- 星标；
- 线程数量（大于 1 时）；
- 已发送邮件的投递状态。

规则：

- 整行可选中。
- 次级操作可用键盘访问，且不能误触发行选择。
- 选中状态使用浅蓝背景和窄橙色或蓝色指示条。
- 未读使用字重和标记，不只把文字变蓝。
- 桌面可在 hover 时显示次级操作，但触屏必须能发现和使用。
- 加载使用 Skeleton row。
- 完成空、首次、错误、分页结束状态。

### 11.3 邮件详情

Header：

- 主题；
- 发件人/收件人及地址详情；
- 时间；
- 回复、转发、星标、已读/未读、删除、原文下载、更多操作；
- 已发送邮件显示投递状态/时间线。
- 阅读工具栏的左组为返回、显示格式、安全说明和显示选项；右组保留邮件操作。纯文字与安全 HTML 用同一套 16 px 描边图标、32 px 桌面按钮和 44 px 触控区。选中态用主色浅背景和 `aria-pressed`，两个图标均有 Tooltip。开启远程图片时，HTML 图标保有选中态并使用可感知的警告提示。
- 屏蔽发件人放入右侧更多菜单的危险操作区。确认对话框呈现地址和新邮件隔离规则，完成后保留阅读上下文；历史邮件和后续入站行为见[设置与阅读 Spec](docs/specs/settings-reader-provider-routing.md)。

正文：

- plain text 是默认安全视图。
- 不可信 HTML 禁止直接插入应用 DOM。
- 如提供 HTML 视图，使用禁用脚本、默认阻止远程内容的 sandbox iframe。
- 保持空白和合适阅读行宽。
- 正文使用 `clamp(18rem, 68dvh, 56rem)` 的 HTML 最小阅读高度和约 78–86ch 的文本行宽，避免固定 `62vh/28rem` 把内容空间锁死。
- 详情可以通过专注阅读 dialog 或 `/messages/[id]` 独立地址打开；两者都必须保留同一套安全 HTML、附件、投递和 owner isolation 契约。
- 外链安全打开，使用 `noopener noreferrer`。
- 若支持远程图片，必须由用户显式加载。

附件：

- 文件名、类型、可读大小；
- 阅读页按整行排列附件卡片，利用详情栏宽度容纳较长文件名；窄屏继续保持单列。
- 明确下载按钮；
- inline image 不默认信任；
- 完成 loading 和 failure 状态。

### 11.4 写信

桌面：

- 非模态浮动写信窗口，背景邮箱可继续操作；显式拖动手柄与左上角缩放手柄均支持鼠标和方向键，Home 恢复默认位置或尺寸；
- 默认宽度约 760 px，可最小化为标题栏，也可最大化到视口安全边距内；最小化不销毁草稿状态；
- 拖动或浏览器窗口缩小时，窗口始终限制在可见视口内；480×360 px 是空间充足时的最小尺寸，矮窗口下须让位给可见的标题栏与发送底栏，正文区域独立滚动；
- 清楚的 To、Cc/Bcc、Subject、Body；
- sticky footer：保存草稿、自动保存状态、取消、发送。
- sticky footer 同时提供带名称提示的附件与 HTML 选项图标；高级 HTML 源码默认收起，有现存 HTML 的草稿自动展开。

手机：

- 全屏写信；
- sticky header/footer；
- 兼容 safe area。
- 标题居中，左侧关闭；标题下方给出简短的草稿状态，完整自动保存信息仍由底栏的 live region 提供；
- 发件地址、收件人、抄送/密送和主题采用分隔行，正文为开放编辑面；正常正文聚焦时使用左侧细焦点线而非包围整块正文的边框，校验错误仍保留错误提示；手机上不显示 textarea 缩放柄。多发件身份选择和不可用原因不得为了贴近概念稿而隐藏；
- 未展开时抄送/密送使用一个入口，底栏将附件、HTML 选项及保存状态置于操作按钮上方，取消、保存草稿、发送保持同一行且不越过安全区。
- 高级 HTML 和附件管理随正文滚动，避免占据首屏；点击底栏 HTML 入口时将选项标题滚入写信窗口的可视区域。
- 附件按钮的就绪数量徽标须显示在当前断点真正可见的按钮旁；对应的屏幕阅读器状态区域始终存在，数量变化时更新文字，不能只更新隐藏的另一套底栏。

行为：

- 用户短暂停止输入后自动保存；
- 显示未保存、保存中、已保存、失败；
- 关闭 dirty draft 时给出安全选择；
- Send 只在无效或提交中禁用；
- 校验靠近字段显示；
- 可提供带修饰键的发送快捷键，但必须明确且有文档；
- 写信窗口是非模态 dialog，不锁住背景焦点；最小化后焦点转移到还原按钮，关闭后恢复触发按钮焦点。真正的确认 Dialog 仍 trap focus。

### 11.5 邮件能力交互契约

地址与写信：

- To、CC、BCC 使用同一地址 chip 组件；显示名中的空格必须保留，逗号、分号、换行和粘贴多地址负责提交 chip。移除图标复用 `IconButton`，保留字段及完整邮箱的可访问名称、Tooltip 与手机触控目标。
- To 的补全只从本次浏览器会话已加载邮件中提取最近联系人，排除自己的受管地址，不存入浏览器持久存储；建议支持上下方向键、Enter 和 Escape，并保留手动输入任意合法地址的能力。
- chip 必须支持键盘添加、移除、逐地址错误和去重；BCC 只在写信与明确允许的技术视图显示。
- 草稿附件同时属于内容和乐观并发状态。上传中、失败、重试、取消、删除与重命名都必须可见；关闭或刷新后不得伪装为已完成。
- Command Palette 尚未实现时，顶栏文案只能承诺搜索；实现后必须覆盖导航、写信、邮件动作、主题、刷新和诊断，并采用完整键盘与 ARIA combobox/dialog 语义。

阅读与附件：

- HTML reader 只消费服务端 allowlist 净化结果，并放入无 `allow-scripts`/`allow-same-origin` 的 sandbox iframe；纯文本始终是默认回退。
- 远程图片默认阻止，只允许单封、可撤销的 HTTPS 授权；CID 图片走当前邮件的 owner-scoped capability route，不依赖 iframe Cookie。
- 附件下载始终执行 ownership、size consistency、`no-store`、`nosniff` 和安全 disposition。未来预览必须按类型隔离；SVG、Office、压缩包与未知二进制不得内联执行。
- “下载全部”必须使用经验证的客户端或流式 ZIP 策略，不能把全部大附件一次读入 Worker 内存。

反馈与可恢复动作：

- Toast 使用 `info`、`success`、`warning`、`error` tone，支持 action、timeout、persistent、request ID 和 ARIA live；每条通知按严重程度使用 `status` 或 `alert`，承载它们的普通容器不添加无效的可访问名称。持久错误还必须在页面上下文提供恢复入口。
- 移入垃圾箱、恢复、归档和标签操作若采用乐观更新，必须精确回滚；短期撤销不得替代服务端幂等与 ownership preflight。跨文件夹批量标签先完成 Owner 校验与原子写入，前端在服务端确认后刷新。
- 标签只改变映射，不删除邮件；Snooze 只改变可见时间并必须跨重启持久，恢复动作需由 Queue/Cron 或等价可靠调度驱动。

### 11.6 投递时间线

已发送邮件提供紧凑、可展开的时间线：

- queued；
- submitted/accepted by Resend；
- sent；
- delivered；
- delayed；
- bounced；
- failed；
- complained；
- suppressed；
- 在开启 tracking 时显示 opened/clicked。

API 受理不能显示为“已送达”。在 webhook 确认之前使用“已提交至 Resend”等准确文案。

## 12. 登录与设置

### 12.1 登录

- 中性 canvas 上的简洁居中面板。
- FlareMail 标识、邮箱、密码、提交。
- 生产环境无硬编码 demo 凭据。
- 登录页不公开 D1/R2/secret 详细诊断。
- 用户看到通用认证错误，具体原因只进入安全日志。
- 正确设置 autocomplete，兼容密码管理器。

### 12.2 设置

设置使用七个独立标签，保留 URL 深链接和键盘导航。桌面与手机共享内容层级，手机允许标签导航独立滚动，并保持当前标签可见。内容从标题和动作开始，标题用 22–24 px 半粗字；内容列最大约 960 px，桌面边距 24–32 px，手机 16 px。标签的激活状态用主色文字与下边线，页面主要采用中性 canvas、语义表面和 1 px 边框。

- 每个有可提交设置的标签在内容标题右侧显示该页主保存按钮。窄屏保留清楚的标题与操作对齐，并允许换行。独立的复制、撤销、释放和其他列表操作放在相关行或区块。对话框的提交和取消放在对话框操作区。
- 多主题面板使用共享折叠样式。折叠标题是整行可操作的按钮或原生 disclosure，带方向一致的 chevron、明确焦点和可见展开状态。默认打开第一项，其余按主题在需要时展开。避免在可折叠标题内部嵌套按钮。折叠保留字段和已加载数据；错误需露出可定位入口。返回隔离列表时恢复对应区块和页码。
- 折叠区使用 6 px 圆角、1 px 中性边框和开放的内层布局，区块之间 8–12 px。标题 14 px 半粗体，正文 14 px，次要说明 12–13 px。桌面区块横向内边距 16–20 px，触控目标至少 44 px；多列字段在窄屏变成单列。常规页面在两个主题下使用同一套语义 token。
- 数据列表使用紧凑表头和行分隔线。Provider 名称、模型、状态和默认角色各有稳定位置，行操作右对齐。窄屏允许一行拆成多行，并保留字段语义、可访问名称和操作。编辑弹窗使用共享 Dialog，约 520 px 宽，受视口限制，保留 Escape、焦点圈定和关闭后恢复焦点。已保存密钥以说明文本表示，输入框为空。
- 个人资料含显示身份、签名和额外资料；通知、Telegram、黑名单、AI、集成、诊断的主题见[设置与阅读 Spec](docs/specs/settings-reader-provider-routing.md)。集成依次显示 FlareMail MCP Server、Authorized clients、Tool activity、Connect ChatGPT，只预先展开首项。
- 个人资料和通知分别保存本标签字段，切换标签保留草稿。会话刷新可同步未编辑字段；保存成功后采用服务端规范化结果。语言和主题由全局显示偏好和手机导航抽屉控制。标签 URL 与分页行为见[列表分页与设置标签 Spec](docs/specs/list-pagination-and-settings-tabs.md)。
- 诊断的敏感配置使用状态和安全 ID 表示。设置采用 FlareMail 现有字标、字体和主色，折叠、表格和浮层的层级借鉴 Cloudflare 公开的组件系统。[Kumo 组件库](https://github.com/cloudflare/kumo) · [Cloudflare 产品界面设计](https://blog.cloudflare.com/new-application-security-experience/) · [Cloudflare 无障碍工程](https://blog.cloudflare.com/project-a11y/)

## 13. 主题

- 支持 `light`、`dark`、`system`。
- 首次默认跟随系统。
- 浏览器存储可用时持久化用户显式选择；存储受限时，当前标签页的主题和选择器仍保持同步。
- system 模式下响应系统主题实时变化。
- 在首屏绘制前应用主题，避免闪烁。
- 所有 primitive 和状态都必须支持两个主题。
- 禁止简单反色实现深色模式。
- 深色 canvas 使用 off-black，而不是纯黑。

## 14. 交互与动效

- 常规过渡 120–180 ms。
- 只在帮助理解状态时使用 opacity、color 和轻微 transform。
- 禁止弹簧感、视差、玻璃拟态和装饰性页面转场。
- 尊重 `prefers-reduced-motion`。
- 列表动画不能导致选中项跳动。
- Toast 不能成为重要错误的唯一呈现位置。

## 15. 键盘行为

建议快捷键；在输入框/编辑器内默认禁用，除非明确设计：

- `/`：聚焦邮件搜索；
- `c`：写邮件；
- `g` 后 `i`：收件箱；
- `g` 后 `s`：已发送；
- `g` 后 `d`：草稿箱；
- `j` / `k`：下一条/上一条；
- `r`：回复当前邮件；
- `f`：转发当前邮件；
- `?`：快捷键帮助；
- `Escape`：关闭 Menu/Dialog，或按场景返回。

所有快捷键都有等价点击/触控操作。

## 16. 可访问性检查

- 使用 header、nav、main、complementary 等语义 landmark。
- 标题层级正确。
- 表单字段都有持久 Label。
- 纯图标按钮都有 accessible name。
- 键盘顺序与视觉顺序一致。
- sticky UI 不遮挡焦点。
- Dialog trap focus 并在关闭时恢复。
- Menu 使用正确 ARIA pattern。
- 多字段错误时提供可定位的错误摘要。
- 状态变化使用 `aria-live`，但避免过度播报。
- 颜色对比达到 WCAG 2.1 AA。
- 200% zoom 和窄视口可用。
- 屏幕阅读器能区分 unread、starred、selected、delivery state。
- 尊重 reduced motion。

## 17. 文案

- 默认 UI 语言：简体中文。
- 邮箱、RFC header、provider 名、技术 ID 保留规范写法。
- 使用明确动词：`写邮件`、`回复`、`转发`、`保存草稿`、`重试发送`。
- 能使用具体动词时，不使用模糊的 `确定`。
- 错误说明失败内容和下一步。
- 未收到 delivery webhook 前不得声称“已送达”。
- 日期按用户时区显示；hover/focus 或详情提供完整时间。

## 18. 明确禁止的模式

不得交付：

- 当前黑色竖向图标栏作为桌面主导航；
- serif/editorial 标题；
- paper-like 或杂志排版；
- 重阴影；
- 渐变或玻璃拟态；
- 过大的圆角卡片；
- 大量全大写；
- 极小、低对比元数据；
- 顶栏长期铺满装饰性状态 Chip；
- 一个页面组件承担全部应用状态和网络逻辑；
- raw HTML 邮件直接注入；
- essential action 只在 hover 出现；
- 仿冒 Cloudflare 品牌；
- 只实现浅色；
- 只实现桌面。

## 19. 实现要求

- 语义 token 集中在 `src/app.css` 或专门 token 文件。
- CSS variables 供 Tailwind utility 和组件使用。
- feature 组件不得散落重复的颜色字面量。
- 先构建 primitives，再构建应用组件。
- 对导航、深链接和浏览器历史有价值的状态应进入 URL。
- loading、empty、error、disabled、success 与主流程同批完成，不能留作未来工作。
- 非首屏写信编辑器按需加载：打开时提供可感知的加载状态，模块失败时保留工作区与既有草稿，提示刷新后重试；不能把失败模块的再次点击误称为可靠重试。
- 设置、域名和地址管理界面仅在首次进入对应区域时加载，保留 URL 深链接；模块加载时使用共享 Skeleton 表达页面结构，并向辅助技术提供状态文字，失败时保持导航可用并提示刷新后重试。
- 如能安全排除生产，可添加开发专用组件画廊/design-system route。
- 设计决策改变时同步更新 `DESIGN.md`。

## 20. 视觉验收清单

只有满足以下条件，视觉重构才算完成：

- 桌面形成清晰的浅色侧栏 + 列表 + 详情工作区；
- 平板和手机无横向滚动，流程可用；
- light/dark/system 在首屏前正确生效；
- Button、Field、Badge、Banner、Dialog、Menu 使用共享 primitives；邮件分类使用 `InboxCategoryTabs`；
- 所有邮件状态有明确视觉处理；
- Sent 投递状态准确且可展开；
- Compose autosave 和错误可见；
- 键盘导航和 focus 完整；
- UI 不再像旧的 editorial/paper 概念；
- 能看出 Cloudflare 产品设计语言的启发，但 FlareMail 仍是独立、合法、可识别的产品。

## 21. 实施时重新核对的官方资料

只使用官方资料，并在实际编码时重新确认最新行为：

- Cloudflare SvelteKit on Workers 文档
- Cloudflare Email Service Workers API 文档
- Cloudflare D1 migrations 文档
- Cloudflare Dashboard 当前导航、KV UI、Observability UI、键盘快捷键和 Dark Mode 更新
- [Cloudflare Kumo 组件库](https://kumo-ui.com/)与[无障碍工程](https://blog.cloudflare.com/project-a11y/)
- Resend Send Email API 文档
- Resend idempotency key 文档
- Resend webhook 验签与事件类型文档
- Resend Message-ID/threading 文档

## 22. FlareMail 当前实现与目标组件映射

本节把规范中的职责映射到当前仓库，作为重构实施和审查的唯一路径索引。当前路径代表已有实现；目标路径代表应逐阶段落地的拆分。命名可按实现调整，但职责、边界和规范要求不得削弱。

### 22.1 应用壳层与导航

| 规范职责 | 当前路径 | 目标路径/改造边界 |
| --- | --- | --- |
| 页面入口与状态编排 | `src/routes/+page.svelte` | 保留路由入口；将网络、会话和工作区状态拆到服务端 load/API 与专门的 feature 状态模块，不让页面承担全部应用状态和网络逻辑 |
| 顶部栏、账号上下文、写信入口 | `src/lib/components/mail/WorkspaceHeader.svelte` | `src/lib/components/shell/AppTopbar.svelte`；技术状态进入 `ServiceStatusMenu.svelte`，不再常驻装饰性 Chip |
| 文件夹导航 | `src/lib/components/mail/MailSidebar.svelte` | `src/lib/components/shell/AppSidebar.svelte`；桌面宽度 224–248 px，移除黑色窄图标栏；平板使用 Drawer/折叠栏，手机使用 `MobileNavigation.svelte` |
| 移动端导航 | 当前缺失 | `src/lib/components/shell/MobileNavigation.svelte`，提供 App Bar、返回和所有触控可发现的必要操作 |
| 服务状态 | 当前散落在 `WorkspaceHeader.svelte`、`LoginView.svelte` | `src/lib/components/shell/ServiceStatusMenu.svelte`；只显示安全状态，不显示 secret 值 |
| 根布局/首屏主题 | `src/routes/+layout.svelte`、`src/app.html` | 在 `app.html` 首屏脚本应用 `light`/`dark`/`system`，`+layout.svelte` 提供语义 landmark 与全局状态 |

### 22.2 邮件工作区

| 规范职责 | 当前路径 | 目标路径/改造边界 |
| --- | --- | --- |
| 文件夹标题、数量、搜索、筛选、刷新 | `src/lib/components/mail/MessageListPane.svelte` 内部标题区 | `src/lib/components/mail/FolderHeader.svelte`、`MailSearchBar.svelte`、`MailFilterBar.svelte`；状态放 Banner/状态菜单 |
| 线程列表 | `src/lib/components/mail/MessageListPane.svelte` | `MessageList.svelte` + `MessageListItem.svelte`；桌面标准行高约 88 px、手机约 76 px、紧凑约 60 px，Skeleton/空/首次/错误/分页结束状态齐全 |
| 邮件详情编排 | `src/lib/components/mail/MessageDetailPane.svelte` | `MessageDetail.svelte` + `MessageHeader.svelte` + `MessageBody.svelte`；详情面板独立滚动，手机采用 drill-in 与返回 |
| 附件、HTML 与原始邮件 | `MessageDetail.svelte`、`MessageBody.svelte`、`AttachmentList.svelte`、`src/routes/api/workspace/messages/[id]/**` | 已实现 plain-text 默认、安全 HTML iframe、CID capability 与 ownership 下载；类型化预览和批量下载仍按 11.5 的隔离与内存边界实施 |
| 投递时间线 | `MessageDetailPane.svelte`、`src/routes/api/workspace/messages/[id]/delivery/+server.ts`、`src/lib/server/resend-webhook.ts` | `DeliveryTimeline.svelte`；展示 queued/submitted/sent/delivered/delayed/bounced/failed/complained/suppressed 及可选 opened/clicked，受理不得写成已送达 |
| 写信、回复、转发、自动保存 | `src/lib/components/mail/ComposeModal.svelte`、`src/routes/api/workspace/drafts/+server.ts`、`src/routes/+page.svelte` | `ComposeDialog.svelte`；桌面 Dialog/Sheet、手机全屏，sticky header/footer、dirty 关闭确认、autosave 状态与字段级错误 |
| 草稿空状态 | 当前由列表/页面条件分支提供 | `EmptyMailbox.svelte` 或对应 `EmptyState`；区分完成空、首次空、错误和分页结束 |

### 22.3 账户、设置和服务端边界

| 规范职责 | 当前路径 | 目标路径/改造边界 |
| --- | --- | --- |
| 登录 | `src/lib/components/mail/LoginView.svelte`、`src/routes/+page.server.ts`、`src/hooks.server.ts` | 使用无 demo 凭据的生产配置；登录面板保持中性 canvas，字段具备 autocomplete，错误对用户通用、细节只进安全日志 |
| 个人资料/设置 | `src/lib/components/mail/ProfilePane.svelte`、`src/routes/api/workspace/profile/+server.ts` | 七个标签；用共享标题与折叠区组织，编辑页保存置顶；Provider 列表使用单独对话框 |
| 会话、工作区和消息 API | `src/routes/api/workspace/**`、`src/lib/server/workspace.ts`、`workspace-api.ts` | 保持 API 与 UI 状态边界；可深链状态进入 URL；加载、错误、成功结果具备明确 aria-live/视觉呈现 |
| D1/R2/Email Routing/Resend 适配 | `src/lib/server/cloudflare.ts`、`cloudflare-email.ts`、`email.ts`、`inbound-email.ts`、`outbound.ts` | 平台逻辑留在 `src/lib/server/` 与 `worker/index.ts`；UI 只消费安全、语义化状态 |
| Worker 入口和邮件事件 | `worker/index.ts` | 继续统一承载 `fetch` 与 `email()`；不把供应商技术标识提升为主导航 |
| 数据定义与迁移 | `schema.sql`（当前基线） | 新增按阶段编号的 `migrations/*.sql`；每次 D1 结构变更同步 schema、服务端类型/API 与本地迁移验证 |

### 22.4 共享 primitives 与 token

| 规范职责 | 当前路径 | 目标路径/改造边界 |
| --- | --- | --- |
| 语义颜色、间距、圆角、字体、motion | `src/app.css`（当前含旧 `editorial-heading`、paper/阴影和全局 `overflow: hidden`） | `src/app.css` 或专门 token 文件集中声明本规范 `--fm-*`、space/radius/motion；移除旧 editorial/paper token 和破坏移动滚动的全局限制 |
| Button/IconButton/Field/Select | 当前各组件内 Tailwind class | `src/lib/components/ui/Button.svelte`、`IconButton.svelte`、`TextField.svelte`、`TextArea.svelte`、`Select.svelte` 等；variant 仅有一个来源，loading 不改变宽度 |
| 状态、导航和反馈 | 当前内联按钮、文字、Badge | `Badge.svelte`、`StatusBadge.svelte`、`Banner.svelte`、`Alert.svelte`、`Toast.svelte`、`EmptyState.svelte`、`Skeleton.svelte`；状态不可只靠颜色 |
| 叠加层与菜单 | `ComposeModal.svelte` 及内联控件 | `Dialog.svelte`、`Drawer.svelte`、`Sheet.svelte`、`DropdownMenu.svelte`、`Tooltip.svelte`、`ConfirmDialog.svelte`；实现 focus trap、关闭恢复焦点和正确 ARIA pattern |
| 结构化数据与切换 | 当前列表内联实现 | 结构化列表、`InboxCategoryTabs.svelte`、`Checkbox.svelte`、`Switch.svelte` 和 cursor loading |
| 图标 | 各组件内联 SVG | 统一 `lucide-svelte` 或少量本地图标组件；默认 16 px、导航 18–20 px，纯图标必须 accessible name + Tooltip |

## 23. 分阶段设计验证清单

每个阶段合并前必须完成适用项并保留命令/截图/浏览器结果作为证据；未验证项不得标记完成。

### 阶段 0：基线与安全

- [ ] `DESIGN.md`、`AGENTS.md` 和目标文档已审查，所有规范变更有对应实施路径。
- [ ] `src/app.css`、`src/routes/+layout.svelte`、`src/app.html` 的 token、滚动和主题现状已记录。
- [ ] 不提交真实 Cloudflare/Resend secret、生产 database_id、生产桶名或凭据。
- [ ] 不执行生产部署、不发送真实邮件；本地使用 mock/占位绑定完成验证。

### 阶段 1：tokens 与 primitives

- [ ] 4 px space、radius、控件高度和 `--fm-*` light/dark token 集中且无重复颜色字面量。
- [ ] Button、IconButton、Field、Badge、Banner、Dialog、Menu 等由共享 primitives 渲染；邮件分类使用 `InboxCategoryTabs`。
- [ ] variants、disabled/loading、focus、键盘操作、`aria-live` 和 reduced-motion 均有实现/测试证据。
- [ ] 文字/背景组合通过自动化 WCAG 2.1 AA 对比度检查。

### 阶段 2：桌面壳层与邮件工作区

- [x] `>=901px` 形成 64 px 顶栏、232 px 可折叠侧栏、280–480 px 可调列表和弹性详情区域。
- [x] 侧栏不再是黑色竖向图标栏；导航按收件箱、已发送、草稿箱、设置组织，并支持持久化折叠。
- [ ] 文件夹标题有搜索/筛选/刷新/必要 Banner；技术 provider health 不常驻标题。
- [ ] 列表包含未读、对端、主题、预览、时间、星标、线程数和已发送投递状态。
- [ ] 列表具备 Skeleton、完成空、首次空、错误和分页结束状态；次级操作不误触主选择。
- [x] 列表宽度支持鼠标拖拽、方向键、Home/End/Enter 调整，标准/紧凑密度和 locale preference 可在刷新后恢复；有效宽度会随详情区空间动态收敛。
- [x] 专注阅读 dialog 与 `/messages/[id]` 提供独立阅读入口，保持焦点管理、深链返回和 owner-scoped body loading。
- [x] 详情正文默认 plain text；HTML sandbox、CID/附件/原文 ownership、外链安全和远程图片显式加载规则均可验证。
- [ ] 已发送时间线准确区分 accepted/queued 与 delivered，并支持展开和失败重试。

### 阶段 3：写信、登录与设置

- [ ] Compose 桌面宽度约 760–900 px，字段、sticky footer、保存/发送/取消和 autosave 状态完整。
- [ ] dirty draft 关闭有安全选择；字段错误靠近字段；发送只在无效或提交中禁用。
- [ ] Dialog/Sheet trap focus，关闭后恢复触发按钮焦点；手机全屏且兼容 safe area。
- [ ] 登录无生产 demo 凭据、字段 autocomplete 正确、错误不泄露基础设施细节。
- [ ] 设置按六类任务分区；诊断仅显示安全状态和安全 ID。

### 阶段 4：主题、响应式和可访问性

- [ ] `light`、`dark`、`system` 首屏绘制前生效；显式选择持久化，system 跟随系统变化。
- [x] `768–900px` 使用折叠栏/Drawer 和明显返回；`<768px` 一次仅一个主面板并无横向滚动。
- [x] zh-CN/en 覆盖登录、导航、列表、详情、写信、设置、Telegram、toast、错误状态和辅助标签；日期、数字与计数按 locale 格式化，切换器支持显式语言与跟随浏览器。
- [ ] 手机所有触控目标至少 44 × 44 CSS px，必要操作不依赖 hover。
- [ ] landmark、标题层级、持久 Label、键盘顺序、ARIA pattern、错误摘要和 `aria-live` 均通过检查。
- [ ] 200% zoom、窄视口、屏幕阅读器能区分 unread/starred/selected/delivery state。
- [ ] `/ c g+i g+s g+d j k r f ? Escape` 均有点击/触控等价操作，并在输入框/编辑器内按规则禁用。

### 阶段 5：全量验收

- [ ] `bun run check` 通过。
- [ ] 涉及 Worker、D1、R2 或 Email Routing 时 `bun run build` 或 `bun run preview` 通过。
- [ ] 本地 mock/占位环境完成登录、导航、列表、打开邮件、读/未读、星标、写信、回复、转发、草稿、发送、重试和下载流程。
- [ ] 浏览器检查覆盖桌面、平板、手机及 light/dark/system；留存无横向滚动、focus 和关键状态截图/结果。
- [ ] 审查明确禁止项：无黑色窄栏主导航、serif/editorial、paper、重阴影、渐变、玻璃拟态、大圆角卡片、全大写、低对比元数据、供应商 Chip 泛滥、raw HTML 注入、hover-only action、仿冒 Cloudflare、仅浅色或仅桌面。
- [ ] 数据库迁移、API、UI、Worker 和文档版本一致；每个阶段有独立 Conventional Commit，未把无关工作树改动纳入提交。

## 24. 2026-09-17 阅读空间与壳层落地记录

本轮实现保持现有 FlareMail 的蓝色主色、浅色/深色主题、可折叠侧栏、可调列表分隔条、标准/紧凑密度、焦点阅读和邮件安全边界；改动集中在布局约束、信息优先级和可发现性。

### 24.1 顶栏和常用操作

- 桌面顶栏固定 48 px，搜索输入高 36 px、宽度上限 45 rem，品牌图标为 32 px；顶栏和工作区共用高度变量，收紧顶栏后释放的空间交给邮件区域。右侧只保留三个入口，顺序为服务状态、显示偏好、仅头像的账号菜单。健康服务只显示图标，降级服务显示图标和状态数量，点击后查看完整指标。
- 显示偏好菜单承载主题、显示密度和语言；账号菜单承载当前身份、设置和退出。工作区名称使用可截断但可查看完整值的控件。
- 邮件搜索只有一个真实输入状态：桌面位于顶栏，窄视口位于文件夹标题区；输入、清除、文件夹范围、debounce、竞态保护、URL 状态和 `/` 快捷键保持同一条路径。清除后焦点返回同一输入框；邮箱列表加载期间仍可编辑查询、切换筛选与邮件身份，旧请求不得覆盖最新选择。
- 文件夹标题区上下留白为 8 px，搜索与筛选行之间留 4 px；邮件身份和状态筛选并排显示，窄视口搜索框单独占满一行。桌面筛选高 32 px，900 px 及以下的搜索和筛选保持至少 44 px 高，兼顾阅读空间与触控操作。
- 高频操作优先使用 `IconButton`；低频操作进入带键盘导航的 `DropdownMenu`。发送、删除、关键错误和必须理解的状态保留文字或确认，不以图标猜测替代语义。

### 24.2 尺寸、响应式和滚动

- 桌面普通图标按钮采用约 30–32 px 的紧凑视觉尺寸，顶栏入口采用 40 px；`max-width: 900px` 时仅由 `.fm-touch-target` 为交互入口扩展到至少 44 × 44 CSS px，避免给整页所有链接和表单控件统一加最小尺寸。
- `Button`/`IconButton` 的基础显示样式位于组件层，断点上的 `hidden`/`sm:inline-flex` 等工具类可以可靠地覆盖它；响应式状态徽章同样由外层控制显示，避免隐藏内容参与 flex 计算。
- 工作台使用 `min-width: 0`、`min-height: 0` 和 `minmax(0, 1fr)` 维持明确的高度/滚动链；详情头固定主题、操作和发件人，标签、联系人及技术详情置于 `.fm-detail-scroll`，不应扩张固定头并挤走正文操作。手机详情依次显示当前视图导航、主题、发件人、带文字的快捷操作，再进入正文与附件；可见内容的 DOM 阅读顺序应与此一致，不能只靠 CSS Grid 调换视觉位置。标签、联系人及技术详情排在正文与附件之后，标签仅预览前 3 个，其余按需展开。附件汇总大小只统计附件本身，不使用整封原文大小；应用根节点不使用全局横向裁剪来掩盖溢出。
- 邮件列表所在分栏也必须允许收缩到视口高度：文件夹标题、身份/状态筛选及批量栏保持可见，只有 `.fm-list-scroll` 独立纵向滚动。加载下一页期间保留已加载邮件与滚动位置，分页按钮显示忙碌态并阻止重复提交；首次/替换加载才使用整栏骨架屏。
- 工作台邮箱请求默认每页加载 40 封；工作台在一处派生可见邮件和线程，列表、选中状态与阅读详情共用同一结果，不在列表组件中再次遍历筛选。若增长后的实测 trace 显示 DOM 或交互延迟成为瓶颈，再决定是否需要虚拟列表。
- 详情头在窄屏允许操作栏换行，主题标题保持可见、可选择和可换行；联系人、抄送/密送、技术头和投递详情按需展开，减少首屏重复预览。

### 24.3 交互与可访问性约束

- 纯图标入口必须有准确 accessible name；当前共享控件暴露 `aria-pressed`、`aria-expanded`、`aria-controls`、`aria-describedby`、loading/disabled 和稳定的 SSR ID。
- Tooltip 的 `aria-describedby` 指向真正可聚焦的触发元素，而非包裹触发器的装饰节点；菜单支持 outside click、Escape、方向键/Home/End、Tab 和关闭后的焦点恢复，并限制在视口内。
- 显示偏好的主题与密度按 radio group 交互：打开后聚焦已选主题；每组只占一个 Tab 停靠点，方向键循环移动焦点并选中，Home/End 跳到首尾，Escape 关闭后焦点回到入口；键盘焦点必须可见。
- 阅读正文的 HTML 使用 sandbox iframe，禁用脚本和 `allow-same-origin`；远程图片默认不加载，显式开启后可撤销 URL。局部表格允许自身横向滚动，应用 UI 不依靠全局 `overflow-x: hidden`。

### 24.4 本轮证据与标准基线

本轮浏览器证据使用隔离的本地 Worker、D1/R2 合成 fixture 和 Chromium Playwright fallback；Browser plugin 不在当前环境中。回归尺寸包含 320、390、480、768、900、901、1023、1024、1280、1366 px，并覆盖短视口、移动横屏、中文/英文、浅色/深色、标准/紧凑密度、侧栏状态、长主题和长正文。1366 × 768 的几何验收要求正文起点不超过 220 px，实际可见正文至少占视口 60%；可见高度按视口、详情面板和祖先裁剪区域的交集计算，不使用 `scrollHeight` 或 iframe 声明高度冒充可见空间。

可访问性和 CSS 依据于 2026-09-17 复核的 [W3C WCAG 2.2](https://www.w3.org/TR/WCAG22/)、[WAI-ARIA Authoring Practices Guide](https://www.w3.org/WAI/ARIA/apg/)、[Tailwind CSS 加载样式层文档](https://tailwindcss.com/docs/adding-custom-styles#using-css-layers)；实现保留项目现有组件和 token，不引入全局 `!important`、隐藏滚动条、缩放/变形或无证据的大范围重构。

## 25. 2026-09-30 Gmail 式收件工作流

本节更新默认邮件列表与收件分类的交互规范；颜色、FlareMail 品牌、邮件安全和多地址身份规则保持原规范。

- 默认使用全宽邮件列表。桌面每行依次展示选择框、星标、对端、主题与摘要、日期；未读行使用浅色背景和加粗文字。打开邮件后进入阅读页，返回恢复同一列表和触发控件焦点。浏览器前进/后退保留文件夹、搜索、地址筛选与分类。
- 文件夹标题提供“显示分栏预览 / 关闭分栏预览”。分栏继续支持原有宽度拖拽与键盘操作；阅读布局与显示密度独立保存在当前浏览器。窄屏继续一次显示一个主面板。
- 收件箱分类只以横向 Tab 展示：全部、主要、推广、社交、更新、论坛。窄屏在分类条内部横向滚动，页面本身不横向溢出。Tab 使用 roving tabindex、方向键、Home/End、tabpanel 关系和可见选中下划线；侧栏不增加分类菜单。
- “全部”为默认入口，避免旧邮件因启用分类而看似消失。其余分类根据发件地址与主题的本地保守规则判定，不调用外部 AI，不读取正文。分类只是组织提示，不是垃圾邮件、安全或身份认证判断。可为选中邮件手动指定分类，也可恢复自动分类。
- 分类在服务端筛选后分页，并进入游标和批量操作范围；列表计数不是当前加载页的数量。搜索、未读/星标与域名/地址筛选和分类共同生效。邮件按明确选择操作，不因一个 Tab 扩大到别的地址或会话。
- 全宽模式下点击草稿直接续写。草稿列表有可发现的移入垃圾箱入口，沿用可撤销删除和垃圾箱恢复；已接收/已发送邮件正文保持只读，修改内容应通过草稿、回复或转发完成。
- 列表提供归档/移回收件箱、已读/未读、删除等快捷操作；鼠标悬停与键盘焦点可显示桌面行操作，手机仍可通过阅读页完成同等操作。
- Ctrl/Cmd+Enter 仅表示明确发送，不接受收件人联想后顺带发送；IME 组合输入和长按不触发发送。附件准备只合并服务器持久化元数据，不覆盖正在编辑的正文；上传/取消进行中不能关闭或保存退出编辑器。
- 深链接可读取当前分页之外的 Owner 邮件，但不能把它插入当前分类/搜索分页或污染游标。迟到的读/星标响应不能抢回用户已切换的阅读选择，更新后的读/星标状态不能被下一页旧缓存覆盖。

数据库新增 `0028_inbox_categories.sql`（schema 28）；部署该版本前需要按既有发布流程应用迁移。本轮仅本地合成数据验证，不代表生产收发信已验收。

## 26. 邮箱导航与未读状态

- 已访问视图新鲜时立即复用，过期后保留列表并在后台刷新；后台错误提供重试，不清空可用内容。首次无缓存视图使用骨架。恢复视图滚动位置和阅读返回焦点。
- 桌面和手机收件箱徽标统一显示所选 Owner/域名/地址范围内的未读未归档收件总数，不随分类、搜索或当前页变化。文件夹标题仍展示总数。
- 收件邮件进入可见阅读区域才自动标为已读；隐藏详情和批量勾选不触发。手动未读保持到关闭并重新打开。状态和正文独立加载；迟到响应不能抢回选择。
- 完整缓存、身份隔离、并发和验收契约见 [邮箱导航性能与已读状态 Spec](docs/specs/mailbox-navigation-and-read-state.md)。


## 27. 顶部通知与投递异常

- 顶栏使用一个铃铛入口。数字表示 Owner 的待处理投递异常，完整计数用于辅助名称和 Tooltip。核实的系统降级使用独立警告与文字状态。
- 弹窗默认打开待处理列表，可切换历史、选择类型和按游标加载。支持键盘进入关闭按钮、Tab 浏览、Esc 恢复入口焦点。320 px 布局使用随视口定位的滚动弹窗。
- 查看邮件复用可返回原邮箱视图的深链接。批量确认先展示全工作区快照范围。确认与重开复用投递时间线的动作契约。已确认、已恢复及被后续异常取代均有文字标签。
- 侧栏只显示当前身份的 Inbox 未读数及 Drafts 草稿数。Sent 使用现有投递 Badge，并提供待处理异常筛选。全局业务统计和运行诊断在 Settings 查看。
