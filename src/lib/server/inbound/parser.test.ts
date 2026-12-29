import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'bun:test';
import {
  InboundMimeLimitError,
  parseInboundMime,
  type ParsedInboundEmail
} from './parser';
import { rawReplyAuthority,REPLY_HEADER_LIMIT,storedReplyAuthority,proveReplyAuthority } from './reply-authority';

const fixture = async (name: string): Promise<ArrayBuffer> => {
  const bytes = await readFile(new URL(`../../../../tests/fixtures/eml/${name}.eml`, import.meta.url));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

const parseFixture = (name: string, options?: Parameters<typeof parseInboundMime>[1]) =>
  fixture(name).then((raw) => parseInboundMime(raw, options));

describe('inbound MIME parser', () => {
  test('proves only complete bounded top-level recipient and thread headers', async () => {
    const encode=(text:string)=>new TextEncoder().encode(text).buffer;
    const source='From: "Family, First: Lead" <sender@example.com>\r\nReply-To:\r\n\tSupport <reply@example.com>\r\n';
    expect(rawReplyAuthority(encode(source+'Message-ID: <m@example.com>\r\nReferences: <root@example.com>\r\n\r\nReply-To: fake@example.com')))
      .toEqual({fromEmail:'sender@example.com',replyToEmail:'reply@example.com',
        thread:{parent:'<m@example.com>',inReplyTo:null,references:'<root@example.com>'}});
    const basic='From: sender@example.com';
    for (const invalid of [
      basic, basic+'\n\n', basic+'\r\nReply-To: a@example.com\n\r\n\r\n',
      '\uFEFF'+basic+'\r\n\r\n','\tOrphan\r\n'+basic+'\r\n\r\n',
      basic+'\r\nReply-To : a@example.com\r\n\r\n', basic+'\r\nReply-To: \t\r\n\r\n',
      basic+'\r\nReply-To: a@example.com\r\nReply-To:\r\n\r\n',
      basic+'\r\nReply-To: \u00a0a@example.com\r\n\r\n',
      basic+'\r\nX-Test: bad\u0000\r\n\r\n',
      basic+'\r\nReply-To: a@example.com,\r\n\r\n',
      basic+'\r\nReply-To: Group: <a@example.com>\r\n\r\n',
      basic+'\r\nMessage-ID: <m@example.com>\r\nMessage-ID:\r\n\r\n',
      basic+'\r\nReferences: <root@example.com>\r\n\r\n',
      basic+'\r\nMessage-ID: <m@example.com>\r\nReferences: bad <root@example.com>\r\n\r\n'
    ]) expect(rawReplyAuthority(encode(invalid))).toBeNull();
    const badUtf8=new Uint8Array(encode(basic+'\r\nX-Test: x\r\n\r\n'));
    badUtf8[badUtf8.indexOf(120)]=255;
    expect(rawReplyAuthority(badUtf8.buffer)).toBeNull();
    const hugeThread=basic+'\r\nMessage-ID: <m@example.com>\r\nReferences: '+Array.from({length:10},()=>'<root@example.com> '.repeat(30)).join('\r\n ')+'\r\n\r\n';
    expect(rawReplyAuthority(encode(hugeThread))).toBeNull();
    let header=basic;
    while(header.length+998<REPLY_HEADER_LIMIT) header+='\r\nX-Pad: '+ 'a'.repeat(989);
    const remainder=REPLY_HEADER_LIMIT-header.length;
    if (remainder!==0) header+='\r\nX-Pad: '+'a'.repeat(remainder-9);
    expect(header.length).toBe(REPLY_HEADER_LIMIT);
    expect(rawReplyAuthority(encode(header+'\r\n\r\nbody'))?.fromEmail).toBe('sender@example.com');
    expect(rawReplyAuthority(encode(header+'a\r\n\r\nbody'))).toBeNull();
    const bodyRaw=encode(basic+'\r\nContent-Type: text/plain\r\n\r\nReply-To: bad@example.com');
    const bodyOnly=await parseInboundMime(bodyRaw);
    expect(proveReplyAuthority(bodyRaw,bodyOnly)?.replyToEmail).toBeNull();
    expect(bodyOnly.headers.some(h=>h.name==='reply-to')).toBe(false);
    const lossyRaw=encode(basic+'\r\nReply-To: a@example.com\r\nReply-To:\r\n\r\nbody');
    const lossy=await parseInboundMime(lossyRaw);
    expect(proveReplyAuthority(lossyRaw,lossy)).toBeNull();
    expect(lossy.headers.filter(h=>h.name==='reply-to')).toHaveLength(1);
    const proof=rawReplyAuthority(encode(basic+'\r\n\r\nbody'));
    expect(storedReplyAuthority(proof,{name:'x',address:'other@example.com'},[],{parent:null,inReplyTo:null,references:null})).toBeNull();
  });

  test('complete idless MIME can prove a reply address but has no RFC parent',async()=>{
    const raw=new TextEncoder().encode('From: Source Author <author@external.test>\r\nTo: owner@native.test\r\nReply-To: Reply Target <reply@external.test>\r\nSubject: Synthetic source without parent\r\n\r\nSynthetic text.').buffer;
    const parsed=await parseInboundMime(raw);
    const proof=proveReplyAuthority(raw,parsed);
    expect(parsed.messageId).toBeNull();
    expect(proof?.thread).toEqual({parent:null,inReplyTo:null,references:null});
    expect(storedReplyAuthority(proof,parsed.from,[{name:'Reply Target',email:'reply@external.test'}],{parent:null,inReplyTo:null,references:null})).toEqual({
      kind:'flaremail-reply-authority-v1',sender:{name:'Source Author',address:'author@external.test'},replyTo:{name:'Reply Target',email:'reply@external.test'},thread:{parent:null,inReplyTo:null,references:null}
    });
  });
  test('parses RFC metadata, addresses and safe plain-text snippet', async () => {
    const parsed = await parseFixture('plain');

    expect(parsed).toMatchObject({
      messageId: '<plain-1@example.com>',
      inReplyTo: '<previous@example.com>',
      references: '<root@example.com> <previous@example.com>',
      subject: 'Plain message',
      date: '2026-08-13T10:00:00.000Z',
      from: { name: 'Alice Example', address: 'alice@example.com' },
      replyTo: [],
      to: [{ name: 'Bob Example', address: 'bob@example.com' }],
      cc: [{ name: 'Carol Example', address: 'carol@example.com' }]
    });
    expect(parsed.text).toContain('This is a plain-text message.');
    expect(parsed.html).toBe('');
    expect(parsed.snippet).toBe('Hello Bob, This is a plain-text message.');
    expect(parsed.snippet).not.toContain('<');
  });

  test('decodes every Reply-To mailbox and address-group member', async () => {
    const raw = new TextEncoder().encode([
      'From: Sender <sender@example.com>',
      'Reply-To: Support <support@example.com>, Team: One <one@example.com>, Two <two@example.com>;',
      'To: Owner <owner@example.com>',
      'Return-Path: <bounce@example.net>',
      'Delivered-To: owner@example.com',
      'Authentication-Results: mx.example.net; spf=pass smtp.mailfrom=example.com; dkim=fail header.d=example.com; dmarc=pass header.from=example.com',
      'X-Private-Trace: must-not-be-persisted',
      'Subject: Reply routing',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Reply here.',
      ''
    ].join('\r\n'));
    const parsed = await parseInboundMime(raw.buffer);

    expect(parsed.replyTo).toEqual([
      { name: 'Support', address: 'support@example.com' },
      { name: 'One', address: 'one@example.com' },
      { name: 'Two', address: 'two@example.com' }
    ]);
    expect(parsed.returnPath).toBe('bounce@example.net');
    expect(parsed.deliveredTo).toBe('owner@example.com');
    expect(parsed.authenticationResults).toEqual([
      { method: 'spf', result: 'pass' },
      { method: 'dkim', result: 'fail' },
      { method: 'dmarc', result: 'pass' }
    ]);
    expect(parsed.headers).toContainEqual({ name: 'reply-to', value: 'Support <support@example.com>, Team: One <one@example.com>, Two <two@example.com>;' });
    expect(parsed.headers.some(({ name }) => name === 'x-private-trace')).toBe(false);
  });

  test('retains both text and HTML parts for an alternative message', async () => {
    const parsed = await parseFixture('html-alternative');

    expect(parsed.text).toContain('Plain fallback body.');
    expect(parsed.html).toContain('<strong>HTML</strong>');
    expect(parsed.snippet).toBe('Plain fallback body.');
    expect(parsed.snippet).not.toContain('<strong>');
  });

  test('decodes UTF-8 quoted-printable headers and body', async () => {
    const parsed = await parseFixture('chinese-quoted-printable');

    expect(parsed.from).toEqual({ name: '你好', address: 'hello@example.com' });
    expect(parsed.subject).toBe('中文主题');
    expect(parsed.text).toContain('你好，这是 一封邮件。'.replace('这是 ', '这是'));
  });

  test('returns attachment bytes, metadata and size', async () => {
    const parsed = await parseFixture('base64-attachment');
    const attachment = parsed.attachments[0];

    expect(attachment).toMatchObject({
      filename: 'hello.bin',
      mimeType: 'application/octet-stream',
      contentId: null,
      inline: false,
      size: 12
    });
    expect(new TextDecoder().decode(attachment.content)).toBe('Hello, file!');
  });

  test('recognizes inline related content by CID without rendering it', async () => {
    const parsed = await parseFixture('inline-cid');
    const attachment = parsed.attachments[0];

    expect(parsed.html).toContain('cid:logo@example.com');
    expect(attachment).toMatchObject({
      filename: 'logo.png',
      mimeType: 'image/png',
      contentId: '<logo@example.com>',
      inline: true,
      size: 8
    });
    expect(parsed.snippet).toBe('Logo:');
  });

  test('walks nested multipart sections', async () => {
    const parsed = await parseFixture('nested-multipart');

    expect(parsed.text).toContain('Nested plain body.');
    expect(parsed.html).toContain('Nested HTML body.');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe('note.txt');
  });

  test('tolerates missing message-id and malformed header lines', async () => {
    const missingId = await parseFixture('missing-message-id');
    const malformed = await parseFixture('malformed-header');

    expect(missingId.messageId).toBeNull();
    expect(missingId.text).toContain('no Message-ID header');
    expect(malformed.subject).toBe('Tolerable');
    expect(malformed.text).toContain('body remains readable');
  });

  test('enforces attachment count, per-file size and total size with typed errors', async () => {
    const parsed = await parseFixture('base64-attachment');
    expect(parsed.attachments).toHaveLength(1);

    for (const options of [
      { maxAttachmentCount: 0 },
      { maxAttachmentSize: 11 },
      { maxAttachmentTotalSize: 11 }
    ]) {
      try {
        await parseFixture('base64-attachment', options);
        throw new Error('expected the configured MIME limit to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(InboundMimeLimitError);
        expect((error as InboundMimeLimitError).code).toBe('INBOUND_MIME_LIMIT');
      }
    }

    await expect(parseFixture('oversize-attachment', { maxAttachmentSize: 8 })).rejects.toMatchObject({
      code: 'INBOUND_MIME_LIMIT',
      kind: 'attachment_size',
      limit: 8,
      actual: 10
    });
  });

  test('keeps the result transport-neutral and never exposes raw parser objects', async () => {
    const parsed: ParsedInboundEmail = await parseFixture('plain');

    expect(Object.keys(parsed).sort()).toEqual([
      'attachments',
      'authenticationResults',
      'cc',
      'date',
      'deliveredTo',
      'from',
      'hasFromHeader',
      'headers',
      'html',
      'inReplyTo',
      'messageId',
      'references',
      'replyTo',
      'returnPath',
      'snippet',
      'subject',
      'text',
      'to'
    ]);
    expect(parsed.attachments[0]).toBeUndefined();
  });
});

describe('one-click unsubscribe proof', () => {
  const listUrl = 'https://lists.example.test/leave?token=mail';
  const proof = { name: 'x-flaremail-verified-list-unsubscribe', value: listUrl };
  const covering = 'DKIM-Signature: v=1; d=example.test; s=mail; h=from:list-unsubscribe:\r\n list-unsubscribe-post; b=signed12abcdef';
  const unrelated = 'DKIM-Signature: v=1; d=relay.example.test; s=relay; h=from; b=relay123abcdef';
  const signed = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.b=signed12';
  const otherPass = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.b=relay123';
  const syntheticMail = (fields: string[], cloudflareReceivingMx = true) => {
    const message = [
      ...fields,
      'From: sender@example.test',
      'To: recipient@example.test',
      `List-Unsubscribe: <mailto:remove@example.test>, <${listUrl}>`,
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      '',
      'Newsletter.'
    ].join('\r\n');
    return parseInboundMime(new TextEncoder().encode(message).buffer, { cloudflareReceivingMx });
  };

  test('uses a matching passing signature from the first trusted result', async () => {
    const parsed = await syntheticMail([signed, unrelated, covering]);
    expect(parsed.headers).toContainEqual(proof);
  });

  for (const { name, fields } of [
    { name: 'an unrelated passing signature', fields: [otherPass, covering, unrelated] },
    { name: 'multiple signatures without a fingerprint', fields: ['Authentication-Results: mx.cloudflare.net; dkim=pass', covering, unrelated] },
    { name: 'a later header posing as the receiving MX', fields: ['Authentication-Results: upstream.example.test; dkim=fail', signed, covering] },
    { name: 'a later header contradicting the receiving MX', fields: ['Authentication-Results: mx.cloudflare.net; dkim=fail', signed, covering] },
    { name: 'duplicate signatures', fields: [signed, covering, covering] },
    { name: 'duplicate unsubscribe URLs', fields: [signed, covering, 'List-Unsubscribe: <https://other.example.test/>'] },
    { name: 'duplicate POST headers', fields: [signed, covering, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click'] },
    { name: 'a DKIM result inside a quoted reason', fields: ['Authentication-Results: mx.cloudflare.net; spf=pass reason="x; dkim=pass header.b=signed12"', covering] }
  ]) {
    test(`does not grant one-click for ${name}`, async () => {
      expect((await syntheticMail(fields)).headers).not.toContainEqual(proof);
    });
  }

  test('ignores sender-supplied proof and requires the Cloudflare receiving path', async () => {
    const forged = `X-FlareMail-Verified-List-Unsubscribe: ${listUrl}`;
    expect((await syntheticMail([forged])).headers).not.toContainEqual(proof);
    expect((await syntheticMail([signed, covering, forged], false)).headers).not.toContainEqual(proof);
  });
});
