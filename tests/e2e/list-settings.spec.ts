import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TelegramSettings, TelegramSettingsPatch, TelegramWebhookStatus } from '../../src/lib/domain/telegram-settings';
import { test, expect, login, openFolder, selectSettings, assertNoConsoleErrors, assertNoHorizontalOverflow, E2E_USERNAME, E2E_PASSWORD } from './fixtures';

async function expandQuarantine(page: Page) {
  const disclosure = page.getByRole('button', { name: '隔离区', exact: true });
  await expect(disclosure).toBeVisible();
  if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
}

async function tabTo(page: Page, target: Locator, backwards = false) {
  for (let step = 0; step < 60; step++) {
    await page.keyboard.press(backwards ? 'Shift+Tab' : 'Tab');
    if (await target.evaluate((element) => document.activeElement === element)) break;
  }
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport({ ratio: 0.99 });
  await expect(target).toHaveCSS('outline-style', 'solid');
  await expect.poll(() => target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
}

async function blurToBody(page: Page) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await expect(page.locator('body')).toBeFocused();
}

test.describe('modal feedback', () => {
  test.beforeEach(async ({}, testInfo) => {
    test.skip(!testInfo.project.name.includes('desktop'), 'Uses the desktop label controls and focused reader.');
  });

  test('preserves overlapping failures and blocks BODY shortcuts during a disabled submit', async ({ page }) => {
    await login(page);
    const url = page.url();
    const writes: string[] = [];
    let finishStar!: () => void;
    let finishLabel!: () => void;
    const star = new Promise<void>((resolve) => { finishStar = resolve; });
    const label = new Promise<void>((resolve) => { finishLabel = resolve; });
    await page.route('**/api/workspace/messages/*/flags*', async (route) => {
      const patch = route.request().postDataJSON();
      writes.push(patch.starred !== undefined ? 'star' : 'read');
      await star;
      await route.fulfill({ status: 409, json: { ok: false, error: { code: 'TEST_STAR' }, requestId: 'star-409' } });
    });
    await page.route('**/api/workspace/labels', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      writes.push('create');
      await label;
      await route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_LABEL' }, requestId: 'label-503' } });
    });

    const trigger = page.getByRole('button', { name: '新建标签' });
    const editor = page.locator('#label-editor');
    const alerts = editor.getByRole('alert');
    try {
      await page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })
        .getByRole('button', { name: /加星|取消星标/u }).press('Enter');
      await expect.poll(() => writes.length).toBe(1);
      await trigger.press('Enter');
      await editor.getByLabel('标签名称').fill('Keep both errors');
      await editor.getByRole('button', { name: '保存' }).press('Enter');
      await expect(editor.getByLabel('标签名称')).toBeDisabled();
      await blurToBody(page);
      for (const key of ['j', 'k', 'g', 's', 'g', 'i', 'c', 'Escape']) {
        await page.keyboard.press(key);
        await expect(page).toHaveURL(url);
      }
      await expect(editor).toBeVisible();
      await expect(page.locator('#compose-to')).toHaveCount(0);
      finishLabel();
      await expect(alerts).toContainText('label-503');
      finishStar();
      await expect(alerts).toHaveText([/label-503/u, /star-409/u]);
      await expect(page.locator('.toast-region [role=alert]')).toHaveCount(0);
      const dismiss = alerts.first().getByRole('button', { name: '关闭通知' });
      await expect(dismiss).toHaveAccessibleDescription(/label-503/u);
      await dismiss.press('Enter');
      await expect(alerts).toHaveCount(1);
      await expect(alerts).toContainText('star-409');
      await expect(alerts).toBeInViewport({ ratio: 0.99 });
      await alerts.getByRole('button').press('Enter');
      await expect(alerts).toHaveCount(0);
      await expect(editor).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await expect(page.locator('[role=alert]')).toHaveCount(0);
      expect(writes).toEqual(['star', 'create']);
    } finally {
      finishLabel();
      finishStar();
    }
  });

  test('keeps the parent error mounted and discards only the closed child queue', async ({ page }) => {
    const writes: string[] = [];
    await page.route('**/api/workspace/labels**', (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill({ json: { ok: true, data: { labels: [{ id: 'ui-label', name: 'UI Test' }] } } });
      }
      writes.push(route.request().method());
      return route.fulfill({ status: 503, json: { ok: false, error: { code: 'CHILD_FAILURE' } } });
    });
    await page.route('**/api/workspace/messages/*/flags*', (route) => {
      writes.push(route.request().method());
      return route.fulfill({ status: 409, json: { ok: false, error: { code: 'PARENT_FAILURE' } } });
    });
    await login(page);
    await page.locator('.mail-list-item-button').filter({ hasText: 'E2E Bulk 02' }).click();
    const expand = page.getByRole('button', { name: '展开专注阅读' });
    const reader = page.locator('[data-reader-dialog]');
    await expand.press('Enter');
    await expect(reader).toBeFocused();
    await reader.getByRole('button', { name: '加星', exact: true }).press('Enter');
    const parent = reader.getByRole('alert');
    await expect(parent).toContainText('PARENT_FAILURE');
    const original = await parent.elementHandle();
    const manage = reader.getByRole('button', { name: '管理标签' });
    await manage.press('Enter');
    const child = page.locator('#message-labels');
    await child.getByRole('checkbox', { name: 'UI Test' }).press('Space');
    await expect(child.getByRole('alert')).toContainText('CHILD_FAILURE');
    expect(await original.evaluate((element) => !!element.closest('[inert]'))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(manage).toBeFocused();
    expect(await original.evaluate((element) => element.isConnected)).toBe(true);
    await expect(parent).toBeVisible();
    await expect(page.locator('[role=alert]')).toHaveCount(1);
    await reader.getByRole('button', { name: '关闭专注阅读' }).press('Enter');
    await expect(expand).toBeFocused();
    await expect(page.locator('[role=alert]')).toHaveCount(0);
    expect(writes).toEqual(['PATCH', 'PUT']);
  });

  test('gives the mobile dialog first Escape even if focus falls back to BODY', async ({ page }) => {
    await login(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.mail-list-item-button').filter({ hasText: 'E2E Bulk 02' }).click();
    const manage = page.getByRole('button', { name: '管理标签' });
    const url = page.url();
    await manage.press('Enter');
    await expect(page.locator('#message-labels :focus')).toHaveCount(1);
    await blurToBody(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('#message-labels')).toHaveCount(0);
    await expect(page).toHaveURL(url);
    await expect(manage).toBeFocused();
    await expect(page.getByRole('button', { name: '返回邮件列表' })).toBeVisible();
  });

  test('keeps failed writes in the active dialog exactly once', async ({ page }) => {
    const writes: string[] = [];
    await page.route('**/api/workspace/labels**', async (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        return route.fulfill({ json: { ok: true, data: { labels: [{ id: 'ui-label', name: 'UI Test' }] } } });
      }
      writes.push(method);
      const status = method === 'PATCH' ? 409 : 503;
      return route.fulfill({ status, json: { ok: false, error: { code: 'TEST_FAILURE' }, requestId: 'ui-' + status } });
    });
    await login(page);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog');
    async function fail(trigger: Locator, submit: Locator, method: string, name?: string) {
      const count = writes.length;
      await trigger.press('Enter');
      if (name) await dialog.getByLabel('标签名称').fill(name);
      await submit.press('Space');
      const alert = dialog.getByRole('alert');
      await expect(alert).toContainText(method === 'PATCH' ? 'ui-409' : 'ui-503');
      await expect(alert).toBeInViewport({ ratio: 0.99 });
      await expect(page.locator('.toast-region [role=alert]')).toHaveCount(0);
      expect(await page.locator('.fm-workspace-main').evaluate((element) => !!element.closest('[inert]'))).toBe(true);
      await page.keyboard.press('Tab');
      await expect(dialog.locator(':focus')).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await expect(page.locator('[role=alert]')).toHaveCount(0);
      expect(writes.slice(count)).toEqual([method]);
    }

    await fail(button('新建标签'), button('保存'), 'POST', 'Create');
    await page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' }).getByRole('checkbox').check();
    await fail(button('批量管理标签'), button('添加到已选邮件'), 'PATCH');
    await page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' }).getByRole('checkbox').uncheck();
    await page.locator('.mail-list-item-button').filter({ hasText: 'E2E Inbox Welcome' }).click();
    await button('展开专注阅读').press('Enter');
    await expect(page.locator('[data-reader-dialog]')).toBeFocused();
    await fail(button('管理标签'), dialog.getByRole('checkbox', { name: 'UI Test' }), 'PUT');
    await expect(page.locator('[data-reader-dialog]')).toBeVisible();
    await button('关闭专注阅读').press('Enter');
    await page.route('**/api/workspace/mailbox?**', (route) => {
      if (new URL(route.request().url()).searchParams.get('label') !== 'ui-label') return route.continue();
      return route.fulfill({ json: { ok: true, data: { page: {
        folder: 'label', labelId: 'ui-label', messages: [], filter: 'all', query: '',
        deliveryStatus: null, searchTotal: 0, limit: 40, nextCursor: null, hasMore: false
      } } } });
    });
    await button('UI Test').click();
    await fail(button('重命名标签'), button('保存'), 'PATCH', 'Rename');
    await fail(button('删除标签'), dialog.getByRole('button', { name: '删除标签' }), 'DELETE');
  });

  test('routes trash failures according to whether the confirmation stays open', async ({ page }) => {
    await login(page);
    const response = await page.request.get('/api/workspace/mailbox?folder=inbox&limit=20');
    const message = (await response.json()).data.page.messages.find((item: { id: string }) => item.id === 'e2e-inbox-message');
    const writes: string[] = [];
    await page.route('**/api/workspace/trash**', async (route) => {
      if (route.request().method() === 'GET') {
        const payload = await (await route.fetch()).json();
        payload.data.items = [{ id: message.id, kind: 'workspace', deletedAt: message.sentAt, originalFolder: 'inbox', message }];
        return route.fulfill({ json: payload });
      }
      writes.push(route.request().method());
      return route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_FAILURE' }, requestId: 'trash-503' } });
    });
    // The synthetic trash row has no persisted trash body.
    await page.route('**/api/workspace/messages/e2e-inbox-message/body?**', (route) =>
      route.fulfill({ json: { ok: true, data: { body: 'Synthetic trash body', attachments: [] } } })
    );
    await openFolder(page, '垃圾箱');
    const trigger = page.getByRole('button', { name: '清空垃圾箱', exact: true });
    const dialog = page.getByRole('dialog');
    const toast = page.locator('.toast-region [role=alert]');
    await expect(trigger).toBeEnabled();
    await trigger.press('Enter');
    await dialog.getByRole('button', { name: '清空垃圾箱' }).press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('trash-503');
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(toast).toHaveCount(0);
    await page.locator('.mail-list-item-button').first().click();
    await page.getByRole('button', { name: '永久删除', exact: true }).click();
    await dialog.getByRole('button', { name: '永久删除' }).press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(toast).toContainText('trash-503');
    await expect(toast).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(1);
    expect(writes).toEqual(['POST', 'DELETE']);
  });

  test('keeps one session recovery prompt inside a retained editor', async ({ page }) => {
    await login(page);
    let writes = 0;
    await page.route('**/api/workspace/labels', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      writes++;
      return route.fulfill({ status: 401, contentType: 'text/html', body: '<html>Expired</html>' });
    });
    await page.getByRole('button', { name: '新建标签' }).press('Enter');
    const editor = page.getByRole('dialog');
    await editor.getByLabel('标签名称').fill('Keep me');
    await editor.getByRole('button', { name: '保存' }).press('Enter');
    await expect(editor.getByRole('heading', { name: '登录状态已过期' })).toBeVisible();
    await expect(page.locator('[role=alert]')).toHaveCount(1);
    await expect(editor.getByLabel('标签名称')).toHaveValue('Keep me');
    await page.setViewportSize({ width: 320, height: 223 });
    await tabTo(page, editor.getByRole('button', { name: '检查登录状态' }));
    expect(writes).toBe(1);
  });

  test('dismisses a hover or keyboard tooltip before the reader', async ({ page, consoleErrors }) => {
    await login(page);
    await page.locator('.mail-list-item-button').filter({ hasText: 'E2E Inbox Welcome' }).click();
    const trigger = page.getByRole('button', { name: '展开专注阅读' });
    const reader = page.locator('[data-reader-dialog]');
    for (const keyboard of [false, true]) {
      await trigger.press('Enter');
      await expect(reader).toBeFocused();
      const labels = reader.getByRole('button', { name: '管理标签' });
      if (keyboard) await tabTo(page, labels);
      else {
        await labels.hover();
        await expect(reader).toBeFocused();
      }
      const tooltip = reader.getByRole('tooltip').filter({ hasText: '管理标签' });
      await expect(tooltip).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(tooltip).toBeHidden();
      await expect(reader).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
    }
    await assertNoConsoleErrors(consoleErrors);
  });
});

test('keeps mail reachable by keyboard in a 320 × 223 viewport', async ({ page, consoleErrors }) => {
  await login(page);
  await page.setViewportSize({ width: 320, height: 223 });
  const panel = page.locator('.mail-list-panel');
  const row = panel.locator('.mail-list-item-button').first();
  await tabTo(page, row);
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const next = panel.getByRole('button', { name: '下一页', exact: true });
  await tabTo(page, panel.locator('.mail-list-item-button').nth(1));
  await tabTo(page, row, true);
  // Check the far end without tabbing through the other 38 rows.
  await next.focus();
  await expect(next).toBeInViewport({ ratio: 0.99 });
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '返回邮件列表' })).toBeVisible();
  const body = page.locator('.fm-detail-shell .message-plain-body').first();
  await body.scrollIntoViewIfNeeded();
  await expect(body).toBeInViewport({ ratio: 0.99 });
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('isolates the folder drawer and returns keyboard focus on Escape', async ({ page, consoleErrors }) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = page.getByRole('button', { name: '打开导航' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog');
  const workspace = page.locator('.fm-workspace-main');
  await expect(drawer).toBeVisible();
  await expect.poll(() => workspace.evaluate((element) => Boolean(element.closest('[inert]')))).toBe(true);
  await expect(drawer.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Shift+Tab');
  await expect(drawer.locator(':focus')).toHaveCount(1);
  await blurToBody(page);
  await page.keyboard.press('c');
  await expect(page.locator('#compose-to')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(await workspace.evaluate((element) => Boolean(element.closest('[inert]')))).toBe(false);
  await assertNoConsoleErrors(consoleErrors);
});

test.describe('large touch screens', () => {
  test.use({ hasTouch: true, viewport: { width: 1024, height: 768 }, reducedMotion: 'reduce' });

  test('supports comfortable targets and solid keyboard focus in both themes', async ({ page, consoleErrors, browserName }) => {
    test.skip(browserName !== 'chromium', 'Chromium emulates a coarse desktop pointer.');
    await login(page);
    const split = page.getByRole('button', { name: '显示分栏预览' });
    await page.keyboard.press('Tab');
    await split.focus();
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      await expect(split).toHaveCSS('outline-style', 'solid');
      await expect(split).toHaveCSS('outline-width', '2px');
      await expect(split).toHaveCSS('transition-duration', '0s');
    }
    const small = await page.locator('.skip-links button, .fm-touch-target:visible, .bulk-select-control:visible, #mail-identity-filter').evaluateAll((elements) =>
      elements.filter((element) => Math.min(element.getBoundingClientRect().width, element.getBoundingClientRect().height) < 44)
        .map((element) => element.getAttribute('aria-label') || element.className)
    );
    expect(small).toEqual([]);
    const first = page.locator('article.mail-list-item').first();
    await expect(first.locator('.row-actions')).toHaveCSS('opacity', '1');
    await expect(first).toHaveCSS('transition-duration', '0s');
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && request.url().includes('/flags')) writes.push(request.url());
    });
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 768 });
      const checkbox = first.getByRole('checkbox');
      await first.locator('.row-select').tap({ position: { x: 4, y: 4 } });
      await expect(checkbox).toBeChecked();
      await first.locator('.row-select').tap({ position: { x: 40, y: 40 } });
      await expect(checkbox).not.toBeChecked();
      await expect(page).not.toHaveURL(/message=/u);
      await page.locator(width > 900 ? '#fm-nav-toggle' : '#fm-mobile-toggle').tap();
      const drawer = page.locator('#mobile-navigation-drawer');
      await expect(drawer).toBeVisible();
      const undersized = await drawer.locator('button, select').evaluateAll((controls) =>
        controls.filter((control) => Math.min(control.offsetWidth, control.offsetHeight) < 44)
          .map((control) => control.getAttribute('aria-label') ?? control.textContent)
      );
      expect(undersized).toEqual([]);
      await drawer.getByRole('button', { name: '关闭', exact: true }).tap();
      await expect(drawer).toBeHidden();
    }
    expect(writes).toEqual([]);
    await assertNoHorizontalOverflow(page);
    await assertNoConsoleErrors(consoleErrors);
  });
});

test('accepts the pending search result at the 200-character query limit', async ({ page }, testInfo) => {
  test.skip(!['desktop', 'firefox-desktop', 'webkit-desktop'].includes(testInfo.project.name), 'This scenario uses the desktop search input.');
  await login(page);
  const prefix = 'from:bulk@flaremail.test';
  const suffix = 'subject:"E2E Bulk 18"';
  const query = prefix + ' '.repeat(200 - prefix.length - suffix.length) + suffix;
  const search = page.locator('#mail-search-desktop');
  const listPath = '**/api/workspace/mailbox?**';
  const matchesQuery = (request: { url(): string }) => new URL(request.url()).searchParams.get('q') === query;
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route(listPath, async (route) => {
    if (matchesQuery(route.request())) await hold;
    await route.continue().catch(() => {});
  });
  try {
    const started = page.waitForRequest(matchesQuery);
    await search.fill(' '+query);
    await started;
    await search.press('End');
    await search.press('x');
    await expect(search).toHaveValue(query);
    release();
    const rows = page.locator('.fm-list-scroll').getByRole('listitem');
    await expect(rows.filter({ hasText: 'E2E Bulk 18' })).toBeVisible();
    await expect(rows.filter({ hasText: 'E2E Bulk 19' })).toHaveCount(0);
  } finally {
    release();
    await page.unroute(listPath);
  }
});

test('trash replaces record pages, retains a failed page, and returns to the first page', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  const { data: { page: mailbox } } = await (await page.request.get('/api/workspace/mailbox?folder=inbox&limit=1')).json();
  const items = Array.from({ length: 41 }, (_, i) => ({
    id: `synthetic-trash-${i}`, kind: 'workspace', deletedAt: '2026-10-01T00:00:00Z', originalFolder: 'inbox',
    message: { ...mailbox.messages[0], id: `synthetic-trash-${i}`, subject: `Synthetic trash ${i}`, read: true }
  }));
  await page.route('**/api/workspace/messages/synthetic-trash-*/body?*', (route) => route.fulfill({ json: { ok: true, data: { body: 'Synthetic trash body', attachments: [] } } }));
  let failNext = true;
  await page.route('**/api/workspace/trash?**', async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('limit')).toBe('40');
    const second = url.searchParams.has('cursor');
    if (second && failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } });
    }
    return route.fulfill({ json: { ok: true, data: { items: second ? items.slice(40) : items.slice(0, 40), hasMore: !second, nextCursor: second ? null : 'synthetic-next', metrics: mailbox.metrics } } });
  });
  await openFolder(page, '垃圾箱');
  const list = page.locator('.fm-list-scroll');
  const rows = list.getByRole('listitem');
  const next = list.getByRole('button', { name: '下一页', exact: true });
  const previous = list.getByRole('button', { name: '上一页', exact: true });
  await expect(rows).toHaveCount(40);
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(list.getByRole('alert')).toBeVisible();
  await expect(rows).toHaveCount(40);
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Synthetic trash 40');
  await expect(next).toBeDisabled();
  await expect(previous).toBeEnabled();
  await expect(page).not.toHaveURL(/message=/u);
  await page.screenshot({ path: join(tmpdir(), `flaremail-trash-pages-${testInfo.project.name}.png`), fullPage: false });
  await previous.click();
  await expect(rows).toHaveCount(40);
  await expect(previous).toBeDisabled();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors.filter((entry) => !/^Failed to load resource: the server responded with a status of 503/u.test(entry)));
});

