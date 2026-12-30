# 现有 PRE 复用：v80 生产收信兼容候选资格包（仅源码与本地验收）

**安全更新（2026-12-30）：** 本包原始桥已在 PRE #9 获得功能验收，但随后的现行依赖审计发现 parse5/Vite 漏洞，原树不得用于新的生产发布。参见 [加固桥资格包](hardened-bridge/README.md)，保留本包作为精确历史重建及验证证据。

**状态：本地隔离资格验证；不是 PRE／生产发布或远程迁移授权。** 保留当前 `mail` PRE，不新建 Worker、D1、R2、KV，不修改生产、现有 PRE、规则、真实邮件或 TestFlight。该包仅解决旧生产 Worker 共享 PRE 入站存储时的前向兼容问题；并不把旧应用变成 schema 56 的邮件管理客户端。

## 1. 范围、基线与发现

部署中的旧生产 v80 源码 `c655e89ef8be342c4e8fa49be99f45209bbc7076` 只支持主工作区 schema 42–44；`PRE_INBOUND_SETTINGS.enabled=true`，次级 `PRE_INBOUND_DB`、`PRE_INBOUND_BUCKET` 指向现有 PRE。PRE 数据库上次核实为 schema 43。当前新功能的目标为 schema 56，迁移源固定为 `43f7e11c9c17a32b65dd049a43570ea579ad6aba` 的完整 0001–0056 SQL 字节（[摘要清单](migration-sha256.json)）。这些源/环境身份是历史与本地证据，发布前必须重新核对远端实际状态。

- 旧 `handleInboundEmail` 通过 SMTP 收件者归属选择独立生产 DB/R2 或共享 PRE DB/R2。PRE 环境只传入入站存储和限制，不继承旧生产 Resend、Telegram、AI 自动处理凭据。不把生产邮件复制到 PRE。
- 旧 `/api/readiness` 在核对启用的次级 PRE 绑定时错误使用**主工作区**的 42–44 版本判定，PRE 迁到 45 后生产 readiness 返回 503 `INBOUND_ROUTING_NOT_READY`，即使旧收信 SQL 仍可工作。
- 另一个实际 Workerd 缺陷：0051 为 `mail_domains` 增加 send-clock UPDATE 触发器。真实本地 D1 对一次匹配域名 lease UPDATE 返回 `meta.changes=2`（直接写入 + 触发器），旧 `===1` 判定漏掉已经成功占用的 lease，导致 PRE catch-all 定时观察停在忙状态。最小修复只在旧共享 PRE 观察路径使用原子 `UPDATE ... RETURNING id` 核对匹配域名；旧主工作区原逻辑不变。当前 main 的同源问题须由独立源码修复/审查先行完成，不能假设已解决。
- 旧 `refreshPreviewCatchAllHealth` 并不因为 `PRE_INBOUND_SETTINGS.enabled=false` 而停止；将 PRE delivery 暂停也会永久拒绝受影响的 SMTP 收件人，**不能把该开关当作安全排空/缓冲手段**。

## 2. 候选和验证设计

| 真实环境路径 | 旧生产候选的适用范围 | 不改变的边界 |
| --- | --- | --- |
| 生产主 `DB`/R2、Web/API、Telegram 旧回复/发送、生产健康 | 原 42–44 | 不拓宽原 schema 版本判定，不启用新发送功能，不改变原生产 provider/Telegram/自动动作的现有配置 |
| 次级共享 PRE readiness | 原 42–44 或经结构核验的 45–56，逐阶段 | 不把该兼容条件用于任何主 DB、旧 PRE HTTP 登录、旧发送、新发送/ledger 权限 |
| 次级 PRE 真实 `email()` 及旧 catch-all scheduler | 本地逐一资格验证 43–56 | 不改变邮箱归属、原始 MIME、附件和失败回滚、不发送真实邮件 |
| PRE 新版 Web/原生客户端 | 当前 main，单独验收 | 本包不改 main 的应用逻辑、migrations、发布门禁或远程迁移 guard |

