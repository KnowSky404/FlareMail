import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyNavigationAttention } from './navigation-attention';
import type { Page, Response } from '@playwright/test';
import {
  assertNoConsoleErrors,
  assertNoHorizontalOverflow,
  expect,
  login,
  openFolder,
  selectSettings,
  test
} from './fixtures';

// All mutations below target only the isolated, non-routable local E2E fixtures.
test.describe.configure({ mode: 'default' });
const primaryAddressId = '00000000-0000-4000-8000-000000000021';
const supportAddressId = '00000000-0000-4000-8000-000000000022';
const categoryNames = ['全部', '主要往来', '交易账务', '账号安全', '服务通知', '订阅资讯', '营销推广'];
type Category = 'all' | 'primary' | 'transactions' | 'security' | 'updates' | 'subscriptions' | 'promotions';
type Message = {
  id: string;
  subject: string;
  fromEmail: string;
  recipientAddressId?: string;
  senderAddressId?: string;
  read?: boolean;
  starred?: boolean;
  inboxCategory?: Category;
  inboxCategoryOverride?: Exclude<Category, 'all'> | null;
};

function mailboxResponse(response: Response, category: Category, cursor?: boolean) {
  const url = new URL(response.url());
  return url.pathname === '/api/workspace/mailbox'
    && (url.searchParams.get('category') ?? 'all') === category
    && (cursor === undefined || url.searchParams.has('cursor') === cursor)
    && response.ok();
}

async function mutateLocal(page: Page, path: string, method: string, body?: unknown) {
  const result = await page.evaluate(async ({ path, method, body }) => {
    const response = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { ok: response.ok, status: response.status, payload: await response.json() };
  }, { path, method, body });
  expect(result.ok, `${method} ${path}: ${result.status} ${JSON.stringify(result.payload)}`).toBe(true);
  return result.payload;
}

// Active drafts need an editable sender and a fully specified recipient.
async function seedSupportDraft(page: Page, subject: string, body: string) {
  const created = await mutateLocal(page, '/api/workspace/drafts', 'POST', {
    to: [{ email: 'draft-recipient@flaremail.test', name: 'Draft Fixture' }],
    senderAddressId: supportAddressId,
    subject, body
  }) as { data: { message: Message } };
  return created.data.message;
}

async function setCategory(page: Page, ids: string[], category: Exclude<Category, 'all'> | null) {
  await mutateLocal(page, '/api/workspace/mailbox/categories', 'PATCH', {
    ids,
    category,
    scope: { section: 'inbox', identityFilter: null, category: 'all' }
  });
}

async function readMessages(page: Page, category: Category = 'all') {
  const response = await page.request.get(`/api/workspace/mailbox?folder=inbox&category=${category}&limit=100`);
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json() as { data: { page: { messages: Message[] } } }).data.page.messages;
}

const archiveMutationPath = '**/api/workspace/mailbox/mutate';

async function holdArchiveRequest(page: Page) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(archiveMutationPath, async (route) => {
    await gate;
    await route.fulfill({ response: await route.fetch() });
  });
  return {
    release,
    async finish() {
      release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  };
}

async function restoreArchivedFixture(page: Page, id: string) {
  const response = await page.request.get('/api/workspace/mailbox?folder=archive&limit=100');
  const payload = await response.json() as { data: { page: { messages: Message[] } } };
  if (payload.data.page.messages.some((message) => message.id === id)) {
    await mutateLocal(page, '/api/workspace/mailbox/mutate', 'POST', {
      action: 'unarchive', ids: [id], threadKeys: [],
      scope: { section: 'archive', identityFilter: null, threadScope: 'selected' }
    });
  }
}

function row(page: Page, subject: string) {
  return page.locator('.mail-list-panel').getByRole('listitem').filter({ hasText: subject });
}

const categoryPicker = (page: Page) => page.getByRole('combobox', { name: '收件箱分类', exact: true });

async function expectCategory(page: Page, label: string, category: Category) {
  const panel = page.locator('#inbox-category-panel');
  await expect(panel).toBeVisible();
  if (await categoryPicker(page).isVisible()) {
    await expect(categoryPicker(page)).toHaveValue(category);
    await expect(categoryPicker(page).locator('option:checked')).toHaveText(label);
    await expect(panel).not.toHaveAttribute('role', 'tabpanel');
    await expect(panel).not.toHaveAttribute('aria-labelledby');
  } else {
    await expect(panel).toHaveAttribute('aria-labelledby', `inbox-tab-${category}`);
    await expect(page.getByRole('tab', { name: label, exact: true })).toHaveAttribute('aria-selected', 'true');
  }
}

async function clickCategory(page: Page, label: string, category: Category) {
  const picker = categoryPicker(page);
  const tab = page.getByRole('tablist', { name: '收件箱分类' }).getByRole('tab', { name: label, exact: true });
  await expect(picker.or(tab)).toBeVisible();
  if (await picker.isVisible()) await picker.selectOption(category);
  else await tab.click();
  await expectCategory(page, label, category);
}

test.beforeEach(async ({ page, baseURL }) => {
  expect(new URL(baseURL!).hostname, 'Never run mutable fixture tests against a deployed mailbox').toBe('127.0.0.1');
  // These navigation and draft checks must never send mail, even accidentally.
  await page.route('**/api/send', (route) => route.abort('blockedbyclient'));
});

test('uses a full-width list by default and restores the same inbox after reading', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  await expect(page).not.toHaveURL(/message=/u);
  const list = page.locator('.mail-list-panel');
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  const dimensions = await page.locator('.mail-workspace').evaluate((workspace) => ({
    workspace: workspace.getBoundingClientRect().width,
    list: workspace.querySelector('.mail-list-panel')!.getBoundingClientRect().width
  }));
  expect(Math.abs(dimensions.workspace - dimensions.list)).toBeLessThanOrEqual(2);
  if (testInfo.project.name === 'desktop') {
    expect((await row(page, 'E2E Inbox Welcome').boundingBox())!.height).toBeLessThanOrEqual(64);
  }
  await page.screenshot({ path: testInfo.outputPath('gmail-inbox-default.png') });

  await clickCategory(page, '主要往来', 'primary');
  await row(page, 'E2E Inbox Welcome').getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  await expect(detail.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeVisible();
  await expect(list).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('gmail-message-reader.png') });
  await expect(page).toHaveURL(/category=primary/u);
  await page.goBack();
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  await expect(page).not.toHaveURL(/message=/u);
  await expectCategory(page, '主要往来', 'primary');
  await page.goForward();
  await expect(detail.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeVisible();
  await detail.getByRole('button', { name: '返回邮件列表' }).click();
  await expect(list).toBeVisible();
  await expect(page).not.toHaveURL(/message=/u);
  await expectCategory(page, '主要往来', 'primary');
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps sidebar collapse at the bottom with scrollable navigation and persists its state', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The sidebar is a desktop-only control.');
  await login(page);
  const sidebar = page.locator('#fm-main-sidebar');
  const footer = sidebar.locator('.sidebar-footer');
  const collapse = footer.getByRole('button', { name: '折叠侧边栏' });
  const assertFooterVisible = async () => {
    await expect(footer).toBeVisible();
    const bounds = await footer.boundingBox();
    const rail = await sidebar.boundingBox();
    expect(bounds!.y).toBeGreaterThan(rail!.y + rail!.height / 2);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(rail!.y + rail!.height);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  };
  await assertFooterVisible();
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await page.setViewportSize({ width: 1280, height: 480 });
  await sidebar.locator('.sidebar-navigation').evaluate((navigation) => navigation.scrollTop = navigation.scrollHeight);
  await assertFooterVisible();
  await collapse.focus();
  await page.keyboard.press('Enter');
  const expand = footer.getByRole('button', { name: '展开侧边栏' });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await assertFooterVisible();
  await page.reload();
  await expect(expand).toBeVisible();
  await expand.click();
  await expect(collapse).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(sidebar).toBeHidden();
  await page.getByRole('button', { name: '打开导航' }).click();
  await expect(page.getByRole('dialog', { name: '移动端导航' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps category navigation in one accessible tab strip or compact picker', async ({ page, consoleErrors }) => {
  await login(page);
  const tabs = page.getByRole('tablist', { name: '收件箱分类' });
  const compact = page.viewportSize()!.width <= 390;
  if (compact) {
    await expect(tabs).toHaveCount(0);
    await expect(categoryPicker(page).locator('option')).toHaveText(categoryNames);
  } else {
    await expect(categoryPicker(page)).toHaveCount(0);
    await expect(tabs).toBeVisible();
    await expect(tabs.getByRole('tab')).toHaveCount(categoryNames.length);
    const geometry = await tabs.getByRole('tab').evaluateAll((elements) => elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      return { top: bounds.top, left: bounds.left, width: bounds.width };
    }));
    for (let index = 1; index < geometry.length; index += 1) {
      expect(Math.abs(geometry[index].top - geometry[0].top)).toBeLessThanOrEqual(1);
      expect(geometry[index].left).toBeGreaterThan(geometry[index - 1].left);
      expect(geometry[index].width).toBeGreaterThan(0);
    }
  }
  for (const name of categoryNames.slice(1)) {
    await expect(page.locator('#fm-main-sidebar').getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  if (page.viewportSize()!.width <= 900) {
    await page.getByRole('button', { name: '打开导航' }).click();
    const navigation = page.getByRole('navigation', { name: '移动端导航' });
    await expect(navigation.getByRole('tablist')).toHaveCount(0);
    for (const name of categoryNames.slice(1)) {
      await expect(navigation.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await page.keyboard.press('Escape');
  }
  const all = compact ? categoryPicker(page) : tabs.getByRole('tab', { name: '全部', exact: true });
  const last = compact ? categoryPicker(page) : tabs.getByRole('tab', { name: '营销推广', exact: true });
  await all.focus();
  const lastLoaded = page.waitForResponse((response) => mailboxResponse(response, 'promotions'));
  await all.press('End');
  await lastLoaded;
  await expect(last).toBeFocused();
  await expectCategory(page, '营销推广', 'promotions');
  await last.press('Home');
  await expect(all).toBeFocused();
  await expectCategory(page, '全部', 'all');
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('loads categories from the server and preserves deep links, history, pagination, and reset', async ({ page, consoleErrors }) => {
  test.setTimeout(75_000);
  await login(page);
  await setCategory(page, ['e2e-bulk-01'], 'promotions');
  await setCategory(page, ['e2e-bulk-02'], 'security');
  try {
    await page.goto('/?folder=inbox');
    await clickCategory(page, '营销推广', 'promotions');
    await expect(row(page, 'E2E Bulk 01')).toBeVisible();
    await expect(row(page, 'E2E Bulk 02')).toHaveCount(0);
    await clickCategory(page, '账号安全', 'security');
    await expect(row(page, 'E2E Bulk 02')).toBeVisible();
    await page.goBack();
    await expectCategory(page, '营销推广', 'promotions');
    await expect(row(page, 'E2E Bulk 01')).toBeVisible();
    await expect(row(page, 'E2E Bulk 02')).toHaveCount(0);
    await page.goForward();
    await expectCategory(page, '账号安全', 'security');
    await expect(row(page, 'E2E Bulk 02')).toBeVisible();
    await page.reload();
    await expectCategory(page, '账号安全', 'security');
    await expect(row(page, 'E2E Bulk 02')).toBeVisible();

    await page.goto('/?folder=inbox&category=primary');
    const nextPage = page.waitForResponse((response) => mailboxResponse(response, 'primary', true));
    await page.getByRole('button', { name: '下一页', exact: true }).click();
    const response = await nextPage;
    const payload = await response.json() as { data: { page: { messages: Message[] } } };
    expect(payload.data.page.messages.every((message) => message.inboxCategory === 'primary')).toBe(true);
    await expect(row(page, 'E2E Bulk 45')).toBeVisible();
    await expect(row(page, 'E2E Bulk 01')).toHaveCount(0);
    await clickCategory(page, '营销推广', 'promotions');
    await expect(row(page, 'E2E Bulk 01')).toBeVisible();
    await expect(row(page, 'E2E Bulk 45')).toHaveCount(0);

    await openFolder(page, '已发送');
    await expect(page).not.toHaveURL(/category=/u);
    await expect(page.getByRole('tablist', { name: '收件箱分类' })).toHaveCount(0);
    await expect(categoryPicker(page)).toHaveCount(0);
    await page.goto(`/?folder=inbox&category=promotions&q=NoSuchCategoryFixture&identity=address%3A${supportAddressId}`);
    await expect(page.getByRole('heading', { name: '没有匹配的邮件' })).toBeVisible();
    const reset = page.waitForResponse((response) => mailboxResponse(response, 'all', false)
      && !new URL(response.url()).searchParams.has('q')
      && new URL(response.url()).searchParams.get('identity') === `address:${supportAddressId}`);
    await page.getByRole('button', { name: '清除搜索和筛选', exact: true }).click();
    await reset;
    await expect(page).not.toHaveURL(/category=|q=|message=/u);
    await expectCategory(page, '全部', 'all');
    const scope = page.getByLabel('按邮件身份筛选');
    await expect(scope).toHaveValue(`address:${supportAddressId}`);
    expect(new URL(page.url()).searchParams.get('identity')).toBe(`address:${supportAddressId}`);
    await expect(row(page, 'E2E Inbox Welcome')).toHaveCount(0);
    await scope.selectOption('');
    await expect(page).not.toHaveURL(/category=|q=|identity=|message=/u);
    await expect(row(page, 'E2E Inbox Welcome')).toBeVisible();
    await expect(page.getByRole('region', { name: '邮件详情' })).toBeHidden();
  } finally {
    await setCategory(page, ['e2e-bulk-01', 'e2e-bulk-02'], null);
  }
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('persists a manual category for only the selected message without changing its identity', async ({ page, consoleErrors }) => {
  await login(page);
  const before = (await readMessages(page)).find((message) => message.id === 'e2e-inbox-message')!;
  await page.getByLabel('选择E2E Inbox Welcome').check();
  const changed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workspace/mailbox/categories'
    && response.request().method() === 'PATCH' && response.ok());
  await page.getByRole('button', { name: '更改收件分类' }).click();
  await page.getByRole('menuitem', { name: '服务通知', exact: true }).click();
  try {
    const response = await changed;
    expect(response.request().postDataJSON()).toMatchObject({ ids: ['e2e-inbox-message'], category: 'updates' });
    await clickCategory(page, '服务通知', 'updates');
    await expect(row(page, 'E2E Inbox Welcome')).toBeVisible();
    await page.reload();
    await expect(row(page, 'E2E Inbox Welcome')).toBeVisible();
    const persisted = await readMessages(page, 'updates');
    expect(persisted.map((message) => message.id)).toEqual(['e2e-inbox-message']);
    expect(persisted[0]).toMatchObject({
      inboxCategory: 'updates', inboxCategoryOverride: 'updates',
      fromEmail: before.fromEmail, recipientAddressId: before.recipientAddressId
    });
    await clickCategory(page, '主要往来', 'primary');
    await expect(row(page, 'E2E Inbox Welcome')).toHaveCount(0);
    await expect(row(page, 'E2E HTML Safety')).toBeVisible();
  } finally {
    await setCategory(page, ['e2e-inbox-message'], null);
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('remembers optional split reading and can return to the full-width list', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The optional simultaneous preview is desktop-only.');
  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  await expect(page.locator('.mail-splitter')).toBeVisible();
  await row(page, 'E2E Inbox Welcome').getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
  await expect(page.locator('.mail-list-panel')).toBeVisible();
  await expect(page.getByRole('region', { name: '邮件详情' }).getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator('.mail-list-panel')).toBeVisible();
  await expect(page.locator('.mail-splitter')).toBeVisible();
  await page.getByRole('button', { name: '关闭分栏预览', exact: true }).click();
  const back = page.getByRole('button', { name: '返回邮件列表' });
  if (await back.isVisible()) await back.click();
  await expect(page.locator('.mail-list-panel')).toBeVisible();
  await expect(page.locator('.mail-splitter')).toBeHidden();
  await page.reload();
  await expect(page.getByRole('button', { name: '显示分栏预览', exact: true })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('opens the split reader at a fractional desktop viewport', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The zoomed split preview uses desktop Chromium.');
  await page.setViewportSize({ width: 1800, height: 900 });
  await login(page);
  const [first] = await readMessages(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();

  // A zoomed same-origin frame gives Chromium a fractional layout viewport.
  await page.route('**/e2e-fractional-viewport', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><iframe title="Fractional viewport" src="/?folder=inbox" style="width:880px;height:480px;zoom:1.75;border:0"></iframe>'
  }));
  await page.route('**/?folder=inbox', async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    // Permit embedding only in this isolated browser fixture.
    headers['x-frame-options'] = 'SAMEORIGIN';
    if (headers['content-security-policy']) {
      headers['content-security-policy'] = headers['content-security-policy'].replace(/(?:^|;\s*)frame-ancestors [^;]+/u, '');
    }
    await route.fulfill({ response, headers });
  });
  await page.goto('/e2e-fractional-viewport');
  const frame = page.frameLocator('iframe[title="Fractional viewport"]');
  const detail = frame.getByRole('region', { name: '邮件详情' });
  await expect(frame.getByRole('main', { name: '邮件工作区' })).toBeVisible();
  await expect(detail).toBeHidden();

  const iframe = page.locator('iframe[title="Fractional viewport"]');
  const resize = (width: string) => iframe.evaluate((node, width) => {
    (node as HTMLIFrameElement).style.width = width;
  }, width);
  await resize('900.57px');
  await expect.poll(() => iframe.evaluate((node) => {
    const view = (node as HTMLIFrameElement).contentWindow!;
    return [view.innerWidth, view.matchMedia('not all and (max-width: 900px)').matches, view.matchMedia('(min-width: 901px)').matches];
  })).toEqual([900, true, false]);
  await expect(frame.locator('.mail-splitter')).toBeVisible();
  const heading = detail.getByRole('heading', { name: first.subject, exact: true });
  await expect(heading).toBeVisible();
  await expect(frame.getByRole('searchbox')).toBeVisible();
  await expect(frame.getByRole('button', { name: '关闭分栏预览', exact: true })).toBeVisible();

  await iframe.evaluate((node) => {
    const document = (node as HTMLIFrameElement).contentDocument!;
    const style = document.createElement('style');
    // Isolate scroll retention from Chromium's scroll anchoring during resize.
    style.textContent = '.message-content{min-height:1500px}.fm-detail-shell,.fm-detail-scroll{overflow-anchor:none}';
    document.head.append(style);
  });
  // At short heights the header scrolls with the message. Exercise both
  // scrollports and retain the same offset across the fractional breakpoint.
  for (const [height, selector] of [[480, '.fm-detail-shell'], [520, '.fm-detail-scroll']] as const) {
    await iframe.evaluate((node, height) => { node.style.height = height + 'px'; }, height);
    const scroller = detail.locator(selector);
    await expect(scroller).toHaveCSS('overflow-y', 'auto');
    await scroller.evaluate((node) => { node.scrollTop = 420; });
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBe(420);
    await resize('880px');
    await expect(detail).toBeHidden();
    // Let the media query change reach the app before expanding the frame again.
    await iframe.evaluate(() => new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await resize('900.57px');
    await expect(heading).toBeVisible();
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBe(420);
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('opens a draft directly with its saved sender and supports row trash with undo', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  const subject = `E2E Direct Draft ${testInfo.project.name} ${Date.now()}`;
  const { id: draftId } = await seedSupportDraft(page, subject, 'Saved support identity survives direct draft editing.');
  try {
    await openFolder(page, '草稿箱');
    const draft = row(page, subject);
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: new RegExp(subject, 'u') }).first().click();
    const editor = page.getByRole('dialog', { name: '编辑草稿' });
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel('发件地址')).toHaveValue(supportAddressId);
    await expect(editor.getByRole('textbox', { name: '正文', exact: true })).toHaveValue('Saved support identity survives direct draft editing.');
    await expect(page).not.toHaveURL(/message=/u);
    await editor.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(editor).toBeHidden();
    await draft.getByRole('button', { name: '移入垃圾箱', exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(editor).toBeHidden();
    await page.getByRole('status').filter({ hasText: '已移入垃圾箱' }).getByRole('button', { name: '撤销' }).click();
    await expect(draft).toBeVisible();
    await page.reload();
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: new RegExp(subject, 'u') }).first().click();
    await expect(editor.getByLabel('发件地址')).toHaveValue(supportAddressId);
    await assertNoHorizontalOverflow(page);
    await editor.getByRole('button', { name: '关闭', exact: true }).click();
  } finally {
    // Remove only the synthetic fixture created above, leaving seeded draft counts unchanged.
    await mutateLocal(page, `/api/workspace/messages/${encodeURIComponent(draftId)}`, 'DELETE');
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps reply, reply-all, and forward tied to the selected delivery identity', async ({ page, consoleErrors }) => {
  await login(page);
  let sendRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/send') sendRequests += 1;
  });
  const savedDrafts: Array<Promise<string>> = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/workspace/drafts' && response.request().method() === 'POST' && response.ok()) {
      savedDrafts.push(response.json().then((payload) => payload.data.message.id as string));
    }
  });
  await row(page, 'E2E HTML Safety').getByRole('button', { name: /E2E HTML Safety/u }).first().click();
  const detail = page.getByRole('region', { name: '邮件详情' });
  if (page.viewportSize()!.width >= 640) {
    const replies = detail.locator('.message-reply-actions');
    await expect(replies).toBeVisible();
    const [replyBounds, headerBounds] = await Promise.all([replies.boundingBox(), detail.locator('.message-detail-header').boundingBox()]);
    expect(replyBounds!.y).toBeGreaterThanOrEqual(headerBounds!.y + headerBounds!.height);
  }
  try {
    for (const [action, title] of [['回复', '回复邮件'], ['回复全部', '回复邮件'], ['转发', '转发邮件']] as const) {
      await detail.getByRole('button', { name: action, exact: true }).click();
      const editor = page.getByRole('dialog', { name: title });
      await expect(editor).toBeVisible();
      await expect(editor.getByLabel('发件地址')).toHaveValue(primaryAddressId);
      if (action === '回复全部') {
        await expect(editor.getByRole('button', { name: '移除抄送 observer@flaremail.test' })).toBeVisible();
        await expect(editor.getByRole('button', { name: '移除抄送 team@flaremail.test' })).toBeVisible();
      }
      await editor.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(editor).toBeHidden();
    }
    expect(sendRequests).toBe(0);
  } finally {
    for (const id of new Set(await Promise.all(savedDrafts))) {
      await mutateLocal(page, `/api/workspace/messages/${encodeURIComponent(id)}`, 'DELETE');
    }
  }
  await assertNoConsoleErrors(consoleErrors);
});


test('keeps row read, star, archive, trash and undo actions in the list and preserves identity', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Desktop hover reveals the Gmail-style row actions.');
  await login(page);
  const id = 'e2e-bulk-03';
  const before = (await readMessages(page)).find((message) => message.id === id)!;
  const target = row(page, 'E2E Bulk 03');
  try {
    await target.hover();
    await target.getByRole('button', { name: before.read ? '标为未读' : '标为已读', exact: true }).click();
    await expect(target.getByRole('button', { name: before.read ? '标为已读' : '标为未读', exact: true })).toBeVisible();
    await expect(page).not.toHaveURL(/message=/u);
    await expect(page.getByRole('region', { name: '邮件详情' })).toBeHidden();
    await target.getByRole('button', { name: before.starred ? '取消星标' : '加星', exact: true }).click();
    await expect(target.getByRole('button', { name: before.starred ? '加星' : '取消星标', exact: true })).toHaveAttribute('aria-pressed', before.starred ? 'false' : 'true');
    await target.hover();
    let releaseRefresh = () => {};
    let refreshHeld = false;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const mailboxUrl = '**/api/workspace/mailbox?**';
    await page.route(mailboxUrl, async (route) => {
      refreshHeld = true;
      await refreshGate;
      await route.continue();
    });
    try {
      await page.evaluate((messageId) => {
        const channel = new BroadcastChannel('flaremail-workspace-v1');
        channel.addEventListener('message', ({ data }) => {
          if (data.type !== 'mailbox-refresh' || data.id !== messageId) return;
          document.body.dataset.archiveNotice = messageId;
          channel.close();
        });
      }, id);
      await target.getByRole('button', { name: '归档', exact: true }).press('Enter');
      await expect.poll(() => refreshHeld).toBe(true);
      await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toBeVisible();
      await expect(page.locator('body')).toHaveAttribute('data-archive-notice', id);
      await expect(target).toBeVisible();
    } finally {
      releaseRefresh();
      await page.unroute(mailboxUrl);
    }
    await expect(target).toHaveCount(0);
    await expect(page).not.toHaveURL(/message=/u);
    await openFolder(page, '归档');
    await expect(target).toBeVisible();
    await target.hover();
    await target.getByRole('button', { name: '移入垃圾箱', exact: true }).click();
    await expect(target).toHaveCount(0);
    await expect(page.locator('.mail-list-panel')).toBeVisible();
    await expect(page.getByRole('region', { name: '邮件详情' })).toBeHidden();
    await page.getByRole('status').filter({ hasText: '已移入垃圾箱' }).getByRole('button', { name: '撤销' }).click();
    await expect(target).toBeVisible();
    await expect(page).toHaveURL(/folder=archive/u);
    await target.hover();
    await target.getByRole('button', { name: '移回收件箱', exact: true }).click();
    await expect(target).toHaveCount(0);
    await openFolder(page, '收件箱');
    await expect(target).toBeVisible();
    const after = (await readMessages(page)).find((message) => message.id === id)!;
    expect(after).toMatchObject({ fromEmail: before.fromEmail, recipientAddressId: before.recipientAddressId });
    await expect(page.getByRole('region', { name: '邮件详情' })).toBeHidden();
  } finally {
    // Recover only our seeded target if an assertion failed before Undo.
    const trashResponse = await page.request.get('/api/workspace/trash?limit=500');
    expect(trashResponse.ok()).toBe(true);
    const trash = await trashResponse.json() as { data: { items: Array<{ id: string }> } };
    if (trash.data.items.some((item) => item.id === id)) {
      await mutateLocal(page, `/api/workspace/trash/${id}`, 'POST');
    }
    const archived = await page.request.get('/api/workspace/mailbox?folder=archive&limit=100');
    const payload = await archived.json() as { data: { page: { messages: Message[] } } };
    if (payload.data.page.messages.some((message) => message.id === id)) {
      await mutateLocal(page, '/api/workspace/mailbox/mutate', 'POST', {
        action: 'unarchive', ids: [id], threadKeys: [],
        scope: { section: 'archive', identityFilter: null, threadScope: 'selected' }
      });
    }
    await mutateLocal(page, `/api/workspace/messages/${id}/flags`, 'PATCH', { read: before.read, starred: before.starred });
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('keeps an Inbox row when another tab has already reversed a delayed archive', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'This scenario uses the desktop row actions.');
  await login(page);
  const id = 'e2e-bulk-03';
  const target = row(page, 'E2E Bulk 03');
  let letArchiveRespond = () => {};
  const responseGate = new Promise<void>((resolve) => { letArchiveRespond = resolve; });
  let markArchiveSaved = () => {};
  const archiveSaved = new Promise<void>((resolve) => { markArchiveSaved = resolve; });
  await page.route('**/api/workspace/mailbox/mutate', async (route) => {
    const response = await route.fetch();
    if (route.request().postDataJSON().action === 'archive') {
      markArchiveSaved();
      await responseGate;
    }
    await route.fulfill({ response });
  });

  try {
    await target.hover();
    await target.getByRole('button', { name: '归档', exact: true }).press('Enter');
    await archiveSaved;
    await mutateLocal(page, '/api/workspace/mailbox/mutate', 'POST', {
      action: 'unarchive', ids: [id], threadKeys: [],
      scope: { section: 'archive', identityFilter: null, threadScope: 'selected' }
    });
    const synced = page.waitForResponse((response) => mailboxResponse(response, 'all'));
    await page.evaluate((id) => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh', id });
      channel.close();
    }, id);
    await (await synced).finished();

    await page.route('**/api/workspace/mailbox?**', (route) => route.abort());
    letArchiveRespond();
    await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toBeVisible();
    await expect(target).toBeVisible();
  } finally {
    letArchiveRespond();
    await page.unrouteAll({ behavior: 'wait' });
    const archived = await page.request.get('/api/workspace/mailbox?folder=archive&limit=100');
    const payload = await archived.json() as { data: { page: { messages: Message[] } } };
    if (payload.data.page.messages.some((message) => message.id === id)) {
      await mutateLocal(page, '/api/workspace/mailbox/mutate', 'POST', {
        action: 'unarchive', ids: [id], threadKeys: [],
        scope: { section: 'archive', identityFilter: null, threadScope: 'selected' }
      });
    }
  }
});

test('revalidates Inbox after an archive finishes in Settings following a cross-tab refresh', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'This scenario uses the desktop row actions.');
  await login(page);
  const id = 'e2e-bulk-04';
  const target = row(page, 'E2E Bulk 04');
  const archive = await holdArchiveRequest(page);

  try {
    const requested = page.waitForRequest((request) => request.url().endsWith('/api/workspace/mailbox/mutate'));
    await target.hover();
    await target.getByRole('button', { name: '归档', exact: true }).press('Enter');
    await requested;

    const refreshed = page.waitForResponse((response) => mailboxResponse(response, 'all'));
    await page.evaluate(() => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh' });
      channel.close();
    });
    await (await refreshed).finished();
    await expect(target).toBeVisible();
    await selectSettings(page);
    await expect(page.locator('.settings-main [role="tabpanel"]')).toBeVisible();

    archive.release();
    await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toBeVisible();
    await openFolder(page, '收件箱');
    await expect(target).toHaveCount(0);
  } finally {
    await archive.finish();
    await restoreArchivedFixture(page, id);
  }
});

