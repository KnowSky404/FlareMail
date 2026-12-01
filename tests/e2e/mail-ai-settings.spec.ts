import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { test, expect, login, assertNoHorizontalOverflow, assertNoConsoleErrors } from './fixtures';
import type { MailAiProviderSettingsAction, MailAiProviderSettingsView } from '../../src/lib/domain/mail/ai';

const providerPath = '**/api/workspace/ai/settings/providers';

function emptySettings(): MailAiProviderSettingsView {
  return {
    settings: { enabled: false, automaticClassification: false, summaryLanguage: 'auto', backgroundLanguage: 'zh-CN' },
    providers: [], defaultProviderId: null, strategy: 'default-only', canSave: true, revision: '', source: 'server'
  };
}

async function mockSettings(page: Page, initial = emptySettings()) {
  const state = structuredClone(initial);
  const writes: MailAiProviderSettingsAction[] = [];
  let rejectNextWrite = false;
  let newProviderId = 0;
  await page.route(providerPath, async (route) => {
    if (route.request().method() === 'PATCH') {
      const body: MailAiProviderSettingsAction = route.request().postDataJSON();
      if (rejectNextWrite || body.revision !== state.revision) {
        rejectNextWrite = false;
        await route.fulfill({ status: 409, json: { ok: false, error: { code: 'AI_SETTINGS_CONFLICT', message: 'Changed.' } } });
        return;
      }
      writes.push(body);
      state.revision = String(writes.length);
      state.source = 'workspace';
      if (body.action === 'save-settings') {
        state.settings = body.settings;
        state.strategy = body.strategy;
        state.defaultProviderId = body.defaultProviderId;
      } else if (body.action === 'save-provider') {
        const { apiKey, clearApiKey, id, ...fields } = body.provider;
        const existing = state.providers.find((provider) => provider.id === id);
        const provider = {
          ...fields,
          id: id ?? `provider-${++newProviderId}`,
          hasApiKey: !clearApiKey && (Boolean(apiKey) || Boolean(existing?.hasApiKey))
        };
        if (existing) Object.assign(existing, provider);
        else state.providers.push(provider);
      } else {
        state.providers = state.providers.filter((provider) => provider.id !== body.providerId);
      }
      if (!state.providers.some((provider) => provider.id === state.defaultProviderId && provider.enabled)) {
        state.defaultProviderId = state.providers.find((provider) => provider.enabled)?.id ?? null;
      }
    }
    await route.fulfill({ json: { ok: true, data: state, requestId: 'ai-settings-fixture' } });
  });
  return { state, writes, conflictNextWrite() { rejectNextWrite = true; } };
}

async function openAiSettings(page: Page) {
  await login(page);
  await page.goto('/?folder=settings&tab=ai', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('tab', { name: 'AI 设置', exact: true })).toHaveAttribute('aria-selected', 'true');
  return page.getByRole('tabpanel', { name: 'AI 设置', exact: true });
}