test('keeps English settings tabs inside their touch targets at 320px', async ({ page, consoleErrors }) => {
  await login(page);
  await page.evaluate(() => {
    localStorage.setItem('flaremail-locale', 'en');
    document.cookie = 'flaremail-locale=en; Path=/';
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/?folder=settings');
  const tabs = page.getByRole('tablist', { name: 'Settings sections' });
  await expect(tabs.getByRole('tab', { name: 'Notifications', exact: true })).toBeVisible();
  const overflowing = await tabs.getByRole('tab').evaluateAll((buttons) => buttons.filter((button) => {
    const bounds = button.getBoundingClientRect();
    const label = document.createRange();
    label.selectNodeContents(button);
    return [...label.getClientRects()].some((rect) => rect.left < bounds.left - 1 || rect.right > bounds.right + 1);
  }).map((button) => button.textContent?.trim()));
  expect(overflowing).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('settings tabs preserve drafts, save only the active fields, and support deep links and keyboard navigation', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  if (page.viewportSize()!.width >= 1024) await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/?folder=settings#settings-notifications');
  await expect(page).toHaveURL(/tab=notifications/u);
  const tabs = page.getByRole('tablist', { name: '设置分区' });
  await expect(tabs.getByRole('tab')).toHaveText(['个人资料', '通知', 'Telegram 通知', '黑名单', 'AI 设置', '集成', '诊断']);
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await tabs.getByRole('tab', { name: '个人资料', exact: true }).click();
  const original = await (await page.request.get('/api/workspace/profile')).json();
  const baseline = original.data.profile;
  const submissions: Array<Record<string, unknown>> = [];
  await page.route('**/api/workspace/profile', async (route) => {
    if (route.request().method() === 'PUT') submissions.push(route.request().postDataJSON());
    await route.continue();
  });
  const details = page.getByRole('button', { name: '更多资料', exact: true });
  const identity = page.getByRole('button', { name: '工作区身份', exact: true });
  await expect(identity).toHaveAttribute('aria-expanded', 'true');
  await expect(details).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#settings-panel-profile header').getByRole('button', { name: '保存设置' })).toBeVisible();
  await expect(page.getByLabel('职位角色')).toBeHidden();
  await expect(page.getByRole('textbox', { name: '资料签名', exact: true })).toHaveAccessibleDescription(/发信签名请在「邮箱地址」中编辑/u);
  const layoutWidthDifference = await page.locator('.settings-layout').evaluate((layout) => {
    const container = layout.parentElement!;
    const style = getComputedStyle(container);
    const available = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const maxWidth = 60 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    return Math.min(available, maxWidth) - layout.getBoundingClientRect().width;
  });
  expect(Math.abs(layoutWidthDifference)).toBeLessThanOrEqual(1);
  await page.screenshot({
    path: join(tmpdir(), `flaremail-settings-profile-${testInfo.project.name}.png`),
    mask: [page.locator('#profile-email')], maskColor: '#cbd5e1'
  });
  await details.press('Enter');
  await expect(page.getByLabel('职位角色')).toHaveValue(baseline.role);
  await details.press('Enter');
  await expect(page.getByLabel('职位角色')).toBeHidden();
  await page.getByLabel('显示姓名').fill('  Separate tab draft  ');
  await page.getByLabel('显示邮箱').fill('invalid');
  await tabs.getByRole('tab', { name: '通知', exact: true }).click();
  await page.locator('#profile-forwarding').click();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect.poll(() => submissions.length).toBe(1);
  await expect(page.getByRole('button', { name: '保存设置', exact: true })).toBeEnabled();
  expect(submissions[0]).toMatchObject({ name: baseline.name, email: baseline.email, forwardingEnabled: !baseline.forwardingEnabled });
  // A new notification draft must survive saving the profile, too.
  await page.locator('#profile-forwarding').click();
  await tabs.getByRole('tab', { name: '个人资料', exact: true }).click();
  await expect(page.getByLabel('显示姓名')).toHaveValue('  Separate tab draft  ');
  await expect(page.getByLabel('显示邮箱')).toHaveValue('invalid');
  await identity.click();
  await expect(page.getByLabel('显示邮箱')).toBeHidden();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(identity).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByLabel('显示邮箱')).toBeFocused();
  expect(submissions).toHaveLength(1);
  await page.getByLabel('显示邮箱').fill(baseline.email);
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect.poll(() => submissions.length).toBe(2);
  await expect(page.getByRole('button', { name: '保存设置', exact: true })).toBeEnabled();
  expect(submissions[1]).toMatchObject({ forwardingEnabled: !baseline.forwardingEnabled });
  await expect(page.getByLabel('显示姓名')).toHaveValue('Separate tab draft');
  await tabs.getByRole('tab', { name: '个人资料', exact: true }).focus();
  await page.keyboard.press(await tabs.getAttribute('aria-orientation') === 'vertical' ? 'ArrowDown' : 'ArrowRight');
  await expect(tabs.getByRole('tab', { name: '通知', exact: true })).toBeFocused();
  await expect(tabs.getByRole('tab', { name: '个人资料', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page.locator('#profile-forwarding')).toHaveAttribute('aria-checked', String(baseline.forwardingEnabled));
  await expect(page.getByLabel('显示姓名')).toHaveCount(0);
  await page.keyboard.press('End');
  await expect(tabs.getByRole('tab', { name: '诊断', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '保存设置', exact: true })).toHaveCount(0);
  await page.goBack();
  await expect(tabs.getByRole('tab', { name: '通知', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.settings-header').getByRole('combobox')).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(tmpdir(), `flaremail-tabs-${testInfo.project.name}.png`), fullPage: false });
  await assertNoConsoleErrors(consoleErrors);
});

test('removed appearance links open profile while global display preferences keep working', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  for (const suffix of ['&tab=appearance', '#settings-appearance']) {
    // Navigate from another route so each case exercises a direct legacy link,
    // including a full Kit navigation for the old hash-only bookmark.
    await page.goto('/?folder=inbox', { waitUntil: 'domcontentloaded' });
    // Let pending reads finish before another full navigation: WebKit reports
    // interrupted label reads as access-control console errors.
    if (testInfo.project.name.startsWith('webkit')) await page.waitForLoadState('networkidle');
    await page.goto(`/?folder=settings${suffix}`, { waitUntil: 'domcontentloaded' });
    if (testInfo.project.name.startsWith('webkit')) await page.waitForLoadState('networkidle');
    await expect(page).toHaveTitle('FlareMail');
    const tabs = page.getByRole('tablist', { name: '设置分区' });
    await expect(tabs.getByRole('tab', { name: '个人资料', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByLabel('显示姓名')).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.has('tab')).toBe(false);
    await expect.poll(() => new URL(page.url()).hash).toBe('');
    await expect(tabs.getByRole('tab', { name: '外观', exact: true })).toHaveCount(0);
    await expect(page.locator('#profile-theme')).toHaveCount(0);
  }
  const preferences = page.getByRole('button', { name: '显示偏好', exact: true });
  if (await preferences.isVisible()) {
    await preferences.click();
    await page.getByRole('radiogroup', { name: '颜色主题', exact: true }).getByRole('radio', { name: '深色', exact: true }).press('Enter');
  } else {
    await page.getByRole('button', { name: '打开导航', exact: true }).click();
    await page.getByRole('navigation', { name: '移动端导航', exact: true }).getByRole('combobox', { name: '颜色主题', exact: true }).selectOption('dark');
  }
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.keyboard.press('Escape');
  await page.reload({ waitUntil: 'domcontentloaded' });
  if (testInfo.project.name.startsWith('webkit')) await page.waitForLoadState('networkidle');
  await expect(page.getByLabel('显示姓名')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(tmpdir(), `flaremail-settings-no-appearance-${testInfo.project.name}.png`), fullPage: false });
  await assertNoConsoleErrors(consoleErrors);
});

test('mobile theme control follows the applied preference when storage is blocked', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key: string) {
      if (key === 'flaremail-theme') throw new DOMException('Storage blocked', 'SecurityError');
      return getItem.call(this, key);
    };
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key === 'flaremail-theme') throw new DOMException('Storage blocked', 'SecurityError');
      return setItem.call(this, key, value);
    };
  });
  await login(page);
  await page.getByRole('button', { name: '打开导航', exact: true }).click();
  const theme = page.getByRole('navigation', { name: '移动端导航', exact: true }).getByRole('combobox', { name: '颜色主题', exact: true });
  for (const preference of ['dark', 'light', 'system']) {
    await theme.selectOption(preference);
    await expect(theme).toHaveValue(preference);
    await expect(page.locator('html')).toHaveAttribute('data-theme-preference', preference);
  }
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: '显示偏好', exact: true }).click();
  await page.getByRole('radiogroup', { name: '颜色主题', exact: true }).getByRole('radio', { name: '深色', exact: true }).press('Enter');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开导航', exact: true }).click();
  await expect(theme).toHaveValue('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await assertNoConsoleErrors(consoleErrors);
});

test('serializes profile saves across tabs while a slow request is pending', async ({ page, consoleErrors }) => {
  await login(page);
  await page.goto('/?folder=settings');
  const { data: { profile: baseline } } = await (await page.request.get('/api/workspace/profile')).json();
  const tabs = page.getByRole('tablist', { name: '设置分区' });
  const save = page.getByRole('tabpanel').locator('button[type="submit"]');
  await tabs.getByRole('tab', { name: '通知', exact: true }).click();
  await page.locator('#profile-forwarding').click();
  await tabs.getByRole('tab', { name: '个人资料', exact: true }).click();
  await page.getByLabel('显示姓名').fill('Serialized profile save');
  const submissions: Array<Record<string, unknown>> = [];
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/workspace/profile', async (route) => {
    if (route.request().method() === 'PUT') {
      submissions.push(route.request().postDataJSON());
      if (submissions.length === 1) await delayed;
    }
    await route.continue();
  });
  try {
    await save.click();
    await expect.poll(() => submissions.length).toBe(1);
    await tabs.getByRole('tab', { name: '通知', exact: true }).click();
    await expect(page.locator('#profile-forwarding')).toBeDisabled();
    await expect(save).toBeDisabled();
    // Native form submission must also respect the shared in-flight save.
    await page.locator('#settings-panel-notifications form').evaluate((form) => (form as HTMLFormElement).requestSubmit());
    release();
    await expect(save).toBeEnabled();
    await expect(page.locator('#profile-forwarding')).toHaveAttribute('aria-checked', String(!baseline.forwardingEnabled));
    await save.click();
    await expect(save).toBeEnabled();
    expect(submissions).toHaveLength(2);
    expect(submissions[1]).toMatchObject({ name: 'Serialized profile save', forwardingEnabled: !baseline.forwardingEnabled });
    const { data: { profile: saved } } = await (await page.request.get('/api/workspace/profile')).json();
    expect(saved).toMatchObject({ name: 'Serialized profile save', forwardingEnabled: !baseline.forwardingEnabled });
    await assertNoConsoleErrors(consoleErrors);
  } finally {
    release();
  }
});

test('Telegram history pages independently and keeps binding links while the hidden tab stops polling', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  let settingsReads = 0;
  const deliveries = Array.from({ length: 21 }, (_, i) => ({ id: `synthetic-${i}`, subject: `Synthetic delivery ${i}`, status: 'sent', receivedAt: '2026-10-01T00:00:00Z', createdAt: '2026-10-01T00:00:00Z', completedAt: null, attempts: 1, maxAttempts: 5, lastErrorCode: null, manualRetryWarning: false }));
  await page.route('**/api/workspace/notifications/telegram/**', async (route) => {
    const url = new URL(route.request().url());
    let data: unknown;
    if (url.pathname.endsWith('/settings')) {
      settingsReads++;
      data = { globalEnabled: true, configReady: true, schemaReady: true, interactionSchemaReady: true,
        webhookStatus: 'update_required', botUsername: 'synthetic_bot', timezone: 'UTC', userBound: false,
        userEnabled: false, binding: null, recentDeliveries: [] };
    } else if (url.pathname.endsWith('/deliveries')) {
      const second = url.searchParams.has('cursor');
      data = { deliveries: second ? deliveries.slice(20) : deliveries.slice(0, 20), hasMore: !second, nextCursor: second ? null : 'synthetic-next' };
    } else if (url.pathname.endsWith('/bind')) {
      data = { state: 'pending', expiresAt: '2099-01-01T00:00:00Z', deepLink: 'https://t.me/synthetic_bot?start=synthetic-challenge' };
    } else return route.continue();
    await route.fulfill({ json: { ok: true, data } });
  });
  await page.goto('/?folder=settings');
  const tabs = page.getByRole('tablist', { name: '设置分区' });
  expect(settingsReads).toBe(0);
  await tabs.getByRole('tab', { name: 'Telegram 通知', exact: true }).click();
  const panel = page.getByRole('tabpanel');
  await panel.getByRole('button', { name: '邮件交互', exact: true }).click();
  await expect(panel.getByText('绑定 Telegram 账户后可配置邮件交互。')).toBeVisible();
  const history = panel.getByRole('button', { name: '最近通知', exact: true });
  await expect(history).toHaveAttribute('aria-expanded', 'false');
  await history.click();
  await expect(panel.locator('.delivery-row')).toHaveCount(20);
  await panel.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(panel.locator('.delivery-row')).toHaveCount(1);
  await expect(panel).toContainText('Synthetic delivery 20');
  await panel.getByRole('button', { name: '生成 Telegram 绑定链接', exact: true }).click();
  await expect(panel.getByRole('link', { name: '打开 Telegram 继续绑定' })).toBeVisible();
  await tabs.getByRole('tab', { name: '诊断', exact: true }).click();
  const readsWhileHidden = settingsReads;
  await page.waitForTimeout(5500);
  expect(settingsReads).toBe(readsWhileHidden);
  await tabs.getByRole('tab', { name: 'Telegram 通知', exact: true }).click();
  await expect(page.getByRole('tabpanel').getByRole('link', { name: '打开 Telegram 继续绑定' })).toHaveAttribute('href', /synthetic-challenge/u);
  await expect(history).toHaveAttribute('aria-expanded', 'false');
  await history.click();
  await expect(page.getByRole('tabpanel').locator('.delivery-row')).toHaveCount(1);
  await page.getByRole('tabpanel').getByRole('button', { name: '上一页', exact: true }).click();
  await expect(page.getByRole('tabpanel').locator('.delivery-row')).toHaveCount(20);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(tmpdir(), `flaremail-telegram-pages-${testInfo.project.name}.png`), fullPage: false });
  await assertNoConsoleErrors(consoleErrors);
});

test('Telegram interaction permissions opt in independently and survive reload', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  await page.evaluate(() => localStorage.setItem('flaremail-theme', 'light'));
  const settings: TelegramSettings = {
    enabled: true, privacyMode: false, summaryEnabled: true, aiSummaryEnabled: false,
    interactionEnabled: false, bodyEnabled: false, replyEnabled: false, organizeEnabled: false,
    blockSenderEnabled: false, locale: 'zh-CN'
  };
  let webhookStatus: TelegramWebhookStatus = 'update_required';
  const patches: TelegramSettingsPatch[] = [];
  let failReply = true;
  let firstRead = true;
  let releaseFirstRead = () => {};
  const pendingRead = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
  await page.route('**/api/workspace/notifications/telegram/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/settings') && route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON() as TelegramSettingsPatch;
      patches.push(patch);
      if (patch.replyEnabled && failReply) {
        failReply = false;
        return route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } });
      }
      Object.assign(settings, patch);
      return route.fulfill({ json: { ok: true, data: { settings } } });
    }
    if (pathname.endsWith('/settings')) {
      if (firstRead) {
        firstRead = false;
        await pendingRead;
        return route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } });
      }
      return route.fulfill({ json: { ok: true, data: {
        globalEnabled: true, configReady: true, schemaReady: true, interactionSchemaReady: true,
        botUsername: 'synthetic_bot', timezone: 'UTC', userBound: true, userEnabled: settings.enabled,
        webhookStatus, recentDeliveries: [], binding: {
          ...settings, state: 'active', telegramUsername: 'synthetic_user', telegramDisplayName: 'Synthetic Telegram user',
          candidateExpiresAt: null, boundAt: null, confirmedAt: null, lastSentAt: null, lastErrorCode: null, lastErrorAt: null
        }
      } } });
    }
    if (pathname.endsWith('/setup')) {
      webhookStatus = 'registered';
      return route.fulfill({ json: { ok: true, data: { connected: true, botUsername: 'synthetic_bot', webhookPath: '/api/webhooks/telegram' } } });
    }
    expect(pathname).toMatch(/\/deliveries$/u);
    return route.fulfill({ json: { ok: true, data: { deliveries: [], hasMore: false, nextCursor: null } } });
  });

  await page.goto('/?folder=settings&tab=telegram', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const panel = page.getByRole('tabpanel');
  try {
    await expect(panel.getByRole('status')).toContainText('正在读取 Telegram 通知状态');
  } finally {
    releaseFirstRead();
  }
  await expect(panel.getByRole('alert')).toContainText('操作失败（TEST_OFFLINE）');
  await panel.getByRole('button', { name: '刷新状态', exact: true }).press('Enter');
  await expect(panel).toContainText('更新 Webhook 以接收邮件按钮回调');
  await panel.getByRole('button', { name: '连接 / 更新 Webhook' }).press('Enter');
  await expect(panel).toContainText('本部署已注册');
  await panel.getByRole('button', { name: '邮件交互', exact: true }).press('Enter');
  await expect(panel).toContainText('端到端加密');
  const master = panel.getByRole('switch', { name: '启用邮件交互' });
  const fullBody = panel.getByRole('switch', { name: '允许查看全文' });
  const reply = panel.getByRole('switch', { name: '允许快捷回复' });
  await expect(master).toHaveAttribute('aria-checked', 'false');
  await expect(fullBody).toBeDisabled();
  await master.press('Space');
  await expect(master).toHaveAttribute('aria-checked', 'true');
  await expect(fullBody).toBeEnabled();
  await fullBody.press('Space');
  await expect(fullBody).toHaveAttribute('aria-checked', 'true');
  await expect(reply).toHaveAttribute('aria-checked', 'false');
  await reply.press('Space');
  await expect(panel.getByRole('alert')).toContainText('操作失败（TEST_OFFLINE）');
  await expect(reply).toHaveAttribute('aria-checked', 'false');
  await panel.getByRole('combobox', { name: '机器人语言' }).selectOption('en');
  await expect(panel.getByRole('combobox', { name: '机器人语言' })).toHaveValue('en');
  await panel.getByRole('button', { name: '通知选项' }).click();
  await panel.getByRole('switch', { name: '隐私模式' }).click();
  await expect(panel).toContainText('邮件交互暂停');
  await expect(fullBody).toBeDisabled();
  await expect(master).toHaveAttribute('aria-checked', 'true');
  expect(patches).toEqual([{ interactionEnabled: true }, { bodyEnabled: true }, { replyEnabled: true }, { locale: 'en' }, { privacyMode: true }]);
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('#settings-panel-telegram').analyze()).violations).toEqual([]);

  await page.evaluate(() => {
    localStorage.setItem('flaremail-locale', 'en');
    localStorage.setItem('flaremail-theme', 'dark');
    document.cookie = 'flaremail-locale=en; Path=/';
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await panel.getByRole('button', { name: 'Mail interaction', exact: true }).press('Enter');
  await expect(panel.getByRole('switch', { name: 'Enable mail interaction' })).toHaveAttribute('aria-checked', 'true');
  const persistedBody = panel.getByRole('switch', { name: 'Allow viewing full messages' });
  await expect(persistedBody).toHaveAttribute('aria-checked', 'true');
  await expect(persistedBody).toBeDisabled();
  await expect(panel.getByRole('combobox', { name: 'Bot language' })).toHaveValue('en');
  await expect(panel).toContainText('Mail interaction is paused.');
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('#settings-panel-telegram').analyze()).violations).toEqual([]);
  const closeNotice = page.getByRole('button', { name: 'Close notification', exact: true }).last();
  if (await closeNotice.isVisible()) await closeNotice.click();
  await panel.locator('section').filter({ has: page.getByRole('switch', { name: 'Allow viewing full messages' }) }).screenshot({
    path: join(tmpdir(), `flaremail-telegram-interaction-${testInfo.project.name}.png`)
  });
  await assertNoConsoleErrors(consoleErrors.filter((entry) => !/^Failed to load resource: the server responded with a status of 503/u.test(entry)));
});

test('domain and address tables paginate complete collections and reset pagination when filtered', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  const response = await page.request.get('/api/workspace/mail-identities');
  const { data } = await response.json();
  const domains = Array.from({ length: 26 }, (_, i) => ({ ...data.domains[0], id: `synthetic-domain-${i}`, domain_name: `domain-${String(i).padStart(2, '0')}.example.test`, enabled: 1 }));
  const addresses = Array.from({ length: 21 }, (_, i) => ({ ...data.addresses[0], id: `synthetic-address-${i}`, domain_id: domains[0].id, email: `mail-${String(i).padStart(2, '0')}@example.test`, display_name: '', lifecycle_status: 'active', is_default_sender: 0 }));
  await page.route('**/api/workspace/mail-identities', (route) => route.fulfill({ json: { ok: true, data: { ...data, domains, addresses } } }));
  await page.goto('/?folder=settings&view=domains');
  const domainRows = page.locator('[data-resource-kind="domain"]');
  await expect(domainRows).toHaveCount(10);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(domainRows).toHaveCount(10);
  await expect(domainRows.first()).toContainText('domain-10.example.test');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(domainRows).toHaveCount(6);
  await expect(domainRows.first()).toContainText('domain-20.example.test');
  await page.locator('#mail-resource-search').fill('domain-25');
  await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  await page.goto('/?folder=settings&view=addresses');
  const addressRows = page.locator('[data-resource-kind="address"]');
  await expect(addressRows).toHaveCount(10);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(addressRows.first()).toContainText('mail-10@example.test');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(addressRows).toHaveCount(1);
  await expect(addressRows.first()).toContainText('mail-20@example.test');
  await page.screenshot({ path: join(tmpdir(), `flaremail-resource-pagination-${testInfo.project.name}.png`), fullPage: false });
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(addressRows).toHaveCount(10);
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(tmpdir(), `flaremail-resource-pages-${testInfo.project.name}.png`), fullPage: false });
  await assertNoConsoleErrors(consoleErrors);
});

