import { verifyNavigationAttention } from './navigation-attention';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import AxeBuilder from '@axe-core/playwright';
import { assertNoConsoleErrors, assertNoHorizontalOverflow, expect, login, test } from './fixtures';

test.describe.configure({ mode: 'serial' });

// These legacy suites exercise simultaneous list/detail previews. Keep their
// split-pane coverage explicit; gmail-workflows.spec.ts covers the real list default.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    // Mail HTML is intentionally sandboxed; never access storage in its frames.
    if (window !== window.top) return;
    try {
      const saved = JSON.parse(localStorage.getItem('flaremail-layout-v1') ?? '{}') ?? {};
      localStorage.setItem('flaremail-layout-v1', JSON.stringify({ ...saved, version: 1, readingLayout: 'split' }));
    } catch {
      // Storage may be unavailable on non-application documents.
    }
  });
});

test('renders inbox and focused reading without Firefox errors', async ({ page, consoleErrors }) => {
  await login(page);
  await expect(page).toHaveTitle(/FlareMail/u);
  await expect(page.getByRole('heading', { name: /^收件箱(?:\s|$)/u })).toBeVisible();
  await expect(page.locator('.mail-workspace')).toHaveAttribute('data-list-width-effective', '384');
  await assertNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 1505, height: 1045 });
  await page.screenshot({ path: join(tmpdir(), 'flaremail-firefox-inbox-concept-size.png'), fullPage: false });
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.screenshot({ path: join(tmpdir(), 'flaremail-firefox-inbox.png'), fullPage: false });

  const item = page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' });
  await item.getByRole('button', { name: /E2E Inbox Welcome/u }).click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('heading', { name: 'E2E Inbox Welcome' })).toBeVisible();
  await expect(detail.locator('.message-plain-body')).toBeVisible();
  const trigger = detail.getByRole('button', { name: '展开专注阅读' });
  await trigger.click();
  const reader = page.getByRole('dialog', { name: 'E2E Inbox Welcome' });
  await expect(reader).toBeVisible();
  await expect(reader).toBeFocused();
  await reader.getByRole('button', { name: '关闭专注阅读' }).click();
  await expect(reader).toBeHidden();
  await expect(trigger).toBeFocused();
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps English inbox filters on one row across viewport widths', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  await page.getByRole('button', { name: '关闭分栏预览' }).click();
  await page.getByRole('button', { name: '显示偏好' }).click();
  await page.getByLabel('切换语言').getByRole('radio', { name: 'English', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'Inbox', exact: true }).click();
  await expect(page.locator('.mail-workspace')).toHaveAttribute('data-reading-layout', 'list');
  await expect(page.locator('#mail-identity-filter')).toBeVisible();
  const filters = page.getByRole('group', { name: 'Mail filters' });
  await expect(filters.getByRole('button')).toHaveText(['All', 'Unread', 'Starred']);

  for (const width of [1505, 1920, 901, 640, 390, 320]) {
    await page.setViewportSize({ width, height: 850 });
    const { rows, fits } = await filters.evaluate((group) => {
      const header = group.closest('header')!.getBoundingClientRect();
      const buttons = Array.from(group.querySelectorAll('button'), (button) => button.getBoundingClientRect());
      return {
        rows: new Set(buttons.map((button) => Math.round(button.top))).size,
        fits: buttons.every((button) => button.left >= header.left && button.right <= header.right)
      };
    });
    expect(rows, `filter rows at ${width}px`).toBe(1);
    expect(fits, `filter buttons fit the header at ${width}px`).toBe(true);
    await assertNoHorizontalOverflow(page);
    if (width === 1505 || width === 320) {
      await page.locator('.folder-header').screenshot({ path: testInfo.outputPath(`mail-filters-${width}.png`) });
    }
  }

  const starred = filters.getByRole('button', { name: 'Starred', exact: true });
  await page.getByRole('button', { name: 'Refresh message list', exact: true }).hover();
  const guidance = page.getByRole('tooltip', { name: 'Refresh message list', exact: true });
  await expect(guidance).toBeInViewport({ ratio: 1 });
  const guidanceBox = (await guidance.boundingBox())!;
  expect(guidanceBox.y + guidanceBox.height).toBeLessThanOrEqual((await filters.boundingBox())!.y);
  await starred.click();
  await expect(starred).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/filter=starred/u);
  await assertNoConsoleErrors(consoleErrors);
});

