import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { test, expect, login, assertNoHorizontalOverflow, assertNoConsoleErrors } from './fixtures';

const title = '邮件 AI';
const path = '/api/workspace/messages/e2e-inbox-message/ai';

async function loginBeforeStandaloneReader(page: Page) {
  // A full navigation can cancel the inbox summary while WebKit is still reading it.
  const [summary] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workspace/attention/summary' && response.ok()),
    login(page)
  ]);
  await summary.finished();
}

async function confirmAnalysis(page: Page, action: Locator, name: string) {
  await action.click();
  const dialog = page.getByRole('dialog', { name: /关于 AI 分析|About AI analysis/u });
  await expect(dialog).toContainText(/外部模型|external model provider/u);
  await dialog.getByRole('button', { name, exact: true }).press('Enter');
}

const categoryConfirmationTest = test.extend<{ restoreInboxFixture: void }>({
  restoreInboxFixture: [async ({ page }, use) => {
    await use();
    const messageId = 'e2e-inbox-message';
    const metadata = await page.request.get(`/api/workspace/messages/${messageId}`);
    if (!metadata.ok()) return;
    const { data: { message } } = await metadata.json();
    const headers = { origin: new URL(page.url()).origin };
    const scope = { identityFilter: null, section: 'inbox' };
    if (message.archivedAt) {
      const unarchive = await page.request.post('/api/workspace/mailbox/mutate', {
        headers,
        data: { action: 'unarchive', ids: [messageId], threadKeys: [], scope: { ...scope, section: 'archive', threadScope: 'selected' } }
      });
      expect(unarchive.status()).toBe(200);
    }
    const reset = await page.request.patch('/api/workspace/mailbox/categories', {
      headers, data: { ids: [messageId], category: null, scope: { ...scope, category: 'all' } }
    });
    expect(reset.status()).toBe(200);
  }, { auto: true }]
});