test('blocked sender quarantine keeps mail until an explicit release', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked');
  const tabs = page.getByRole('tablist', { name: '设置分区' });
  await expect(tabs.getByRole('tab', { name: '黑名单' })).toHaveAttribute('aria-selected', 'true');
  await tabs.getByRole('tab', { name: 'AI 设置' }).press(await tabs.getAttribute('aria-orientation') === 'vertical' ? 'ArrowUp' : 'ArrowLeft');
  await expect(tabs.getByRole('tab', { name: '黑名单' })).toBeFocused();
  const disclosure = page.getByRole('button', { name: '隔离区', exact: true });
  await expect(page.getByRole('button', { name: '发件人规则', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('button', { name: '刷新隔离区', exact: true })).toHaveCount(0);
  const sender = `blocked-${testInfo.project.name}@sender.test`;
  const subject = `Quarantine regression ${testInfo.project.name}`;
  const senderName = 'Test "<Sender';
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByRole('status').filter({ hasText: '发件人已加入黑名单' })).toBeVisible();
  const raw = [
    `From: =?UTF-8?B?${Buffer.from(senderName).toString('base64')}?= <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <quarantine-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  const delivery = await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  });
  expect(delivery.ok()).toBeTruthy();
  await disclosure.press('Enter');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const message = page.getByRole('link', { name: subject });
  await expect(message).toBeVisible();
  const inboxBefore = await (await page.request.get(`/api/workspace/mailbox?folder=inbox&q=${encodeURIComponent(subject)}`)).json();
  expect(inboxBefore.data.page.messages.some((item: { subject: string }) => item.subject === subject)).toBe(false);
  const readerPath = new URL((await message.getAttribute('href'))!, page.url()).pathname;
  await page.goto(readerPath);
  await expect(page).toHaveURL(/\/messages\//u);
  await expect(page.getByText('Local fake message.')).toBeVisible();
  await expect(page.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await expect(page.getByRole('button', { name: '回复', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: /返回工作台/u }).click();
  await expect(page).toHaveURL(/#quarantine$/u);
  await expect(page.getByRole('button', { name: `释放到收件箱 ${subject}` })).toBeVisible();
  await page.screenshot({ path: join(tmpdir(), `flaremail-blocked-${testInfo.project.name}.png`), fullPage: false });
  expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  const inboxAfter = await (await page.request.get(`/api/workspace/mailbox?folder=inbox&q=${encodeURIComponent(subject)}`)).json();
  expect(inboxAfter.data.page.messages.find((item: { subject: string }) => item.subject === subject)).toMatchObject({ fromName: senderName, fromEmail: sender });
  await expect(page.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
  await page.getByRole('button', { name: `移除 ${sender}` }).click();
  await expect(page.getByText('规则已移除；隔离邮件仍保留。')).toBeVisible();
  await assertNoConsoleErrors(consoleErrors);
});

for (const recovery of ['retry', 'refresh', 'reload', 'late', 'late-other'] as const) {
  test(`reconciles an uncertain quarantine release after reconnecting with ${recovery}`, async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `release-${recovery}-${testInfo.project.name}@sender.test`;
  const subject = `Quarantine ${recovery} ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <release-${recovery}-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const message = page.getByRole('link', { name: subject });
  await expect(message).toBeVisible();
  const readerPath = (await message.getAttribute('href'))!;
  const messageId = decodeURIComponent(new URL(readerPath, page.url()).pathname.slice('/messages/'.length));
  const reader = await context.newPage();
  await reader.goto(readerPath);
  await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await reader.waitForLoadState('networkidle');
  await reader.evaluate(() => {
    sessionStorage.removeItem('uncertain-release-refresh');
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.onmessage = (event) => {
      if (event.data.type === 'mailbox-refresh') {
        sessionStorage.setItem('uncertain-release-refresh', 'received');
        channel.close();
      }
    };
  });
  let mode: 'forbidden' | 'before' | 'lost' | 'normal' = 'forbidden';
  let offline = false;
  await page.route('**/api/workspace/messages/**', (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    if (offline) return route.abort('failed');
    if (mode === 'forbidden' && decodeURIComponent(new URL(route.request().url()).pathname) === `/api/workspace/messages/${messageId}`) {
      return route.fulfill({ json: { ok: true, data: { message: { quarantinedAt: null, archivedAt: null } } } });
    }
    return route.continue();
  });
  await page.route('**/api/workspace/quarantine**', async (route) => {
    if (route.request().method() === 'GET' && offline) return route.abort('failed');
    if (route.request().method() !== 'POST' || mode === 'normal') return route.continue();
    if (mode === 'forbidden') return route.fulfill({ status: 403, json: { ok: false, error: { code: 'FORBIDDEN', message: 'Forbidden' } } });
    if (mode === 'lost') {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      offline = true;
    }
    return route.abort('failed');
  });
  const release = page.getByRole('button', { name: `释放到收件箱 ${subject}` });
  await release.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(message).toBeVisible();
  await expect(release).toBeEnabled();
  await expect(release).toBeFocused();
  mode = 'before';
  await release.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(message).toBeVisible();
  await expect(release).toBeEnabled();
  if (!recovery.startsWith('late')) {
    mode = 'lost';
    await release.click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(release).toBeEnabled();
  }
  expect(await page.evaluate(() => sessionStorage.getItem('flaremail-uncertain-quarantine-releases'))).toContain(messageId.slice('email:'.length));
  offline = false;
  mode = 'normal';
  if (recovery === 'late-other') {
    await page.route('**/api/workspace/blocked-senders', (route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 403, json: { ok: false, error: { code: 'FORBIDDEN', message: 'Forbidden' } } })
      : route.continue());
    await page.getByLabel('发件人邮箱地址').fill('unrelated@example.test');
    await page.getByRole('button', { name: '加入黑名单' }).click();
    await expect(page.getByRole('alert')).toContainText('无法保存');
  }
  if (recovery === 'retry') {
    await release.click();
    await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  } else if (recovery === 'reload') {
    await page.reload({ waitUntil: 'domcontentloaded' });
  } else if (recovery.startsWith('late')) {
    let resumeSnapshot!: () => void;
    let snapshotReady!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { resumeSnapshot = resolve; });
    const snapshotFetched = new Promise<void>((resolve) => { snapshotReady = resolve; });
    let first = true;
    await page.route('**/api/workspace/quarantine', async (route) => {
      if (!first || route.request().method() !== 'GET') return route.continue();
      first = false;
      const response = await route.fetch();
      snapshotReady();
      await snapshotGate;
      await route.fulfill({ response });
    });
    try {
      await page.getByRole('button', { name: '刷新隔离区' }).click();
      await snapshotFetched;
      const result = await page.request.post(`/api/workspace/quarantine/${encodeURIComponent(messageId.slice('email:'.length))}`, { headers: { origin: new URL(page.url()).origin } });
      expect(result.ok()).toBeTruthy();
    } finally {
      resumeSnapshot();
    }
  } else {
    await page.getByRole('button', { name: '刷新隔离区' }).click();
  }
  await expect(message).toHaveCount(0);
  if (recovery === 'late-other') await expect(page.getByRole('alert')).toContainText('无法保存');
  else await expect(page.getByRole('alert')).toHaveCount(0);
  await reader.waitForFunction(() => sessionStorage.getItem('uncertain-release-refresh') === 'received');
  await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(reader.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await reader.close();
  });
}

test('blocked sender controls wait for the initial lists', async ({ page }) => {
  await login(page);
  let resume!: () => void;
  const ready = new Promise<void>((resolve) => { resume = resolve; });
  await page.route('**/api/workspace/blocked-senders', async (route) => {
    if (route.request().method() === 'GET') await ready;
    await route.continue();
  });
  await page.goto('/?folder=settings&tab=blocked');
  await expect(page.getByLabel('发件人邮箱地址')).toBeDisabled();
  resume();
  await expect(page.getByLabel('发件人邮箱地址')).toBeEnabled();
});

test('refresh during quarantine navigation keeps the committed page', async ({ page }) => {
  await login(page);
  let resumeNext!: () => void;
  let nextStarted!: () => void;
  let resumeStale!: () => void;
  const nextGate = new Promise<void>((resolve) => { resumeNext = resolve; });
  const nextReady = new Promise<void>((resolve) => { nextStarted = resolve; });
  const staleGate = new Promise<void>((resolve) => { resumeStale = resolve; });
  let firstRequests = 0;
  let nextRequests = 0;
  await page.route('**/api/workspace/quarantine**', async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor === 'page_two' && ++nextRequests === 1) { nextStarted(); await nextGate; }
    if (!cursor && ++firstRequests > 1) await staleGate;
    await route.fulfill({ json: { ok: true, data: {
      items: [{ id: cursor ? 'second' : 'first', sender: 'test@example.test', subject: cursor ? 'Race page two' : 'Race page one', timestamp: '2026-08-01T00:00:00Z' }],
      previousCursor: cursor ? 'previous' : null, nextCursor: cursor ? null : 'page_two'
    } } });
  });
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  await expect(page.getByRole('link', { name: 'Race page one' })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await nextReady;
  await page.evaluate(async () => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.postMessage({ type: 'blocked-senders-changed' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    channel.close();
  });
  resumeNext();
  await expect(page).toHaveURL(/quarantineCursor=page_two/u);
  await page.waitForTimeout(250);
  resumeStale();
  await expect(page.getByRole('link', { name: 'Race page two' })).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.getByRole('link', { name: 'Race page one' })).toHaveCount(0);
  expect(firstRequests).toBe(1);
});

test('leaving the blocked tab invalidates an in-flight page navigation', async ({ page }) => {
  await login(page);
  let resume!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const intercepted = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/api/workspace/quarantine**', async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor === 'page_two') { started(); await gate; }
    await route.fulfill({ json: { ok: true, data: {
      items: [{ id: cursor ? 'second' : 'first', sender: 'test@example.test', subject: cursor ? 'Stale page two' : 'Current page one', timestamp: '2026-08-01T00:00:00Z' }],
      previousCursor: cursor ? 'previous' : null, nextCursor: cursor ? null : 'page_two'
    } } });
  });
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  await expect(page.getByRole('link', { name: 'Current page one' })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await intercepted;
  await page.getByRole('tab', { name: '个人资料' }).click();
  await page.getByRole('tab', { name: '黑名单' }).click();
  await expandQuarantine(page);
  const staleResponse = page.waitForResponse((response) => new URL(response.url()).searchParams.get('cursor') === 'page_two');
  resume();
  await staleResponse;
  await expect(page.getByRole('button', { name: '下一页' })).toBeEnabled();
  await expect(page.getByRole('link', { name: 'Current page one' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Stale page two' })).toHaveCount(0);
  await expect(page).not.toHaveURL(/quarantineCursor/u);
});

test('keyboard focus survives removing rules and releasing mail', async ({ page }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const fixtureId = `${testInfo.project.name}-${testInfo.repeatEachIndex}`;
  const sender = `focus-${fixtureId}@sender.test`;
  const subject = `Focus quarantine ${fixtureId}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  const remove = page.getByRole('button', { name: `移除 ${sender}` });
  await expect(remove).toBeEnabled();
  await remove.press('Enter');
  await expect(page.getByText('规则已移除；隔离邮件仍保留。')).toBeVisible();
  await expect(page.getByLabel('发件人邮箱地址')).toBeFocused();
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(remove).toBeEnabled();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <focus-${fixtureId}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const release = page.getByRole('button', { name: `释放到收件箱 ${subject}` });
  await expect(release).toBeEnabled();
  await release.press('Enter');
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toMatch(/^(blocked-quarantine-refresh|blocked-operation-status)$/u);
});

test('quarantine retries the requested page and returns to it from the reader', async ({ page }) => {
  await page.addInitScript(() => { Reflect.deleteProperty(URLSearchParams.prototype, 'size'); });
  await login(page);
  let failNext = true;
  let pageOneSubject = '';
  const requests: Array<string | null> = [];
  await page.route('**/api/workspace/quarantine**', async (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    const direction = url.searchParams.get('direction');
    requests.push(cursor);
    if (cursor === 'page_two' && failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { ok: false, error: { code: 'OFFLINE', message: 'Offline' } } });
    }
    const number = cursor === 'page_four' ? 4 : cursor === 'page_three' || (cursor === 'back_four' && direction === 'previous') ? 3 : cursor ? 2 : 1;
    return route.fulfill({ json: { ok: true, data: {
      items: number === 1 && !pageOneSubject ? [] : [{ id: 'e2e-deep-inbound-message', sender: 'test@example.test', subject: number === 1 ? pageOneSubject : `Quarantine page ${number}`, timestamp: '2026-08-01T08:00:00.000Z' }],
      previousCursor: number === 1 ? null : `back_${number === 4 ? 'four' : number === 3 ? 'three' : 'two'}`,
      nextCursor: number === 4 ? null : number === 3 ? 'page_four' : number === 2 ? 'page_three' : 'page_two'
    } } });
  });
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('alert')).toContainText('无法读取');
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByRole('link', { name: 'Quarantine page 2' })).toBeVisible();
  expect(requests.filter((cursor) => cursor === 'page_two')).toHaveLength(2);
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('link', { name: 'Quarantine page 3' })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await page.getByRole('link', { name: 'Quarantine page 4' }).click();
  await expect(page).toHaveURL(/\/messages\//u);
  await page.getByRole('link', { name: /返回工作台/u }).click();
  await expect(page).toHaveURL(/quarantineCursor=page_four/u);
  await expect(page.getByRole('link', { name: 'Quarantine page 4' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(page.getByRole('link', { name: 'Quarantine page 3' })).toBeVisible();
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(page.getByRole('link', { name: 'Quarantine page 2' })).toBeVisible();
  await expect(page.getByRole('button', { name: '上一页' })).toBeEnabled();

  const tabs = page.getByRole('tablist', { name: '设置分区' });
  await tabs.getByRole('tab', { name: '个人资料' }).click();
  pageOneSubject = 'New quarantine arrival';
  await tabs.getByRole('tab', { name: '黑名单' }).click();
  await expandQuarantine(page);
  await expect(page.getByRole('link', { name: pageOneSubject })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('link', { name: 'Quarantine page 2' })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('link', { name: 'Quarantine page 3' })).toBeVisible();
  await page.goBack();
  await expect(tabs.getByRole('tab', { name: '个人资料' })).toHaveAttribute('aria-selected', 'true');
  await page.goBack();
  await expect(page.getByRole('link', { name: 'Quarantine page 2' })).toBeVisible();
});

test('reader reconciles a release after an in-flight read update', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `blocked-race-${testInfo.project.name}@sender.test`;
  const subject = `Quarantine release race ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <quarantine-race-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const message = page.getByRole('link', { name: subject });
  await expect(message).toBeVisible();
  const reader = await context.newPage();
  let resume!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const intercepted = new Promise<void>((resolve) => { started = resolve; });
  await reader.route('**/api/workspace/messages/*/flags', async (route) => {
    started();
    await gate;
    await route.continue();
  });
  await reader.goto((await message.getAttribute('href'))!, { waitUntil: 'domcontentloaded' });
  await intercepted;
  await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await reader.evaluate(() => {
    sessionStorage.removeItem('test-quarantine-refresh');
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.onmessage = (event) => {
      if (event.data.type === 'mailbox-refresh') {
        sessionStorage.setItem('test-quarantine-refresh', 'received');
        channel.close();
      }
    };
  });
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  await reader.waitForFunction(() => sessionStorage.getItem('test-quarantine-refresh') === 'received');
  resume();
  await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(reader.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await reader.close();
});

for (const action of ['add', 'remove'] as const) {
  test(`sender rule ${action} still syncs after leaving settings`, async ({ page, context }, testInfo) => {
    await login(page);
    await page.goto('/?folder=settings&tab=blocked');
    const sender = `rule-${action}-${testInfo.project.name}@sender.test`;
    if (action === 'remove') {
      await page.getByLabel('发件人邮箱地址').fill(sender);
      await page.getByRole('button', { name: '加入黑名单' }).click();
      await expect(page.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
    }
    const other = await context.newPage();
    await other.goto('/?folder=settings&tab=blocked');
    const otherRule = other.getByRole('button', { name: `移除 ${sender}` });
    if (action === 'remove') await expect(otherRule).toBeVisible();
    else await expect(other.getByLabel('发件人邮箱地址')).toBeEnabled();
    let resume!: () => void;
    let committed!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const serverCommitted = new Promise<void>((resolve) => { committed = resolve; });
    await page.route('**/api/workspace/blocked-senders', async (route) => {
      if (route.request().method() !== (action === 'add' ? 'POST' : 'DELETE')) return route.continue();
      const response = await route.fetch();
      committed();
      await gate;
      try { await route.fulfill({ response }); } catch { /* An aborted request cannot receive its response. */ }
    });
    try {
      if (action === 'add') {
        await page.getByLabel('发件人邮箱地址').fill(sender);
        await page.getByRole('button', { name: '加入黑名单' }).click();
      } else {
        await page.getByRole('button', { name: `移除 ${sender}` }).click();
      }
      await serverCommitted;
      await openFolder(page, '收件箱');
      if (action === 'add') await expect(otherRule).toHaveCount(0);
      else await expect(otherRule).toBeVisible();
      resume();
      if (action === 'add') await expect(otherRule).toBeVisible();
      else await expect(otherRule).toHaveCount(0);
    } finally {
      resume();
      await other.close();
    }
  });
}

test('release still syncs after leaving settings during its response', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `release-leave-${testInfo.project.name}@sender.test`;
  const subject = `Release while leaving ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: ${sender}`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <release-leave-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const reader = await context.newPage();
  await reader.goto((await link.getAttribute('href'))!);
  await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await reader.waitForLoadState('networkidle');
  await reader.evaluate(() => {
    sessionStorage.removeItem('release-after-leaving');
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.onmessage = (event) => {
      if (event.data.type === 'mailbox-refresh') {
        sessionStorage.setItem('release-after-leaving', 'received');
        channel.close();
      }
    };
  });
  let resume!: () => void;
  let committed!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const committedOnServer = new Promise<void>((resolve) => { committed = resolve; });
  await page.route('**/api/workspace/quarantine/*', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    committed();
    await gate;
    try { await route.fulfill({ response }); } catch { /* An aborted request cannot receive its response. */ }
  });
  try {
    await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
    await committedOnServer;
    await openFolder(page, '收件箱');
    expect(await reader.evaluate(() => sessionStorage.getItem('release-after-leaving'))).toBeNull();
    resume();
    await reader.waitForFunction(() => sessionStorage.getItem('release-after-leaving') === 'received');
    await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
    await expect(reader.getByRole('button', { name: '回复', exact: true })).toBeVisible();
    await expect(page.getByText(subject).first()).toBeVisible();
  } finally {
    resume();
    await reader.close();
  }
});

for (const sessionEnd of ['expiry', 'logout'] as const) {
  test(`late release response cannot expire a restored session after ${sessionEnd}`, async ({ page }) => {
  await login(page);
  await page.route('**/api/workspace/quarantine', (route) => route.fulfill({ json: { ok: true, data: {
    items: [{ id: 'delayed-release', sender: 'sender@example.test', subject: 'Delayed release', timestamp: '2026-08-01T08:00:00.000Z' }],
    previousCursor: null, nextCursor: null
  } } }));
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  if (sessionEnd === 'logout') await page.evaluate(() => Reflect.deleteProperty(window, 'BroadcastChannel'));
  const release = page.getByRole('button', { name: '释放到收件箱 Delayed release' });
  await expect(release).toBeVisible();
  let resume!: () => void;
  let started!: () => void;
  let finished!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const requestStarted = new Promise<void>((resolve) => { started = resolve; });
  const responseFinished = new Promise<void>((resolve) => { finished = resolve; });
  await page.route('**/api/workspace/quarantine/*', async (route) => {
    started();
    await gate;
    try {
      await route.fulfill({ status: 401, json: { ok: false, error: { code: 'AUTHENTICATION_REQUIRED', message: 'Expired' } } });
    } catch { /* The expired session aborts this request. */ }
    finished();
  });
  try {
    await release.click();
    await requestStarted;
    await openFolder(page, '收件箱');
    const recover = page.getByRole('button', { name: '检查登录状态' });
    if (sessionEnd === 'expiry') {
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('flaremail:auth-expired', { detail: { source: 'worker-session' } })));
      await expect(recover).toBeVisible();
      await recover.click();
      await expect(recover).toBeHidden();
    } else {
      await page.getByRole('button', { name: '账号菜单' }).click();
      await page.getByRole('menuitem', { name: '退出登录' }).click();
      await expect(page.getByRole('heading', { name: '登录邮件工作台' })).toBeVisible();
      await page.getByLabel('管理员用户名').fill(E2E_USERNAME);
      await page.getByLabel('密码').fill(E2E_PASSWORD);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page.getByRole('main', { name: '邮件工作区' })).toBeVisible();
    }
    resume();
    await responseFinished;
    await page.waitForLoadState('networkidle');
    await expect(recover).toBeHidden();
  } finally {
    resume();
  }
  });
}

