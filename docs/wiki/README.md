# Maintaining the Wiki / 维护 Wiki

The repository is the source for the [GitHub Wiki](https://github.com/KnowSky404/FlareMail/wiki). The English manuals and bilingual AI guide are mirrored from their canonical files. The Chinese user, deployment, operations, and integration guides live in this directory.

When a change adds a feature or modifies user-facing behavior, APIs, configuration, deployment, or maintenance, update the relevant repository documentation and Wiki source for both languages in the same PR. Review the rendered changes and list the affected pages in the PR. Record a reason if no documentation is affected. After merge, publish from the merged revision and record the Wiki commit and verified links in the PR.

仓库文档是 Wiki 的来源。英文手册及双语 AI 指南由原文生成，中文操作、部署、运维和集成指南在本目录维护。新增功能或修改用户操作、API、配置、部署、运维时，在同一个 PR 更新对应仓库文档及中英文 Wiki 来源，检查生成结果并列出受影响的页面。没有文档影响时记录原因。合并后从合入版本发布，并将 Wiki 提交和验证过的页面链接写回 PR。

From the source repository root / 在源码仓库根目录执行：

```sh
git clone https://github.com/KnowSky404/FlareMail.wiki.git ../FlareMail.wiki
python3 docs/wiki/render.py ../FlareMail.wiki
git -C ../FlareMail.wiki add -- Home.md _Sidebar.md "User-Guide*.md" "Deployment*.md" \
  "Maintenance*.md" Integrations-zh-CN.md Production-Checklist.md AI.md Telegram.md \
  Remote-MCP.md Deploy-With-Agent.md Development-Workflow.md Documentation-Maintenance.md
git -C ../FlareMail.wiki diff --cached --check
git -C ../FlareMail.wiki diff --cached
```

Use a fresh Wiki checkout. After reviewing the staged pages, commit and push to its existing default branch with GitHub write access. Reopen Home and the affected pages in GitHub to check navigation and cross-language links. Review any unrelated changes separately.

使用最新 Wiki 检出。审阅暂存内容后，使用有写权限的 GitHub 账号提交并推送到 Wiki 的默认分支。打开首页和受影响页面，检查导航与语言链接。单独处理无关改动。