for (const reader of ['workspace', 'standalone']) {
  categoryConfirmationTest(`AI category confirmation retains the address boundary after reclassification (${reader})`, async ({ page, consoleErrors }) => {
    let generations = 0;
    let removeAutomaticallyCategorizedRow = false;
    let metadataStarred = false;
    let delayUpdatesRefresh: Promise<void> | undefined;
    const refreshedCategory = Promise.withResolvers<void>();
    const split = reader === 'workspace' && (page.viewportSize()?.width ?? 0) > 900;
    await page.route(`**${path}*`, async (route) => {
      const generating = route.request().method() === 'POST';
      if (generating) {
        generations++;
        removeAutomaticallyCategorizedRow = reader === 'workspace';
      }
      const automatic = generations === 1;
      await route.fulfill({ json: { ok: true, data: generations ? { status: 'ready', ...(generating && automatic ? { appliedCategory: 'security' } : {}), analysis: {
        summary: 'Synthetic reclassification', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN',
        suggestion: { category: automatic ? 'security' : 'updates', confidence: 0.9, reason: 'Synthetic reason' }
      } } : { status: 'empty', analysis: null }, requestId: 'fake-reclassification' } });
    });
    await page.route('**/api/workspace/messages/e2e-inbox-message', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch(); const body = await response.json();
      if (response.ok() && generations && (reader === 'standalone' || removeAutomaticallyCategorizedRow) && !body.data.message.inboxCategoryOverride) {
        body.data.message.inboxCategory = 'security';
      }
      if (response.ok() && reader === 'workspace') body.data.message.starred = metadataStarred;
      await route.fulfill({ response, json: body });
    });
    if (reader === 'workspace') await page.route('**/api/workspace/mailbox?**', async (route) => {
      const category = new URL(route.request().url()).searchParams.get('category');
      if (delayUpdatesRefresh && category === 'updates') {
        const delayed = delayUpdatesRefresh;
        delayUpdatesRefresh = undefined;
        await delayed;
      }
      if (!removeAutomaticallyCategorizedRow || category !== 'primary') return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      if (response.ok()) body.data.page.messages = body.data.page.messages.filter((message: { id: string }) => message.id !== 'e2e-inbox-message');
      await route.fulfill({ response, json: body });
      refreshedCategory.resolve();
    });
    await login(page);
    if (split) await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
    const addressId = '00000000-0000-4000-8000-000000000021';
    const restore = () => page.request.patch('/api/workspace/mailbox/categories', { headers: { origin: new URL(page.url()).origin },
      data: { ids: ['e2e-inbox-message'], category: null, scope: { section: 'inbox', identityFilter: null, category: 'all' } } });
    expect((await restore()).status()).toBe(200);
    const query = `folder=inbox&category=primary&identity=address%3A${addressId}`;
    let workspaceUrl = `/?${query}&message=e2e-inbox-message`;
    if (split) {
      const read = await page.request.patch('/api/workspace/messages/e2e-inbox-message/flags', {
        headers: { origin: new URL(page.url()).origin }, data: { read: true }
      });
      expect(read.status()).toBe(200);
      workspaceUrl = `/?${query}&q=${encodeURIComponent('subject:"E2E Inbox Welcome"')}`;
    }
    await page.goto(reader === 'workspace' ? workspaceUrl : `/messages/e2e-inbox-message?${query}`, { waitUntil: 'domcontentloaded' });
    const panel = page.getByRole('region', { name: title });
    const originalPanel = await panel.elementHandle();
    await confirmAnalysis(page, panel.getByRole('button', { name: '同意并生成分析', exact: true }), '同意并生成分析');
    await expect(panel.getByText('Synthetic reclassification')).toBeVisible();
    await expect(page).toHaveURL(/category=primary/u);
    if (reader === 'workspace') {
      await refreshedCategory.promise;
      await expect(panel.getByText('Synthetic reclassification')).toBeVisible();
      expect(await originalPanel.evaluate((element) => element.isConnected)).toBe(true);
    }
    if (split) {
      await expect(page.getByRole('listitem').getByRole('button', { name: /E2E Inbox Welcome/u })).toHaveCount(0);
      await expect(panel.getByText('Synthetic reclassification')).toBeVisible();
      await expect(page).not.toHaveURL(/message=/u);
    }
    await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
    const apply = panel.getByRole('button', { name: '确认应用此分类' });
    await expect(panel.getByText('当前分类：账号安全', { exact: true })).toBeVisible();
    await expect(apply).toHaveCount(0);
    await expect(panel.getByText('当前分类与 AI 建议一致。')).toBeVisible();
    await confirmAnalysis(page, panel.getByRole('button', { name: '同意重新生成', exact: true }), '同意重新生成');
    await expect(apply).toBeEnabled();
    const detail = page.getByRole('region', { name: '邮件详情', exact: true });
    metadataStarred = true;
    const [request] = await Promise.all([
      page.waitForRequest((request) => request.method() === 'PATCH' && request.url().endsWith('/api/workspace/mailbox/categories')),
      apply.click()
    ]);
    expect(request.postDataJSON()).toMatchObject({ ids: ['e2e-inbox-message'], onlyIfAutomatic: true,
      scope: { section: 'inbox', category: 'all', identityFilter: { kind: 'address', id: addressId } } });
    await expect(panel.getByText(/已有手动分类|已应用分类/u)).toBeVisible();
    if (reader === 'workspace') await expect(detail.getByRole('button', { name: '取消星标', exact: true })).toBeVisible();
    removeAutomaticallyCategorizedRow = false;
    expect((await restore()).status()).toBe(200);

    if (reader === 'workspace') {
      await page.evaluate(() => {
        const channel = new BroadcastChannel('flaremail-workspace-v1');
        channel.postMessage({ type: 'mailbox-refresh' });
        channel.close();
      });
      await expect(apply).toBeVisible();
      await apply.click();
      await expect(panel.getByText(/已有手动分类|已应用分类/u)).toBeVisible();
      await expect(detail.getByRole('button', { name: '取消星标', exact: true })).toBeVisible();

      metadataStarred = false;
      if (!split) await page.evaluate(() => { window.location.hash = 'archive-check'; });
      const [archive] = await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate')),
        detail.getByRole('button', { name: '归档', exact: true }).click()
      ]);
      expect(archive.status()).toBe(200);
      expect(archive.request().postDataJSON()).toMatchObject({
        action: 'archive', ids: ['e2e-inbox-message'],
        scope: { section: 'inbox', category: 'updates', identityFilter: { kind: 'address', id: addressId } }
      });
      if (split) {
        await expect(detail.getByRole('button', { name: '加星', exact: true })).toBeVisible();
        const [unarchive] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate')),
          detail.getByRole('button', { name: '移回收件箱', exact: true }).click()
        ]);
        expect(unarchive.status()).toBe(200);
        expect(unarchive.request().postDataJSON()).toMatchObject({
          action: 'unarchive', ids: ['e2e-inbox-message'],
          scope: { section: 'archive', identityFilter: { kind: 'address', id: addressId } }
        });
        await expect(detail.getByRole('button', { name: '归档', exact: true })).toBeVisible();

        await page.getByRole('combobox', { name: '收件箱分类' }).selectOption('updates');
        const row = page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' });
        await row.getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
        await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
        await expect(panel.getByText('已有手动分类，保留当前设置。')).toBeVisible();
        await row.getByLabel('选择E2E Inbox Welcome').check();
        await page.getByRole('button', { name: '更改收件分类' }).click();
        const refreshGate = Promise.withResolvers<void>();
        delayUpdatesRefresh = refreshGate.promise;
        try {
          await page.getByRole('menuitem', { name: '恢复自动分类', exact: true }).click();
          await expect(apply).toBeVisible();
          await expect(row).toBeVisible();
          const archiveRestored = page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate'));
          await detail.getByRole('button', { name: '归档', exact: true }).click();
          const result = await archiveRestored;
          expect(result.status()).toBe(200);
          expect(result.request().postDataJSON().scope).toMatchObject({ category: 'primary', identityFilter: { kind: 'address', id: addressId } });
        } finally {
          refreshGate.resolve();
        }
        await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
        const archiveUrl = `/?folder=archive&q=unmatched&message=e2e-inbox-message&identity=address%3A${addressId}`;
        await page.goto(archiveUrl);
        await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
        const unarchivedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
          headers: { origin: new URL(page.url()).origin },
          data: { action: 'unarchive', ids: ['e2e-inbox-message'], threadKeys: [], scope: { section: 'archive', identityFilter: { kind: 'address', id: addressId }, threadScope: 'selected' } }
        });
        expect(unarchivedElsewhere.status()).toBe(200);
        await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
        const [rearchived] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate')),
          detail.getByRole('button', { name: '归档', exact: true }).click()
        ]);
        expect(rearchived.status()).toBe(200);
        expect(rearchived.request().postDataJSON()).toMatchObject({
          action: 'archive', scope: { section: 'inbox', category: 'all', identityFilter: { kind: 'address', id: addressId } }
        });
        await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
        await expect(page).toHaveURL(/message=e2e-inbox-message/u);
        await detail.getByRole('button', { name: '展开专注阅读', exact: true }).click();
        const focused = page.getByRole('dialog', { name: 'E2E Inbox Welcome', exact: true });
        await focused.getByRole('button', { name: '移回收件箱', exact: true }).click();
        await expect(page).not.toHaveURL(/message=e2e-inbox-message/u);
        await expect(focused).toBeHidden();
        await expect(detail.getByText('选择一封邮件开始阅读')).toBeVisible();
        const subject = detail.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true });

        for (const external of [true, false]) {
          await page.goto(`/?${query}&message=e2e-inbox-message`);
          await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
          await apply.click();
          await expect(panel.getByText(/已有手动分类|已应用分类/u)).toBeVisible();
          const headers = { origin: new URL(page.url()).origin };
          const metadataPath = '/api/workspace/messages/e2e-inbox-message';
          const ignoreTrashedMetadataError = (message: import('@playwright/test').ConsoleMessage) => {
            if (message.type() !== 'error' || !/Failed to load resource.*404/u.test(message.text()) ||
              !message.location().url.endsWith(metadataPath)) return;
            const index = consoleErrors.lastIndexOf(message.text());
            if (index >= 0) consoleErrors.splice(index, 1);
          };
          if (external) page.on('console', ignoreTrashedMetadataError);
          try {
            if (external) {
              const trashed = await page.request.delete(metadataPath, { headers });
              expect(trashed.status()).toBe(200);
              const missing = page.waitForResponse((response) => response.request().method() === 'GET' &&
                response.url().endsWith(metadataPath) && response.status() === 404);
              await page.evaluate(() => {
                const channel = new BroadcastChannel('flaremail-workspace-v1');
                channel.postMessage({ type: 'mailbox-refresh', id: 'e2e-inbox-message' });
                channel.close();
              });
              await missing;
            } else {
              await detail.getByRole('button', { name: '移入垃圾箱', exact: true }).click();
              const confirm = page.getByRole('dialog', { name: '移入垃圾箱？', exact: true });
              await confirm.getByRole('button', { name: '移入垃圾箱', exact: true }).click();
            }
            await expect(page).not.toHaveURL(/message=e2e-inbox-message/u);
            await expect(subject).toBeHidden();
          } finally {
            if (external) page.off('console', ignoreTrashedMetadataError);
            const restored = await page.request.post('/api/workspace/trash/e2e-inbox-message', { headers });
            if (restored.status() === 404) {
              expect((await page.request.get('/api/workspace/messages/e2e-inbox-message')).status()).toBe(200);
            } else {
              expect(restored.status()).toBe(200);
            }
            expect((await restore()).status()).toBe(200);
          }
        }

        const headers = { origin: new URL(page.url()).origin };
        const labelName = `E2E Retained Reader ${crypto.randomUUID().slice(0, 8)}`;
        const createdLabel = await page.request.post('/api/workspace/labels', { headers, data: { name: labelName } });
        expect(createdLabel.status()).toBe(201);
        const { data: { label: { id: labelId } } } = await createdLabel.json();
        const labelPath = `/api/workspace/labels/${labelId}`;
        try {
          const applied = await page.request.put(`${labelPath}/messages`, {
            headers, data: { kind: 'workspace', id: 'e2e-inbox-message' }
          });
          expect(applied.status()).toBe(200);
          await page.goto(`/?${query}&message=e2e-inbox-message`);
          await detail.getByRole('button', { name: '展开专注阅读', exact: true }).click();
          await focused.getByRole('tab', { name: '分类建议', exact: true }).click();
          const externalCategory = await page.request.patch('/api/workspace/mailbox/categories', {
            headers,
            data: { ids: ['e2e-inbox-message'], category: 'updates', scope: { section: 'inbox', identityFilter: null, category: 'all' } }
          });
          expect(externalCategory.status()).toBe(200);
          await page.evaluate(() => {
            const channel = new BroadcastChannel('flaremail-workspace-v1');
            channel.postMessage({ type: 'mailbox-refresh', id: 'e2e-inbox-message' });
            channel.close();
          });
          await expect(focused.getByText('已有手动分类，保留当前设置。')).toBeVisible();
          const manageLabels = focused.getByRole('button', { name: '管理标签', exact: true });
          const labels = page.getByRole('dialog', { name: '管理标签', exact: true });
          const checkbox = labels.getByRole('checkbox', { name: labelName, exact: true });
          await manageLabels.click();
          await expect(checkbox).toBeChecked();
          const [labelRefresh] = await Promise.all([
            page.waitForResponse((response) => response.request().method() === 'GET' && response.url().endsWith('/api/workspace/messages/e2e-inbox-message')),
            checkbox.uncheck()
          ]);
          expect(labelRefresh.status()).toBe(200);
          const { data: { message: refreshed } } = await labelRefresh.json();
          expect(refreshed.inboxCategoryOverride).toBe('updates');
          expect(refreshed.userLabels).not.toContainEqual({ id: labelId, name: labelName });
          await expect(checkbox).not.toBeChecked();
          await labels.getByRole('button', { name: '关闭', exact: true }).click();
          await manageLabels.click();
          await expect(checkbox).not.toBeChecked();
          const newLabel = labels.getByRole('button', { name: '新建标签', exact: true });
          const editor = page.getByRole('dialog', { name: '新建标签', exact: true });
          await newLabel.press('Enter');
          await editor.getByRole('button', { name: '取消', exact: true }).press('Enter');
          await expect(manageLabels).toBeFocused();
          await manageLabels.press('Enter');
          await newLabel.press('Enter');
          const addedName = `${labelName} New`;
          await editor.getByRole('textbox', { name: '标签名称', exact: true }).fill(addedName);
          const created = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/workspace/labels'));
          await editor.getByRole('button', { name: '保存', exact: true }).press('Enter');
          const added = await created;
          expect(added.status()).toBe(201);
          const { data: { label: { id: addedId } } } = await added.json();
          try {
            await expect(manageLabels).toBeFocused();
            await manageLabels.press('Enter');
            await expect(labels.getByRole('checkbox', { name: addedName, exact: true })).toBeChecked();
            await page.keyboard.press('Escape');
          } finally {
            expect((await page.request.delete(`/api/workspace/labels/${addedId}`, { headers })).status()).toBe(200);
          }
          await focused.getByRole('button', { name: '关闭专注阅读', exact: true }).click();
        } finally {
          expect((await page.request.delete(labelPath, { headers })).status()).toBe(200);
        }

        const externalArchive = await page.request.post('/api/workspace/mailbox/mutate', {
          headers: { origin: new URL(page.url()).origin },
          data: { action: 'archive', ids: ['e2e-inbox-message'], threadKeys: [], scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' } }
        });
        expect(externalArchive.status()).toBe(200);
        await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
        await detail.getByRole('button', { name: '移回收件箱', exact: true }).click();
        await expect(detail.getByRole('button', { name: '归档', exact: true })).toBeVisible();
      } else {
        await expect(page).not.toHaveURL(/message=e2e-inbox-message/u);
        await page.goBack();
        await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
        const unarchive = await page.request.post('/api/workspace/mailbox/mutate', {
          headers: { origin: new URL(page.url()).origin },
          data: { action: 'unarchive', ids: ['e2e-inbox-message'], threadKeys: [], scope: { section: 'archive', identityFilter: null, threadScope: 'selected' } }
        });
        expect(unarchive.status()).toBe(200);
      }
      expect((await restore()).status()).toBe(200);
    }

    await assertNoHorizontalOverflow(page);
    await assertNoConsoleErrors(consoleErrors);
    await page.unrouteAll({ behavior: 'wait' });
  });
}

