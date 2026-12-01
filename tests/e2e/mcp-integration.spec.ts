import { randomBytes } from 'node:crypto';
import { Client as CurrentMcpClient, StreamableHTTPClientTransport as CurrentMcpTransport } from '@modelcontextprotocol/client';
import { startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { generateKeyPair, SignJWT } from 'jose';
import { E2E_PASSWORD, E2E_USERNAME } from './fixtures';

const settings = '/api/workspace/integrations/mcp';
const chatGptCallback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const chatGptClientId = 'https://chatgpt.com/oauth/client.json';
const assertionType = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const endpointHeaders = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'FlareMail test', version: '1' }
} };

async function save(request: APIRequestContext, origin: string, data: unknown) {
  expect((await request.post(settings, { headers: { Origin: origin }, data })).status()).toBe(200);
}

async function login(page: Page, origin: string) {
  const response = await page.request.post('/api/workspace/session', {
    headers: { Origin: origin },
    data: { username: E2E_USERNAME, password: E2E_PASSWORD, remember: true }
  });
  expect(response.status()).toBe(200);
}

async function approveConsent(page: Page, origin: string, scopes: string,
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic' = 'none', includeState = true,
  redirectUri = origin + '/mcp-test-callback', ownerRegistration = false) {
  const registration = ownerRegistration ? await page.request.post(settings, {
    headers: { Origin: origin },
    data: { action: 'register-client', name: 'Synthetic MCP client', redirectUri }
  }) : await page.request.post('/mcp/register', { data: {
    redirect_uris: [redirectUri], client_name: 'Synthetic MCP client',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: authMethod
  } });
  expect(registration.status()).toBe(201);
  const clientInfo = await registration.json();
  const { client_id, client_secret } = ownerRegistration ? clientInfo.data : clientInfo;
  const state = includeState ? randomBytes(24).toString('base64url') : undefined;
  const resource = new URL(origin + '/mcp');
  const metadata = await (await page.request.get('/.well-known/oauth-authorization-server')).json();
  const { authorizationUrl, codeVerifier } = await startAuthorization(new URL(origin), {
    metadata, clientInformation: { client_id }, redirectUrl: new URL(redirectUri), resource, scope: scopes, state
  });
  expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorizationUrl.searchParams.get('state')).toBe(state ?? null);
  const isCallback = (url: URL) => url.origin + url.pathname === redirectUri;
  await page.route(isCallback, (route) => route.fulfill({ contentType: 'text/plain', body: 'Synthetic callback' }));
  await page.goto(authorizationUrl.href);
  await expect(page.getByText('Synthetic MCP client', { exact: false })).toBeVisible();
  if (scopes.includes('mail.attachments.metadata.read')) {
    await page.locator('input[value="mail.attachments.metadata.read"]').check();
  }
  await page.getByRole('button', { name: /授权访问|Allow access/ }).click();
  await page.waitForURL(isCallback);
  const reply = new URL(page.url()).searchParams;
  expect(reply.get('state')).toBe(state ?? null);
  expect(reply.get('iss')).toBe(origin);
  const code = reply.get('code')!;
  expect(Boolean(code)).toBe(true);
  const basic = authMethod === 'client_secret_basic';
  const encodedClient = '%' + client_id.charCodeAt(0).toString(16) + client_id.slice(1);
  const headers: Record<string, string> = basic
    ? { Authorization: 'Basic  ' + btoa(encodedClient + ':' + encodeURIComponent(client_secret)) } : {};
  const form = { grant_type: 'authorization_code', redirect_uri: redirectUri,
    code_verifier: codeVerifier, code, resource: resource.href,
    ...(!basic ? { client_id } : {}), ...(authMethod === 'client_secret_post' ? { client_secret } : {}) };
  return { form, headers, client_id, client_secret };
}

async function authorize(page: Page, origin: string, scopes: string,
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic' = 'none', includeState = true,
  redirectUri?: string, ownerRegistration = false) {
  const authorization = await approveConsent(page, origin, scopes, authMethod, includeState, redirectUri, ownerRegistration);
  const { form, headers } = authorization;
  const wrongPkce = await page.request.post('/mcp/token', { form: { ...form, code_verifier: 'x'.repeat(43) }, headers });
  expect(wrongPkce.status()).toBe(400);
  const mismatchedRedirect = await page.request.post('/mcp/token', { form: { ...form, redirect_uri: origin + '/wrong' }, headers });
  expect(mismatchedRedirect.status()).toBe(400);
  const { redirect_uri, ...exchange } = form;
  const exchanged = await page.request.post('/mcp/token', { form: includeState ? form : exchange, headers });
  expect(exchanged.status()).toBe(200);
  return { ...authorization, tokens: await exchanged.json() };
}