for (const { from, settledStatus } of [
  { from: 'Inbox', settledStatus: 200 },
  { from: 'deep link', settledStatus: 200 },
  { from: 'deep link', settledStatus: 404 },
  { from: 'bulk toolbar', settledStatus: 200 },
  { from: 'bulk toolbar', settledStatus: 404 }
]) {
  test(`refreshes a recovered ${from} when a pending archive returns ${settledStatus}`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'This scenario uses the desktop row and reader actions.');
    await login(page);
    const deepLink = from === 'deep link';
    const bulk = from === 'bulk toolbar';
    const id = deepLink ? 'e2e-bulk-44' : 'e2e-bulk-12';
    const subject = deepLink ? 'E2E Bulk 44' : 'E2E Bulk 12';
    const target = deepLink ? page.getByRole('region', { name: '邮件详情' }) : row(page, subject);
    if (deepLink) await page.goto('/?folder=inbox&message=' + id);
    if (bulk) await target.getByRole('checkbox').check();
    const archive = await holdArchiveRequest(page);
    const recover = page.getByRole('button', { name: '检查登录状态' });
    const archiveAction = (bulk ? page.getByLabel('批量邮件操作') : target).getByRole('button', { name: '归档', exact: true });
    try {
      const requested = page.waitForRequest(archiveMutationPath);
      if (!deepLink && !bulk) await target.hover();
      await archiveAction.press('Enter');
      await requested;

      await page.evaluate(() => window.dispatchEvent(new CustomEvent('flaremail:auth-expired', { detail: { source: 'other-tab' } })));
      await expect(recover).toBeVisible();
      const recovered = page.waitForResponse((response) => mailboxResponse(response, 'all'));
      await recover.click();
      await (await recovered).finished();
      await expect(recover).toBeHidden();
      await expect(target).toBeVisible();
      if (deepLink) await expect(archiveAction).toBeVisible();
      if (settledStatus === 404) {
        const movedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
          headers: { origin: new URL(page.url()).origin },
          data: {
            action: 'archive', ids: [id], threadKeys: [],
            scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
          }
        });
        expect(movedElsewhere.ok()).toBe(true);
      }

      const settled = page.waitForResponse(archiveMutationPath);
      archive.release();
      expect((await settled).status()).toBe(settledStatus);
      if (deepLink) await expect(target.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
      else await expect(target).toHaveCount(0);
      await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toHaveCount(0);
      await expect(page.getByText(/所选邮件不存在或不属于声明的邮件范围|批量更新邮件失败/u)).toHaveCount(0);
    } finally {
      await archive.finish();
      await restoreArchivedFixture(page, id);
    }
  });
}

for (const from of ['deep link', 'bulk toolbar', 'bulk toolbar on page two', 'bulk toolbar on page two during a flag response', 'bulk toolbar on page two in split view']) {
  test(`refreshes the ${from} when an archive conflicts with another device`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'This scenario covers desktop archive controls.');
    await login(page);
    const reader = from === 'deep link';
    const secondPage = from.startsWith('bulk toolbar on page two');
    const settleReadDuringRecovery = from.endsWith('during a flag response');
    const emptySplitReader = from.endsWith('in split view');
    const id = reader || secondPage ? 'e2e-bulk-44' : 'e2e-bulk-14';
    const target = row(page, secondPage ? 'E2E Bulk 44' : 'E2E Bulk 14');
    const validSelection = row(page, 'E2E Bulk 45').getByRole('checkbox');
    const detail = page.getByRole('region', { name: '邮件详情' });
    const toolbar = page.getByLabel('批量邮件操作');
    if (reader) await page.goto('/?folder=inbox&message=' + id);
    else {
      if (emptySplitReader) {
        await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
        await expect(page.getByRole('button', { name: '关闭分栏预览', exact: true })).toBeVisible();
      }
      if (secondPage) {
        await page.getByRole('button', { name: '下一页', exact: true }).click();
        await validSelection.check();
      }
      await target.getByRole('checkbox').check();
    }
    const archive = (reader ? detail : toolbar).getByRole('button', { name: '归档', exact: true });
    await expect(archive).toBeVisible();
    const recoveryRequests: string[] = [];
    const flagWrites: string[] = [];
    const readPath = '/api/workspace/messages/e2e-bulk-45/flags';
    const badge = page.locator('#fm-main-sidebar').getByRole('button', { name: /^收件箱(?:\s|$)/u }).locator('.count');
    let finishRead = () => {};
    const holdRead = new Promise<void>((resolve) => { finishRead = resolve; });
    let finishCursor = () => {};
    let signalCursor = () => {};
    const holdCursor = new Promise<void>((resolve) => { finishCursor = resolve; });
    const cursorStarted = new Promise<void>((resolve) => { signalCursor = resolve; });
    let optimisticUnread = '';
    const watchRecovery = (request: { url(): string; method(): string }) => {
      const { pathname } = new URL(request.url());
      if (request.method() === 'PATCH' && pathname.endsWith('/flags')) flagWrites.push(pathname);
      if (pathname === '/api/workspace/mailbox' || pathname === '/api/workspace/mailbox/metrics') {
        recoveryRequests.push(pathname);
      }
    };
    try {
      if (emptySplitReader) {
        await expect(detail.getByText('选择一封邮件开始阅读', { exact: true })).toBeVisible();
        expect((await readMessages(page)).find(({ id }) => id === 'e2e-bulk-45')?.read).toBe(false);
      }
      if (secondPage && !emptySplitReader) {
        await page.route('**' + readPath, async (route) => {
          await holdRead;
          if (settleReadDuringRecovery) await route.continue().catch(() => {});
          else await route.abort().catch(() => {});
        });
        optimisticUnread = String(Number(await badge.textContent()) - 1);
        const readStarted = page.waitForRequest((request) => new URL(request.url()).pathname === readPath);
        const selectedRow = row(page, 'E2E Bulk 45');
        await selectedRow.hover();
        await selectedRow.getByRole('button', { name: '标为已读', exact: true }).click();
        await readStarted;
        await expect(badge).toHaveText(optimisticUnread);
      }
      if (settleReadDuringRecovery) {
        let held = false;
        await page.route('**/api/workspace/mailbox?**', async (route) => {
          if (!held && new URL(route.request().url()).searchParams.has('cursor')) {
            held = true;
            signalCursor();
            await holdCursor;
          }
          await route.continue().catch(() => {});
        });
      }
      const movedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
        headers: { origin: new URL(page.url()).origin },
        data: {
          action: 'archive', ids: [id], threadKeys: [],
          scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
        }
      });
      expect(movedElsewhere.ok()).toBe(true);
      const conflict = page.waitForResponse((response) =>
        response.url().endsWith('/api/workspace/mailbox/mutate') && response.status() === 404);
      if (secondPage) page.on('request', watchRecovery);
      await archive.press('Enter');
      await conflict;
      if (settleReadDuringRecovery) {
        await cursorStarted;
        const readFinished = page.waitForResponse((response) => new URL(response.url()).pathname === readPath && response.ok());
        finishRead();
        await readFinished;
      }
      if (reader) await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
      else {
        await expect(target).toHaveCount(0);
        if (secondPage) {
          await expect(validSelection).toBeChecked();
          await expect(toolbar).toContainText('已选 1 封');
          await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeEnabled();
          await expect(archive).toBeEnabled();
          if (emptySplitReader) {
            await expect(detail.getByText('选择一封邮件开始阅读', { exact: true })).toBeVisible();
            expect((await readMessages(page)).find(({ id }) => id === 'e2e-bulk-45')?.read).toBe(false);
            expect(flagWrites).toEqual([]);
          } else await expect(badge).toHaveText(optimisticUnread);
          expect(recoveryRequests).toEqual(Array(settleReadDuringRecovery ? 4 : 2).fill('/api/workspace/mailbox'));
          if (emptySplitReader) {
            await page.clock.install();
            await page.clock.pauseAt(new Date(Date.now() + 1_000));
            await page.locator('#mail-search-desktop').fill('subject:"E2E Bulk 18"');
            await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeDisabled();
            await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
            await page.clock.resume();
            await expect(detail.getByRole('heading', { name: 'E2E Bulk 18', exact: true })).toBeVisible();
          }
        } else {
          await expect(toolbar).not.toContainText('已选 1 封');
        }
      }
      await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toHaveCount(0);
    } finally {
      page.off('request', watchRecovery);
      finishRead();
      finishCursor();
      if (secondPage) await page.unrouteAll({ behavior: 'wait' });
      await restoreArchivedFixture(page, id);
      if (settleReadDuringRecovery) await mutateLocal(page, readPath, 'PATCH', { read: false });
    }
  });
}

for (const { openFrom, target, updated } of [
  { openFrom: 'deep link', target: '44', updated: '08' },
  { openFrom: 'deep link', target: '44', updated: '44' },
  { openFrom: 'current page', target: '16', updated: '16' }
]) {
  test(`closes a list reader after confirmed archive from ${openFrom} and a cross-tab update to bulk ${updated}`, async ({ page }, testInfo) => {
    test.skip(!['desktop', 'mobile'].includes(testInfo.project.name), 'This scenario covers desktop and phone readers.');
    await login(page);
    const id = 'e2e-bulk-' + target;
    const subject = 'E2E Bulk ' + target;
    if (openFrom === 'deep link') await page.goto('/?folder=inbox&message=' + id);
    else await row(page, subject).getByRole('button', { name: new RegExp(subject, 'u') }).first().click();
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: subject, exact: true })).toBeVisible();
    const archive = await holdArchiveRequest(page);

    try {
      const mutation = page.waitForRequest(archiveMutationPath);
      await detail.getByRole('button', { name: '归档', exact: true }).click();
      await mutation;
      const refreshed = page.waitForResponse((response) => mailboxResponse(response, 'all'));
      await page.evaluate((id) => {
        const channel = new BroadcastChannel('flaremail-workspace-v1');
        channel.postMessage({ type: 'message-updated', id });
        channel.close();
      }, 'e2e-bulk-' + updated);
      await (await refreshed).finished();

      archive.release();
      await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toBeVisible();
      await expect(detail).toBeHidden();
      await expect(page).not.toHaveURL(/message=/u);
    } finally {
      await archive.finish();
      await restoreArchivedFixture(page, id);
    }
  });
}