for (const change of ['refresh', 'bulk reclassification']) {
  categoryConfirmationTest(`inbox does not retain an unopened split preview at mobile width (${change})`, async ({ page, consoleErrors }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.setItem('flaremail-layout-v1', JSON.stringify({ readingLayout: 'split' }));
    });
    let removed = false;
    if (change === 'refresh') await page.route('**/api/workspace/mailbox?**', async (route) => {
      if (!removed || !new URL(route.request().url()).searchParams.get('q')) return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      body.data.page.messages = [];
      body.data.page.searchTotal = 0;
      await route.fulfill({ response, json: body });
    });
    await login(page);
    await page.goto(`/?folder=inbox&category=primary&q=${encodeURIComponent('subject:"E2E Inbox Welcome"')}`);
    const row = page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' });
    await expect(row).toBeVisible();
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail).toBeHidden();
    const requests: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'GET' && path === '/api/workspace/messages/e2e-inbox-message') requests.push(path);
    });
    if (change === 'refresh') {
      removed = true;
      await page.evaluate(() => {
        const channel = new BroadcastChannel('flaremail-workspace-v1');
        channel.postMessage({ type: 'mailbox-refresh' });
        channel.close();
      });
    } else {
      await row.getByLabel('选择E2E Inbox Welcome').check();
      await page.getByRole('button', { name: '更改收件分类' }).click();
      await page.getByRole('menuitem', { name: '服务通知', exact: true }).click();
    }
    await expect(row).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(detail.getByText('选择一封邮件开始阅读')).toBeVisible();
    await expect(detail.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toHaveCount(0);
    expect(requests).toEqual([]);
    await assertNoConsoleErrors(consoleErrors);
  });
}

categoryConfirmationTest('archiving a visible row respects the inbox category after a flag change', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) <= 900, 'The split view must show the list next to the reader.');
  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  const messageId = 'e2e-inbox-message';
  await page.goto(`/?folder=inbox&category=primary&message=${messageId}`);
  await expect(page.getByRole('listitem').getByRole('button', { name: /E2E Inbox Welcome/u })).toBeVisible();
  const detail = page.getByRole('region', { name: '邮件详情' });
  const flagsPath = `/api/workspace/messages/${messageId}/flags`;
  const gate = Promise.withResolvers<void>();
  await page.route(`**${flagsPath}`, async (route) => {
    if ('starred' in route.request().postDataJSON()) await gate.promise;
    await route.continue();
  });
  const headers = { origin: new URL(page.url()).origin };
  const { data: { message } } = await (await page.request.get(`/api/workspace/messages/${messageId}`)).json();
  try {
    const flag = page.waitForRequest((request) => request.url().endsWith(flagsPath) && 'starred' in request.postDataJSON());
    await detail.getByRole('button', { name: message.starred ? '取消星标' : '加星', exact: true }).click();
    await flag;
    const reclassified = await page.request.patch('/api/workspace/mailbox/categories', { headers,
      data: { ids: [messageId], category: 'updates', scope: { section: 'inbox', identityFilter: null, category: 'primary' } } });
    expect(reclassified.status()).toBe(200);
    const archived = page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate'));
    await detail.getByRole('button', { name: '归档', exact: true }).click();
    const response = await archived;
    expect(response.request().postDataJSON().scope.category).toBe('primary');
    expect(response.status()).toBe(404);
    expect((await response.json()).error.code).toBe('MAILBOX_MESSAGE_NOT_FOUND');
  } finally {
    gate.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await page.request.patch(flagsPath, { headers, data: { starred: message.starred } });
  }
});

