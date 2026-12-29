/** Local-only integrated Native Composition HTTP acceptance. Run after local Worker build. */
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';

const args=process.argv.slice(2);
assert(args.length===0 || (args.length===1 && ['--schema53','--schema54','--schema55','--schema56','--schema55-callback'].includes(args[0])),'Only local synthetic schema53, schema54, schema55, schema56 and schema55-callback modes are supported');
const callbackOnly=args[0]==='--schema55-callback';
const schema=callbackOnly?55:args.length?Number(args[0].slice(-2)):52;
const root = fileURLToPath(new URL('../..', import.meta.url));
const dir = resolve(root, 'worker/.cloudflare/output/v1/workers/default');
// Use the exact locked Miniflare dependency of the existing Vite adapter, not a new runtime dependency.
const plugin = createRequire(await realpath(resolve(root, 'node_modules/@cloudflare/vite-plugin/dist/index.mjs')));
const mpath = plugin.resolve('miniflare');
const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(mpath));
const local = JSON.parse(await readFile(resolve(root, 'cloudflare.local.json'), 'utf8'));
const git = (...args) => { const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'}); assert.equal(r.status,0,'Git provenance failed'); return r.stdout.trim(); };
const source=git('rev-parse','HEAD'), tree=git('rev-parse','HEAD^{tree}');
git('diff','--quiet','HEAD','--','src','worker','migrations','schema.sql','bun.lock','package.json','cloudflare.config.ts','cloudflare.local.json','vite.config.ts','scripts/cloudflare.ts','scripts/cloudflare-target.ts');
const builtModules=['index.js',...(await readdir(resolve(dir,'bundle/assets'),{recursive:true})).filter(s=>s.endsWith('.js')).map(s=>'assets/'+s).sort()];
const bundleHash=createHash('sha256');
for(const path of builtModules) {const bytes=await readFile(resolve(dir,'bundle',path)); bundleHash.update(`${path}\0${bytes.length}\0`).update(bytes);}
console.log(`SOURCE ${source} tree=${tree} bundle-js-sha256=${bundleHash.digest('hex')} node=${process.version} (fresh local build required)`);
const owner = 'synthetic-owner', addressId = 'synthetic-address', domainId = 'synthetic-domain';
const vars = { ...local.vars, APP_ENV: 'development', AUTH_MODE: 'local', OUTBOUND_PROVIDER: 'demo',
  ALLOW_FAKE_SERVICES: 'true', AUTO_REPLY_ENABLED: 'false', INBOUND_NOTIFICATION_ENABLED: 'false', TELEGRAM_ENABLED: 'false' };
assert.equal(local.vars.APP_ENV, 'development');
assert(!Object.keys(vars).some(k => /SECRET|TOKEN|API_KEY|PRE_INBOUND|CLOUDFLARE_ACCESS/iu.test(k)));
// Local one-off HMAC keys; no other secret inputs and no provider API key.
const callbackKey=randomBytes(32),legacyCallbackKey=randomBytes(32);
if(callbackOnly){
  delete vars.OUTBOUND_PROVIDER;
  Object.assign(vars,{APP_ENV:'preview',ALLOW_FAKE_SERVICES:'false',REAL_V2_ENABLED:'false',REAL_V2_OWNER_USER_ID:owner,
    REAL_V2_PROVIDER:'resend',REAL_V2_WEBHOOK_ENABLED:'true',REAL_V2_RESEND_WEBHOOK_SECRET:'whsec_'+callbackKey.toString('base64'),
    RESEND_WEBHOOK_SECRET:'whsec_'+legacyCallbackKey.toString('base64')});
}
let egress = 0, requests = 0;
const mf = new Miniflare(convertV4MiniflareOptions({ host: '127.0.0.1', port: 0, unsafeTriggerHandlers: true,
  telemetry: { enabled: false }, compatibilityDate: local.compatibilityDate, compatibilityFlags: local.compatibilityFlags,
  modules: builtModules.map(s=>({type:'ESModule',path:resolve(dir,'bundle',s)})), modulesRoot: resolve(dir, 'bundle'),
  name: 'flaremail', serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) }, bindings: vars,
  d1Databases: { DB: 'synthetic-native-s5a' }, r2Buckets: { BUCKET: 'synthetic-native-s5a' }, kvNamespaces: { OAUTH_KV: 'synthetic-native-s5a' },
  outboundService: () => { egress++; return new Response(null, { status: 503 }); } }));