test('keeps a mobile reader open and manually unread on an archive conflict', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'This scenario covers the phone reader.');
  await login(page);
  const message = (await readMessages(page)).find(({ id }) => id === 'e2e-bulk-16')!;
  const rowLocator = row(page, message.subject);
  const detail = page.getByRole('region', { name: '邮件详情' });
  const flagsPath = '/api/workspace/messages/' + encodeURIComponent(message.id) + '/flags';
  const metadata = '**/api/workspace/messages/' + encodeURIComponent(message.id);
  let releaseMetadata = () => {};
  const holdMetadata = new Promise<void>((resolve) => { releaseMetadata = resolve; });
  await rowLocator.getByRole('button', { name: new RegExp(message.subject, 'u') }).first().click();
  await expect(detail.getByRole('heading', { name: message.subject, exact: true })).toBeVisible();
  try {
    const unread = page.waitForResponse((response) => new URL(response.url()).pathname === flagsPath && response.ok());
    await detail.getByRole('button', { name: '标为未读', exact: true }).click();
    await unread;
    const currentPage = page.waitForResponse((response) => mailboxResponse(response, 'all'));
    await page.evaluate(() => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh' });
      channel.close();
    });
    await (await currentPage).finished();
    await expect(detail.getByRole('button', { name: '标为已读', exact: true })).toBeVisible();

    const movedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
      headers: { origin: new URL(page.url()).origin },
      data: {
        action: 'archive', ids: [message.id], threadKeys: [],
        scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
      }
    });
    expect(movedElsewhere.ok()).toBe(true);
    await page.route(metadata, async (route) => {
      await holdMetadata;
      await route.continue().catch(() => {});
    });
    const metadataStarted = page.waitForRequest(metadata);
    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate') && response.status() === 404);
    await detail.getByRole('button', { name: '归档', exact: true }).click();
    await conflict;
    await metadataStarted;
    await expect(detail.getByRole('heading', { name: message.subject, exact: true })).toBeVisible();
    releaseMetadata();
    await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
    const archived = await page.request.get('/api/workspace/mailbox?folder=archive&limit=100');
    const payload = await archived.json() as { data: { page: { messages: Message[] } } };
    expect(payload.data.page.messages.find(({ id }) => id === message.id)?.read).toBe(false);
  } finally {
    releaseMetadata();
    await page.unroute(metadata);
    await restoreArchivedFixture(page, message.id);
    await mutateLocal(page, flagsPath, 'PATCH', { read: message.read });
  }
});

test('keeps a split reader on a sent message when Starred changes during archive', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The simultaneous preview is desktop-only.');
  await login(page);
  const sentResponse = await page.request.get('/api/workspace/mailbox?folder=sent&limit=40');
  const sent = (await sentResponse.json() as { data: { page: { messages: Message[] } } }).data.page.messages[0];
  const inbox = await readMessages(page);
  const target = inbox.find(({ id }) => id === 'e2e-bulk-44')!;
  const replacement = inbox.find(({ id }) => id === 'e2e-bulk-14')!;
  const flagsPath = (message: Message) => '/api/workspace/messages/' + encodeURIComponent(message.id) + '/flags';
  try {
    await mutateLocal(page, flagsPath(sent), 'PATCH', { starred: true });
    await mutateLocal(page, flagsPath(target), 'PATCH', { starred: true });
    await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
    await openFolder(page, '星标邮件');
    const detail = page.getByRole('region', { name: '邮件详情' });
    await row(page, sent.subject).getByRole('button', { name: new RegExp(sent.subject, 'u') }).first().click();
    await expect(detail.getByRole('heading', { name: sent.subject, exact: true })).toBeVisible();
    await row(page, target.subject).getByRole('checkbox').check();

    await mutateLocal(page, flagsPath(sent), 'PATCH', { starred: false });
    await mutateLocal(page, flagsPath(target), 'PATCH', { starred: false });
    await mutateLocal(page, flagsPath(replacement), 'PATCH', { starred: true, read: false });
    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate') && response.status() === 404);
    await page.getByLabel('批量邮件操作').getByRole('button', { name: '归档', exact: true }).press('Enter');
    await conflict;
    await expect(row(page, replacement.subject)).toBeVisible();
    await expect(detail.getByRole('heading', { name: sent.subject, exact: true })).toBeVisible();
    expect((await readMessages(page)).find(({ id }) => id === replacement.id)?.read).toBe(false);
  } finally {
    for (const item of [sent, target, replacement]) {
      await mutateLocal(page, flagsPath(item), 'PATCH', { starred: item.starred, read: item.read });
    }
  }
});

test('keeps a split reader on the original message when its archive conflicts', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The simultaneous preview is desktop-only.');
  await login(page);
  const [first, next] = await readMessages(page);
  const nextFlags = `/api/workspace/messages/${encodeURIComponent(next.id)}/flags`;
  const readerMetadata = '**/api/workspace/messages/' + encodeURIComponent(first.id);
  const mailboxList = '**/api/workspace/mailbox?**';
  let releaseList = () => {};
  const holdList = new Promise<void>((resolve) => { releaseList = resolve; });
  let releaseMetadata = () => {};
  const holdMetadata = new Promise<void>((resolve) => { releaseMetadata = resolve; });
  try {
    await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
    await page.goto('/?folder=inbox');
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: first.subject, exact: true })).toBeVisible();
    await mutateLocal(page, nextFlags, 'PATCH', { read: false });
    await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '邮件列表已刷新。' })).toBeVisible();
    await expect(detail.getByRole('heading', { name: first.subject, exact: true })).toBeVisible();
    expect((await readMessages(page)).find((message) => message.id === next.id)?.read).toBe(false);

    const movedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
      headers: { origin: new URL(page.url()).origin },
      data: {
        action: 'archive', ids: [first.id], threadKeys: [],
        scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
      }
    });
    expect(movedElsewhere.ok()).toBe(true);
    await page.route(mailboxList, async (route) => {
      await holdList;
      await route.continue().catch(() => {});
    });
    await page.route(readerMetadata, async (route) => {
      await holdMetadata;
      await route.continue().catch(() => {});
    });
    const metadataStarted = page.waitForRequest(readerMetadata);
    const listStarted = page.waitForRequest(mailboxList);
    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate') && response.status() === 404);
    const archive = detail.getByRole('button', { name: '归档', exact: true });
    await archive.click();
    await conflict;
    await listStarted;
    await expect(page.getByRole('status').filter({ hasText: '正在更新邮件…' })).toBeVisible();
    await expect(page.locator('#mail-search-desktop')).toBeEnabled();
    await expect(archive).toBeEnabled();
    releaseList();
    await metadataStarted;
    await expect(row(page, first.subject)).toHaveCount(0);
    await expect(detail.getByRole('heading', { name: first.subject, exact: true })).toBeVisible();
    await expect(archive).toBeEnabled();
    releaseMetadata();
    await expect(detail.getByRole('button', { name: '移回收件箱', exact: true })).toBeVisible();
    expect((await readMessages(page)).find((message) => message.id === next.id)?.read).toBe(false);
  } finally {
    releaseList();
    releaseMetadata();
    await page.unroute(mailboxList);
    await page.unroute(readerMetadata);
    await restoreArchivedFixture(page, first.id);
    await mutateLocal(page, nextFlags, 'PATCH', { read: next.read });
    await mutateLocal(page, `/api/workspace/messages/${encodeURIComponent(first.id)}/flags`, 'PATCH', { read: first.read });
  }
});

test('revalidates a cached inbox after an archive completes during an incomplete search', async ({ page, consoleErrors }, info) => {
  test.skip(info.project.name !== 'desktop', 'Uses the desktop row archive action.');
  await login(page);
  const target = row(page, 'E2E Bulk 04');
  const archive = await holdArchiveRequest(page);
  const search = page.getByRole('searchbox', { name: '搜索邮件' });
  const invalidRequests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/workspace/mailbox' && url.searchParams.get('q') === 'subject:') invalidRequests.push(url.pathname);
  });
  try {
    const requested = page.waitForRequest(archiveMutationPath);
    await target.hover();
    await target.getByRole('button', { name: '归档', exact: true }).press('Enter');
    await requested;
    await search.fill('subject:');
    await expect(search).toHaveAttribute('aria-invalid', 'true');
    archive.release();
    await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toBeVisible();
    await expect(target).toHaveCount(0);
    const fresh = page.waitForResponse(response => mailboxResponse(response, 'all', false) &&
      !new URL(response.url()).searchParams.has('q'));
    await search.press('Escape');
    await (await fresh).finished();
    await expect(search).toHaveValue('');
    await expect(row(page, 'E2E Bulk 05')).toBeVisible();
    await expect(target).toHaveCount(0);
    expect(invalidRequests).toEqual([]);
    await assertNoConsoleErrors(consoleErrors);
  } finally {
    await archive.finish();
    await restoreArchivedFixture(page, 'e2e-bulk-04');
  }
});

test('does not retain a split reader after clearing search after a late archive conflict', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The simultaneous preview is desktop-only.');
  await login(page);
  const inbox = await readMessages(page);
  const original = inbox.find(({ id }) => id === 'e2e-bulk-18')!;
  const [next] = inbox;
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  await page.goto('/?folder=inbox&q=' + encodeURIComponent('subject:"E2E Bulk 18"'));
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toBeVisible();
  const matchesSearch = (request: { url(): string }) => {
    const url = new URL(request.url());
    return url.pathname === '/api/workspace/mailbox' && url.searchParams.get('folder') === 'inbox' && !url.searchParams.has('q');
  };
  const archive = await holdArchiveRequest(page);
  let releaseSearch = () => {};
  const holdSearch = new Promise<void>((resolve) => { releaseSearch = resolve; });
  await page.route('**/api/workspace/mailbox?**', async (route) => {
    if (matchesSearch(route.request())) await holdSearch;
    await route.continue().catch(() => {});
  });

  try {
    const started = page.waitForRequest(archiveMutationPath);
    await detail.getByRole('button', { name: '归档', exact: true }).click();
    await started;
    const movedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
      headers: { origin: new URL(page.url()).origin },
      data: {
        action: 'archive', ids: [original.id], threadKeys: [],
        scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
      }
    });
    expect(movedElsewhere.ok()).toBe(true);

    const clear = page.getByRole('button', { name: '清除搜索', exact: true });
    await expect(clear).toBeEnabled();
    await Promise.all([page.waitForRequest(matchesSearch), clear.click()]);
    // Leaving a query must immediately retire its reader, even if an older
    // archive is still pending. The new scope has not returned any rows yet.
    await expect(page.getByRole('status', { name: '正在加载邮件' })).toBeVisible();
    await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toHaveCount(0);
    await expect(detail.getByRole('button', { name: '归档', exact: true })).toHaveCount(0);
    await expect(row(page, original.subject)).toHaveCount(0);
    const retrySearch = page.waitForRequest(matchesSearch);
    const conflict = page.waitForResponse((response) => response.url().endsWith('/api/workspace/mailbox/mutate') && response.status() === 404);
    archive.release();
    await conflict;
    await retrySearch;
    releaseSearch();
    await expect(row(page, next.subject)).toBeVisible();
    await expect(detail.getByRole('heading', { name: next.subject, exact: true })).toBeVisible();
    await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toHaveCount(0);
  } finally {
    releaseSearch();
    await archive.finish();
    await restoreArchivedFixture(page, original.id);
    await mutateLocal(page, `/api/workspace/messages/${encodeURIComponent(original.id)}/flags`, 'PATCH', { read: original.read });
    await mutateLocal(page, `/api/workspace/messages/${encodeURIComponent(next.id)}/flags`, 'PATCH', { read: next.read });
  }
});

test('starts a previous search at page one when a late archive conflicts', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'This scenario uses the desktop split reader.');
  await login(page);
  const [message] = await readMessages(page);
  const query = 'from:bulk@flaremail.test';
  const isSearch = (request: { url(): string }) => new URL(request.url()).searchParams.get('q') === query;
  const search = page.locator('#mail-search-desktop');
  const detail = page.getByRole('region', { name: '邮件详情' });
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  await search.fill(query);
  await expect(row(page, 'E2E Bulk 01')).toBeVisible();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeEnabled();
  await openFolder(page, '已发送');
  await openFolder(page, '收件箱');
  await expect(detail.getByRole('heading', { name: message.subject, exact: true })).toBeVisible();

  let signalConflict = () => {};
  let releaseConflict = () => {};
  const conflictReady = new Promise<void>((resolve) => { signalConflict = resolve; });
  const holdConflict = new Promise<void>((resolve) => { releaseConflict = resolve; });
  await page.route(archiveMutationPath, async (route) => {
    const response = await route.fetch();
    signalConflict();
    await holdConflict;
    await route.fulfill({ response }).catch(() => {});
  });

  try {
    const movedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
      headers: { origin: new URL(page.url()).origin },
      data: {
        action: 'archive', ids: [message.id], threadKeys: [],
        scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
      }
    });
    expect(movedElsewhere.ok()).toBe(true);
    await page.clock.install();
    await detail.getByRole('button', { name: '归档', exact: true }).click();
    await conflictReady;
    await page.clock.pauseAt(new Date(Date.now() + 1_000));
    await page.evaluate(() => history.go(-2));
    await expect(search).toHaveValue(query);

    const requestForSearch = page.waitForRequest(isSearch);
    const conflict = page.waitForResponse(archiveMutationPath);
    releaseConflict();
    expect((await conflict).status()).toBe(404);
    const request = await requestForSearch;
    expect(new URL(request.url()).searchParams.has('cursor')).toBe(false);
    await page.clock.resume();
    await expect(row(page, 'E2E Bulk 01')).toBeVisible();
    await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeDisabled();
  } finally {
    releaseConflict();
    await page.unroute(archiveMutationPath);
    await restoreArchivedFixture(page, message.id);
  }
});

test('keeps the split reader from selecting an old page while search is debounced despite a late Trash response', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The simultaneous preview is desktop-only.');
  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  const nextPage = page.getByRole('button', { name: '下一页', exact: true });
  const previousPage = page.getByRole('button', { name: '上一页', exact: true });
  const detail = page.getByRole('region', { name: '邮件详情' });
  const emptyReader = detail.getByText('选择一封邮件开始阅读', { exact: true });
  let signalTrash = () => {};
  let releaseTrash = () => {};
  const trashReady = new Promise<void>((resolve) => { signalTrash = resolve; });
  const holdTrash = new Promise<void>((resolve) => { releaseTrash = resolve; });
  const trashPattern = '**/api/workspace/trash?**';
  let signalCursor = () => {};
  let releaseCursor = () => {};
  let releaseSearch = () => {};
  const cursorReady = new Promise<void>((resolve) => { signalCursor = resolve; });
  const holdCursor = new Promise<void>((resolve) => { releaseCursor = resolve; });
  const holdSearch = new Promise<void>((resolve) => { releaseSearch = resolve; });
  const query = 'subject:"E2E Bulk 18"';
  const mailboxPattern = '**/api/workspace/mailbox?**';
  const readWrites: string[] = [];
  const watchFlags = (request: { url(): string; method(): string }) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'PATCH' && pathname.endsWith('/flags')) readWrites.push(pathname);
  };
  await page.route(trashPattern, async (route) => {
    const response = await route.fetch();
    signalTrash();
    await holdTrash;
    await route.fulfill({ response }).catch(() => {});
  });

  try {
    await openFolder(page, '垃圾箱');
    await trashReady;
    await openFolder(page, '收件箱');
    await nextPage.click();
    await previousPage.click();
    await expect(emptyReader).toBeVisible();
    const firstPageRefreshed = page.waitForResponse((response) => mailboxResponse(response, 'all'));
    await page.evaluate(() => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh' });
      channel.close();
    });
    await (await firstPageRefreshed).finished();
    await expect(page.getByRole('status').filter({ hasText: '正在更新邮件…' })).toHaveCount(0);
    await expect(emptyReader).toBeVisible();

    await page.route(mailboxPattern, async (route) => {
      const { searchParams } = new URL(route.request().url());
      if (searchParams.has('cursor')) {
        const response = await route.fetch();
        signalCursor();
        await holdCursor;
        await route.fulfill({ response }).catch(() => {});
      } else {
        if (searchParams.get('q') === query) await holdSearch;
        await route.continue().catch(() => {});
      }
    });

    await nextPage.click();
    await cursorReady;
    page.on('request', watchFlags);
    const searchStarted = page.waitForRequest((request) => new URL(request.url()).searchParams.get('q') === query);
    await page.locator('#mail-search-desktop').fill(query);
    const trashReturned = page.waitForResponse(trashPattern);
    releaseCursor();
    releaseTrash();
    await (await trashReturned).finished();
    await searchStarted;
    await expect(emptyReader).toBeVisible();
    releaseSearch();
    await expect(detail.getByRole('heading', { name: 'E2E Bulk 18', exact: true })).toBeVisible();
    expect(readWrites).toEqual([]);
  } finally {
    page.off('request', watchFlags);
    releaseTrash();
    releaseCursor();
    releaseSearch();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('keeps a split reader from auto-reading a cached replacement outside the refreshed Inbox', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The simultaneous preview is desktop-only.');
  await login(page);
  const [first, next] = await readMessages(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  await page.goto('/?folder=inbox');
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('heading', { name: first.subject, exact: true })).toBeVisible();

  const mailboxUrl = '**/api/workspace/mailbox?**';
  const nextFlags = `/api/workspace/messages/${encodeURIComponent(next.id)}/flags`;
  let releaseRefresh = () => {};
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  try {
    await mutateLocal(page, nextFlags, 'PATCH', { read: false });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(detail.getByRole('heading', { name: first.subject, exact: true })).toBeVisible();
    await expect(row(page, next.subject).getByRole('button', { name: /^未读, /u })).toBeVisible();
    const removedElsewhere = await page.request.post('/api/workspace/mailbox/mutate', {
      headers: { origin: new URL(page.url()).origin },
      data: {
        action: 'archive', ids: [next.id], threadKeys: [],
        scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
      }
    });
    expect(removedElsewhere.ok()).toBe(true);
    expect(await removedElsewhere.json()).toMatchObject({ data: { result: { summaries: [{ id: next.id, read: false }] } } });

    await page.route(mailboxUrl, async (route) => {
      await refreshGate;
      await route.continue();
    });
    const refill = page.waitForResponse((response) => mailboxResponse(response, 'all'));
    await detail.getByRole('button', { name: '归档', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '已归档所选邮件' })).toBeVisible();
    await expect(detail.getByRole('heading', { name: first.subject, exact: true })).toBeVisible();
    releaseRefresh();
    await (await refill).finished();
    await expect(row(page, first.subject)).toHaveCount(0);
    await expect(row(page, next.subject)).toHaveCount(0);
    await expect(detail.getByRole('heading', { name: next.subject, exact: true })).toHaveCount(0);
    const archive = await page.request.get('/api/workspace/mailbox?folder=archive&limit=100');
    const payload = await archive.json() as { data: { page: { messages: Message[] } } };
    expect(payload.data.page.messages.find((message) => message.id === next.id)?.read).toBe(false);
  } finally {
    releaseRefresh();
    await page.unroute(mailboxUrl);
    await restoreArchivedFixture(page, first.id);
    await restoreArchivedFixture(page, next.id);
    await mutateLocal(page, nextFlags, 'PATCH', { read: next.read });
  }
});

test('formats returning list rows in the current system time zone', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Changing the browser time zone requires Chromium CDP.');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await login(page);
  const date = row(page, 'E2E Inbox Welcome').locator('time');
  const previousDate = await date.textContent();
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Pacific/Honolulu' });
  await openFolder(page, '已发送');
  await openFolder(page, '收件箱');
  const currentDate = await date.evaluate((element) =>
    new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
      .format(new Date(element.getAttribute('datetime')!))
  );
  expect(currentDate).not.toBe(previousDate);
  await expect(date).toHaveText(currentDate);
});