test.skip(process.env.FLAREMAIL_E2E_MCP !== 'true', 'Run with the isolated local MCP target enabled');

test('authorizes and queries read-only tools with the official MCP SDK @mcp', async ({ page, baseURL: origin }) => {
  const base = origin!;
  const mcp = base + '/mcp';
  const postMcp = (token?: string, data: unknown = init) => page.request.post(mcp, {
    headers: { ...endpointHeaders, ...(token ? { Authorization: 'Bearer ' + token } : {}) }, data
  });
  expect((await postMcp()).status()).toBe(404);
  await login(page, base);
  await save(page.request, base, { action: 'settings', enabled: true,
    scopes: ['mail.read', 'mail.metadata.read', 'mail.attachments.metadata.read'] });
  const challenge = await postMcp();
  expect(challenge.status()).toBe(401);
  expect(challenge.headers()['www-authenticate']).toContain('/.well-known/oauth-protected-resource/mcp');
  const discovery = await page.request.get('/.well-known/oauth-authorization-server');
  expect(await discovery.json()).toMatchObject({ issuer: base, code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: expect.arrayContaining(['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt']) });
  expect((await page.request.get('/mcp')).status()).toBe(405);
  expect((await page.request.post('/mcp/register', { data: { redirect_uris: ['https://example.test/callback'] } })).status()).toBe(400);
  const dynamic = await page.request.post('/mcp/register', { data: {
    redirect_uris: [chatGptCallback], token_endpoint_auth_methods_supported: ['private_key_jwt', 'none']
  } });
  expect(dynamic.status()).toBe(201);
  expect(await dynamic.json()).toMatchObject({ token_endpoint_auth_method: 'none' });
  expect((await postMcp('invalid')).status()).toBe(401);
  expect((await page.request.post('/mcp', { headers: { ...endpointHeaders, Origin: 'https://invalid.test' }, data: init })).status()).toBe(403);

  const grant = await authorize(page, base, 'mail.read mail.metadata.read mail.attachments.metadata.read',
    'client_secret_post', true, chatGptCallback, true);
  const token = grant.tokens.access_token as string;
  const transportOptions = {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
    // Use the isolated browser fixture's HTTPS trust for the self-signed loopback target.
    fetch: async (target: string | URL | Request, init?: RequestInit) => {
      const response = await page.request.fetch(target instanceof Request ? target.url : target.toString(), {
        method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)),
        data: typeof init?.body === 'string' ? init.body : undefined
      });
      const body = await response.body();
      return new Response(body.length ? new Uint8Array(body) : null, { status: response.status(), headers: response.headers() });
    }
  };
  const client = new Client({ name: 'FlareMail compatible client', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp), transportOptions));
    const wireTools = await postMcp(token, { jsonrpc: '2.0', id: 9, method: 'tools/list' });
    expect(await wireTools.json()).toMatchObject({ result: { tools: expect.arrayContaining([
      expect.objectContaining({ name: 'fetch', securitySchemes: [{ type: 'oauth2', scopes: ['mail.read'] }] })
    ]) } });
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      'fetch', 'get_delivery_status', 'get_mailbox_metrics', 'get_message', 'get_thread',
      'list_attachments', 'list_domains', 'list_labels', 'list_mail_addresses', 'list_messages', 'search', 'search_messages'
    ]);
    for (const tool of listed.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(Array.isArray(tool._meta?.securitySchemes)).toBe(true);
    }
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const found = await call('search', { query: 'subject:"E2E Inbox Welcome"' });
    expect(found.structuredContent).toMatchObject({ results: [{ id: 'e2e-inbox-message' }] });
    const fetched = await call('fetch', { id: 'e2e-inbox-message' });
    expect(fetched.structuredContent).toMatchObject({ text: 'This message is seeded in the isolated local D1 database.', metadata: { isRead: false } });
    const escapedId = 'email:e2e-mcp-escaped-body';
    const escapedFetch = (await call('fetch', { id: escapedId })).structuredContent;
    expect(escapedFetch).toMatchObject({ text: expect.stringMatching(/^Escaped body: /u), metadata: { textTruncated: true } });
    const escapedDetail = (await call('get_message', { id: escapedId })).structuredContent;
    expect(escapedDetail).toMatchObject({ textBody: expect.stringMatching(/^Escaped body: /u), textTruncated: true });
    expect(Buffer.byteLength(JSON.stringify(escapedFetch))).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(escapedDetail))).toBeLessThanOrEqual(64 * 1024);
    const current = new CurrentMcpClient({ name: 'FlareMail current MCP client', version: '1' },
      { versionNegotiation: { mode: 'auto' } });
    try {
      await current.connect(new CurrentMcpTransport(new URL(mcp), transportOptions));
      expect(current.getProtocolEra()).toBe('modern');
      expect((await current.listTools()).tools.map((tool) => tool.name)).toEqual(listed.tools.map((tool) => tool.name));
      expect((await current.callTool({ name: 'search', arguments: { query: 'subject:"E2E Inbox Welcome"' } })).structuredContent)
        .toEqual(found.structuredContent);
      expect((await current.callTool({ name: 'fetch', arguments: { id: 'e2e-inbox-message' } })).structuredContent)
        .toEqual(fetched.structuredContent);
    } finally {
      await current.close();
    }
    const draft = await call('get_message', { id: 'e2e-mcp-older-draft', includeDraft: true });
    expect(draft.structuredContent).toMatchObject({ subject: 'E2E MCP older draft', folder: 'drafts', url: expect.any(String) });
    const signedOut = await page.context().browser()!.newContext({
      ignoreHTTPSErrors: true, locale: 'zh-CN', viewport: page.viewportSize() ?? undefined
    });
    try {
      const draftPage = await signedOut.newPage();
      const citation = String(draft.structuredContent?.url);
      await draftPage.goto(citation);
      await draftPage.waitForLoadState('networkidle');
      const username = draftPage.getByLabel('管理员用户名');
      await username.fill(E2E_USERNAME);
      await draftPage.getByLabel('密码').fill(E2E_PASSWORD);
      await expect(username).toHaveValue(E2E_USERNAME);
      await draftPage.getByRole('button', { name: '登录' }).click();
      await expect(draftPage.getByRole('heading', { name: 'E2E MCP older draft', exact: true })).toBeVisible();
      const discardPage = await signedOut.newPage();
      await discardPage.goto(citation);
      await discardPage.getByRole('region', { name: '邮件详情' })
        .getByRole('button', { name: '移入垃圾箱', exact: true }).click();
      await discardPage.getByRole('dialog', { name: '移入垃圾箱？' })
        .getByRole('button', { name: '移入垃圾箱', exact: true }).click();
      await expect(draftPage.getByRole('heading', { name: 'E2E MCP older draft', exact: true })).toBeHidden();
      await draftPage.goto(citation);
      await expect(draftPage).not.toHaveURL(/message=/u);
      await expect(draftPage.getByRole('heading', { name: 'E2E MCP older draft', exact: true })).toBeHidden();
    } finally {
      await signedOut.close();
    }
    const emptyPolicy = await page.request.post(settings, {
      headers: { Origin: base }, data: { action: 'settings', enabled: true, scopes: [] }
    });
    expect(emptyPolicy.status()).toBe(400);
    expect((await call('get_message', { id: 'e2e-inbox-message' })).structuredContent).toMatchObject({ isRead: false });
    const pageOne = await call('list_messages', { limit: 1 });
    expect(pageOne.structuredContent).toMatchObject({ nextCursor: expect.any(String) });
    expect((await call('list_messages', { limit: 1, cursor: (pageOne.structuredContent as { nextCursor: string }).nextCursor })).structuredContent).not.toEqual(pageOne.structuredContent);
    expect((await call('search_messages', { query: 'from:html-sender', envelopeRecipient: 'e2e-admin@flaremail.test' })).structuredContent)
      .toMatchObject({ messages: [{ id: 'email:e2e-html-inbox-message', envelopeRecipient: 'e2e-admin@flaremail.test' }] });
    expect((await call('get_thread', { id: 'e2e-inbox-message' })).structuredContent)
      .toMatchObject({ coverage: 'anchor_only', messages: [{ id: 'e2e-inbox-message' }] });
    expect((await call('list_domains')).structuredContent).toMatchObject({ domains: expect.arrayContaining([{ id: expect.any(String), domain: 'flaremail.test', enabled: true }]) });
    expect((await call('list_mail_addresses')).structuredContent).toMatchObject({ addresses: expect.arrayContaining([
      { id: expect.any(String), domainId: expect.any(String), email: 'e2e-admin@flaremail.test',
        receiveConfigured: expect.any(Boolean), sendConfigured: expect.any(Boolean) }
    ]) });
    expect((await call('get_mailbox_metrics')).structuredContent).toMatchObject({ sentCount: 1 });
    expect((await call('list_labels')).structuredContent).toEqual({ labels: [] });
    expect((await call('get_delivery_status', { id: 'e2e-sent-message' })).structuredContent).toMatchObject({ status: 'sent' });
    expect((await call('list_attachments', { id: 'email:e2e-html-inbox-message' })).structuredContent)
      .toMatchObject({ attachments: [{ filename: 'logo.png' }] });
    expect((await call('get_message', { id: 'missing' })).isError).toBe(true);
    expect((await call('search_messages', { query: 'is:trash' })).isError).toBe(true);
    expect((await call('list_messages', { limit: 31 })).isError).toBe(true);
    await expect(call('unknown_tool')).rejects.toMatchObject({ code: -32602 });

    await save(page.request, base, { action: 'settings', enabled: true, scopes: ['mail.read', 'mail.metadata.read'] });
    const unsupported = await startAuthorization(new URL(base), {
      metadata: await discovery.json(), clientInformation: { client_id: grant.client_id },
      redirectUrl: new URL(chatGptCallback), resource: new URL(mcp),
      scope: 'mail.attachments.metadata.read', state: 'disallowed-scope'
    });
    const rejected = await page.request.get(unsupported.authorizationUrl.href, { maxRedirects: 0 });
    expect(rejected.status()).toBe(303);
    const callback = new URL(rejected.headers().location!);
    expect(callback.origin + callback.pathname).toBe(chatGptCallback);
    expect(callback.searchParams.get('error')).toBe('invalid_scope');
    expect(callback.searchParams.get('state')).toBe('disallowed-scope');
    expect(await call('list_attachments', { id: 'email:e2e-html-inbox-message' })).toMatchObject({
      isError: true, _meta: { 'mcp/www_authenticate': [expect.stringContaining('error_description=')] }
    });
    await save(page.request, base, { action: 'settings', enabled: true, scopes: ['mail.read', 'mail.metadata.read', 'mail.attachments.metadata.read'] });
    expect((await call('list_attachments', { id: 'email:e2e-html-inbox-message' })).isError).toBe(true);
    expect((await postMcp(token, 'x'.repeat(17_000))).status()).toBe(413);
    const anonymous = await page.context().browser()!.newContext();
    try {
      expect((await anonymous.request.get(base + settings, { headers: { Authorization: 'Bearer ' + token } })).status()).toBe(401);
    } finally { await anonymous.close(); }
  } finally {
    await client.close();
  }

  const refresh = { grant_type: 'refresh_token', client_id: grant.client_id,
    client_secret: grant.client_secret, refresh_token: grant.tokens.refresh_token };
  const removedScope = await page.request.post('/mcp/token', { form: { ...refresh, scope: 'mail.attachments.metadata.read' } });
  expect((await removedScope.json()).error).toBe('invalid_scope');
  expect((await page.request.post('/mcp/token', { form: { ...refresh, resource: base + '/api' } })).status()).toBe(400);
  const renewed = await page.request.post('/mcp/token', { form: refresh });
  expect(renewed.status()).toBe(200);
  const next = await renewed.json();
  expect(next.refresh_token).not.toBe(grant.tokens.refresh_token);
  expect((await postMcp(next.access_token)).status()).toBe(200);
  const invalidClient = await page.request.post('/mcp/token', { form: { ...refresh, client_secret: 'wrong' } });
  expect((await invalidClient.json()).error).toBe('invalid_client');
  expect((await postMcp(next.access_token)).status()).toBe(200);
  expect((await page.request.post('/mcp/token', { form: refresh })).status()).toBe(400);
  expect((await postMcp(next.access_token)).status()).toBe(401);
  await save(page.request, base, { action: 'settings', enabled: false, scopes: ['mail.read', 'mail.metadata.read'] });
  expect((await postMcp(token)).status()).toBe(404);
  expect((await page.request.post('/mcp/token', { form: refresh })).status()).toBe(404);
  await save(page.request, base, { action: 'settings', enabled: true, scopes: ['mail.read'] });
  const pending = await approveConsent(page, base, 'mail.read', 'none', false);
  const clients = (await (await page.request.get(settings)).json()).data.clients;
  const approval = clients.find((item: { status: string }) => item.status === 'pending');
  expect(approval).toBeDefined();
  await save(page.request, base, { action: 'revoke', id: approval.id });
  expect((await page.request.post('/mcp/token', { form: pending.form })).status()).toBe(400);
  const proof = await authorize(page, base, 'mail.read', 'none');
  for (const incorrect of [{ code_verifier: 'x'.repeat(43) }, { redirect_uri: base + '/wrong' }]) {
    expect((await page.request.post('/mcp/token', { form: { ...proof.form, ...incorrect } })).status()).toBe(400);
    expect((await postMcp(proof.tokens.access_token)).status()).toBe(200);
  }
  expect((await page.request.post('/mcp/token', { form: proof.form })).status()).toBe(400);
  expect((await postMcp(proof.tokens.access_token)).status()).toBe(401);
  const revocable = await authorize(page, base, 'mail.read', 'client_secret_basic', false);
  const revoked = await page.request.post('/mcp/token', {
    headers: revocable.headers, form: { grant_type: '', token: revocable.tokens.refresh_token }
  });
  expect(revoked.status()).toBe(200);
  const afterRevocation = (await (await page.request.get(settings)).json()).data.clients;
  expect(afterRevocation.some((item: { status: string }) => item.status === 'active')).toBe(false);
  expect((await postMcp(revocable.tokens.access_token)).status()).toBe(401);
  await save(page.request, base, { action: 'settings', enabled: false, scopes: ['mail.read'] });
});

