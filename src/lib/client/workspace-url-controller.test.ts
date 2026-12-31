import { describe, expect, test } from 'bun:test';
import { readWorkspaceUrl, updateWorkspaceUrl, workspaceSearchScope } from './workspace-url-controller';

describe('workspace URL controller', () => {
  test('an incomplete search cannot authorize a reader or fall back to a mailbox', () => {
    for (const query of ['subject:', 'is:', 'is:trash subject:', 'from:"incomplete', 'date:2026-02-30', 'unknown:value']) {
      expect(workspaceSearchScope(query)).toBe('invalid');
    }
    expect(workspaceSearchScope('')).toBe('mail');
    expect(workspaceSearchScope('subject:中文ＡＢ')).toBe('mail');
    expect(workspaceSearchScope('subject:"is:trash"')).toBe('mail');
    expect(workspaceSearchScope('subject:中文 is:trash')).toBe('trash');
  });

  test('normalizes invalid state without dropping unrelated parameters', () => {
    const url = new URL('https://flaremail.example/?folder=unknown&q=123456789&filter=bad&keep=yes');
    expect(readWorkspaceUrl(url)).toEqual({ section: 'inbox', managementView: 'settings', managementDomainId: null, settingsTab: 'profile', query: '123456789', filter: 'all', category: 'all', identityFilter: null, messageId: null, labelId: null });
    const next = updateWorkspaceUrl(url, { section: 'profile', query: '', filter: 'all', messageId: null });
    expect(next.toString()).toBe('https://flaremail.example/?folder=settings&keep=yes');
  });

  test('round trips folder, filter, search and selected message', () => {
    const next = updateWorkspaceUrl(new URL('https://flaremail.example/'), {
      section: 'sent',
      query: '  invoice ',
      filter: 'starred',
      identityFilter: { kind: 'address', id: 'address-1' },
      messageId: 'message-1'
    });
    expect(readWorkspaceUrl(next)).toEqual({
      section: 'sent', managementView: 'settings', managementDomainId: null, settingsTab: 'profile', query: 'invoice', filter: 'starred', category: 'all', identityFilter: { kind: 'address', id: 'address-1' }, messageId: 'message-1', labelId: null
    });
    expect(readWorkspaceUrl(new URL('https://flaremail.example/?folder=trash&q=invoice&filter=starred&identity=address:address-1')))
      .toEqual({ section: 'trash', managementView: 'settings', managementDomainId: null, settingsTab: 'profile', query: '', filter: 'all', category: 'all', identityFilter: null, messageId: null, labelId: null });
  });

  test('trims search links before the limit and never splits an emoji', () => {
    const url = new URL('https://flaremail.example/?folder=inbox');
    const query = 'a'.repeat(198) + '📬';
    url.searchParams.set('q', ' ' + query + ' ');
    expect(readWorkspaceUrl(url).query).toBe(query);
    expect(updateWorkspaceUrl(url, { query: ' ' + query }).searchParams.get('q')).toBe(query);

    const cutBeforeEmoji = 'a'.repeat(199);
    url.searchParams.set('q', cutBeforeEmoji + '📬');
    expect(readWorkspaceUrl(url).query).toBe(cutBeforeEmoji);
    expect(updateWorkspaceUrl(url, { query: cutBeforeEmoji + '📬' }).searchParams.get('q')).toBe(cutBeforeEmoji);
  });

  test('preserves a global Starred deep link and its address scope', () => {
    const url = updateWorkspaceUrl(new URL('https://flaremail.example/?folder=inbox'), {
      section: 'starred', query: 'subject:notice', identityFilter: { kind: 'domain', id: 'domain-1' }
    });
    expect(readWorkspaceUrl(url)).toMatchObject({
      section: 'starred', query: 'subject:notice', identityFilter: { kind: 'domain', id: 'domain-1' }
    });
  });

  test('keeps domain and address management deep links separate from mailbox folders', () => {
    const domainUrl = updateWorkspaceUrl(new URL('https://flaremail.example/?folder=inbox'), {
      section: 'profile', managementView: 'domains', query: '', filter: 'all', category: 'all', identityFilter: null, messageId: null
    });
    expect(readWorkspaceUrl(domainUrl).managementView).toBe('domains');
    expect(domainUrl.searchParams.get('view')).toBe('domains');
    const inboxUrl = updateWorkspaceUrl(domainUrl, { section: 'inbox' });
    expect(inboxUrl.searchParams.has('view')).toBe(false);
    expect(readWorkspaceUrl(new URL('https://flaremail.example/?folder=settings&view=unknown')).managementView).toBe('settings');
    const addressUrl = updateWorkspaceUrl(domainUrl, { section: 'profile', managementView: 'addresses', managementDomainId: 'domain-1' });
    expect(readWorkspaceUrl(addressUrl).managementDomainId).toBe('domain-1');
    expect(readWorkspaceUrl(new URL('https://flaremail.example/?folder=settings&view=addresses&domain=%3Cbad%3E')).managementDomainId).toBeNull();
  });

  test('treats domain as an address-list context and removes invalid context on navigation', () => {
    const addressUrl = updateWorkspaceUrl(new URL('https://flaremail.example/?folder=settings&view=addresses&domain=domain-a'), {
      managementDomainId: null
    });
    expect(addressUrl.searchParams.has('domain')).toBe(false);

    const invalid = new URL('https://flaremail.example/?folder=settings&view=addresses&domain=%3Cbad%3E');
    const normalized = updateWorkspaceUrl(invalid, { managementView: 'addresses' });
    expect(normalized.searchParams.has('domain')).toBe(false);
    expect(readWorkspaceUrl(normalized).managementDomainId).toBeNull();
  });

  test('clears a settings section anchor when leaving that view', () => {
    const settingsUrl = new URL('https://flaremail.example/?folder=settings#settings-notifications');
    expect(updateWorkspaceUrl(settingsUrl, { query: '' }).hash).toBe('#settings-notifications');
    expect(updateWorkspaceUrl(settingsUrl, { section: 'inbox' }).hash).toBe('');
    expect(updateWorkspaceUrl(settingsUrl, { section: 'profile', managementView: 'domains' }).hash).toBe('');
  });
});


