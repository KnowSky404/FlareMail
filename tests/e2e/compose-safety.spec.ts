import { assertNoConsoleErrors, expect, login, test } from './fixtures';

// Each project shares its local database across spec files. Do not change the
// seeded counts expected by the general workspace suite that runs afterwards.
test.afterEach(async ({ page, baseURL }, testInfo) => {
  if (testInfo.status === 'skipped') return;
  expect(baseURL, 'Compose fixture cleanup needs the configured local app origin').toBeDefined();
  const origin = new URL(baseURL!).origin;
  await page.goto('about:blank');
  for (const folder of ['drafts', 'sent']) {
    const response = await page.request.get(`/api/workspace/mailbox?folder=${folder}&q=E2E%20Compose%20Safety&limit=100`);
    expect(response.ok(), `List ${folder} fixtures: ${response.status()} ${await response.text()}`).toBe(true);
    const messages = (await response.json()).data.page.messages as Array<{ id: string; subject: string }>;
    for (const message of messages.filter((entry) => entry.subject.startsWith('E2E Compose Safety'))) {
      // APIRequestContext does not add the Origin header that browser fetch
      // supplies for mutations. Exercise the same CSRF contract as the UI.
      const deleted = await page.request.delete(`/api/workspace/messages/${encodeURIComponent(message.id)}`, {
        headers: { origin }
      });
      expect(deleted.ok(), `Trash fixture ${message.id}: ${deleted.status()} ${await deleted.text()}`).toBe(true);
    }
  }
});

test('keeps send shortcuts separate from recipient suggestions and IME input', { tag: '@ci-core' }, async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Desktop keyboard handling covers both Control and Command shortcuts.');
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  const recipient = compose.getByRole('combobox', { name: '收件人', exact: true });
  const body = compose.getByRole('textbox', { name: '正文', exact: true });
  await compose.getByRole('textbox', { name: '主题', exact: true }).fill('E2E Compose Safety shortcut');
  await body.fill('Only send to the address explicitly entered by the user.');
  await recipient.fill('html-sen');
  const suggestion = compose.getByRole('option', { name: /html-sender@flaremail\.test/u });
  await expect(suggestion).toBeVisible();

  const sentPayloads: Array<{ to: Array<{ email: string }> }> = [];
  let releaseSend!: () => void;
  const sendGate = new Promise<void>((resolve) => (releaseSend = resolve));
  await page.route('**/api/send', async (route) => {
    sentPayloads.push(route.request().postDataJSON());
    await sendGate;
    await route.continue();
  });
  try {
    for (const shortcut of ['Control+Enter', 'Meta+Enter']) {
      await recipient.press(shortcut);
      await expect(recipient).toHaveValue('html-sen');
      await expect(suggestion).toBeVisible();
      await expect(compose.getByRole('button', { name: '移除收件人 html-sender@flaremail.test' })).toHaveCount(0);
      expect(sentPayloads).toHaveLength(0);
    }
    // Confirming an IME candidate must neither commit a recipient nor send.
    await recipient.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(recipient).toHaveValue('html-sen');
    await expect(suggestion).toBeVisible();

    await recipient.fill('shortcut-recipient@flaremail.test');
    await body.focus();
    const sendButton = compose.getByRole('button', { name: '发送邮件', exact: true });
    await expect(sendButton).toBeEnabled();
    await body.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
    await body.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, repeat: true });
    expect(sentPayloads).toHaveLength(0);
    await body.evaluate((element) => {
      // Same-tick clicks/shortcuts exercise the local guard before props update.
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    });
    await expect.poll(() => sentPayloads.length).toBe(1);
    await expect(sendButton).toBeDisabled();
    expect(sentPayloads[0].to.map((address) => address.email)).toEqual(['shortcut-recipient@flaremail.test']);
  } finally {
    releaseSend();
  }
  await expect(compose).toBeHidden();
  expect(sentPayloads).toHaveLength(1);
  await assertNoConsoleErrors(consoleErrors);
});