categoryConfirmationTest('Back reloads a category saved after selecting another email', async ({ page }) => {
  test.skip((page.viewportSize()?.width ?? 0) <= 900, 'The split view must show the list next to the reader.');
  await page.route(`**${path}*`, (route) => route.fulfill({ json: { ok: true, data: { status: 'ready', analysis: {
    summary: 'Category change in progress', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN',
    suggestion: { category: 'updates', confidence: 0.9, reason: 'Service update' }
  } } } }));
  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  const search = encodeURIComponent('subject:"E2E HTML Safety"');
  await page.goto(`/?folder=inbox&q=${search}&message=e2e-inbox-message`);
  const panel = page.getByRole('region', { name: title });
  await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
  const stored = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/workspace/mailbox/categories', async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    stored.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await panel.getByRole('button', { name: '确认应用此分类' }).click();
    await stored.promise;
    await page.getByRole('listitem').getByRole('button', { name: /E2E HTML Safety/u }).click();
    await expect(page.getByRole('heading', { name: 'E2E HTML Safety', exact: true })).toBeVisible();
    const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workspace/mailbox');
    release.resolve();
    await refreshed;
    await page.goBack();
    await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
    await expect(panel.getByText('已有手动分类，保留当前设置。')).toBeVisible();
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const change of ['bulk refresh', 'late not-found response']) {
  test(`Back rechecks a retained message after a ${change}`, async ({ page }) => {
    test.skip((page.viewportSize()?.width ?? 0) <= 900, 'The split view must show the list next to the retained message.');
    await login(page);
    await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
    const messageId = 'e2e-inbox-message';
    const metadataPath = `/api/workspace/messages/${messageId}`;
    const search = encodeURIComponent('subject:"E2E HTML Safety"');
    await page.goto(`/?folder=inbox&q=${search}&message=${messageId}`);
    await expect(page.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeVisible();
    const announce = (id?: string) => page.evaluate((messageId) => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh', id: messageId });
      channel.close();
    }, id);
    const missing = () => page.waitForResponse((response) => new URL(response.url()).pathname === metadataPath && response.status() === 404);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let delay = change === 'late not-found response';
    await page.route(`**${metadataPath}`, async (route) => {
      if (delay) {
        delay = false;
        started.resolve();
        await release.promise;
      }
      await route.fulfill({ status: 404, json: {
        ok: false, error: { code: 'MESSAGE_NOT_FOUND', message: 'Removed in another tab' }, requestId: 'fake-removed-message'
      } });
    });

    try {
      if (change === 'late not-found response') {
        await announce(messageId);
        await started.promise;
      }
      await page.getByRole('listitem').getByRole('button', { name: /E2E HTML Safety/u }).click();
      const currentHeading = page.getByRole('heading', { name: 'E2E HTML Safety', exact: true });
      await expect(currentHeading).toBeVisible();
      if (change === 'bulk refresh') {
        const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workspace/mailbox');
        await announce();
        await refreshed;
      } else {
        const refresh = missing();
        release.resolve();
        await (await refresh).finished();
      }
      await expect(currentHeading).toBeVisible();
      const rechecked = missing();
      await page.goBack();
      await rechecked;
      await expect(page).not.toHaveURL(/message=e2e-inbox-message/u);
      await expect(page.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeHidden();
    } finally { release.resolve(); }
  });
}

test('cached AI suggestion matching the current category needs no confirmation', { tag: '@ci-core' }, async ({ page, consoleErrors }) => {
  const messageUrl = '/messages/e2e-bulk-02?folder=inbox';
  let posts = 0;
  await page.route('**/api/workspace/messages/e2e-bulk-02/ai*', async (route) => {
    if (route.request().method() === 'POST') posts++;
    await route.fulfill({ json: { ok: true, data: { status: 'ready', analysis: {
      summary: 'Synthetic cached analysis', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN',
      suggestion: { category: 'primary', confidence: 0.98, reason: 'Synthetic category explanation' }
    } } } });
  });
  await loginBeforeStandaloneReader(page);
  const panel = page.getByRole('region', { name: title });
  await page.goto(messageUrl, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(messageUrl);
  await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
  await expect(panel.getByText('当前分类：主要往来', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '确认应用此分类' })).toHaveCount(0);
  await expect(panel.getByText('当前分类与 AI 建议一致。')).toBeVisible();
  await expect(panel.getByText('Synthetic category explanation')).toBeVisible();
  expect(posts).toBe(0);
  await assertNoConsoleErrors(consoleErrors);
});

test('AI accessible summary, explicit category application and cached refresh', async ({ page, consoleErrors }, info) => {
  let generations = 0;
  let cached = false;
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'POST') { generations++; cached = true; }
    await route.fulfill({ json: { ok: true, data: cached ? { status: 'ready', truncated: true, analysis: {
      summary: '会议邀请：请确认参会。<script>window.aiInjected = true</script>', keyPoints: ['会议地点待确认'], actionItems: ['确认参会'], dates: ['November 12'], language: 'zh-CN',
      suggestion: { category: 'updates', confidence: 0.8, reason: '会议安排更新' }
    } } : { status: 'empty', analysis: null }, requestId: 'fake-ai' } });
  });
  await login(page);
  const restoreAutomatic = () => page.request.patch('/api/workspace/mailbox/categories', {
    headers: { origin: new URL(page.url()).origin },
    data: { ids: ['e2e-inbox-message'], category: null, scope: { section: 'inbox', identityFilter: null, category: 'all' } }
  });
  expect((await restoreAutomatic()).status()).toBe(200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.mail-list-panel').getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' }).getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  const panel = page.getByRole('region', { name: title });
  const toggle = panel.getByRole('button', { name: '邮件 AI', exact: true });
  await expect(panel.getByRole('button', { name: '同意并生成分析' })).toBeVisible();
  await toggle.focus(); await page.keyboard.press('Enter');
  await expect(panel.getByRole('button', { name: '同意并生成分析' })).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('button', { name: '同意并生成分析' })).toBeVisible();
  expect(generations).toBe(0);
  const generate = panel.getByRole('button', { name: '同意并生成分析' });
  if (!info.project.use.isMobile) {
    await panel.getByRole('button', { name: '关于 AI 分析' }).hover();
    await expect(panel.getByRole('tooltip')).toBeVisible();
    await generate.press('Enter');
  } else {
    await generate.click();
  }
  const consent = page.getByRole('dialog', { name: '关于 AI 分析' });
  await expect(consent.getByRole('button', { name: '关闭' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(consent).toBeHidden();
  await expect(generate).toBeFocused();
  await expect(page).toHaveURL(/message=e2e-inbox-message/u);
  expect(generations).toBe(0);
  await confirmAnalysis(page, panel.getByRole('button', { name: '同意并生成分析', exact: true }), '同意并生成分析');
  await expect(toggle).toBeFocused();
  await expect(panel.getByText('会议邀请：', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => 'aiInjected' in window)).toBe(false);
  const summaryTab = panel.getByRole('tab', { name: '摘要', exact: true });
  await expect(summaryTab).toHaveAttribute('aria-selected', 'true');
  await summaryTab.focus();
  const shortcutsAllowed = await summaryTab.evaluate((tab) => ['ArrowLeft', 'ArrowRight'].every((key) =>
    tab.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true }))));
  expect(shortcutsAllowed).toBe(true);
  await expect(summaryTab).toHaveAttribute('aria-selected', 'true');
  await summaryTab.press('ArrowRight');
  await expect(panel.getByRole('tab', { name: '分类建议', exact: true })).toBeFocused();
  await expect(panel.getByRole('tabpanel', { name: '分类建议', exact: true })).toBeVisible();
  expect(generations).toBe(1);
  await panel.getByRole('button', { name: '确认应用此分类' }).click();
  await expect(panel.getByText(/已有手动分类|已应用分类/u)).toBeVisible();
  expect((await restoreAutomatic()).status()).toBe(200);
  await page.evaluate(() => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.postMessage({ type: 'mailbox-refresh', id: 'e2e-inbox-message' });
    channel.close();
  });
  await expect(panel.getByRole('button', { name: '确认应用此分类' })).toBeVisible();
  await panel.getByRole('button', { name: '确认应用此分类' }).click();
  await expect(panel.getByText(/已有手动分类|已应用分类/u)).toBeVisible();
  expect(generations).toBe(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText('会议邀请：', { exact: false })).toBeVisible();
  expect(generations).toBe(1);
  await assertNoHorizontalOverflow(page);
  const accessibility = await new AxeBuilder({ page }).include('.message-content').analyze();
  expect(accessibility.violations).toEqual([]);
  await mkdir('/tmp/flaremail-ai-evidence', { recursive: true });
  await page.screenshot({ path: `/tmp/flaremail-ai-evidence/${info.project.name}-summary.png` });
  await assertNoConsoleErrors(consoleErrors);
});

test('AI disabled state does not generate and standalone reader shares the panel', async ({ page, consoleErrors }) => {
  let posts = 0;
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'POST') posts++;
    await route.fulfill({ json: { ok: true, data: { status: 'disabled', analysis: null }, requestId: 'fake-ai' } });
  });
  await loginBeforeStandaloneReader(page);
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  await expect(panel.getByText('AI 默认关闭', { exact: false })).toBeVisible();
  const toggle = panel.getByRole('button', { name: title, exact: true });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByRole('button', { name: '关于 AI 分析' })).toBeVisible();
  const body = page.locator('.message-plain-body');
  await expect(body).toContainText('isolated local D1');
  await expect(body).toHaveCSS('font-size', '16px');
  await expect(body).toHaveCSS('line-height', '26px');
  const top = await body.evaluate(node => {
    const first = document.createRange();
    first.setStart(node.firstChild!, 0);
    first.setEnd(node.firstChild!, 1);
    return first.getBoundingClientRect().top;
  });
  expect(top).toBeLessThanOrEqual(page.viewportSize()!.width <= 640 ? 240 : 268);
  await toggle.press('Enter');
  await expect(panel.getByText(/请由 Owner/u)).toBeVisible();
  await toggle.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByRole('button', { name: '同意并生成分析' })).toHaveCount(0);
  expect(posts).toBe(0);
  await assertNoHorizontalOverflow(page); await assertNoConsoleErrors(consoleErrors);
});