test('rejects unapproved CIMD clients at consent and token exchange @mcp', async ({ page, baseURL: origin }) => {
  const base = origin!;
  await login(page, base);
  await save(page.request, base, { action: 'settings', enabled: true, scopes: ['mail.read'] });
  const unapprovedClient = 'https://chatgpt.com/oauth/unconfigured/client.json';
  const options = {
    resource: new URL(base + '/mcp'), scope: 'mail.read', state: 'cimd-policy',
    metadata: await (await page.request.get('/.well-known/oauth-authorization-server')).json()
  };
  for (const [clientId, redirectUri] of [
    [unapprovedClient, chatGptCallback],
    [chatGptClientId, base + '/mcp-test-callback'],
    ['https://example.test/client.json', chatGptCallback]
  ]) {
    const { authorizationUrl } = await startAuthorization(new URL(base), {
      ...options, clientInformation: { client_id: clientId }, redirectUrl: new URL(redirectUri)
    });
    await page.goto(authorizationUrl.href);
    await expect(page.getByText(/授权请求无效|authorization request is invalid/u)).toBeVisible();
    await expect(page.getByRole('button', { name: /授权访问|Allow access/ })).toHaveCount(0);
  }
  const { privateKey } = await generateKeyPair('RS256');
  const assertion = await new SignJWT({}).setProtectedHeader({ alg: 'RS256' })
    .setIssuer(unapprovedClient).setSubject(unapprovedClient).setAudience(base).setExpirationTime('2m')
    .setJti('unapproved-cimd').sign(privateKey);
  for (const form of [
    { client_id: unapprovedClient },
    { client_assertion: assertion, client_assertion_type: assertionType }
  ]) {
    const response = await page.request.post('/mcp/token', { form: {
      ...form, grant_type: 'refresh_token', refresh_token: 'synthetic-credential'
    } });
    expect(response.status()).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
  }
  await save(page.request, base, { action: 'settings', enabled: false, scopes: ['mail.read'] });
});