const stop = () => mf.dispose();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = json => Buffer.from(JSON.stringify(json));
const op = () => `${Math.floor(Date.now() / 1000)}.${randomUUID()}`;
const frames = values => sha(Buffer.concat(values.map(v => v === null ? Buffer.from('-:') : Buffer.from(`${Buffer.byteLength(v)}:${v}`))));
const list = addresses => [String(addresses.length), ...addresses.flatMap(v => [v.name, v.email])];
function candidateDigest(input, draft) {
  const t = input.target, from = draft.from;
  return frames([input.historicalProof ? 'flaremail-candidate-historical-v1' : 'flaremail-candidate-v1', input.ownerUserId,
    t.entityKind, t.id, t.folder, t.addressId, t.domainId, input.revision, input.mode, input.includeText ? '1' : '0',
    from.addressId, from.domainId, from.name, from.email, from.canSend ? '1' : '0', from.canReceive ? '1' : '0',
    ...list(draft.to), ...list(draft.cc), draft.subject, draft.body, draft.inReplyTo, draft.references, '0',
    ...(input.historicalProof ? [input.historicalProof] : [])]);
}
function sendDigest(p, bcc) {
  return frames(['flaremail-confirmed-fake-v1', p.ownerUserId, p.operationId, 'draft', p.id, 'drafts', p.addressId, p.domainId,
    p.revision, p.identityRevision, p.from.name, p.from.email, ...list(p.to), ...list(p.cc), ...list(bcc), ...list(p.replyTo),
    p.subject, p.text, p.messageId, p.inReplyTo, p.references, String(p.attachments.length),
    ...p.attachments.flatMap(f => [f.id, f.filename, f.contentType, String(f.size), f.sha256])]);
}
const ownerEmail = 'owner@native.test', externalEmail = 'author@external.test', replyEmail = 'reply@external.test';
const file = Buffer.from('Synthetic attachment.\n');
const target = (id, source = false) => ({ entityKind: source ? 'inbound' : 'draft', id: source ? `email:${id}` : id,
  folder: source ? 'inbox' : 'drafts', addressId, domainId });
const pins = s => ({ ownerUserId: owner, target: s.target, revision: s.revision, expectedUpdatedAt: s.updatedAt,
  bodyRevision: s.bodyRevision, attachmentRevision: s.attachmentRevision });