test('preserves newer draft edits while preparing an attachment', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  const subject = compose.getByRole('textbox', { name: '主题', exact: true });
  const body = compose.getByRole('textbox', { name: '正文', exact: true });
  const recipient = compose.getByRole('combobox', { name: '收件人', exact: true });
  await recipient.fill('attachment-race@flaremail.test');
  await subject.fill('E2E Compose Safety preparation old subject');
  await body.fill('Body before attachment preparation');
  await expect(compose.getByRole('status').filter({ hasText: '已自动保存于' })).toBeVisible();

  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>((resolve) => (releasePrepare = resolve));
  let intercepted = 0;
  await page.route('**/api/workspace/drafts', async (route) => {
    if (route.request().method() === 'POST' && intercepted++ === 0) await prepareGate;
    await route.continue();
  });
  try {
    await compose.getByLabel('选择附件').setInputFiles({
      name: 'race-safe.txt', mimeType: 'text/plain', buffer: Buffer.from('Attachment preparation race fixture')
    });
    await expect.poll(() => intercepted).toBe(1);
    await subject.fill('E2E Compose Safety preparation latest subject');
    await body.fill('Latest body typed while preparing the attachment');
    await recipient.fill('added-during-prepare@flaremail.test');
    await recipient.press('Enter');
  } finally {
    releasePrepare();
  }
  await expect(compose.getByLabel('附件名称 race-safe.txt')).toBeVisible({ timeout: 15_000 });
  await expect(subject).toHaveValue('E2E Compose Safety preparation latest subject');
  await expect(body).toHaveValue('Latest body typed while preparing the attachment');
  await expect(compose.getByRole('button', { name: '移除收件人 added-during-prepare@flaremail.test' })).toBeVisible();
  await expect(compose.getByRole('status').filter({ hasText: '已自动保存于' })).toBeVisible();
  await page.unroute('**/api/workspace/drafts');

  const response = await page.request.get('/api/workspace/mailbox?folder=drafts&q=E2E%20Compose%20Safety%20preparation%20latest%20subject&limit=10');
  expect(response.ok()).toBe(true);
  const payload = await response.json();
  const draft = payload.data.page.messages.find((message: { subject: string }) => message.subject === 'E2E Compose Safety preparation latest subject');
  expect(draft?.id).toBeTruthy();
  const savedResponse = await page.request.get(`/api/workspace/drafts/${encodeURIComponent(draft.id)}`);
  expect(savedResponse.ok()).toBe(true);
  const saved = (await savedResponse.json()).data;
  expect(saved.message.body).toBe('Latest body typed while preparing the attachment');
  expect(saved.message.toAddresses.map((address: { email: string }) => address.email)).toEqual([
    'attachment-race@flaremail.test', 'added-during-prepare@flaremail.test'
  ]);
  expect(saved.attachments.map((attachment: { filename: string }) => attachment.filename)).toEqual(['race-safe.txt']);
  await assertNoConsoleErrors(consoleErrors);
});

for (const outcome of ['saved', 'unknown'] as const) {
  test(`waits for a background save before uploading a selected file (${outcome})`, async ({ page, baseURL }) => {
    expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
    await login(page);
    const mode = await page.request.get('/api/workspace/send-mode');
    expect(mode.ok()).toBe(true);
    test.skip((await mode.json()).data.mode !== 'legacy', 'Manual-only drafts do not autosave.');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let savedId = '';
    let saves = 0;
    const uploads: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'PUT' && path.includes('/attachments/')) uploads.push(path);
    });
    await page.route('**/api/workspace/drafts', async route => {
      if (route.request().method() !== 'POST' || ++saves > 1) return route.continue();
      const response = await route.fetch();
      savedId = (await response.json()).data.receipt.id;
      await held;
      if (outcome === 'unknown') return route.fulfill({ status: 503, json: {
        ok: false, error: { code: 'DRAFT_SAVE_UNKNOWN', message: 'Unknown', retryable: false }
      } });
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
    const compose = page.getByRole('dialog', { name: '新邮件' });
    const file = compose.getByLabel('选择附件');
    try {
      await compose.locator('#compose-subject').fill('E2E Compose Safety background ' + outcome);
      await expect.poll(() => savedId).not.toBe('');
      await expect(file).toBeEnabled();
      await file.setInputFiles({ name: 'queued.txt', mimeType: 'text/plain', buffer: Buffer.from('Selected during autosave') });
      await expect(compose.getByRole('list', { name: '附件上传状态' })).toContainText('queued.txt');
      await expect(compose.getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled();
      expect(saves).toBe(1);
      expect(uploads).toEqual([]);
    } finally {
      release();
    }
    if (outcome === 'unknown') {
      await expect(compose.getByRole('alert').filter({ hasText: '无法确认保存结果' })).toBeVisible();
      await expect(file).toBeDisabled();
      await expect(compose.getByRole('list', { name: '附件上传状态' }).getByRole('alert')).toBeVisible();
      expect(saves).toBe(1);
      expect(uploads).toEqual([]);
    } else {
      await expect(compose.getByLabel('附件名称 queued.txt')).toBeVisible({ timeout: 15_000 });
      expect(uploads).toHaveLength(1);
      expect(uploads[0]).toContain('/drafts/' + encodeURIComponent(savedId) + '/attachments/');
    }
  });
}