test('release invalidates a pending workspace deep-link read', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `pending-deep-link-${testInfo.project.name}@sender.test`;
  const subject = `Pending deep link ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <pending-deep-link-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const id = decodeURIComponent(new URL((await link.getAttribute('href'))!, page.url()).pathname.slice('/messages/'.length));
  const reader = await context.newPage();
  let resumeOld!: () => void;
  let oldStarted!: () => void;
  let latestStarted!: () => void;
  let resumeMailbox!: () => void;
  const oldGate = new Promise<void>((resolve) => { resumeOld = resolve; });
  const oldReady = new Promise<void>((resolve) => { oldStarted = resolve; });
  const latestReady = new Promise<void>((resolve) => { latestStarted = resolve; });
  const mailboxGate = new Promise<void>((resolve) => { resumeMailbox = resolve; });
  let first = true;
  let released = false;
  await reader.route('**/api/workspace/messages/**', async (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (first && route.request().method() === 'GET' && path === `/api/workspace/messages/${id}`) {
      first = false;
      const response = await route.fetch();
      oldStarted();
      await oldGate;
      try { await route.fulfill({ response }); } catch { /* Superseded reads may be aborted. */ }
      return;
    }
    if (released && route.request().method() === 'GET' && path === `/api/workspace/messages/${id}`) latestStarted();
    return route.continue();
  });
  await reader.route('**/api/workspace/mailbox?**', async (route) => {
    if (released) await mailboxGate;
    return route.continue();
  });
  try {
    const navigation = reader.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded' });
    await oldReady;
    released = true;
    await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
    await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
    await latestReady;
    resumeOld();
    await navigation;
    const detail = reader.locator('.fm-detail-shell').filter({ hasText: subject });
    await expect(detail.getByRole('button', { name: '回复', exact: true }).first()).toBeVisible();
    await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  } finally {
    resumeOld();
    resumeMailbox();
    await reader.close();
  }
});

test('readers can retry a failed cross-tab release status refresh', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `status-retry-${testInfo.project.name}@sender.test`;
  const subject = `Status retry ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <status-retry-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const href = (await link.getAttribute('href'))!;
  const id = decodeURIComponent(new URL(href, page.url()).pathname.slice('/messages/'.length));
  const standalone = await context.newPage();
  await standalone.goto(href);
  await expect(standalone.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await standalone.waitForLoadState('networkidle');
  const workspace = await context.newPage();
  await workspace.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`);
  const detail = workspace.locator('.fm-detail-shell').filter({ hasText: subject });
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await workspace.waitForLoadState('networkidle');
  await workspace.route('**/api/workspace/mailbox?**', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    if (payload.data?.page) payload.data.page.messages = payload.data.page.messages.filter((item: { id: string }) => item.id !== id);
    await route.fulfill({ response, json: payload });
  });
  const retryGate = Promise.withResolvers<void>();
  for (const target of [standalone, workspace]) {
    let fail = true;
    await target.route('**/api/workspace/messages/**', async (route) => {
      const path = decodeURIComponent(new URL(route.request().url()).pathname);
      if (route.request().method() === 'GET' && path === `/api/workspace/messages/${id}`) {
        if (fail) {
          fail = false;
          return route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_REFRESH_FAILED', message: 'Synthetic refresh failure' } } });
        }
        await retryGate.promise;
      }
      return route.continue();
    });
  }
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  const standaloneError = standalone.getByRole('alert').filter({ hasText: '邮件状态更新失败，请重试。' });
  const workspaceError = detail.getByRole('alert').filter({ hasText: '邮件状态更新失败，请重试。' });
  await expect(standaloneError).toBeVisible();
  await expect(workspaceError).toBeVisible();
  expect((await new AxeBuilder({ page: standalone }).include('main').analyze()).violations).toEqual([]);
  expect((await new AxeBuilder({ page: workspace }).include('.fm-detail-shell').analyze()).violations).toEqual([]);
  try {
    await standaloneError.getByRole('button', { name: '重试' }).press('Enter');
    await workspaceError.getByRole('button', { name: '重试' }).press('Enter');
  } finally {
    retryGate.resolve();
  }
  await expect(standaloneError).toHaveCount(0);
  await expect(workspaceError).toHaveCount(0);
  await expect(standalone.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(standalone.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '回复', exact: true }).first()).toBeVisible();
  await workspace.evaluate(() => window.dispatchEvent(new CustomEvent('flaremail:auth-expired', { detail: { source: 'other-tab' } })));
  await expect(workspace.getByRole('button', { name: '检查登录状态' })).toBeVisible();
  const recovered = workspace.waitForResponse((response) => response.request().method() === 'GET' &&
    decodeURIComponent(new URL(response.url()).pathname) === `/api/workspace/messages/${id}` && response.ok());
  await workspace.getByRole('button', { name: '检查登录状态' }).click();
  await recovered;
  await expect(workspace.getByRole('button', { name: '检查登录状态' })).toBeHidden();
  await standalone.close();
  await workspace.close();
});

test('reader reconciles a release before its page finishes loading', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `blocked-load-${testInfo.project.name}@sender.test`;
  const subject = `Quarantine load race ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <quarantine-load-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const message = page.getByRole('link', { name: subject });
  await expect(message).toBeVisible();
  const reader = await context.newPage();
  let resume!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const intercepted = new Promise<void>((resolve) => { started = resolve; });
  await reader.route('**/messages/**', async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const response = await route.fetch();
    started();
    await gate;
    await route.fulfill({ response });
  });
  const navigation = reader.goto((await message.getAttribute('href'))!, { waitUntil: 'load' });
  await intercepted;
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  resume();
  await navigation;
  await expect(reader.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(reader.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await reader.close();
});

test('an emptied quarantine page returns to the first page', async ({ page }) => {
  await login(page);
  let firstPageHasMessage = true;
  let lastPageHasMessage = true;
  await page.route('**/api/workspace/quarantine**', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'POST') {
      if (url.pathname.endsWith('/first')) firstPageHasMessage = false;
      else lastPageHasMessage = false;
      return route.fulfill({ json: { ok: true, data: {} } });
    }
    const second = url.searchParams.has('cursor');
    const item = (id: string, subject: string) => ({ id, subject, sender: 'test@example.test', timestamp: '2026-11-01T00:00:00.000Z' });
    return route.fulfill({ json: { ok: true, data: {
      items: second ? (lastPageHasMessage ? [item('last', 'Last message')] : [])
        : firstPageHasMessage ? [item('first', 'Earlier message')] : lastPageHasMessage ? [item('last', 'Last message')] : [],
      previousCursor: second && lastPageHasMessage ? 'page_one' : null,
      nextCursor: !second && firstPageHasMessage && lastPageHasMessage ? 'page_two' : null
    } } });
  });
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  await expect(page.getByRole('link', { name: 'Earlier message' })).toBeVisible();
  await page.getByRole('button', { name: '下一页' }).click();
  await page.getByRole('button', { name: '释放到收件箱 Last message' }).click();
  await expect(page.getByRole('link', { name: 'Earlier message' })).toBeVisible();
  await expect(page).not.toHaveURL(/quarantineCursor/u);
  await page.goto('/?folder=settings&tab=blocked&quarantineCursor=page_two&quarantinePage=2');
  await expect(page.getByRole('link', { name: 'Earlier message' })).toBeVisible();
  await expect(page).not.toHaveURL(/quarantineCursor/u);
  lastPageHasMessage = true;
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  await page.getByRole('button', { name: '释放到收件箱 Earlier message' }).click();
  await expect(page.getByRole('link', { name: 'Last message' })).toBeVisible();
  await expect(page.getByRole('button', { name: '下一页' })).toBeDisabled();
});

test('blocked sender rules and quarantine releases sync between tabs', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const other = await context.newPage();
  await other.goto('/?folder=settings&tab=blocked#quarantine');
  await expect(other.getByLabel('发件人邮箱地址')).toBeEnabled();
  const sender = `blocked-tabs-${testInfo.project.name}@sender.test`;
  const subject = `Cross-tab quarantine ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(other.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
  await other.getByRole('button', { name: `移除 ${sender}` }).click();
  await expect(page.getByRole('button', { name: `移除 ${sender}` })).toHaveCount(0);
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(other.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
  const raw = [
    `From: ${sender}`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <quarantine-tabs-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  await other.getByRole('button', { name: '刷新隔离区' }).click();
  await expect(other.getByRole('button', { name: `释放到收件箱 ${subject}` })).toBeVisible();
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(other.getByRole('button', { name: `释放到收件箱 ${subject}` })).toHaveCount(0);
  await expect(other.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
  await other.close();
});

test('a failed read of quarantined mail does not add an unread badge', async ({ page }, testInfo) => {
  await login(page);
  const mailboxResponse = await page.request.get('/api/workspace/mailbox?folder=inbox&limit=100');
  expect(mailboxResponse.status(), await mailboxResponse.text()).toBe(200);
  const mailbox = await mailboxResponse.json();
  const unread = mailbox.data.page.messages.filter((item: { read: boolean }) => !item.read).map((item: { id: string }) => item.id);
  const mutate = async (action: 'read' | 'unread') => page.evaluate(async ({ action, ids }) => {
    const response = await fetch('/api/workspace/mailbox/mutate', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
      body: JSON.stringify({ action, ids, threadKeys: [], scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' } })
    });
    return response.ok;
  }, { action, ids: unread });
  if (unread.length) expect(await mutate('read')).toBe(true);
  try {
    const metrics = await (await page.request.get('/api/workspace/mailbox/metrics')).json();
    expect(metrics.data.metrics.unreadCount).toBe(0);
    await page.goto('/?folder=settings&tab=blocked#quarantine');
    const sender = `unread-quarantine-${testInfo.project.name}@sender.test`;
    const subject = `Unread quarantine ${testInfo.project.name}`;
    await page.getByLabel('发件人邮箱地址').fill(sender);
    await page.getByRole('button', { name: '加入黑名单' }).click();
    await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
    const raw = [
      `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
      `Message-ID: <unread-quarantine-${testInfo.project.name}@sender.test>`,
      `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
    ].join('\r\n');
    expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
      data: raw, headers: { 'content-type': 'message/rfc822' }
    })).ok()).toBeTruthy();
    await page.getByRole('button', { name: '刷新隔离区' }).click();
    const link = page.getByRole('link', { name: subject });
    await expect(link).toBeVisible();
    const id = decodeURIComponent(new URL((await link.getAttribute('href'))!, page.url()).pathname.slice('/messages/'.length));
    await page.route('**/api/workspace/mailbox/metrics**', (route) => route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_METRICS_FAILED', message: 'Synthetic metrics failure' } } }));
    await page.route('**/api/workspace/mailbox?**', async (route) => {
      const response = await route.fetch();
      const payload = await response.json();
      if (payload.data?.page) delete payload.data.page.metrics;
      await route.fulfill({ response, json: payload });
    });
    await page.route('**/api/workspace/messages/*/flags**', (route) => route.request().method() === 'PATCH'
      ? route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_READ_FAILED', message: 'Synthetic read failure' } } })
      : route.continue());
    const failedRead = page.waitForResponse((response) => response.request().method() === 'PATCH' && response.url().includes('/flags') && response.status() === 503);
    await page.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`);
    await failedRead;
    await expect(page.getByText(/操作失败（TEST_READ_FAILED）/u)).toBeVisible();
    await expect(page.locator('#sidebar-inbox-count')).toHaveCount(0);
  } finally {
    if (unread.length) expect(await mutate('unread')).toBe(true);
  }
});

test('same-tab release clears a cached deep-linked quarantine state', async ({ page }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `same-tab-release-${testInfo.project.name}@sender.test`;
  const subject = `Same tab release ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <same-tab-release-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const id = decodeURIComponent(new URL((await link.getAttribute('href'))!, page.url()).pathname.slice('/messages/'.length));
  await page.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`);
  const detail = page.locator('.fm-detail-shell').filter({ hasText: subject });
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  const back = page.getByRole('button', { name: '返回邮件列表' });
  if (await back.isVisible().catch(() => false)) await back.click();
  await selectSettings(page);
  await page.getByRole('tablist', { name: '设置分区' }).getByRole('tab', { name: '黑名单' }).click();
  await expandQuarantine(page);
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  await openFolder(page, '收件箱');
  const row = page.getByRole('listitem').filter({ hasText: subject });
  await row.getByRole('button').first().click();
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '回复', exact: true }).first()).toBeVisible();
  await expect(detail.getByRole('button', { name: '归档', exact: true })).toHaveCount(1);
});

test('cross-tab release refreshes an unselected cached deep link', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `unselected-release-${testInfo.project.name}@sender.test`;
  const subject = `Unselected release ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <unselected-release-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const id = decodeURIComponent(new URL((await link.getAttribute('href'))!, page.url()).pathname.slice('/messages/'.length));
  await page.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`);
  const detail = page.locator('.fm-detail-shell').filter({ hasText: subject });
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  const back = page.getByRole('button', { name: '返回邮件列表' });
  if (await back.isVisible().catch(() => false)) await back.click();
  const otherRow = page.getByRole('listitem').filter({ hasText: 'E2E Bulk 02' });
  await otherRow.getByRole('button').first().click();
  if (await back.isVisible().catch(() => false)) await back.click();
  await selectSettings(page);
  await page.getByRole('tablist', { name: '设置分区' }).getByRole('tab', { name: '黑名单' }).click();
  await expandQuarantine(page);
  await expect(page.getByRole('link', { name: subject })).toBeVisible();
  const other = await context.newPage();
  await other.goto('/?folder=settings&tab=blocked#quarantine');
  await other.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(other.getByText('邮件已释放到收件箱。')).toBeVisible();
  await expect(page.getByRole('link', { name: subject })).toHaveCount(0);
  await openFolder(page, '收件箱');
  await page.getByRole('listitem').filter({ hasText: subject }).getByRole('button').first().click();
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '回复', exact: true }).first()).toBeVisible();
  await other.close();
});

test('workspace deep link reconciles release and hides archive while quarantined', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `deep-link-${testInfo.project.name}@sender.test`;
  const subject = `Quarantine deep link ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
  const raw = [
    `From: Test Sender <${sender}>`, 'To: e2e-admin@flaremail.test',
    `Message-ID: <deep-link-${testInfo.project.name}@sender.test>`,
    `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'
  ].join('\r\n');
  expect((await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  })).ok()).toBeTruthy();
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const path = new URL((await link.getAttribute('href'))!, page.url()).pathname;
  const id = decodeURIComponent(path.slice('/messages/'.length));
  const reader = await context.newPage();
  await reader.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`);
  const detail = reader.locator('.fm-detail-shell').filter({ hasText: subject });
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toBeVisible();
  await expect(detail.getByRole('button', { name: '归档', exact: true })).toHaveCount(0);
  await reader.waitForLoadState('networkidle');
  const readAction = detail.locator('button[aria-label="标为已读"], button[aria-label="标为未读"]').first();
  await expect(readAction).toHaveCount(1);
  const remoteRead = (await readAction.getAttribute('aria-label')) === '标为已读';
  // Keep the released message off this page of the inbox while reconciling the retained reader.
  await reader.route('**/api/workspace/mailbox?**', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    if (payload.data?.page) payload.data.page.messages = payload.data.page.messages.filter((item: { id: string }) => item.id !== id);
    await route.fulfill({ response, json: payload });
  });
  let resumeRefresh!: () => void;
  let refreshStarted!: () => void;
  const refreshGate = new Promise<void>((resolve) => { resumeRefresh = resolve; });
  const refreshReady = new Promise<void>((resolve) => { refreshStarted = resolve; });
  await reader.route('**/api/workspace/messages/**', async (route) => {
    const target = new URL(route.request().url());
    if (route.request().method() !== 'GET' || decodeURIComponent(target.pathname) !== `/api/workspace/messages/${id}`) return route.continue();
    const response = await route.fetch();
    const payload = await response.json();
    payload.data.message.read = remoteRead;
    refreshStarted();
    await refreshGate;
    await route.fulfill({ response, json: payload });
  });
  // Start each explicit write while the reader is still verified. Hold the
  // PATCH until the remote metadata snapshot has already been taken, then
  // commit it before the stale GET returns. Neither action is available
  // from the unverified reader during that interval.
  const holdFlag = async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    await reader.route('**/api/workspace/messages/*/flags', async route => {
      started.resolve();
      await gate.promise;
      await route.continue();
    }, { times: 1 });
    return { started: started.promise, finish: async () => {
      const response = reader.waitForResponse(r => r.request().method() === 'PATCH' && r.url().includes('/flags'));
      gate.resolve();
      expect((await response).ok()).toBe(true);
    } };
  };
  const star = await holdFlag();
  await detail.getByRole('button', { name: '加星', exact: true }).click();
  await star.started;
  await expect(detail.getByRole('button', { name: '取消星标', exact: true })).toBeVisible();
  await page.getByRole('button', { name: `释放到收件箱 ${subject}` }).click();
  await expect(page.getByText('邮件已释放到收件箱。')).toBeVisible();
  await refreshReady;
  const readChanged = await reader.request.patch(`/api/workspace/messages/${encodeURIComponent(id)}/flags`, {
    headers: { origin: new URL(reader.url()).origin }, data: { read: remoteRead }
  });
  expect(readChanged.status()).toBe(200);
  await expect(detail.getByRole('button', { name: '取消星标', exact: true })).toHaveCount(0);
  await star.finish();
  resumeRefresh();
  await expect(detail.getByText('如需回复或转发，请先返回隔离区并释放邮件。')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: '取消星标', exact: true })).toBeVisible();
  await expect(readAction).toHaveAttribute('aria-label', remoteRead ? '标为未读' : '标为已读');
  await expect(detail.getByRole('button', { name: '回复', exact: true }).first()).toBeVisible();
  await expect(detail.getByRole('button', { name: '归档', exact: true })).toHaveCount(1);

  await reader.unroute('**/api/workspace/messages/**');
  let resumeSecond!: () => void;
  let secondStarted!: () => void;
  const secondGate = new Promise<void>((resolve) => { resumeSecond = resolve; });
  const secondReady = new Promise<void>((resolve) => { secondStarted = resolve; });
  await reader.route('**/api/workspace/messages/**', async (route) => {
    const target = new URL(route.request().url());
    if (route.request().method() !== 'GET' || decodeURIComponent(target.pathname) !== `/api/workspace/messages/${id}`) return route.continue();
    const response = await route.fetch();
    const payload = await response.json();
    payload.data.message.starred = false;
    secondStarted();
    await secondGate;
    await route.fulfill({ response, json: payload });
  });
  const read = await holdFlag();
  const nextRead = !remoteRead;
  if (await readAction.isVisible()) await readAction.click();
  else {
    await detail.getByRole('button', { name: '更多邮件操作' }).click();
    await reader.getByRole('menuitem', { name: remoteRead ? '标为未读' : '标为已读' }).click();
  }
  await read.started;
  await expect(readAction).toHaveAttribute('aria-label', nextRead ? '标为未读' : '标为已读');
  await page.evaluate((messageId) => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.postMessage({ type: 'mailbox-refresh', id: messageId });
    channel.close();
  }, id);
  await secondReady;
  await expect(readAction).toHaveCount(0);
  await read.finish();
  resumeSecond();
  await expect(detail.getByRole('button', { name: '加星', exact: true })).toBeVisible();
  await expect(readAction).toHaveAttribute('aria-label', nextRead ? '标为未读' : '标为已读');
  await reader.close();
});

test('cross-tab updates refresh the lists without erasing a failed operation', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked');
  await expect(page.getByLabel('发件人邮箱地址')).toBeEnabled();
  await page.route('**/api/workspace/blocked-senders', (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 503, json: { ok: false, error: { code: 'OFFLINE', message: 'Offline' } } })
    : route.continue());
  const unsaved = `failed-${testInfo.project.name}@sender.test`;
  const otherSender = `synced-${testInfo.project.name}@sender.test`;
  await page.getByLabel('发件人邮箱地址').fill(unsaved);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByRole('alert')).toContainText('无法保存');
  const other = await context.newPage();
  await other.goto('/?folder=settings&tab=blocked');
  await other.getByLabel('发件人邮箱地址').fill(otherSender);
  await other.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByRole('button', { name: `移除 ${otherSender}` })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('无法保存');
  await expect(page.getByLabel('发件人邮箱地址')).toHaveValue(unsaved);
  await other.close();
});

test('cross-tab changes retry a failed quarantine page', async ({ page, context }) => {
  await login(page);
  let failNext = true;
  await page.route('**/api/workspace/quarantine**', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor === 'page_two' && failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { ok: false, error: { code: 'OFFLINE', message: 'Offline' } } });
    }
    return route.fulfill({ json: { ok: true, data: {
      items: cursor ? [{ id: 'next', sender: 'test@example.test', subject: 'Retried page', timestamp: '2026-08-01T08:00:00Z' }] : [],
      previousCursor: cursor ? 'back' : null, nextCursor: cursor ? null : 'page_two'
    } } });
  });
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByRole('alert')).toContainText('无法读取');
  const other = await context.newPage();
  await other.goto('/');
  await other.evaluate(() => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.postMessage({ type: 'blocked-senders-changed' });
    channel.close();
  });
  await expect(page.getByRole('link', { name: 'Retried page' })).toBeVisible();
  await expect(page).toHaveURL(/quarantineCursor=page_two/u);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await other.close();
});

test('moving a quarantined deep link to trash refreshes another tab', async ({ page, context }, testInfo) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  const sender = `trash-sync-${testInfo.project.name}@sender.test`;
  const subject = `Quarantine trash ${testInfo.project.name}`;
  await page.getByLabel('发件人邮箱地址').fill(sender);
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
  const raw = [`From: ${sender}`, 'To: e2e-admin@flaremail.test', `Message-ID: <trash-sync-${testInfo.project.name}@sender.test>`, `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'Local fake message.'].join('\r\n');
  const accepted = await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
    data: raw, headers: { 'content-type': 'message/rfc822' }
  });
  expect(accepted.status()).toBe(200);
  await page.getByRole('button', { name: '刷新隔离区' }).click();
  const link = page.getByRole('link', { name: subject });
  await expect(link).toBeVisible();
  const path = new URL((await link.getAttribute('href'))!, page.url()).pathname;
  const id = decodeURIComponent(path.slice('/messages/'.length));
  const reader = await context.newPage();
  await reader.goto(`/?folder=inbox&message=${encodeURIComponent(id)}`);
  const detail = reader.locator('.fm-detail-shell').filter({ hasText: subject });
  await detail.getByRole('button', { name: '移入垃圾箱', exact: true }).click();
  await reader.getByRole('dialog', { name: '移入垃圾箱？' }).getByRole('button', { name: '移入垃圾箱', exact: true }).click();
  await expect(page.getByRole('button', { name: `释放到收件箱 ${subject}` })).toHaveCount(0);
  await reader.close();
});