test('ignores a slower category response after newer category navigation', async ({ page, consoleErrors }) => {
  await login(page);
  await setCategory(page, ['e2e-bulk-01'], 'promotions');
  await setCategory(page, ['e2e-bulk-02'], 'security');
  let releasePromotions!: () => void;
  const promotionsGate = new Promise<void>((resolve) => (releasePromotions = resolve));
  await page.route('**/api/workspace/mailbox?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('category') === 'promotions') await promotionsGate;
    // A newer category intentionally aborts the older request.
    await route.continue().catch(() => {});
  });
  try {
    const requested = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/workspace/mailbox'
      && new URL(request.url()).searchParams.get('category') === 'promotions');
    await clickCategory(page, '营销推广', 'promotions');
    await requested;
    await clickCategory(page, '账号安全', 'security');
    await expect(row(page, 'E2E Bulk 02')).toBeVisible();
    releasePromotions();
    await page.waitForLoadState('networkidle');
    await expect(page).toHaveURL(/category=security/u);
    await expectCategory(page, '账号安全', 'security');
    await expect(row(page, 'E2E Bulk 01')).toHaveCount(0);
    await expect(row(page, 'E2E Bulk 02')).toBeVisible();
    await expect(page.getByRole('region', { name: '邮件详情' })).toBeHidden();
  } finally {
    releasePromotions();
    await page.unroute('**/api/workspace/mailbox?**');
    await setCategory(page, ['e2e-bulk-01', 'e2e-bulk-02'], null);
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('does not let a delayed mark-read response replace a newer selected message', async ({ page, consoleErrors }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'The split reading preference makes both message targets available.');
  await login(page);
  await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
  await mutateLocal(page, '/api/workspace/messages/e2e-inbox-message/flags', 'PATCH', { read: false });
  await page.reload();
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => (releaseRead = resolve));
  await page.route('**/api/workspace/messages/e2e-inbox-message/flags', async (route) => {
    await readGate;
    await route.continue().catch(() => {});
  });
  try {
    const readStarted = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/workspace/messages/e2e-inbox-message/flags');
    await row(page, 'E2E Inbox Welcome').getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
    await readStarted;
    await row(page, 'E2E HTML Safety').getByRole('button', { name: /E2E HTML Safety/u }).first().click();
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: 'E2E HTML Safety', exact: true })).toBeVisible();
    const readFinished = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workspace/messages/e2e-inbox-message/flags' && response.ok());
    releaseRead();
    await readFinished;
    await expect(detail.getByRole('heading', { name: 'E2E HTML Safety', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/message=email%3Ae2e-html-inbox-message/u);
    await expect(detail.getByRole('article', { name: '邮件正文详情' })).toContainText('Safe HTML fixture text fallback.');
  } finally {
    releaseRead();
    await page.unroute('**/api/workspace/messages/e2e-inbox-message/flags');
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('opens a category deep link beyond the first page without selecting a visible substitute', async ({ page, consoleErrors }) => {
  await login(page);
  await page.goto('/?folder=inbox&category=primary&message=e2e-bulk-45');
  const detail = page.getByRole('region', { name: '邮件详情' });
  await expect(detail.getByRole('heading', { name: 'E2E Bulk 45', exact: true })).toBeVisible();
  await expect(detail.getByRole('article', { name: '邮件正文详情' })).toContainText('Paginated fixture body');
  await expect(page).toHaveURL(/category=primary/u);
  await expect(page).toHaveURL(/message=e2e-bulk-45/u);
  await detail.getByRole('button', { name: '返回邮件列表' }).click();
  await expectCategory(page, '主要往来', 'primary');
  await expect(page).not.toHaveURL(/message=/u);
  await expect(page.locator('.mail-list-panel')).toBeVisible();
  await assertNoConsoleErrors(consoleErrors);
});

test('opens only the newest draft and ignores a delayed draft after leaving its folder', async ({ page, consoleErrors }) => {
  await login(page);
  const created: Message[] = [];
  const seed = async (title: string) => {
    const draft = await seedSupportDraft(page, title + ' ' + crypto.randomUUID(), title);
    created.push(draft);
    return draft;
  };
  try {
    const first = await seed('E2E Delayed Draft');
    const second = await seed('E2E Latest Draft');
    const editor = page.getByRole('dialog', { name: '编辑草稿' });
    const subject = editor.getByRole('textbox', { name: '主题', exact: true });
    const intercept = (url: URL) => url.pathname === '/api/workspace/drafts/' + first.id;
    const staleReads: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path !== '/api/workspace/composition/v1/selection' && path !== '/api/workspace/composition/v2/draft-lineage') return;
      if (request.postDataJSON()?.target?.id === first.id) staleReads.push(path);
    });
    await openFolder(page, '草稿箱');
    for (const action of ['open newer', 'leave folder']) {
      const gate = Promise.withResolvers<void>();
      let intercepted = 0;
      await page.route(intercept, async (route) => {
        intercepted += 1;
        await gate.promise;
        // Leaving a draft can cancel its pending read.
        await route.continue().catch(() => {});
      });
      try {
        await row(page, first.subject).locator('.mail-list-item-button').click();
        await expect.poll(() => intercepted).toBe(1);
        if (action === 'open newer') {
          await row(page, second.subject).locator('.mail-list-item-button').click();
          await expect(subject).toHaveValue(second.subject);
        } else {
          await openFolder(page, '收件箱');
        }
        gate.resolve();
        await page.waitForLoadState('networkidle');
        expect(staleReads).toEqual([]);
        if (action === 'open newer') {
          await expect(subject).toHaveValue(second.subject);
          await expect(editor.getByLabel('发件地址')).toHaveValue(supportAddressId);
          await editor.getByRole('button', { name: '关闭', exact: true }).click();
          await expect(editor).toBeHidden();
        } else {
          await expect(row(page, 'E2E Inbox Welcome')).toBeVisible();
          await expect(editor).toBeHidden();
          await expect(page).toHaveURL(/folder=inbox/u);
          await expect(page).not.toHaveURL(/message=/u);
        }
      } finally {
        gate.resolve();
        await page.unroute(intercept);
      }
    }
  } finally {
    for (const draft of created) {
      await mutateLocal(page, '/api/workspace/messages/' + encodeURIComponent(draft.id), 'DELETE');
    }
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('reuses warm category pages with their loaded cursor and no blocking request', async ({ page, consoleErrors }, testInfo) => {
  const reads: string[] = [];
  page.on('request', (request) => { if (new URL(request.url()).pathname.endsWith('/flags')) reads.push(request.url()); });
  await login(page);
  await clickCategory(page, '主要往来', 'primary');
  const nextPage = page.waitForResponse((response) => mailboxResponse(response, 'primary', true));
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await nextPage;
  await expect(row(page, 'E2E Bulk 45')).toBeAttached();
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  const scroller = page.locator('.fm-list-scroll');
  await scroller.evaluate((element) => { element.scrollTop = 280; });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(280);
  await clickCategory(page, '订阅资讯', 'subscriptions');
  await page.waitForLoadState('networkidle');
  const requested: string[] = [];
  page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/workspace/mailbox') requested.push(request.url()); });
  await clickCategory(page, '主要往来', 'primary');
  await expect(row(page, 'E2E Bulk 45')).toHaveCount(0);
  await expect(page.getByRole('status', { name: '正在加载邮件', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '邮件详情' })).toBeHidden();
  await page.waitForLoadState('networkidle');
  expect(requested).toEqual([]);
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(280);
  expect(reads, 'Viewing a list/category must not mark its hidden selection read').toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('warm-inbox-category.png') });
  await assertNoHorizontalOverflow(page);
  await assertNoConsoleErrors(consoleErrors);
});