test('AI accessible error recovery requires consent and prevents duplicate generation while loading', async ({ page, consoleErrors }) => {
  let posts = 0;
  let reads = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => release = resolve);
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'GET') {
      if (reads++ === 0) {
        await route.fulfill({ json: { ok: true, data: { status: 'processing', analysis: null }, requestId: 'fake-ai' } });
        return;
      }
      await route.fulfill({ status: 409, json: { ok: false, error: { code: 'AI_CACHE_INVALID', message: 'Invalid cache' }, requestId: 'fake-ai' } }); return;
    }
    posts++;
    expect(route.request().postDataJSON()).toMatchObject({ regenerate: true });
    if (posts === 1) {
      await gate;
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'AI_PROVIDER_UNAVAILABLE', message: 'Unavailable' }, requestId: 'fake-ai' } }); return;
    }
    await route.fulfill({ json: { ok: true, data: { status: 'ready', analysis: { summary: '已恢复分析', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null } }, requestId: 'fake-ai' } });
  });
  await login(page);
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  await panel.getByRole('button', { name: '刷新分析状态', exact: true }).press('Enter');
  await expect(panel.getByRole('button', { name: '邮件 AI', exact: true })).toBeFocused();
  await expect(panel.getByRole('alert')).toContainText('AI_CACHE_INVALID'); expect(posts).toBe(0);
  const regenerate = panel.getByRole('button', { name: '同意重新生成' });
  await confirmAnalysis(page, regenerate, '同意重新生成');
  await expect(panel.getByRole('status')).toContainText('正在读取或生成');
  await expect(regenerate).toBeDisabled(); expect(posts).toBe(1);
  release?.();
  await expect(panel.getByRole('alert')).toContainText('AI_PROVIDER_UNAVAILABLE');
  await confirmAnalysis(page, regenerate, '同意重新生成'); await expect(panel.getByText('已恢复分析')).toBeVisible(); expect(posts).toBe(2);
  await panel.getByRole('tab', { name: '分类建议', exact: true }).click();
  await expect(panel.getByText('没有可靠的分类建议。')).toBeVisible();
  await assertNoConsoleErrors(consoleErrors.filter((text) => !/Failed to load resource.*(?:409|503)/u.test(text)));
});

test('failed AI status refresh keeps regeneration disabled while a cached analysis is refreshing', async ({ page }) => {
  let reads = 0;
  await page.route(`**${path}*`, async (route) => {
    expect(route.request().method()).toBe('GET');
    if (++reads === 2) {
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'AI_PROVIDER_UNAVAILABLE', message: 'Unavailable' }, requestId: 'fake-ai' } });
      return;
    }
    await route.fulfill({ json: { ok: true, data: { status: 'ready', refreshing: reads === 1, analysis: {
      summary: 'Cached analysis during regeneration', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null
    } }, requestId: 'fake-ai' } });
  });
  await login(page);
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  const regenerate = panel.getByRole('button', { name: '同意重新生成' });
  const refresh = panel.getByRole('button', { name: '刷新分析状态' });
  await expect(regenerate).toBeDisabled();
  await refresh.click();
  await expect(panel.getByRole('alert')).toContainText('AI_PROVIDER_UNAVAILABLE');
  await expect(regenerate).toBeDisabled();
  await expect(panel.getByText('Cached analysis during regeneration')).toBeVisible();
  await refresh.click();
  await expect(regenerate).toBeEnabled();
});

test('AI English output, regeneration and system light/dark themes in standalone reader', async ({ page, consoleErrors }, info) => {
  let posts = 0;
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'GET') {
      expect(new URL(route.request().url()).searchParams.get('language')).toBe('en');
      await route.fulfill({ json: { ok: true, data: { status: 'empty', analysis: null }, requestId: 'fake-ai' } }); return;
    }
    posts++;
    expect(route.request().postDataJSON()).toMatchObject({ language: 'en', regenerate: posts > 1 });
    await route.fulfill({ json: { ok: true, data: { status: 'ready', analysis: { summary: `Meeting summary ${posts}`, keyPoints: [], actionItems: [], dates: [], language: 'en', suggestion: null } }, requestId: 'fake-ai' } });
  });
  await login(page);
  await page.evaluate(() => { localStorage.setItem('flaremail-locale', 'en'); localStorage.setItem('flaremail-theme', 'system'); document.cookie = 'flaremail-locale=en; Path=/'; });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const panel = page.getByRole('region', { name: 'Mail AI' });
  await confirmAnalysis(page, panel.getByRole('button', { name: 'Agree and generate analysis', exact: true }), 'Agree and generate analysis');
  await expect(panel.getByText('Meeting summary 1')).toBeVisible();
  const controlBounds = await panel.locator('.ai-header button').evaluateAll((buttons) => buttons.map((button) => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const rects = [button.getBoundingClientRect(), ...range.getClientRects()].filter((rect) => rect.width && rect.height);
    return {
      left: Math.min(...rects.map((rect) => rect.left)), right: Math.max(...rects.map((rect) => rect.right)),
      top: Math.min(...rects.map((rect) => rect.top)), bottom: Math.max(...rects.map((rect) => rect.bottom))
    };
  }));
  expect(controlBounds).toHaveLength(3);
  for (const [index, control] of controlBounds.entries()) {
    for (const next of controlBounds.slice(index + 1)) {
      const horizontal = Math.min(control.right, next.right) - Math.max(control.left, next.left);
      const vertical = Math.min(control.bottom, next.bottom) - Math.max(control.top, next.top);
      expect(horizontal <= 1 || vertical <= 1).toBe(true);
    }
  }
  await confirmAnalysis(page, panel.getByRole('button', { name: 'Agree and regenerate', exact: true }), 'Agree and regenerate');
  await expect(panel.getByText('Meeting summary 2')).toBeVisible(); expect(posts).toBe(2);
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('.message-content').analyze()).violations).toEqual([]);
  await mkdir('/tmp/flaremail-ai-evidence', { recursive: true });
  await panel.screenshot({ path: `/tmp/flaremail-ai-evidence/${info.project.name}-english-dark.png` });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(panel.getByText('Meeting summary 2')).toBeVisible();
  await assertNoConsoleErrors(consoleErrors);
});

test('AI focused reader uses the shared cached analysis without another generation', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Focused reader toggle is a desktop control.');
  let posts = 0;
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'POST') posts++;
    await route.fulfill({ json: { ok: true, data: { status: 'ready', analysis: { summary: '专注阅读缓存', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null } }, requestId: 'fake-ai' } });
  });
  await login(page);
  await page.locator('.mail-list-panel').getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' }).getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  await page.locator('#fm-open-reader-trigger').click();
  const dialog = page.getByRole('dialog', { name: 'E2E Inbox Welcome', exact: true });
  await expect(dialog.getByText('专注阅读缓存')).toBeVisible();
  expect(posts).toBe(0);
  await expect(page.getByRole('region', { name: title })).toHaveCount(1);

  const toggle = dialog.getByRole('button', { name: '邮件 AI', exact: true });
  await toggle.press('r');
  const reply = page.getByRole('dialog', { name: '回复邮件', exact: true });
  await expect(reply).toBeVisible();
  await expect(dialog).toBeHidden();
  await reply.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(reply).toBeHidden();
  await page.locator('#fm-open-reader-trigger').click();
  await dialog.getByRole('button', { name: '同意重新生成', exact: true }).click();
  const consent = page.getByRole('dialog', { name: '关于 AI 分析', exact: true });
  const closeConsent = consent.getByRole('button', { name: '关闭', exact: true });
  await closeConsent.press('f');
  const forward = page.getByRole('dialog', { name: '转发邮件', exact: true });
  await expect(forward).toHaveCount(0);
  await closeConsent.press('Escape');
  await expect(consent).toBeHidden();
  await toggle.press('f');
  await expect(forward).toBeVisible();
  await expect(dialog).toBeHidden();
  await forward.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(forward).toBeHidden();
  expect(posts).toBe(0);
  await page.locator('#fm-open-reader-trigger').click();
  await dialog.getByRole('button', { name: '关闭专注阅读', exact: true }).click();
  await expect(dialog).toBeHidden();
});