test('blocked sender requests cannot update the next authentication session', async ({ page }) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked#quarantine');
  await expect(page.getByLabel('发件人邮箱地址')).toBeEnabled();
  let resume!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { resume = resolve; });
  const posted = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/api/workspace/blocked-senders', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    started();
    await waiting;
    await route.fulfill({ json: { ok: true, data: { email: 'stale@example.test' } } }).catch(() => undefined);
  });
  await page.getByLabel('发件人邮箱地址').fill('draft@example.test');
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await posted;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('flaremail:auth-expired', { detail: { source: 'worker-session' } })));
  resume();
  await expect(page.getByLabel('发件人邮箱地址')).toHaveValue('draft@example.test');
  await expect(page.getByText('stale@example.test')).toHaveCount(0);
  await expect(page.getByLabel('发件人邮箱地址')).toBeDisabled();
  await expect(page.getByRole('button', { name: '刷新隔离区' })).toBeDisabled();
  await page.getByRole('button', { name: '检查登录状态' }).click();
  await expect(page.getByLabel('发件人邮箱地址')).toBeEnabled();
  await expect(page.getByLabel('发件人邮箱地址')).toHaveValue('draft@example.test');
  await expect(page.getByText('stale@example.test')).toHaveCount(0);
});


test('failed block keeps its error and input until the owner retries the action', async ({ page }) => {
  await login(page);
  await page.goto('/?folder=settings&tab=blocked');
  await expect(page.getByLabel('发件人邮箱地址')).toBeEnabled();
  let failNext = true;
  let resume!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const intercepted = new Promise<void>((resolve) => { started = resolve; });
  await page.route('**/api/workspace/blocked-senders', async (route) => {
    if (route.request().method() === 'POST' && failNext) {
      failNext = false;
      started();
      await gate;
      return route.fulfill({ status: 503, json: { ok: false, error: { code: 'OFFLINE', message: 'Offline' } } });
    }
    return route.continue();
  });
  await page.getByLabel('发件人邮箱地址').fill('retry@example.test');
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await intercepted;
  await page.evaluate(() => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.postMessage({ type: 'blocked-senders-changed' });
    channel.close();
  });
  await page.getByRole('tab', { name: '个人资料' }).click();
  const failed = page.waitForResponse((response) => response.url().endsWith('/api/workspace/blocked-senders') && response.status() === 503);
  resume();
  await failed;
  await page.getByRole('tab', { name: '黑名单' }).click();
  await expect(page.getByRole('alert')).toContainText('无法保存');
  await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('发件人邮箱地址')).toHaveValue('retry@example.test');
  await page.getByRole('button', { name: '加入黑名单' }).click();
  await expect(page.getByText('发件人已加入黑名单。')).toBeVisible();
  await page.getByRole('button', { name: '移除 retry@example.test' }).click();
});

for (const recovery of ['refresh', 'reload', 'late'] as const) {
  test(`a lost sender rule write is reconciled after ${recovery}`, async ({ page, context }, testInfo) => {
    await login(page);
    await page.goto('/?folder=settings&tab=blocked#quarantine');
    const other = await context.newPage();
    await other.goto('/?folder=settings&tab=blocked#quarantine');
    await expect(other.getByLabel('发件人邮箱地址')).toBeEnabled();
    const sender = `rule-lost-${recovery}-${testInfo.project.name}@sender.test`;
    await page.route('**/api/workspace/blocked-senders', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      if (recovery !== 'late') {
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
      }
      await route.abort('failed');
    });
    try {
      await page.getByLabel('发件人邮箱地址').fill(sender);
      await page.getByRole('button', { name: '加入黑名单' }).click();
      await expect(page.getByRole('alert')).toBeVisible();
      if (recovery === 'late') {
        const response = await page.request.post('/api/workspace/blocked-senders', {
          headers: { origin: new URL(page.url()).origin }, data: { email: sender }
        });
        expect(response.ok()).toBeTruthy();
      }
      if (recovery === 'reload') await page.reload({ waitUntil: 'domcontentloaded' });
      else await page.getByRole('button', { name: '刷新隔离区' }).click();
      await expect(page.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
      await expect(other.getByRole('button', { name: `移除 ${sender}` })).toBeVisible();
    } finally {
      await other.close();
    }
  });
}

test('Cloudflare usage saves the Workers plan, warns on D1 and opens Trash', async ({ page }) => {
  await login(page);
  await selectSettings(page);
  await page.getByRole('tab', { name: '诊断', exact: true }).click();

  const panel = page.locator('#settings-cloudflare-usage');
  const plan = panel.getByLabel('Workers 套餐');
  await expect(plan).toHaveValue('auto');
  await plan.selectOption('free');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(plan).toBeEnabled();
  await expect(panel.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(plan).toHaveValue('free');
  await expect(panel.getByText(/500 MB/)).toBeVisible();

  await page.route('**/api/workspace/cloudflare-usage', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.data.d1Bytes = 450_000_000;
    payload.data.d1Account = { reads: 4_000_000, writes: 90_000 };
    payload.data.analytics = 'available';
    payload.data.r2 = { bytes: 9_000_000_000, measuredAt: payload.data.checkedAt, partial: false, source: 'analytics' };
    await route.fulfill({ response, json: payload });
  });
  await panel.getByRole('button', { name: '刷新用量', exact: true }).click();
  await expect(panel.getByText(/80%.*接近上限/)).toBeVisible();
  await expect(panel.getByText(/90%.*即将用完/)).toHaveCount(2);
  await expect(panel.getByText(/暂缓批量清理/)).toBeVisible();
  await expect(panel.getByText(/可能接近或超过 R2 Standard/)).toBeVisible();
  await panel.getByRole('button', { name: '查看垃圾箱' }).click();
  await expect(page).toHaveURL(/folder=trash/u);
  await page.unroute('**/api/workspace/cloudflare-usage');

  await selectSettings(page);
  const diagnostics = page.getByRole('tab', { name: '诊断', exact: true });
  if (await diagnostics.getAttribute('aria-selected') !== 'true') await diagnostics.click();
  await plan.selectOption('auto');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await expect(plan).toBeEnabled();
  await expect(panel.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
});

test.describe('workspace shell', () => {
  test.beforeEach(async ({}, testInfo) => {
    test.skip(!testInfo.project.name.includes('desktop'), 'Drives the full desktop-to-mobile breakpoint matrix.');
  });

  test('keeps drawer focus, list state and stored sidebar choice across breakpoints', async ({ page, consoleErrors }) => {
    await login(page);
    const sidebar = page.locator('#fm-main-sidebar');
    const toggle = page.locator('#fm-nav-toggle');
    const drawer = page.locator('#mobile-navigation-drawer');
    const mobile = page.locator('#fm-mobile-toggle');
    const url = page.url();
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/flags') || request.url().includes('/body')) writes.push(request.method());
    });
    await page.setViewportSize({ width: 1200, height: 810 });
    await expect(sidebar).toHaveCSS('width', '224px');
    await expect(sidebar.locator('nav [aria-current=page]')).toHaveAccessibleName(/^收件箱/u);
    const initial = await page.evaluate(() => localStorage.getItem('flaremail-layout-v1'));
    for (const width of [1199, 1024, 901]) {
      await page.setViewportSize({ width, height: 810 });
      await expect(sidebar).toHaveCSS('width', '64px');
      await expect(toggle).toHaveAttribute('aria-haspopup', 'dialog');
      await toggle.press('Enter');
      await expect(drawer).toHaveCSS('width', '336px');
      await expect(drawer.locator('[aria-current=page]')).toHaveAccessibleName(/^收件箱/u);
      await expect(drawer.getByRole('button', { name: '新建标签' })).toBeVisible();
      await expect(drawer.getByRole('button', { name: '域名', exact: true })).toBeVisible();
      await expect(drawer.locator(':focus')).toHaveCount(1);
      await page.keyboard.press('Escape');
      await expect(toggle).toBeFocused();
      await assertNoHorizontalOverflow(page);
    }
    await toggle.press('Enter');
    await expect(drawer.locator(':focus')).toHaveCount(1);
    await page.setViewportSize({ width: 900, height: 844 });
    await expect(drawer).toHaveCount(0);
    await expect(mobile).toBeFocused();
    for (const width of [900, 899, 768, 641, 640, 390, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 223 : 844 });
      await expect(sidebar).toBeHidden();
      await mobile.press('Enter');
      await expect(drawer).toHaveCSS('width', `${Math.min(336, width - 48)}px`);
      await expect(drawer.locator(':focus')).toHaveCount(1);
      await page.keyboard.press('Shift+Tab');
      await expect(drawer.locator(':focus')).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(mobile).toBeFocused();
      await assertNoHorizontalOverflow(page);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(sidebar).toHaveCSS('width', '224px');
    await expect(page).toHaveURL(url);
    expect(await page.evaluate(() => localStorage.getItem('flaremail-layout-v1'))).toBe(initial);
    expect(writes).toEqual([]);
    await assertNoConsoleErrors(consoleErrors);
  });

  test('preserves legacy preferences and supports both keyboard and single-click width choices', async ({ page, consoleErrors }) => {
    await login(page);
    await page.evaluate(() => localStorage.setItem('flaremail-layout-v1', JSON.stringify({
      version: 1, sidebarCollapsed: false, density: 'comfortable', readingLayout: 'split', listWidth: 293
    })));
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('flaremail-layout-v1')!).listWidth);
    const divider = page.getByRole('separator', { name: '调整邮件列表宽度' });
    const panel = page.locator('#fm-mail-list');
    const preferences = page.getByRole('button', { name: '显示偏好' });
    const group = page.getByRole('group', { name: '列表宽度' });
    async function checkWidth(width: number) {
      await expect(divider).toHaveAttribute('aria-valuenow', String(width));
      await expect(panel).toHaveCSS('width', `${width}px`);
    }
    await checkWidth(320);
    await expect(divider).toHaveAttribute('aria-controls', 'fm-mail-list');
    await expect(divider).toHaveAttribute('aria-valuemin', '320');
    await page.locator('#fm-nav-toggle').press('Enter');
    expect(await stored()).toBe(293);
    await page.getByRole('button', { name: '跳转到邮件列表' }).press('Enter');
    await expect(panel).toBeFocused();
    await page.getByRole('button', { name: '跳转到邮件正文' }).press('Enter');
    await expect(page.locator('#fm-mail-reader')).toBeFocused();
    await divider.focus();
    for (const [key, width] of [['ArrowRight', 336], ['End', 480], ['ArrowLeft', 464], ['Home', 320], ['Enter', 384]] as const) {
      await page.keyboard.press(key);
      await checkWidth(width);
      expect(await stored()).toBe(width);
    }
    await preferences.press('Enter');
    await group.getByRole('button', { name: '宽', exact: true }).click();
    await checkWidth(480);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 901, height: 800 });
    await checkWidth(400);
    expect(await stored()).toBe(480);
    await expect(divider).toHaveAttribute('aria-valuemax', '400');
    expect((await page.locator('#fm-mail-reader').boundingBox())!.width).toBeGreaterThanOrEqual(400);
    await page.setViewportSize({ width: 1200, height: 800 });
    await checkWidth(480);
    await expect(page.locator('#fm-main-sidebar')).toHaveCSS('width', '64px');
    await preferences.press('Enter');
    await group.getByRole('button', { name: '标准', exact: true }).press('Enter');
    await checkWidth(384);
    await page.keyboard.press('Escape');
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x + 4, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + 44, box.y + 80);
    await page.mouse.up();
    await checkWidth(424);
    expect(await stored()).toBe(424);
    await page.mouse.down();
    await page.mouse.move(box.x + 76, box.y + 80);
    await checkWidth(456);
    await page.setViewportSize({ width: 1200, height: 740 });
    await checkWidth(424);
    await page.mouse.up();
    expect(await stored()).toBe(424);
    await assertNoConsoleErrors(consoleErrors);
  });
});

test('transfers category focus across container changes without opening mail', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  const activity: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && (request.method() !== 'GET' || path.startsWith('/api/workspace/messages/'))) {
      activity.push(request.method() + ' ' + path);
    }
  });
  const tabs = page.getByRole('tablist', { name: '收件箱分类' });
  const picker = page.getByRole('combobox', { name: '收件箱分类', exact: true });
  const panel = page.locator('#inbox-category-panel');
  const all = tabs.getByRole('tab', { name: '全部', exact: true });
  await all.hover();
  await all.focus();
  await all.press('ArrowLeft');
  await expect(page).toHaveURL(/category=promotions/u);
  const url = page.url();
  const selected = tabs.getByRole('tab', { name: '营销推广' });
  await expect(selected).toBeFocused();
  // Keep the desktop viewport fixed and vary only the available list width.
  const list = page.locator('.mail-list-panel');
  await list.evaluate((element) => { element.style.maxWidth = '384px'; });
  await expect(picker).toBeFocused();
  await expect(picker).toHaveValue('promotions');
  await expect(picker.locator('option')).toHaveCount(7);
  await expect(tabs).toHaveCount(0);
  await expect(panel).not.toHaveAttribute('aria-labelledby');
  await expect(picker).toHaveAttribute('aria-controls', 'inbox-category-panel');
  await list.evaluate((element) => { element.style.removeProperty('max-width'); });
  await expect(selected).toBeFocused();
  await expect(panel).toHaveAttribute('aria-labelledby', 'inbox-tab-promotions');
  await expect(picker).toHaveCount(0);
  await expect(page).toHaveURL(url);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(picker).toBeFocused();
  await picker.press('Home');
  await expect(picker).toHaveValue('all');
  await expect(page).not.toHaveURL(/category=|message=/u);
  await expect(page.locator('.mail-list-item-button').first()).toBeVisible();
  expect(activity).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps one named identity control at the 144px boundary and Sent filters reachable', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await login(page);
  const scope = page.getByRole('combobox', { name: '按邮件身份筛选' });
  const summary = page.locator('.folder-header .summary');
  const address = 'address:00000000-0000-4000-8000-000000000022';
  await scope.selectOption(address);
  await expect(page).toHaveURL(/identity=address%3A/u);
  await expect(scope).toHaveAttribute('title', 'support@flaremail.test');
  await scope.focus();
  for (const width of [143, 144, 143]) {
    await scope.evaluate((element, px) => { element.parentElement!.style.flex = '0 0 ' + px + 'px'; }, width);
    await expect(scope).toHaveCSS('width', width + 'px');
    await expect(scope).toBeFocused();
    await expect(scope).toHaveValue(address);
    await expect(scope.locator('option:checked')).toContainText('support@flaremail.test');
    if (width === 143) {
      await expect(summary).toBeVisible();
      await expect(summary).toHaveText('support@flaremail.test');
      await expect(summary).toHaveAttribute('aria-hidden', 'true');
    } else await expect(summary).toBeHidden();
  }
  await scope.evaluate((element) => { element.parentElement!.style.removeProperty('flex'); });
  await assertNoHorizontalOverflow(page);
  await openFolder(page, '已发送');
  const filters = page.getByRole('group', { name: '邮件筛选' });
  await expect(filters.getByRole('button')).toHaveCount(4);
  const attention = filters.getByRole('button', { name: '待处理投递异常' });
  await attention.click();
  await expect(attention).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/filter=attention/u);
  await expect(scope).toHaveValue(address);
  await expect(page).not.toHaveURL(/message=/u);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('fits the longest English category on a 320px screen', async ({ page, consoleErrors }) => {
  await login(page);
  await page.evaluate(() => {
    localStorage.setItem('flaremail-locale', 'en');
    document.cookie = 'flaremail-locale=en; Path=/';
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/?folder=inbox&category=updates', { waitUntil: 'domcontentloaded' });
  const picker = page.getByRole('combobox', { name: 'Inbox categories' });
  await expect(picker).toHaveValue('updates');
  await expect(picker.locator('option:checked')).toHaveText('Service notifications');
  await expect(page.locator('.select-page').getByText('This page', { exact: true })).toBeVisible();
  await expect(page.locator('#fm-select-loaded')).toHaveAccessibleName(/This page/u);
  const room = await picker.evaluate((element: HTMLSelectElement) => {
    const context = document.createElement('canvas').getContext('2d')!;
    const style = getComputedStyle(element);
    context.font = style.font;
    return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      - context.measureText(element.selectedOptions[0].text).width;
  });
  expect(room).toBeGreaterThanOrEqual(16); // Space for the native indicator.
  const refresh = page.getByRole('button', { name: 'Refresh message list', exact: true });
  await refresh.focus();
  const tip = page.getByRole('tooltip', { name: 'Refresh message list', exact: true });
  await expect(tip).toBeInViewport({ ratio: 1 });
  const bounds = (await tip.boundingBox())!;
  const filters = page.getByRole('group', { name: 'Mail filters' });
  expect(bounds.y + bounds.height).toBeLessThanOrEqual((await filters.boundingBox())!.y);
  await page.keyboard.press('Escape');
  await expect(tip).toBeHidden();
  await expect(refresh).toBeFocused();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps mail row targets separate during Tab, hover, selection and scrolling', async ({ page, consoleErrors }) => {
  await login(page);
  const row = page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' });
  const open = row.locator('.mail-list-item-button');
  const checkbox = row.getByRole('checkbox');
  const star = row.locator('.row-star button');
  const reads: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/workspace/messages/') || path.endsWith('/mailbox/mutate')) {
      reads.push(request.method() + ' ' + path);
    }
  });
  await expect(open).toHaveAccessibleName(/E2E HTML Safety.*含附件/u);
  await expect(open.locator('.row-meta svg')).toBeVisible();
  await expect(open.locator('time')).toBeVisible();
  const height = (await row.boundingBox())!.height;
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  if (page.viewportSize()!.width > 900) {
    expect(height).toBeGreaterThanOrEqual(48);
    expect(height).toBeLessThanOrEqual(64);
  } else expect(height).toBeGreaterThanOrEqual(84);
  await open.hover();
  const sizes = await row.evaluate((element) => {
    const coarse = matchMedia('(any-pointer: coarse), (max-width: 900px)').matches;
    const controls = [...element.querySelectorAll('.row-select, button')].filter((control) => control.clientWidth > 0);
    return { coarse, targets: controls.map((control) => {
      const box = control.getBoundingClientRect();
      return { left: box.left, right: box.right, size: Math.min(box.width, box.height),
        hit: control.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
    }) };
  });
  expect(sizes.targets.length).toBeGreaterThanOrEqual(3);
  for (const [index, target] of sizes.targets.entries()) {
    expect(target.size).toBeGreaterThanOrEqual(sizes.coarse ? 44 : 32);
    expect(target.hit).toBe(true);
    if (index) expect(target.left).toBeGreaterThanOrEqual(sizes.targets[index - 1].right);
  }
  await checkbox.focus();
  await page.keyboard.press('Tab');
  await expect(open).toBeFocused();
  await expect(open).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Tab');
  await expect(star).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(open).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(checkbox).toBeFocused();
  await page.keyboard.press('Space');
  await expect(checkbox).toBeChecked();
  await expect(open).not.toHaveAttribute('aria-current', 'true');
  await row.locator('.row-select').click({ position: { x: 4, y: 4 } });
  await expect(checkbox).not.toBeChecked();
  await page.locator('.mail-list-item-button').last().scrollIntoViewIfNeeded();
  await open.scrollIntoViewIfNeeded();
  await expect(page).not.toHaveURL(/message=/u);
  await expect(page.locator('.mail-detail-panel')).toBeHidden();
  expect(reads).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('retains the long sender, subject and attachment in the row name at narrow widths', async ({ page, consoleErrors }) => {
  await login(page);
  const subject = 'E2E HTML Safety ' + '长标题與数字1234567890'.repeat(12);
  const sender = 'long-synthetic-mailbox-for-truncation-1234567890@subdomain.flaremail.test';
  await page.route((url) => url.pathname === '/', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replaceAll('E2E HTML Safety', subject).replaceAll('HTML Safety Sender', sender);
    await route.fulfill({ response, body });
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  const open = page.locator('.mail-list-item-button').filter({ hasText: subject });
  await expect(open).toBeVisible();
  const name = await open.ariaSnapshot();
  expect(name).toContain(sender);
  expect(name).toContain(subject);
  await expect(open).toHaveAccessibleName(/含附件/u);
  for (const width of [320, 390, 901, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    // Earlier quarantine tests add newer messages to this shared inbox.
    // Measure the fixture's contents once its row is actually on screen.
    await open.scrollIntoViewIfNeeded();
    await expect(open.locator('.row-meta svg')).toBeInViewport();
    await expect(open.locator('time')).toBeInViewport();
    await expect.poll(() => open.evaluate((element) => {
      const sender = element.querySelector('.row-sender')!;
      const subject = element.querySelector('.row-subject > span')!;
      return sender.scrollWidth > sender.clientWidth && subject.scrollWidth > subject.clientWidth &&
        element.scrollWidth <= element.clientWidth + 1 && element.closest('.fm-list-scroll')!.scrollWidth <= element.closest('.fm-list-scroll')!.clientWidth + 1;
    })).toBe(true);
    await assertNoHorizontalOverflow(page);
  }
  await expect(page).not.toHaveURL(/message=/u);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps the inbox tools and focused selection reachable without opening a message', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  const panel = page.locator('.mail-list-panel');
  const toolbar = panel.getByRole('group', { name: '批量邮件操作' });
  const toggle = toolbar.getByRole('checkbox');
  const categories = panel.getByRole('combobox', { name: '收件箱分类' });
  const rows = panel.getByRole('listitem');
  const activity: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/workspace/messages/') || path.endsWith('/mailbox/mutate') || path.endsWith('/mailbox/categories')) {
      activity.push(request.method() + ' ' + path);
    }
  });
  await expect(categories).toBeVisible();
  await expect(rows.nth(6)).toBeInViewport({ ratio: 0.99 });
  await toggle.focus();
  await page.keyboard.press('Tab');
  await expect(categories).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(toggle).toBeFocused();

  const lastVisible = rows.nth(6).getByRole('checkbox');
  await rows.nth(5).locator('.row-star button').focus();
  await page.keyboard.press('Tab');
  await expect(lastVisible).toBeFocused();
  await page.keyboard.press('Space');
  await expect(lastVisible).toBeChecked();
  await expect(lastVisible).toBeInViewport({ ratio: 1 });
  await expect(toggle).toHaveAttribute('aria-checked', 'mixed');
  const scope = toolbar.getByRole('combobox', { name: '线程操作范围' });
  await expect(scope).toHaveValue('selected');
  await page.setViewportSize({ width: 320, height: 720 });
  await toggle.focus();
  await page.keyboard.press('Tab');
  await expect(scope).toBeFocused();
  await page.keyboard.press('Tab');
  const move = toolbar.getByRole('button', { name: '更改收件分类' });
  await expect(move).toBeFocused();
  await page.keyboard.press('Enter');
  const item = page.getByRole('menuitem', { name: '服务通知' });
  await expect(item).toBeInViewport({ ratio: 0.99 });
  expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.keyboard.press('Escape');
  await expect(move).toBeFocused();
  const bounds = await toolbar.evaluate((element) => {
    const controls = [...element.querySelectorAll('.bulk-select-control, select, button')].filter(item => item.clientWidth);
    return controls.map(item => {
      const box = item.getBoundingClientRect();
      return { size: Math.min(box.width, box.height), hit: item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
    });
  });
  expect(bounds.length).toBeGreaterThanOrEqual(8);
  for (const control of bounds) {
    expect(control.size).toBeGreaterThanOrEqual(44);
    expect(control.hit).toBe(true);
  }
  expect(await panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await page.setViewportSize({ width: 320, height: 223 });
  await move.scrollIntoViewIfNeeded();
  await move.press('Enter');
  const lastOption = page.getByRole('menuitem', { name: '恢复自动分类' });
  await expect(lastOption).toBeVisible();
  await page.keyboard.press('End');
  await expect(lastOption).toBeFocused();
  await expect(lastOption).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press('Escape');
  await expect(move).toBeFocused();
  await page.setViewportSize({ width: 320, height: 720 });
  await toggle.press('Space');
  await expect(toggle).toBeChecked();
  await toggle.press('Space');
  await expect(scope).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(page).not.toHaveURL(/message=/u);
  expect(activity).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

function listPosition(row: Locator) {
  return row.evaluate(element => {
    const list = element.closest('.fm-list-scroll')!;
    const bounds = [list, element, element.nextElementSibling!].map(item => {
      const { x, y, width, height } = item.getBoundingClientRect();
      return [x, y, width, height];
    });
    return { scrollTop: list.scrollTop, bounds };
  });
}

test('keeps a scrolled selection still while refreshing, dismissing failure and retrying', async ({ page, consoleErrors, hasTouch }) => {
  await login(page);
  const list = page.locator('.fm-list-scroll');
  const row = list.getByRole('listitem').filter({ hasText: 'E2E Bulk 18' });
  const checked = row.getByRole('checkbox');
  const refresh = page.getByRole('button', { name: '刷新邮件列表', exact: true });
  const alert = list.getByRole('alert').filter({ hasText: '已保留上次列表' });
  const updating = list.getByRole('status').filter({ hasText: '正在更新邮件' });
  const activate = (control: Locator) => hasTouch ? control.tap() : control.press('Enter');
  await checked.check();
  await row.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const before = await listPosition(row);
  expect(before.scrollTop).toBeGreaterThan(0);

  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/workspace/')) writes.push(path);
  });
  const first = Promise.withResolvers<void>();
  let requests = 0;
  await page.route('**/api/workspace/mailbox?**', async route => {
    const attempt = ++requests;
    if (attempt === 1) await first.promise;
    if (attempt > 2) return route.continue();
    return route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } });
  });
  try {
    await activate(refresh);
    await expect(updating).toBeInViewport();
    await checked.focus();
    expect(await listPosition(row)).toEqual(before);
  } finally {
    first.resolve();
  }
  await expect(alert).toBeInViewport();
  await expect(checked).toBeFocused();
  await expect(checked).toBeChecked();
  expect(await listPosition(row)).toEqual(before);
  const compose = page.getByRole('button', { name: '写邮件', exact: true }).first();
  await compose.focus();
  await expect(compose).toBeFocused();
  for (const control of [compose, page.getByRole('searchbox', { name: '搜索邮件' })]) {
    expect(await control.evaluate(element => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    })).toBe(true);
  }
  await activate(list.getByRole('button', { name: '关闭通知' }));
  await expect(alert).toBeHidden();
  expect(await listPosition(row)).toEqual(before);
  expect(requests).toBe(1);

  await activate(refresh);
  await expect(alert).toBeInViewport();
  const retry = list.getByRole('button', { name: '重试', exact: true });
  await expect(retry).toBeInViewport({ ratio: 0.99 });
  await activate(retry);
  await expect(page.getByRole('status').filter({ hasText: '邮件列表已刷新' })).toBeVisible();
  await expect(alert).toBeHidden();
  await expect(checked).toBeChecked();
  expect(await listPosition(row)).toEqual(before);
  expect(requests).toBe(3);
  expect(writes).toEqual([]);
  await assertNoConsoleErrors(consoleErrors.filter(entry => !/^Failed to load resource: the server responded with a status of 503/u.test(entry)));
});