test('navigates display preference radio groups by keyboard in Firefox', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '显示偏好' }).click();
  const dialog = page.locator('#display-preferences-content');
  const theme = dialog.getByRole('radiogroup', { name: '颜色主题' });
  const density = dialog.getByRole('radiogroup', { name: '显示密度' });
  await expect(theme.getByRole('radio', { name: '跟随系统' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(theme.getByRole('radio', { name: '浅色' })).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.keyboard.press('Tab');
  await expect(density.getByRole('radio', { name: '标准显示' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(density.getByRole('radio', { name: '紧凑显示' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Tab');
  const language = dialog.getByRole('radiogroup', { name: /切换语言|Change language/u });
  await expect(language.getByRole('radio', { name: '跟随浏览器' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(language.getByRole('radio', { name: 'English', exact: true })).toBeFocused();
  await expect(page.getByRole('main', { name: 'Mail workspace' })).toBeVisible();
  await page.keyboard.press('Home');
  await expect(language.getByRole('radio', { name: '跟随浏览器' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('main', { name: '邮件工作区' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await assertNoConsoleErrors(consoleErrors);
});

test('returns search focus after clearing by pointer and keyboard in Firefox', async ({ page, consoleErrors }) => {
  await login(page);
  const search = page.getByLabel('搜索邮件');
  await search.fill('E2E');
  await page.getByRole('button', { name: '清除搜索' }).click();
  await expect(search).toBeFocused();
  await search.fill('E2E Inbox');
  const clear = page.getByRole('button', { name: '清除搜索' });
  await clear.focus();
  await clear.press('Enter');
  await expect(search).toBeFocused();
  await page.screenshot({ path: join(tmpdir(), 'flaremail-search-clear-firefox.png'), fullPage: false });
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps the floating compose footer visible in a short Firefox viewport', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const composeDialog = page.getByRole('dialog', { name: '新邮件' });
  await page.setViewportSize({ width: 1366, height: 320 });
  const panel = await composeDialog.boundingBox();
  const footer = await composeDialog.locator('.compose-window-footer').boundingBox();
  expect(panel!.y + panel!.height).toBeLessThanOrEqual(320);
  expect(footer!.y + footer!.height).toBeLessThanOrEqual(320);
  await page.screenshot({ path: join(tmpdir(), 'flaremail-compose-floating-short-firefox.png'), fullPage: false });
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('persists a created label on a message through Firefox reload and rename', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })
    .getByRole('button', { name: /E2E Inbox Welcome/u }).click();
  await page.getByRole('button', { name: '管理标签' }).click();
  await page.getByRole('dialog', { name: '管理标签' }).getByRole('button', { name: '新建标签' }).click();
  const editor = page.getByRole('dialog', { name: '新建标签' });
  await editor.getByLabel('标签名称').fill('Firefox Follow Up');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect(editor).toBeHidden();
  await page.getByLabel('搜索邮件').fill('label:"Firefox Follow Up"');
  await expect(page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })).toBeVisible();
  await expect(page.getByText('1 个结果', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '清除搜索' }).click();
  await page.getByRole('button', { name: 'Firefox Follow Up', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Firefox Follow Up' })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Firefox Follow Up' })).toBeVisible();
  await page.getByRole('button', { name: '重命名标签' }).click();
  const rename = page.getByRole('dialog', { name: '重命名标签' });
  const name = rename.getByLabel('标签名称');
  await name.fill('');
  await name.pressSequentially('Firefox/Resolved');
  await expect(name).toHaveValue('Firefox/Resolved');
  await rename.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('heading', { name: 'Firefox/Resolved' })).toBeVisible();
  await assertNoConsoleErrors(consoleErrors);
});

test('mutates explicitly selected inbox and sent messages from global Starred in Firefox', async ({ page, consoleErrors }) => {
  await login(page);
  for (const id of ['e2e-inbox-message', 'e2e-sent-message']) {
    const result = await page.evaluate(async (messageId) => {
      const response = await fetch(`/api/workspace/messages/${messageId}/flags`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ starred: true })
      });
      return { ok: response.ok, status: response.status };
    }, id);
    expect(result.ok, `star setup failed: ${result.status}`).toBe(true);
  }
  await page.goto('/?folder=starred');
  const inbox = page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' });
  const sent = page.getByRole('listitem').filter({ hasText: 'E2E Seeded Sent' });
  const toolbar = page.getByRole('group', { name: '批量邮件操作' });
  await expect(inbox).toBeVisible();
  await expect(sent).toBeVisible();
  await inbox.getByRole('checkbox').check();
  await sent.getByRole('checkbox').check();
  await toolbar.getByRole('button', { name: '标为已读' }).click();
  await expect(inbox.getByRole('button', { name: /E2E Inbox Welcome/u })).not.toHaveAttribute('aria-label', /未读/u);
  await expect(sent.getByRole('button', { name: /E2E Seeded Sent/u })).not.toHaveAttribute('aria-label', /未读/u);
  await inbox.getByRole('checkbox').check();
  await sent.getByRole('checkbox').check();
  await toolbar.getByRole('button', { name: '更多邮件操作' }).click();
  await page.getByRole('menuitem', { name: '取消星标' }).click();
  await expect(inbox).toHaveCount(0);
  await expect(sent).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps collapsed sidebar label tooltips readable in Firefox', async ({ page, consoleErrors }) => {
  await login(page);
  const created = await page.evaluate(async () => {
    const response = await fetch('/api/workspace/labels', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Firefox Sidebar Tooltip' })
    });
    return response.ok;
  });
  expect(created).toBe(true);
  await page.reload();
  const sidebar = page.locator('#fm-main-sidebar');
  await sidebar.getByRole('button', { name: '折叠侧边栏' }).click();
  const label = sidebar.getByRole('button', { name: 'Firefox Sidebar Tooltip' });
  await label.focus();
  const tooltip = page.getByRole('tooltip', { name: 'Firefox Sidebar Tooltip' });
  await expect(tooltip).toBeVisible();
  const [tip, rail] = await Promise.all([tooltip.boundingBox(), sidebar.boundingBox()]);
  expect(tip!.x + tip!.width).toBeGreaterThan(rail!.x + rail!.width + 20);
  await page.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('bulk-labels selected inbox and sent mail without expanding conversations in Firefox', async ({ page, consoleErrors }) => {
  await login(page);
  const created = await page.evaluate(async () => {
    const labels: string[] = [];
    for (const name of ['Firefox Source Label', 'Firefox Bulk Target']) {
      const response = await fetch('/api/workspace/labels', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name })
      });
      if (!response.ok) return { ok: false, status: response.status, labels };
      labels.push((await response.json() as { data: { label: { id: string } } }).data.label.id);
    }
    return { ok: true, status: 200, labels };
  });
  expect(created.ok, `label setup failed: ${created.status}`).toBe(true);
  const [sourceId, targetId] = created.labels;
  if (!sourceId || !targetId) throw new Error('Firefox label setup did not return both labels.');
  for (const id of ['e2e-inbox-message', 'e2e-sent-message']) {
    const response = await page.evaluate(async ({ labelId, messageId }) => {
      const result = await fetch(`/api/workspace/labels/${encodeURIComponent(labelId)}/messages`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'workspace', id: messageId })
      });
      return result.ok;
    }, { labelId: sourceId, messageId: id });
    expect(response).toBe(true);
  }

  await page.goto(`/?folder=label&label=${encodeURIComponent(sourceId)}`);
  for (const subject of ['E2E Inbox Welcome', 'E2E Seeded Sent']) {
    await page.getByRole('listitem').filter({ hasText: subject }).getByRole('checkbox').check();
  }
  await page.getByRole('button', { name: '批量管理标签' }).click();
  const dialog = page.getByRole('dialog', { name: '批量管理标签' });
  await expect(dialog).toContainText('仅更新当前页已选的 2 封邮件');
  await dialog.getByLabel('标签名称').selectOption(targetId);
  await page.screenshot({ path: join(tmpdir(), 'flaremail-firefox-bulk-label-dialog.png'), fullPage: false });
  await dialog.getByRole('button', { name: '添加到已选邮件' }).click();
  await expect(dialog).toBeHidden();
  await page.goto(`/?folder=label&label=${encodeURIComponent(targetId)}`);
  await page.reload();
  await expect(page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'E2E Seeded Sent' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
  for (const id of [sourceId, targetId]) {
    const removed = await page.evaluate(async (labelId) => {
      const response = await fetch(`/api/workspace/labels/${encodeURIComponent(labelId)}`, { method: 'DELETE' });
      return response.ok;
    }, id);
    expect(removed).toBe(true);
  }
});

test('sends with a second managed identity through the local demo provider', async ({ page, consoleErrors }) => {
  const remoteRequests: string[] = [];
  page.on('request', (request) => {
    if (/resend\.com/iu.test(request.url())) remoteRequests.push(request.url());
  });
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  await expect(compose).toBeVisible();
  await compose.getByLabel('发件地址').selectOption('00000000-0000-4000-8000-000000000022');
  await compose.getByLabel('收件人').fill('firefox-recipient@flaremail.test');
  await compose.getByRole('textbox', { name: '主题', exact: true }).fill('E2E Firefox Send');
  await compose.getByRole('textbox', { name: '正文', exact: true }).fill('Firefox local demo provider smoke.');
  await compose.getByRole('button', { name: '发送邮件' }).click();
  await expect(page.getByRole('region', { name: '邮件详情' }).getByRole('heading', { name: 'E2E Firefox Send' })).toBeVisible();
  expect(remoteRequests).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps domain dashboard responsive in light and dark Firefox', async ({ page, consoleErrors }) => {
  await login(page);
  await page.goto('/?folder=settings&view=domains', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: /域名|Domains/u })).toBeVisible();
  await expect(page.getByRole('table', { name: /域名|Domains/u })).toContainText('flaremail.test');
  for (const width of [1920, 1440, 1366, 768, 390]) {
    await page.setViewportSize({ width, height: width < 900 ? 844 : 900 });
    await assertNoHorizontalOverflow(page);
  }
  await page.screenshot({ path: join(tmpdir(), 'flaremail-firefox-domains-mobile.png'), fullPage: false });
  await page.evaluate(() => localStorage.setItem('flaremail-theme', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('heading', { name: /域名|Domains/u })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(tmpdir(), 'flaremail-firefox-domains-mobile-dark.png'), fullPage: false });
  await expect(page.getByRole('dialog')).toBeHidden();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps an exceptionally long subject and message readable at desktop, tablet, and phone widths', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  const subject = `E2E Long Subject ${'UnbrokenSubject'.repeat(28)}`;
  const body = Array.from({ length: 400 }, (_, index) => `Long message line ${index + 1}: ${'content '.repeat(12)}`).join('\n');
  const created = await page.evaluate(async ({ subject, body }) => {
    const response = await fetch('/api/workspace/drafts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: [{ name: 'Long Content Fixture', email: 'long-content@flaremail.test' }], subject, body })
    });
    return { ok: response.ok, status: response.status, payload: await response.json() };
  }, { subject, body });
  expect(created.ok, `${created.status}: ${JSON.stringify(created.payload)}`).toBe(true);

  await page.goto('/?folder=drafts');
  const item = page.getByRole('listitem').filter({ hasText: 'E2E Long Subject' });
  await expect(item).toBeVisible();
  await item.getByRole('button', { name: /E2E Long Subject/u }).click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('heading', { name: subject, exact: true })).toBeVisible();
  await expect(detail.locator('.message-plain-body')).toContainText('Long message line 400:');

  for (const width of [1366, 768, 390]) {
    await page.setViewportSize({ width, height: width < 900 ? 844 : 900 });
    await assertNoHorizontalOverflow(page);
    await expect(detail.getByRole('button', { name: '展开主题' })).toBeVisible();
    const geometry = await detail.locator('.message-subject').evaluate((container) => {
      const subject = container.querySelector('h1')?.getBoundingClientRect();
      const toggle = container.querySelector('.subject-toggle')?.getBoundingClientRect();
      const bounds = container.getBoundingClientRect();
      return {
        subjectLeft: subject?.left ?? -1,
        subjectRight: subject?.right ?? -1,
        toggleRight: toggle?.right ?? -1,
        containerLeft: bounds.left,
        containerRight: bounds.right
      };
    });
    expect(geometry.subjectLeft).toBeGreaterThanOrEqual(geometry.containerLeft);
    expect(geometry.subjectRight).toBeLessThanOrEqual(geometry.containerRight);
    expect(geometry.toggleRight).toBeLessThanOrEqual(geometry.containerRight);
  }
  await page.screenshot({ path: join(tmpdir(), `flaremail-long-message-${testInfo.project.name}-mobile.png`), fullPage: false });
  await detail.getByRole('button', { name: '展开主题' }).click();
  await expect(detail.getByRole('button', { name: '收起主题' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('uploads and downloads a near-limit attachment without mobile layout overflow', async ({ page, consoleErrors }, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.locator('.mobile-bar').getByRole('button', { name: '写邮件' }).click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  await expect(compose).toBeVisible();
  await compose.getByLabel('收件人').fill('attachment-recipient@flaremail.test');
  await compose.getByRole('textbox', { name: '主题', exact: true }).fill('E2E Near-Limit Attachment');
  await compose.getByRole('textbox', { name: '正文', exact: true }).fill('Mobile near-limit attachment smoke.');
  await expect(compose.locator('#compose-mobile-attachment-count')).toBeEmpty();

  const filename = `${'project-review-'.repeat(10)}report.bin`;
  const size = 7 * 1024 * 1024;
  await compose.getByLabel('选择附件').setInputFiles([{
    name: filename,
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(size, 0x41)
  }]);
  await expect(compose.getByLabel(`附件名称 ${filename}`)).toHaveValue(filename, { timeout: 60_000 });
  await expect(compose.getByRole('list', { name: '附件上传状态' })).toHaveCount(0);
  const visibleAttachmentCount = compose.locator('.compose-footer-meta .compose-attachment-count');
  const attachmentStatus = compose.locator('#compose-mobile-attachment-count');
  const footerAttachButton = compose.getByRole('button', { name: '添加附件' });
  await expect(visibleAttachmentCount).toBeVisible();
  await expect(visibleAttachmentCount).toHaveText('1');
  await expect(attachmentStatus).toHaveAttribute('role', 'status');
  await expect(attachmentStatus).toHaveText('已添加 1 个附件');
  await expect(footerAttachButton).toHaveAttribute('aria-describedby', /compose-mobile-attachment-count/u);
  await expect(compose.locator('.compose-attachment-count')).toHaveCount(1);
  await expect(compose.getByRole('list', { name: '待发送附件' })).toContainText('7 MB');
  expect((await new AxeBuilder({ page }).include('.compose-dialog').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([]);
  await assertNoHorizontalOverflow(page);
  const dismissToast = page.getByRole('button', { name: '关闭通知' }).first();
  if (await dismissToast.isVisible()) await dismissToast.click();
  await page.screenshot({ path: join(tmpdir(), `flaremail-large-attachment-${testInfo.project.name}-mobile.png`), fullPage: false });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await expect(visibleAttachmentCount).toHaveCSS('color', 'rgb(18, 28, 44)');
  await expect(visibleAttachmentCount).toHaveCSS('background-color', 'rgb(136, 188, 255)');
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(tmpdir(), `flaremail-large-attachment-${testInfo.project.name}-mobile-dark.png`), fullPage: false });

  await compose.getByRole('button', { name: '发送邮件' }).click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('heading', { name: 'E2E Near-Limit Attachment' })).toBeVisible({ timeout: 60_000 });
  const download = detail.getByRole('link', { name: `下载附件 ${filename}` });
  await expect(download).toBeVisible();
  const href = await download.getAttribute('href');
  expect(href).toBeTruthy();
  const response = await page.request.get(href!);
  expect(response.ok()).toBe(true);
  const bytes = await response.body();
  expect(bytes.length).toBe(size);
  expect(bytes[0]).toBe(0x41);
  expect(bytes[size - 1]).toBe(0x41);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps mobile compose, domains, and settings accessible in light and dark themes', async ({ page, consoleErrors }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const composeButton = page.locator('.mobile-bar').getByRole('button', { name: '写邮件' });
  await composeButton.click();
  await expect(page.getByRole('dialog', { name: '新邮件' })).toBeVisible();

  const scan = async () => (await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()).violations;
  expect(await scan()).toEqual([]);
  await page.getByRole('dialog', { name: '新邮件' }).getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('dialog', { name: '新邮件' })).toBeHidden();
  await expect(composeButton).toBeFocused();

  await page.goto('/?folder=settings&view=domains');
  await expect(page.getByRole('heading', { name: /域名|Domains/u })).toBeVisible();
  expect(await scan()).toEqual([]);
  await page.goto('/?folder=settings');
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  expect(await scan()).toEqual([]);
  await page.evaluate(() => localStorage.setItem('flaremail-theme', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await scan()).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps settings navigation and save action usable across Firefox viewports', async ({ page, consoleErrors }) => {
  test.setTimeout(90_000);
  await login(page);
  await page.goto('/?folder=settings');
  await expect(page).toHaveTitle('FlareMail');
  const sections = page.getByRole('tablist', { name: '设置分区' });
  const name = page.getByLabel('显示姓名');
  await name.fill('Unsaved Firefox settings draft');
  const notification = page.locator('#settings-notifications');
  const save = page.getByRole('button', { name: '保存设置' });

  for (const width of [1920, 1440, 1366, 768, 390]) {
    await page.setViewportSize({ width, height: width < 900 ? 844 : 900 });
    await sections.getByRole('tab', { name: '个人资料', exact: true }).focus();
    await page.keyboard.press('Enter');
    await sections.getByRole('tab', { name: '通知', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/tab=notifications/u);
    await expect(notification).toBeInViewport();
    await expect(sections).toBeInViewport();
    await expect(save).toBeInViewport();
    const navBounds = await sections.boundingBox();
    const sectionBounds = await notification.boundingBox();
    if (await sections.getAttribute('aria-orientation') === 'vertical') {
      expect(sectionBounds!.x).toBeGreaterThanOrEqual(navBounds!.x + navBounds!.width - 1);
    } else {
      expect(sectionBounds!.y).toBeGreaterThanOrEqual(navBounds!.y + navBounds!.height - 1);
    }
    await assertNoHorizontalOverflow(page);
    if (width === 1366 || width === 390) {
      await page.screenshot({ path: join(tmpdir(), `flaremail-settings-firefox-${width}.png`), fullPage: false });
    }
  }

  await sections.getByRole('tab', { name: '个人资料', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(name).toHaveValue('Unsaved Firefox settings draft');
  await assertNoConsoleErrors(consoleErrors);
});


test('shows only navigation counts needing attention across identity changes', async ({ page, consoleErrors }, testInfo) => {
  await verifyNavigationAttention(page, consoleErrors, testInfo);
});