候选的 [源码补丁](bridge.patch) 使用零上下文格式并严格验证完整 parent/tree，只能应用于上述旧基线，只改变四个文件（readiness 次级分支、结构探测/生成常量、共享 PRE 健康 lease）。45–56 的次级探测读取一次一致的 schema 元数据快照，核对 marker 与本地完整迁移的结构签名（旧核心对象、列声明、44–56 实际新建对象/索引/触发器，包括被替代的旧触发器及必要 clock 行）。SQL 规范化只移除注释和格式空白、统一非引用 ASCII 单词大小写，保留引号、字面值、操作符及其余 token；不对真实邮件或用户数据作查询。不接受仅伪造 marker 或缺失、替换触发器的 schema。实际 D1 限制过长 compound SELECT；改用一条 JSON 聚合 + `json_each`／`pragma_table_info` 查询，避免普通 SQLite 测试通过而 Workerd 拒绝。

该结构签名故意 fail-closed，但仅为**已验证迁移链上的窄兼容门禁，不是完整数据库结构完整性证明**：`legacyObjects` 核对旧对象身份与涉及的列形状，不比对每个旧 trigger/index/table 的完整 SQL，也不逐项核对旧 DEFAULT、FK、CHECK 等约束。真正上线前必须执行下面的完整基线元数据预检；真实 D1 若存在历史对象、未资格化的约束差异或不同的 schema 元数据表达，应先独立核查差异，不得关闭探测器或直接改 marker。本地 Workerd 证据不等同实际托管 D1 已验收。主工作区以及旧 PRE HTTP 入口仍严格按其已验证 schema 支持范围工作。

- 候选 Commit（本地构建/验收，未发布）：`d5a8bfa2fa78a5e9a58cc5a279699dc24c406b0c`
- 候选 Tree：`8bcca176d4bb7de08b645472bc035c452ca83a14`
- 补丁 SHA-256：`22a5232dc5da07871bcee5de91b6d03831e344da2b2df0c6c9a65bb81180617c`
- 完整候选原始 Git commit 对象文本：[candidate.commit](candidate.commit)，仅包含正常 Git 元数据、上述 parent/tree 和提交说明，可精确重建该 SHA。
- 本地实际 Worker JS 模块集合 SHA-256（文件名、长度、内容）：首次通过 `21d0baa16edaf49b2e6f32490e4039502ad746dc40003e5bd805cd5353765cf4`；从最终资格包独立重建后再次通过 `63477f49ee1026658d476e11b0cbb045b55b957a5126c7a8482e1be072fd18ac`。同源码重建可能有不同构建元数据；每次记录新摘要并复测，不能假冒已验收的运行版本。

## 3. 本地证据与复现

在 Mac 隔离工作树，Bun 1.5.0、Node 26.15.1，旧源码锁定的 cf 1.0.0-rc.1（全局 1.1.0 与旧 Vite 插件不兼容，不修改全局工具）；冻结 lockfile 安装；`bun run check` 0 错误 0 警告，`bun run build` 成功。旧源码原 80 项相关回归通过；加入两项专门在途探针后 82/82，524 assertions。旧源码全套 1,303 个不同测试均通过（1,298 首轮通过，5 个本地 cf/loopback 用例在锁定旧 cf 并允许本地回环后复测通过；覆盖这 5 项的四个文件共 36/36 通过，不重复累计）。

| 实际本地 Workerd PRE schema | 认证 system readiness | 真实 `email()` 入口、R2/MIME/去重/归属隔离、拒绝与 quarantine | 真实 `scheduled()` 入口、PRE catch-all GET-only | 额外数据不变量 |
| --- | --- | --- | --- | --- |
| 43、44、45、46 | PASS（逐一） | PASS（逐一） | PASS（逐一） | 历史邮件/附件、draft、生产存储独立 |
| 47、48、49、50 | PASS（逐一） | PASS（逐一） | PASS（逐一） | organization selection 随 quarantine 正常增加 |
| 51 | PASS | PASS | PASS；修复 D1 trigger-inflated lease 计数 | send-clock 精确增加；原缺陷复现 `changes=2` |
| 52 | PASS | PASS | PASS | filing-clock 对新增邮件增加，重复不增加 |
| 53、54、55、56 | PASS（逐一） | PASS（逐一） | PASS（逐一） | 新 unreserved 入站与已保留 draft/body/file、不可变 intent ledger 相互隔离 |