test('inbox category round trips with search and identity, and clears when leaving inbox', () => {
  const url = updateWorkspaceUrl(new URL('https://flaremail.example/?folder=inbox&q=invoice&identity=address:personal'), { category: 'updates', messageId: null });
  expect(readWorkspaceUrl(url)).toMatchObject({ category: 'updates', query: 'invoice', identityFilter: { kind: 'address', id: 'personal' } });
  expect(readWorkspaceUrl(updateWorkspaceUrl(url, { messageId: 'message-1' })).category).toBe('updates');
  expect(updateWorkspaceUrl(url, { section: 'drafts' }).searchParams.has('category')).toBe(false);
  expect(readWorkspaceUrl(new URL('https://flaremail.example/?category=unknown')).category).toBe('all');
  expect(readWorkspaceUrl(new URL('https://flaremail.example/?folder=sent&category=updates')).category).toBe('all');
});

test('retired category deep links normalize to service notifications', () => {
  for (const category of ['social', 'forums']) {
    expect(readWorkspaceUrl(new URL(`https://flaremail.example/?folder=inbox&category=${category}`)).category).toBe('updates');
  }
});

test('keeps attention in Sent and clears it from a Diagnostics deep link', () => {
  const url = new URL('https://flaremail.example/?folder=sent&filter=attention');
  expect(updateWorkspaceUrl(url, { messageId: 'sent-1' }).searchParams.get('filter')).toBe('attention');
  const diagnostics = updateWorkspaceUrl(url, { section: 'profile', managementView: 'settings', settingsTab: 'diagnostics' });
  expect(diagnostics.search).toBe('?folder=settings&tab=diagnostics');
});