test('blocks compose exits during upload and restores saving when it completes', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  const body = compose.getByRole('textbox', { name: '正文', exact: true });
  await compose.getByRole('textbox', { name: '主题', exact: true }).fill('E2E Compose Safety upload exit');
  await body.fill('Keep the editor until its upload settles.');
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
  let intercepted = 0;
  await page.route('**/api/workspace/drafts/*/attachments/*', async (route) => {
    if (route.request().method() === 'PUT') { intercepted += 1; await uploadGate; }
    await route.continue();
  });
  try {
    await compose.getByLabel('选择附件').setInputFiles({ name: 'wait-for-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('Upload exit fixture') });
    await expect.poll(() => intercepted).toBe(1);
    await expect(compose.getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled();
    await expect(compose.getByRole('button', { name: '取消', exact: true })).toBeDisabled();
    await expect(compose.getByRole('button', { name: '关闭', exact: true })).toBeDisabled();
    await body.focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(compose).toBeVisible();
    await expect(page.getByRole('dialog', { name: '未保存的改动' })).toHaveCount(0);
    await body.fill('An edit made during the upload must also survive.');
  } finally {
    releaseUpload();
  }
  await expect(compose.getByLabel('附件名称 wait-for-upload.txt')).toBeVisible();
  await expect(compose.getByRole('button', { name: '保存草稿', exact: true })).toBeEnabled();
  await expect(body).toHaveValue('An edit made during the upload must also survive.');
  await compose.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect(compose).toBeHidden();
  await assertNoConsoleErrors(consoleErrors);
});

test('cancels during attachment preparation without resuming a ghost upload', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>((resolve) => (releasePrepare = resolve));
  let intercepted = 0;
  let uploadRequests = 0;
  page.on('request', (request) => { if (request.method() === 'PUT' && request.url().includes('/attachments/')) uploadRequests += 1; });
  await page.route('**/api/workspace/drafts', async (route) => {
    if (route.request().method() === 'POST' && intercepted++ === 0) await prepareGate;
    await route.continue();
  });
  await compose.getByRole('textbox', { name: '主题', exact: true }).fill('E2E Compose Safety cancelled preparation');
  await compose.getByRole('textbox', { name: '正文', exact: true }).fill('Cancel the file, preserve the draft.');
  try {
    await compose.getByLabel('选择附件').setInputFiles({ name: 'cancel-before-upload.txt', mimeType: 'text/plain', buffer: Buffer.from('Never upload this file') });
    await expect.poll(() => intercepted).toBe(1);
    await compose.getByRole('button', { name: '取消上传 cancel-before-upload.txt' }).click();
    await expect(compose.getByRole('button', { name: '取消上传 cancel-before-upload.txt' })).toBeDisabled();
    await expect(compose.getByRole('button', { name: '关闭', exact: true })).toBeDisabled();
    await expect(compose.getByRole('button', { name: '保存草稿', exact: true })).toBeDisabled();
  } finally {
    releasePrepare();
  }
  await expect(compose.getByRole('list', { name: '附件上传状态' })).toHaveCount(0);
  await expect(compose.getByRole('button', { name: '关闭', exact: true })).toBeEnabled();
  await expect(compose.getByRole('button', { name: '保存草稿', exact: true })).toBeEnabled();
  await expect(compose.getByRole('textbox', { name: '正文', exact: true })).toHaveValue('Cancel the file, preserve the draft.');
  await compose.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect(compose).toBeHidden();
  expect(uploadRequests).toBe(0);
  await assertNoConsoleErrors(consoleErrors);
});

test('restores the current draft above a focused reader without replacing its contents', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Only the floating editor can be minimized to read another message.');
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const editor = page.getByRole('dialog', { name: '新邮件', exact: true });
  const recipient = editor.locator('#compose-to');
  const subject = 'E2E Compose Safety restore from reading';
  await recipient.fill('original@flaremail.test');
  await recipient.press('Enter');
  await editor.locator('#compose-subject').fill(subject);
  await editor.locator('#compose-body').fill('Keep this message.');
  const minimize = editor.getByRole('button', { name: '最小化写信窗口' });
  const reader = page.getByRole('dialog', { name: 'E2E Inbox Welcome', exact: true });
  const verifyRestored = async () => {
    await expect(reader).toBeHidden();
    await expect(recipient).toBeFocused();
    await expect(editor.locator('.recipient-chip')).toHaveCount(1);
    await expect(editor.getByRole('button', { name: '移除收件人 original@flaremail.test', exact: true })).toBeVisible();
    await expect(editor.locator('#compose-subject')).toHaveValue(subject);
    await expect(editor.locator('#compose-body')).toHaveValue('Keep this message.');
    await expect(page.getByRole('status').filter({ hasText: '已回到原来的草稿' })).toBeVisible();
  };

  await minimize.click();
  await page.getByRole('listitem').getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  for (const action of ['回复', '转发']) {
    await page.getByRole('region', { name: '邮件详情' }).getByRole('button', { name: '展开专注阅读' }).click();
    await reader.getByRole('button', { name: action, exact: true }).click();
    await verifyRestored();
    await minimize.click();
  }
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^草稿箱/u }).click();
  await page.getByRole('listitem').filter({ hasText: 'E2E Existing Concurrent' }).locator('.mail-list-item-button').click();
  await verifyRestored();
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps a minimized draft recoverable when the window narrows', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 960, height: 720 });
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '新邮件' });
  const to = dialog.locator('#compose-to');
  await expect(to).toBeFocused();
  await to.fill('resize@flaremail.test');
  await to.press('Enter');
  const subject = 'E2E Compose Safety viewport';
  await dialog.locator('#compose-subject').fill(subject);
  await dialog.locator('#compose-body').fill('Keep this text across breakpoints.');
  await expect(dialog.locator('.compose-footer-meta')).toContainText('已自动保存');
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') writes.push(request.method() + ' ' + new URL(request.url()).pathname);
  });
  await dialog.getByRole('button', { name: '最小化写信窗口' }).press('Enter');
  const restore = dialog.getByRole('button', { name: '还原写信窗口' });
  await expect(restore).toBeFocused();
  for (const width of [641, 640, 639, 320]) {
    await page.setViewportSize({ width, height: 480 });
    await expect(dialog).toHaveAttribute('aria-modal', 'false');
    await expect(dialog.locator('#compose-body')).toHaveCount(0);
    await expect(restore).toBeVisible();
    await expect(restore).toBeFocused();
    await expect(restore).toBeInViewport({ ratio: 1 });
    expect((await dialog.boundingBox())!.height).toBeLessThan(120);
  }
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(to).toBeFocused();
  await expect(dialog.locator('.recipient-chip')).toContainText('resize@flaremail.test');
  await expect(dialog.locator('#compose-subject')).toHaveValue(subject);
  await expect(dialog.locator('#compose-body')).toHaveValue('Keep this text across breakpoints.');
  await page.setViewportSize({ width: 640, height: 720 });
  await expect(dialog.getByRole('button', { name: '移动写信窗口' })).toBeHidden();
  await expect(dialog.getByRole('button', { name: '调整写信窗口大小' })).toBeHidden();
  await expect(dialog.getByRole('button', { name: '抄送/密送' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toHaveCount(1);
  await page.setViewportSize({ width: 1366, height: 320 });
  await expect(dialog).toHaveAttribute('aria-modal', 'false');
  await expect.poll(() => dialog.locator('.compose-window-footer').evaluate((element) => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 640, height: 720 });
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(to).toBeFocused();
  // Leave the recipient combobox before asking the window to handle Escape.
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: '抄送/密送' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('focuses the requested copy recipient when its disclosure disappears', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  const to = compose.locator('#compose-to');
  const cc = compose.getByRole('textbox', { name: '抄送', exact: true });
  const bcc = compose.getByRole('textbox', { name: '密送', exact: true });
  await expect(to).toBeFocused();
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') writes.push(request.method() + ' ' + new URL(request.url()).pathname);
  });

  await page.keyboard.press('Tab');
  const combined = compose.getByRole('button', { name: '抄送/密送' });
  if (await combined.isVisible()) {
    await expect(combined).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(cc).toBeFocused();
    await page.keyboard.press('Tab');
  } else {
    await expect(compose.getByRole('button', { name: '添加抄送' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(cc).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(compose.getByRole('button', { name: '添加密送' })).toBeFocused();
    await page.keyboard.press('Space');
  }

  await expect(bcc).toBeFocused();
  await expect(bcc).toBeInViewport();
  await page.keyboard.type('private');
  await bcc.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(bcc).toHaveValue('private');
  await expect(cc).toHaveValue('');
  await expect(to).toHaveValue('');
  await expect(compose.locator('.recipient-chip')).toHaveCount(0);
  expect(writes).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('shows the active save mode and restores one explicit draft without sending', async ({ page, consoleErrors, baseURL }) => {
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  await login(page);
  const response = await page.request.get('/api/workspace/send-mode');
  expect(response.ok()).toBe(true);
  const { data: { mode } } = await response.json();
  expect(['legacy', 'real-v2']).toContain(mode);
  const subject = 'E2E Compose Safety manual ' + Date.now();
  const body = '第一行。\n\nA second paragraph.';
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && !path.endsWith('/attention/summary')) writes.push(path);
  });
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const compose = page.getByRole('dialog', { name: '新邮件' });
  const status = compose.locator('.compose-footer-meta');
  if (mode === 'real-v2') await expect(status).toContainText('草稿需手动保存');
  const to = compose.locator('#compose-to');
  await to.fill('manual@flaremail.test');
  await to.press('Enter');
  await compose.locator('#compose-subject').fill(subject);
  await compose.locator('#compose-body').fill(body);
  const save = compose.getByRole('button', { name: '保存草稿', exact: true });
  if (mode === 'real-v2') {
    await expect(status).toContainText('请手动保存草稿');
    expect(writes).toEqual([]);
  } else {
    await expect(status).toContainText('已自动保存于');
  }
  await expect(status).toBeInViewport();
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await save.click();
  await expect(compose).toBeHidden({ timeout: 15000 });
  await page.goto('/?folder=drafts');
  const draft = page.getByRole('listitem').filter({ hasText: subject });
  await expect(draft).toHaveCount(1);
  await draft.locator('.mail-list-item-button').click();
  const editor = page.getByRole('dialog', { name: '编辑草稿' });
  await expect(editor.locator('#compose-subject')).toHaveValue(subject);
  await expect(editor.locator('#compose-body')).toHaveValue(body);
  await expect(editor.locator('.recipient-chip')).toContainText('manual@flaremail.test');
  if (mode === 'real-v2') {
    await expect(editor.locator('.compose-footer-meta')).toContainText('修改后请手动保存');
    expect(writes.filter(path => path === '/api/workspace/composition/v1/create')).toHaveLength(1);
  }
  expect(writes.filter(path => /\/send(?:\/|$)/u.test(path))).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps lookup reachable on a small phone when a saved draft loses its receipt', async ({ page, consoleErrors, baseURL }) => {
  expect(new URL(baseURL!).hostname).toBe('127.0.0.1');
  await page.setViewportSize({ width: 320, height: 568 });
  await login(page);
  const mode = await page.request.get('/api/workspace/send-mode');
  expect(mode.ok()).toBe(true);
  test.skip((await mode.json()).data.mode === 'legacy', 'Legacy drafts do not use operation lookup.');

  const subject = 'E2E Compose Safety lookup ' + Date.now();
  const writes: string[] = [];
  let committed = false;
  page.on('request', request => {
    if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname);
  });
  await page.route('**/api/workspace/composition/v1/create', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    // Commit once to the isolated worker but deliver an unusable receipt.
    if (!committed) committed = (await route.fetch({ maxRetries: 0 })).ok();
    await route.fulfill({ json: {} });
  });
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const editor = page.locator('#compose-dialog');
  await expect(editor.locator('.compose-footer-meta')).toContainText('草稿需手动保存');
  await editor.locator('#compose-to').fill('lookup@flaremail.test');
  await editor.locator('#compose-to').press('Enter');
  await editor.locator('#compose-subject').fill(subject);
  await editor.locator('#compose-body').fill('Keep this text');
  const save = editor.getByRole('button', { name: '保存草稿', exact: true });
  await save.click();
  const check = editor.getByRole('button', { name: '查询保存结果', exact: true });
  await expect(check).toBeInViewport({ ratio: 0.99 });
  expect(committed).toBe(true);
  await expect(editor.locator('.mobile-status')).toHaveText('保存待核对');
  await expect(editor.locator('.compose-footer-meta')).toContainText('草稿保存待核对');
  await expect(page.locator('.toast-region')).not.toContainText('草稿保存待核对');
  expect(await check.evaluate(button => {
    const b = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
  })).toBe(true);
  await expect(save).toBeDisabled();
  await expect(editor.locator('.compose-send')).toBeDisabled();
  await page.keyboard.press('Control+Enter');
  await check.click();
  await expect(check).toHaveCount(0, { timeout: 15000 });
  await expect(editor.locator('#compose-subject')).toHaveValue(subject);
  await expect(editor.locator('#compose-body')).toHaveValue('Keep this text');
  expect(writes.filter(path => path === '/api/workspace/composition/v1/create')).toHaveLength(1);
  expect(writes.filter(path => /\/(?:send|confirm)(?:\/|$)/u.test(path))).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('opens the file picker from the drop area without saving or sending on cancel', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '新邮件' });
  const area = dialog.getByRole('button', { name: /^拖放附件/u });
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && !new URL(request.url()).pathname.endsWith('/attention/summary')) {
      writes.push(request.method() + ' ' + new URL(request.url()).pathname);
    }
  });
  await expect(area).toBeEnabled();
  for (const open of [() => area.click(), () => area.press('Enter')]) {
    const [picker] = await Promise.all([page.waitForEvent('filechooser'), open()]);
    expect(picker.isMultiple()).toBe(true);
    await picker.setFiles([]);
    await expect(dialog.getByRole('button', { name: '发送邮件', exact: true })).toBeDisabled();
    await expect(area).toBeEnabled();
  }
  expect(writes).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});

test('reaches HTML source from the toolbar and keeps focus on collapse', async ({ page, consoleErrors }) => {
  await login(page);
  await page.getByRole('button', { name: '写邮件', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '新邮件' });
  const toggle = dialog.getByRole('button', { name: 'HTML 写信选项' });
  const summary = dialog.locator('#compose-html-options > summary');
  const source = dialog.getByRole('textbox', { name: 'HTML 源码（可选）', exact: true });
  await expect(dialog.locator('#compose-to')).toBeFocused();
  const writes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET') writes.push(request.method() + ' ' + new URL(request.url()).pathname);
  });

  await dialog.getByRole('button', { name: '添加附件', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(source).toBeFocused();
  await expect(source).toBeInViewport();
  await expect(dialog.locator('.compose-window-header')).toBeInViewport({ ratio: 1 });
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Shift+Tab');
  await expect(summary).toBeFocused();
  await page.keyboard.press('Space');
  await expect(source).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(summary).toBeHidden();
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport();
  expect(writes).toEqual([]);
  await assertNoConsoleErrors(consoleErrors);
});