test('shows identity-wide unread badges and auto-reads deep links once per visible opening', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  const id = 'e2e-inbox-message';
  const before = (await readMessages(page)).find((message) => message.id === id)!;
  const scope = `address:${primaryAddressId}`;
  async function badge() {
    const response = await page.request.get(`/api/workspace/mailbox/metrics?identity=${scope}`);
    const { data } = await response.json();
    if (testInfo.project.name === 'desktop') {
      const count = page.locator('#fm-main-sidebar').getByRole('button', { name: /^收件箱(?:\s|$)/u }).locator('.count');
      await expect(count).toHaveText(String(data.metrics.unreadCount));
      await expect(count).toHaveAttribute('aria-label', `${data.metrics.unreadCount} 未读`);
    } else {
      await page.getByRole('button', { name: '打开导航' }).click();
      const count = page.getByRole('navigation', { name: '移动端导航' }).getByRole('button').filter({ hasText: '收件箱' }).locator('small');
      await expect(count).toHaveText(String(data.metrics.unreadCount));
      await page.keyboard.press('Escape');
    }
    return data.metrics.unreadCount;
  }
  try {
    await mutateLocal(page, `/api/workspace/messages/${id}/flags`, 'PATCH', { read: false });
    // A category with no welcome mail still shows the address-wide unread total.
    await page.goto(`/?folder=inbox&category=forums&identity=${encodeURIComponent(scope)}`);
    await badge();
    const readStarted = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/workspace/messages/${id}/flags` && response.ok());
    await page.goto(`/?folder=inbox&category=forums&identity=${encodeURIComponent(scope)}&message=${id}`);
    await readStarted;
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeVisible();
    await expect(detail.getByRole('article', { name: '邮件正文详情' })).toContainText('isolated local D1');
    await detail.getByRole('button', { name: '标为未读', exact: true }).click();
    await expect(detail.getByRole('button', { name: '标为已读', exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect((await readMessages(page)).find((message) => message.id === id)?.read).toBe(false);
    await detail.getByRole('button', { name: '返回邮件列表' }).click();
    await badge();
    const standaloneRead = page.waitForResponse((response) => new URL(response.url()).pathname === `/api/workspace/messages/${id}/flags` && response.ok());
    await page.goto(`/messages/${id}`);
    await standaloneRead;
    await expect(page.getByRole('heading', { name: 'E2E Inbox Welcome', exact: true })).toBeVisible();
    expect((await readMessages(page)).find((message) => message.id === id)?.read).toBe(true);
  } finally {
    await mutateLocal(page, `/api/workspace/messages/${id}/flags`, 'PATCH', { read: before.read });
  }
  await assertNoConsoleErrors(consoleErrors);
});

test('finishes new folder navigation when an older read write interrupts its request', async ({ page, consoleErrors }) => {
  await login(page);
  await mutateLocal(page, '/api/workspace/messages/e2e-inbox-message/flags', 'PATCH', { read: false });
  await page.reload();
  let releaseRead!: () => void;
  let releasePage!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const pageGate = new Promise<void>((resolve) => { releasePage = resolve; });
  let sentRequests = 0;
  await page.route('**/api/workspace/messages/e2e-inbox-message/flags', async (route) => { await readGate; await route.continue().catch(() => {}); });
  await page.route('**/api/workspace/mailbox?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('folder') === 'sent' && ++sentRequests === 1) await pageGate;
    await route.continue().catch(() => {});
  });
  try {
    const readStarted = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith('/e2e-inbox-message/flags'));
    await row(page, 'E2E Inbox Welcome').getByRole('button', { name: /E2E Inbox Welcome/u }).first().click();
    await readStarted;
    const sentStarted = page.waitForRequest((request) => new URL(request.url()).searchParams.get('folder') === 'sent');
    await openFolder(page, '已发送');
    await sentStarted;
    const readFinished = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/e2e-inbox-message/flags') && response.ok());
    releaseRead();
    await readFinished;
    releasePage();
    await expect(row(page, 'E2E Seeded Sent')).toBeVisible();
    await expect(page).toHaveURL(/folder=sent/u);
    expect(sentRequests).toBeGreaterThanOrEqual(2);
  } finally {
    releaseRead(); releasePage();
    await page.unroute('**/api/workspace/messages/e2e-inbox-message/flags');
    await page.unroute('**/api/workspace/mailbox?**');
  }
  await assertNoConsoleErrors(consoleErrors);
});


test('shows only navigation counts needing attention across identity changes', async ({ page, consoleErrors }, testInfo) => {
  await verifyNavigationAttention(page, consoleErrors, testInfo);
});

test('keeps scoped attention counts after undoing a draft trash action', async ({ page, consoleErrors }, testInfo) => {
  await login(page);
  const subject = `E2E Scoped Undo ${crypto.randomUUID()}`;
  const { id } = await seedSupportDraft(page, subject, 'Only this synthetic draft is restored.');
  const scope = `address:${supportAddressId}`;
  try {
    await page.goto(`/?folder=drafts&identity=${encodeURIComponent(scope)}`);
    const { data: scopedBefore } = await (await page.request.get(`/api/workspace/mailbox/metrics?identity=${scope}`)).json();
    // Cache another folder before writing; its old metrics must not undo the write.
    await openFolder(page, '收件箱');
    await openFolder(page, '草稿箱');
    const item = row(page, subject);
    await expect(item).toBeVisible();
    await page.evaluate(() => {
      const seen: number[] = [];
      (window as unknown as { attentionCountsObserved: number[] }).attentionCountsObserved = seen;
      new MutationObserver(() => {
        const text = document.querySelector('#sidebar-drafts-count, #mobile-drafts-count')?.textContent;
        if (text && /^\d+$/u.test(text)) seen.push(Number(text));
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await item.getByRole('button', { name: '移入垃圾箱', exact: true }).click();
    await expect(item).toHaveCount(0);
    await openFolder(page, '收件箱');
    const compact = testInfo.project.name !== 'desktop';
    if (compact) await page.getByRole('button', { name: '打开导航' }).click();
    const navigation = page.getByRole('navigation', { name: compact ? '移动端导航' : '主导航', exact: true });
    const count = navigation.getByRole('button', { name: /^草稿箱(?:\s|$)/u }).locator(compact ? 'small' : '.count');
    await expect(count).toHaveCount(0);
    if (compact) await page.keyboard.press('Escape');
    await page.getByRole('status').filter({ hasText: '已移入垃圾箱' }).getByRole('button', { name: '撤销' }).click();
    await openFolder(page, '草稿箱');
    await expect(item).toBeVisible();
    const { data: owner } = await (await page.request.get('/api/workspace/mailbox/metrics')).json();
    expect(owner.metrics.draftsCount).toBeGreaterThan(scopedBefore.metrics.draftsCount);
    if (compact) await page.getByRole('button', { name: '打开导航' }).click();
    await expect(count).toHaveText(String(scopedBefore.metrics.draftsCount));
    const seen = await page.evaluate(() => (window as unknown as { attentionCountsObserved: number[] }).attentionCountsObserved);
    expect(seen.every((count) => count <= scopedBefore.metrics.draftsCount)).toBe(true);
    await expect(page).toHaveURL(/identity=address/u);
    await assertNoConsoleErrors(consoleErrors);
  } finally {
    await mutateLocal(page, `/api/workspace/messages/${id}`, 'DELETE');
  }
});

test('paginates a Unicode search through the local Worker without accepting a changed cursor', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'One Worker contract run covers all viewports.');
  const origin = new URL(baseURL!);
  expect(origin.origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const target = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const sqlEndpoint = `/cdn-cgi/local/explorer/api/d1/database/${target.databaseId}/raw`;
  const query = '分页验证 🚀 e\u0301 a+b';
  const owner = 'e2e-admin-user';
  const prefix = 'e2e-unicode-cursor-';
  // Binary DESC puts Z before .999Z. Normalizing the 40th key to .000Z would skip row 40.
  const seconds = '2026-09-01T00:00:00Z';
  const millis = '2026-09-01T00:00:00.999Z';
  const seed = await page.request.post(sqlEndpoint, { data: { batch: Array.from({ length: 42 }, (_, index) => ({
    sql: `INSERT INTO workspace_messages
      (id, user_id, folder, from_name, from_email, to_name, to_email, subject, body, sent_at)
      VALUES (?, ?, 'inbox', 'Sender', 'from@example.test', 'Owner', 'to@example.test', ?, 'private fixture', ?)`,
    params: [prefix + String(index).padStart(2, '0'), index === 41 ? 'foreign-owner' : owner, query.normalize('NFC'),
      index === 40 ? millis : seconds]
  })) } });
  try {
    expect(seed.ok()).toBe(true);
    expect((await seed.json()).result.filter((item: { success: boolean }) => item.success)).toHaveLength(42);
    await login(page);
    const mailbox = (params: Record<string, string>) => page.request.get('/api/workspace/mailbox', { params });
    const firstResponse = await mailbox({ folder: 'inbox', q: query });
    expect(firstResponse.status()).toBe(200);
    const first = (await firstResponse.json()).data.page;
    expect(first).toMatchObject({ query, section: 'inbox', folder: 'inbox', filter: 'all', category: 'all',
      limit: 40, searchTotal: 41, hasMore: true, identityFilter: null, labelId: null, deliveryStatus: null });
    expect(first.messages).toHaveLength(40);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]{1,4096}$/u);
    const secondResponse = await mailbox({ folder: 'inbox', query, cursor: first.nextCursor });
    expect(secondResponse.status()).toBe(200);
    const second = (await secondResponse.json()).data.page;
    expect(second).toMatchObject({ hasMore: false, nextCursor: null, query });
    expect(second.messages).toHaveLength(1);
    const rows = [...first.messages, ...second.messages];
    expect(rows.map((row) => row.id)).toEqual([
      ...Array.from({ length: 40 }, (_, i) => prefix + String(39 - i).padStart(2, '0')), prefix + '40'
    ]);
    for (const row of rows) expect(row).toMatchObject({ ownerUserId: owner, entityKind: 'message', folder: 'inbox', body: '' });

    const changed = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString());
    expect(changed.timestamp).toBe(seconds);
    const alter = (patch: Record<string, unknown>) => Buffer.from(JSON.stringify({ ...changed, ...patch })).toString('base64url');
    for (const [q, cursor] of [
      [query, alter({ id: prefix + '30' })], [query, alter({ timestamp: '2026-09-01T00:00:00.000Z' })],
      [query, alter({ timestamp: '2026-02-30T00:00:00Z' })], [query, alter({ version: 2 })],
      [query.normalize('NFC'), first.nextCursor], [query, ''], [query, 'A'.repeat(4097)]
    ]) {
      const response = await mailbox({ q, cursor });
      expect(response.status()).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: 'INVALID_CURSOR' } });
      expect(await response.text()).not.toContain('分页验证');
    }
  } finally {
    const cleanup = await page.request.post(sqlEndpoint, { data: { batch: [
      { sql: 'DELETE FROM workspace_messages WHERE id GLOB ? AND user_id IN (?, ?)', params: [prefix + '[0-9][0-9]', owner, 'foreign-owner'] }
    ] } });
    expect((await cleanup.json()).result[0].success).toBe(true);
  }
});

test('reads a typed Sent body and timeline and isolates a same-ID trash draft', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'One local Worker contract run covers all viewports.');
  expect(new URL(baseURL!).origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const id = 'e2e-sent-message';
  const endpoint = `/api/workspace/messages/${id}`;
  const query = '?entityKind=message&folder=sent';
  const fixture = async (sql: string) => {
    const response = await page.request.post(`/cdn-cgi/local/explorer/api/d1/database/${databaseId}/raw`, {
      data: { batch: [{ sql, params: [id] }] }
    });
    expect((await response.json()).result[0].success).toBe(true);
  };
  expect((await page.request.get(endpoint + '/body' + query)).status()).toBe(401);
  await login(page);
  await fixture(`INSERT INTO workspace_drafts (id, user_id, subject, body, deleted_at)
    SELECT id, user_id, 'E2E isolated trash draft', 'Deleted draft content', '2026-12-01T00:00:00.000Z'
    FROM workspace_messages WHERE id = ? AND folder = 'sent'`);
  try {
    const body = await page.request.get(endpoint + '/body' + query);
    expect(body.status()).toBe(200);
    expect(await body.json()).toMatchObject({ data: {
      id, entityKind: 'message', folder: 'sent', body: 'Seeded sent body', bodyState: 'text'
    } });
    const timeline = await page.request.get(endpoint + '/delivery' + query);
    expect(timeline.status()).toBe(200);
    expect(await timeline.json()).toMatchObject({ data: { detail: {
      messageId: id, entityKind: 'message', folder: 'sent', status: 'sent'
    } } });
    expect(await timeline.text()).not.toMatch(/demo|provider|payload|Synthetic E2E|Seeded sent body/iu);
    expect((await page.request.get(endpoint + '/body?entityKind=draft&folder=drafts')).status()).toBe(404);
    expect((await page.request.get(endpoint + '/body?entityKind=message&folder=inbox')).status()).toBe(404);
    expect((await page.request.get(endpoint + '/delivery?folder=sent')).status()).toBe(400);
    await openFolder(page, '已发送');
    await row(page, 'E2E Seeded Sent').click();
    await expect(page.getByRole('article', { name: '邮件正文详情' })).toContainText('Seeded sent body');
    await openFolder(page, '垃圾箱');
    await row(page, 'E2E isolated trash draft').click();
    await expect(page.getByRole('article', { name: '邮件正文详情' })).toContainText('Deleted draft content');
    await page.goto('/?folder=drafts&q=is%3Atrash');
    await row(page, 'E2E isolated trash draft').click();
    await expect(page.getByRole('article', { name: '邮件正文详情' })).toContainText('Deleted draft content');
    await fixture("UPDATE workspace_drafts SET deleted_at = NULL, body = '' WHERE id = ?");
    expect((await page.request.get(endpoint + '/body?trash=1&folder=drafts')).status()).toBe(404);
    const empty = await page.request.get(endpoint + '/body?entityKind=draft&folder=drafts');
    expect(await empty.json()).toMatchObject({ data: { id, entityKind: 'draft', body: '', bodyState: 'empty' } });
  } finally {
    await fixture("DELETE FROM workspace_drafts WHERE id = ? AND subject = 'E2E isolated trash draft'");
  }
});

test('verifies typed and Web attachment and raw exports against the local Worker', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'One local Worker contract run covers all viewports.');
  expect(new URL(baseURL!).origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const path = '/api/workspace/messages/email%3Ae2e-html-inbox-message';
  const query = '?entityKind=inbound&folder=inbox';
  const files = [path + '/raw', path + '/attachments/e2e-html-cid'];
  for (const file of files) expect((await page.request.get(file + query)).status()).toBe(401);
  await login(page);
  for (const file of files) {
    const typed = await page.request.get(file + query);
    expect(typed.status()).toBe(200);
    const bytes = await typed.body();
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
    expect(typed.headers()['content-digest']).toBe(`sha-256=:${Buffer.from(digest).toString('base64')}:`);
    expect(typed.headers()['content-length']).toBe(String(bytes.byteLength));
    expect(typed.headers()['content-disposition']).toMatch(/^attachment;/u);
    expect(typed.headers()['cache-control']).toContain('no-store');
    expect(typed.headers()['x-content-type-options']).toBe('nosniff');
    expect((await page.request.get(file + query + '&inline=1')).status()).toBe(400);
    const web = await page.request.get(file);
    expect(web.status()).toBe(200);
    expect(await web.body()).toEqual(bytes);
    if (file.endsWith('/raw')) expect(bytes.toString()).toContain('Synthetic MIME');
    else expect(bytes.subarray(1, 4).toString()).toBe('PNG');
  }
});

test('fences active draft CAS and attachment edits across concurrent local Worker requests', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'One local Worker contract run covers all viewports.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const drafts = '/api/workspace/drafts';
  const scope = '?entityKind=draft&folder=drafts';
  const post = (data: object, query = scope) => page.request.post(drafts + query, { data, headers: { origin } });
  expect((await post({})).status()).toBe(401);
  await login(page);
  const create = await post({ subject: 'E2E draft CAS', body: 'Inline' }, '');
  expect(create.status()).toBe(200);
  const { receipt } = (await create.json()).data;
  expect(receipt).toMatchObject({ version: 1, entityKind: 'draft', folder: 'drafts', status: 'active', bodyRevision: null, attachmentRevision: 0 });
  const url = drafts + '/' + encodeURIComponent(receipt.id);
  const original = { subject: 'E2E draft CAS', body: '', draftId: receipt.id, expectedUpdatedAt: receipt.updatedAt, bodyRevision: null, attachmentRevision: 0 };
  for (const query of ['?entityKind=draft', '?entityKind=draft&folder=archive', scope + '&folder=drafts', scope + '&ownerUserId=other']) {
    expect((await page.request.get(url + query)).status()).toBe(400);
    expect((await post(original, query)).status()).toBe(400);
  }
  for (const extra of [{ subject: undefined }, { body: undefined }, { bodyRevision: undefined }, { attachmentRevision: '0' }, { overwrite: true }, { saveAsCopy: true }]) {
    expect((await post({ ...original, ...extra })).status()).toBe(400);
  }
  const race = await Promise.all(['first', 'second'].map((name) => post({ ...original, subject: name, html: `<p>${name}</p>` })));
  expect(race.map((response) => response.status()).sort()).toEqual([200, 409]);
  const winner = (await race.find((response) => response.ok())!.json()).data;
  expect(winner.receipt.bodyRevision).toBeTruthy();
  expect((await post({ ...original, overwrite: true }, '')).status()).toBe(409);
  expect((await post(original)).status()).toBe(409);
  const read = async () => (await (await page.request.get(url + scope)).json()).data;
  expect(await read()).toMatchObject({ receipt: winner.receipt, html: winner.html });
  const file = url + '/attachments/019d1234-5678-4abc-8def-9123456789ab';
  const version = (r: typeof receipt) => scope + '&' + new URLSearchParams({
    expectedUpdatedAt: r.updatedAt, bodyRevision: r.bodyRevision ?? 'null'
  });
  const upload = await page.request.put(file + version(winner.receipt) + '&filename=test.txt&size=3&attachmentRevision=0', {
    data: Buffer.from('abc'), headers: { origin, 'content-type': 'text/plain',
      'x-flaremail-sha256': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
  });
  expect(upload.status()).toBe(200);
  const attached = (await upload.json()).data.receipt;
  expect(attached.attachmentRevision).toBe(1);
  const patch = (query: string) => page.request.patch(file + query, {
    headers: { origin }, data: { filename: 'changed.txt', attachmentRevision: 1 }
  });
  expect((await patch(version(winner.receipt))).status()).toBe(409);
  const renamed = await patch(version(attached));
  expect(renamed.status()).toBe(200);
  const changed = (await renamed.json()).data.receipt;
  expect((await page.request.delete(file + version(changed) + '&attachmentRevision=', { headers: { origin } })).status()).toBe(400);
  const removed = await page.request.delete(file + version(changed) + '&attachmentRevision=2', { headers: { origin } });
  expect(removed.status()).toBe(200);
  const final = (await removed.json()).data.receipt;
  expect(await read()).toMatchObject({ receipt: final, attachments: [] });
  expect(final.attachmentRevision).toBe(3);
  const trash = await page.request.delete('/api/workspace/messages/' + receipt.id, { headers: { origin } });
  expect(trash.ok()).toBe(true);
  for (const query of ['', '?active=1', scope]) expect((await page.request.get(url + query)).status()).toBe(404);
  expect((await post({ ...original, expectedUpdatedAt: final.updatedAt, attachmentRevision: 3, bodyRevision: final.bodyRevision })).status()).toBe(404);
});

test('commits only draft text and reconciles the exact operation through the local Worker', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'One local Worker contract run covers all viewports.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const drafts = '/api/workspace/drafts';
  const scope = '?entityKind=draft&folder=drafts';
  const headers = { origin, 'content-type': 'application/json' };
  expect((await page.request.get(drafts + '/unknown/text' + scope)).status()).toBe(401);
  expect((await page.request.patch(drafts + '/unknown/text' + scope, { headers, data: {} })).status()).toBe(401);
  await login(page);
  const create = await page.request.post(drafts, { headers, data: { subject: 'Draft text', body: 'start' } });
  expect(create.status()).toBe(200);
  const { receipt } = (await create.json()).data;
  const base = drafts + '/' + encodeURIComponent(receipt.id);
  const text = base + '/text' + scope;
  const target = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const seed = await page.request.post(`/cdn-cgi/local/explorer/api/d1/database/${target.databaseId}/raw`, {
    data: { batch: [{ sql: "UPDATE workspace_drafts SET bcc_json='[private', reply_to_json='[wrong', thread_key='pinned' WHERE id=? AND user_id=?",
      params: [receipt.id, receipt.ownerUserId] }] }
  });
  expect((await seed.json()).result[0].success).toBe(true);
  const get = async () => {
    const response = await page.request.get(text);
    expect(response.status()).toBe(200);
    expect(await response.text()).not.toContain('[private');
    return (await response.json()).data;
  };
  const snapshot = await get();
  const operationId = () => Math.floor(Date.now() / 1000) + '.' + crypto.randomUUID();
  const patch = (data: object) => page.request.patch(text, { headers, data: JSON.stringify(data) });
  const edit = { operationId: operationId(), ownerUserId: receipt.ownerUserId, subject: '新主题',
    body: '正文🙂'.repeat(30000), expectedUpdatedAt: receipt.updatedAt, bodyRevision: receipt.bodyRevision,
    attachmentRevision: receipt.attachmentRevision, editRevision: snapshot.editRevision };
  const status = (data: typeof edit) => page.request.get(text, { headers: {
    'x-draft-operation-id': data.operationId,
    'x-draft-request-sha256': createHash('sha256').update(JSON.stringify(data)).digest('hex')
  } });
  expect((await status(edit)).status()).toBe(404);
  expect((await page.request.get(base + '/text')).status()).toBe(400);
  expect((await page.request.get(text + '&folder=drafts')).status()).toBe(400);
  expect((await patch({ ...edit, bcc: [] })).status()).toBe(400);
  const saved = await patch(edit);
  expect(saved.status()).toBe(200);
  const committed = (await saved.json()).data.operation;
  expect(committed).toMatchObject({ id: receipt.id, operationId: edit.operationId, outcome: 'committed', attachmentRevision: 0 });
  expect(committed.bodyRevision).toBeTruthy();
  expect((await (await status(edit)).json()).data.operation).toEqual(committed);
  expect((await (await patch(edit)).json()).data.operation).toEqual(committed);
  expect((await patch({ ...edit, subject: 'wrong' })).status()).toBe(409);
  expect((await status({ ...edit, subject: 'wrong' })).status()).toBe(409);
  const next = await get();
  expect(next.body === edit.body).toBe(true);
  const race = await Promise.all(['left', 'right'].map(body => patch({ ...edit, operationId: operationId(), body,
    editRevision: next.editRevision, expectedUpdatedAt: committed.updatedAt, bodyRevision: committed.bodyRevision })));
  expect(race.map(r => r.status()).sort()).toEqual([200, 409]);
  expect((await (await status(edit)).json()).data.operation).toEqual(committed);
  expect(['left','right']).toContain((await get()).body);
  expect((await page.request.delete('/api/workspace/messages/' + receipt.id, { headers: { origin } })).ok()).toBe(true);
  expect((await status(edit)).status()).toBe(404);
  expect((await patch(edit)).status()).toBe(404);
});

test('pins inbound attachment metadata and digest before a verified local Worker export', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'Local Worker contract.');
  expect(new URL(baseURL!).origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const path = '/api/workspace/messages/email%3Ae2e-html-inbox-message/attachments/e2e-html-cid';
  const endpoint = path + '/export?entityKind=inbound&folder=inbox&mode=';
  const metadata = () => page.request.get(endpoint + 'metadata');
  expect((await metadata()).status()).toBe(401);
  expect((await page.request.get(endpoint + 'download')).status()).toBe(401);
  await login(page);
  const result = await metadata();
  expect(result.status()).toBe(200);
  const file = (await result.json()).data;
  expect(file).toMatchObject({ version: 2, id: 'email:e2e-html-inbox-message', entityKind: 'inbound',
    folder: 'inbox', filename: 'logo.png', contentType: 'image/png', attachmentId: 'e2e-html-cid', inline: true });
  const headers = { 'x-attachment-revision': file.exportRevision, 'x-attachment-sha256': file.sha256 };
  const get = () => page.request.get(endpoint + 'download', { headers });
  expect((await page.request.get(endpoint + 'download')).status()).toBe(400);
  const verified = await get();
  expect(verified.status()).toBe(200);
  const bytes = await verified.body();
  expect(bytes.length).toBe(file.size);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
  expect(verified.headers()['content-length']).toBe(String(file.size));
  expect(verified.headers()['content-type']).toBe('application/octet-stream');
  expect(verified.headers()['content-digest']).toBe('sha-256=:' + Buffer.from(file.sha256, 'hex').toString('base64') + ':');
  expect(verified.headers()['x-attachment-revision']).toBe(file.exportRevision);
  expect(verified.headers()['content-disposition']).toMatch(/^attachment;/u);
  const target = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const rename = async (filename: string) => {
    const response = await page.request.post('/cdn-cgi/local/explorer/api/d1/database/' + target.databaseId + '/raw', {
      data: { batch: [{ sql: "UPDATE workspace_attachments SET filename=? WHERE id='e2e-html-cid'", params: [filename] }] }
    });
    expect((await response.json()).result[0].success).toBe(true);
  };
  try {
    await rename('same-bytes.png');
    expect((await get()).status()).toBe(409);
    expect((await (await metadata()).json()).data.exportRevision).not.toBe(file.exportRevision);
  } finally {
    await rename('logo.png');
  }
});

test('binds current active search hits to typed bodies on the local Worker', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'One local Worker contract run covers all viewports.');
  expect(new URL(baseURL!).origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const route = '/api/workspace/mailbox/search';
  const sent = 'folder=sent&query=subject%3ASeeded&status=sent';
  const inbound = 'folder=inbox&query=subject%3ASafety&identity=address%3A00000000-0000-4000-8000-000000000021';
  const pageFor = (query: string) => page.request.get(route + '?' + query);
  expect((await pageFor(sent)).status()).toBe(401);
  expect((await page.request.get(route + '/body?' + sent)).status()).toBe(401);
  await login(page);
  if (process.env.FLAREMAIL_E2E_NO_SEARCH_KEY === 'true' || process.env.FLAREMAIL_E2E_MCP === 'true') {
    const selection = sent + '&entityKind=message&id=e2e-sent-message&addressId=addr&domainId=zone';
    const token = 'sp1.2000000000.' + 'a'.repeat(43) + '.' + 'b'.repeat(43);
    for (const response of [await pageFor(sent), await page.request.get(route + '/body?' + selection,
      { headers: { 'x-search-proof': token } })]) {
      expect(response.status()).toBe(503);
      expect((await response.json()).error.code).toBe('SEARCH_PROOF_UNAVAILABLE');
    }
    expect((await page.request.get('/api/workspace/mailbox?' + sent)).status()).toBe(200);
    return;
  }
  for (const [query, kind, expected] of [[sent, 'message', 'Seeded sent body'], [inbound, 'inbound', 'Safe HTML fixture text fallback.']]) {
    const result = await pageFor(query!);
    expect(result.status()).toBe(200);
    const { messages } = (await result.json()).data.page;
    expect(messages).toHaveLength(1);
    const hit = messages[0];
    expect(hit).toMatchObject({ status: 'active', entityKind: kind, addressId: '00000000-0000-4000-8000-000000000021',
      domainId: '00000000-0000-4000-8000-000000000011' });
    expect(Object.keys(hit).sort()).toEqual(['addressId', 'deliveryStatus', 'domainId', 'entityKind', 'expiresAt',
      'folder', 'id', 'ownerUserId', 'proof', 'read', 'revision', 'sentAt', 'starred', 'status', 'subject']);
    expect(hit.subject).not.toMatch(/private|body|bcc|token|synthetic-hash|objectKey|provider|snippet/iu);
    const selector = new URLSearchParams({ id: hit.id, entityKind: hit.entityKind, addressId: hit.addressId, domainId: hit.domainId });
    const url = route + '/body?' + query + '&' + selector;
    const get = (proof: string) => page.request.get(url, { headers: { 'x-search-proof': proof } });
    expect((await page.request.get(url)).status()).toBe(400);
    expect((await get(hit.proof + 'x')).status()).toBe(400);
    const body = await get(hit.proof);
    expect(body.status()).toBe(200);
    expect((await body.json()).data).toMatchObject({ body: expected, revision: hit.revision, id: hit.id, entityKind: kind });
    expect((await page.request.get(url + '&filter=starred', { headers: { 'x-search-proof': hit.proof } })).status()).toBe(400);
  }
  expect((await pageFor('folder=inbox&query=%22is%3Atrash%22')).status()).toBe(400);
  const original = 'folder=inbox&query=E2E&limit=1';
  const first = (await (await pageFor(original)).json()).data.page;
  expect(first.nextCursor).toBeTruthy();
  const next = (await (await pageFor(original + '&cursor=' + first.nextCursor)).json()).data.page;
  expect(next.messages[0].id).not.toBe(first.messages[0].id);
  expect((await page.request.get('/api/workspace/mailbox?' + original + '&cursor=' + first.nextCursor)).status()).toBe(400);
});

test('binds the Inbox text file to active detail and rejects archive on the local Worker', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'Local Worker contract.');
  expect(new URL(baseURL!).origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const message = '/api/workspace/messages/email%3Ae2e-v3';
  const detail = message + '/detail?attachmentScope=inbox-v3';
  const file = message + '/attachments/e2e-text/export';
  const base = '?entityKind=inbound&folder=inbox&mode=';
  const endpoint = file + '/v3' + base;
  expect((await page.request.get(endpoint + 'metadata')).status()).toBe(401);
  await login(page);
  const target = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const sql = async (...batch: { sql: string; params: string[] }[]) => {
    const response = await page.request.post('/cdn-cgi/local/explorer/api/d1/database/' + target.databaseId + '/raw', { data: { batch } });
    const data = await response.json();
    expect(data.success, JSON.stringify(data.errors)).toBe(true);
    expect(data.result.map((row: { success: boolean }) => row.success)).toEqual(batch.map(() => true));
  };
  const bytes = Buffer.from('Inbox v3 合成文本');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const id = 'email:e2e-v3';
  await sql({ sql: `INSERT INTO email_messages
      (id, "from", "to", "timestamp", raw_key, owner_user_id, mail_address_id, mail_domain_id, recipient_status)
      SELECT 'e2e-v3','sender@example.test',email,'2026-08-13T08:00:00Z','synthetic-v3',owner_user_id,id,domain_id,'managed'
      FROM mail_addresses WHERE id=?`, params: [primaryAddressId] },
    { sql: `INSERT INTO workspace_attachments
      (id,user_id,message_id,filename,size,r2_key,sha256,content_type,updated_at)
      SELECT 'e2e-text',owner_user_id,id,'文件.txt',?,'inbound/2026-08-13/e2e-v3/attachments/e2e-text/file.txt',?,'text/plain',created_at
      FROM email_messages WHERE id='e2e-v3'`, params: [String(bytes.length), digest] });
  try {
    const selected = (await (await page.request.get(detail)).json()).data.detail;
    expect(selected.inboxScope).toMatchObject({ id, recipientAddressId: primaryAddressId, envelopeRecipient: 'e2e-admin@flaremail.test',
      domainId: '00000000-0000-4000-8000-000000000011', sentAt: '2026-08-13T08:00:00Z', status: 'active' });
    const inboxRevision = selected.attachments[0].inboxRevision;
    const headers = { 'x-inbox-revision': inboxRevision };
    const metadata = () => page.request.get(endpoint + 'metadata', { headers });
    const checked = (await (await metadata()).json()).data;
    expect(checked).toMatchObject({ version: 3, id, inboxRevision, inboxScope: selected.inboxScope,
      attachmentId: 'e2e-text', filename: '文件.txt', size: bytes.length, sha256: digest });
    const download = () => page.request.get(endpoint + 'download', { headers: { ...headers,
      'x-attachment-revision': checked.exportRevision, 'x-attachment-sha256': digest } });
    const result = await download();
    expect(result.status()).toBe(200);
    expect(result.headers()['x-inbox-revision']).toBe(inboxRevision);
    expect(result.headers()['x-attachment-revision']).toBe(checked.exportRevision);
    expect(result.headers()['content-digest']).toBe('sha-256=:' + Buffer.from(digest, 'hex').toString('base64') + ':');
    expect(await result.body()).toEqual(bytes);
    await sql({ sql: `INSERT INTO workspace_email_states (id,user_id,email_message_id,archived_at)
      SELECT 'v3-archive',owner_user_id,id,'now' FROM email_messages WHERE id=?`, params: ['e2e-v3'] });
    for (const get of [metadata, download, () => page.request.get(detail)]) expect((await get()).status()).toBe(404);
    expect((await page.request.get(file + base + 'metadata')).status()).toBe(200);
  } finally {
    await sql(...['workspace_email_states', 'workspace_attachments', 'email_messages'].map((table, i) =>
      ({ sql: 'DELETE FROM ' + table + ' WHERE id=?', params: [['v3-archive', 'e2e-text', 'e2e-v3'][i]!] })));
  }
});

test('restores one typed Trash selection and reconciles the receipt on the local Worker', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'Local Worker contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const endpoint = '/api/workspace/trash/restore/v1';
  const list = endpoint + '?limit=40';
  expect((await page.request.get(list)).status()).toBe(401);
  await login(page);
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const id = 'e2e-trash-restore';
  const op = () => Math.floor(Date.now() / 1000) + '.' + crypto.randomUUID();
  const operationId = op();
  const sql = async (statement: string, params: string[]) => {
    const response = await page.request.post('/cdn-cgi/local/explorer/api/d1/database/' + databaseId + '/raw',
      { data: { batch: [{ sql: statement, params }] } });
    expect((await response.json()).result[0].success).toBe(true);
  };
  await sql(`INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_email,subject,bcc_json,deleted_at)
    SELECT ?,owner_user_id,id,email,'恢复草稿','opaque-bcc','2099-01-01T00:00:00.000Z' FROM mail_addresses WHERE id=?`,
    [id,primaryAddressId]);
  try {
    const response = await page.request.get(list);
    expect(response.status(), await response.text()).toBe(200);
    const item = (await response.json()).data.items.find((row: { id: string }) => row.id === id);
    expect(item).toMatchObject({ entityKind: 'draft', folder: 'drafts', originalFolder: 'drafts', subject: '恢复草稿' });
    expect(JSON.stringify(item)).not.toMatch(/opaque-bcc|snapshot|token|provider/u);
    const { revision, ownerUserId } = item;
    const path = endpoint + '?folder=trash&entityKind=draft&id=' + id;
    const headers = { 'x-trash-revision': revision };
    expect((await (await page.request.get(path, { headers })).json()).data.item).toEqual(item);
    expect((await page.request.get(path + '&id=other', { headers })).status()).toBe(400);
    const digest = createHash('sha256').update(JSON.stringify(['trash-restore-v1',operationId,ownerUserId,'draft',id,revision])).digest('hex');
    const lookup = () => page.request.get(path, { headers: { 'x-trash-operation-id': operationId, 'x-trash-request-sha256': digest } });
    expect((await lookup()).status()).toBe(404);
    const commit = (key: string) => page.request.post(path, { headers: { origin }, data: { operationId: key, ownerUserId, revision } });
    const [first, second] = await Promise.all([commit(operationId), commit(operationId)]);
    for (const result of [first,second,await lookup()]) {
      expect(result.status(), await result.text()).toBe(200);
      expect((await result.json()).data.operation).toMatchObject({ id, operationId, outcome: 'committed', requestSha256: digest });
    }
    expect((await page.request.get(path, { headers })).status()).toBe(409);
    await mutateLocal(page, '/api/workspace/messages/' + id, 'DELETE');
    expect((await commit(op())).status()).toBe(409);
    expect((await commit(operationId)).status()).toBe(200);
    const after = (await (await page.request.get(list)).json()).data.items.find((row: { id: string }) => row.id === id);
    expect(after.revision).not.toBe(revision);
  } finally {
    await sql('DELETE FROM workspace_drafts WHERE id=?',[id]);
    await sql('DELETE FROM workspace_trash_restore_operations WHERE operation_id=?',[operationId]);
  }
});

test('reads verified collection details without marking read on the local Worker and R2', async ({ page, baseURL }, info) => {
  test.skip(info.project.name !== 'desktop', 'Local Worker collection contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const endpoint = '/api/workspace/collections/v1';
  const archive = 'collection=archive&identity=address:' + primaryAddressId;
  const list = (scope: string) => page.request.get(endpoint + '?' + scope);
  expect((await list(archive)).status()).toBe(401);
  expect((await page.request.get(endpoint + '/detail')).status()).toBe(401);
  await login(page);
  if (process.env.FLAREMAIL_E2E_NO_SEARCH_KEY === 'true' || process.env.FLAREMAIL_E2E_MCP === 'true') {
    expect((await list(archive)).status()).toBe(503);
    const path = endpoint + '/detail?' + archive + '&id=email%3Atest&entityKind=inbound&folder=inbox&domainId=zone&addressId=addr';
    const proof = 'cp1.2000000000.' + 'a'.repeat(43) + '.' + 'b'.repeat(43);
    expect((await page.request.get(path, { headers: { 'x-collection-proof': proof } })).status()).toBe(503);
    expect((await page.request.get('/api/workspace/mailbox?folder=archive')).status()).toBe(200);
    return;
  }
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json', import.meta.url), 'utf8'));
  const sql = async (statement: string, params: string[]) => {
    const response = await page.request.post('/cdn-cgi/local/explorer/api/d1/database/' + databaseId + '/raw',
      { data: { batch: [{ sql: statement, params }] } });
    expect((await response.json()).result[0].success).toBe(true);
  };
  const body = '合成正文'.repeat(23000);
  const created = await mutateLocal(page, '/api/workspace/drafts', 'POST', {
    subject: 'Collection R2', senderAddressId: primaryAddressId, body,
    to: [{ name: 'Reader', email: 'reader@example.test' }], bcc: [{ name: 'Hidden', email: 'hidden@example.test' }]
  });
  const draftId = created.data.message.id;
  expect(created.data.receipt.bodyRevision).toBeTruthy();
  const inbound = 'collection-inbound';
  const hit = async (scope: string, id: string) => {
    const response = await list(scope);
    expect(response.status(), await response.text()).toBe(200);
    const item = (await response.json()).data.page.messages.find((m: { id: string }) => m.id === id);
    expect(item).toBeTruthy();
    expect(JSON.stringify(item)).not.toMatch(/hidden@example|"bodyId"|"objectKey"|synthetic-source|"bcc\w*"|"provider"/iu);
    const { entityKind, folder, addressId, domainId } = item;
    const query = new URLSearchParams({ id,entityKind,folder,addressId,domainId });
    const path = endpoint + '/detail?' + scope + '&' + query;
    const open = (proof = item.proof) => page.request.get(path, { headers: { 'x-collection-proof': proof } });
    return { item, path, open };
  };
  try {
    await sql(`INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",subject,raw_key,text_body,
      html_body,dedupe_key,idempotency_key,mail_address_id,mail_domain_id,recipient_status)
      SELECT ?,owner_user_id,'Sender <sender@example.test>',email,'2026-08-19T08:00:00Z','Collection Inbox',
        'unused','完整文本','<p>hidden HTML</p>','synthetic-source','synthetic-source',id,domain_id,'managed'
      FROM mail_addresses WHERE id=?`,[inbound,primaryAddressId]);
    await sql(`INSERT INTO workspace_email_states(id,user_id,email_message_id,archived_at)
      SELECT 'collection-state',owner_user_id,id,'2026-08-20T08:00:00Z' FROM email_messages WHERE id=?`,[inbound]);
    await sql(`INSERT INTO mail_labels(id,owner_user_id,name,name_key,created_at,updated_at)
      SELECT 'collection-work',owner_user_id,'Collection work','collection work',created_at,created_at
      FROM email_messages WHERE id=?`,[inbound]);
    await sql(`INSERT INTO mail_message_labels(owner_user_id,label_id,message_kind,message_id,created_at)
      SELECT owner_user_id,'collection-work','inbound',id,created_at FROM email_messages WHERE id=?`,[inbound]);
    const labeled = await hit('collection=label&label=collection-work','email:' + inbound);
    expect((await (await labeled.open()).json()).data.labelName).toBe('Collection work');
    await sql("DELETE FROM mail_message_labels WHERE label_id='collection-work' AND message_id=?",[inbound]);
    expect((await labeled.open()).status()).toBe(409);
    const selected = await hit(archive,'email:' + inbound);
    expect((await page.request.get(selected.path)).status()).toBe(400);
    expect((await selected.open(selected.item.proof + 'x')).status()).toBe(400);
    const checked = await selected.open();
    expect(checked.status()).toBe(200);
    expect(checked.headers()['cache-control']).toContain('no-store');
    expect(await checked.json()).toMatchObject({ data: { entityKind: 'inbound', folder: 'inbox', collection: 'archive',
      body: '完整文本', read: false, revision: selected.item.revision } });
    expect(await checked.text()).not.toContain('hidden HTML');
    expect((await hit(archive,'email:' + inbound)).item.read).toBe(false);
    await sql('UPDATE workspace_email_states SET archived_at=NULL WHERE email_message_id=?',[inbound]);
    expect((await selected.open()).status()).toBe(409);

    await sql('UPDATE workspace_drafts SET is_starred=1 WHERE id=?',[draftId]);
    const draft = await hit('collection=starred',draftId);
    const detail = await draft.open();
    expect(detail.status()).toBe(200);
    expect((await detail.json()).data.body === body).toBe(true);
    expect((await detail.text()).includes('hidden@example.test')).toBe(false);
    await sql('UPDATE workspace_drafts SET is_starred=0 WHERE id=?',[draftId]);
    expect((await draft.open()).status()).toBe(409);
  } finally {
    await sql("DELETE FROM mail_labels WHERE id='collection-work' AND owner_user_id IN (SELECT owner_user_id FROM email_messages WHERE id=?)",[inbound]);
    await sql('DELETE FROM workspace_email_states WHERE email_message_id=?',[inbound]);
    await sql('DELETE FROM email_messages WHERE id=?',[inbound]);
    await mutateLocal(page, '/api/workspace/messages/' + draftId, 'DELETE');
    await mutateLocal(page, '/api/workspace/trash/' + draftId, 'DELETE');
  }
});

test('commits a frozen typed organization on local Worker D1, retaining Web and receipt compatibility', async ({ page,baseURL },info) => {
  test.skip(info.project.name !== 'desktop','Local Worker organization contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const endpoint = '/api/workspace/organization/v1';
  const post = (data: unknown,path = endpoint) => page.request.post(path,{ headers: { origin },data });
  expect((await page.request.get(endpoint)).status()).toBe(401);
  expect((await post({})).status()).toBe(401);
  await login(page);
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
  const sql = async (statement: string, params: string[]) => {
    const response = await page.request.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',
      { data: { batch: [{ sql: statement,params }] } });
    expect((await response.json()).result[0].success).toBe(true);
  };
  const catalog = async () => (await (await page.request.get(endpoint)).json()).data;
  const { ownerUserId } = await catalog();
  const id = 'e2e-organization';
  const labelId = (await mutateLocal(page,'/api/workspace/labels','POST',{ name: '合成组织' })).data.label.id;
  const targets = Array.from({ length: 8 },(_,i) => ({ entityKind: 'draft',id: id+'-'+i,folder: 'drafts',
    addressId: primaryAddressId,domainId: '00000000-0000-4000-8000-000000000011' }));
  const operations: string[] = [];
  const op = () => {
    const key = Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
    operations.push(key);
    return key;
  };
  try {
    await sql(`INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_email,subject,bcc_json)
      SELECT t.value,a.owner_user_id,a.id,a.email,'整理草稿','opaque-bcc' FROM mail_addresses a,json_each(?) t WHERE a.id=?`,
      [JSON.stringify(targets.map(t => t.id)),primaryAddressId]);
    const preview = async () => {
      const response = await post({ ownerUserId,targets },endpoint+'/selection');
      expect(response.status(),await response.text()).toBe(200);
      expect(await response.text()).not.toMatch(/opaque-bcc|token_hash|snapshot|bodyId/u);
      return (await response.json()).data;
    };
    const before = await preview();
    const revision = (data: typeof before) => data.labels.find((l: { id: string }) => l.id === labelId).revision;
    const frozen = targets.map((t,i) => ({ ...t,revision: before.items[i].revision }));
    const operationId = op();
    const request = { ownerUserId,operationId,action: 'addLabel',labelId,labelRevision: revision(before),name: null,targets: frozen };
    const digest = createHash('sha256').update(JSON.stringify(['organization-v1',operationId,ownerUserId,
      'addLabel',labelId,request.labelRevision,null,frozen.map(t => [t.entityKind,t.id,t.folder,t.addressId,t.domainId,t.revision])])).digest('hex');
    const lookup = () => page.request.get(endpoint,{ headers: {
      'x-organization-operation-id': operationId,'x-organization-request-sha256': digest } });
    expect((await lookup()).status()).toBe(404);
    // Force a zero-row final link after earlier links have been inserted.
    // The real Worker must roll back the whole batch and the generation.
    await sql(`CREATE TRIGGER e2e_organization_stop BEFORE INSERT ON mail_message_labels
      WHEN NEW.message_id='e2e-organization-7' BEGIN SELECT RAISE(IGNORE); END`,[]);
    const blocked = await post({ ...request,operationId: op() });
    expect(blocked.status(),await blocked.text()).toBe(409);
    expect((await preview()).items.every((t: { labelIds: string[] }) => !t.labelIds.includes(labelId))).toBe(true);
    await sql('DROP TRIGGER e2e_organization_stop',[]);
    const [a,b] = await Promise.all([post(request),post(request)]);
    for (const response of [a,b,await lookup()]) {
      expect(response.status(),await response.text()).toBe(200);
      expect((await response.json()).data.operation).toMatchObject({ outcome: 'committed',operationId,requestSha256: digest,affected: 8 });
    }
    expect((await post({ ...request,operationId: op() })).status()).toBe(409);
    const after = await preview();
    expect(after.items.every((t: { labelIds: string[] }) => t.labelIds.includes(labelId))).toBe(true);
    const rename = { ...request,targets: [],action: 'renameLabel',operationId: op(),labelRevision: revision(after),name: '新标签😀' };
    expect((await post(rename)).status()).toBe(200);
    const web = await page.request.get('/api/workspace/labels');
    expect((await web.json()).data.labels).toContainEqual({ id: labelId,name: rename.name });
    const remove = { ...rename,action: 'deleteLabel',operationId: op(),name: null };
    expect((await post(remove)).status()).toBe(409);
    expect((await post({ ...remove,operationId: op(),labelRevision: revision(await catalog()) })).status()).toBe(200);
    expect((await preview()).items.every((t: { labelIds: string[] }) => t.labelIds.length === 0)).toBe(true);
    expect((await lookup()).status()).toBe(200);
  } finally {
    await sql('DROP TRIGGER IF EXISTS e2e_organization_stop',[]);
    await sql('DELETE FROM workspace_drafts WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(targets.map(t => t.id))]);
    await sql('DELETE FROM mail_labels WHERE id=?',[labelId]);
    await sql('DELETE FROM workspace_organization_operations WHERE operation_id IN (SELECT value FROM json_each(?))',[JSON.stringify(operations)]);
  }
});

test('edits a pinned draft and previews local reply-all and forward on Worker D1 and R2', async ({ page,baseURL },info) => {
  test.skip(info.project.name !== 'desktop','Local composition contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const endpoint = '/api/workspace/composition/v1';
  const post = (path: string,data: object) => page.request.post(endpoint+path,{ headers: { origin },data });
  expect((await post('/selection',{})).status()).toBe(401);
  expect((await post('/create/from-source',{})).status()).toBe(401);
  await login(page);
  const candidateIds: string[] = [];
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
  const sql = async (statement: string, params: string[]) => {
    const response = await page.request.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',
      { data: { batch: [{ sql: statement,params }] } });
    expect((await response.json()).result[0].success).toBe(true);
  };
  const created = await mutateLocal(page,'/api/workspace/drafts','POST',{
    subject: 'Worker composition',body: 'Inline',senderAddressId: primaryAddressId,bcc: ['hidden@example.test']
  });
  const { id,ownerUserId,updatedAt } = created.data.receipt;
  const target = { id,entityKind: 'draft',folder: 'drafts',addressId: primaryAddressId,domainId: '00000000-0000-4000-8000-000000000011' };
  const select = async (source = target) => {
    const response = await post('/selection',{ ownerUserId,target: source });
    expect(response.status(),await response.text()).toBe(200);
    expect(await response.text()).not.toMatch(/hidden@example|token_hash|r2_key|snapshot|raw_key|synthetic-source/u);
    return (await response.json()).data;
  };
  const draft = '/api/workspace/drafts/'+id;
  const fileId = crypto.randomUUID();
  const scope = '?entityKind=draft&folder=drafts';
  const op = () => Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
  const operationId = op();
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  try {
    const attached = await page.request.put(draft+'/attachments/'+fileId+scope+'&'+new URLSearchParams({
      filename: 'worker.txt',size: '3',expectedUpdatedAt: updatedAt,bodyRevision: 'null',attachmentRevision: '0'
    }),{ data: Buffer.from('abc'),headers: { origin,'content-type': 'text/plain','x-flaremail-sha256': digest('abc') } });
    expect(attached.status(),await attached.text()).toBe(200);
    const editor = await select();
    expect(editor).toMatchObject({ hasBcc: true,attachments: [{ id: fileId,sha256: digest('abc') }] });
    const body = '合成正文'.repeat(24000);
    const request = { operationId,ownerUserId,target,expectedUpdatedAt: editor.updatedAt,bodyRevision: editor.bodyRevision,
      attachmentRevision: editor.attachmentRevision,attachmentIds: [fileId],revision: editor.revision,
      patch: { subject: 'Saved',body,cc: [{ name: 'Copy',email: 'copy@example.test' }],replyToAddressId: supportAddressId } };
    const sendPatch = (data = request) => page.request.patch(endpoint,{ data: JSON.stringify(data),
      headers: { origin,'content-type': 'application/json' } });
    const lookup = () => page.request.get(endpoint+scope+'&id='+encodeURIComponent(id),{ headers: {
      'x-composition-operation-id': operationId,'x-composition-request-sha256': digest(JSON.stringify(request)) } });
    expect((await lookup()).status()).toBe(404);
    const [one,two] = await Promise.all([sendPatch(),sendPatch()]);
    for (const response of [one,two,await lookup()]) {
      expect(response.status(),await response.text()).toBe(200);
      expect((await response.json()).data.operation).toMatchObject({ id,outcome: 'committed',operationId,attachmentRevision: 1 });
    }
    expect((await sendPatch({ ...request,operationId: op() })).status()).toBe(409);
    expect(await select()).toMatchObject({ subject: 'Saved',body,hasBcc: true,replyTo: [{ email: 'support@flaremail.test' }] });
    const web = (await (await page.request.get(draft+scope)).json()).data;
    expect(web.message.subject).toBe('Saved');
    expect(web.receipt.bodyRevision).toBeTruthy();

    const source = { ...target,id: 'email:e2e-v3',entityKind: 'inbound',folder: 'inbox' };
    await sql(`INSERT INTO email_messages(id,"from","to","timestamp",subject,raw_key,owner_user_id,mail_address_id,mail_domain_id,
        recipient_status,headers_json,dedupe_key,idempotency_key,text_body,cc_json)
      SELECT 'e2e-v3','sender@example.test',email,'2026-08-13T08:00:00Z','Hello','unused',owner_user_id,id,domain_id,'managed',
        '[{"name":"from","value":"sender@example.test"}]','synthetic-source','synthetic-source','Plain',
        '[{"name":"","email":"support+tag@flaremail.test"},{"name":"","email":"team@example.test"}]'
      FROM mail_addresses WHERE id=?`,[primaryAddressId]);
    const sha256 = digest('Inbox v3 合成文本');
    await sql(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,size,r2_key,sha256,content_type,updated_at)
      SELECT 'e2e-text',owner_user_id,id,'文件.txt',?,'inbound/2026-08-13/e2e-v3/attachments/e2e-text/file.txt',?,'text/plain',created_at
      FROM email_messages WHERE id='e2e-v3'`,[String(Buffer.byteLength('Inbox v3 合成文本')),sha256]);
    const { revision } = await select(source);
    const preview = (mode: string,attachments: object[] = []) =>
      post('/preview',{ ownerUserId,target: source,revision,mode,includeText: true,attachments });
    const reply = await preview('replyAll');
    expect(reply.status(),await reply.text()).toBe(200);
    expect((await reply.json()).data.draft).toMatchObject({ to: [{ email: 'sender@example.test' }],cc: [{ email: 'team@example.test' }] });
    const url = '/api/workspace/messages/email%3Ae2e-v3';
    const details = (await (await page.request.get(url+'/detail?attachmentScope=inbox-v3')).json()).data.detail;
    const inboxRevision = details.attachments[0].inboxRevision;
    const metadata = await page.request.get(url+'/attachments/e2e-text/export/v3?entityKind=inbound&folder=inbox&mode=metadata',
      { headers: { 'x-inbox-revision': inboxRevision } });
    const pin = { id: 'e2e-text',sha256,inboxRevision,exportRevision: (await metadata.json()).data.exportRevision };
    const forward = await preview('forward',[pin]);
    expect(forward.status(),await forward.text()).toBe(200);
    expect((await forward.json()).data).toMatchObject({ localOnly: true,draft: { to: [],cc: [],attachments: [pin] } });
    expect((await preview('forward',[{ ...pin,sha256: '0'.repeat(64) }])).status()).toBe(409);
    // Independently frame the preview as a native client would. No recipient
    // or body overrides travel in the confirmation request.
    const savePath = '/create/from-source';
    const roles = (items: { name: string; email: string }[]) => [String(items.length),...items.flatMap(v => [v.name,v.email])];
    for (const [mode,mixed] of [['replyAll',false],['forward',false],['replyAll',true]] as const) {
      if (mixed) await sql(`UPDATE email_messages SET message_id='<p@example.test>',
        "references"='<a@example.test> b@example.test' WHERE id='e2e-v3'`,[]);
      const selected = await select(source);
      const args = { ownerUserId,target: source,revision: selected.revision,mode,includeText: true,attachments: [] };
      const reviewed = await post('/preview',args);
      expect(reviewed.status(),await reviewed.text()).toBe(200);
      const approved = (await reviewed.json()).data.draft;
      const sender = approved.from;
      const values = ['flaremail-candidate-v1',ownerUserId,source.entityKind,source.id,source.folder,
        source.addressId,source.domainId,args.revision,mode,'1',sender.addressId,sender.domainId,sender.name,
        sender.email,Number(sender.canSend).toString(),Number(sender.canReceive).toString(),
        ...roles(approved.to),...roles(approved.cc),approved.subject,approved.body,approved.inReplyTo,approved.references,'0'];
      const candidateDigest = digest(values.map(v => v===null ? '-:' : Buffer.byteLength(v)+':'+v).join(''));
      const command = { ...args,candidateDigest,operationId: op() };
      candidateIds.push(command.operationId);
      const sum = digest(JSON.stringify(command));
      const reconcile = () => page.request.get(endpoint+'/create',{ headers: {
        'x-composition-operation-id': command.operationId,'x-composition-request-sha256': sum } });
      expect((await reconcile()).status()).toBe(404);
      if (mixed) {
        expect(approved.references).toBe('<a@example.test> <p@example.test>');
        expect((await post(savePath,command)).status()).toBe(409);
        expect((await reconcile()).status()).toBe(404);
        continue;
      }
      expect((await post(savePath,{ ...command,attachments: [pin] })).status()).toBe(400);
      expect((await post(savePath,{ ...command,candidateDigest: 'f'.repeat(64) })).status()).toBe(409);
      const responses = await Promise.all([post(savePath,command),post(savePath,command)]);
      const confirmation = await reconcile();
      expect(confirmation.status(),await confirmation.text()).toBe(200);
      const receipt = (await confirmation.json()).data.operation;
      expect(receipt).toMatchObject({ action: 'create',operationId: command.operationId,requestSha256: sum });
      for (const response of responses) {
        expect(response.status(),await response.text()).toBe(200);
        expect((await response.json()).data.operation).toEqual(receipt);
        expect(await response.text()).not.toMatch(/@|Plain|Hello|snapshot|candidateDigest|r2_key/u);
      }
      expect(await select({ ...target,id: receipt.id })).toMatchObject({
        subject: approved.subject,body: approved.body,to: approved.to,cc: approved.cc,hasBcc: false,attachments: []
      });
    }
    await sql("UPDATE email_messages SET subject='Moved' WHERE id='e2e-v3'",[]);
    expect((await preview('replyAll')).status()).toBe(409);
  } finally {
    for (const key of candidateIds) {
      await sql('DELETE FROM workspace_drafts WHERE id=(SELECT draft_id FROM workspace_draft_create_operations WHERE operation_id=?)',[key]);
      await sql('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',[key]);
    }
    await sql("DELETE FROM workspace_attachments WHERE id IN (?,'e2e-text')",[fileId]);
    await sql("DELETE FROM email_messages WHERE id='e2e-v3'",[]);
    await sql('DELETE FROM workspace_drafts WHERE id=?',[id]);
    await sql('DELETE FROM workspace_composition_operations WHERE operation_id=?',[operationId]);
    await sql("DELETE FROM mail_body_objects WHERE entity_type='draft' AND entity_id=?",[id]);
  }
});

