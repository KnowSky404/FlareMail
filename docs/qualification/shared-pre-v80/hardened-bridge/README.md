# v80 兼容桥安全补丁及生产主库 44 资格包

**状态：仅源码与本地资格验证；不授权 PRE 上传、生产发布、数据库迁移、真实邮件或资源变更。** 原 [v80 资格包](../README.md) 和已验收原生 PRE #9 的源码、证据均保留，不覆盖既有发布记录。

## 1. 阻断和最小修复

原 bridge `d5a8bfa2fa78a5e9a58cc5a279699dc24c406b0c` 已在现有 PRE #9 获得 Owner 的认证 readiness 验收；随后生产发布前最新依赖审计失败。当时主线与旧 bridge 的同一锁文件亦包含两项已公开安全公告，不能用旧 PRE 验收绕过审计。当前 main 已通过独立三文件依赖安全修复 [#139](https://github.com/KnowSky404/FlareMail/pull/139)，合入提交 `49f8fb6db16ace5e894d5247fd2a9ab929e5acfd`；历史 v80 bridge 候选仍须使用本包精确重建，不能以 main 应用树代替。

| 直接依赖 | 原版本 | 修复后精确版本 | 风险 |
|---|---|---|---|
| parse5 | 8.0.1 | 8.1.1 | [GHSA-wp8c-jm64-5g84 / CVE-2026-133245](https://github.com/advisories/GHSA-wp8c-jm64-5g84)：高危，非规范 Unicode 输入导致解析异常；应用邮件 HTML 和 AI 输入解析路径使用该库 |
| Vite（根、worker） | 8.3.5 | 8.3.7 | [GHSA-p4f5-76q4-ffq7 / CVE-2026-140097](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)：严重，网络暴露开发服务器存在任意代码执行风险；并非已发生生产入侵的证据 |

补丁只改根 `package.json`、`worker/package.json` 和唯一共享 `bun.lock`。由 npm 依赖图要求更新 entities 至 9.0.0、Vite 的 rolldown ~1.2.18（锁定 1.2.19）及配套 OXC、平台二进制/可选 WASM 依赖；其他包无升级、不重建无关应用代码或迁移。禁止使用审计绕过或降低漏洞级别。生产暂仍运行旧 v80，PRE #9 仍是旧 bridge；本次本地补丁未发布。

- 上一份已验收桥 Commit：`d5a8bfa2fa78a5e9a58cc5a279699dc24c406b0c`
- 新的加固候选 Commit：`735c834f84a913c180e2dc96f5da09b4c3b7d111`
- Tree：`71b992e3106fefb17caecae0aade5a2b41a331a7`
- [hardening.patch](hardening.patch) SHA-256：`bc170a53167b3c2c574d1f3061e914b5fe981064765901e49cf5b9597ae757d4`
- [candidate.commit](candidate.commit) SHA-256：`e92747bae2891e2010a8e4130fcaa38619da40e40366e0a93d4d17430e962fad`
- [qualify-production44.mjs](qualify-production44.mjs) SHA-256：`7ffd3f564703e3026e8807f1499b9120df750e367f1cbe18116c88071799b8f4`

新候选的源码与原 PRE #9 不同，旧 `acceptedPreviewCommit` 对新 `releaseCommit` 会由原 `assertProductionReleaseSource` 严格拒绝。精确新树相同的本地 source guard 检查通过；不改 guard。原与新 bridge 最高可达稳定标签均为 `v1.3.1`，About 版本不变；本次不是新产品版本标签或 GitHub Release。

## 2. 验证范围与证据

| 门禁 | 结果 |
|---|---|
| 旧 bridge 审计、release-preflight | 17 PASS / 1 FAIL；直接审计确认上述两项安全公告。旧树不再允许进入生产发布。 |
| 新 bridge 冻结安装、release-preflight | 18/18 PASS，包含当前依赖审计、类型、绑定、本地数据库和构建；Bun 1.5.0、Node 26.15.1、锁定 cf 1.0.0-rc.1。 |
| 全量源码测试 | 1,303/1,303，8,113 assertions；首次仅环境变量 `FLAREMAIL_CF_CONFIG` 绝对路径导致默认值断言失败，清除该外部覆盖后全量复测 0 失败。 |
| 公开本地目标 deploy:dry-run | PASS；绝非生产部署。 |
| 合成异常 Unicode parse5 解析 | PASS，不发生旧漏洞的 RangeError。 |
| 当前真实生产结构与 PRE 元数据只读核验 | 主库 44：185 个应用对象及规范 SQL、44 条有序迁移名精确吻合；共享 PRE 43：174 个应用对象、43 条迁移名精确吻合。独立于生产真实邮件行。 |
| 浏览器 HTML/AI/写信/About/无障碍 | Chromium 52/52；WebKit 41 通过、6 项按项目跳过、1 项 quota mock 即时计数断言首次实际 1（预期 2），同一精确引擎独立新 fixture 复测通过（42 个不同运行用例通过，不隐去初次失败）；锁定 Firefox v1555 本机 profile 启动失败（短 TMPDIR/纯本地 data URL 亦失败），以既有 Firefox 159（Playwright v1572 浏览器）显式 executable override + 锁定驱动复测 16 通过、2 项跳过；Chromium mobile 无障碍 3 通过、2 跳过；narrow 1 通过、4 跳过。全为独立合成 fixture，无真实邮件。未声称锁定 Firefox 引擎通过。 |

[新资格探针](qualify-production44.mjs) 按真实生产形态使用互相隔离、全新本地 Workerd D1/R2/KV，生产 fixture 主 schema 44，PRE 从 43 经全部 14 个阶段至 56；使用真正构建生成的 Worker 模块、路由、HTTP webhook、`email()` 和 `scheduled()` 入口。配置匹配生产实际的 Resend、Telegram（从合成 Bot Token 派生 webhook secret，无显式覆盖）、Cloudflare 路由 manage、自动回复/入站通知开关缺省 false、生产与 PRE 归属绑定，全部身份、密钥和邮件仅合成。通过严格本地 outboundService 拦截所有相关网络请求，任何非白名单路径为失败；没有真实 provider 调用。

- 主 schema44 的普通及 catch-all 邮件落库、MIME/R2/附件与归属无回归；主生产定时健康实际读取合成 Cloudflare（3 GET）与 Resend（1 GET），租约释放和发信域验证合格。
- 主生产实际 Telegram scheduled 通知→ForceReply→确认，经重复/并发确认只产生一次合成 Resend 请求；坏 webhook secret 拒绝；实际认证 HTTP 手动发信及重复幂等键只产生另一条合成 Resend 请求；签名错误 webhook 拒绝、签名正确重复事件一致落为 delivered。两个 provider POST 都在本地合成拦截，**并非真实送达证据**。主生产 send/TG 用例未在共享 PRE 产生 outbound message 或 Telegram delivery 记录（探针明确记录 “no PRE sent or Telegram-delivery rows”）。共享 PRE 的旧生产定时健康检查**本来就会写入**其租约及健康元数据，实际入站也按归属写入 PRE 的合成 D1/R2；这些预期写入和历史业务记录、已保留对象及发送 ledger 的隔离均在后面的 14 阶段逐一核对。
- PRE 43–56 每阶段均 PASS：旧生产桥 readiness、SMTP 归属、去重、subaddress 拒绝、R2 失败补偿/重试/竞态、健康 lease、历史及 reservation D1/R2/发送 ledger 不变。30 次合成次级健康 GET（含生产前置探针的调度），无意外 egress/未拦截 provider POST。实际本地构建 JS 模块摘要 `d0c91013bc816ea7d56db35b086d05c1a7a2c98081eb96d3eeaaa906a0d82701`；从此资格包最终文件路径重建并再次通过实际完整探针，摘要 `64ac0a91024a35c1dffdfed53c0f49e03092dc0fb5a8ec3393dfa5cfe5cbb9a6`。重新构建可能改变元数据，正式发布记录实际上传产物摘要并比对云侧模块，不假冒本地构建为实际线上产物。

## 3. 精确来源重建（仅本地）

先依照[原资格包](../README.md#3-本地证据与复现)重建旧 bridge，仅使用原包精确 parent/patch/commit/tree，不修改用户工作树。新补丁以旧 bridge 为 parent；以下检查已实际从干净旧源码工作树重建精确新树。

```sh
set -eu
repo=$(git rev-parse --show-toplevel)
packet="$repo/docs/qualification/shared-pre-v80/hardened-bridge"
old=d5a8bfa2fa78a5e9a58cc5a279699dc24c406b0c
candidate=735c834f84a913c180e2dc96f5da09b4c3b7d111
tree=71b992e3106fefb17caecae0aade5a2b41a331a7
scratch=$(mktemp -d)
git -C "$repo" worktree add --detach "$scratch/candidate" "$old"
git -C "$scratch/candidate" apply --unidiff-zero --check "$packet/hardening.patch"
git -C "$scratch/candidate" apply --unidiff-zero --index "$packet/hardening.patch"
test "$(git -C "$scratch/candidate" write-tree)" = "$tree"
test "$(git -C "$scratch/candidate" hash-object -t commit "$packet/candidate.commit")" = "$candidate"
git -C "$scratch/candidate" hash-object -w -t commit "$packet/candidate.commit"
git -C "$scratch/candidate" switch --detach "$candidate"
test -z "$(git -C "$scratch/candidate" status --porcelain)"
cd "$scratch/candidate"
# 仅使用独立已验证 cf 1.0.0-rc.1。不要配置任何真实凭据。
bun install --frozen-lockfile
bun run db:migrate:local
bun run release:preflight -- --json
bun test src scripts
bun run deploy:dry-run
# 迁移输入必须与原包 migration-sha256.json 完全一致，不能替换为其他版本。
mkdir "$scratch/qualified-source"
git -C "$repo" archive 43f7e11c9c17a32b65dd049a43570ea579ad6aba migrations | tar -xf - -C "$scratch/qualified-source"
node "$packet/qualify-production44.mjs" "$PWD" "$scratch/qualified-source/migrations"
```

`qualified-source/migrations` 按原 qualification 说明从精确迁移来源 `43f7e11c9c17a32b65dd049a43570ea579ad6aba` 提取 0001–0056；探针验证完整摘要。所有日常测试配置保持本地，勿传入真实目标或 `--remote`。浏览器验证用仓库 Playwright 锁定引擎、隔离状态、loopback 和合成 fixture。记录每次结果后仅清理新建 worktree 与缓存。

## 4. 建议的唯一后续发布顺序（全部尚未授权）

1. 先合并独立审计通过的当前 main 三文件依赖安全修复和本资格包。不得将历史 bridge 直接合并为 main 的运行时代码，或人为构造没有实际实现含义的 ancestry merge 来绕过 published main release policy。
2. 单独获准将**新加固树**上传到现有原生 `mail`，仍 schema43、provider 缺省、自动/通知/TG 关闭、route off/readOnly、精确原有 D1/R2/KV/归属绑定与 secrets 名称，保留所有已存在部署直链；检查实际新版本、模块哈希、线上认证 readiness，Owner 必须重新验收。旧 #9 验收只属于旧树，不能移作新证据。
3. 现存生产发布文档要求维护者使用已核验的 origin/main commit；本候选为旧 v80 短期兼容修复，不是 main 全量版本。若 Owner 在独立 R3 治理审查后明确接受本次唯一的历史 bridge 维护发布例外，应先把例外与精确候选 SHA/Tree 和全部额外门禁记录进正式发布文档并通过审查。**本包仅提出此例外，不授予它。具体建议条款见 [DEPLOY-exception-proposal.md](DEPLOY-exception-proposal.md)，须单独审批后才可应用。** 不创建假 ancestry、伪造 PRE 证据、弱化 guard、发布稳定标签或改变产品版本。通常的 main 发布规则保持不变。
4. 在新 PRE 已认证验收、仍为同一 source tree 且明确获得**单独生产发布授权**后，刷新实际控制面与完整 schema 元数据。当前旧生产最新只读复核为 v80 100%（deployment `1942ee49-75ab-4045-9e68-035fe92f0b42`，version `f2e4d48d-7a51-424e-826f-59636d4ef49d`），主 schema44；现有 PRE #9 `f998c8de-0e11-4291-9d3e-44a291687d9f` 仍 schema43。旧生产 PRE 收信保护 enabled=true，原归属、独立存储/授权保持，CF routing manage 当前使用的既有 secret 名称不变，Resend/TG 现有配置不变，auto/notice 缺省 false，cron 每分钟、生产版本 URL 关闭、workers.dev 状态不变、既有 custom domain 不改、observability 日志采样 0.5 与 traces disabled 保留。当前 PRE 需观察的 catch-all domain 1、归属 1。以目标解析后 hash 核对所有已有值，只有 `APP_VERSION=production+735c834` 变化；当前私有候选 target fingerprint `75d605e75411b3ef4d2829cd20d9671ac1d17213680576c5187b2c82ab61de76` 仅作计划证据，正式再次验证，不复用过期配置或假收据。
5. 生产流程只使用旧候选完整项目的 `bun run deploy`，默认 `--provision=false`；不得直接调用版本/trigger 命令、上传 secrets 文件或绕过 release guard。新鲜受保护的 `FLAREMAIL_INBOUND_PRODUCTION_PREFLIGHT`（`0600`、<10min）由实际证据生成，`phase: maintain`，`releaseCommit` / `acceptedPreviewCommit` 均为完整新 SHA、`preview.buildLabel` 对应新 PRE；实际新 PRE deployment ID/D1/R2 及固定地址指纹、现有生产 deployment/D1/R2、登记库、account、targetHash、`registryVerified`、`versionUrlsDisabled`、真实 Owner 验收均须匹配。没有新版 PRE 或缺证即 HOLD，绝不写造假的有效 receipt。源树 guard 已本地证明旧 #9 不可用于新 commit。
6. 仅生产代码上传与现有相同设置的受控常规更新（包括 CLI 重申同一 cron），主库和 PRE schema 均保持；不调整自定义域名/Cloudflare 邮件规则、provider keys、Telegram webhook、真实邮件或资源。发布前重新核对旧/新版本、活动 traffic、恢复边界与成本。发布后核对实际 Worker module、bindings、traffic 和 owner readiness；真实发信另行批准，备份及迁移均另行批准。生产发布尚未执行。
7. 此桥成功前，禁止共享 PRE 迁移。继续遵循原 qualification 方案的旧 URL 退役、排空、每阶段完整结构校验、受控迁移门禁和回滚底线。旧 v80 / PRE #9 依赖漏洞未修复，不作新常态恢复目标；在 schema >44 后旧 v80 不兼容，数据库恢复独立审批，不自动降级或删除邮件。