test('connects using the published ChatGPT client metadata @mcp', async ({ page, baseURL: origin }) => {
  test.skip(process.env.FLAREMAIL_E2E_CHATGPT_CIMD !== 'true', 'This check resolves OpenAI’s public client document.');
  const base = origin!;
  const resource = new URL(base + '/mcp');
  await login(page, base);
  await save(page.request, base, { action: 'settings', enabled: true, scopes: ['mail.read'] });
  try {
    const state = randomBytes(24).toString('base64url');
    const discovery = await page.request.get('/.well-known/oauth-authorization-server');
    const { authorizationUrl, codeVerifier } = await startAuthorization(new URL(base), {
      metadata: await discovery.json(), clientInformation: { client_id: chatGptClientId },
      redirectUrl: new URL(chatGptCallback), resource, scope: 'mail.read', state
    });
    const isCallback = (url: URL) => url.origin + url.pathname === chatGptCallback;
    await page.route(isCallback, (route) => route.fulfill({ contentType: 'text/plain', body: 'Synthetic callback' }));
    await page.goto(authorizationUrl.href);
    await expect(page.getByText(/ChatGPT/u)).toBeVisible();
    await page.getByRole('button', { name: /授权访问|Allow access/ }).click();
    await page.waitForURL(isCallback);
    const reply = new URL(page.url()).searchParams;
    expect(reply.get('iss')).toBe(base);
    expect(reply.get('state')).toBe(state);
    const code = reply.get('code');
    expect(code).toBeTruthy();
    const exchange = await page.request.post('/mcp/token', { form: {
      grant_type: 'authorization_code', client_id: chatGptClientId, redirect_uri: chatGptCallback,
      code: code!, code_verifier: codeVerifier, resource: resource.href
    } });
    expect(exchange.status()).toBe(200);
    const tokens = await exchange.json();
    const refresh = await page.request.post('/mcp/token', { form: {
      grant_type: 'refresh_token', client_id: chatGptClientId, refresh_token: tokens.refresh_token, resource: resource.href
    } });
    expect(refresh.status()).toBe(200);
    const rotated = await refresh.json();
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    const post = () => page.request.post(resource.href, {
      headers: { ...endpointHeaders, Authorization: `Bearer ${rotated.access_token}` },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch', arguments: { id: 'e2e-inbox-message' } } }
    });
    const fetched = await post();
    expect(await fetched.json()).toMatchObject({ result: { structuredContent: { id: 'e2e-inbox-message' } } });
    const revoked = await page.request.post('/mcp/token', { form: {
      client_id: chatGptClientId, token: rotated.refresh_token
    } });
    expect(revoked.status()).toBe(200);
    expect((await post()).status()).toBe(401);
  } finally {
    await save(page.request, base, { action: 'settings', enabled: false, scopes: ['mail.read'] });
  }
});