test('keeps list retry and dismissal reachable beside a persistent notification', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await login(page);
  const offline = { status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } };
  await page.route('**/api/workspace/messages/*/flags', route => route.fulfill(offline));
  const list = page.locator('.fm-list-scroll');
  await list.getByRole('listitem').first().locator('.row-star button').click();
  const toast = page.locator('.toast-region').getByRole('alert');
  await expect(toast).toBeVisible();
  let requests = 0;
  await page.route('**/api/workspace/mailbox?**', route => ++requests === 1 ? route.fulfill(offline) : route.continue());
  await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
  const retry = list.getByRole('button', { name: '重试', exact: true });
  const dismiss = list.getByRole('button', { name: '关闭通知', exact: true });
  const closeError = toast.getByRole('button', { name: '关闭通知', exact: true });
  for (const button of [retry, dismiss, closeError]) {
    await expect(button).toBeInViewport({ ratio: 0.99 });
    expect(await button.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  }
  await retry.click();
  await expect(page.getByRole('status').filter({ hasText: '邮件列表已刷新' })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(toast).toBeVisible();
  await closeError.click();
  await expect(toast).toHaveCount(0);
  expect(requests).toBe(2);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors.filter(entry => !/^Failed to load resource: the server responded with a status of 503/u.test(entry)));
});

test('keeps cached rows only for the active identity and retries that scope once', async ({ page, consoleErrors }) => {
  await login(page);
  const list = page.locator('.fm-list-scroll');
  const rows = list.getByRole('listitem');
  const first = list.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' });
  await expect(first).toBeVisible();
  const firstHeight = (await first.boundingBox())!.height;
  const identity = 'address:00000000-0000-4000-8000-000000000022';
  const requests: (string | null)[] = [];
  const activity: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/workspace/messages/') || path.endsWith('/mailbox/mutate')) activity.push(path);
  });
  let release = () => {};
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/mailbox?**', async (route) => {
    const scope = new URL(route.request().url()).searchParams.get('identity');
    requests.push(scope);
    if (requests.length > 2) return route.continue();
    if (scope) await hold;
    await route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } });
  });
  try {
    await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
    await expect(list.getByRole('alert')).toContainText('已保留上次列表');
    await expect(first).toBeVisible();
    await page.getByLabel('按邮件身份筛选').selectOption(identity);
    const loading = list.getByRole('status', { name: '正在加载邮件' });
    await expect(loading).toBeVisible();
    await expect(list.getByRole('alert')).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    await expect(loading.locator('.skeleton-row').first()).toHaveCSS('height', `${firstHeight}px`);
    expect(await list.evaluate(el => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight])).toEqual([0, 0]);
    release();
    await expect(list.getByRole('alert')).toHaveText(/邮件列表加载失败/u);
    await expect(list.getByText('邮件列表加载失败', { exact: true })).toHaveCount(1);
    await expect(rows).toHaveCount(0);
    await expect(list.getByRole('navigation')).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: '选择已加载邮件' })).toBeDisabled();
    await page.locator('#fm-mail-list').focus();
    await page.keyboard.press('j');
    await page.keyboard.press('k');
    const retry = list.getByRole('button', { name: '重试' });
    await retry.press('Enter');
    await expect(list.getByRole('heading', { name: '当前范围内暂无邮件' })).toBeVisible();
    await expect(list).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(list.getByRole('button', { name: '刷新列表' })).toBeFocused();
    await expect(list.getByRole('alert')).toHaveCount(0);
    await expect(page).not.toHaveURL(/message=/u);
    expect(requests).toEqual([null, identity, identity]);
    expect(activity).toEqual([]);
  } finally {
    release();
  }
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors.filter((entry) => !/^Failed to load resource: the server responded with a status of 503/u.test(entry)));
});

test('distinguishes an empty category from the Inbox and keeps empty refresh failures actionable', async ({ page }) => {
  await login(page);
  await page.goto('/?folder=inbox&category=updates', { waitUntil: 'domcontentloaded' });
  const list = page.locator('.fm-list-scroll');
  await expect(list.getByRole('heading', { name: '此分类暂无邮件' })).toBeVisible();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/mailbox?**', async route => {
    await gate;
    await route.fulfill({ status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE', message: 'Synthetic failure' } } });
  }, { times: 1 });
  try {
    await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
    await expect(list.getByRole('status', { name: '正在加载邮件' })).toBeVisible();
    await expect(list.getByRole('button')).toHaveCount(0);
    release();
    await expect(list.getByRole('alert')).toContainText('邮件列表加载失败');
    await expect(list.getByText('此分类暂无邮件')).toHaveCount(0);
    await list.getByRole('button', { name: '重试' }).click();
    await expect(list.getByRole('heading', { name: '此分类暂无邮件' })).toBeVisible();
    await list.getByRole('button', { name: '清除搜索和筛选' }).click();
    await expect(list.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })).toBeVisible();
    await expect(page).not.toHaveURL(/category=|message=/u);
  } finally {
    release();
  }
});

test('keeps search preedit local and submits only the committed text after composition', async ({ page, consoleErrors }) => {
  await login(page);
  const search = page.getByRole('searchbox', { name: '搜索邮件' });
  const queries: string[] = [];
  const actions: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/workspace/mailbox' && url.searchParams.has('q')) queries.push(url.searchParams.get('q')!);
    if (url.pathname.startsWith('/api/workspace/messages/') || url.pathname.endsWith('/mailbox/mutate')) actions.push(url.pathname);
  });

  await search.focus();
  // An IME can start during debounce and deliver an unflagged input before
  // compositionend, followed by another input with the committed text.
  await search.evaluate((field: HTMLInputElement) => {
    field.value = 'subject:';
    field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    field.value = 'subject:zhong';
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500); // Observe a full 250 ms debounce with the candidate still open.
  expect(queries).toEqual([]);
  await expect(search).toHaveValue('subject:zhong');
  expect(new URL(page.url()).searchParams.get('q')).toBe('subject:');
  const query = 'subject:中文ＡＢ';
  await search.evaluate((field: HTMLInputElement, value) => {
    field.value = value;
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: value }));
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
  }, query);
  await expect(page.getByRole('heading', { name: '没有匹配的邮件' })).toBeVisible();
  expect(queries).toEqual([query]);
  expect(new URL(page.url()).searchParams.get('q')).toBe(query);

  const help = page.getByRole('button', { name: '搜索语法' });
  await help.press('Enter');
  const dialog = page.getByRole('dialog', { name: '搜索语法' });
  await expect(dialog).toContainText('attachment:yes');
  await expect(dialog.getByRole('button', { name: '关闭' })).toBeFocused();
  await page.keyboard.press('c');
  await page.keyboard.press('Escape');
  await expect(help).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(search).toHaveValue(query);
  await search.press('Escape');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await expect(page).not.toHaveURL(/[?&](q|message)=/u);
  await expect(page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })).toBeVisible();
  expect(queries).toEqual([query]);
  expect(actions).toEqual([]);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('holds an incomplete search without showing stale mail or marking a message read', async ({ page, consoleErrors }) => {
  await login(page);
  const requests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.includes('/workspace/messages/') || url.pathname.endsWith('/mailbox/mutate') ||
        (url.pathname.endsWith('/mailbox') && url.searchParams.has('q'))) requests.push(url.pathname);
  });
  const search = page.getByRole('searchbox', { name: '搜索邮件' });
  const help = page.getByRole('heading', { name: '请检查搜索条件' });
  const rows = page.locator('.fm-list-scroll').getByRole('listitem');
  await expect(rows.first()).toBeVisible();
  for (const term of ['subject:', 'is:trash from:"incomplete', 'date:2026-02-30']) {
    await search.fill(term);
    await expect(search).toHaveAttribute('aria-invalid', 'true');
    await expect(search).toBeFocused();
    await expect(search).toHaveValue(term);
    await expect(help).toBeVisible();
    await expect(rows).toHaveCount(0);
    await expect(page.getByRole('button', { name: '刷新邮件列表', exact: true })).toBeDisabled();
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(rows.first()).toBeVisible();
  }
  expect(requests).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('recovers a reloaded invalid search without dropping its address or following the old message link', async ({ page, consoleErrors }) => {
  await login(page);
  const identity = 'address:00000000-0000-4000-8000-000000000022';
  const url = '/?' + new URLSearchParams({ folder: 'inbox', q: 'subject:', identity, message: 'email:e2e-html-inbox-message' });
  const details: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.includes('/workspace/messages/') || path.endsWith('/mailbox/mutate')) details.push(path);
  });
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
  expect(response?.ok()).toBe(true);
  await expect(page.getByRole('heading', { name: '请检查搜索条件' })).toBeVisible();
  const input = page.getByRole('searchbox', { name: '搜索邮件' });
  await expect(input).toHaveValue('subject:');
  await expect(page.getByRole('listitem')).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  await input.fill('subject:unmatched-fixture');
  await input.press('Enter');
  await expect(page.getByRole('heading', { name: '没有匹配的邮件' })).toBeVisible();
  await expect(input).toHaveValue('subject:unmatched-fixture');
  await expect(page.locator('#mail-identity-filter')).toHaveValue(identity);
  await expect(page).not.toHaveURL(/message=/u);
  expect(details).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('clears only the search text within an identity and rejects late search results', async ({ page }) => {
  await login(page);
  const search = page.getByRole('searchbox', { name: '搜索邮件' });
  const scope = page.getByLabel('按邮件身份筛选');
  const support = 'address:00000000-0000-4000-8000-000000000022';
  const query = 'subject:"E2E Inbox Welcome"';
  const welcome = page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' });
  await expect(welcome).toBeVisible();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requested: (string | null)[] = [];
  await page.route('**/api/workspace/mailbox?**', async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('q') !== query) return route.continue();
    requested.push(params.get('identity'));
    if (params.has('identity')) return route.continue();
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response }).catch(() => {}); // Superseded requests can already be cancelled.
  });
  try {
    await search.fill(query);
    await expect.poll(() => requested.length).toBe(1);
    await expect(search).toHaveAttribute('aria-busy', 'true');
    await scope.selectOption(support);
    await expect(page.getByRole('heading', { name: '没有匹配的邮件' })).toBeVisible();
    await expect(search).toHaveAttribute('aria-busy', 'false');
    release();
    await search.press('Escape');
    await expect(page.getByRole('heading', { name: '当前范围内暂无邮件' })).toBeVisible();
    await expect(welcome).toHaveCount(0);
    await expect(scope).toHaveValue(support);
    expect(new URL(page.url()).searchParams.get('identity')).toBe(support);
    await expect(page).not.toHaveURL(/[?&](q|message)=/u);
    expect(requested).toEqual([null, support]);
  } finally {
    release();
  }
});

