import { describe, expect, test } from 'bun:test';
import { attachmentHref } from './attachment-href';

const inbound = { source: 'inbound', folder: 'inbox', id: 'email:example' } as const;
const sent = { source: 'workspace', folder: 'sent', id: 'example' } as const;
const path = '/api/workspace/messages/email%3Aexample/attachments/a%3A1';
const file = { id: 'a:1', downloadUrl: path };

describe('reader attachment href', () => {
  test('accepts only the original ready file and source, with optional legacy kind', () => {
    expect(attachmentHref(inbound, file)).toBe(path);
    expect(attachmentHref({ ...inbound, entityKind: 'inbound' }, { ...file, state: 'ready' })).toBe(path);
    const plain = path.replace('email%3A', '');
    expect(attachmentHref(sent, { ...file, downloadUrl: plain })).toBe(plain);
    expect(attachmentHref({ ...sent, folder: 'inbox' }, { ...file, downloadUrl: plain })).toBe(plain);
    expect(attachmentHref(sent, { ...file, downloadUrl: plain + '?entityKind=message&folder=sent' })).toBeNull();
  });

  test('a workspace ID with the inbound prefix requires the original, explicit folder', () => {
    for (const folder of ['inbox', 'sent'] as const) {
      const message = { ...sent, id: inbound.id, folder, entityKind: 'message' as const };
      const downloadUrl = path + '?entityKind=message&folder=' + folder;
      expect(attachmentHref(message, { ...file, downloadUrl })).toBe(downloadUrl);
      expect(attachmentHref(inbound, { ...file, downloadUrl })).toBeNull();
      expect(attachmentHref(message, file)).toBeNull();
      for (const invalid of [downloadUrl + '&folder=sent', downloadUrl + '#', path + '?folder=' + folder + '&entityKind=message',
        path + '?entityKind=message&folder=' + (folder === 'sent' ? 'inbox' : 'sent')]) {
        expect(attachmentHref(message, { ...file, downloadUrl: invalid })).toBeNull();
      }
    }
  });

  test('rejects foreign, ambiguous, capability and noncanonical links', () => {
    for (const downloadUrl of [undefined, '', 'https://example.invalid' + path, 'http://localhost' + path,
      '//example.invalid' + path, 'blob:invalid', 'javascript:void(0)', '/api/send', path + '?', path + '#x',
      path + '?inline=1', path + '?cid_signature=test', path + '?trash=1&folder=inbox', path + '/export',
      path.replace('%3A', ':'), path.replace('%3A', '%3a'), path.replace('example', 'other'), path + '2',
      path.replace('messages/', 'messages/../messages/'), path + '\n']) {
      expect(attachmentHref(inbound, { ...file, downloadUrl })).toBeNull();
    }
  });

  test('never turns malformed IDs, draft rows or unavailable files into links', () => {
    for (const id of ['', '.', '..', 'a/b', 'a%2Fb', 'a\\b', 'a'.repeat(257)]) {
      const encoded = encodeURIComponent(id);
      expect(attachmentHref(sent, { id, downloadUrl: '/api/workspace/messages/example/attachments/' + encoded })).toBeNull();
      expect(attachmentHref({ ...sent, id }, { ...file, downloadUrl: path.replace('email%3Aexample', encoded) })).toBeNull();
    }
    expect(attachmentHref({ ...inbound, id: 'email:' }, { ...file, downloadUrl: path.replace('example', '') })).toBeNull();
    expect(attachmentHref({ ...inbound, folder: 'sent' }, file)).toBeNull();
    expect(attachmentHref({ ...inbound, entityKind: 'message' }, file)).toBeNull();
    expect(attachmentHref({ ...sent, folder: 'drafts' }, { ...file, downloadUrl: path.replace('email%3A', '') })).toBeNull();
    expect(attachmentHref({ ...sent, entityKind: 'inbound' }, { ...file, downloadUrl: path.replace('email%3A', '') })).toBeNull();
    expect(attachmentHref(inbound, { downloadUrl: path })).toBeNull();
    for (const state of ['failed', 'uploading', 'delete_pending'] as const) {
      expect(attachmentHref(inbound, { ...file, state })).toBeNull();
    }
  });
});