test('AI provider dialogs, default routing, and the top save preserve drafts and keep keys private', async ({ page, consoleErrors }, info) => {
  const { state, writes } = await mockSettings(page);
  let providerCalls = 0;
  await page.route('**/api/workspace/messages/*/ai*', async (route) => {
    if (route.request().method() === 'POST') providerCalls++;
    await route.fulfill({ json: { ok: true, data: { status: 'disabled', analysis: null } } });
  });
  const panel = await openAiSettings(page);
  const add = panel.getByRole('button', { name: '添加服务商', exact: true });
  const routing = panel.getByRole('button', { name: '路由与行为', exact: true });
  const save = panel.getByRole('button', { name: '保存设置', exact: true });
  const list = panel.getByRole('table', { name: 'AI 服务商', exact: true });
  await expect(routing).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByRole('button', { name: 'AI 服务商', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.locator('header').filter({ has: page.getByRole('heading', { name: 'AI 设置', exact: true }) }).getByRole('button', { name: '保存设置', exact: true })).toBeVisible();

  await mkdir('/tmp/flaremail-ai-settings-evidence', { recursive: true });
  await routing.click();
  await panel.getByRole('combobox', { name: '摘要语言', exact: true }).selectOption('custom');
  await save.click();
  await expect(panel.getByRole('alert')).toContainText('请输入有效的语言代码');
  expect(writes).toHaveLength(0);
  const customLanguage = panel.getByRole('textbox', { name: /^语言代码/u });
  await customLanguage.fill('zh-tw');
  await page.getByRole('tab', { name: '通知', exact: true }).click();
  await page.getByRole('tab', { name: 'AI 设置', exact: true }).click();
  await expect(routing).toHaveAttribute('aria-expanded', 'false');
  await routing.click();
  await expect(customLanguage).toHaveValue('zh-tw');

  async function addProvider(name: string, url: string, format: 'chat-completions' | 'responses') {
    await add.click();
    const dialog = page.getByRole('dialog', { name: '添加服务商', exact: true });
    await expect(dialog.getByRole('textbox', { name: /^服务商名称/u })).toBeFocused();
    await dialog.getByLabel(/^服务商名称/u).fill(name);
    await dialog.getByLabel(/^API 基础地址/u).fill(url);
    await dialog.getByLabel(/^模型名称/u).fill(`${name}-model`);
    await dialog.getByRole('combobox', { name: '接口格式', exact: true }).selectOption(format);
    await dialog.getByLabel(/^API Key/u).fill('synthetic-provider-key');
    await dialog.getByRole('button', { name: '保存服务商', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
  }

  await addProvider('Primary', 'https://primary.example.com/v1', 'responses');
  await addProvider('Secondary', 'https://secondary.example.com/v1', 'chat-completions');
  await expect(customLanguage).toHaveValue('zh-tw');
  await expect(list.getByRole('row').filter({ hasText: 'Primary-model' })).toContainText('默认');
  await expect(list.getByRole('row').filter({ hasText: 'Secondary-model' })).not.toContainText('默认');
  await routing.click();
  await page.screenshot({ path: `/tmp/flaremail-ai-settings-evidence/${info.project.name}-providers.png` });
  expect(writes[0]).toMatchObject({ action: 'save-provider', provider: { apiFormat: 'responses', apiKey: 'synthetic-provider-key' } });
  expect(writes[1]).toMatchObject({ action: 'save-provider', provider: { apiFormat: 'chat-completions', apiKey: 'synthetic-provider-key' } });

  const secondaryActions = list.getByRole('button', { name: 'Secondary 的服务商操作', exact: true });
  await secondaryActions.press('ArrowDown');
  await page.getByRole('menuitem', { name: '设为默认', exact: true }).click();
  await expect(panel.getByRole('combobox', { name: '默认服务商', exact: true })).toHaveValue('provider-2');
  await panel.getByRole('combobox', { name: '路由策略', exact: true }).selectOption('round-robin');
  await expect(panel.getByText('一次分析只会使用一个服务商', { exact: false })).toBeVisible();
  await panel.getByRole('switch', { name: '启用 AI 邮件辅助', exact: true }).click();
  const classification = panel.getByRole('switch', { name: '自动分类新邮件', exact: true });
  await expect(classification).toBeDisabled();
  await save.click();
  await expect(panel.getByText('已保存，立即生效。', { exact: true })).toBeVisible();
  await expect(list.getByRole('row').filter({ hasText: 'Secondary-model' })).toContainText('默认');
  expect(writes[2]).toMatchObject({ action: 'save-settings', defaultProviderId: 'provider-2', strategy: 'round-robin', settings: { enabled: true, summaryLanguage: 'zh-TW', backgroundLanguage: 'zh-CN' } });
  await classification.click();
  await save.click();
  await expect(panel.getByText('已保存，立即生效。', { exact: true })).toBeVisible();
  expect(state.settings.automaticClassification).toBe(true);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(routing).toHaveAttribute('aria-expanded', 'false');
  await secondaryActions.click();
  await page.getByRole('menuitem', { name: '编辑服务商', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑服务商', exact: true });
  await expect(edit.getByLabel(/^API Key/u)).toHaveValue('');
  await expect(edit.getByRole('combobox', { name: '接口格式', exact: true })).toHaveValue('chat-completions');
  await page.screenshot({ path: `/tmp/flaremail-ai-settings-evidence/${info.project.name}-provider-dialog.png` });
  await edit.getByLabel(/^模型名称/u).fill('Secondary-updated');
  await edit.getByRole('button', { name: '保存服务商', exact: true }).click();
  await expect(edit).toBeHidden();
  await expect(list.getByRole('row').filter({ hasText: 'Secondary-updated' })).toContainText('默认');
  const editWrite = writes[4];
  expect(editWrite).toMatchObject({ action: 'save-provider', provider: { id: 'provider-2', model: 'Secondary-updated' } });
  if (editWrite.action === 'save-provider') expect(editWrite.provider.apiKey).toBeUndefined();

  await secondaryActions.click();
  await page.getByRole('menuitem', { name: '编辑服务商', exact: true }).click();
  await edit.getByLabel(/^API 基础地址/u).fill('https://other.example.com/v1');
  await edit.getByRole('button', { name: '保存服务商', exact: true }).click();
  await expect(edit.getByText('更换 API 地址时', { exact: false })).toBeVisible();
  await expect(edit.getByLabel(/^API Key/u)).toBeFocused();
  expect(writes).toHaveLength(5);
  await page.keyboard.press('Escape');
  await expect(edit).toBeHidden();
  await expect(secondaryActions).toBeFocused();

  await secondaryActions.click();
  await page.getByRole('menuitem', { name: '删除服务商', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: '删除服务商', exact: true });
  await expect(deleteDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await deleteDialog.getByRole('button', { name: '删除服务商', exact: true }).click();
  await expect(list.getByRole('row').filter({ hasText: 'Secondary-updated' })).toHaveCount(0);
  await expect(list.getByRole('row').filter({ hasText: 'Primary-model' })).toContainText('默认');
  await expect(add).toBeFocused();
  expect(writes[5]).toMatchObject({ action: 'delete-provider', providerId: 'provider-2' });
  expect(providerCalls).toBe(0);

  await page.emulateMedia({ colorScheme: 'dark' });
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('#settings-panel-ai').analyze()).violations).toEqual([]);
  await page.screenshot({ path: `/tmp/flaremail-ai-settings-evidence/${info.project.name}-dark.png` });
  await assertNoConsoleErrors(consoleErrors);
});

test('AI settings fail closed while preserving read-only server configuration', async ({ page, consoleErrors }) => {
  const { writes } = await mockSettings(page, {
    ...emptySettings(), canSave: false, defaultProviderId: 'server',
    providers: [{ id: 'server', name: 'Server provider', enabled: true, baseUrl: 'https://server.example.com/v1', model: 'mock-model', apiFormat: 'responses', timeoutMs: 15000, maxInputChars: 16000, hasApiKey: true }]
  });
  const panel = await openAiSettings(page);
  await expect(panel.getByText('配置保存暂不可用', { exact: false })).toBeVisible();
  await expect(panel.getByRole('button', { name: '保存设置', exact: true })).toBeDisabled();
  await expect(panel.getByRole('button', { name: '添加服务商', exact: true })).toBeDisabled();
  const view = panel.getByRole('button', { name: '查看服务商 Server provider', exact: true });
  await view.click();
  const dialog = page.getByRole('dialog', { name: '查看服务商', exact: true });
  await expect(dialog.getByLabel(/^API 基础地址/u)).toHaveValue('https://server.example.com/v1');
  await expect(dialog.getByLabel(/^API 基础地址/u)).toBeDisabled();
  await expect(dialog.getByLabel(/^API Key/u)).toHaveValue('');
  await expect(dialog.getByRole('button', { name: '保存服务商', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(view).toBeFocused();
  expect(writes).toHaveLength(0);
  await assertNoConsoleErrors(consoleErrors);
});

test('AI provider conflict requires refreshing before sending another edit', async ({ page, consoleErrors }) => {
  const { writes, conflictNextWrite } = await mockSettings(page);
  const panel = await openAiSettings(page);
  await panel.getByRole('button', { name: '添加服务商', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '添加服务商', exact: true });
  await dialog.getByLabel(/^服务商名称/u).fill('Pending');
  await dialog.getByLabel(/^API 基础地址/u).fill('https://vendor.example.com/v1');
  await dialog.getByLabel(/^模型名称/u).fill('mock-model');
  await dialog.getByLabel(/^API Key/u).fill('synthetic-provider-key');
  conflictNextWrite();
  const save = dialog.getByRole('button', { name: '保存服务商', exact: true });
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('配置在别处被修改');
  await expect(save).toBeDisabled();
  await expect(dialog.getByLabel(/^API Key/u)).toHaveValue('');
  await dialog.getByRole('button', { name: '重新读取配置', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toHaveLength(0);
  await assertNoConsoleErrors(consoleErrors.filter((message) => !/^Failed to load resource: the server responded with a status of 409(?:\s|$)/u.test(message)));
});

test('Telegram AI summaries accessible consent is independent of short summaries and privacy mode', async ({ page, consoleErrors }, info) => {
  const binding = {
    state: 'active', enabled: true, privacyMode: false, summaryEnabled: false, aiSummaryEnabled: false,
    telegramUsername: 'synthetic_user', telegramDisplayName: 'Synthetic user', candidateExpiresAt: null,
    boundAt: '2026-11-12T00:00:00Z', confirmedAt: '2026-11-12T00:00:00Z', lastSentAt: null, lastErrorCode: null, lastErrorAt: null
  };
  let modelCalls = 0;
  let writes = 0;
  await page.route('**/api/workspace/messages/*/ai*', async (route) => { modelCalls++; await route.abort(); });
  await page.route('**/api/workspace/notifications/telegram/**', async (route) => {
    if (new URL(route.request().url()).pathname.endsWith('/deliveries')) {
      await route.fulfill({ json: { ok: true, data: { deliveries: [], hasMore: false, nextCursor: null } } }); return;
    }
    if (route.request().method() === 'PATCH') {
      writes++;
      Object.assign(binding, route.request().postDataJSON());
      await route.fulfill({ json: { ok: true, data: { settings: binding } } }); return;
    }
    await route.fulfill({ json: { ok: true, data: {
      globalEnabled: true, configReady: true, schemaReady: true, botUsername: 'synthetic_bot', timezone: 'UTC',
      userBound: true, userEnabled: binding.enabled, binding, recentDeliveries: []
    } } });
  });
  await login(page); await page.goto('/?folder=settings&tab=telegram', { waitUntil: 'domcontentloaded' });
  const panel = page.getByRole('tabpanel', { name: 'Telegram 通知', exact: true });
  const notifications = panel.getByRole('button', { name: '通知选项', exact: true });
  await notifications.click();
  const ai = panel.getByRole('switch', { name: '自动生成 AI 摘要', exact: true });
  const summary = panel.getByRole('switch', { name: '包含短摘要', exact: true });
  const privacy = panel.getByRole('switch', { name: '隐私模式', exact: true });
  await expect(ai).toBeDisabled(); await expect(ai).toHaveAttribute('aria-checked', 'false');
  await summary.click();
  await expect(ai).toBeEnabled(); await expect(ai).toHaveAttribute('aria-checked', 'false');
  await ai.focus(); await page.keyboard.press('Space');
  await expect(ai).toHaveAttribute('aria-checked', 'true');
  await expect(panel.getByText('开启即同意', { exact: false })).toBeVisible();
  await privacy.click();
  await expect(ai).toBeDisabled(); await expect(ai).toHaveAttribute('aria-checked', 'true');
  await privacy.click(); await expect(ai).toBeEnabled();
  await summary.click(); await expect(ai).toBeDisabled(); await expect(ai).toHaveAttribute('aria-checked', 'true');
  await summary.click(); await expect(ai).toBeEnabled();
  await ai.click(); await expect(ai).toHaveAttribute('aria-checked', 'false');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await notifications.click();
  await expect(ai).toHaveAttribute('aria-checked', 'false');
  expect(writes).toBe(7); expect(modelCalls).toBe(0);
  await assertNoHorizontalOverflow(page);
  expect((await new AxeBuilder({ page }).include('#settings-panel-telegram').analyze()).violations).toEqual([]);
  await mkdir('/tmp/flaremail-ai-settings-evidence', { recursive: true });
  await page.screenshot({ path: `/tmp/flaremail-ai-settings-evidence/${info.project.name}-telegram.png` });
  await assertNoConsoleErrors(consoleErrors);
});

test('AI settings persist the effective interface language for background follow mode', async ({ page, consoleErrors }) => {
  let backgroundLanguage = 'zh-CN';
  let saves = 0;
  await page.route(providerPath, async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON();
      expect(body.settings.summaryLanguage).toBe('auto');
      expect(body.settings.backgroundLanguage).toBe('en');
      backgroundLanguage = body.settings.backgroundLanguage; saves++;
    }
    await route.fulfill({ json: { ok: true, data: {
      ...emptySettings(), settings: { ...emptySettings().settings, backgroundLanguage }, revision: String(saves), source: 'workspace'
    } } });
  });
  await login(page); await page.goto('/?folder=settings&tab=ai', { waitUntil: 'domcontentloaded' });
  const preferences = page.getByRole('button', { name: '显示偏好', exact: true });
  const mobileNavigation = page.getByRole('button', { name: '打开导航', exact: true });
  await expect(preferences.or(mobileNavigation)).toBeVisible();
  if (await preferences.isVisible()) {
    await preferences.click();
    await page.getByRole('dialog').getByRole('radiogroup', { name: '切换语言' }).getByRole('radio', { name: 'English', exact: true }).click();
  } else {
    await mobileNavigation.click();
    await page.getByRole('navigation', { name: '移动端导航' }).getByRole('combobox', { name: '切换语言', exact: true }).selectOption('en');
  }
  await page.keyboard.press('Escape');
  const panel = page.getByRole('tabpanel', { name: 'AI settings', exact: true });
  const routing = panel.getByRole('button', { name: 'Routing and behavior', exact: true });
  await routing.click();
  await panel.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(panel.getByRole('status')).toContainText('Saved');
  await expect(panel.getByText('current background language: en', { exact: false })).toBeVisible();
  expect(saves).toBe(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await routing.click();
  await expect(panel.getByRole('combobox', { name: 'Summary language', exact: true })).toHaveValue('auto');
  await expect(panel.getByText('current background language: en', { exact: false })).toBeVisible();
  await assertNoConsoleErrors(consoleErrors);
});
