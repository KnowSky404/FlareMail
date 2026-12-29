import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ConfirmedResendInputError, prepareConfirmedResend } from './confirmed-resend';
import {
  FakeOutboundGateway,
  OutboundGatewayError,
  ResendOutboundGateway,
  MAX_OUTBOUND_ATTACHMENT_BYTES,
  MAX_OUTBOUND_ATTACHMENT_COUNT,
  MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES,
  MAX_RESEND_RESPONSE_BYTES,
  serializeResendRequest,
  type OutboundFetch,
  type OutboundMailInput
} from './gateway';

const input = (overrides: Partial<OutboundMailInput> = {}): OutboundMailInput => ({
  idempotencyKey: 'delivery:message-123',
  from: 'FlareMail <sender@example.com>',
  to: ['recipient@example.net'],
  subject: 'Hello',
  text: 'Plain body',
  ...overrides
});

const jsonResponse = (body: unknown, status = 202) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('ResendOutboundGateway', () => {
  test('rejects non-HTTPS or credential-bearing provider endpoints', () => {
    expect(() => new ResendOutboundGateway({ apiKey: 're_test_secret', apiBaseUrl: 'http://resend.test' }))
      .toThrow(OutboundGatewayError);
    expect(() => new ResendOutboundGateway({ apiKey: 're_test_secret', apiBaseUrl: 'https://user:pass@resend.test' }))
      .toThrow(OutboundGatewayError);
  });

  test('serializes the REST payload with snake_case reply_to and optional fields', async () => {
    let request: { url: string; init: RequestInit } | undefined;
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      apiBaseUrl: 'https://resend.test/',
      fetch: async (url, init) => {
        request = { url: String(url), init: init as RequestInit };
        return jsonResponse({ id: 're_123' });
      }
    });

    const result = await gateway.send(
      input({
        cc: ['copy@example.net'],
        bcc: ['blind@example.net'],
        html: '<p>HTML body</p>',
        replyTo: ['reply@example.com'],
        headers: { 'X-Thread-Id': '<thread@example.com>' },
        tags: [{ name: 'environment', value: 'test' }]
      })
    );

    expect(result).toEqual({ status: 'submitted', providerMessageId: 're_123', remoteStatus: 202 });
    expect(request?.url).toBe('https://resend.test/emails');
    expect(request?.init.method).toBe('POST');
    expect(new Headers(request?.init.headers).get('Idempotency-Key')).toBe('delivery:message-123');
    expect(JSON.parse(String(request?.init.body))).toEqual({
      from: 'FlareMail <sender@example.com>',
      to: ['recipient@example.net'],
      cc: ['copy@example.net'],
      bcc: ['blind@example.net'],
      subject: 'Hello',
      text: 'Plain body',
      html: '<p>HTML body</p>',
      reply_to: ['reply@example.com'],
      headers: { 'X-Thread-Id': '<thread@example.com>' },
      tags: [{ name: 'environment', value: 'test' }]
    });
  });

  test('serializes owned bytes as Base64 attachments and preserves recipient arrays and idempotency', async () => {
    let request: RequestInit | undefined;
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async (_url, init) => { request = init; return jsonResponse({ id: 're_attachment' }); }
    });
    await gateway.send(input({
      to: ['to@example.net'], cc: ['cc@example.net'], bcc: ['bcc@example.net'],
      attachments: [
        { filename: '../你好.txt', bytes: new TextEncoder().encode('hello'), contentType: 'Text/Plain' },
        { filename: 'logo.png', bytes: new Uint8Array([0, 1, 255]), contentType: 'image/png', contentId: 'logo-cid', disposition: 'inline' }
      ]
    }));
    expect(new Headers(request?.headers).get('Idempotency-Key')).toBe('delivery:message-123');
    expect(JSON.parse(String(request?.body))).toMatchObject({
      to: ['to@example.net'], cc: ['cc@example.net'], bcc: ['bcc@example.net'],
      attachments: [
        { filename: '你好.txt', content: 'aGVsbG8=', content_type: 'text/plain' },
        { filename: 'logo.png', content: 'AAH/', content_type: 'image/png', content_id: 'logo-cid' }
      ]
    });
  });

  test('rejects attachment limits and malformed metadata before provider fetch', async () => {
    let calls = 0;
    const gateway = new ResendOutboundGateway({ apiKey: 're_test_secret', fetch: async () => { calls += 1; return jsonResponse({ id: 'unexpected' }); } });
    const cases: OutboundMailInput[] = [
      input({ attachments: Array.from({ length: MAX_OUTBOUND_ATTACHMENT_COUNT + 1 }, (_, i) => ({ filename: `${i}.bin`, bytes: new Uint8Array() })) }),
      input({ attachments: [{ filename: 'large.bin', bytes: new Uint8Array(MAX_OUTBOUND_ATTACHMENT_BYTES + 1) }] }),
      input({ attachments: [{ filename: 'total.bin', bytes: new Uint8Array(MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES + 1) }] }),
      input({ attachments: [{ filename: 'bad\r\nname.txt', bytes: new Uint8Array([1]), contentType: 'not-a-mime' }] }),
      input({ attachments: [{ filename: 'ok.txt', bytes: new Uint8Array([1]), contentId: 'bad\ncontent-id' }] }),
      input({ attachments: [{ filename: '你'.repeat(100), bytes: new Uint8Array([1]) }] }),
      input({ attachments: [{ filename: 'inline.png', bytes: new Uint8Array([1]), disposition: 'inline' }] })
    ];
    for (const candidate of cases) await expect(gateway.send(candidate)).rejects.toMatchObject({ kind: 'configuration' });
    expect(calls).toBe(0);
  });

  test('rejects malformed sender, recipients, and bounded header fields before provider fetch', async () => {
    let calls = 0;
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => { calls += 1; return jsonResponse({ id: 'unexpected' }); }
    });
    const cases: OutboundMailInput[] = [
      input({ from: 'not-an-email' }),
      input({ from: 'Sender\n <sender@example.com>' }),
      input({ to: ['invalid-recipient'] }),
      input({ to: ['recipient@example.net\u0000'] }),
      input({ to: Array.from({ length: 51 }, (_, index) => `recipient-${index}@example.net`) }),
      input({ subject: `主题${'界'.repeat(400)}` }),
      input({ subject: `x${'a'.repeat(998)}` }),
      input({ subject: 'Hello\r\nBcc: attacker@example.net' })
    ];
    for (const candidate of cases) await expect(gateway.send(candidate)).rejects.toMatchObject({ kind: 'configuration' });
    expect(calls).toBe(0);
  });

  test('requires a stable idempotency key and reuses it on retries', async () => {
    const keys: string[] = [];
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async (_url, init) => {
        keys.push(new Headers(init?.headers).get('Idempotency-Key') ?? '');
        return jsonResponse({ id: `re_${keys.length}` });
      }
    });

    await gateway.send(input());
    await gateway.send(input());
    expect(keys).toEqual(['delivery:message-123', 'delivery:message-123']);
    await expect(gateway.send(input({ idempotencyKey: 'x'.repeat(257) }))).rejects.toMatchObject({ kind: 'configuration' });
  });

  test('classifies 409 payload mismatch separately from concurrent requests', async () => {
    const mismatch = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => jsonResponse({ message: 'Idempotency key payload mismatch' }, 409)
    });
    const concurrent = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => jsonResponse({ message: 'Request is currently being processed' }, 409)
    });

    await expect(mismatch.send(input())).rejects.toMatchObject({ kind: 'idempotency_conflict', retryable: false, remoteStatus: 409 });
    await expect(concurrent.send(input())).rejects.toMatchObject({ kind: 'concurrent', retryable: true, remoteStatus: 409 });
  });

  test('classifies rate limits, client errors, server errors, and non-JSON responses', async () => {
    for (const [status, kind, retryable] of [
      [429, 'rate_limited', true],
      [400, 'client_error', false],
      [503, 'server_error', true]
    ] as const) {
      const gateway = new ResendOutboundGateway({
        apiKey: 're_test_secret',
        fetch: async () => new Response('provider failure', { status })
      });
      await expect(gateway.send(input())).rejects.toMatchObject({ kind, retryable, remoteStatus: status });
    }
  });

  test('bounds provider response reads and cancels an oversized stream', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(MAX_RESEND_RESPONSE_BYTES + 1)));
      },
      cancel() { cancelled = true; }
    });
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => ({
        status: 502,
        body,
        text: async () => { throw new Error('unbounded response.text() must not be called'); }
      } as unknown as Response)
    });
    await expect(gateway.send(input())).rejects.toMatchObject({
      kind: 'server_error',
      remoteStatus: 502,
      responsePreview: 'Resend returned HTTP 502.'
    });
    expect(cancelled).toBe(true);
  });

  test('distinguishes timeout from an unknown network outcome', async () => {
    const timeoutGateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      timeoutMs: 5,
      fetch: async (_url, init) =>
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        })
    });
    await expect(timeoutGateway.send(input())).rejects.toMatchObject({ kind: 'timeout', retryable: true });

    const networkGateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => {
        throw new Error('socket closed');
      }
    });
    await expect(networkGateway.send(input())).rejects.toMatchObject({ kind: 'network_unknown', retryable: true });
  });

  test('forwards an already-aborted caller signal without misclassifying it as a timeout', async () => {
    const controller = new AbortController();
    controller.abort('caller cancelled');
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async (_url, init) => {
        expect(init?.signal?.aborted).toBe(true);
        throw Object.assign(new Error('aborted by caller'), { name: 'AbortError' });
      }
    });
    await expect(gateway.send(input(), { signal: controller.signal })).rejects.toMatchObject({ kind: 'network_unknown' });
  });

  test('rejects a successful response without a provider message id', async () => {
    const gateway = new ResendOutboundGateway({ apiKey: 're_test_secret', fetch: async () => jsonResponse({ ok: true }) });
    await expect(gateway.send(input())).rejects.toMatchObject({ kind: 'invalid_response', remoteStatus: 202 });
  });

  test('does not attempt network access without an API key', async () => {
    let calls = 0;
    const gateway = new ResendOutboundGateway({ fetch: async () => { calls += 1; return jsonResponse({ id: 'never' }); } });
    await expect(gateway.send(input())).rejects.toMatchObject({ kind: 'configuration', retryable: false });
    expect(calls).toBe(0);
  });

  test('does not copy non-JSON provider bodies into the error summary', async () => {
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => new Response('request body leaked: sender@example.com', { status: 502 })
    });
    let failure: OutboundGatewayError | undefined;
    try {
      await gateway.send(input());
    } catch (error) {
      failure = error as OutboundGatewayError;
    }
    expect(failure).toBeDefined();
    expect(failure?.kind).toBe('server_error');
    expect(failure?.message).not.toContain('request body leaked');
    expect(failure?.message).not.toContain('sender@example.com');
  });

  test('does not persist JSON provider error text as the public summary', async () => {
    const gateway = new ResendOutboundGateway({
      apiKey: 're_test_secret',
      fetch: async () => jsonResponse({ message: 'recipient sender@example.com was rejected' }, 400)
    });
    await expect(gateway.send(input())).rejects.toMatchObject({
      kind: 'client_error',
      message: 'Resend returned HTTP 400.',
      responsePreview: 'Resend returned HTTP 400.'
    });
  });
});