const ids = s => ({ ...pins(s), attachmentIds: s.attachments.map(f => f.id) });
const files = s => ({ ...pins(s), attachments: s.attachments });
const query = id => `?entityKind=draft&folder=drafts&id=${encodeURIComponent(id)}`;
const receiptHeaders = (operationId, bytes) => ({ 'X-Composition-Operation-Id': operationId, 'X-Composition-Request-SHA256': sha(bytes) });
let lastStageRequests=0;
const stage = (label, facts) => { console.log(`PASS ${label} (${requests-lastStageRequests} HTTP): ${facts}`);lastStageRequests=requests; };
const api = '/api/workspace/composition/v1';
let cookie = '';
try {
  const endpoint = await mf.ready;
  assert.equal(endpoint.hostname, '127.0.0.1');
  const db = await mf.getD1Database('DB'), bucket = await mf.getR2Bucket('BUCKET');
  const rows = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
  const first = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
  // SQLite's parser splits the repository migration files (including trigger bodies) without reimplementing SQL grammar.
  const migrationFiles = (await readdir(resolve(root, 'migrations'))).filter(f => /^\d+.*\.sql$/u.test(f) && Number(f.slice(0,4))<=schema).sort(); // 52 fake contract or 53 safe composition
  const parser = 'import json,sqlite3,sys\nfor p in sys.argv[1:]:\n s="";a=[]\n for l in open(p,encoding="utf-8"):\n  s+=l\n  if sqlite3.complete_statement(s):\n   a.append(s.strip());s=""\n if s.strip() and any(x.strip() and not x.lstrip().startswith("--") for x in s.splitlines()): raise ValueError("unfinished SQL")\n print(json.dumps(a))';
  const parsed = spawnSync('python3', ['-c', parser, ...migrationFiles.map(f => resolve(root, 'migrations', f))], { encoding: 'utf8', maxBuffer: 8*1024*1024 });
  assert.equal(parsed.status, 0, 'SQLite migration parse failed');
  for (const line of parsed.stdout.trim().split('\n')) {
    const statements = JSON.parse(line); if (statements.length) await db.batch(statements.map(s => db.prepare(s)));
  }
  assert.equal((await first("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")).schema_version, schema);
  const pass = randomBytes(24).toString('base64url'), salt = randomBytes(16);
  const hash = `scrypt-v1$65536$8$2$${salt.toString('base64url')}$${scryptSync(pass, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 96*1024*1024 }).toString('base64url')}`;
  await run("INSERT INTO workspace_users(id,name,role,email,forwarding_enabled) VALUES(?,'Synthetic owner','Owner',?,0)", owner, ownerEmail);
  await run('INSERT INTO workspace_owner VALUES(1,?)', owner);
  await run("INSERT INTO workspace_auth_credentials VALUES(?,'syntheticowner',?,?)", owner, hash, new Date().toISOString());
  await run("INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name,enabled,resend_status,resend_sending_status,resend_checked_at) VALUES(?,?,'native.test','synthetic-zone','flaremail',1,'verified','enabled',?)", domainId, owner, new Date().toISOString());
  await run("INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,receive_enabled,send_enabled,lifecycle_status,routing_state,routing_owner,is_default_sender) VALUES(?,?,?,?,'owner','Synthetic owner',1,1,'active','active','flaremail',1)", addressId, owner, domainId, ownerEmail);
  const http = async (path, { method = 'GET', body, auth = true, headers = {}, status = 200, sendOrigin=true } = {}) => {
    const url = new URL(path, endpoint); assert.equal(url.origin, endpoint.origin);
    const result = await fetch(url, { method, redirect: 'error', headers: { ...(auth && cookie ? { cookie } : {}),
      ...(sendOrigin&&!['GET','HEAD'].includes(method) ? { origin: endpoint.origin } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body });
    requests++;
    // Log only route labels and errors, never full request content, cookies or response bodies.
    if (result.status !== status) { const failure = await result.clone().json().catch(() => null); throw Error(`${method} ${url.pathname}: expected ${status}, got ${result.status} (${failure?.error?.code ?? 'non-envelope'})`); }
    return result;
  };
  const data = async (path, input, options = {}) => (await (await http(api+path, { method:'POST', body:encode(input), ...options })).json()).data;
  const selection = t => data('/selection', { ownerUserId:owner, target:t });
  const lookup = async (path, key, bytes) => (await (await http(api+path,{ headers:receiptHeaders(key,bytes) })).json()).data.operation;
  assert.deepEqual(await (await http('/api/health')).json(), {ok:true});
  await http(api+'/create/senders', { auth:false, status:401 });
  const login = await http('/api/workspace/session', { method:'POST', body:encode({username:'syntheticowner',password:pass,remember:false}), auth:false });
  assert.equal((await login.json()).data.authenticated, true);
  cookie = login.headers.getSetCookie().find(c => /session=/u.test(c))?.split(';')[0] ?? '';
  assert(cookie, 'missing session cookie');
  const senders = (await (await http(api+'/create/senders')).json()).data;
  assert.equal(senders.ownerUserId, owner); assert.equal(senders.senders.length,1);
  const sender = senders.senders[0];
  const readiness=await (await http('/api/readiness?scope=system')).json();assert.equal(readiness.ok,true);assert.equal(readiness.version,'development');
  await http(api+'/selection',{method:'POST',body:encode({ownerUserId:owner,target:target('missing')}),headers:{origin:'http://untrusted.test'},status:403});
  stage('runtime + auth',`schema=${schema}, version=${readiness.version}, ${migrationFiles.length} migrations; actual Worker health/readiness/login/sender; authentication/CSRF denials`);
  if(callbackOnly){
    const real='/api/workspace/composition/v2/send',hook='/api/webhooks/resend/real-v2',legacyHook='/api/webhooks/resend';
    assert.equal((await (await http('/api/workspace/send-mode')).json()).data.mode,'real-v2');
    await http(real+'/preflight',{status:503}); // no API key, dispatch remains disabled
    const providerId=randomUUID(),draftId='synthetic-receipt-draft',operationId='real-v1.'+randomUUID(),request=encode({synthetic:'exact historic bytes'});
    const sum=sha(Buffer.from('synthetic immutable proof')),stamp=new Date().toISOString(),key='flaremail:confirmed:'+operationId;
    const payload=encode({type:'email.delivered',created_at:stamp,data:{email_id:providerId,to:['reader@external.test'],subject:'Private synthetic subject'}});
    const signed=(bytes,id='msg_local_exact_delivery',secret=callbackKey,ts=String(Math.floor(Date.now()/1000)))=>({
      'svix-id':id,'svix-timestamp':ts,'svix-signature':'v1,'+createHmac('sha256',secret).update(`${id}.${ts}.`).update(bytes).digest('base64')});
    const receive=(bytes,{status=200,id,secret,ts,route=hook,headers={}}={})=>http(route,{method:'POST',body:bytes,status,auth:false,sendOrigin:false,
      headers:{...signed(bytes,id,secret,ts),...headers}});
    const absent=await receive(payload,{status:503});assert.equal((await absent.json()).code,'REAL_DELIVERY_NOT_ASSOCIATED');
    await receive(payload,{status:401,secret:legacyCallbackKey});
    await receive(payload,{status:401,ts:String(Math.floor(Date.now()/1000)-301)});
    await receive(Buffer.concat([Buffer.from('{"type":"email.delivered",'),payload.subarray(1)]),{status:400});
    assert.equal((await first('SELECT count(*) n FROM workspace_real_send_delivery_evidence')).n,0);
    // Seed a known historical accepted synthetic operation using the actual
    // immutable D1 triggers. This is NOT provider acceptance, no send called.
    await run(`INSERT INTO workspace_real_send_intents(operation_id,draft_id,owner_user_id,request_sha256,preview_sha256,payload_sha256,
      source_revision,identity_revision,executor_sha256,object_pins_sha256,outcome,reserved_at) VALUES(?,?,?,?,?,?,?,?,?,?,'unknown',?)`,
      operationId,draftId,owner,sha(request),sum,sum,sum,sum,sum,sum,stamp);
    await run('UPDATE workspace_real_send_intents SET claimed_at=? WHERE operation_id=?',stamp,operationId);
    await run(`INSERT INTO workspace_messages(id,user_id,folder,direction,idempotency_key,from_name,from_email,to_name,to_email,subject,body,sent_at)
      VALUES(?,?,'sent','outbound',?,'Owner',?,'Reader','reader@external.test','Synthetic','Body',?)`,draftId,owner,key,ownerEmail,stamp);
    await run(`INSERT INTO workspace_delivery_statuses(message_id,user_id,status,attempts,idempotency_key,provider,last_event,last_event_at,created_at,updated_at)
      VALUES(?,?,'submitting',1,?,'resend','submission',?,?,?)`,draftId,owner,key,stamp,stamp,stamp);
    await run(`INSERT INTO workspace_delivery_attempts(id,message_id,user_id,attempt_number,idempotency_key,provider,status,started_at,created_at)
      VALUES(?,?,?,1,?,'resend','submitting',?,?)`,randomUUID(),draftId,owner,key,stamp,stamp);
    await run('UPDATE workspace_real_send_intents SET handoff_at=? WHERE operation_id=?',stamp,operationId);
    await run(`INSERT INTO workspace_real_send_results(operation_id,draft_id,owner_user_id,executor_sha256,payload_sha256,handoff_at,observed_at,outcome,remote_status,provider_message_id)
      VALUES(?,?,?,?,?,?,?,'accepted',200,?)`,operationId,draftId,owner,sum,sum,stamp,stamp,providerId);
    const read=path=>http(real+path+query(draftId),{headers:receiptHeaders(operationId,request)});
    const accepted=(await (await read('')).json()).data.operation;assert.equal(accepted.outcome,'accepted');assert.equal(accepted.retryAllowed,false);
    assert.equal((await (await read('/delivery')).json()).data.evidence,null);
    const result=await receive(payload);assert.deepEqual(await result.json(),{ok:true,result:'observed'});
    assert.deepEqual(await (await receive(payload)).json(),{ok:true,result:'duplicate'});
    const second=encode({...JSON.parse(payload),data:{email_id:providerId,to:['other@external.test']}});
    assert.deepEqual(await (await receive(second,{id:'msg_local_second_recipient'})).json(),{ok:true,result:'already_observed'});
    await receive(second,{status:409});
    const old=await receive(payload,{route:legacyHook,secret:legacyCallbackKey,id:'msg_local_legacy_cross_lane'});
    assert.deepEqual(await old.json(),{ok:true,duplicate:false,ignored:true,matched:false,messageId:null});
    const proof=(await (await read('/delivery')).json()).data;
    assert.equal(proof.version,2);assert.equal(proof.action,'real-send-delivery');assert.equal(proof.evidence.scope,'at-least-one-recipient');
    assert.equal(proof.evidence.eventAt,stamp);assert.equal(proof.requestSha256,sha(request));
    await http(real+'/delivery'+query(draftId),{auth:false,headers:receiptHeaders(operationId,request),status:401});
    await http(real+'/delivery'+query(draftId),{headers:receiptHeaders(operationId,Buffer.from('wrong')),status:409});
    assert.deepEqual((await (await read('')).json()).data.operation,accepted);
    assert.deepEqual(await first('SELECT status,attempts,delivered_at FROM workspace_delivery_statuses WHERE message_id=?',draftId),{status:'submitted',attempts:1,delivered_at:null});
    assert.equal((await first('SELECT count(*) n FROM workspace_real_send_delivery_evidence')).n,1);
    const row=JSON.stringify(await first('SELECT * FROM workspace_real_send_delivery_evidence'));
    assert(!row.includes('reader@external.test')&&!row.includes('Private synthetic subject'));
    for(const table of ['workspace_outbound_events','workspace_outbound_receipts','workspace_outbound_rate_limits'])assert.equal((await first('SELECT count(*) n FROM '+table)).n,0);
    assert.equal((await bucket.list()).objects.length,0);assert.equal(egress,0);
    stage('signed callback and receipt','synthesized historical D1 acceptance row only; exact signed local HTTP early/invalid/replayed/known events, one immutable recipient observation, old lane ignores V2, current owner lookup after dispatch disabled, zero provider requests');
    console.log(`PASS real-v2 delivery callback synthetic HTTP; ${requests} HTTP requests; egress=${egress}; schema=${schema}`);
  }else{
  const raw = id => Buffer.from([
    `From: Author <${externalEmail}>`, `To: ${ownerEmail}, Reader <reader@external.test>`, 'Cc: Team <team@external.test>',
    `Reply-To: Support <${replyEmail}>`, `Message-ID: <${id}@external.test>`, 'Subject: Native synthetic source',
    'MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="synthetic-boundary"','','--synthetic-boundary',
    'Content-Type: text/plain; charset=utf-8','','Quoted synthetic text.','--synthetic-boundary','Content-Type: text/plain; name="original.txt"',
    'Content-Disposition: attachment; filename="original.txt"','Content-Transfer-Encoding: base64','',file.toString('base64'),
    '--synthetic-boundary--',''].join('\r\n'));
  async function ingest(id) {
    const bytes=raw(id);
    await http(`/cdn-cgi/local/email?from=${encodeURIComponent(externalEmail)}&to=${encodeURIComponent(ownerEmail)}`, { method:'POST', body:bytes, headers:{'content-type':'message/rfc822'},auth:false });
    const source=await first('SELECT * FROM email_messages WHERE message_id=?',`<${id}@external.test>`);
    assert(source, 'MIME not persisted');
    return source;
  }
  const current=await ingest('native-current'), historical=await ingest('native-historical');
  const marker='flaremail-reply-authority-v1';
  assert(JSON.parse(current.headers_json).some(h=>h.kind===marker));
  // Emulate pre-marker history while retaining actual ingest claim, bytes, checksum and R2 version.
  await run('UPDATE email_messages SET headers_json=? WHERE id=?',JSON.stringify(JSON.parse(historical.headers_json).filter(h=>h.kind!==marker)),historical.id);
  const before=await rows('SELECT * FROM email_messages ORDER BY id');
  const beforeFiles=await rows("SELECT * FROM workspace_attachments WHERE relation_type='inbound' ORDER BY id");
  const beforeClaims=await rows('SELECT * FROM workspace_inbound_ingest_claims ORDER BY dedupe_key');
  const beforeObjects = await Promise.all([...before.map(r=>r.raw_key),...beforeFiles.map(f=>f.r2_key)].map(async k=>({key:k,version:(await bucket.head(k)).version,sha:sha(Buffer.from(await (await bucket.get(k)).arrayBuffer()))})));
  assert.equal(before.length,2); assert.equal(beforeFiles.length,2);
  stage('receive','2 real local email events, persisted raw MIME, attachment and completed ingest evidence');
  const v2='/api/workspace/composition/v2';
  const classify=async(t,kind)=>{
    if(schema!==56)return;
    const s=await selection(t),input={ownerUserId:owner,target:t,revision:s.revision};
    assert.deepEqual((await (await http(v2+'/draft-lineage',{method:'POST',body:encode(input)})).json()).data,
      {version:1,action:'draft-lineage',...input,kind});
    await http(v2+'/draft-lineage',{method:'POST',body:encode({...input,revision:'f'.repeat(64)}),status:409});
  };
  const durable=async(c,r,kind)=>{
    if(schema!==56)return;
    const headers=receiptHeaders(c.operationId,encode(c));
    const read=async()=> (await (await http(v2+'/create/operation',{headers})).json()).data;
    const expected={version:1,action:'draft-lineage-create',outcome:'committed',ownerUserId:owner,id:r.id,
      operationId:c.operationId,requestSha256:sha(encode(c)),kind,draftAvailability:'active'};
    assert.deepEqual(await read(),expected);
    await http(v2+'/create/operation',{headers:{...headers,'X-Composition-Request-SHA256':'f'.repeat(64)},status:409});
    await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',c.operationId);
    assert.deepEqual(await read(),expected);
  };
  const create = async (to = [{name:'Reader',email:'reader@external.test'}],body='Initial text.') => {
    const c={ownerUserId:owner,operationId:op(),from:sender,to,cc:[],bcc:[],subject:'Synthetic compose',body};
    const bytes=encode(c);const r=(await data('/create',c)).operation;
    assert.equal(r.requestSha256,sha(bytes)); assert.deepEqual(await lookup('/create',c.operationId,bytes),r);await durable(c,r,'manual');return target(r.id);
  };
  const draft=await create();await classify(draft,'manual');const d0=await selection(draft);
  if(schema===56){const large='Synthetic typed R2 origin 😀'.repeat(12000),t=await create(undefined,large);await classify(t,'manual');assert.equal((await selection(t)).body,large);}
  const command={...ids(d0),operationId:op(),patch:{body:'Explicit saved text.',subject:'Edited synthetic compose'}};
  const save=(await data('',command,{method:'PATCH'})).operation;
  assert.deepEqual(await lookup(query(draft.id),command.operationId,encode(command)),save);
  assert.equal((await selection(draft)).body,'Explicit saved text.');await classify(draft,'manual');
  await data('',{...command,operationId:op()},{method:'PATCH',status:409});
  await data('/selection',{ownerUserId:'foreign-owner',target:draft},{status:400});
  await run("INSERT INTO workspace_users(id,name,role,email,forwarding_enabled) VALUES('foreign-owner','Foreign synthetic','Owner','foreign@native.test',0)");
  await run("INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_name,from_email,to_email,subject,body,bcc_json) VALUES('foreign-draft','foreign-owner',?,'Synthetic owner',?,'','Foreign draft','Other private synthetic text','[]')",addressId,ownerEmail);
  await data('/selection',{ownerUserId:owner,target:target('foreign-draft')},{status:409});
  assert.equal((await first("SELECT body FROM workspace_drafts WHERE id='foreign-draft'")).body,'Other private synthetic text');
  await data('/selection',{ownerUserId:owner,target:{...draft,extra:true}},{status:400});
  if(schema===56){
    const key='flaremail:draft:'+draft.id;
    await assert.rejects(run("INSERT OR REPLACE INTO workspace_drafts(id,user_id,idempotency_key) VALUES('replacement',?,?)",owner,key));
    await assert.rejects(run("UPDATE OR REPLACE workspace_drafts SET idempotency_key=? WHERE id='foreign-draft'",key));
    await classify(draft,'manual');
    const discarded=await create();
    await run('DELETE FROM workspace_drafts WHERE id=?',discarded.id);
    await assert.rejects(run("INSERT OR REPLACE INTO workspace_drafts(id,user_id,idempotency_key) VALUES('replacement',?,?)",owner,'flaremail:draft:'+discarded.id));
    await assert.rejects(run("UPDATE OR REPLACE workspace_drafts SET idempotency_key=? WHERE id='foreign-draft'",'flaremail:draft:'+discarded.id));
    assert.equal(await first('SELECT id FROM workspace_drafts WHERE id=?',discarded.id),null);
    assert.equal((await first('SELECT kind FROM workspace_draft_lineage WHERE draft_id=?',discarded.id)).kind,'manual');
  }
  stage('compose','create+exact receipt+explicit field update; stale/foreign/malformed rejected; schema56 durable origin after receipt prune');
  async function originalBase(row) { const t=target(row.id,true), s=await selection(t); return { ownerUserId:owner,target:t,revision:s.revision }; }
  const fromSource=async (base,mode,historical=false) => {
    const preview={...base,mode,includeText:true,attachments:[]};
    const p=await data(historical?'/reply/historical/preview':'/preview',preview);
    assert.equal(p.localOnly,true); assert.equal(p.mode,mode);assert.equal(p.draft.from.email,ownerEmail);
    if (mode==='reply') {assert.deepEqual(p.draft.to.map(a=>a.email),[replyEmail]);assert.deepEqual(p.draft.cc,[]);}
    if (mode==='replyAll') {assert.deepEqual(p.draft.to.map(a=>a.email),[replyEmail]);assert.deepEqual(p.draft.cc.map(a=>a.email),['reader@external.test','team@external.test']);}
    if (mode==='forward') {assert.deepEqual(p.draft.to,[]);assert.deepEqual(p.draft.cc,[]);assert.equal(p.draft.inReplyTo,null);assert.equal(p.draft.references,null);}
    assert(p.draft.body.includes('Quoted synthetic text.'));
    const reviewed={...preview,...(historical?{historicalProof:p.historicalProof}:{})};
    if (historical) assert.match(p.historicalProof,/^[a-f0-9]{64}$/u);
    const c={...reviewed,operationId:op(),candidateDigest:candidateDigest(reviewed,p.draft)};
    const result=(await data('/create/from-source',c)).operation;
    assert.deepEqual(await lookup('/create',c.operationId,encode(c)),result);
    const t=target(result.id);await classify(t,mode);await durable(c,result,mode);return t;
  };
  const base=await originalBase(current);assert.equal((await data('/reply/availability',base)).available,true);
  await fromSource(base,'reply'); await fromSource(base,'replyAll');const forward=await fromSource(base,'forward');
  const old=await originalBase(historical); await data('/reply/availability',old,{status:409});
  assert.equal((await data('/reply/historical/availability',old)).verificationRequired,true);await fromSource(old,'reply',true);
  stage('reply/forward','single Reply, Reply All, text Forward and historical SHA proof; each exact reviewed draft receipt');
  const detail=(await (await http(`/api/workspace/messages/${encodeURIComponent(base.target.id)}/detail?attachmentScope=inbox-v3`)).json()).data.detail;
  const original=detail.attachments.find(f=>f.filename==='original.txt'); assert(original,'typed attachment missing');
  const choice=await data('/attachments/copy/selection',{...base,attachmentId:original.id});
  assert.equal(choice.attachment.sha256,sha(file));
  const copy={...files(await selection(forward)),source:{target:choice.target,revision:choice.revision,attachment:choice.attachment,copyRevision:choice.copyRevision},operationId:op(),confirm:true};
  await data('/attachments/copy',{...copy,confirm:false},{status:400});
  const copied=(await data('/attachments/copy',copy)).operation;await classify(forward,'forward');assert.notEqual(copied.attachmentId,original.id);
  assert.deepEqual(await lookup('/attachments'+query(forward.id),copy.operationId,encode(copy)),copied);
  async function change(t,change,bytes=Buffer.alloc(0)) {
    const c={...files(await selection(t)),operationId:op(),change}, json=encode(c), prefix=Buffer.alloc(4);prefix.writeUInt32BE(json.length);
    const frame=Buffer.concat([prefix,json,bytes]);const r=(await (await http(api+'/attachments',{method:'POST',body:frame,headers:{'content-type':'application/octet-stream'}})).json()).data.operation;
    assert.deepEqual(await lookup('/attachments'+query(t.id),c.operationId,frame),r);return r;
  }
  const upload=Buffer.from('User selected synthetic upload.');
  const added=await change(forward,{action:'add',filename:'upload.txt',contentType:'text/plain',size:upload.length,sha256:sha(upload)},upload);
  await change(forward,{action:'rename',attachmentId:added.attachmentId,filename:'renamed.txt'});
  let active=await selection(forward);assert.equal(active.attachments[1].filename,'renamed.txt');
  const exported=await http(api+'/attachments/export',{method:'POST',body:encode({...files(active),attachmentId:added.attachmentId})});
  assert.equal(exported.headers.get('content-type'),'application/octet-stream');assert.equal(exported.headers.get('cache-control'),'private, no-store');
  assert.equal(exported.headers.get('content-digest'),`sha-256=:${createHash('sha256').update(upload).digest('base64')}:`);
  assert.deepEqual(Buffer.from(await exported.arrayBuffer()),upload);
  await change(forward,{action:'remove',attachmentId:added.attachmentId});
  await data('/attachments/export',{...files(active),attachmentId:added.attachmentId},{status:409});
  active=await selection(forward);assert.equal(active.attachments.length,1);assert.equal(active.attachments[0].id,copied.attachmentId);
  const copiedBytes=await http(api+'/attachments/export',{method:'POST',body:encode({...files(active),attachmentId:copied.attachmentId})});
  assert.deepEqual(Buffer.from(await copiedBytes.arrayBuffer()),file);
  await data('',{...ids(active),operationId:op(),patch:{to:[{name:'Reader',email:'reader@external.test'}]}},{method:'PATCH'});
  stage('attachment','typed source read; copy, add, rename, export digest+bytes, remove, stale denial; copied original retained');
  const mode=await http('/api/workspace/send-mode');
  assert.deepEqual((await mode.json()).data,{version:1,ownerUserId:owner,schemaVersion:schema,mode:schema>=53?'real-v2':'legacy'});
  if(schema===52){
    const unavailable=await http('/api/workspace/composition/v2/send/preflight',{status:503});
    assert.equal((await unavailable.json()).error.code,'REAL_SEND_UNAVAILABLE');
    const preflight=async t=>{const s=await selection(t), c={...ids(s),operationId:`confirmed-v1.${randomUUID()}`,bcc:[]};
      const p=(await data('/send/preflight',c)).preview;assert.equal(p.simulation,true);assert.equal(sendDigest(p,[]),p.previewSha256);
      return {...c,confirm:true,previewSha256:p.previewSha256};};
    const accepted=await preflight(forward);
    const cancelled=await preflight(draft);
    await data('/send',{...cancelled,confirm:false},{status:400});
    await http(api+'/send'+query(draft.id),{headers:receiptHeaders(cancelled.operationId,encode(cancelled)),status:404});
    for(const route of ['/api/send','/api/workspace/messages']) {
      const legacy=await http(route,{method:'POST',body:encode({toEmail:'reader@external.test',subject:'Synthetic blocked legacy',body:'Must not submit.'}),headers:{'Idempotency-Key':cancelled.operationId},status:409});
      assert.equal((await legacy.json()).error.code,'IDEMPOTENCY_CONFLICT');
    }
    assert(await first('SELECT id FROM workspace_drafts WHERE id=?',draft.id));
    const result=(await data('/send',accepted)).operation;assert.equal(result.outcome,'accepted');assert.equal(result.simulation,true);assert.equal(result.retryAllowed,false);
    assert.deepEqual(await lookup('/send'+query(forward.id),accepted.operationId,encode(accepted)),result);
    const delivery=await first('SELECT status,provider,attempts FROM workspace_delivery_statuses WHERE message_id=?',forward.id);
    assert.deepEqual(delivery,{status:'submitted',provider:'fake',attempts:1});
    assert.equal(await first('SELECT id FROM workspace_drafts WHERE id=?',forward.id),null);
    await http(api+'/send'+query(forward.id),{headers:receiptHeaders(accepted.operationId,encode({...accepted,confirm:false})),status:409});
    // Synthetic fault after fake handoff: D1 rejects the durable finish transaction, leaving known claim + unknown outcome.
    const uncertain=await preflight(draft);
    await run("CREATE TRIGGER synthetic_finish_fault BEFORE UPDATE OF outcome ON workspace_confirmed_sends WHEN NEW.outcome='accepted' BEGIN SELECT RAISE(ABORT,'synthetic post-handoff fault'); END;");
    try { const unknown=(await data('/send',uncertain)).operation;assert.equal(unknown.outcome,'unknown');assert.equal(unknown.retryAllowed,false);
      assert.equal(unknown.completedAt,null);assert.deepEqual(await lookup('/send'+query(draft.id),uncertain.operationId,encode(uncertain)),unknown);
    } finally { await run('DROP TRIGGER synthetic_finish_fault'); }
    const attempts=await rows('SELECT message_id,attempt_number FROM workspace_delivery_attempts ORDER BY message_id');
    assert.equal(attempts.length,2);assert(attempts.every(a=>a.attempt_number===1));
    assert.equal((await first('SELECT count(*) AS n FROM workspace_confirmed_sends')).n,2);
    stage('confirmed fake send','cancelled preview had no claim; legacy routes reject confirmed keys; one accepted/submitted not delivered; one injected finish failure unknown, no retry; mismatched receipt denied');
  }else{
    // Formal migration and source route do not authorize a real provider.
    const selected=await selection(forward), c={...ids(selected),operationId:`confirmed-v1.${randomUUID()}`,bcc:[]};
    await data('/send/preflight',c,{status:503});
    await data('/send',{...c,previewSha256:'0'.repeat(64),confirm:true},{status:503});
    await http(api+'/send'+query(forward.id),{headers:receiptHeaders(c.operationId,encode(c)),status:503});
    for(const route of ['/api/send','/api/workspace/messages']){
      const legacy=await http(route,{method:'POST',body:encode({toEmail:'reader@external.test',subject:'Blocked legacy',body:'Must not submit.'}),
        headers:{'Idempotency-Key':'synthetic-legacy-on-53'},status:503});
      assert.equal((await legacy.json()).error.code,'LEGACY_SEND_UNAVAILABLE');
    }
    const real='/api/workspace/composition/v2/send';
    const realPins={...ids(selected),operationId:`real-v1.${randomUUID()}`,
      to:[{name:'Reader',email:'reader@external.test'}],cc:[],bcc:[]};
    const confirm={...realPins,previewSha256:'0'.repeat(64),confirm:true};
    await http(real+'/preflight',{auth:false,status:401});
    for(const [path,options] of [
      [real+'/preflight',{}],
      [real+'/preflight',{method:'POST',body:encode(realPins)}],
      [real,{method:'POST',body:encode(confirm)}]
    ]){
      const denial=await http(path,{...options,status:503});
      const error=(await denial.json()).error;
      assert.equal(error.code,'REAL_SEND_UNAVAILABLE');assert.equal(error.retryable,false);
    }
    const absent=await http(real+query(forward.id),{headers:receiptHeaders(realPins.operationId,encode(confirm)),status:404});
    await http(real+'/delivery'+query(forward.id),{headers:receiptHeaders(realPins.operationId,encode(confirm)),status:schema===55?404:503});
    await http('/api/webhooks/resend/real-v2',{method:'POST',auth:false,sendOrigin:false,body:encode({}),status:503});
    assert.equal((await absent.json()).error.code,'REAL_SEND_UNCONFIRMED');
    await http(real,{method:'POST',body:encode(confirm),headers:{origin:'http://untrusted.test'},status:403});
    assert(await first('SELECT id FROM workspace_drafts WHERE id=?',forward.id));
    for(const table of ['workspace_confirmed_sends','workspace_delivery_attempts','workspace_real_send_intents','workspace_real_send_results',
      'workspace_outbound_rate_limits','workspace_outbound_receipts'])assert.equal((await first('SELECT count(*) AS n FROM '+table)).n,0);
    if(schema>=54)assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_delivery_evidence')).n,0);
    stage(`schema${schema} send denial`,'formal real storage present, safe compose/reply/forward/file operations work; V1 fake and legacy direct denied; V2 capability/confirm default closed, empty scoped receipt lookup remains available; no intent, receipt, attempt, rate write or provider call');
  }
  assert.deepEqual(await rows('SELECT * FROM email_messages ORDER BY id'),before);
  assert.deepEqual(await rows("SELECT * FROM workspace_attachments WHERE relation_type='inbound' ORDER BY id"),beforeFiles);
  assert.deepEqual(await rows('SELECT * FROM workspace_inbound_ingest_claims ORDER BY dedupe_key'),beforeClaims);
  for (const o of beforeObjects) {assert.equal((await bucket.head(o.key)).version,o.version);assert.equal(sha(Buffer.from(await (await bucket.get(o.key)).arrayBuffer())),o.sha);}
  assert.equal(egress,0); assert.equal((await first('SELECT count(*) AS n FROM workspace_outbound_receipts WHERE provider<>\'fake\'')).n,0);
  stage('isolation','original D1/R2 versions/digests unchanged; no egress');
  console.log(`PASS native-composition synthetic HTTP; ${requests} HTTP requests; egress=${egress}; schema=${schema}; Miniflare=${mpath.split('/').find(p=>p.startsWith('miniflare@')) ?? 'locked'}`);
  }
} finally { await stop(); }