test('keeps one mobile Inbox title, returns to the tapped row and leaves pagination reachable', async ({ page, consoleErrors, hasTouch }) => {
  test.skip(!hasTouch, 'Exercises touch navigation in the phone layout.');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await login(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const list = page.locator('.fm-list-scroll');
  const rows = list.getByRole('listitem');
  const titles = page.locator('.mobile-bar, .folder-header').getByText('收件箱', { exact: true });
  await expect.poll(() => titles.evaluateAll(elements => elements.filter(el => el.getBoundingClientRect().width > 1).length)).toBe(1);
  await expect(page.locator('.select-page').getByText('全选本页')).toBeVisible();
  await expect(page.locator('#fm-select-loaded')).toHaveAccessibleName(/全选本页/u);
  await expect(rows.first()).toBeInViewport({ ratio: 0.99 });
  expect((await rows.first().boundingBox())!.y).toBeLessThanOrEqual(196);
  const row = rows.filter({ hasText: 'E2E Bulk 18' });
  const open = row.getByRole('button', { name: /E2E Bulk 18/u });
  await row.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const before = await listPosition(row);
  expect(before.scrollTop).toBeGreaterThan(0);
  await open.tap();
  await expect(page.getByRole('heading', { name: 'E2E Bulk 18' })).toBeFocused();
  await expect(page.locator('.fm-detail-back button')).toHaveAccessibleName('返回邮件列表');
  await expect(page.locator('.fm-detail-back > .back-folder')).toHaveText('收件箱');
  await page.getByRole('button', { name: '返回邮件列表' }).tap();
  await expect(open).toBeFocused();
  expect(await listPosition(row)).toEqual(before);

  const next = list.getByRole('button', { name: '下一页', exact: true });
  await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
  for (const target of [rows.last(), next]) {
    await expect(target).toBeInViewport({ ratio: 0.99 });
    expect(await target.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
  }
  await next.tap();
  await expect(list.getByRole('button', { name: '上一页', exact: true })).toBeEnabled();
  await expect(row).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('restores the filtered message row and heading through keyboard and history navigation', async ({ page, consoleErrors }) => {
  await login(page);
  const search = page.getByRole('searchbox');
  await expect(search).toHaveAttribute('aria-keyshortcuts', '/');
  const query = 'subject:"E2E Inbox Welcome"';
  await search.fill(query);
  const row = page.locator('.mail-list-item-button');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('E2E Inbox Welcome');
  const heading = page.locator('#fm-mail-reader h1[tabindex]');
  const writes: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && path.startsWith('/api/workspace/messages/')) writes.push(path);
  });
  await row.press('Enter');
  await expect(heading).toBeFocused();
  await page.goBack({ waitUntil: 'commit' });
  await expect(row).toBeFocused();
  await page.goForward({ waitUntil: 'commit' });
  await expect(heading).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(row).toBeFocused();
  await expect(search).toHaveValue(query);
  expect(writes.filter(path => !path.endsWith('/flags'))).toEqual([]);
  expect(writes.length).toBeLessThanOrEqual(1);
  await assertNoConsoleErrors(consoleErrors);
});

test('offers a persistent shortcut opt-out and keyboard access to re-enable it', async ({ page, consoleErrors }) => {
  await login(page);
  await page.locator('.mail-list-item-button').first().press('?');
  const dialog = page.locator('#shortcut-dialog');
  const checkbox = dialog.getByRole('checkbox', { name: '启用单键快捷键' });
  await expect(dialog.getByRole('button', { name: '关闭' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(checkbox).toBeFocused();
  await page.keyboard.press('Space');
  await expect(checkbox).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('.mail-list-item-button').first().focus();
  const search = page.getByRole('searchbox');
  await expect(search).not.toHaveAttribute('aria-keyshortcuts', '/');
  const start = page.url();
  for (const key of ['g', 's', 'c', 'j', 'k', '?']) await page.keyboard.press(key);
  await expect(page).toHaveURL(start);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const mobile = page.locator('#fm-mobile-toggle');
  const trigger = await mobile.isVisible() ? mobile : page.getByRole('button', { name: '显示偏好' });
  await trigger.press('Enter');
  await page.getByRole('button', { name: '键盘快捷键', exact: true }).press('Enter');
  await expect(checkbox).not.toBeChecked();
  await checkbox.press('Space');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(search).toHaveAttribute('aria-keyshortcuts', '/');
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('leaves slash unclaimed without a search field and cancels interrupted folder sequences', async ({ page }) => {
  await login(page);
  await page.locator('.mail-list-item-button').first().press('g');
  const search = page.getByRole('searchbox');
  await search.focus();
  await blurToBody(page);
  await page.keyboard.press('s');
  await expect(page).not.toHaveURL(/folder=sent/u);
  for (const folder of ['trash', 'settings']) {
    await page.goto('/?folder=' + folder, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('main', { name: '邮件工作区' })).toBeVisible();
    await expect(search).toHaveCount(0);
    // Inspect cancellation directly so Firefox's own quick-find stays closed.
    const handled = await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(handled).toBe(false);
  }
});

test('retires a same-folder preedit on accepted browser history without applying a late commit', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.includes('desktop'), 'Uses the search field above the open message.');
  await login(page);
  const search = page.getByRole('searchbox');
  const query = 'subject:"E2E Inbox Welcome"';
  await search.fill(query);
  const row = page.locator('.mail-list-item-button');
  await expect(row).toHaveCount(1);
  await row.press('Enter');
  await expect(page.locator('#fm-mail-reader h1[tabindex]')).toBeFocused();
  // Replace the detail entry with another search under the same identity.
  await search.fill('no-match-before-back');
  await expect(page.getByRole('heading', { name: '没有匹配的邮件' })).toBeVisible();
  const queries: (string | null)[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/workspace/mailbox') queries.push(url.searchParams.get('q'));
  });
  const old = await search.elementHandle();
  await old.evaluate((field: HTMLInputElement) => {
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    field.value = 'late';
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  });
  await page.goBack({ waitUntil: 'commit' });
  await expect(page).toHaveURL(url => url.searchParams.get('q') === query);
  await old.evaluate(field => field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'late' })));
  await expect(search).toHaveValue(query);
  await expect(row).toHaveCount(1);
  // A fresh 30-second page is restored from cache. Only the restored
  // query is eligible for revalidation if the page has already aged out.
  await page.waitForTimeout(350);
  await expect(search).toHaveValue(query);
  expect(queries.length).toBeLessThanOrEqual(1);
  expect(queries.every(value => value === query)).toBe(true);
});

test('limits keyboard movement to current rows and keeps a hovered tooltip in front', async ({ page, consoleErrors }) => {
  await login(page);
  const rows = page.locator('.mail-list-item-button');
  await expect(rows.first()).toBeVisible();
  const start = page.url();
  const operations: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/workspace/messages/') || path.endsWith('/mailbox/mutate')) operations.push(path);
  });
  await rows.first().focus();
  if (await page.getByRole('button', { name: '显示偏好' }).isVisible()) {
    await page.getByRole('button', { name: '显示偏好' }).hover();
    const tooltip = page.getByRole('tooltip').filter({ hasText: '显示偏好' });
    await expect(tooltip).toBeVisible();
    await page.keyboard.press('j');
    await page.keyboard.press('c');
    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    await expect(rows.first()).toBeFocused();
    await page.mouse.move(0, 0);
  }
  for (const props of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    await rows.first().dispatchEvent('keydown', { key: 'j', ...props });
    await rows.first().dispatchEvent('keydown', { key: 'c', ...props });
  }
  await expect(page).toHaveURL(start);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('/');
  const search = page.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill('no-shortcut-match');
  await blurToBody(page);
  await page.keyboard.press('j');
  await expect(page.getByRole('heading', { name: '没有匹配的邮件' })).toBeVisible();
  await page.keyboard.press('k');
  await expect(page).not.toHaveURL(/message=/u);
  expect(operations).toEqual([]);
  await search.press('Escape');
  await expect(rows.nth(1)).toBeVisible();
  await blurToBody(page);
  await page.keyboard.press('j');
  const header = page.locator('#fm-mail-reader h1[tabindex]');
  await expect(header).toBeFocused();
  const first = page.url();
  await page.keyboard.press('j');
  await expect(page).not.toHaveURL(first);
  await page.keyboard.press('k');
  await expect(page).toHaveURL(first);
  await page.keyboard.press('Escape');
  await expect(rows.first()).toBeFocused();
  await assertNoConsoleErrors(consoleErrors);
});

test('clears partial bulk selection without opening mail or expanding the scope', async ({ page, consoleErrors }) => {
  await login(page);
  const bar = page.getByRole('group', { name: '批量邮件操作' });
  const master = bar.getByRole('checkbox');
  const scope = bar.getByRole('combobox', { name: '线程操作范围' });
  const clear = bar.getByRole('button', { name: '取消选择' });
  const first = page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' }).getByRole('checkbox');
  const activity: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/workspace/') && (request.method() !== 'GET' || path.includes('/messages/'))) activity.push(path);
  });

  await first.press('Space');
  await expect(master).toHaveAttribute('aria-checked', 'mixed');
  await expect(bar.getByRole('status')).toContainText('已选 1 封');
  await expect(bar.getByRole('status')).toContainText('全部地址');
  for (const control of await bar.locator('button, select, .bulk-select-control').all()) {
    const box = (await control.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(32);
  }
  await expect(scope).toHaveValue('selected');
  await scope.selectOption('filtered');
  await expect(bar.getByText(/可能跨页/)).toBeVisible();
  await scope.selectOption('owner');
  await expect(bar.getByText(/其他地址和文件夹/)).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await bar.getByRole('button', { name: '更多邮件操作' }).focus();
  await page.keyboard.press('Tab');
  await expect(clear).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(master).toBeFocused();
  await expect(first).not.toBeChecked();
  await expect(clear).toHaveCount(0);
  await first.press('Space');
  await expect(scope).toHaveValue('selected');
  await scope.selectOption('owner');
  await page.getByLabel('按邮件身份筛选').selectOption('address:00000000-0000-4000-8000-000000000022');
  await expect(scope).toHaveCount(0);
  await expect(page.locator('.row-select input:checked')).toHaveCount(0);
  await page.getByLabel('按邮件身份筛选').selectOption('');
  await expect(first).not.toBeChecked();
  await first.press('Space');
  await expect(scope).toHaveValue('selected');
  await page.getByRole('searchbox', { name: '搜索邮件' }).fill('subject:"E2E Inbox Welcome"');
  await expect(scope).toHaveCount(0);
  await expect(first).not.toBeChecked();
  await expect(page).not.toHaveURL(/message=/);
  expect(activity).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('drops hidden bulk targets when an archive refresh regroups messages', async ({ page, consoleErrors }) => {
  await login(page);
  const seed = await (await page.request.get('/api/workspace/mailbox?folder=inbox&limit=40')).json();
  const records = seed.data.page.messages.filter(({ id }: { id: string }) => /^e2e-bulk-0[1-5]$/.test(id));
  let grouped = false;
  await page.route('**/api/workspace/mailbox?**', async route => {
    if (new URL(route.request().url()).searchParams.get('folder') !== 'archive') return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    json.data.page.messages = records.map((message: { id: string }) => ({
      ...message, archivedAt: '2026-08-13T12:00:00.000Z',
      ...(message.id === 'e2e-bulk-01' ? { messageId: '<parent@fixture.test>' } : {}),
      ...(grouped && message.id === 'e2e-bulk-02' ? { inReplyTo: '<parent@fixture.test>' } : {})
    }));
    await route.fulfill({ response, json });
  });
  const writes: unknown[] = [];
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/workspace/mailbox/mutate', async route => {
    writes.push(route.request().postDataJSON());
    await gate;
    await route.fulfill({ status: 409, json: { ok: false, error: { code: 'AMBIGUOUS_MAILBOX_THREAD' }, requestId: 'synthetic' } });
  });
  await openFolder(page, '归档');
  const check = (n: number) => page.getByRole('listitem').filter({ hasText: 'E2E Bulk 0' + n }).getByRole('checkbox');
  const bar = page.getByRole('group', { name: '批量邮件操作' });
  const scope = bar.getByRole('combobox');
  const refresh = page.getByRole('button', { name: '刷新邮件列表', exact: true });
  await check(2).press('Space');
  await check(3).press('Space');
  await expect(bar.getByRole('status')).toContainText('已选 2 封');
  await scope.selectOption('owner');
  grouped = true;
  await refresh.click();
  await expect(check(2)).toHaveCount(0);
  await expect(scope).toHaveValue('selected');
  await expect(bar.getByRole('status')).toContainText('已选 1 封');
  expect(writes).toEqual([]);
  const read = bar.getByRole('button', { name: '标为已读' });
  try {
    await read.press('Enter');
    await expect.poll(() => writes.length).toBe(1);
    await expect(read).toBeDisabled();
    await expect(bar).toBeFocused();
    await expect(bar).toHaveAttribute('aria-busy', 'true');
    await expect(bar.getByRole('button', { name: '更多邮件操作' })).toBeDisabled();
    await expect(check(3)).toBeDisabled();
    await expect(scope).toBeDisabled();
    await page.keyboard.press('Enter');
  } finally { release(); }
  await expect(read).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(bar.getByRole('checkbox')).toBeFocused();
  await expect(check(3)).toBeChecked();
  grouped = false;
  await refresh.click();
  await expect(check(2)).toBeVisible();
  await expect(check(2)).not.toBeChecked();
  await expect(check(3)).toBeChecked();
  expect(writes).toEqual([{
    action: 'read', ids: ['e2e-bulk-03'], threadKeys: [],
    scope: { section: 'archive', identityFilter: null, threadScope: 'selected' }
  }]);
  await assertNoConsoleErrors(consoleErrors.filter(entry => !/Failed to load resource: the server responded with a status of 409/.test(entry)));
});

for (const change of ['identity', 'query', 'thread', 'expired', 'unchanged'] as const) {
  test(`revalidates bulk read after a pending flag write: ${change}`, async ({ page }) => {
    await login(page);
    const headers = { origin: new URL(page.url()).origin };
    const seed = await page.request.get('/api/workspace/mailbox?folder=inbox&limit=40');
    const messages: { id: string; starred: boolean; read: boolean }[] = (await seed.json()).data.page.messages;
    const { starred } = messages.find(m => m.id === 'e2e-bulk-01')!;
    const { read } = messages.find(m => m.id === 'e2e-bulk-03')!;
    const row = (n: number) => page.getByRole('listitem').filter({ hasText: 'E2E Bulk 0' + n });
    const bar = page.getByRole('group', { name: '批量邮件操作' });
    const scope = bar.getByRole('combobox');
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const flags: unknown[] = [];
    const writes: unknown[] = [];
    await page.route('**/api/workspace/messages/*/flags*', async route => {
      flags.push(route.request().postDataJSON());
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    });
    await page.route('**/api/workspace/mailbox/mutate', async route => {
      writes.push(route.request().postDataJSON());
      if (change === 'unchanged') return route.continue();
      await route.fulfill({ status: 409, json: { ok: false, error: { code: 'STALE_WRITE' } } });
    });
    try {
      await row(1).locator('.row-star button').press('Enter');
      await expect.poll(() => flags.length).toBe(1);
      await row(3).getByRole('checkbox').press('Space');
      if (change === 'thread') await scope.selectOption('owner');
      if (change === 'query') {
        await scope.selectOption('filtered');
        await bar.getByRole('button', { name: '更多邮件操作' }).press('Enter');
        await bar.getByRole('menuitem', { name: '标为未读' }).press('Enter');
      } else {
        await bar.getByRole('button', { name: '标为已读' }).press('Enter');
      }
      await expect(bar).toHaveAttribute('aria-busy', 'true');
      if (change === 'identity') {
        await page.getByLabel('按邮件身份筛选').selectOption('address:00000000-0000-4000-8000-000000000022');
        await expect(scope).toHaveCount(0);
      } else if (change === 'query') {
        const search = page.getByRole('searchbox', { name: '搜索邮件' });
        // The desktop top bar locks during writes. The narrow folder search
        // remains editable, including after resizing an active workspace.
        if (page.viewportSize()!.width > 900) {
          await expect(search).toBeDisabled();
          await page.setViewportSize({ width: 390, height: 844 });
        }
        await expect(search).toBeEnabled();
        await search.fill('E2E Bulk 03');
        await expect(scope).toHaveCount(0);
      } else if (change === 'expired') {
        await page.evaluate(() => {
          const channel = new BroadcastChannel('flaremail-auth-session-v1');
          channel.postMessage({ type: 'expired' });
          channel.close();
        });
        await expect(page.getByRole('heading', { name: '登录状态已过期' })).toBeVisible();
      } else if (change === 'thread') {
        await page.route('**/api/workspace/mailbox?**', async route => {
          const response = await route.fetch();
          const json = await response.json();
          const target = json.data.page.messages.find((m: { id: string }) => m.id === 'e2e-bulk-03');
          target.threadKey = 'legacy:replacement';
          target.subject = 'E2E Bulk 03 regrouped';
          await route.fulfill({ response, json });
        });
        await page.getByRole('button', { name: '刷新邮件列表', exact: true }).press('Enter');
        await expect(row(3)).toContainText('regrouped');
        await expect(row(3).getByRole('checkbox')).toBeChecked();
      }
      expect(writes).toEqual([]);
      release();
      await expect(bar).toHaveAttribute('aria-busy', 'false');
      if (change === 'unchanged') {
        await expect(page.getByText('已更新所选邮件状态。', { exact: true })).toBeVisible();
        expect(writes).toEqual([{
          action: 'read', ids: ['e2e-bulk-03'], threadKeys: [],
          scope: { section: 'inbox', identityFilter: null, threadScope: 'selected', category: 'all' }
        }]);
      } else if (change === 'expired') {
        await expect(page.getByRole('heading', { name: '登录状态已过期' })).toBeVisible();
        expect(writes).toEqual([]);
      } else {
        expect(writes).toEqual([]);
        await expect(page.getByText('选择范围已变化，未执行批量操作。请重新选择。')).toBeVisible();
        if (change === 'thread') await expect(scope).toHaveValue('selected');
      }
      expect(flags).toHaveLength(1);
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
      // Restore the shared synthetic mailbox after the application's write assertions.
      expect((await page.request.patch('/api/workspace/messages/e2e-bulk-01/flags', { headers, data: { starred } })).ok()).toBe(true);
      if (change === 'unchanged') {
        expect((await page.request.patch('/api/workspace/messages/e2e-bulk-03/flags', { headers, data: { read } })).ok()).toBe(true);
      }
    }
  });
}

test('bulk label receipts keep incomplete selections and never replay an uncertain write', async ({ page }, testInfo) => {
  const writes: string[] = [];
  let reply: unknown;
  let status = 200;
  await page.route('**/api/workspace/labels', route => route.fulfill({
    json: { ok: true, data: { labels: [{ id: 'receipt-test', name: 'Review' }] } }
  }));
  await page.route('**/api/workspace/labels/receipt-test/messages', async route => {
    const { enabled, targets } = route.request().postDataJSON();
    writes.push([route.request().method(), enabled, ...targets.map((target: { id: string }) => target.id)].join(' '));
    await route.fulfill({ status, json: reply });
  });
  await login(page);
  const en = testInfo.project.name === 'mobile' || testInfo.project.name === 'webkit-iphone';
  if (en) {
    await page.evaluate(() => {
      localStorage.setItem('flaremail-locale', 'en');
      document.cookie = 'flaremail-locale=en; Path=/';
    });
    await page.reload();
  }
  const check = (n: number) => page.getByRole('listitem').filter({ hasText: 'E2E Bulk 0' + n }).getByRole('checkbox');
  const trigger = page.getByRole('button', { name: en ? 'Manage selected labels' : '批量管理标签' });
  const dialog = page.locator('#bulk-message-labels');
  const review = dialog.getByRole('alert');
  const refresh = dialog.getByRole('button', { name: en ? 'Refresh list' : '刷新列表' });
  const unexpected: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/flags') || request.url().includes('/mailbox/mutate')) unexpected.push(request.method());
  });
  await check(1).press('Space');
  await check(3).press('Space');
  for (const processed of [1, '2', 3, null]) {
    reply = { ok: true, data: { processed } };
    const before = writes.length;
    await trigger.press('Enter');
    await dialog.getByRole('button', { name: en ? 'Remove from selected' : '从已选邮件移除' }).press('Space');
    await expect(review).toContainText(processed === 1
      ? (en ? '1 of 2' : '共提交 2 封邮件，仅确认处理了 1 封')
      : (en ? 'Label update unconfirmed' : '无法确认标签更新结果'));
    await expect(review).toBeInViewport({ ratio: 0.99 });
    await expect(dialog.getByRole('combobox')).toHaveCount(0);
    await expect(refresh).toBeEnabled();
    await expect(dialog).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.locator(':focus')).toHaveCount(1);
    await assertNoHorizontalOverflow(page);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(check(1)).toBeChecked();
    await expect(check(3)).toBeChecked();
    await trigger.press('Enter');
    await expect(refresh).toBeVisible();
    await expect(dialog.getByRole('combobox')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.locator('.bulk-clear').press('Enter');
    await expect(check(1)).not.toBeChecked();
    await check(1).press('Space');
    await check(3).press('Space');
    expect(writes.slice(before)).toEqual(['PATCH false e2e-bulk-01 e2e-bulk-03']);
  }

  // A rejection keeps the editable controls, but a lost reply requires review.
  for (status of [409, 503]) {
    reply = { ok: false, error: { code: status === 409 ? 'MAIL_LABEL_CHANGED' : 'TEST_FAILURE' }, requestId: 'receipt-' + status };
    const before = writes.length;
    await trigger.press('Enter');
    const add = dialog.getByRole('button', { name: en ? 'Add to selected' : '添加到已选邮件' });
    await add.press('Enter');
    await expect(review).toContainText('receipt-' + status);
    if (status === 409) {
      await expect(add).toBeEnabled();
      await page.keyboard.press('Escape');
    } else {
      await expect(add).toHaveCount(0);
      const refreshed = page.waitForResponse(r => r.url().includes('/mailbox?') && r.request().method() === 'GET');
      await refresh.press('Enter');
      await refreshed;
    }
    await expect(trigger).toBeFocused();
    await expect(check(3)).toBeChecked();
    expect(writes.slice(before)).toEqual(['PATCH true e2e-bulk-01 e2e-bulk-03']);
  }
  expect(unexpected).toEqual([]);
});