完整 14 阶段实际本地 Worker + Workerd D1/R2：28 次合成 Cloudflare GET fixture 回调，0 provider POST、0 意外 egress；生产主 schema 保持 43。额外覆盖主 DB 虚假 56／PRE 伪造 56／未来 57、删除及同名替换 trigger、丢失 clock 行，均正确 503，并且恢复后 200；实测并发重复投递仅落一条，实际 D1 插入失败导致 R2 回滚和 claim 释放，重试成功，生产无 fallback/额外写入。原始 296 KB MIME、正文 R2、附件 SHA-256、历史原件均精确核对；schema 53–56 每阶段逐字段断言已保留的 draft、attachment、body、draft generation、send intent D1 记录不变且没有新增 send result，历史 R2 内容逐字节不变。Bun 的第二套确定性 barrier 测试使旧邮件 claim/R2 等待跨 0044–0056 迁移后再完成 D1；旧 PRE health lease 在合成 GET 等待期间跨相同迁移，正确 finalize，均不触及生产存储或真实 provider。该 in-flight 证据使用 Bun SQLite 与隔离 R2/mock 依赖，不能冒充跨线上 Cloudflare 并发实测。

以下仅重建本地候选并验证，不调用 deploy、`--remote`、真实 Cloudflare API 或真实邮件。须在已包含两个完整源码对象的 Git 仓库执行，候选工作树为新建且专用；不要切换用户现有工作树。cf 使用旧基线 CI 钉住的本地安装版本；以下不安装全局包。`bun install --frozen-lockfile` 的包读取只用于本地构建。

```sh
# 在包含本资格包的现有 main checkout 中运行
set -eu
repo=$(git rev-parse --show-toplevel)
packet="$repo/docs/qualification/shared-pre-v80"
base=c655e89ef8be342c4e8fa49be99f45209bbc7076
migration_source=43f7e11c9c17a32b65dd049a43570ea579ad6aba
candidate=d5a8bfa2fa78a5e9a58cc5a279699dc24c406b0c
tree=8bcca176d4bb7de08b645472bc035c452ca83a14
scratch=$(mktemp -d)
git -C "$repo" worktree add --detach "$scratch/candidate" "$base"
git -C "$scratch/candidate" apply --unidiff-zero --check "$packet/bridge.patch"
git -C "$scratch/candidate" apply --unidiff-zero --index "$packet/bridge.patch"
test "$(git -C "$scratch/candidate" write-tree)" = "$tree"
test "$(git -C "$scratch/candidate" hash-object -t commit "$packet/candidate.commit")" = "$candidate"
git -C "$scratch/candidate" hash-object -w -t commit "$packet/candidate.commit"
git -C "$scratch/candidate" switch --detach "$candidate"
test -z "$(git -C "$scratch/candidate" status --porcelain)"
git -C "$repo" archive "$migration_source" migrations | tar -x -C "$scratch"
python3 "$packet/generate-contract.py" "$scratch/migrations" > "$scratch/contract.ts"
cmp "$scratch/contract.ts" "$scratch/candidate/src/lib/server/inbound/pre-shared-schema-contract.ts"
cd "$scratch/candidate"
# PATH 必须已指向 cf 1.0.0-rc.1 的隔离安装
cf --version
bun install --frozen-lockfile
bun run check
# 固定仓库公开本地目标，清除远端凭据及发布预检输入；只构建，不部署
env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID -u CLOUDFLARE_AUTH_PROFILE \
  -u FLAREMAIL_INBOUND_PREVIEW_PREFLIGHT -u FLAREMAIL_INBOUND_PRODUCTION_PREFLIGHT \
  FLAREMAIL_CF_CONFIG="$PWD/cloudflare.local.json" bun run build
node "$packet/qualify-workerd.mjs" "$PWD" "$scratch/migrations"
mkdir -p .task
cp "$packet/qualify-inflight.test.ts" "$packet/migration-sha256.json" .task/
FLAREMAIL_QUALIFICATION_MIGRATIONS="$scratch/migrations" bun test ./.task/qualify-inflight.test.ts
bun test src scripts
```

