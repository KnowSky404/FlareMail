# FlareMail 部署手册

需要自动操作时，可 [复制提示词交给 Codex 等 agent](Deploy-With-Agent#简体中文)。首次自托管从选定的 GitHub Release 或提交开始，按对应源码中的 [首次部署步骤](Deployment#first-self-hosted-deployment) 准备自己的 Cloudflare 账号、D1、R2、访问域名、收件域名和 Resend。已有部署先核对活动资源和迁移兼容性。

## 准备工具与本地验证

本源码版本使用 Bun ≥ 1.4.0、Node.js ≥ 22.18 和全局 `cf 1.0.0-rc.1`。Cloudflare 命令统一通过全局 `cf`，构建先由 SvelteKit 生成应用，再由 Cloudflare Vite 插件打包包含 `fetch`、`email` 和 `scheduled` 的 Worker。

```sh
bun install --global cf@1.0.0-rc.1
cf --version
bun install --frozen-lockfile
bun run db:migrate:local
bun run test
bun run check
bun run build
bun run cf:typegen -- --check
bun run deploy:dry-run
bun run audit:dependencies
```

使用 `bun run preview` 验证本地 Worker。公开目标的 dry-run 只做本地构建和部署校验。远端操作前用 `cf auth login`（SSH 可加 `--no-browser`）或经授权的 Cloudflare API Token 认证，并核对所选账号。

## 配置目标

| 环境 | 配置文件 | 用途 |
| --- | --- | --- |
| 本地 | `cloudflare.local.json` | 隔离 D1/R2、demo provider |
| PRE | `cloudflare.preview.json` | 验收候选，专用存储及 Owner 映射 |
| 生产 | `cloudflare.deploy.json` | 真实绑定、Owner 认证及发信供应商 |

从对应的公开示例创建私有目标，核对 Worker 名称、D1 UUID、R2 桶、`APP_BASE_URL`、认证和供应商变量。私有文件权限设为 `0600`。Secret 值通过批准的 Secret 路径管理。发布会用目标文件里的 `vars` 替换 Dashboard 普通变量，先把要保留的已有普通变量纳入目标配置。生产使用 `RESEND_API_KEY` 和 `RESEND_WEBHOOK_SECRET`，新装默认关闭自动收信通知和自动回复。Telegram、AI、Remote MCP 及 Cloudflare 路由管理按需配置。保留已有部署的功能绑定和 AI 加密密钥。[变量说明](Deployment#deployment-variables)

集合详情接口需要版本 46 至 52，并使用下述另行批准的服务端结果签名密钥，按独立用途派生集合密钥。密钥缺失或格式不符时两个集合接口均不可用，轮换后请重新选择。无需新增配置或迁移。回滚可移除可选的集合读取接口，保留现有数据库结构和搜索功能。

可选的原生内嵌图片 v1 依赖 52 版结构和集合详情使用的已批准凭证根密钥。Worker 为该功能单独派生会话密钥。密钥缺失或无效时关闭新接口，轮换后旧槽位立即失效。无需新增绑定或迁移。回滚时停止原生 v1 请求，保留纯文本。发布前须分别验证合成邮件、本机行为和托管环境中 CPU、D1 共享键检查与 R2 读取成本。

启用两个搜索结果凭证接口前须另行批准专用 Worker Secret `SEARCH_PROOF_SIGNING_KEY`。每个环境独立使用密码学安全随机源生成 32 字节，编码为 64 位小写十六进制。只在私有目标的 `secrets` 声明名称。禁止复用其他凭据或记录密钥值。缺失、格式错误或全为同一字节时，两个接口返回 503。轮换后须重新搜索并选择，之前的搜索凭证、修订值和游标失效。原有网页搜索无需此密钥。

## 迁移、PRE 与生产

本项目已完成 [变量清理](Production-Checklist#next-release-worker-variable-cleanup)，生产移除十二项，PRE 移除九项。后续精简配置时，分别核对活动变量、候选默认值、绑定与回滚条件。PRE 在共享收信预检中仍须显式关闭自动回复、入站邮件通知和 Telegram。

正式 PRE 和生产构建均关闭 Worker source map。上传前核对轻量产物只包含编译后的 Worker 模块、运行所需的静态资产和部署元数据，排除未编译仓库源码、源码归档及独立或内联的 source map。按各环境现有授权和预检流程发布。

1. 以 `migrations/` 的追加顺序为准。评估当前 Worker、新 Worker 和目标 schema 的兼容性，核对 D1 UUID、待应用迁移及恢复点。获准后才运行 `bun run db:migrate:remote`。迁移命令可加 `-- --dry-run` 预检。
2. 首次部署时按 [英文部署手册](Deployment) 和 [生产发布清单](Production-Checklist) 初始化 Owner，核对登录、绑定与域名。使用 Resend 验证发信域名，为接收地址配置指向正确 Worker 的 Email Routing。
3. PRE 候选通过适用的本地检查和必要审查后，经授权运行 `bun run deploy:pre -- --preview-name mail`。记录提交、源码树、部署 ID、URL 和验收结果。PRE 默认只读验收，远端写入和真实供应商请求需各自授权。 正式入口为 `https://mail.preview.ziteng.li/`。
4. 生产从干净、已核对的 `origin/main` 提交构建。先获取标签，浅克隆须补齐历史。发布新稳定版本时，在核验的合入提交上创建 `v主版本.次版本.补丁版本` 标签。核对本地和 PRE 证据，推送获准的标签并等待该提交的 `Release CI gate` 通过。沿用产品版本时按同一生产清单核对适用的本地和 PRE 证据。
5. 独立取得生产授权后运行 `bun run deploy`。生产脚本禁用资源自动预置。用 `/api/health` 检查存活，再以 Owner 检查 `/api/readiness?scope=system` 和构建版本。继续验收登录、邮箱、附件、权限及适用的邮件事件、定时任务和供应商链路。发布新稳定版本时，完成冒烟后再发布对应的 GitHub Release。

Cloudflare 用量和 Email Routing 共用一个 Worker Secret `FLAREMAIL_CLOUDFLARE_API_TOKEN`。在 `vars` 设置 `CLOUDFLARE_ACCOUNT_ID`。只读 PRE 保持 `FLAREMAIL_CLOUDFLARE_ROUTING_MODE=off`，直接在对应 Preview 配置 Secret。CLI 的 `CLOUDFLARE_API_TOKEN` 用于部署认证。

| 功能 | 最小权限 | 授权范围 |
| --- | --- | --- |
| D1 每日读写、R2 Analytics | Account Analytics Read | 当前 Cloudflare 账号 |
| 自动识别 Workers 套餐 | Billing Read | 当前 Cloudflare 账号 |
| Email Routing 核验和同步（`read`） | Zone Read、Email Routing Rules Read | 指定收信域名 |
| Email Routing 创建和删除规则（`manage`） | Zone Read、Email Routing Rules Edit | 指定收信域名 |

旧安装可以先保留原有 Worker Secret。启用新 Secret 时同步设置路由模式，验证功能后再移除旧 Secret。只使用 D1/R2 基础容量时可省略 Token。

Worker 回滚与 D1 恢复分别评估。选择兼容当前 schema 的 Worker，数据恢复前核对恢复点之后的写入并取得独立授权。启用单 Worker PRE 收信的环境要保留保留地址拒收保护，回滚时暂停 PRE 投递。进一步操作见 [运维与恢复](Maintenance-zh-CN)。

可恢复移入垃圾箱和收件箱分类操作依赖 0051 后单独批准的迁移 0052。本次只做源码与本机合成验证。先记录恢复点，将所有读写方更新到兼容 51 和 52 的版本并排空旧请求。核对版本 52、workspace_filing_clock 单例、六个源邮件触发器、既有身份和恢复保护、认证就绪检查与八项回滚。源邮件新增、相关列更新或删除时各增加一次代次写入，选择时有附加读取。新邮件可能使待确认选择失效。无需新增密钥或绑定。只回滚到保留代次、类型化恢复、回执查询和后续数据的兼容版本，不回拨代次。

已保存草稿的确认发送模拟依赖 0050 之后的 0051，本次仅限本地隔离合成库，无新增绑定、供应商凭据或生产启用。后续迁移需单独授权，先记录恢复点，更新全部读写方到兼容 50 和 51 的构建并排空旧请求。验证版本 51、workspace_confirmed_sends、workspace_send_clock 单例、六个身份触发器、confirmed_no_recreate、就绪检查与并发丢回执查询。每封已确认草稿保留一条永久记录，地址和域名变更增加时钟写入，正文与附件需要限额内的校验读取。保留未激活对象的延后清理。只能回滚至兼容 51 且保留查询、重试防护、回执和待清理对象的版本，不回拨代次或删除未知记录。

草稿附件操作依赖 0049 后单独授权的增量迁移 0050。记录恢复点，先将所有读写方更新到兼容 49 和 50 的构建并排空旧请求。核验版本 50、workspace_draft_file_operations 表、idx_draft_file_owner 索引、就绪检查和原有版本触发器。用合成数据核验条件写入、读回、过期和回执。评估临时存储、HEAD、读回和回执写入成本。沿用延迟清理与经审查的孤立对象清单，注意草稿永久移除后才到达的对象。无需新增绑定或密钥。仅回退到兼容 50 且保留回执查询、预留、引用和清理的版本，保留回执表和后续写入。

转发附件复制与草稿附件下载共用已有 schema 50–52，无新增迁移或绑定。每次只处理用户明确确认的一件原附件，在同一 D1 预留与提交事务中同时核验来源与目标草稿，创建独立 R2 对象并校验完整字节、原生摘要、元数据及版本，保留现有回执和延迟清理。只支持受控普通文件类型，不复制内联附件或外链，不修改源邮件，不发送；丢失响应时仅查询原回执，不自动重复复制。新增开销为原附件完整 GET、目标对象条件 PUT/读回与双重版本检查。共享 PRE schema 43 不变。

草稿附件下载使用已有 schema 50–52 与当前草稿选择（无新增迁移或绑定）。仅当用户明确下载某个附件时读取该文件完整字节（最多 8 MiB），校验 SHA-256、R2 对象版本及 D1 身份/草稿/附件范围；不内联渲染，不暴露对象地址，不改写草稿或发送邮件。附加开销为当前有限附件集合与正文对象的 HEAD 检查和单个文件的 GET；冲突后重新选择，不能回退到旧接口。部署前仍需在独立合成 PRE 验收；共享旧 schema 43 不变。

纯文本草稿新建需在 0048 后单独批准 0049。先确认恢复点，部署兼容 48 和 49 的读写版本，排空旧构建请求。核验版本 49、workspace_draft_create_operations 表及 idx_draft_create_owner 索引、认证就绪检查、并发去重、丢失响应后查询、暂存回收及旧版自动保存。预算含回执、索引和清理写入，无新增密钥或绑定。仅回滚到兼容 49 且保留回执查询与回收的版本，保留全部回执、草稿及对象状态。

草稿编辑与本地预览依赖 0047 后单独授权的 0048。确认恢复点，所有读写方先部署兼容 47 和 48 的构建并排空旧请求。评估全部草稿（含垃圾箱）各一条版本记录、草稿与附件触发器写入、R2 元数据和校验读取。核对版本 48、两张新表、六个触发器、就绪检查、旧版自动保存、合成数据回执查询、暂存对象回收和本地预览。无需新增密钥或绑定。旧结构保留原有功能并拒绝新接口。仅回滚到兼容 48 且保留回执查询和清理保护的构建，保留版本、回执、对象记录和后续写入。发布前另行核实托管限额及回收行为。

版本校验整理依赖 0046 后单独授权的 0047。先确认恢复点，所有读写方部署兼容 46 和 47 的构建并排空旧请求。无需新增密钥或绑定。核对版本 47、单例版本表、12 个触发器、独立回执表和就绪检查。用合成数据验证同一时刻重加标签、八项事务回滚、丢失响应后查询回执。评估版本递增的写入开销，尤其是删除标签时的所有关联。发布前核实托管 D1 请求限额、延迟和写入成本。迁移前网页版照常使用，整理 v1 拒绝旧结构。仅回滚到兼容 47 并保留全部校验和回执查询的构建，保留版本表、回执和后续写入，不得回拨版本。

垃圾箱版本校验恢复依赖 0045 之后的 0046。迁移须单独授权。先核对恢复点，确认所有读写方兼容新旧结构并排空旧请求，评估三张表中已删除行的回填写入量。升级后核对版本 46、六个版本触发器、独立回执表、就绪检查、合成数据再次删除和只读回执查询。旧结构 42–45 可继续使用网页版，拒绝 v1。回滚只选兼容 46 且保留版本和清理保护的构建，保留回执及后续写入。无需新增密钥或绑定。

Telegram 交互升级先确认所有 D1 消费者兼容迁移 0044，并准备可在 schema 44 上运行的通知回退版本。迁移后在设置更新 Webhook，再按需开启权限。仅使用独立测试 Bot 验收新的回调。[Telegram 升级](Integrations-zh-CN#已有部署升级)

### 真实确认发送 v2（源码阶段）

专用 `REAL_V2_ENABLED`、`REAL_V2_PROVIDER`、`REAL_V2_OWNER_USER_ID` 与密钥
`REAL_V2_RESEND_API_KEY` 默认不配置、不启用，不复用旧发送网关。源码合并不意味着允许
线上共享 PRE 迁移或真实发送。先完成隔离 PRE、实际收信写入器和旧入口兼容性、签名
投递回执及已有 Web 发送功能的验收，再按独立批准的范围上线。关闭发送后仍允许当前
合法 Owner 按原操作摘要查询回执。

0054 为独立的追加式投递证据账本；0055 保留原迁移不变，仅使用等价平衡布尔表达式
替换插入触发器，解决实际 Workerd D1 的表达式深度 100 限制，保留 0053 原始接受回执和单次尝试，不修改原有发送状态。
只表示供应商至少一个收件人的签名投递事件，不代表多人邮件全部送达。53–56 均可查询原发送回执并执行普通编写操作，新增发送仅限完整 56，且须同时
配置启用 `REAL_V2_WEBHOOK_ENABLED` 与独立 `REAL_V2_RESEND_WEBHOOK_SECRET`；53–55 不允许
新发信。关闭发信后可独立保留签名回调及同一 Owner 的只读证据查询。专用
`/api/webhooks/resend/real-v2` 只接受 `email.delivered` 的签名事件；未知 ID 503 仅要求
重试通知，不重发邮件。若供应商账户级回调包含无关邮件，应先隔离受控发送范围，
否则无关事件可能耗尽重试并导致回调被停用。旧 53–56 回调只处理已知历史旧发送 ID 或唯一确定的同一旧发送的早期尝试 ID。不得先升级共享 PRE 或生产数据，仍需保留旧入口兼容性和恢复点。

56 增加不可变草稿来源约束：仅明确类型化新建、单人回复或转发才可进入真实发送预检与确认，未知来源和 Reply All 均拒绝。55 仅保留既有发送回执，不得发起新发送；55/56 保留独立的签名投递证据查询与回调。此处仅为源码验收，不得迁移共享 PRE 或部署生产。详细契约见 `docs/specs/draft-lineage-v2.md`。