test('keeps the focused reader open when a refresh returns a row with a pending flag change', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'Focused reader toggle is a desktop control.');
  await login(page);
  const flagsPath = '/api/workspace/messages/e2e-inbox-message/flags';
  const headers = { origin: new URL(page.url()).origin };
  expect((await page.request.patch(flagsPath, { headers, data: { read: true, starred: true } })).status()).toBe(200);
  await page.goto('/?folder=inbox&filter=starred&message=e2e-inbox-message');
  await page.locator('#fm-open-reader-trigger').click();
  const focused = page.getByRole('dialog', { name: 'E2E Inbox Welcome', exact: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**${flagsPath}`, async (route) => {
    await gate;
    await route.continue();
  });
  try {
    const started = page.waitForRequest((request) => new URL(request.url()).pathname === flagsPath);
    await focused.getByRole('button', { name: '取消星标', exact: true }).click();
    await started;
    const list = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workspace/mailbox' && response.ok());
    await page.evaluate(() => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh' });
      channel.close();
    });
    await (await list).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(focused).toBeVisible();
    await expect(focused.getByRole('button', { name: '加星', exact: true })).toBeVisible();
    const finished = page.waitForResponse((response) => new URL(response.url()).pathname === flagsPath && response.ok());
    release();
    await finished;
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
    await page.request.patch(flagsPath, { headers, data: { starred: false } });
  }
});

test('explicit theme survives OS changes when browser storage writes fail', async ({ page, consoleErrors }, info) => {
  test.skip(info.project.name !== 'desktop', 'Desktop preference controls exercise the shared theme listener.');
  await login(page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.evaluate(() => {
    localStorage.setItem('flaremail-theme', 'system');
    Storage.prototype.setItem = () => { throw new DOMException('Storage unavailable', 'SecurityError'); };
  });
  await page.getByRole('button', { name: '显示偏好', exact: true }).click();
  await page.getByRole('radio', { name: '深色', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme-preference', 'dark');
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme-preference', 'dark');
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('OpenAI quota errors explain Platform billing without exposing provider messages', async ({ page, consoleErrors }) => {
  let calls = 0;
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { ok: true, data: { status: 'empty', analysis: null }, requestId: 'fake-openai-error' } });
    } else {
      calls++;
      expect(route.request().postDataJSON()).toMatchObject({ regenerate: false });
      await route.fulfill({ status: 429, json: { ok: false, error: { code: 'AI_PROVIDER_QUOTA', message: 'provider-secret-do-not-render' }, requestId: 'fake-openai-error' } });
    }
  });
  await login(page);
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  await confirmAnalysis(page, panel.getByRole('button', { name: '同意并生成分析', exact: true }), '同意并生成分析');
  await expect(panel.getByRole('alert')).toContainText('AI_PROVIDER_QUOTA');
  await expect(panel.getByRole('alert')).toContainText('OpenAI Platform');
  await expect(panel).not.toContainText('provider-secret-do-not-render');
  expect(calls).toBe(1);
  await confirmAnalysis(page, panel.getByRole('button', { name: '同意并生成分析', exact: true }), '同意并生成分析');
  await expect(panel.getByRole('alert')).toContainText('AI_PROVIDER_QUOTA');
  expect(calls).toBe(2);
  await assertNoConsoleErrors(consoleErrors.filter((text) => !/Failed to load resource.*429/u.test(text)));
});

for (const preference of ['auto', 'ja']) {
  test(`AI accessible language switch reads cache and ignores a late response (${preference})`, async ({ page, consoleErrors }) => {
    let posts = 0;
    let initialRead = false;
    let lateFinished = false;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => release = resolve);
    const payload = (summary: string, language: string) => ({ ok: true, data: {
      status: 'ready', language, analysis: { summary, keyPoints: [], actionItems: [], dates: [], language, suggestion: null }
    }, requestId: 'fake-language' });
    await page.route(`**${path}*`, async (route) => {
      if (route.request().method() === 'POST') posts++;
      const language = new URL(route.request().url()).searchParams.get('language');
      if (language === 'zh-CN') {
        initialRead = true;
        await gate;
        await route.fulfill({ json: payload('过期的旧语言响应', preference === 'auto' ? 'zh-CN' : preference) }).catch(() => {});
        lateFinished = true;
        return;
      }
      expect(language).toBe('en');
      await route.fulfill({ json: payload(preference === 'auto' ? 'Current workspace summary' : '日本語のキャッシュ', preference === 'auto' ? 'zh-CN' : preference) });
    });
    await login(page); await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
    await expect.poll(() => initialRead).toBe(true);
    await page.getByRole('combobox', { name: '切换语言', exact: true }).selectOption('en');
    const panel = page.getByRole('region', { name: 'Mail AI' });
    await expect(panel.getByText(preference === 'auto' ? 'Current workspace summary' : '日本語のキャッシュ')).toBeVisible();
    release?.();
    await expect.poll(() => lateFinished).toBe(true);
    await expect(panel).not.toContainText('过期的旧语言响应');
    expect(posts).toBe(0);
    await assertNoHorizontalOverflow(page); await assertNoConsoleErrors(consoleErrors);
  });
}

test('AI accessible generation and completed result survive same-message flag updates', async ({ page, consoleErrors }) => {
  let reads = 0;
  let posts = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => release = resolve);
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'GET') {
      reads++;
      await route.fulfill({ json: { ok: true, data: { status: 'empty', analysis: null }, requestId: 'fake-ai-flags' } }); return;
    }
    posts++;
    await gate;
    await route.fulfill({ json: { ok: true, data: { status: 'ready', analysis: {
      summary: '标记变化后保留分析', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null
    } }, requestId: 'fake-ai-flags' } }).catch(() => {});
  });
  await login(page);
  await page.locator('.mail-list-panel').getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' }).getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  const panel = page.getByRole('region', { name: title });
  await confirmAnalysis(page, panel.getByRole('button', { name: '同意并生成分析', exact: true }), '同意并生成分析');
  await expect.poll(() => posts).toBe(1);
  const star = page.getByRole('region', { name: '邮件详情', exact: true }).getByRole('button', { name: /^(?:加星|取消星标)$/u });
  const initialStarred = await star.getAttribute('aria-pressed') === 'true';
  const toggleStar = async (starred: boolean) => {
    const updated = page.waitForResponse((response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/workspace/messages/e2e-inbox-message/flags');
    await star.click(); await updated;
    await expect(star).toHaveAttribute('aria-pressed', String(starred));
    await expect(star).toBeEnabled();
  };
  try {
    await toggleStar(!initialStarred);
    await expect(panel.getByRole('status')).toContainText('正在读取或生成');
    release?.();
    await expect(panel.getByText('标记变化后保留分析')).toBeVisible();
    await toggleStar(initialStarred);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    await expect(panel.getByText('标记变化后保留分析')).toBeVisible();
    expect(reads).toBe(1); expect(posts).toBe(1);
  } finally { release?.(); }
  await assertNoConsoleErrors(consoleErrors);
});

test('cached summary opens automatically, shows its date and survives failed regeneration and reload', async ({ page, consoleErrors }, info) => {
  let reads = 0; let posts = 0;
  await page.route(`**${path}*`, async (route) => {
    if (route.request().method() === 'POST') {
      posts++;
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'AI_PROVIDER_UNAVAILABLE', message: 'Synthetic failure' } } }); return;
    }
    reads++;
    await route.fulfill({ json: { ok: true, data: { status: 'ready', updatedAt: Date.UTC(2026, 10, 15, 12), language: 'zh-CN', analysis: {
      summary: 'Telegram 与网页共用的缓存摘要', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null
    } } } });
  });
  await login(page); await page.goto('/messages/e2e-inbox-message?folder=inbox');
  const panel = page.getByRole('region', { name: title });
  await expect(panel.getByText('Telegram 与网页共用的缓存摘要', { exact: true })).toBeVisible();
  const details = panel.getByRole('button', { name: '关于 AI 分析' });
  const tooltip = panel.getByRole('tooltip');
  await expect(tooltip).toBeHidden();
  if (!info.project.use.isMobile) {
    await details.hover();
    await expect(tooltip).toBeVisible();
    const button = (await details.boundingBox())!;
    const hint = (await tooltip.boundingBox())!;
    const x = button.x + button.width / 2;
    await page.mouse.move(x, button.y + button.height + 4, { steps: 8 });
    await expect(tooltip).toBeVisible();
    await page.mouse.move(x, hint.y + hint.height / 2, { steps: 8 });
    await expect(tooltip).toBeVisible();
    const summaryTab = panel.getByRole('tab', { name: '摘要', exact: true });
    await details.focus();
    await summaryTab.focus();
    await expect(tooltip).toBeVisible();
    await details.focus();
    await page.mouse.move(0, 0);
    await expect(tooltip).toBeVisible();
    await summaryTab.focus();
    await expect(tooltip).toBeHidden();
    await details.hover();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
  }
  await details.click();
  await expect(tooltip).toContainText(/生成时间.*2026.*AI 结果可能有误/u);
  await details.press('Escape');
  await expect(tooltip).toBeHidden();
  await details.press('Enter');
  await expect(tooltip).toBeVisible();
  await details.press('Escape');
  await expect(tooltip).toBeHidden();
  expect(reads).toBeGreaterThan(0); expect(posts).toBe(0);
  await confirmAnalysis(page, panel.getByRole('button', { name: '同意重新生成', exact: true }), '同意重新生成');
  await expect(panel.getByRole('alert')).toContainText('AI_PROVIDER_UNAVAILABLE');
  await expect(panel.getByText('Telegram 与网页共用的缓存摘要', { exact: true })).toBeVisible();
  await page.reload();
  await expect(panel.getByText('Telegram 与网页共用的缓存摘要', { exact: true })).toBeVisible(); expect(posts).toBe(1);
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('.message-content').analyze()).violations).toEqual([]);
  await mkdir('/tmp/flaremail-ai-evidence', { recursive: true });
  await page.screenshot({ path: `/tmp/flaremail-ai-evidence/${info.project.name}-automatic-cache.png` });
  await assertNoConsoleErrors(consoleErrors.filter((text) => !/Failed to load resource.*503/u.test(text)));
});

test('AI details keep the toolbar reachable in short viewports', async ({ page }) => {
  await page.route(`**${path}*`, (route) => route.fulfill({ json: { ok: true, data: {
    status: 'ready', updatedAt: Date.UTC(2026, 10, 15, 12), analysis: {
      summary: 'Cached analysis in a short viewport', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN', suggestion: null
    }
  } } }));
  await login(page);
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  const details = panel.getByRole('button', { name: '关于 AI 分析' });
  const regenerate = panel.getByRole('button', { name: '同意重新生成' });
  await expect(regenerate).toBeVisible();
  const bounds = (await details.boundingBox())!;
  await page.setViewportSize({ width: page.viewportSize()!.width, height: Math.ceil(bounds.y + bounds.height + 12) });
  await details.focus();
  const tooltip = panel.getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  await expect.poll(async () => {
    const hint = (await tooltip.boundingBox())!;
    const trigger = (await details.boundingBox())!;
    return Math.abs(hint.y + hint.height - trigger.y) <= 1;
  }).toBe(true);
  await regenerate.click();
  const confirmation = page.getByRole('dialog', { name: '关于 AI 分析' });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();

  await page.setViewportSize({ width: 320, height: 720 });
  await page.addStyleTag({ content: '.ai-panel [role="tooltip"] { font-size: 36px; line-height: 2; }' });
  const tallHintTrigger = (await details.boundingBox())!;
  const shortHeight = Math.ceil(2 * tallHintTrigger.y + tallHintTrigger.height + 24);
  await page.setViewportSize({ width: 320, height: shortHeight });
  await details.focus();
  await expect.poll(async () => {
    const hint = await tooltip.boundingBox();
    const trigger = (await details.boundingBox())!;
    return Boolean(hint && Math.abs(hint.y - trigger.y - trigger.height) <= 1 && hint.y + hint.height <= shortHeight - 7);
  }).toBe(true);
  expect(await tooltip.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await details.press('End');
  await expect.poll(() => tooltip.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1);
  await expect(details).toBeFocused();
  await details.press('Home');
  await expect.poll(() => tooltip.evaluate((element) => element.scrollTop)).toBe(0);
  await regenerate.click();
  await expect(confirmation).toBeVisible();
});

test('six purpose categories support keyboard navigation and retired deep links', async ({ page, consoleErrors }, info) => {
  await login(page);
  const tabs = page.getByRole('tablist', { name: '收件箱分类', exact: true });
  const picker = page.getByRole('combobox', { name: '收件箱分类' });
  if (await picker.isVisible()) {
    await expect(tabs).toHaveCount(0);
    await expect(picker.locator('option')).toHaveText(['全部', '主要往来', '交易账务', '账号安全', '服务通知', '订阅资讯', '营销推广']);
    await picker.focus();
    await picker.press('End');
    await expect(picker).toBeFocused();
    await expect(picker).toHaveValue('promotions');
    await page.goto('/?folder=inbox&category=social');
    await expect(picker).toHaveValue('updates');
    await expect(picker).toBeInViewport();
  } else {
    await expect(tabs.getByRole('tab')).toHaveCount(7);
    for (const name of ['主要往来', '交易账务', '账号安全', '服务通知', '订阅资讯', '营销推广']) {
      await expect(tabs.getByRole('tab', { name, exact: true })).toHaveCount(1);
    }
    const all = tabs.getByRole('tab', { name: '全部', exact: true });
    await all.focus(); await all.press('End');
    await expect(tabs.getByRole('tab', { name: '营销推广', exact: true })).toBeFocused();
    await expect(tabs.getByRole('tab', { name: '营销推广', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goto('/?folder=inbox&category=social');
    const selected = tabs.getByRole('tab', { name: '服务通知', exact: true });
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => selected.evaluate((element) => {
      const tab = element.getBoundingClientRect(); const strip = element.parentElement!.getBoundingClientRect();
      return tab.left >= strip.left - 1 && tab.right <= strip.right + 1;
    })).toBe(true);
  }
  await assertNoHorizontalOverflow(page); await assertNoConsoleErrors(consoleErrors);
  await mkdir('/tmp/flaremail-ai-evidence', { recursive: true });
  await page.screenshot({ path: `/tmp/flaremail-ai-evidence/${info.project.name}-categories.png` });
});

test('reader translation waits for consent and keeps the original readable @ci-core', async ({ page }) => {
  const translationPath = `**${path}/translate`;
  const targets: string[] = [];
  const provider = Promise.withResolvers<void>();
  const literalResult = '<img src=x onerror="window.translationInjected=true"> 読みやすい訳文。';
  await page.route(`**${path}?*`, (route) => route.fulfill({ json: { ok: true, data: { status: 'empty', analysis: null } } }));
  await page.route(translationPath, async (route) => {
    const { language } = route.request().postDataJSON();
    targets.push(language);
    if (targets.length === 1) {
      await provider.promise;
      await route.fulfill({ json: { ok: true, data: { text: literalResult, language, truncated: true } } });
    } else {
      await route.fulfill({ status: 422, json: { ok: false, error: { code: 'AI_BODY_EMPTY', message: 'No text' } } });
    }
  });
  await login(page);
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const ai = page.getByRole('region', { name: title });
  const original = page.locator('.message-body');
  const tab = ai.getByRole('tab', { name: '翻译', exact: true });
  await expect(tab).toBeVisible();
  await expect(original).toContainText('This message is seeded in the isolated local D1 database.');
  await ai.getByRole('tab', { name: '摘要', exact: true }).press('ArrowRight');
  await expect(tab).toBeFocused();
  const panel = ai.getByRole('tabpanel', { name: '翻译', exact: true });
  const language = panel.getByRole('combobox', { name: '目标语言' });
  await expect(language).toHaveValue('zh-CN');
  await language.selectOption('ja');

  const translate = panel.getByRole('button', { name: '翻译正文' });
  const consent = page.getByRole('dialog', { name: '使用 AI 翻译' });
  await translate.click();
  await expect(consent).toContainText('外部 AI 服务商');
  expect(targets).toEqual([]);
  await consent.getByRole('button', { name: '取消', exact: true }).click();
  await expect(translate).toBeFocused();
  expect(targets).toEqual([]);

  try {
    await translate.click();
    await consent.getByRole('button', { name: '同意并翻译' }).click();
    await expect(panel.getByRole('status')).toHaveText('正在翻译正文…');
    await expect(tab).toBeFocused();
    await expect(language).toBeDisabled();
  } finally { provider.resolve(); }
  const translated = panel.getByText(literalResult, { exact: true });
  await expect(translated).toHaveAttribute('lang', 'ja');
  await expect(panel.getByText('仅翻译了正文开头', { exact: false })).toBeVisible();
  await expect(original).toContainText('This message is seeded in the isolated local D1 database.');
  expect(await translated.locator('img').count()).toBe(0);
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('.message-content').analyze()).violations).toEqual([]);

  const toggle = ai.getByRole('button', { name: title, exact: true });
  await toggle.click();
  await expect(translated).toBeHidden();
  await toggle.click();
  await expect(translated).toBeVisible();
  await language.selectOption('en');
  await expect(translated).toBeHidden();
  await translate.click();
  await consent.getByRole('button', { name: '同意并翻译' }).click();
  await expect(panel.getByRole('alert')).toContainText('这封邮件没有可翻译的正文文本');
  await language.selectOption('ja');
  await expect(translated).toBeVisible();
  expect(targets).toEqual(['ja', 'en']);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await tab.click();
  await expect(translated).toBeHidden();
  expect(targets).toEqual(['ja', 'en']);
});

test('AI cache invalidation removes the previous suggestion until an explicit status check succeeds', async ({ page }) => {
  // The category application scenario leaves a manual override on the welcome message.
  const id = 'e2e-bulk-02';
  const calls: string[] = [];
  const release = Promise.withResolvers<void>();
  await login(page);
  await page.route('**/api/workspace/mailbox/categories', (route) => {
    calls.push(route.request().method() + ' categories');
    return route.abort();
  });
  await page.route(`**/api/workspace/messages/${id}/ai*`, async (route) => {
    calls.push(route.request().method());
    if (calls.length === 2) {
      await release.promise;
      await route.fulfill({ status: 409, json: { ok: false, error: { code: 'AI_CACHE_INVALID', message: 'private-cache-detail' } } });
      return;
    }
    const first = calls.length === 1;
    await route.fulfill({ json: { ok: true, data: { status: 'ready', refreshing: first, analysis: {
      summary: first ? '旧版内容摘要' : '重新核实的摘要', keyPoints: [], actionItems: [], dates: [], language: 'zh-CN',
      suggestion: { category: 'updates', confidence: 0.92, reason: first ? '旧版建议理由' : '新建议理由' }
    } } } });
  });
  await page.goto('/?folder=inbox&message=' + id, { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  const toggle = panel.getByRole('button', { name: title, exact: true });
  const category = panel.getByRole('tab', { name: '分类建议' });
  const refresh = panel.getByRole('button', { name: '刷新分析状态' });
  const regenerate = panel.getByRole('button', { name: '同意重新生成' });
  const apply = panel.getByRole('button', { name: '确认应用此分类' });
  await expect(panel.getByText('旧版内容摘要')).toBeVisible();
  await panel.getByRole('tab', { name: '摘要' }).press('ArrowRight');
  await expect(apply).toBeEnabled();
  await expect(regenerate).toBeDisabled();
  await refresh.press('Enter');
  await expect(toggle).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button', { name: '关于 AI 分析' })).toBeFocused();
  // Chromium can add a scrollable tooltip to the tab order in a narrow reader.
  await expect(panel.getByRole('tooltip')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel.getByRole('tooltip')).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(category).toBeFocused();
  release.resolve();
  await expect(panel.getByRole('alert')).toContainText('AI_CACHE_INVALID');
  await expect(panel).not.toContainText(/旧版内容摘要|旧版建议理由|private-cache-detail|确认应用此分类/u);
  await expect(category).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(regenerate).toBeDisabled();
  await expect(panel.getByRole('tab', { name: '翻译' })).toBeVisible();
  await toggle.press('Enter');
  await toggle.press('Enter');
  expect(calls).toEqual(['GET', 'GET']);
  await refresh.press('Enter');
  await expect(panel.getByText('重新核实的摘要')).toBeVisible();
  await expect(regenerate).toBeEnabled();
  await category.click();
  await expect(panel.getByText('新建议理由')).toBeVisible();
  await expect(apply).toBeEnabled();
  expect(calls).toEqual(['GET', 'GET', 'GET']);
  await assertNoHorizontalOverflow(page);
});

test('AI cache invalidation on first read allows cancellation without generation', async ({ page }) => {
  const calls: string[] = [];
  await login(page);
  await page.route(`**${path}*`, async (route) => {
    calls.push(route.request().method());
    await route.fulfill({ status: 409, json: { ok: false, error: { code: 'AI_CACHE_INVALID', message: 'private-cache-detail' } } });
  });
  await page.goto('/messages/e2e-inbox-message?folder=inbox', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: title });
  await expect(panel.getByRole('alert')).toContainText('上次分析已失效');
  const action = panel.getByRole('button', { name: '同意重新生成' });
  await action.press('Enter');
  const consent = page.getByRole('dialog', { name: '关于 AI 分析' });
  await expect(consent).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(consent).toBeHidden();
  await expect(action).toBeFocused();
  expect(calls).toEqual(['GET']);
});

test('AI cache status errors label the previous result and preserve focus outside the panel', async ({ page }) => {
  await login(page);
  await page.evaluate(() => {
    localStorage.setItem('flaremail-locale', 'en');
    localStorage.setItem('flaremail-theme', 'dark');
    document.cookie = 'flaremail-locale=en; Path=/';
  });
  const calls: string[] = [];
  const release = Promise.withResolvers<void>();
  await page.route(`**${path}*`, async (route) => {
    calls.push(route.request().method());
    if (calls.length === 1) {
      await route.fulfill({ json: { ok: true, data: { status: 'ready', refreshing: true, analysis: {
        summary: 'Previous summary', keyPoints: [], actionItems: [], dates: [], language: 'en', suggestion: null
      } } } });
      return;
    }
    const [status, code] = [[429, 'AI_RATE_LIMITED'], [503, 'AI_PROVIDER_UNAVAILABLE'],
      [409, 'AI_AUTHORIZATION_CHANGED'], [409, 'AI_CACHE_INVALID']][calls.length - 2];
    if (code === 'AI_CACHE_INVALID') await release.promise;
    await route.fulfill({ status: Number(status), json: { ok: false, error: { code, message: 'private-provider-detail' } } });
  });
  await page.goto('/?folder=inbox&message=e2e-inbox-message', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('region', { name: 'Mail AI' });
  const refresh = panel.getByRole('button', { name: 'Refresh analysis status' });
  const regenerate = panel.getByRole('button', { name: 'Agree and regenerate' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  for (const code of ['AI_RATE_LIMITED', 'AI_PROVIDER_UNAVAILABLE', 'AI_AUTHORIZATION_CHANGED']) {
    await refresh.press('Enter');
    await expect(panel.getByRole('alert')).toContainText(code);
    await expect(panel.getByRole('alert')).toContainText('Showing the previous analysis');
    await expect(panel.getByText('Previous summary')).toBeVisible();
    await expect(panel).not.toContainText('private-provider-detail');
    await expect(regenerate).toBeDisabled();
  }
  await panel.getByRole('tab', { name: 'Category suggestion' }).click();
  await refresh.press('Enter');
  await expect(panel.getByRole('button', { name: 'Mail AI', exact: true })).toBeFocused();
  const reply = page.locator('.message-reply-actions').getByRole('button', { name: 'Reply', exact: true });
  await reply.focus();
  release.resolve();
  await expect(panel.getByRole('alert')).toContainText('AI_CACHE_INVALID');
  await expect(reply).toBeFocused();
  await expect(panel).not.toContainText(/Previous summary|private-provider-detail/u);
  await expect(regenerate).toBeDisabled();
  expect(calls).toEqual(['GET', 'GET', 'GET', 'GET', 'GET']);
  await assertNoHorizontalOverflow(page);
});
