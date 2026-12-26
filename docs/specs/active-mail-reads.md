# P0-2 正文与投递详情读取

基线为合入 P0-1 后的 `8fec952`。Owner 仅对四组 P0 授权源码先合并，PRE 集中验收。发布就绪仍需单独核验。沿用现有 GET、Owner 会话认证和 private/no-store。无迁移、写入、Access 或部署调整。

## 类型化读取 v1

- 使用列表行的公开 id、entityKind 和实际 folder 请求 `/api/workspace/messages/:id/body?entityKind=message&folder=sent`。支持 message + inbox/sent、inbound + inbox（公开 ID 有 email: 前缀）、draft + drafts。归档行的实际 folder 仍为 inbox。请求不能指定 Owner。只选该类型表和会话 Owner，排除删除和隔离。参数缺失一半、重复、未知或不兼容返回 400，记录不在范围返回 404。同 ID 跨类型不回退。
- 返回已核对的 id、Owner、类型、目录、纯文本 body 和 bodyState（text 或 empty，指纯文本）。不得用摘要、HTML、历史投影或另一实体补全。空文本只在成功读出后确认。保留 Web 的已发附件摘要。附件文件和原文读取留给第 3 组。
- D1 只读当前实体指向的有效对象，匹配 Owner、实体类型和实体 ID。R2 校验大小、摘要和规范结构。异步读取后重新核对当前实体、修改版本、正文指针及对象元数据，失效或变化时拒绝，绝不返回旧正文。完整性失败与空正文分别处理。无对象指针的入站正文达到 128 KiB 投影边界或距离边界至多 3 字节时，无法排除 UTF-8 截断，即使恰好填满也返回 409 BODY_INCOMPLETE。
- `/api/workspace/messages/:id/delivery?entityKind=message&folder=sent` 只返回当前 Owner 有效已发邮件的状态和事件时间线。每个批查询均核对已发归属和删除状态。类型化输出限定字段，不返回 Bcc、供应商标识、事件原文、响应预览、诊断、存储键或凭据。
- Web 无参 /body 仅查有效工作区邮件，不再猜测草稿。Web 垃圾箱使用单独兼容组合 `trash=1&folder=inbox|sent|drafts`，只读指定原目录的已删除项，不能混入类型化参数。正文缓存按状态和目录隔离。普通目录中按展示页的 is:trash 条件选择垃圾箱正文，隐藏活动邮件操作。无参 /delivery 按有效已发记录查询（不推断 ID 前缀），保留 Web 时间线所需的 Provider ID，去除原始事件负载。垃圾箱不请求投递详情。入站 Web /detail、隔离区阅读、草稿编辑、投递重试和其他写入协议保持独立。

## 验收和回退

在本地合成 Worker/D1 验证普通网页、已发、空文本、同 ID、错目录、越权、已删除和隔离。SQLite 及合成 R2 验证摘要损坏、错误对象、读取中删除、更新和换指针、投递批查询前转入垃圾箱。检查失败响应和类型化结果无敏感字段。回退时前后端同批回退，旧版跨类型和已删除读取风险会恢复。提交远端前先核对 P0-1 处置及新基线，补集成复验和相应审查。