test('bulk label receipts return focus after one confirmed write and defer expired sessions', async ({ page }) => {
  await page.route('**/api/workspace/labels', route => route.fulfill({
    json: { ok: true, data: { labels: [{ id: 'confirmed', name: 'Review' }] } }
  }));
  const gate = Promise.withResolvers<void>();
  let count = 0;
  await page.route('**/api/workspace/labels/confirmed/messages', async route => {
    count++;
    await gate.promise;
    if (count === 1) return route.fulfill({ json: { ok: true, data: { processed: 1 } } });
    await route.fulfill({ status: 401, json: { ok: false, error: { code: 'AUTHENTICATION_REQUIRED' } } });
  });
  await login(page);
  const row = page.getByRole('listitem').filter({ hasText: 'E2E Bulk 01' }).getByRole('checkbox');
  const dialog = page.locator('#bulk-message-labels');
  const trigger = page.getByRole('button', { name: '批量管理标签' });
  const add = dialog.getByRole('button', { name: '添加到已选邮件' });
  await row.press('Space');
  await trigger.press('Enter');
  await add.press('Enter');
  try {
    await expect.poll(() => count).toBe(1);
    await expect(add).toBeDisabled();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
  } finally {
    gate.resolve();
  }
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.bulk-toolbar')).toBeFocused();
  await expect(page.getByText('添加标签请求已处理，共 1 封邮件。', { exact: true })).toBeVisible();
  await expect(row).not.toBeChecked();
  expect(count).toBe(1);
  await row.press('Space');
  await trigger.press('Enter');
  await add.press('Enter');
  await expect(page.getByRole('heading', { name: '登录状态已过期' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('无法确认标签更新结果。')).toHaveCount(0);
  expect(count).toBe(2);
});

test('bulk label receipts require a successful check after committed writes with invalid 4xx replies', async ({ page }, testInfo) => {
  await login(page);
  const headers = { origin: new URL(page.url()).origin };
  const created = await page.request.post('/api/workspace/labels', {
    headers, data: { name: 'Receipt ' + testInfo.project.name }
  });
  expect(created.ok()).toBe(true);
  const id: string = (await created.json()).data.label.id;
  const check = page.getByRole('listitem').filter({ hasText: 'E2E Bulk 03' }).getByRole('checkbox');
  const trigger = page.getByRole('button', { name: '批量管理标签' });
  const dialog = page.locator('#bulk-message-labels');
  const update = dialog.getByRole('button', { name: /添加到已选邮件|从已选邮件移除/u });
  const refresh = dialog.getByRole('button', { name: '刷新列表' });
  const writes: boolean[] = [];
  const confirmed: number[] = [];
  const otherWrites: string[] = [];
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await check.press('Space');
    page.on('request', request => {
      if (request.url().includes('/flags') || request.url().includes('/mailbox/mutate')) otherWrites.push(request.method());
    });
    await page.route(`**/api/workspace/labels/${id}/messages`, async route => {
      writes.push(route.request().postDataJSON().enabled);
      // Commit only the two deliberate clicks. Any extra attempt still fails the count.
      if (writes.length > 2) return route.fulfill({ status: 500, json: { ok: false } });
      const response = await route.fetch();
      confirmed.push((await response.json()).data.processed);
      if (writes.length === 1) return route.fulfill({ status: 409, contentType: 'application/json', body: '{' });
      return route.fulfill({ status: 499, json: { ok: false, error: { code: 'MAIL_LABEL_CHANGED' } } });
    });
    for (const enabled of [true, false]) {
      await trigger.press('Enter');
      await dialog.getByLabel('标签名称').selectOption(id);
      await dialog.getByRole('button', { name: enabled ? '添加到已选邮件' : '从已选邮件移除' }).press('Enter');
      await expect(dialog.getByRole('alert')).toContainText('无法确认标签更新结果');
      await expect(update).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await trigger.press('Enter');
      await expect(update).toHaveCount(0);
      await expect(refresh).toBeVisible();
      if (enabled) {
        await page.route('**/api/workspace/mailbox?**', route => route.fulfill({
          status: 503, json: { ok: false, error: { code: 'TEST_OFFLINE' } }
        }), { times: 1 });
        const failed = page.waitForResponse(r => r.url().includes('/mailbox?') && r.status() === 503);
        await refresh.press('Enter');
        await failed;
        await expect(check).toBeChecked();
        await trigger.press('Enter');
        await expect(dialog.getByRole('alert')).toContainText('无法确认标签更新结果');
        await expect(update).toHaveCount(0);
      }
      const loaded = page.waitForResponse(r => r.url().includes('/mailbox?') && r.ok());
      await refresh.press('Enter');
      const messages: { id: string; userLabels?: { id: string }[] }[] = (await (await loaded).json()).data.page.messages;
      const target = messages.find(message => message.id === 'e2e-bulk-03');
      expect(target).toBeDefined();
      expect(target?.userLabels?.some(label => label.id === id) ?? false).toBe(enabled);
      const row = page.getByRole('listitem').filter({ hasText: 'E2E Bulk 03' });
      await expect(row.getByRole('button', { name: /Receipt /u })).toHaveCount(enabled ? 1 : 0);
      await expect(check).toBeChecked();
      expect(writes).toEqual(enabled ? [true] : [true, false]);
    }
    expect(confirmed).toEqual([1, 1]);
    expect(otherWrites).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
    expect((await page.request.delete('/api/workspace/labels/' + id, { headers })).ok()).toBe(true);
  }
});

test('reports only counts for the current Inbox view across desktop and mobile', async ({ page, consoleErrors }) => {
  await login(page);
  const { data: { metrics } } = await (await page.request.get('/api/workspace/mailbox/metrics')).json();
  expect(metrics.unreadCount).toBeGreaterThan(0);
  const totals = [metrics.inboxCount + ' 封', metrics.unreadCount + ' 未读'];
  const filters = page.getByRole('group', { name: '邮件筛选' });
  const heading = page.locator('.folder-heading:visible');
  const checkHeading = async (width: number, counts: string[]) => {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole('heading', { name: '收件箱', exact: true })).toHaveCount(1);
    await expect(heading).toBeInViewport();
    if (counts.length) await expect(heading.locator('.folder-counts span:visible')).toHaveText(counts);
    else await expect(heading).toHaveText('收件箱');
  };
  await checkHeading(1440, totals);
  await checkHeading(390, totals);
  for (const [filter, label] of [['unread', '未读'], ['starred', '已加星标']]) {
    const loaded = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/workspace/mailbox' && url.searchParams.get('filter') === filter;
    });
    const button = filters.getByRole('button', { name: label, exact: true });
    await button.press('Enter');
    const result = await (await loaded).json();
    expect(result.data.page.filter).toBe(filter);
    expect(result.data.page.searchTotal).toBeUndefined();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('status', { name: '正在加载邮件' })).toBeHidden();
    await checkHeading(390, []);
    await checkHeading(1440, []);
  }
  await filters.getByRole('button', { name: '全部', exact: true }).press('Enter');
  await checkHeading(1440, totals);
  await page.getByRole('searchbox', { name: '搜索邮件' }).fill('subject:"E2E Inbox Welcome"');
  await expect(page.locator('.fm-list-scroll').getByRole('listitem')).toHaveCount(1);
  await checkHeading(1440, ['1 个结果']);
  await checkHeading(390, ['1 个结果']);
  await assertNoConsoleErrors(consoleErrors);
});

test('scrolls narrow settings tabs without changing the section or losing the profile draft', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await login(page);
  await selectSettings(page);
  const tabs = page.getByRole('tablist', { name: '设置分区' });
  const profile = tabs.getByRole('tab', { name: '个人资料' });
  const notifications = tabs.getByRole('tab', { name: '通知', exact: true });
  const visibleSections = () => tabs.evaluate(strip => {
    const bounds = strip.getBoundingClientRect();
    return [...strip.children].filter(tab => {
      const box = tab.getBoundingClientRect();
      return box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
    }).map(tab => tab.id);
  });
  const previous = page.getByRole('button', { name: '显示前面的设置分区' });
  const next = page.getByRole('button', { name: '显示后面的设置分区' });
  const name = page.getByLabel('显示姓名');
  await name.fill('Unsaved profile');
  await expect(previous).toBeDisabled();
  await expect(next).toBeEnabled();
  const initial = await visibleSections();
  expect(initial).toContain('settings-tab-profile');
  await next.click();
  await expect.poll(async () => (await visibleSections()).some(id => !initial.includes(id))).toBe(true);
  await expect(previous).toBeEnabled();
  await expect(profile).toHaveAttribute('aria-selected', 'true');
  await expect(name).toHaveValue('Unsaved profile');
  await assertNoHorizontalOverflow(page);

  await next.focus();
  await expect(next).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(previous).toBeHidden();
  await expect(next).toBeHidden();
  await expect(profile).toBeFocused();
  await expect(profile).toBeInViewport({ ratio: 0.99 });
  await expect(tabs.getByRole('tab', { name: '诊断' })).toBeInViewport({ ratio: 0.99 });
  await profile.press('ArrowRight');
  await expect(notifications).toBeFocused();
  await expect(profile).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(notifications).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Home');
  await expect(profile).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(name).toHaveValue('Unsaved profile');
  await assertNoConsoleErrors(consoleErrors);
});

test.describe('reader verification', () => {
  const workspace = 'e2e-inbox-message';
  const inbound = 'email:e2e-html-inbox-message';
  const endpoint = (id: string) => '/api/workspace/messages/' + encodeURIComponent(id);
  const sync = (tab: Page, id?: string) => tab.evaluate((id) => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.postMessage({ type: 'mailbox-refresh', id });
    channel.close();
  }, id);

  test('anchors permanent deletion to one trash item and retires stale confirmation after a restore', async ({ page, context, hasTouch, consoleErrors }) => {
    await login(page);
    const original = (await (await page.request.get(endpoint(workspace))).json()).data.message;
    const { metrics } = (await (await page.request.get('/api/workspace/trash?limit=40')).json()).data;
    let items = ['A', 'B', 'C'].map(letter => {
      const id = 'synthetic-trash-' + letter;
      return { id, kind: 'workspace', originalFolder: 'inbox', deletedAt: original.sentAt,
        message: { ...original, id, subject: 'Synthetic trash ' + letter, read: true } };
    });
    const writes: string[] = [];
    await page.route('**/api/workspace/messages/synthetic-trash-*/body?**', route =>
      route.fulfill({ json: { ok: true, data: { body: 'Synthetic trash body', attachments: [] } } })
    );
    await page.route('**/api/workspace/trash**', route => {
      const request = route.request();
      if (request.method() === 'GET') {
        return route.fulfill({ json: { ok: true, data: { items, metrics, hasMore: false, nextCursor: null } } });
      }
      const path = new URL(request.url()).pathname;
      writes.push(request.method() + ' ' + path);
      const deletedId = path.split('/').at(-1);
      items = items.filter(item => item.id !== deletedId);
      return route.fulfill({ json: { ok: true, data: { deletedId, metrics, idempotent: false } } });
    });
    await openFolder(page, '垃圾箱');
    if (page.viewportSize()!.width > 900) await page.getByRole('button', { name: '显示分栏预览' }).press('Enter');
    await page.getByRole('button', { name: /Synthetic trash A/u }).press('Enter');
    const reader = page.locator('#fm-mail-reader');
    await expect(reader.getByRole('heading', { name: 'Synthetic trash A' })).toBeVisible();
    await expect(reader.getByText('Synthetic trash body')).toBeVisible();
    const trigger = reader.getByRole('button', { name: hasTouch ? '更多邮件操作' : '永久删除', exact: true });
    const dialog = page.getByRole('dialog', { name: '永久删除此项目？' });
    const cancel = dialog.getByRole('button', { name: '取消', exact: true });
    const activate = (control: Locator) => hasTouch ? control.tap() : control.press('Enter');
    const openConfirmation = async (subject: string) => {
      const anchor = (await trigger.boundingBox())!;
      await activate(trigger);
      if (hasTouch) await page.getByRole('menuitem', { name: '永久删除' }).tap();
      await expect(cancel).toBeFocused();
      await expect(dialog.getByText(subject, { exact: true })).toBeVisible();
      await expect(dialog).toContainText('无法恢复');
      await expect(dialog).toBeInViewport({ ratio: 0.99 });
      // The floating confirmation fits above or below its button without covering it.
      await expect.poll(async () => {
        const box = (await dialog.boundingBox())!;
        const gap = Math.max(box.y - anchor.y - anchor.height, anchor.y - box.y - box.height);
        return gap >= -1 && gap <= 16 && box.x <= anchor.x + anchor.width && box.x + box.width >= anchor.x;
      }).toBe(true);
    };
    const geometry = () => page.locator('.fm-list-scroll, .mail-list-item, .message-subject, .message-sender')
      .evaluateAll(elements => elements.map(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return [el.scrollTop, x, y, width, height];
      }));
    const before = await geometry();
    for (const action of ['escape', 'outside', 'cancel']) {
      await openConfirmation('Synthetic trash A');
      expect(await geometry()).toEqual(before);
      if (action === 'escape') await page.keyboard.press('Escape');
      else if (action === 'outside') await (hasTouch ? page.touchscreen.tap(2, 2) : page.mouse.click(2, 2));
      else await activate(cancel);
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
      expect(await geometry()).toEqual(before);
      expect(writes).toEqual([]);
    }

    await openConfirmation('Synthetic trash A');
    const other = await context.newPage();
    await other.goto('/robots.txt');
    items = items.slice(1); // A was restored in another tab.
    await sync(other, 'synthetic-trash-A');
    await expect(reader.getByRole('heading', { name: 'Synthetic trash B' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(writes).toEqual([]);
    await other.close();
    await openConfirmation('Synthetic trash B');
    await activate(dialog.getByRole('button', { name: '永久删除', exact: true }));
    await expect(dialog).toBeHidden();
    await expect(reader.getByRole('heading', { name: 'Synthetic trash C' })).toBeVisible();
    expect(writes).toEqual(['DELETE /api/workspace/trash/synthetic-trash-B']);
    await assertNoHorizontalOverflow(page);
    await assertNoConsoleErrors(consoleErrors);
  });

  for (const id of [workspace, inbound]) {
    test('retires only the externally deleted reader ' + id, async ({ page, context }, info) => {
      if (info.project.name.includes('desktop')) await page.setViewportSize({ width: 1440, height: 900 });
      await login(page);
      const other = await context.newPage();
      await other.goto('/robots.txt');
      const headers = { origin: new URL(page.url()).origin };
      const original = (await (await page.request.get(endpoint(id))).json()).data.message;
      if (info.project.name.includes('desktop')) await page.getByRole('button', { name: '显示分栏预览' }).click();
      await page.goto('/?folder=inbox&message=' + encodeURIComponent(id));
      const detail = page.locator('.fm-detail-shell');
      await expect(detail.getByRole('article')).toContainText(id === inbound ? 'Safe HTML fixture text fallback.' : 'isolated local D1 database');
      await page.waitForLoadState('networkidle');
      const calls: string[] = [];
      page.on('request', request => {
        const path = decodeURIComponent(new URL(request.url()).pathname);
        if (path.startsWith('/api/workspace/messages/')) calls.push(request.method() + ' ' + path);
      });
      try {
        expect(await other.evaluate(async path => (await fetch(path, { method: 'DELETE' })).status, endpoint(id))).toBe(200);
        const refreshed = page.waitForResponse('**/api/workspace/mailbox?**');
        await sync(other, id);
        await (await refreshed).finished();
        await page.waitForLoadState('networkidle');
        await expect.poll(() => new URL(page.url()).searchParams.get('message')).toBeNull();
        expect(calls).toEqual(['GET /api/workspace/messages/' + id]);
        await expect(detail.getByRole('article')).toHaveCount(0);
        await expect(detail.getByRole('button', { name: '回复', exact: true })).toHaveCount(0);
        if (info.project.name.includes('desktop')) await expect(detail.getByText('选择一封邮件开始阅读')).toBeVisible();
        else await expect(page.locator('#fm-mail-list')).toBeVisible();
      } finally {
        expect((await page.request.post('/api/workspace/trash/' + encodeURIComponent(id), { headers })).ok()).toBe(true);
        expect((await page.request.patch(endpoint(id) + '/flags', { headers, data: { read: original.read } })).ok()).toBe(true);
        await other.close();
      }
    });
  }

  test('rejects malformed same-ID deep links before body or flag requests', async ({ page }) => {
    await login(page);
    const seed = (await (await page.request.get(endpoint(workspace))).json()).data.message;
    const calls: string[] = [];
    page.on('request', request => {
      const path = decodeURIComponent(new URL(request.url()).pathname);
      if (/^\/api\/workspace\/messages\/[^/]+\/(body|detail|delivery|flags)$/u.test(path)) {
        calls.push(request.method() + ' ' + path);
      }
    });
    for (const [id, section, patch] of [
      ['bad-draft-source', 'drafts', { folder: 'drafts', source: 'inbound' }],
      ['bad-message-folder', 'inbox', { folder: 'drafts' }],
      ['email:bad-inbound-folder', 'inbox', { source: 'inbound', folder: 'sent' }],
      ['bad-kind', 'inbox', { entityKind: 'draft' }],
      ['bad-read', 'inbox', { read: 0 }],
      ['bad-star', 'inbox', { starred: null }]
    ] as const) {
      const path = section === 'drafts' ? '/api/workspace/drafts/' + id + '?active=1' : endpoint(id);
      const message = { ...seed, id, subject: id, read: false, ...patch };
      await page.route('**' + path, route => route.fulfill({ json: { ok: true, data: { message } } }));
      const checked = page.waitForResponse(response => response.url().endsWith(path) && response.ok());
      await page.goto('/?folder=' + section + '&message=' + encodeURIComponent(id), { waitUntil: 'domcontentloaded' });
      await checked;
      await page.waitForLoadState('networkidle');
      expect.soft(calls.splice(0), id).toEqual([]);
      await expect.soft(page.locator('.fm-detail-shell article'), id).toHaveCount(0);
      expect.soft(new URL(page.url()).searchParams.get('message'), id).toBe(id);
    }
  });

  test('rechecks a retained identity when history keeps the same off-page ID', async ({ page }) => {
    await login(page);
    const address = 'address:00000000-0000-4000-8000-00000000002';
    const url = new URLSearchParams({ folder: 'inbox', q: 'NoSuchCategoryFixture', identity: address + '1', message: workspace });
    await page.goto('/?' + url, { waitUntil: 'domcontentloaded' });
    const reader = page.locator('.fm-detail-shell article');
    await expect(reader).toContainText('isolated local D1 database');
    await page.waitForLoadState('networkidle');
    const calls: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith(endpoint(workspace) + '/')) calls.push(request.method() + ' ' + path);
    });
    const checked = page.waitForResponse(response => response.url().endsWith(endpoint(workspace)) && response.ok());
    await page.evaluate(identity => {
      const next = new URL(location.href);
      next.searchParams.set('identity', identity);
      history.replaceState(history.state, '', next);
      dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }, address + '2');
    await expect(reader).toHaveCount(0);
    await checked;
    await page.waitForLoadState('networkidle');
    expect(new URL(page.url()).searchParams.get('identity')).toBe(address + '2');
    expect(new URL(page.url()).searchParams.get('message')).toBe(workspace);
    await expect(reader).toHaveCount(0);
    expect(calls).toEqual([]);
  });

  test('hides stale content until verified and distinguishes a missing body from deletion', async ({ page }) => {
    await login(page);
    await page.goto('/?folder=inbox&category=forums&message=' + workspace, { waitUntil: 'domcontentloaded' });
    const reader = page.locator('.fm-detail-shell');
    await expect(reader.getByRole('article')).toContainText('isolated local D1 database');
    await page.waitForLoadState('networkidle');
    const flags: string[] = [];
    page.on('request', request => {
      if (request.method() === 'PATCH') flags.push(request.url());
    });
    const attempts = [403, 503, 409, 404, 200];
    let bodies = 0;
    await page.route('**' + endpoint(workspace), async route => {
      const status = attempts.shift();
      if (status === undefined) return route.continue();
      if (status === 200) {
        const response = await route.fetch();
        const json = await response.json();
        json.data.message.source = 'inbound';
        return route.fulfill({ response, json });
      }
      return route.fulfill({ status, json: { ok: false, error: { code: 'UNVERIFIED', message: 'Synthetic failure' } } });
    });
    await page.route('**' + endpoint(workspace) + '/body?**', async route => {
      bodies++;
      return route.fulfill({ status: 404, json: { ok: false, error: { code: 'MESSAGE_NOT_FOUND', message: 'Synthetic missing object' } } });
    });
    await sync(page, workspace);
    const alert = reader.getByRole('alert').filter({ hasText: '邮件状态更新失败，请重试。' });
    for (let remaining = 4; remaining >= 0; remaining--) {
      await expect.poll(() => attempts.length).toBe(remaining);
      await expect(alert).toBeVisible();
      await expect(reader.getByRole('article')).toHaveCount(0);
      await expect(reader.getByRole('button', { name: '回复', exact: true })).toHaveCount(0);
      expect(bodies).toBe(0);
      await alert.getByRole('button', { name: '重试' }).press('Enter');
    }
    await expect(reader.getByRole('alert')).toContainText('正文载入失败');
    await expect(reader.getByRole('heading', { name: 'E2E Inbox Welcome' })).toBeVisible();
    expect(new URL(page.url()).searchParams.get('message')).toBe(workspace);
    expect(bodies).toBe(1);
    expect(flags).toEqual([]);
  });

  test('rejects a late missing response after leaving and reopening the same row', async ({ page }, info) => {
    test.skip(!info.project.name.includes('desktop'), 'Uses simultaneous split reader and list.');
    await login(page);
    await page.getByRole('button', { name: '显示分栏预览' }).click();
    await page.goto('/?folder=inbox&message=' + workspace, { waitUntil: 'domcontentloaded' });
    const reader = page.locator('.fm-detail-shell');
    await expect(reader.getByRole('article')).toContainText('isolated local D1 database');
    await page.waitForLoadState('networkidle');
    const delayed = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let checks = 0;
    await page.route('**' + endpoint(workspace), async route => {
      if (++checks !== 1) return route.continue();
      started.resolve();
      await delayed.promise;
      await route.fulfill({ status: 404, json: { ok: false, error: { code: 'MESSAGE_NOT_FOUND', message: 'Late result' } } }).catch(() => {});
    });
    try {
      await sync(page, workspace);
      await started.promise;
      await expect(reader.getByRole('article')).toHaveCount(0);
      await page.locator('.mail-list-item-button').filter({ hasText: 'E2E HTML Safety' }).click();
      await expect(reader.getByRole('article')).toContainText('Safe HTML fixture text fallback.');
      await page.locator('.mail-list-item-button').filter({ hasText: 'E2E Inbox Welcome' }).click();
      await expect(reader.getByRole('article')).toContainText('isolated local D1 database');
      expect(checks).toBe(2);
    } finally {
      delayed.resolve();
      await page.unrouteAll({ behavior: 'wait' });
    }
    await page.waitForLoadState('networkidle');
    await expect(reader.getByRole('article')).toContainText('isolated local D1 database');
    expect(new URL(page.url()).searchParams.get('message')).toBe(workspace);
  });
});