保留最终验证报告后，清理**仅本次新建**的专用候选 worktree 及可重建缓存（依据独立工作树规则核对无未提交内容），不要清理原项目、部署、数据或旧版本恢复记录。

## 4. 未来复用现有 PRE 的分段放行计划（全部远端阶段尚未批准、未执行）

1. **只读新鲜预检：** 复核生产完整部署/流量、预览稳定入口和所有部署专属、版本预览 URL、每个入口的 D1/R2/KV/归属库绑定，主 DB 及 PRE 实际 schema marker 和迁移元数据、旧核心对象/列形状、空间与配额、定时/回调/供应商权限及恢复点。绝不能把当前 43 的真实数据当成合成夹具。利用 `generate-contract.py <受审阅迁移目录> --baseline-json` 输出 43/44 的窄兼容门禁预期记录；此外独立重放**同一已校验字节**的 0001–0043 SQL 到全新本地数据库，取得完整基线目录（sqlite_master 中所有应用 tables/views/indexes/triggers 的 SQL 定义与身份、PRAGMA table_xinfo 的列/default/nullability/PK 等、PRAGMA foreign_key_list、index_list/index_xinfo、table SQL 中的 CHECK/UNIQUE/外键/其他约束）。仅经授权读取实际 PRE 的同类 schema 元数据及迁移身份/marker，比较完整目录及所有约束（用本包 SQL token 规范化规则识别格式差异；托管引擎的内部对象单独列明并审阅，不默默忽略应用对象）。不得读取邮件、草稿、附件或 R2 正文。若任何旧 SQL 定义、列默认值、外键、CHECK、唯一性、触发器或索引存在未资格化漂移，或完整校验不可完成，记为 HOLD；不允许只凭窄 digest 或 marker 通过。每一迁移阶段对完整重放到该阶段的本地目录与实际目录执行同类独立检查。确认具体授权、范围、成本和回滚目标；读取失败、漂移或未知即停止。没有新环境创建请求。当前 main 对同一健康 lease 问题的独立源码修复须通过评审且已合并。
2. **候选 PRE 先验收，仍在 43：** 经单独批准，按现有 [共享 PRE 发布门禁](../../PREVIEW.md#共享归属的只读-pre-验收) 把**精确旧生产兼容候选**部署到现有 `mail`。这是暂时回退 HTTP 功能版本用于兼容桥资格，必须先确认 42–44 的既有功能及用户接受；不得将旧部署专属 URL 当成已认证候选。只读归属、自动回复/通知/TG 关闭、provider 缺省、不写真实邮件，使用已获授权合成或只读场景验证。记录完整 Commit、Tree、构建、实际部署、认证 readiness、绑定与 Owner 验收证据；失败时保留原可用 PRE，不继续。
3. **生产桥：** 经单独批准，使前一步已验收的**同一源树**按现有 `assertProductionReleaseSource`、`assertSharedInboundProduction` 及[生产清单](../../PRODUCTION_CHECKLIST.md)进入生产。这里是特定历史基线的短期修复候选，不是当前 main 的全量产品发布；若现行发布流程要求 main/稳定标签/CI 而不允许该历史候选，须明确 Owner 审核发布策略，不能伪造验收 receipt、绕过 release guard 或强制分发。重新核对生产指针、100% 流量与原绑定/变量/secrets 名称、原 provider/TG/自动动作状态；生产主 DB 不迁移、不启用 RealV2。核实已认证 readiness、生产正常收信/既有健康与验证范围。未获真实投递授权，不发测试邮件或外部消息，只通过批准的只读与本地证据、自然业务观察；上线失败时根据已审查恢复计划处理，不做数据恢复。
4. **最新 PRE 兼容客户端仍在 43：** 经单独批准，把已通过本地与独立评审的最新 main 候选部署到现有稳定 `mail`，其归属只读且原 D1/R2/KV/登记库绑定严格复用。`APP_ENV=preview`、`OUTBOUND_PROVIDER` 缺省（不能保留旧 `resend` 造成 schema≥53 `CONFIG_INVALID`，不能拿 fake/demo 绕过）、`REAL_V2_ENABLED=false`、`REAL_V2_WEBHOOK_ENABLED=false`、自动回复/入站通知/TG 均关闭、无新增真实 provider 凭据/路由管理权限。保持长期和旧 URL 入口的控制面清单；不能仅移动稳定域名就宣称旧 HTTP writer 已退场。
5. **逐个清除旧入口并排空：** 单独审批确切不兼容的旧部署 ID（包括步骤 2 的历史桥 PRE 部署）及其专属 URL；此前记录有多项旧部署，但本次必须重新清点，不硬编码总量。保持步骤 4 的已验证新入口、生产桥、恢复源码/配置和所有数据；只删核实过的不可兼容的旧 PRE deployment，不能删整套 `mail` 或父 Worker、DB/R2，禁止 `--delete-with-references`。重新列举所有 URL 并安全核实旧入口已不可达，排除旧客户端、MCP/HTTP sessions、事件和异步写入；在受控迁移窗口禁止 PRE HTTP 写入且排空。不要直接切 `PRE_INBOUND_SETTINGS.enabled=false` 伪装排空。保留生产旧入站与共享健康观察，仅在确认每个迁移原子执行、旧桥兼容全部中间 schema 及在途语义时允许继续；若线上原子性/并发安全/退役不可验证，先停止并获准评估上游可重试或缓冲策略，不永久拒绝邮件。
6. **迁移仅现有 PRE：** 在新鲜绑定证据、可恢复 bookmark/备份、审阅过的迁移列表 0044–0056、成本和精确批准全部具备后，才允许按另行审查的受控 migration 执行；当前 main #136 默认拒绝通用远程 migration，不能借旧分支脚本、裸 cf、直接 SQL 或任意 override 绕开。若仍需要受控 migration 入口，先完成独立的默认关闭、精确目标/授权/检查的源码与评审；远程执行另行批准。核对官网/实际 D1 的逐文件原子性和失败停机策略。每一阶段观察旧生产桥与 PRE metadata、真实写入连续性和新 PRE 就绪情况；不迁移主生产 DB 或归属库，不执行降级、删除真实邮件或中断正常收信。
7. **托管合成验收：** 在批准的现有 PRE 范围内验证无真实发送的读写、draft lineage、附件、恢复与负向发送 fence（RealV2 保持关闭）；不使用真实 provider、假 provider 或已失效旧接口绕开。托管 PRE 不是实际 provider 发送证明；含 mock provider accepted 的闭环证据仍是隔离本地 Workerd。只清理确切本轮合成测试条目及对象，需明确写入/清理授权。真邮件三场景、正式 RealV2 内部 TestFlight、真机与生产产品版本发布分别审批。

**恢复底线：** 一旦 PRE schema >44，不能把生产回滚到未修复的旧 v80，也不能激活旧 PRE HTTP writer。保留已验收且能读当前 schema 的生产兼容桥及最新 PRE 方案；数据库 Time Travel 恢复可能丢失书签后的 SMTP 与用户写入，必须另外审核和授权，禁止自动还原、降低 marker、丢弃新 ledger / R2 文件。若无法确认恢复点、源树、实际数据库结构和业务连续性，应保留现场并请求 Owner 决策。
