# FlareMail 研发工作流

以可复现的检查验证确定性行为，用独立 Review 判断正确性与风险，超出既有范围或授权的取舍由 Owner 决定。

```mermaid
flowchart TD
  Scope["需求、验收与风险"] --> Dev["独立 worktree 与任务分支"]
  Dev --> Local["实现、定向验证、差异自检"]
  Local --> PR["原子提交、推送、PR 或 Draft PR"]
  PR --> Code["按风险执行 Code Review"]
  PR --> Security["按风险执行 Security Review"]
  Code --> Triage["集中处理阻断项并复核当前候选"]
  Security --> Triage
  Triage --> PRE["按需获准部署 PRE 并完成业务验收"]
  PRE --> Merge["Rebase 合并并核对最终源码、同步和清理"]
  Merge -->|发布新稳定版本| Tag["获准后推送已核验 main 的稳定版本标签"]
  Tag --> ReleaseCI["Release CI gate"]
  ReleaseCI --> PRO["获准才发布 PRO，完成生产冒烟"]
  Merge -->|沿用产品版本| PRO
```

提交前在本地验证受影响场景。初步验证完成即可开 PR，也可先用 Draft 保留任务状态。代码达到可审查状态再正式请求审查。实际执行步骤和安全清理命令见 [开发指南](DEVELOPMENT.md#worktree-and-pr-workflow)。远端操作按 [仓库授权](../AGENTS.md#默认开发工作流) 执行。

## 风险与质量门禁

按实际数据流、调用方和影响面定级。混合改动采用最高相关等级，影响未查清时保留较高等级。涉及授权边界、发布门禁或 CI/CD 信任的治理变更属于 R3。

| 风险 | 常见范围 | 定向及自动验证 | 独立 Review | PRE |
| --- | --- | --- | --- | --- |
| R0 | 普通文字、README、注释等非运行时改动 | 差异、必要链接或语法检查 | 通常无需 AI Review | 无需 |
| R1 | 局部样式、文案、只读展示 | 定向检查，按需类型和浏览器验证 | Code Review，本地独立审查可选，Security Review 按影响 | 按影响 |
| R2 | 普通功能、API、邮箱状态、跨组件交互、性能 | 定向和相关集成测试、构建、相关 E2E，影响横跨分组时扩大套件 | Code Review，涉及安全影响时加 Security Review | 正式 PRE 业务验收 |
| R3 | 认证、隐私、D1 结构或迁移、邮件收发及路由、Webhook、权限和绑定、发布与信任边界 | 完整相关测试、安全和异常路径、核心 E2E、迁移兼容和回滚 | 必要的独立审查、Code Review 和 Security Review | 业务验收，无法覆盖的路径需具体替代证据 |

普通 HTTP 无法覆盖的 Worker 事件需补本地隔离、合成事件或其他可审查的验证。对于无运行时的 R3 治理变更，流程演练和工作流验证是对应的替代路径。必需验收受阻时，保留候选，记录具体阻塞及证据，按既有授权提交 Owner 决策。

## Review 边界与轮次

- 提交前差异自检是每次开发的一部分。R0–R2 按风险选择补充审查。R3 要有独立审查，人工审查或 GitHub 上由独立审查者完成的 Review 均可。若 GitHub 的 Code Review 或 Security Review 已覆盖对应风险，可引用该审查记录。记录审查者、基线和 head SHA、覆盖范围、发现与处置；高风险边界变化或大规模重写应扩大覆盖范围。修复后复核受影响的差异。源码状态、基线和验证输入等价的证据可以复用。
- 代码达到可审查状态后并行观察所需的远端 Code Review 和 Security Review。优先使用 GitHub App 当前自动触发配置。汇集同一轮反馈再集中修复。运行中不重复触发同类审查，升级到新 head 后逐项重新核对必要证据。合并时需要实际作者 `chatgpt-codex-connector[bot]` 针对当前 head 的各类完成记录，同时检查提交评论、行内意见和未解决线程。仅有摘要总状态、表情、历史提交的结论或空检查列表都不足以证明完成。参见 [Codex GitHub 配置](https://developers.openai.com/codex/integrations/github/)。
- 审查聚焦本次引入或明显放大的正确性、安全、兼容、数据完整性和回归问题。意见说明具体触发条件与实际影响。样式偏好、无关历史问题和假设性架构建议不阻断。对误报、历史问题和延期项记录依据。修复范围以原任务验收要求为准。

| 级别 | 处置 |
| --- | --- |
| P0 | 严重安全、泄露或数据丢失，阻断 |
| P1 | 重大功能错误、安全边界破坏或核心回归，阻断 |
| P2 | 普通缺陷与边界问题，按验收和实际风险决定 |
| P3 | 维护性或轻微优化，默认记录并延期 |
| Suggestion | 需要时记为后续事项 |

有效性与阻断性分别记录。验收、认证、隐私、数据完整性及生产稳定性风险按实质判断。R0 通常 0 轮完整 AI Review，R1 为 1–2 轮，R2 为 2–3 轮，R3 三轮未收敛时提交 Owner 仲裁。一次集中接收和修复周期计一轮，并行的两类 Review 不分别计数。超预算时停止自主扩修，保留 PR、分支和证据，列出阻断项、根因、影响及拆分或修复选择。合并前须处理阻断项并通过适用的本地检查、当前 head 的远端审查和 PRE 验收。

## CI 和仓库门禁

- 普通 PR 和 `main` 分支推送无需 GitHub Actions CI。记录当前 head、base、适用的本地验证、远端审查和 PRE 证据。适用门禁通过且阻断项处理后，以 rebase 合并。基线变化时重新核对集成差异并补受影响的验证。
- 向已核验的 `main` 合入提交推送获准的稳定版本标签 `vMAJOR.MINOR.PATCH` 时，GitHub Actions 运行 `Release CI`。稳定 Git 标签标识产品版本。`APP_VERSION` 标识 Worker 构建，依赖与工具版本更新沿用适用的本地检查。
- `Release CI` 验证标签对应的提交和最高可达稳定版本，运行三组 Bun 测试、类型检查、生成声明校验、公开目标 Worker dry-run、Chromium、WebKit、Firefox、无障碍套件及锁定依赖审计。浏览器使用隔离状态和合成数据。记录标签、提交和 `Release CI gate` 的成功结果后，才可按独立授权发布该版本到生产。CI 使用只读仓库权限，不触发 PRE 或生产部署。本地生产预检和依赖审计仍适用。

涉及 `.github/workflows/`、`.github/actions/`、测试分组或验证入口脚本的门禁改动均为 R3。合并前由 Owner 独立核对当前 head 的门禁差异并记录明确批准。未获批准时保留 PR。`Release CI gate` 用于版本发布。若现存 `main` 仓库规则仍强制旧 PR CI，由 Owner 按授权处理对应规则。合并遵守当前实际规则。[GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

在 [Codex Code review 设置](https://chatgpt.com/codex/cloud/settings/general) 选择 FlareMail，核对 **Review code → Automatic review** 与 **Review security vulnerabilities → Auto security review**。选择适用的 PR 和触发条件，以真实 PR 的两类记录和 SHA 为准。若需要两类自动并发，可选择 **Trigger → Whenever code review runs**。合并前核对所需的实际审查记录。

## PRE、PRO 和证据复用

- DEV 使用独立 D1/R2 及合成邮件。PRE 是稳定候选的业务验收环境。提前远端调试须有理由和授权，并单独记录。正式 PRE 在适用本地检查、必要审查和阻断项处理完成后进行。维护独立存储、访问认证及候选占用控制，按 [PRE 指南](PREVIEW.md) 操作。
- PRE 记录候选 SHA、树 SHA、版本标签、锁文件、构建工具和目标配置的脱敏标识、部署 ID、URL、实际用例和未覆盖项。先检查运行版本与授权，再结合认证后就绪和业务场景验证。只改非构建文档时，确认原候选仍运行、相关构建输入等价并记录差异，才复用证据。代码、依赖、构建配置、安全、绑定或数据库行为变化时重新接受受影响场景。
- 原生 PRE 与 PRO 使用各自的绑定和发布标签。现有做法按源码树和构建输入核对等价性。未经实际验证的跨环境产物提升不使用。Rebase 改变 SHA 时比较代码树、构建输入和版本标签。若基线改变了候选结果，重跑受影响的检查和 PRE。
- 合并后按单独授权及 [生产清单](PRODUCTION_CHECKLIST.md) 核实最终输入、审计、迁移兼容与回滚。发布新稳定版本时，在本地及 PRE 验收证据核对完成后推送获准的标签，等待同一提交的 `Release CI gate` 通过，完成生产发布和冒烟后再发布 GitHub Release。沿用产品版本的生产发布使用同一生产清单。Worker 版本与 D1 数据恢复是两项独立操作。

## 文档与 Wiki 同步

- PR 提交前核对用户操作、API、配置、部署和运维影响。新增功能或调整上述行为时，同一 PR 更新受影响的仓库文档及中英文 Wiki 来源。使用 [Wiki 维护说明](wiki/README.md) 检查预览差异，并在 PR 记录对应页面。
- 合并后从合入的版本更新 Wiki，检查页面与双语跳转，在 PR 记录 Wiki 提交和页面链接后完成交付。无文档影响时记录理由。

## 任务记录与度量

每个 worktree 创建 Git 忽略的 `.task/task.md` 和 `.task/progress.md`。

- `task.md` 记录 ID、原始需求、目标、范围、非目标、验收、完成标准、风险、基线 SHA、分支、worktree 和授权。
- `progress.md` 记录阶段、已做和未做的事、head、测试结果、Review 轮次和问题处置、PRE 证据及下一步。
- 在关键阶段、提交、PR、测试结果、审查、集中修复、PRE 或暂停交接时简要更新。压缩或恢复时，先读两份文件，核对分支和远端事实。跨机器的记录可保存在 Issue 或 PR 正文，更新进度无需新建 Git 提交。清理前转存仍须保留的证据。禁止记录密钥、真实邮件或生产数据。
- 从任务和 PR 时间戳记录需求到交付时间、开 PR 到合并时间，以及适用的版本 CI 时长。用进度记录审查轮次、阻断项、PRE 部署及上下文恢复次数。用生产发布/事件记录回归比例（有回归的发布数除以发布总数）和从确认失败到验证恢复的用时。需要比较时注明日期范围及分母。

## 完成标准

验收项已实现，范围未扩大。适用的本地检查、当前候选审查和 PRE 门禁通过，无未处理的阻断项。发布新稳定版本时另有该标签的版本 CI 证据。延期项、迁移、兼容、回滚和未覆盖范围有记录。状态能够跨会话恢复，授权内 Git 与发布步骤已执行并验证。达到要求即结束。

交付状态依次区分 **开发完成**、**可合并**、**已合并**、**生产可发布**、**生产已部署**、**生产已验证**。生产状态以单独的发布和运行证据为准。