test('integration settings are accessible across languages and themes @mcp', async ({ page, baseURL: origin }, testInfo) => {
  await login(page, origin!);
  await save(page.request, origin!, { action: 'settings', enabled: false, scopes: ['mail.read', 'mail.metadata.read'] });
  await page.goto('/?folder=settings&tab=integrations');
  await expect(page.getByText('FlareMail MCP Server')).toBeVisible();
  const enable = page.getByRole('switch', { name: /启用 MCP|Enable MCP/ });
  const saveButton = page.getByRole('button', { name: /保存设置|Save settings/ });
  await expect(enable).toHaveAttribute('aria-checked', 'false');
  await enable.focus();
  await page.keyboard.press('Space');
  await expect(enable).toHaveAttribute('aria-checked', 'true');
  await saveButton.click();
  await expect(page.getByText(/已启用|^Enabled$/)).toBeVisible();
  await expect(page.getByRole('button', { name: /复制 MCP 地址|Copy MCP endpoint/ })).toBeVisible();
  const panel = page.locator('#settings-panel-integrations');
  await expect(panel.locator('header').getByRole('button', { name: /保存设置|Save settings/ })).toBeVisible();
  const readScope = panel.locator('input[value="mail.read"]');
  const metadataScope = panel.locator('input[value="mail.metadata.read"]');
  await readScope.uncheck();
  await metadataScope.uncheck();
  await expect(saveButton).toBeDisabled();
  await expect(panel.getByText('启用 MCP 至少需要一个权限。')).toBeVisible();
  await readScope.check();
  await metadataScope.check();
  await expect.poll(async () => {
    const { violations } = await new AxeBuilder({ page }).include('#settings-panel-integrations').analyze();
    return violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
  }).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await testInfo.attach('mcp-settings-light', { body: await panel.screenshot(), contentType: 'image/png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.context().addCookies([{ name: 'flaremail-locale', value: 'en', url: origin! }]);
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Integrations' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'FlareMail MCP Server', exact: true })).toHaveAttribute('aria-expanded', 'true');
  for (const name of ['Authorized clients', 'Tool activity', 'Connect ChatGPT']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveAttribute('aria-expanded', 'false');
  }
  const connect = page.getByRole('button', { name: 'Connect ChatGPT', exact: true });
  await connect.press('Enter');
  await expect(connect).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.getByRole('link')).toBeVisible();
  await connect.press('Space');
  await expect(panel.getByRole('link')).toHaveCount(0);
  await testInfo.attach('mcp-settings-dark', { body: await panel.screenshot(), contentType: 'image/png' });
  await enable.click();
  await saveButton.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('Disabled', { exact: true })).toBeVisible();
});
