import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import AxeBuilder from '@axe-core/playwright';
import { assertNoConsoleErrors, assertNoHorizontalOverflow, expect, login, test } from './fixtures';

// All content and mutations use the local fixture mailbox, never remote PRE data.
test('preserves email layout while switching between safe and unsafe HTML in the compact reader', async ({ page, baseURL, consoleErrors }, testInfo) => {
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  const remoteRequests: string[] = [];
  await page.route('https://tracker.example/**', async (route) => {
    remoteRequests.push(route.request().url());
    await route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await login(page);
  await expect(page).toHaveTitle(/FlareMail/iu);
  const item = page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' });
  await item.getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('button', { name: '纯文本', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.locator('[role="note"]')).toHaveCount(0);
  const info = detail.getByRole('button', { name: '阅读视图说明', exact: true });
  await info.focus();
  await expect(detail.getByRole('tooltip').filter({ hasText: /纯文本/u })).toBeVisible();
  await info.press('Escape');
  await expect(detail.getByRole('tooltip').filter({ hasText: /纯文本/u })).toBeHidden();
  const toggle = detail.getByRole('button', { name: '安全 HTML', exact: true });
  await toggle.focus();
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const iframe = detail.locator('iframe[title="安全 HTML 邮件正文"]');
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  await expect(iframe).toHaveAttribute('src', /\?mode=safe$/u);
  await expect(detail.getByRole('button', { name: /加载本邮件 HTTPS 图片|撤销远程图片权限/u })).toHaveCount(0);
  const frame = page.frameLocator('iframe[title="安全 HTML 邮件正文"]');
  await expect(frame.getByText('Safe HTML fixture', { exact: true })).toBeVisible();
  await expect(frame.locator('script, form, iframe, link')).toHaveCount(0);
  await expect(frame.locator('.fm-email-content #fm-user-table-recovery')).toHaveText('Table recovery fixture');
  await expect(frame.locator('fm-email-html')).toHaveCSS('padding-top', '0px');
  await expect(frame.locator('fm-email-body')).toHaveCSS('padding-top', '0px');
  await expect(frame.locator('#fm-user-root-cascade')).toHaveCSS('padding-top', '20px');
  await expect(frame.locator('#fm-user-root-cascade')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(frame.locator('#fm-user-root-cascade')).toHaveCSS('box-sizing', 'border-box');
  expect(await frame.locator('#fm-user-root-cascade').evaluate((element) => element.getBoundingClientRect().width <= element.closest('.fm-email-content')!.clientWidth)).toBe(true);
  await expect(frame.locator('td.fm-user-cascade-cell')).toHaveCSS('background-color', 'rgb(17, 17, 17)');
  await expect(frame.locator('#fm-user-legacy-hex')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(frame.locator('#fm-user-legacy-hex')).toHaveCSS('color', 'rgb(255, 255, 255)');
  const table = frame.locator('table.fm-user-newsletter');
  await expect(table).toHaveCSS('background-color', 'rgb(241, 245, 249)');
  const metrics = await table.evaluate((element) => {
    const cell = element.querySelector('td')!;
    return {
      canvasColor: getComputedStyle(document.body).backgroundColor,
      viewport: innerWidth,
      tableWidth: element.getBoundingClientRect().width,
      cellBorder: getComputedStyle(cell).borderTopWidth,
      cellPadding: getComputedStyle(cell).paddingTop,
      color: getComputedStyle(cell).color,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
    };
  });
  expect(metrics.canvasColor).toBe('rgb(255, 255, 255)');
  expect(metrics.cellBorder).toBe('0px');
  expect(metrics.cellPadding).toBe(metrics.viewport <= 480 ? '12px' : '24px');
  expect(metrics.color).toBe('rgb(36, 50, 71)');
  expect(metrics.tableWidth).toBeLessThanOrEqual(Math.min(600, metrics.viewport));
  expect(metrics.overflow).toBe(false);
  await expect.poll(() => frame.locator('img[alt="inline logo"]').evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(1);
  await expect(frame.locator('img[src^="https:"]')).toHaveCount(0);
  await expect(frame.locator('a')).toHaveAttribute('href', 'https://example.com/login');
  await expect(frame.getByText(/显示文本与目标不一致/u)).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
  await iframe.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(tmpdir(), `flaremail-html-preview-${testInfo.project.name}.png`) });
  expect(remoteRequests).toEqual([]);
  await detail.getByRole('button', { name: '显示选项', exact: true }).press('ArrowDown');
  const loadImages = detail.getByRole('menuitem', { name: '加载本邮件 HTTPS 图片', exact: true });
  await expect(loadImages).toBeFocused();
  await expect(loadImages).toHaveAccessibleDescription(/暴露.*IP.*打开时间/u);
  await loadImages.press('Enter');
  await expect(detail.getByRole('button', { name: '已加载远程图片', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const unsafeIframe = detail.locator('iframe[title="不安全 HTML 邮件正文"]');
  await expect(unsafeIframe).toHaveAttribute('src', /\?mode=unsafe$/u);
  await expect(unsafeIframe).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
  const unsafeFrame = page.frameLocator('iframe[title="不安全 HTML 邮件正文"]');
  await expect(unsafeFrame.locator('img[src^="https://tracker.example/"]')).toHaveCount(1);
  await expect.poll(() => remoteRequests.some((url) => url.endsWith('/pixel.png'))).toBe(true);
  await expect(unsafeFrame.locator('img[src^="http:"]')).toHaveCount(0);
  if (testInfo.project.use.isMobile) await info.tap();
  else await info.click();
  await expect(detail.getByRole('tooltip').filter({ hasText: /远程|跟踪/u })).toBeVisible();
  await info.press('Escape');
  await detail.getByRole('button', { name: '显示选项', exact: true }).click();
  await detail.getByRole('menuitem', { name: '阻止远程图片', exact: true }).click();
  await expect(frame.locator('img[src^="https://tracker.example/"]')).toHaveCount(0);
  await detail.getByRole('button', { name: '纯文本', exact: true }).press('Enter');
  await expect(iframe).toHaveCount(0);
  await expect(detail).toContainText('Safe HTML fixture text fallback.');
  // The local runtime injects its explorer script; the mail sandbox blocks it.
  await assertNoConsoleErrors(consoleErrors.filter((message) => !(
    message.startsWith('Blocked script execution in ') &&
    message.includes('/api/workspace/messages/email%3Ae2e-html-inbox-message/html?mode=') &&
    message.includes("'allow-scripts' permission is not set")
  )));
});

test('keeps mail information in the header and makes reading guidance accessible without banners', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
    .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  const plainText = detail.getByRole('button', { name: '纯文本', exact: true });
  const safeHtml = detail.getByRole('button', { name: '安全 HTML', exact: true });
  const info = detail.getByRole('button', { name: '阅读视图说明', exact: true });
  const metadataTrigger = detail.getByRole('button', { name: '邮件信息', exact: true });
  await expect(plainText).toBeInViewport();
  await expect(plainText).toHaveText('');
  await expect(safeHtml).toHaveText('');
  const archive = await detail.getByRole('button', { name: '归档', exact: true }).boundingBox();
  for (const mode of [plainText, safeHtml]) {
    await expect(mode.locator('svg')).toHaveCount(1);
    const bounds = await mode.boundingBox();
    expect([bounds?.width, bounds?.height]).toEqual([archive?.width, archive?.height]);
  }
  if (page.viewportSize()!.width <= 900) {
    const undersized = await detail.locator('.message-view-controls button').evaluateAll((buttons) => buttons
      .filter((button) => { const bounds = button.getBoundingClientRect(); return bounds.width < 44 || bounds.height < 44; })
      .map((button) => button.getAttribute('aria-label') || button.textContent?.trim()));
    expect(undersized).toEqual([]);
  }
  expect(await plainText.evaluate((button) => Boolean(button.closest('header')))).toBe(true);
  expect(await metadataTrigger.evaluate((button) => Boolean(button.closest('header')))).toBe(true);
  await expect(detail.locator('article [role="note"]')).toHaveCount(0);
  await expect(detail.getByText('技术详情', { exact: true })).toBeHidden();
  await expect(detail.getByText('发件人详情', { exact: true })).toBeHidden();

  if (!testInfo.project.name.includes('mobile') && !testInfo.project.name.includes('iphone') && !testInfo.project.name.includes('ipad')) {
    await info.hover();
    await expect(detail.getByRole('tooltip').filter({ hasText: /纯文本/u })).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(detail.getByRole('tooltip').filter({ hasText: /纯文本/u })).toBeHidden();
  }
  await info.focus();
  const guidance = detail.getByRole('tooltip').filter({ hasText: /纯文本/u });
  await expect(guidance).toBeVisible();
  expect(await info.getAttribute('aria-describedby')).toBe(await guidance.getAttribute('id'));
  await info.press('Escape');
  await expect(guidance).toBeHidden();

  await metadataTrigger.press('Enter');
  const panel = detail.getByRole('dialog', { name: '邮件信息', exact: true });
  await expect(panel).toBeVisible();
  await expect(panel.locator('summary').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(metadataTrigger).toBeFocused();
  await metadataTrigger.press('Enter');
  await expect(panel).toBeVisible();
  await detail.getByText('发件人详情', { exact: true }).click();
  await expect(panel).toContainText('html-sender@flaremail.test');
  await detail.getByText('技术详情', { exact: true }).click();
  await expect(panel).toContainText('spf=pass');
  const bounds = await panel.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  await page.screenshot({ path: join(tmpdir(), `flaremail-reader-metadata-${testInfo.project.name}.png`) });
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(metadataTrigger).toBeFocused();
  await assertNoHorizontalOverflow(page);
  const violations = (await new AxeBuilder({ page }).include('.message-detail-header').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations;
  expect(violations.flatMap(({ id, nodes }) => nodes.map(({ target }) => `${id}: ${target.join(', ')}`))).toEqual([]);
  await plainText.focus();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(tmpdir(), `flaremail-reader-compact-${testInfo.project.name}.png`) });
  await assertNoConsoleErrors(consoleErrors);
});

test('blocking a sender from the reader keeps past mail and quarantines future deliveries', async ({ page, context }, testInfo) => {
  const prefix = `Reader block ${testInfo.project.name}`;
  const sender = `reader-block-${testInfo.project.name}@sender.test`;
  const subject = (suffix: string) => `${prefix} ${suffix}`;
  const delivery = async (suffix: string) => {
    const raw = [
      `From: Example Sender <${sender.toUpperCase()}>`, 'To: e2e-admin@flaremail.test',
      `Message-ID: <reader-block-${testInfo.project.name}-${suffix}@sender.test>`,
      `Subject: ${subject(suffix)}`, 'Content-Type: text/plain; charset=utf-8', '', `Reader fixture body: ${suffix}.`
    ].join('\r\n');
    const response = await page.request.post('/cdn-cgi/local/email?from=bounce%40sender.test&to=e2e-admin%40flaremail.test', {
      data: raw, headers: { 'content-type': 'message/rfc822' }
    });
    expect(response.ok()).toBe(true);
  };
  const inbox = async () => {
    const response = await page.request.get(`/api/workspace/mailbox?folder=inbox&q=${encodeURIComponent(prefix)}`);
    expect(response.ok()).toBe(true);
    return (await response.json()).data.page.messages as { id: string; subject: string }[];
  };

  await login(page);
  await delivery('earlier');
  await delivery('current');
  const current = (await inbox()).find((item) => item.subject === subject('current'));
  expect(current).toBeDefined();
  await page.goto(`/?folder=inbox&message=${encodeURIComponent(current!.id)}`);
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByText('Reader fixture body: current.')).toBeVisible();
  const moreName = '更多邮件操作';
  const confirmName = '屏蔽发件人';
  const openBlock = async (reader: typeof detail) => {
    const more = reader.getByRole('button', { name: moreName });
    await more.press('ArrowDown');
    const action = reader.getByRole('menuitem', { name: '屏蔽发件人…' });
    await action.press('End');
    await expect(action).toBeFocused();
    await action.press('Enter');
    return more;
  };
  const confirmation = page.getByRole('dialog', { name: confirmName, exact: true });
  const more = await openBlock(detail);
  await expect(confirmation).toContainText(sender);
  await expect(confirmation).toContainText('本邮件和其他历史邮件会保留在原处');
  await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused();
  await page.screenshot({ path: join(tmpdir(), `flaremail-reader-block-${testInfo.project.name}.png`) });
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(more).toBeFocused();

  const openReader = detail.getByRole('button', { name: '展开专注阅读', exact: true });
  const available = await openReader.isVisible();
  if (available) await openReader.click();
  const activeReader = available ? page.getByRole('dialog', { name: subject('current'), exact: true }) : detail;
  const activeMore = await openBlock(activeReader);
  let failNextWrite = true;
  await page.route('**/api/workspace/blocked-senders', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    expect(route.request().postDataJSON()).toEqual({ email: sender });
    if (!failNextWrite) return route.continue();
    failNextWrite = false;
    return route.fulfill({ status: 503, json: { ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' } } });
  });
  const confirm = confirmation.getByRole('button', { name: confirmName, exact: true });
  await confirm.click();
  await expect(confirmation.getByRole('alert')).toBeVisible();

  const standalone = await context.newPage();
  await standalone.goto(`/messages/${encodeURIComponent(current!.id)}`);
  await expect(standalone.getByText('Reader fixture body: current.')).toBeVisible();
  await standalone.evaluate(() => {
    const channel = new BroadcastChannel('flaremail-workspace-v1');
    channel.onmessage = (event) => {
      if (event.data.type === 'blocked-senders-changed') {
        sessionStorage.setItem('reader-block-sync', 'received');
        channel.close();
      }
    };
  });
  await confirm.click();
  await expect(confirmation).toHaveCount(0);
  await expect(activeReader.getByText('发件人已加入黑名单。')).toBeVisible();
  await expect(activeMore).toBeFocused();
  await expect(activeReader.getByText('Reader fixture body: current.')).toBeVisible();
  await standalone.waitForFunction(() => sessionStorage.getItem('reader-block-sync') === 'received');

  await openBlock(standalone.getByRole('main'));
  await standalone.getByRole('dialog', { name: confirmName, exact: true }).getByRole('button', { name: confirmName, exact: true }).click();
  await expect(standalone.getByText('发件人已加入黑名单。')).toBeVisible();
  const { data: { senders } } = await (await page.request.get('/api/workspace/blocked-senders')).json();
  expect(senders.filter((item: { email: string }) => item.email === sender)).toHaveLength(1);

  await delivery('future');
  const messages = await inbox();
  expect(messages.map((message) => message.subject).sort()).toEqual([subject('current'), subject('earlier')].sort());
  const { data: { items } } = await (await page.request.get('/api/workspace/quarantine')).json();
  const quarantined = items.find((item: { subject: string }) => item.subject === subject('future'));
  expect(quarantined).toBeDefined();
  const origin = new URL(page.url()).origin;
  const removed = await page.request.delete('/api/workspace/blocked-senders', { data: { email: sender }, headers: { origin } });
  expect(removed.ok()).toBe(true);
  const afterRemoval = await (await page.request.get('/api/workspace/quarantine')).json();
  expect(afterRemoval.data.items.some((item: { id: string }) => item.id === quarantined.id)).toBe(true);
  await delivery('unblocked');
  expect((await inbox()).some((message) => message.subject === subject('unblocked'))).toBe(true);
  const released = await page.request.post(`/api/workspace/quarantine/${encodeURIComponent(quarantined.id)}`, {
    headers: { origin }
  });
  expect(released.ok()).toBe(true);
  expect((await inbox()).some((message) => message.subject === subject('future'))).toBe(true);
  await standalone.close();
});

test('limits unsafe HTML to the selected message and preserves its view in focused reading', async ({ page, consoleErrors }) => {
  await page.route('https://tracker.example/**', async (route) => {
    await route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
  });
  await login(page);
  await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
    .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  await detail.getByRole('button', { name: '显示选项', exact: true }).click();
  await detail.getByRole('menuitem', { name: '加载本邮件 HTTPS 图片', exact: true }).click();
  await expect(detail.locator('iframe')).toHaveAttribute('src', /mode=unsafe/u);
  const readerTrigger = detail.getByRole('button', { name: '展开专注阅读', exact: true });
  if (await readerTrigger.isVisible()) {
    await readerTrigger.click();
    const reader = page.getByRole('dialog', { name: 'E2E HTML Safety', exact: true });
    await expect(reader.getByRole('button', { name: '已加载远程图片', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(reader.locator('iframe')).toHaveAttribute('src', /mode=unsafe/u);
    await reader.getByRole('button', { name: '关闭专注阅读', exact: true }).click();
    await expect(reader).toBeHidden();
    await expect(readerTrigger).toBeFocused();
  }
  await detail.getByRole('button', { name: '返回邮件列表', exact: true }).click();
  await page.getByRole('listitem').filter({ hasText: 'E2E Inbox Welcome' })
    .getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  await expect(detail.locator('.message-plain-body')).toContainText('This message is seeded');
  await detail.getByRole('button', { name: '返回邮件列表', exact: true }).click();
  await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
    .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  await expect(detail.getByRole('button', { name: '纯文本', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.locator('iframe')).toHaveCount(0);
  await assertNoConsoleErrors(consoleErrors.filter((message) => !(
    message.startsWith('Blocked script execution in ') &&
    message.includes('/api/workspace/messages/email%3Ae2e-html-inbox-message/html?mode=') &&
    message.includes("'allow-scripts' permission is not set")
  )));
});

test('keeps remote image controls reachable in the English standalone reader at 320px', async ({ page, baseURL }) => {
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  await page.route('https://tracker.example/**', (route) => route.fulfill({ status: 204 }));
  await login(page);
  await page.evaluate(() => {
    localStorage.setItem('flaremail-locale', 'en');
    document.cookie = 'flaremail-locale=en; Path=/';
  });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/messages/email%3Ae2e-html-inbox-message?folder=inbox');

  const options = page.getByRole('button', { name: 'Display options', exact: true });
  await options.click();
  await page.getByRole('menuitem', { name: 'Load HTTPS images for this email', exact: true }).click();
  const activeView = page.getByRole('button', { name: 'HTML with images', exact: true });
  await expect(activeView).toHaveAttribute('aria-pressed', 'true');
  const modes = page.getByRole('group', { name: 'Message body', exact: true }).getByRole('button');
  await expect(modes).toHaveCount(2);
  await modes.evaluateAll((buttons) => {
    for (const button of buttons) button.style.fontSize = '18px';
  });
  await expect(activeView).toHaveCSS('font-size', '18px');
  const fits = await options.evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    const toolbar = button.closest('.message-view-controls')!.getBoundingClientRect();
    return bounds.left >= toolbar.left && bounds.right <= Math.min(toolbar.right, innerWidth) && bounds.width >= 44 && bounds.height >= 44;
  });
  expect(fits).toBe(true);
  await assertNoHorizontalOverflow(page);
  await options.click();
  await page.getByRole('menuitem', { name: 'Block remote images', exact: true }).click();
  await expect(page.locator('iframe[title="Safe HTML message body"]')).toHaveAttribute('src', /mode=safe$/u);
});

test('keeps keyboard navigation inside display options until dismissed, then switches cached HTML messages safely', async ({ page, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Uses the desktop split reader to cache both messages.');
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  await page.route('https://tracker.example/**', (route) => route.fulfill({ status: 204 }));
  const nextId = 'email:e2e-deep-inbound-message';
  await page.route('**/api/workspace/mailbox?**', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('q') !== 'E2E') return route.continue();
    url.searchParams.set('limit', '100');
    const response = await route.fetch({ url: url.href });
    const body = await response.json();
    body.data.page.messages = body.data.page.messages.filter((message: { id: string }) =>
      message.id === 'email:e2e-html-inbox-message' || message.id === nextId);
    await route.fulfill({ response, json: body });
  });
  await page.route(`**/api/workspace/messages/${encodeURIComponent(nextId)}/detail`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data.detail.hasHtml = true;
    await route.fulfill({ response, json: body });
  });
  let nextUnsafeRequested = false;
  await page.route(`**/api/workspace/messages/${encodeURIComponent(nextId)}/html?mode=unsafe`, (route) => {
    nextUnsafeRequested = true;
    return route.abort();
  });

  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  await page.getByLabel('搜索邮件').fill('E2E');
  const detail = page.getByRole('region', { name: '邮件详情' });
  await page.getByRole('listitem').getByRole('button', { name: /E2E Deep Link Target/u }).first().click();
  await expect(detail.getByRole('button', { name: '显示选项', exact: true })).toBeVisible();
  for (const focused of [false, true]) {
    await page.getByRole('listitem').getByRole('button', { name: /E2E HTML Safety/u }).first().click();
    if (focused) await detail.getByRole('button', { name: '展开专注阅读', exact: true }).click();
    const reader = focused ? page.getByRole('dialog', { name: /^(E2E HTML Safety|E2E Deep Link Target)$/u }) : detail;
    const options = reader.getByRole('button', { name: '显示选项', exact: true });
    await options.click();
    await reader.getByRole('menuitem', { name: '加载本邮件 HTTPS 图片', exact: true }).click();
    await options.press('ArrowDown');
    const blockImages = reader.getByRole('menuitem', { name: '阻止远程图片', exact: true });
    await expect(blockImages).toBeFocused();
    // A popup owns the keyboard. An accidental shortcut must not transfer an
    // image permission or apply the focused command to a different message.
    await page.keyboard.press('j');
    await expect(blockImages).toBeFocused();
    await expect(reader.getByRole('heading', { name: 'E2E HTML Safety', level: 1 })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(options).toBeFocused();
    await expect(options).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('j');
    await expect(reader.getByRole('heading', { name: 'E2E Deep Link Target', level: 1 })).toBeFocused();
    await expect(options).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(reader.getByRole('button', { name: '纯文本', exact: true })).toHaveAttribute('aria-pressed', 'true');
    if (focused) {
      await page.keyboard.press('Escape');
      await expect(reader).toBeHidden();
      await expect(detail.getByRole('heading', { name: 'E2E Deep Link Target' })).toBeVisible();
    }
  }
  expect(nextUnsafeRequested).toBe(false);
});

test('keeps compact HTML controls accessible in narrow desktop split panes', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The Chromium desktop project drives split-pane geometry.');
  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  const splitter = page.locator('.mail-splitter');
  await splitter.focus();
  await splitter.press('End');
  await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
    .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  for (const width of [1024, 1100, 1366]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(detail.getByRole('button', { name: '纯文本', exact: true })).toBeInViewport();
    await expect(detail.getByRole('button', { name: '安全 HTML', exact: true })).toBeInViewport();
    await expect(detail.getByRole('button', { name: '显示选项', exact: true })).toBeInViewport();
    const geometry = await detail.evaluate((element) => {
      const area = element.getBoundingClientRect();
      const buttons = [...element.querySelectorAll<HTMLButtonElement>('header button')]
        .filter((button) => button.getClientRects().length > 0)
        .map((button) => ({ label: button.getAttribute('aria-label') || button.textContent?.trim() || '', bounds: button.getBoundingClientRect() }));
      return {
        clipped: buttons.filter(({ bounds }) => bounds.left < area.left - 1 || bounds.right > area.right + 1).map(({ label }) => label),
        overlapping: buttons.flatMap((left, index) => buttons.slice(index + 1).filter((right) =>
          Math.min(left.bounds.right, right.bounds.right) - Math.max(left.bounds.left, right.bounds.left) > 1 &&
          Math.min(left.bounds.bottom, right.bounds.bottom) - Math.max(left.bounds.top, right.bounds.top) > 1
        ).map((right) => `${left.label} / ${right.label}`))
      };
    });
    expect(geometry, `split-pane header geometry at ${width}px`).toEqual({ clipped: [], overlapping: [] });
    await assertNoHorizontalOverflow(page);
    if (width === 1024) await page.screenshot({ path: join(tmpdir(), 'flaremail-reader-split-1024.png') });
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps expanded mail information accessible in short viewports and after resizing', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
    .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  await page.setViewportSize({ width: 1280, height: 500 });
  const detail = page.getByRole('region', { name: '邮件详情' });
  const metadataTrigger = detail.getByRole('button', { name: '邮件信息', exact: true });
  await metadataTrigger.press('Enter');
  const panel = detail.getByRole('dialog', { name: '邮件信息', exact: true });
  await expect(panel).toBeVisible();

  const contact = panel.locator('summary').filter({ hasText: /^发件人详情$/u });
  await expect(contact).toBeFocused();
  await contact.press('Enter');
  await expect(contact.locator('..')).toHaveAttribute('open', '');
  const technical = panel.locator('summary').filter({ hasText: /^技术详情$/u });
  await technical.press('Enter');
  await expect(technical.locator('..')).toHaveAttribute('open', '');
  const rawHeaders = panel.locator('summary').filter({ hasText: /^安全筛选后的原始头/u });
  await rawHeaders.press('Enter');
  await expect(rawHeaders.locator('..')).toHaveAttribute('open', '');
  const lastField = panel.locator('details details dl dd').last();
  await expect(lastField).toContainText('mx.flaremail.test; spf=pass; dkim=pass; dmarc=pass');

  // Keep this same expanded panel open across both resize boundaries. The
  // dropdown must recompute placement and leave its own scrollbar usable.
  for (const viewport of [{ width: 1280, height: 500 }, { width: 844, height: 390 }, { width: 390, height: 500 }]) {
    await page.setViewportSize(viewport);
    await expect(panel).toBeVisible();
    await expect.poll(async () => panel.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        horizontal: bounds.left >= 0 && bounds.right <= innerWidth + 1,
        vertical: bounds.top >= 0 && bounds.bottom <= innerHeight + 1
      };
    })).toEqual({ horizontal: true, vertical: true });
    const scrollable = await panel.evaluate((element) => {
      element.scrollTop = 0;
      return element.scrollHeight > element.clientHeight;
    });
    expect(scrollable, `expanded metadata needs an internal scrollbar at ${viewport.width}x${viewport.height}`).toBe(true);
    await lastField.scrollIntoViewIfNeeded();
    await expect(lastField).toBeInViewport();
    const reached = await panel.evaluate((element) => {
      const last = element.querySelector('details details dl dd:last-child')!;
      const panelBounds = element.getBoundingClientRect();
      const lastBounds = last.getBoundingClientRect();
      return {
        scrolled: element.scrollTop > 0,
        insidePanel: lastBounds.top >= panelBounds.top - 1 && lastBounds.bottom <= panelBounds.bottom + 1,
        pageScrollY: window.scrollY
      };
    });
    expect(reached).toEqual({ scrolled: true, insidePanel: true, pageScrollY: 0 });
    await assertNoHorizontalOverflow(page);
    await page.screenshot({ path: join(tmpdir(), `flaremail-reader-metadata-short-${testInfo.project.name}-${viewport.width}x${viewport.height}.png`) });
  }
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(metadataTrigger).toBeFocused();
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps display options inside narrow and short reader viewports', async ({ page, consoleErrors }, info) => {
  await login(page);
  await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
    .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  const trigger = detail.getByRole('button', { name: '显示选项', exact: true });
  const menu = detail.getByRole('menu');
  if (info.project.name === 'desktop') {
    await trigger.press('Enter');
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    const ai = detail.getByRole('region', { name: '邮件 AI' });
    await ai.getByRole('button', { name: '关于 AI 分析' }).hover();
    await expect(ai.getByRole('tooltip')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(ai.getByRole('tooltip')).toBeHidden();
  }
  for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 500 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await trigger.press('Enter');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await expect.poll(() => menu.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth + 1 && bounds.top >= 0 && bounds.bottom <= innerHeight + 1;
    })).toBe(true);
    await expect(menu.getByRole('menuitem', { name: '打印视图', exact: true })).toBeInViewport();
    await expect(menu.getByRole('menuitem', { name: '下载显示问题报告', exact: true })).toBeInViewport();
    await page.keyboard.press('End');
    await expect(menu.getByRole('menuitem').last()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await assertNoHorizontalOverflow(page);
  }
  await assertNoConsoleErrors(consoleErrors);
});

for (const scenario of [
  { name: 'accepted', status: 204, expose: true, feedback: /已接受/u },
  { name: 'rejected', status: 400, expose: true, feedback: /未接受/u },
  { name: 'unconfirmed', status: 204, expose: false, feedback: /无法确认/u },
  { name: 'redirect', status: 307, expose: true, feedback: /无法确认/u }
]) {
  test(`asks before contacting the unsubscribe host and handles ${scenario.name} @ci-core`, async ({ page, request, baseURL, browserName }) => {
    test.skip(browserName === 'webkit' && scenario.name === 'redirect',
      'Playwright WebKit route.fulfill cannot emit redirects. Chromium and Firefox cover this case.');
    const url = 'https://list.example.test/leave?token=example';
    const redirect = 'https://list.example.test/redirect';
    let redirected = false;
    await page.route(redirect, async (route) => {
      redirected = true;
      await route.abort();
    });
    const origin = new URL(baseURL!);
    expect(origin.hostname).toBe('127.0.0.1');
    const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
    const seeded = await request.post(`/cdn-cgi/local/explorer/api/d1/database/${databaseId}/raw`, { data: { batch: [{
      sql: `UPDATE email_messages SET headers_json = ?
        WHERE id = 'e2e-html-inbox-message' AND owner_user_id = (
          SELECT user_id FROM workspace_owner WHERE singleton = 1 AND user_id = 'e2e-admin-user'
        )`,
      params: [JSON.stringify([
        { name: 'list-unsubscribe', value: `<${url}>` },
        { name: 'x-flaremail-verified-list-unsubscribe', value: url }
      ])]
    }] } });
    expect(seeded.ok()).toBe(true);
    expect((await seeded.json()).result[0].meta.changes).toBe(1);
    const requests: Array<{ method: string; body: string | null; headers: Record<string, string> }> = [];
    await page.route(url, async (route) => {
      const request = route.request();
      requests.push({ method: request.method(), body: request.postData(), headers: await request.allHeaders() });
      // Playwright supplies CORS defaults for intercepted requests. An explicit
      // mismatched origin makes this response unreadable to the sandbox.
      await route.fulfill({
        status: scenario.status,
        headers: {
          'access-control-allow-origin': scenario.expose ? '*' : 'https://unrelated.example.test',
          ...(scenario.name === 'redirect' ? { location: redirect } : {})
        }
      });
    });
    await login(page);
    await page.getByRole('listitem').filter({ hasText: 'E2E HTML Safety' })
      .getByRole('button', { name: /E2E HTML Safety/u }).first().click();
    const unsubscribe = page.getByRole('button', { name: '退订', exact: true });
    await unsubscribe.click();
    const dialog = page.getByRole('dialog', { name: '退订' });
    await expect(dialog).toContainText('list.example.test');
    await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(unsubscribe).toBeFocused();
    expect(requests).toEqual([]);

    await unsubscribe.click();
    await dialog.getByRole('button', { name: '确认退订', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText(scenario.feedback);
    if (scenario.name === 'accepted') {
      await expect(dialog.getByRole('link', { name: '打开退订页面' })).toHaveCount(0);
    } else {
      await expect(dialog.getByRole('link', { name: '打开退订页面' })).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(redirected).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'POST', body: 'List-Unsubscribe=One-Click' });
    expect(requests[0].headers.origin).toBe('null');
    expect(requests[0].headers.cookie).toBeUndefined();
    expect(requests[0].headers.authorization).toBeUndefined();
    expect(requests[0].headers.referer).toBeUndefined();
    await assertNoHorizontalOverflow(page);
  });
}

test('native inline slots use authenticated local MIME, D1 and R2 without loading URLs', async ({page,baseURL,request:local},info) => {
  test.skip(info.project.name!=='desktop','Local synthetic Worker only.');
  expect(new URL(baseURL!).origin).toMatch(/^http:\/\/127\.0\.0\.1:[0-9]+$/u);
  const {request} = page;
  const {databaseId,vars} = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
  expect(vars).toMatchObject({ APP_ENV:'development',ALLOW_FAKE_SERVICES:'true',OUTBOUND_PROVIDER:'demo',
    AUTO_REPLY_ENABLED:'false',INBOUND_NOTIFICATION_ENABLED:'false',TELEGRAM_ENABLED:'false' });
  const sql = async (sql:string,...params:string[]) => {
    const r = await local.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',{data:{batch:[{sql,params}]}});
    const item = (await r.json()).result[0];
    expect(item.success).toBe(true);
    return item.results.rows;
  };
  const to='e2e-admin@flaremail.test',from='fixture@example.test',subject='Inline-'+crypto.randomUUID();
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await login(page);
  await page.goto('about:blank');
  // Miniflare's local event simulator invokes the inbound handler without SMTP.
  const event = await request.post('/cdn-cgi/local/email?'+new URLSearchParams({from,to,format:'json'}),{
    data:['From: '+from,'To: '+to,'Message-ID: <'+subject+'@example.test>','Subject: '+subject,'MIME-Version: 1.0',
      'Content-Type: multipart/related; boundary="inline-fixture"','','--inline-fixture','Content-Type: text/html','','<p>local</p>',
      '<img src="cid:pic@test"><img src="https://tracker.invalid/never">','--inline-fixture','Content-Type: image/png',
      'Content-Disposition: inline; filename="pixel.png"','Content-ID: <pic@test>','Content-Transfer-Encoding: base64','',
      image,'--inline-fixture--',''].join('\r\n')
  });
  expect(event.status(),await event.text()).toBe(200);
  expect(await event.json()).toMatchObject({outcome:'ok',forwards:[],replies:[]});
  const [[id,addressId,domainId,ownerUserId]]=await sql('SELECT id,mail_address_id,mail_domain_id,owner_user_id FROM email_messages WHERE subject=?',subject);
  const path='/api/workspace/messages/email%3A'+id+'/inline/v1?';
  const headers={'x-inline-recipient':to};
  const read=(folder:string,slot?:string) => request.get(path+new URLSearchParams({
    ownerUserId,entityKind:'inbound',folder,addressId,domainId,mode:slot?'image':'document'
  }),{ headers:slot?{...headers,'x-inline-slot':slot}:headers });
  try {
    await sql('UPDATE workspace_sessions SET last_seen_at=NULL WHERE user_id=?',ownerUserId);
    expect(await sql('SELECT count(*) FROM workspace_sessions WHERE user_id=? AND last_seen_at IS NOT NULL',ownerUserId)).toEqual([[0]]);
    const response=await read('inbox');
    if (process.env.FLAREMAIL_E2E_NO_SEARCH_KEY==='true') {
      expect(response.status()).toBe(503);
      return;
    }
    expect(response.status(),await response.text()).toBe(200);
    const {data}=await response.json();
    expect(data.html).toContain('<span data-fm-slot="0"></span>');
    expect(await response.text()).not.toMatch(/tracker|pic@test|inbound\/|cid_signature|<img/);
    expect(data.slots).toHaveLength(1);
    const [slot]=data.slots;
    const result=await read('inbox',slot.slotId);
    expect(result.status()).toBe(200);
    expect(result.headers()).toMatchObject({'content-type':'image/png','cache-control':'private, no-store',
      'x-inline-revision':data.revision,'x-inline-width':'1','x-inline-height':'1',etag:'"'+slot.sha256+'"'});
    expect(await result.body()).toEqual(Buffer.from(image,'base64'));
    expect(await sql('SELECT count(*) FROM workspace_sessions WHERE user_id=? AND last_seen_at IS NOT NULL',ownerUserId)).toEqual([[0]]);
    expect(await sql('SELECT count(*) FROM workspace_email_states WHERE email_message_id=? AND is_read=1',id)).toEqual([[0]]);
    await sql(`INSERT INTO workspace_email_states(id,user_id,email_message_id,archived_at)
      VALUES(?,?,?,'2026-08-20T00:00:00Z') ON CONFLICT(user_id,email_message_id) DO UPDATE SET archived_at=excluded.archived_at`,
      crypto.randomUUID(),ownerUserId,id);
    expect((await read('inbox',slot.slotId)).status()).toBe(409);
    expect((await read('archive',slot.slotId)).status()).toBe(409);
    const archived=(await (await read('archive')).json()).data;
    expect((await read('archive',archived.slots[0].slotId)).status()).toBe(200);
    await sql("UPDATE workspace_email_states SET deleted_at='2026-08-21T00:00:00Z' WHERE email_message_id=?",id);
    expect((await read('archive',archived.slots[0].slotId)).status()).toBe(409);
  } finally {
    await sql('DELETE FROM workspace_email_states WHERE email_message_id=?',id);
    await sql("DELETE FROM workspace_attachments WHERE relation_type='inbound' AND message_id=?",id);
    await sql('DELETE FROM email_messages WHERE id=? AND subject=?',id,subject);
  }
});

test('attachment cards download the original inline file only on activation', async ({ page, baseURL, consoleErrors }) => {
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  await login(page);
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.url()));
  await page.goto('/?folder=inbox&message=email%3Ae2e-html-inbox-message', { waitUntil: 'domcontentloaded' });
  const path = '/api/workspace/messages/email%3Ae2e-html-inbox-message/attachments/e2e-html-cid';
  const card = page.getByRole('list', { name: '邮件附件列表' });
  const link = card.getByRole('link', { name: '下载附件 logo.png' });
  await expect(link).toHaveAttribute('href', path);
  await expect(link).toHaveAccessibleDescription('image/png · 68 B · 内联资源');
  await link.focus();
  await expect(link).toBeFocused();
  expect(downloads).toEqual([]);
  const [file] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
  expect(downloads).toEqual([new URL(path, baseURL).href]);
  expect(file.suggestedFilename()).toBe('logo.png');
  const expected = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  expect(readFileSync((await file.path())!)).toEqual(expected);
  await assertNoConsoleErrors(consoleErrors);
});

test('attachment cards wrap duplicate names and reject mismatched download targets at 320px', async ({ page, baseURL, consoleErrors }) => {
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  await page.setViewportSize({ width: 320, height: 720 });
  await login(page);
  const filename = '归档_' + 'version_'.repeat(12) + '附件.docx';
  const contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const attempted: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(baseURL!).origin || url.pathname.includes('/attachments/')) {
      attempted.push(url.pathname);
      return route.abort();
    }
    if (!url.pathname.endsWith('/email%3Ae2e-html-inbox-message/detail')) return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    const [file] = json.data.detail.attachments;
    const path = file.downloadUrl;
    json.data.detail.attachments = [
      { ...file, filename, contentType, size: 0 },
      { ...file, filename, id: undefined },
      { ...file, filename, id: undefined },
      { ...file, state: 'failed' },
      ...['https://example.invalid' + path, '//example.invalid' + path, '/api/send',
        path.replace('inbox-message', 'other-message'), path + '-other', path + '?inline=1',
        path + '?entityKind=message&folder=inbox'].map((downloadUrl) => ({ ...file, downloadUrl }))
    ];
    return route.fulfill({ response, json });
  });
  await page.goto('/?folder=inbox&message=email%3Ae2e-html-inbox-message', { waitUntil: 'domcontentloaded' });
  const list = page.getByRole('list', { name: '邮件附件列表' });
  await expect(list.getByRole('link')).toHaveCount(1);
  await expect(list.getByText('不可下载', { exact: true })).toHaveCount(10);
  const first = list.getByRole('listitem').first();
  await expect(first.getByRole('link')).toHaveAccessibleName('下载附件 ' + filename);
  await expect(first.getByRole('link')).toHaveAccessibleDescription(contentType + ' · 0 B · 内联资源');
  const layout = await first.evaluate((row) => {
    const link = row.querySelector('a')!.getBoundingClientRect();
    const [name, info] = row.querySelectorAll('p');
    return {
      fullText: [name, info].every((p) => p.clientWidth >= p.scrollWidth && p.clientHeight >= p.scrollHeight),
      separateAction: link.top >= info.getBoundingClientRect().bottom && link.width >= 44 && link.height >= 44
    };
  });
  expect(layout).toEqual({ fullText: true, separateAction: true });
  await assertNoHorizontalOverflow(page);
  expect(attempted).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});
