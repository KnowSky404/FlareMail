# 运维与恢复

- 发布检查依次核对提交与源码树、目标和绑定、迁移兼容性与恢复点，以及本地验证和 PRE 证据。发布新稳定版本时核对标签提交的 `Release CI gate`。使用 [生产发布清单](Production-Checklist) 记录上线与回滚条件。
- 排查邮件问题时先核对 Worker 环境、D1 schema 和认证后的就绪状态。按事件类型分别查邮箱、入站、出站、定时任务和 webhook。健康端点用于确认 Worker 存活。
- 历史身份回填、附件完整性、索引和 R2 清理先运行只读检查。核对影响范围和恢复方案后，再按授权执行写入。完整参数、输出解释与复核标准见 [英文运维手册](Maintenance)。
- D1 导出和历史恢复需要确认数据库 UUID、恢复点、写入窗口和对应 Worker 版本。恢复后检查认证、schema、邮件列表、搜索和附件的关键路径。
- Telegram 排错先看 Bot 配置、Webhook、绑定、通知队列与 Cron。按钮异常时再核对 `callback_query` 订阅、交互权限、隐私模式与过期状态。回复结果未知时查阅发件箱的原投递记录。Remote MCP 排错先核对 HTTPS 源、OAuth KV、Access 路径和当前授权。[集成指南](Integrations-zh-CN)