test('creates typed plain text once and reconciles without a draft ID on the local Worker', async ({ page,baseURL },info) => {
  test.skip(info.project.name !== 'desktop','Local create contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const base = '/api/workspace/composition/v1';
  const endpoint = base+'/create';
  const { request } = page;
  expect((await request.get(endpoint+'/senders')).status()).toBe(401);
  expect((await request.post(endpoint,{ headers: { origin },data: {} })).status()).toBe(401);
  await login(page);
  const directory = await request.get(endpoint+'/senders');
  expect(directory.status(),await directory.text()).toBe(200);
  const { ownerUserId,senders } = (await directory.json()).data;
  const from = senders.find((s: { addressId: string }) => s.addressId===primaryAddressId);
  expect(from).toBeTruthy();
  const operationId = Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
  const body = '  中文🙂\r\n'.repeat(24000);
  const payload = { ownerUserId,operationId,from,subject: '  Typed  ',body,to: [],cc: [],
    bcc: [{ name: '',email: 'blind@example.test' }] };
  const raw = JSON.stringify(payload);
  const sum = createHash('sha256').update(raw).digest('hex');
  const headers = { 'x-composition-operation-id': operationId,'x-composition-request-sha256': sum };
  const post = (data = raw) => request.post(endpoint,{ headers: { origin,'content-type': 'application/json' },data });
  const lookup = () => request.get(endpoint,{ headers });
  expect((await lookup()).status()).toBe(404);
  expect((await request.post(endpoint,{ headers: { origin: 'https://foreign.invalid' },data: payload })).status()).toBe(403);
  expect((await post(' '.repeat(2*1024*1024)+'{}')).status()).toBe(413);
  try {
    const pair = await Promise.all([post(),post()]);
    const confirmed = await lookup();
    expect(confirmed.status(),await confirmed.text()).toBe(200);
    const { operation } = (await confirmed.json()).data;
    expect(operation).toMatchObject({ action: 'create',ownerUserId,operationId,requestSha256: sum,
      entityKind: 'draft',folder: 'drafts',attachmentRevision: 0,outcome: 'committed' });
    expect(operation.bodyRevision).toBeTruthy();
    expect(Object.keys(operation).sort()).toEqual(['version','action','outcome','ownerUserId','entityKind','folder',
      'attachmentRevision','operationId','requestSha256','id','updatedAt','bodyRevision','expiresAt'].sort());
    for (const response of [...pair,confirmed]) {
      expect(response.status(),await response.text()).toBe(200);
      expect((await response.json()).data.operation).toEqual(operation);
      expect(await response.text()).not.toMatch(/blind@|"bcc"|subject|r2_key|snapshot|token_hash/u);
    }
    expect((await post(raw+' ')).status()).toBe(409);
    expect((await request.get(endpoint+'?id='+operation.id,{ headers })).status()).toBe(400);
    expect((await request.get(base+'?entityKind=draft&folder=drafts&id='+operation.id,{ headers })).status()).toBe(404);
    const target = { id: operation.id,folder: 'drafts',entityKind: 'draft',addressId: from.addressId,domainId: from.domainId };
    const editor = await request.post(base+'/selection',{ headers: { origin },data: { ownerUserId,target } });
    expect(editor.status(),await editor.text()).toBe(200);
    expect(await editor.text()).not.toContain('blind@');
    expect((await editor.json()).data).toMatchObject({ body,subject: payload.subject,hasBcc: true,to: [],cc: [] });
  } finally {
    // The shared desktop fixture expects its original five drafts. Remove
    // only this test's confirmed ID. Disposable R2 state ends with the run.
    const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
    const selected = '(SELECT draft_id FROM workspace_draft_create_operations WHERE operation_id=? AND owner_user_id=?)';
    const batch = [
      "DELETE FROM mail_body_objects WHERE entity_type='draft' AND entity_id="+selected,
      'DELETE FROM workspace_drafts WHERE id='+selected,
      'DELETE FROM workspace_draft_create_operations WHERE operation_id=? AND owner_user_id=?'
    ].map(sql => ({ sql,params: [operationId,ownerUserId] }));
    const response = await request.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',{ data: { batch } });
    expect((await response.json()).result.map((r: { success: boolean }) => r.success)).toEqual([true,true,true]);
  }
});

test('manages typed draft files and reconciles on the local Worker', async ({ page,baseURL },info) => {
  test.skip(info.project.name !== 'desktop','Synthetic local attachment contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const base = '/api/workspace/composition/v1';
  const endpoint = base+'/attachments';
  const { request } = page;
  const post = (data: Buffer) => request.post(endpoint,{ headers: { origin,'content-type': 'application/octet-stream' },data });
  expect((await post(Buffer.alloc(4))).status()).toBe(401);
  await login(page);
  expect((await request.post(endpoint,{ headers: { origin },data: {} })).status()).toBe(415);
  expect((await post(Buffer.alloc(4))).status()).toBe(400);
  const created = await mutateLocal(page,'/api/workspace/drafts','POST',{
    subject: 'Files',body: 'Unchanged',senderAddressId: primaryAddressId,bcc: ['hidden@example.test']
  });
  const { id,ownerUserId } = created.data.receipt;
  const target = { id,entityKind: 'draft',folder: 'drafts',addressId: primaryAddressId,domainId: '00000000-0000-4000-8000-000000000011' };
  const select = async () => {
    const response = await request.post(base+'/selection',{ headers: { origin },data: { ownerUserId,target } });
    expect(response.status(),await response.text()).toBe(200);
    return (await response.json()).data;
  };
  const sum = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const commit = async (change: { action: string } & Record<string,unknown>,payload = Buffer.alloc(0)) => {
    const { revision,updatedAt,attachmentRevision,bodyRevision,attachments } = await select();
    const operationId = Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
    const meta = Buffer.from(JSON.stringify({ ownerUserId,target,revision,operationId,expectedUpdatedAt: updatedAt,
      attachmentRevision,bodyRevision,attachments,change }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(meta.length);
    const data = Buffer.concat([prefix,meta,payload]);
    const lookup = () => request.get(endpoint+'?entityKind=draft&folder=drafts&id='+encodeURIComponent(id),
      { headers: { 'x-composition-operation-id': operationId,'x-composition-request-sha256': sum(data) } });
    expect((await lookup()).status()).toBe(404);
    const response = await post(data);
    expect(response.status(),await response.text()).toBe(200);
    expect(await response.text()).not.toMatch(/hidden@example|outbound\/|filename|token_hash|sha256":/u);
    const { operation } = (await response.json()).data;
    expect(operation).toMatchObject({ version: 1,operationId,requestSha256: sum(data),ownerUserId,id,
      attachmentRevision: attachmentRevision+1,bodyRevision,action: change.action,outcome: 'committed' });
    expect((await (await lookup()).json()).data.operation).toEqual(operation);
    expect((await (await post(data)).json()).data.operation).toEqual(operation);
    return operation.attachmentId;
  };
  try {
    const data = Buffer.from([0,255,1,128]);
    const attachmentId = await commit({ action: 'add',filename: '合成🙂.bin',contentType: 'application/octet-stream',
      size: data.length,sha256: sum(data) },data);
    expect((await select()).attachments).toMatchObject([{ id: attachmentId,sha256: sum(data) }]);
    await commit({ action: 'rename',attachmentId,filename: 'new.bin' });
    expect((await select()).attachments).toMatchObject([{ id: attachmentId,filename: 'new.bin',sha256: sum(data) }]);
    await commit({ action: 'remove',attachmentId });
    expect(await select()).toMatchObject({ attachmentRevision: 3,attachments: [],hasBcc: true,body: 'Unchanged' });
  } finally {
    const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
    const response = await request.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',
      { data: { batch: ["DELETE FROM workspace_attachments WHERE relation_type='draft' AND message_id=?",
        'DELETE FROM workspace_draft_file_operations WHERE draft_id=?','DELETE FROM workspace_drafts WHERE id=?']
        .map(sql => ({ sql,params: [id] })) } });
    expect((await response.json()).result.map((r: { success: boolean }) => r.success)).toEqual([true,true,true]);
  }
});

test('exports verified binary files only from current Sent on the local Worker', async ({ page,baseURL },info) => {
  test.skip(info.project.name!=='desktop','Synthetic authenticated Worker export.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const { request } = page;
  const message = 'binary-'+crypto.randomUUID();
  const attachment = crypto.randomUUID();
  const path = '/api/workspace/messages/'+message+'/attachments/'+attachment+'/export/v4?';
  expect((await request.get(path)).status()).toBe(401);
  await login(page);
  const draft = await mutateLocal(page,'/api/workspace/drafts','POST',{
    subject: 'Synthetic export',body: 'Local',senderAddressId: primaryAddressId
  });
  const { id,updatedAt,ownerUserId } = draft.data.receipt;
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
  const sql = async (...batch: { sql: string; params: string[] }[]) => {
    const response = await request.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',{ data: { batch } });
    expect((await response.json()).result.map((r: { success: boolean }) => r.success)).toEqual(batch.map(() => true));
  };
  const data = Buffer.from([137,80,78,71,13,10,26,10,0,255,1]);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const query = new URLSearchParams({ ownerUserId,entityKind: 'message',folder: 'sent',
    addressId: primaryAddressId,domainId: '00000000-0000-4000-8000-000000000011' });
  const endpoint = path+query+'&mode=';
  try {
    const uploaded = await request.put('/api/workspace/drafts/'+id+'/attachments/'+attachment+'?'+new URLSearchParams({
      entityKind: 'draft',folder: 'drafts',filename: '样本.png',size: String(data.length),expectedUpdatedAt: updatedAt,
      bodyRevision: 'null',attachmentRevision: '0'
    }),{ data,headers: { origin,'content-type': 'image/png','x-flaremail-sha256': sha256 } });
    expect(uploaded.status(),await uploaded.text()).toBe(200);
    // Simulate only the committed relation transfer, never invoke send.
    await sql({ sql: `INSERT INTO workspace_messages(id,user_id,folder,from_name,from_email,to_name,to_email,
      sent_at,sender_address_id) SELECT ?,owner_user_id,'sent','Test',email,'Recipient','recipient@example.test',
      '2026-08-13T08:00:00Z',id FROM mail_addresses WHERE id=?`,params: [message,primaryAddressId] },
    { sql: "UPDATE workspace_attachments SET relation_type='message',message_id=? WHERE id=? AND message_id=?",
      params: [message,attachment,id] });
    const meta = await request.get(endpoint+'metadata');
    expect(meta.status(),await meta.text()).toBe(200);
    const file = (await meta.json()).data;
    expect(file).toMatchObject({ ownerUserId,id: message,folder: 'sent',attachmentId: attachment,version: 4,
      addressId: primaryAddressId,sha256,filename: '样本.png',size: data.length });
    const headers = { 'x-attachment-revision': file.exportRevision,'x-attachment-sha256': sha256 };
    const get = () => request.get(endpoint+'download',{ headers });
    expect((await request.get(endpoint+'download')).status()).toBe(400);
    const returned = await get();
    expect(returned.status()).toBe(200);
    expect(returned.headers()).toMatchObject({ 'content-type': 'application/octet-stream','content-length': String(data.length),
      'content-digest': 'sha-256=:'+Buffer.from(sha256,'hex').toString('base64')+':','x-content-type-options': 'nosniff',
      'x-attachment-revision': file.exportRevision,'cache-control': 'private, no-store' });
    expect(await returned.body()).toEqual(data);
    await sql({ sql: "UPDATE workspace_messages SET archived_at='now' WHERE id=?",params: [message] });
    expect((await get()).status()).toBe(404);
    expect((await request.get(endpoint+'metadata')).status()).toBe(404);
  } finally {
    await sql({ sql: 'DELETE FROM workspace_attachments WHERE id=?',params: [attachment] },
      { sql: 'DELETE FROM workspace_messages WHERE id=?',params: [message] },
      { sql: 'DELETE FROM workspace_drafts WHERE id=?',params: [id] });
  }
});

test('confirms one frozen draft through a fake-only local Worker and reconciles by digest', async ({ page,baseURL },info) => {
  test.skip(info.project.name!=='desktop','Isolated confirmed send contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const config = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
  expect(config.vars).toMatchObject({ APP_ENV: 'development',ALLOW_FAKE_SERVICES: 'true',OUTBOUND_PROVIDER: 'demo' });
  const { request } = page;
  const base = '/api/workspace/composition/v1',endpoint = base+'/send';
  const post = (path: string,data: unknown) => request.post(path,{ headers: { origin,'content-type': 'application/json' },
    data: typeof data==='string'?data:JSON.stringify(data) });
  expect((await post(endpoint,{})).status()).toBe(401);
  expect((await post(endpoint+'/preflight',{})).status()).toBe(401);
  expect((await request.get(endpoint)).status()).toBe(401);
  await login(page);
  const { ownerUserId,senders } = (await (await request.get(base+'/create/senders')).json()).data;
  const from = senders.find((s: { addressId: string }) => s.addressId===primaryAddressId);
  const bcc = [{ name: '',email: 'private@example.test' }];
  const created = await post(base+'/create',{ ownerUserId,from,operationId: Math.floor(Date.now()/1000)+'.'+crypto.randomUUID(),
    subject: 'Frozen',body: '本地合成🙂'.repeat(22000),to: [{ name: '',email: 'friend@example.test' }],cc: [],bcc });
  expect(created.status()).toBe(200);
  const { id } = (await created.json()).data.operation;
  const target = { id,entityKind: 'draft',folder: 'drafts',addressId: from.addressId,domainId: from.domainId };
  const select = async () => (await (await post(base+'/selection',{ ownerUserId,target })).json()).data;
  const before = await select();
  const payload = Buffer.from([0,1,255,42]);
  const sum = (data: Buffer|string) => createHash('sha256').update(data).digest('hex');
  const meta = Buffer.from(JSON.stringify({ ownerUserId,target,revision: before.revision,expectedUpdatedAt: before.updatedAt,
    attachmentRevision: 0,bodyRevision: before.bodyRevision,attachments: [],operationId: Math.floor(Date.now()/1000)+'.'+crypto.randomUUID(),
    change: { action: 'add',filename: 'file.bin',contentType: 'application/octet-stream',size: payload.length,sha256: sum(payload) } }));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(meta.length);
  const add = await request.post(base+'/attachments',{ headers: { origin,'content-type': 'application/octet-stream' },
    data: Buffer.concat([prefix,meta,payload]) });
  expect(add.status(),await add.text()).toBe(200);
  const { revision,updatedAt,bodyRevision,attachmentRevision,attachments } = await select();
  const operationId = 'confirmed-v1.'+crypto.randomUUID();
  const pins = { ownerUserId,target,operationId,revision,expectedUpdatedAt: updatedAt,bodyRevision,attachmentRevision,
    attachmentIds: [attachments[0].id],bcc };
  expect((await post(endpoint+'/preflight',{ ...pins,bcc: [] })).status()).toBe(409);
  const pre = await post(endpoint+'/preflight',pins);
  expect(pre.status(),pre.status()===200?'':await pre.text()).toBe(200);
  expect(await pre.text()).not.toContain('private@example.test');
  const { preview } = (await pre.json()).data;
  expect(preview).toMatchObject({ simulation: true,bccCount: 1,attachments: [{ sha256: sum(payload) }] });
  const raw = JSON.stringify({ ...pins,confirm: true,previewSha256: preview.previewSha256 });
  const get = () => request.get(endpoint+'?entityKind=draft&folder=drafts&id='+id,
    { headers: { 'x-composition-operation-id': operationId,'x-composition-request-sha256': sum(raw) } });
  expect((await get()).status()).toBe(404);
  expect((await request.post(endpoint,{ headers: { origin: 'https://foreign.invalid' },data: {} })).status()).toBe(403);
  const pair = await Promise.all([post(endpoint,raw),post(endpoint,raw)]);
  for (const response of pair) {
    expect(response.status(),await response.text()).toBe(200);
    expect(await response.text()).not.toMatch(/@|file\.bin|provider|synthetic|Frozen/u);
  }
  const receipt = (await (await get()).json()).data.operation;
  expect(receipt).toMatchObject({ outcome: 'accepted',simulation: true,messageId: id,requestSha256: sum(raw),retryAllowed: false });
  expect((await (await post(endpoint,raw)).json()).data.operation).toEqual(receipt);
  expect((await post(endpoint,raw+' ')).status()).toBe(409);
  expect((await post('/api/workspace/messages/'+id+'/retry',{})).status()).toBe(409);
  const db = await request.post('/cdn-cgi/local/explorer/api/d1/database/'+config.databaseId+'/raw',
    { data: { batch: [{ sql: `SELECT count(*) FROM workspace_delivery_attempts a JOIN workspace_messages m ON m.id=a.message_id
        JOIN mail_body_objects b ON b.id=m.body_object_id JOIN workspace_attachments f ON f.message_id=m.id
        WHERE a.message_id=? AND a.provider='fake' AND a.status='submitted' AND b.state='active' AND f.relation_type='message'`,
      params: [id] }] } });
  expect((await db.json()).result[0].results.rows).toEqual([[1]]);
});

test('moves typed mail through category, atomic Trash and restore on the local Worker', async ({ page,baseURL },info) => {
  test.skip(info.project.name!=='desktop','Local Worker organization contract.');
  const origin = new URL(baseURL!).origin;
  expect(origin).toMatch(/^http:\/\/(?:127\.0\.0\.1|localhost):[0-9]+$/u);
  const api = '/api/workspace/organization/v1',restore = '/api/workspace/trash/restore/v1';
  const { request } = page;
  const post = (data: unknown,path = api) => request.post(path,{
    headers: { origin,'content-type': 'application/json' },data: typeof data==='string'?data:JSON.stringify(data) });
  expect((await post({ action: 'trash' },api+'/selection')).status()).toBe(401);
  await login(page);
  const { databaseId } = JSON.parse(readFileSync(new URL('../../cloudflare.local.json',import.meta.url),'utf8'));
  const sql = async (statement: string,params: string[] = []) => {
    const response = await request.post('/cdn-cgi/local/explorer/api/d1/database/'+databaseId+'/raw',
      { data: { batch: [{ sql: statement,params }] } });
    expect((await response.json()).result[0].success).toBe(true);
  };
  const { ownerUserId,senders } = (await (await request.get('/api/workspace/composition/v1/create/senders')).json()).data;
  const address = senders.find((s: { addressId: string }) => s.addressId===primaryAddressId);
  const ids = Array.from({ length: 8 },(_,i) => 'e4-inbound-'+i);
  const targets = ids.map(id => ({ id: 'email:'+id,entityKind: 'inbound',folder: 'inbox',
    addressId: primaryAddressId,domainId: address.domainId,addressEmail: address.email }));
  const scope = { section: 'inbox',category: 'all',labelId: null };
  const keys: string[] = [];
  const op = () => {
    const key = Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
    keys.push(key);
    return key;
  };
  const review = async (action: string,category: string|null) => {
    const selection = { ownerUserId,action,category,scope,targets };
    const response = await post(selection,api+'/selection');
    expect(response.status(),await response.text()).toBe(200);
    expect(await response.text()).not.toMatch(/private-body|raw_key|snapshot|token_hash|private-sender/u);
    const { items } = (await response.json()).data;
    return { ...selection,operationId: op(),targets: targets.map((t,i) => ({ ...t,revision: items[i].revision })) };
  };
  try {
    await sql(`INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",subject,raw_key,text_body,
        mail_address_id,mail_domain_id,recipient_status,ai_inbox_category)
      SELECT j.value,a.owner_user_id,'private-sender@example.test',a.email,'2026-08-13T12:00:00Z','分类','unused-'||j.value,
        'private-body',a.id,a.domain_id,'managed','updates' FROM mail_addresses a,json_each(?) j WHERE a.id=?`,
      [JSON.stringify(ids),primaryAddressId]);
    const older = await review('setCategory','primary');
    const support = senders.find((s: { addressId: string }) => s.addressId===supportAddressId);
    const other = { ...targets[7],addressId: support.addressId,addressEmail: support.email };
    const mixed = { ownerUserId,action: 'setCategory',category: 'primary',scope,targets: [...targets.slice(0,7),other] };
    expect((await post(mixed,api+'/selection')).status()).toBe(400);
    expect((await post({ ...older,operationId: op(),targets: [...older.targets.slice(0,7),
      { ...other,revision: older.targets[7].revision }] })).status()).toBe(400);
    for (const category of ['security',null]) {
      await mutateLocal(page,'/api/workspace/mailbox/categories','PATCH',{
        ids: [targets[0].id],category,scope: { section: 'inbox',identityFilter: null,category: 'all' }
      });
    }
    expect((await post(older)).status()).toBe(409);
    for (const category of ['primary',null]) {
      const result = await post(await review('setCategory',category));
      expect(result.status(),await result.text()).toBe(200);
      expect((await result.json()).data.operation).toMatchObject({ action: 'setCategory',affected: 8 });
    }
    const lookup = (operationId: string,bytes: string) => request.get(api,{ headers: {
      'x-organization-operation-id': operationId,
      'x-organization-request-sha256': createHash('sha256').update(bytes).digest('hex') } });
    const guarded = await review('trash',null);
    await sql(`CREATE TRIGGER e4_stop AFTER INSERT ON workspace_email_states WHEN NEW.email_message_id='e4-inbound-7'
      AND NEW.deleted_at IS NOT NULL BEGIN UPDATE workspace_email_states SET quarantined_at='now' WHERE id=NEW.id; END`);
    const blocked = await post(guarded);
    expect(blocked.status(),await blocked.text()).toBe(409);
    expect((await lookup(guarded.operationId,JSON.stringify(guarded))).status()).toBe(404);
    await sql('DROP TRIGGER e4_stop');
    const command = await review('trash',null),raw = JSON.stringify(command);
    const requestSha256 = createHash('sha256').update(raw).digest('hex');
    const pair = await Promise.all([post(raw),post(raw)]);
    for (const result of [...pair,await lookup(command.operationId,raw)]) {
      expect(result.status(),await result.text()).toBe(200);
      expect((await result.json()).data.operation).toMatchObject({
        action: 'trash',outcome: 'committed',affected: 8,requestSha256,operationId: command.operationId });
    }
    expect((await post(raw+' ')).status()).toBe(409);
    const trash = (await (await request.get(restore+'?limit=40')).json()).data.items;
    const selected = trash.filter((v: { id: string }) => targets.some(t => t.id===v.id));
    expect(selected).toHaveLength(8);
    const item = selected[0];
    const path = restore+'?folder=trash&entityKind=inbound&id='+encodeURIComponent(item.id);
    const undone = await post({ operationId: op(),ownerUserId,revision: item.revision },path);
    expect(undone.status(),await undone.text()).toBe(200);
    expect((await post({ ...command,operationId: op() })).status()).toBe(409);
    expect((await lookup(command.operationId,raw)).status()).toBe(200);
  } finally {
    await sql('DROP TRIGGER IF EXISTS e4_stop');
    await sql('DELETE FROM workspace_email_states WHERE email_message_id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
    await sql('DELETE FROM email_messages WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
    for (const table of ['workspace_organization_operations','workspace_trash_restore_operations']) {
      await sql('DELETE FROM '+table+' WHERE operation_id IN (SELECT value FROM json_each(?))',[JSON.stringify(keys)]);
    }
  }
});

test('explicit reader intent survives deferred verification of an unopened mobile preview', async ({ page, consoleErrors }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('flaremail-layout-v1', JSON.stringify({ readingLayout: 'split' }));
  });
  await login(page);
  const message = (await readMessages(page)).find(item => item.id === 'e2e-bulk-06')!;
  const path = '/api/workspace/messages/' + message.id;
  const flags = path + '/flags';
  await mutateLocal(page, flags, 'PATCH', { read: false });
  const gate = Promise.withResolvers<void>();
  const writes: boolean[] = [];
  const matches = (url: URL) => url.pathname === path;
  let checks = 0;
  await page.route(matches, async route => {
    checks++;
    await gate.promise;
    await route.continue().catch(() => {});
  });
  page.on('request', request => {
    if (new URL(request.url()).pathname === flags && request.method() === 'PATCH') writes.push(request.postDataJSON().read);
  });
  try {
    await page.goto('/?folder=inbox&q=' + encodeURIComponent('subject:"E2E Bulk 06"'));
    const target = row(page, message.subject).locator('.mail-list-item-button');
    await expect(target).toBeVisible();
    const refreshed = page.waitForResponse(response => mailboxResponse(response, 'all'));
    await page.evaluate(() => {
      const channel = new BroadcastChannel('flaremail-workspace-v1');
      channel.postMessage({ type: 'mailbox-refresh' });
      channel.close();
    });
    await (await refreshed).finished();
    await expect(target).toBeVisible();
    expect([checks, writes.length]).toEqual([0, 0]);
    await target.click();
    await expect.poll(() => checks).toBe(1);
    expect(writes).toEqual([]);
    const marked = page.waitForResponse(response => new URL(response.url()).pathname === flags && response.ok());
    gate.resolve();
    await (await marked).finished();
    await expect(page.getByRole('heading', { level: 1, name: message.subject, exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([true]);
    await assertNoConsoleErrors(consoleErrors);
  } finally {
    gate.resolve();
    await page.unroute(matches);
    await mutateLocal(page, flags, 'PATCH', { read: message.read });
  }
});

test('explicit reader intent never auto-reads a default preview or system replacement', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.includes('desktop'), 'Uses the desktop split preview.');
  await login(page);
  const inbox = await readMessages(page);
  // A tied server ordering can change after a reload or flag update. Seed
  // the small leading fixture set, then bind the assertion to the actual
  // rendered preview rather than assuming a raw API order or subject.
  const seeds = inbox.slice(0, 8);
  const flags = (id: string) => '/api/workspace/messages/' + encodeURIComponent(id) + '/flags';
  const setRead = (id: string, read: boolean | undefined) => mutateLocal(page, flags(id), 'PATCH', { read });
  await mutateLocal(page, '/api/workspace/mailbox/mutate', 'POST', {
    action: 'unread', ids: seeds.map(message => message.id), threadKeys: [],
    scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
  });
  const writes: { path: string; read: boolean }[] = [];
  page.on('request', request => {
    if (request.method() !== 'PATCH' || !request.url().endsWith('/flags')) return;
    const read = request.postDataJSON()?.read;
    if (typeof read === 'boolean') writes.push({ path: new URL(request.url()).pathname, read });
  });
  const detail = page.getByRole('region', { name: '邮件详情' });
  let first: Message | undefined;
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '显示分栏预览', exact: true }).click();
    const heading = detail.getByRole('heading', { level: 1 });
    await expect(heading).toBeVisible();
    const subject = (await heading.innerText()).trim();
    const selected = seeds.find(message => message.subject === subject);
    expect(selected, 'Default preview must be one of the seeded unread fixtures').toBeTruthy();
    const chosen = selected!;
    first = chosen;
    const target = row(page, chosen.subject);
    await target.getByRole('checkbox').check();
    await page.getByRole('button', { name: '取消选择', exact: true }).click();
    await target.getByRole('button', { name: new RegExp(chosen.subject, 'u') }).first().focus();
    await page.getByRole('button', { name: '刷新邮件列表', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '邮件列表已刷新。' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([]);
    expect((await readMessages(page)).find(message => message.id === chosen.id)?.read).toBe(false);
    const opened = page.waitForResponse(response => new URL(response.url()).pathname === flags(chosen.id) && response.ok());
    await target.getByRole('button', { name: new RegExp(chosen.subject, 'u') }).first().click();
    await opened;
    await detail.getByRole('button', { name: '标为未读', exact: true }).click();
    await expect(detail.getByRole('button', { name: '标为已读', exact: true })).toBeVisible();
    await target.getByRole('button', { name: new RegExp(chosen.subject, 'u') }).first().click();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([{ path: flags(chosen.id), read: true }, { path: flags(chosen.id), read: false }]);
    await openFolder(page, '已发送');
    await openFolder(page, '收件箱');
    await expect(detail.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toHaveLength(2);
    const reopened = page.waitForResponse(response => new URL(response.url()).pathname === flags(chosen.id) && response.ok());
    await target.getByRole('button', { name: new RegExp(chosen.subject, 'u') }).first().click();
    await reopened;
    await detail.getByRole('button', { name: '归档', exact: true }).click();
    await expect(row(page, chosen.subject)).toHaveCount(0);
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([{ path: flags(chosen.id), read: true }, { path: flags(chosen.id), read: false }, { path: flags(chosen.id), read: true }]);
    for (const seed of seeds.filter(message => message.id !== chosen.id)) {
      expect((await readMessages(page)).find(message => message.id === seed.id)?.read).toBe(false);
    }
  } finally {
    if (first) await restoreArchivedFixture(page, first.id);
    for (const seed of seeds) await setRead(seed.id, seed.read);
  }
});

test('explicit reader intent waits for foreground on a legal off-category deep link', async ({ page }) => {
  await login(page);
  const id = 'e2e-inbox-message';
  const original = (await readMessages(page)).find(message => message.id === id)!;
  const flags = '/api/workspace/messages/' + id + '/flags';
  await mutateLocal(page, flags, 'PATCH', { read: false });
  // Deterministic synthetic visibility event; the actual browser still fetches
  // and renders the real local Worker/D1/R2 detail, including off-page links.
  await page.addInitScript(() => {
    let hidden = true;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.addEventListener('e2e-activate-reader', () => {
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
  const writes: boolean[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === flags) writes.push(request.postDataJSON()?.read);
  });
  try {
    await page.goto('/?folder=inbox&category=forums&message=' + id, { waitUntil: 'domcontentloaded' });
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([]);
    expect((await readMessages(page)).find(message => message.id === id)?.read).toBe(false);
    const opened = page.waitForResponse(response => new URL(response.url()).pathname === flags && response.ok());
    await page.evaluate(() => document.dispatchEvent(new Event('e2e-activate-reader')));
    await opened;
    await expect(detail.getByRole('button', { name: '标为未读', exact: true })).toBeVisible();
    await page.evaluate(() => document.dispatchEvent(new Event('e2e-activate-reader')));
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([true]);
    expect((await readMessages(page)).find(message => message.id === id)?.read).toBe(true);
  } finally {
    await mutateLocal(page, flags, 'PATCH', { read: original.read });
  }
});

test('explicit reader intent does not auto-read real trash or an is:trash search result', async ({ page }) => {
  await login(page);
  const id = 'e2e-inbox-message';
  const original = (await readMessages(page)).find(message => message.id === id)!;
  const flags = '/api/workspace/messages/' + id + '/flags';
  const headers = { origin: new URL(page.url()).origin };
  await mutateLocal(page, flags, 'PATCH', { read: false });
  const trashed = await page.request.delete('/api/workspace/messages/' + id, { headers });
  expect(trashed.status()).toBe(200);
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && request.url().endsWith('/flags')) writes.push(new URL(request.url()).pathname);
  });
  try {
    await page.goto('/?folder=trash', { waitUntil: 'domcontentloaded' });
    await row(page, original.subject).getByRole('button', { name: new RegExp(original.subject, 'u') }).first().click();
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([]);
    await page.goto('/?folder=inbox&q=is%3Atrash', { waitUntil: 'domcontentloaded' });
    await row(page, original.subject).getByRole('button', { name: new RegExp(original.subject, 'u') }).first().click();
    await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([]);
  } finally {
    const restored = await page.request.post('/api/workspace/trash/' + id, { headers });
    expect(restored.status()).toBe(200);
    expect((await readMessages(page)).find(message => message.id === id)?.read).toBe(false);
    await mutateLocal(page, flags, 'PATCH', { read: original.read });
  }
});

test('explicit reader intent preserves manual unread on a standalone return until actual reopening', async ({ page }) => {
  await login(page);
  const id = 'e2e-inbox-message';
  const original = (await readMessages(page)).find(message => message.id === id)!;
  const flags = '/api/workspace/messages/' + id + '/flags';
  await mutateLocal(page, flags, 'PATCH', { read: false });
  const writes: boolean[] = [];
  page.on('request', request => {
    if (request.method() === 'PATCH' && new URL(request.url()).pathname === flags) writes.push(request.postDataJSON()?.read);
  });
  try {
    const opened = page.waitForResponse(response => new URL(response.url()).pathname === flags && response.ok());
    await page.goto('/messages/' + id, { waitUntil: 'domcontentloaded' });
    await opened;
    await expect(page.getByRole('heading', { name: original.subject, exact: true })).toBeVisible();
    const unread = page.waitForResponse(response => new URL(response.url()).pathname === flags && response.ok());
    await page.getByRole('button', { name: '标为未读', exact: true }).click();
    await unread;
    await expect(page.getByRole('button', { name: '标为已读', exact: true })).toBeVisible();
    await page.getByRole('link', { name: '返回工作台', exact: true }).click();
    const detail = page.getByRole('region', { name: '邮件详情' });
    await expect(detail.getByRole('heading', { name: original.subject, exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(writes).toEqual([true, false]);
    expect((await readMessages(page)).find(message => message.id === id)?.read).toBe(false);
    await openFolder(page, '已发送');
    await openFolder(page, '收件箱');
    const reopened = page.waitForResponse(response => new URL(response.url()).pathname === flags && response.ok());
    await row(page, original.subject).getByRole('button', { name: new RegExp(original.subject, 'u') }).first().click();
    await reopened;
    expect(writes).toEqual([true, false, true]);
  } finally {
    await mutateLocal(page, flags, 'PATCH', { read: original.read });
  }
});