describe('FakeOutboundGateway', () => {
  test('is explicit, deterministic, and records the original request without network access', async () => {
    const gateway = new FakeOutboundGateway({ providerMessageId: 'fake-fixed' });
    const result = await gateway.send(input({ replyTo: ['reply@example.com'] }));
    expect(result).toEqual({ status: 'submitted', providerMessageId: 'fake-fixed', remoteStatus: 202 });
    expect(gateway.sent).toHaveLength(1);
    expect(gateway.sent[0]?.replyTo).toEqual(['reply@example.com']);
  });

  test('records an independent safe copy of attachment bytes', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const gateway = new FakeOutboundGateway();
    await gateway.send(input({ attachments: [{ filename: 'a.bin', bytes }] }));
    bytes[0] = 9;
    expect(gateway.sent[0]?.attachments?.[0]?.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  test('can inject a typed failure for retry tests', async () => {
    const error = new OutboundGatewayError('network_unknown', 'unknown outcome');
    const gateway = new FakeOutboundGateway({ error });
    await expect(gateway.send(input())).rejects.toBe(error);
  });

  test('derives a stable provider id from the durable idempotency key', async () => {
    const gateway = new FakeOutboundGateway();
    const first = await gateway.send(input({ idempotencyKey: 'outbound:message-1' }));
    const second = await gateway.send(input({ idempotencyKey: 'outbound:message-1' }));
    expect(first.providerMessageId).toBe('fake-outbound:message-1');
    expect(second.providerMessageId).toBe(first.providerMessageId);
  });
});

// Keep the independent adapter in the existing release-gated gateway suite.
describe('isolated confirmed Resend adapter', () => {
  const key = 'flaremail:confirmed:real-v1.12345678-1234-4234-8234-123456789abc';
  const id = '12345678-90ab-49cd-8123-456789abcdef';
  const secret = 're_synthetic_not_a_real_key';
  const input = (overrides: Partial<OutboundMailInput> = {}): OutboundMailInput => ({
    idempotencyKey: key,from: 'Synthetic Sender <sender@example.test>',
    to: ['recipient@example.test'],subject: 'Plain receipt test',text: 'Synthetic content',
    headers: { 'Message-ID': '<real-v1.12345678-1234-4234-8234-123456789abc@example.test>' },
    ...overrides
  });
  const json = (body: unknown,status = 200) => new Response(JSON.stringify(body),{ status,headers: { 'content-type':'application/json' } });
  const ok = () => json({ id });
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve,ms));
  const expectedUnknown = { outcome:'unknown',retryAllowed:false } as const;

  async function attempt(fetch: OutboundFetch,timeoutMs?: number) {
    const prepared = prepareConfirmedResend(input());
    return prepared.submitOnce(prepared,{ apiKey:secret,fetch,timeoutMs });
  }

  test('seals exact shared serialization and hashes bytes before I/O; unknown caller properties never become wire data',async () => {
    const source = input({
      subject: '字节测试👨‍👩‍👧',text: '合成\n邮件 🙂',
      cc: ['Copy <copy@example.test>'],bcc: ['blind@example.test'],replyTo: ['reply@example.test'],
      headers: { 'Message-ID':'<new@example.test>','In-Reply-To':'<parent@example.test>','References':'<root@example.test> <parent@example.test>' },
      tags: [{ name:'flaremail_kind',value:'workspace' }],
      attachments: [{ filename:'文件.txt',bytes:new Uint8Array([0,1,255]),contentType:'text/plain',disposition:'attachment' }]
    });
    const encoded = serializeResendRequest(source);
    const prepared = prepareConfirmedResend(source);
    expect(prepared.provider).toBe('resend');
    expect(prepared.idempotencyKey).toBe(key);
    expect(prepared.payloadSha256).toBe(createHash('sha256').update(encoded).digest('hex'));
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(JSON.stringify(prepared)).not.toContain(source.subject);
    expect(JSON.stringify(prepared)).not.toContain('blind@example.test');

    // Source mutation cannot alter the confirmed bytes even in attachments.
    source.subject = 'different';
    source.to[0] = 'different@example.test';
    source.headers!['Message-ID'] = '<different@example.test>';
    source.attachments![0]!.bytes[0] = 9;
    let calls = 0;
    const result = await prepared.submitOnce(prepared,{ apiKey:secret,fetch:async (url,init) => {
      calls++;
      expect(String(url)).toBe('https://api.resend.com/emails');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('manual');
      expect(init?.credentials).toBe('omit');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer '+secret);
      expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
      expect(new Headers(init?.headers).get('Accept-Encoding')).toBe('identity');
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(key);
      expect(init?.body).toBe(encoded);
      expect(JSON.parse(String(init?.body))).toEqual({
        from:'Synthetic Sender <sender@example.test>',to:['recipient@example.test'],
        cc:['Copy <copy@example.test>'],bcc:['blind@example.test'],subject:'字节测试👨‍👩‍👧',text:'合成\n邮件 🙂',
        reply_to:['reply@example.test'],headers:{
          'Message-ID':'<new@example.test>','In-Reply-To':'<parent@example.test>','References':'<root@example.test> <parent@example.test>'
        },tags:[{ name:'flaremail_kind',value:'workspace' }],
        attachments:[{ filename:'文件.txt',content:'AAH/',content_type:'text/plain' }]
      });
      return ok();
    } });
    expect(result).toEqual({ outcome:'accepted',providerMessageId:id,remoteStatus:200,retryAllowed:false });
    expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch:async () => { calls++; return ok(); } })).toMatchObject(expectedUnknown);
    expect(calls).toBe(1);
  });

  test('plain serialization never invokes caller serialization hooks or remote attachment URLs',async () => {
    const data = input({ attachments:[{ filename:'note.txt',bytes:new Uint8Array([1]),contentType:'text/plain' }] });
    Object.defineProperty(data.to,'toJSON',{ value:() => ['wrong@example.test'] });
    Object.defineProperty(data.headers,'toJSON',{ value:() => ({ 'X-Secret':'unreviewed' }) });
    Object.defineProperty(data.attachments![0],'path',{ value:'https://unreviewed.example.test/remote' });
    const prepared = prepareConfirmedResend(data);
    const result = await prepared.submitOnce(prepared,{ apiKey:secret,fetch:async (_url,opts) => {
      const wire = JSON.parse(String(opts?.body));
      expect(wire.to).toEqual(['recipient@example.test']);
      expect(wire.headers).toEqual({ 'Message-ID':data.headers!['Message-ID'] });
      expect(wire.attachments).toEqual([{ filename:'note.txt',content:'AQ==',content_type:'text/plain' }]);
      return ok();
    } });
    expect(result).toMatchObject({ outcome:'accepted',providerMessageId:id });
  });

  test('seals actual typed-view bytes without caller subarray, iterator, length or buffer hooks',async () => {
    class SubstitutedBytes extends Uint8Array {
      override subarray(_begin?: number,_end?: number) { return new Uint8Array([42,43]); }
    }
    const backing = new Uint8Array([99,1,2,98]);
    const bytes = new SubstitutedBytes(backing.buffer,1,2);
    Object.defineProperty(bytes,'byteLength',{ get() { throw Error('caller length'); } });
    Object.defineProperty(bytes,'buffer',{ get() { throw Error('caller buffer'); } });
    Object.defineProperty(bytes,Symbol.iterator,{ value() { throw Error('caller iterator'); } });
    const attachment = { filename:'note.txt',bytes,contentType:'text/plain' };
    const exact = input({ attachments:[{ ...attachment,bytes:new Uint8Array([1,2]) }] });
    const encoded = serializeResendRequest(exact);
    const prepared = prepareConfirmedResend(input({ attachments:[attachment] }));
    expect(prepared.payloadSha256).toBe(createHash('sha256').update(encoded).digest('hex'));
    backing.fill(11);
    const result = await prepared.submitOnce(prepared,{ apiKey:secret,fetch:async (_url,opts) => {
      expect(opts?.body).toBe(encoded);
      expect(JSON.parse(String(opts?.body)).attachments[0].content).toBe('AQI=');
      return ok();
    } });
    expect(result).toMatchObject({ outcome:'accepted',providerMessageId:id });
  });

  test('rejects unstable/shared/detached/non-byte views and native size evasion before serialization',() => {
    const reject = (bytes: Uint8Array) => expect(() => prepareConfirmedResend(input({
      attachments:[{ filename:'note.txt',bytes,contentType:'text/plain' }]
    }))).toThrow(ConfirmedResendInputError);
    reject(new Uint8Array(new SharedArrayBuffer(2)));
    const resizableBuffer = new ArrayBuffer(2,{ maxByteLength:4 });
    expect(resizableBuffer.resizable).toBe(true);
    reject(new Uint8Array(resizableBuffer));
    const detachedBuffer = new ArrayBuffer(2);
    const detachedView = new Uint8Array(detachedBuffer);
    structuredClone(detachedBuffer,{ transfer:[detachedBuffer] });
    expect(detachedBuffer.byteLength).toBe(0);
    reject(detachedView);
    reject(new Uint16Array(1) as unknown as Uint8Array);
    reject(new Proxy(new Uint8Array([1,2]),{}));
    const oversized = new Uint8Array(8*1024*1024+1);
    Object.defineProperty(oversized,'byteLength',{ value:1 });
    reject(oversized);
  });

  test('all mailbox roles are identically bounded; references are bounded, unique, complete and parent-linked',() => {
    const long = 'a'.repeat(250)+' <mail@example.test>';
    const multibyte = '界'.repeat(90)+' <mail@example.test>';
    const reject = (change: Partial<OutboundMailInput>) =>
      expect(() => prepareConfirmedResend(input(change))).toThrow(ConfirmedResendInputError);
    for (const mailbox of [long,multibyte]) {
      reject({ from:mailbox });
      for (const role of ['to','cc','bcc','replyTo']) reject({ [role]:[mailbox] });
    }
    const current = '<new@example.test>',parent = '<parent@example.test>',root = '<root@example.test>';
    const thread = { 'Message-ID':current,'In-Reply-To':parent };
    reject({ headers:{ 'Message-ID':'<'+ 'a'.repeat(50_000)+'@example.test>' } });
    reject({ headers:thread });
    reject({ headers:{ ...thread,References:root+' '+root } });
    reject({ headers:{ ...thread,References:root+' '+root+' '+parent } });
    reject({ headers:{ ...thread,References:parent+' '+root } });
    reject({ headers:{ ...thread,References:current+' '+parent } });
    reject({ headers:{ ...thread,'In-Reply-To':current,References:current } });
    reject({ headers:{ ...thread,References:root+'  '+parent } });
    const many = Array.from({ length:1000 },(_,n) => '<root'+n+'@example.test>').join(' ');
    reject({ headers:{ ...thread,References:many+' '+parent } });
    // Valid single-parent and full chains remain available.
    for (const References of [parent,root+' '+parent]) expect(() =>
      prepareConfirmedResend(input({ headers:{ ...thread,References } }))).not.toThrow();
  });

  test('rejects body after JSON/base64 expansion rather than preparing an oversized request',() => {
    const large = new Uint8Array(8*1024*1024);
    const next = new Uint8Array(4*1024*1024);
    expect(() => prepareConfirmedResend(input({
      text:'\u0001'.repeat(1024*1024),
      attachments:[{ filename:'a.bin',bytes:large,contentType:'application/octet-stream' },
        { filename:'b.bin',bytes:next,contentType:'application/octet-stream' }]
    }))).toThrow(ConfirmedResendInputError);
  });

  test('exact claim provider, key and hash; wrong or unavailable claim never calls transport or reopens closure',async () => {
    for (const change of [{ provider:'fake' },{ idempotencyKey:key+'x' },{ payloadSha256:'0'.repeat(64) }]) {
      const prepared = prepareConfirmedResend(input());
      let calls = 0;
      const fetch: OutboundFetch = async () => { calls++; return ok(); };
      const mismatch = { ...prepared,...change } as typeof prepared;
      expect(await prepared.submitOnce(mismatch,{ apiKey:secret,fetch })).toEqual({ outcome:'stopped',reason:'claim_mismatch',retryAllowed:false });
      expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch })).toEqual({ outcome:'stopped',reason:'already_used',retryAllowed:false });
      expect(calls).toBe(0);
    }
  });

  test('only explicit transport, validated credential syntax, bounded timeout and active caller',async () => {
    let calls = 0;
    const fetch: OutboundFetch = async () => { calls++; return ok(); };
    for (const change of [
      { apiKey:'' },{ apiKey:secret+'\n' },{ apiKey:'bad key' },{ apiKey:'a'.repeat(513) },
      { timeoutMs:0 },{ timeoutMs:15001 },{ timeoutMs:Infinity },{ timeoutMs:1.5 },{ fetch:undefined }
    ]) {
      const prepared = prepareConfirmedResend(input());
      expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch,...change } as Parameters<typeof prepared.submitOnce>[1]))
        .toEqual({ outcome:'stopped',reason:'configuration',retryAllowed:false });
      expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch })).toMatchObject({ outcome:'stopped' });
    }
    const aborted = new AbortController();
    aborted.abort();
    const prepared = prepareConfirmedResend(input());
    expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch,signal:aborted.signal }))
      .toEqual({ outcome:'stopped',reason:'cancelled',retryAllowed:false });
    expect(calls).toBe(0);
  });

  test('rejects payloads outside confirmed plain-text contract and disjoint recipients',() => {
    const mail = input();
    const cases: Partial<OutboundMailInput>[] = [
      { idempotencyKey:'flaremail:confirmed:confirmed-v1.12345678-1234-4234-8234-123456789abc' },
      { idempotencyKey:'flaremail:send:legacy' },{ idempotencyKey:key+'\n' },
      { from:'sender@example.test, invalid' },{ to:['recipient@example.test, invalid'] },{ to:[] },
      { cc:['recipient@example.test'] },{ bcc:['malformed'] },
      { replyTo:['a@example.test','b@example.test'] },{ subject:' ' },
      { subject:'Unsafe\nheader' },{ text:' ' },{ text:'abc\0' },{ text:'a'.repeat(1024*1024+1) },
      { html:'<p>not yet supported</p>' },{ headers:{} },
      { headers:{ ...mail.headers,'Message-ID':'<msg@example.test>\n' } },
      { headers:{ ...mail.headers,'X-Leak':'record' } },
      { headers:{ ...mail.headers,References:'<parent@example.test>' } },
      { headers:{ ...mail.headers,'In-Reply-To':'<parent@example.test> <other@example.test>' } },
      { tags:[{ name:'unsafe',value:'record' }] },
      { attachments:[{ filename:'../bad.txt',bytes:new Uint8Array(),contentType:'text/plain' }] },
      { attachments:[{ filename:'bad.txt',bytes:new Uint8Array(),contentType:'text/plain\n' }] },
      { attachments:[{ filename:'bold.png',bytes:new Uint8Array(),contentType:'image/png',disposition:'inline',contentId:'body' }] }
    ];
    for (const row of cases) expect(() => prepareConfirmedResend(input(row))).toThrow(ConfirmedResendInputError);
  });

  test('a concurrent duplicate invocation returns unknown while exactly one POST remains in flight',async () => {
    const prepared = prepareConfirmedResend(input());
    let settle!: (response:Response) => void,calls = 0;
    const waiting = new Promise<Response>(resolve => { settle = resolve; });
    const fetch: OutboundFetch = async () => { calls++; return waiting; };
    const first = prepared.submitOnce(prepared,{ apiKey:secret,fetch });
    expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch })).toEqual({
      outcome:'unknown',reason:'already_attempted',remoteStatus:null,retryAllowed:false
    });
    expect(calls).toBe(1);
    settle(ok());
    expect(await first).toMatchObject({ outcome:'accepted',providerMessageId:id });
    expect(calls).toBe(1);
  });

  test('accepted is never delivered and requires an exact canonical success envelope',async () => {
    for (const status of [200,201,202]) {
      expect(await attempt(async () => json({ id },status))).toEqual({
        outcome:'accepted',providerMessageId:id,remoteStatus:status,retryAllowed:false
      });
    }
    for (const bad of [
      '{}','null','[]','{"id":null}','{"id":"non-uuid"}',
      JSON.stringify({ id:id+'\n' }),JSON.stringify({ id:id.toUpperCase() }),
      JSON.stringify({ id,extra:'secret' }),
      `{"id":"${id}","id":"${id}"}`,`{"id":"${id}","\\u0069d":"${id}"}`,
      `{"id":"${id}"} trailing`,`\ufeff{"id":"${id}"}`
    ]) {
      const result = await attempt(async () => new Response(bad,{ headers:{ 'content-type':'application/json' } }));
      expect(result).toMatchObject(expectedUnknown);
      expect(result).not.toHaveProperty('providerMessageId');
    }
    expect(await attempt(async () => new Response(JSON.stringify({ id }),{ status:206,headers:{ 'content-type':'application/json' } })))
      .toMatchObject(expectedUnknown);
    expect(await attempt(async () => new Response(JSON.stringify({ id }),{ headers:{ 'content-type':'text/html' } })))
      .toMatchObject(expectedUnknown);
    const badUtf8 = new Uint8Array([0x7b,0xff,0x7d]);
    expect(await attempt(async () => new Response(badUtf8,{ headers:{ 'content-type':'application/json' } })))
      .toMatchObject(expectedUnknown);
  });

  test('documented exact validation rejection only; provider response text never escapes',async () => {
    const message = 'Synthetic sensitive echoed payload '+secret;
    for (const name of ['invalid_attachment','missing_required_field','invalid_parameter','missing_required_parameter'] as const) {
      const result = await attempt(async () => json({ statusCode:422,name,message },422));
      expect(result).toEqual({ outcome:'rejected',reason:name,remoteStatus:422,retryAllowed:false });
      expect(JSON.stringify(result)).not.toContain(message);
    }
    for (const body of [
      { statusCode:422,name:'unknown',message },{ statusCode:400,name:'invalid_attachment',message },
      { statusCode:422,name:'invalid_attachment',message,id },{ statusCode:422,name:'invalid_attachment' }
    ]) expect(await attempt(async () => json(body,422))).toMatchObject(expectedUnknown);
    for (const status of [301,307,400,401,403,404,409,429,500,503]) {
      const result = await attempt(async () => json({ id,message },status));
      expect(result).toEqual({ ...expectedUnknown,reason:'provider_response',remoteStatus:status });
      expect(JSON.stringify(result)).not.toContain(message);
    }
    expect(await attempt(async () => { throw new Error(message); })).toEqual({
      ...expectedUnknown,reason:'transport',remoteStatus:null
    });
  });

  test('redirect response, mismatched URL, oversized or mismatched complete body never accepted',async () => {
    const redirected = ok();
    Object.defineProperty(redirected,'redirected',{ value:true });
    expect(await attempt(async () => redirected)).toMatchObject(expectedUnknown);
    const wrongUrl = ok();
    Object.defineProperty(wrongUrl,'url',{ value:'https://redirect.example.test/' });
    expect(await attempt(async () => wrongUrl)).toMatchObject(expectedUnknown);
    const success = JSON.stringify({ id });
    const headers = { 'content-type':'application/json' };
    expect(await attempt(async () => new Response(success,{ headers:{ ...headers,'content-length':String(success.length+1) } })))
      .toMatchObject(expectedUnknown);
    expect(await attempt(async () => new Response(success,{ headers:{ ...headers,'content-length':String(MAX_RESEND_RESPONSE_BYTES+1) } })))
      .toMatchObject(expectedUnknown);
    expect(await attempt(async () => new Response(success+' '.repeat(MAX_RESEND_RESPONSE_BYTES),{ headers })))
      .toMatchObject(expectedUnknown);
    expect(await attempt(async () => new Response(success+' '.repeat(MAX_RESEND_RESPONSE_BYTES-success.length),{ headers })))
      .toMatchObject({ outcome:'accepted',providerMessageId:id });
  });

  test('partial or encoded responses never supply acceptance evidence even with exact success JSON',async () => {
    const body = JSON.stringify({ id });
    const headers = { 'content-type':'application/json' };
    const invalidHeaders: Record<string,string>[] = [
      { 'content-range':'bytes 0-44/100' },{ 'content-range':'' },
      { 'content-encoding':'gzip' },{ 'content-encoding':'br' },
      { 'content-encoding':'identity, gzip' },{ 'content-encoding':'' }
    ];
    for (const change of invalidHeaders) {
      const result = await attempt(async (_url,opts) => {
        expect(new Headers(opts?.headers).get('Accept-Encoding')).toBe('identity');
        return new Response(body,{ headers:{ ...headers,...change } });
      });
      expect(result).toMatchObject(expectedUnknown);
      expect(result).not.toHaveProperty('providerMessageId');
    }
    expect(await attempt(async () => new Response(body,{ headers:{ ...headers,'content-encoding':'identity' } })))
      .toMatchObject({ outcome:'accepted',providerMessageId:id });
  });

  test('total deadline covers an ignored fetch timeout and disposes of late accepted response',async () => {
    let settle!: (response:Response) => void;
    const waiting = new Promise<Response>(resolve => { settle = resolve; });
    let calls = 0,cancelled = false,signal: AbortSignal | null | undefined;
    const prepared = prepareConfirmedResend(input());
    const fetch: OutboundFetch = async (_url,init) => { calls++; signal=init?.signal; return waiting; };
    const result = await prepared.submitOnce(prepared,{ apiKey:secret,fetch,timeoutMs:25 });
    expect(result).toEqual({ ...expectedUnknown,reason:'timeout',remoteStatus:null });
    expect(signal?.aborted).toBe(true);
    settle(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ id }))); },
      cancel() { cancelled = true; } }),{ headers:{ 'content-type':'application/json' } }));
    await sleep(5);
    expect(cancelled).toBe(true);
    expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch })).toMatchObject(expectedUnknown);
    expect(calls).toBe(1);
  });

  test('deadline remains active during stalled body; accepted-looking prefix cannot escape early',async () => {
    let cancelled = false, signal: AbortSignal | null | undefined;
    const result = await attempt(async (_url,init) => {
      signal = init?.signal;
      return new Response(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ id }))); },
        cancel() { cancelled = true; }
      }),{ headers:{ 'content-type':'application/json' } });
    },25);
    expect(result).toEqual({ ...expectedUnknown,reason:'timeout',remoteStatus:200 });
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });

  test('body and headers share one wall-clock budget even if stream cancellation stalls',async () => {
    const result = await attempt(async () => {
      await sleep(25);
      return new Response(new ReadableStream({
        async pull(c) {
          await sleep(70);
          try { c.enqueue(new TextEncoder().encode(JSON.stringify({ id }))); c.close(); } catch { /* cancelled */ }
        },
        cancel() { return new Promise<void>(() => {}); }
      }),{ headers:{ 'content-type':'application/json' } });
    },60);
    expect(result).toMatchObject({ ...expectedUnknown,reason:'timeout' });
    expect(result).not.toHaveProperty('providerMessageId');
  });

  test('caller interruption after dispatch is unknown and cannot be resent',async () => {
    const controller = new AbortController();
    const prepared = prepareConfirmedResend(input());
    let calls = 0;
    const fetch: OutboundFetch = async () => {
      calls++;
      controller.abort();
      return ok();
    };
    expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch,signal:controller.signal }))
      .toEqual({ ...expectedUnknown,reason:'interrupted',remoteStatus:null });
    expect(await prepared.submitOnce(prepared,{ apiKey:secret,fetch })).toMatchObject(expectedUnknown);
    expect(calls).toBe(1);
  });
});
