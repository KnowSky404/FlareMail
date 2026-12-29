/** Test-only fixed native Core ↔ actual built Worker contract. Not a proxy/service. */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';
import { once } from 'node:events';

const PREFIX='FM_CONTRACT_V1 ', ORIGIN='https://native-contract.invalid:9443';
const OWNER='synthetic-owner', ADDRESS='synthetic-address', DOMAIN='synthetic-domain';
const USER='syntheticowner', PASSWORD='synthetic-native-contract-only', PROVIDER_KEY='re_SYNTHETIC_INVALID_ONLY_NOT_A_REAL_KEY';
const SUBJECT='Native contract draft', BODY='Synthetic native contract body.', EDITED=BODY+'\nEdited explicitly.';
const SIGNATURE='Synthetic signature', FINAL_TEXT=EDITED+'\n\n'+SIGNATURE;
const TO={name:'Reader',email:'recipient@external.test'}, BCC={name:'Blind',email:'blind@external.test'};
const FILE=Buffer.from('Synthetic attachment through native.\n'), PROVIDER_ID='12345678-1234-4abc-8abc-123456789abc';
const V1='/api/workspace/composition/v1', V2='/api/workspace/composition/v2', SESSION='/api/workspace/session';
const MAX_LINE=128*1024, MAX_BODY=64*1024, MAX_REPLY=256*1024, MAX_CALLS=64;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
const keys=(obj,expected)=>obj!==null&&typeof obj==='object'&&!Array.isArray(obj)&&same(Object.keys(obj).sort(),[...expected].sort());
const assert=(ok,code)=>{if(!ok)throw Error(code);};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const sumPattern=/^[a-f0-9]{64}$/u;
const exact=(pattern,value)=>typeof value==='string'&&pattern.exec(value)?.[0]===value;
const parsedJSON=bytes=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
// Workerd/Miniflare may emit structured telemetry even with LogLevel.NONE.
// This isolated test child owns stdout exclusively for protocol frames; route
// all ordinary stdout writes to stderr before loading the runtime.
const protocolWrite=process.stdout.write.bind(process.stdout);
process.stdout.write=(...args)=>process.stderr.write(...args);
const output=async object=>{if(!protocolWrite(PREFIX+JSON.stringify(object)+'\n'))await once(process.stdout,'drain');};
let mf, deadline;
let stage='start';
try {
  assert(process.argv.length===2&&process.env.FLAREMAIL_ACTUAL_CONTRACT==='1','opt-in');
  assert(!Object.keys(process.env).some(k=>/^(?:RESEND_|REAL_V2_|CLOUDFLARE_API_|CF_API_|PRE_INBOUND_|NODE_OPTIONS$)/u.test(k)),'unsafe-environment');
  // Fresh built local repository only; no cloud config, user credentials or
  // host data is loaded. Exact build provenance is reported separately.
  const root=fileURLToPath(new URL('../..',import.meta.url));
  const dir=resolve(root,'worker/.cloudflare/output/v1/workers/default');
  const git=(...args)=>{const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'});assert(r.status===0,'git-provenance');return r.stdout.trim();};
  git('diff','--quiet','HEAD','--','src','worker','migrations','schema.sql','bun.lock','package.json','cloudflare.config.ts','cloudflare.local.json','vite.config.ts','scripts/e2e/native-contract-stdio.mjs');
  const source=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}');
  const local=JSON.parse(await readFile(resolve(root,'cloudflare.local.json'),'utf8'));
  assert(local.vars.APP_ENV==='development','local-config');
  const plugin=createRequire(await realpath(resolve(root,'node_modules/@cloudflare/vite-plugin/dist/index.mjs')));
  const {Miniflare,convertV4MiniflareOptions,Log,LogLevel}=await import(pathToFileURL(plugin.resolve('miniflare')));
  const modules=['index.js',...(await readdir(resolve(dir,'bundle/assets'),{recursive:true})).filter(s=>s.endsWith('.js')).map(s=>'assets/'+s).sort()];
  const hash=createHash('sha256');
  for(const path of modules){const bytes=await readFile(resolve(dir,'bundle',path));hash.update(path+'\0'+bytes.length+'\0').update(bytes);}
  process.stderr.write('SOURCE '+source+' tree='+tree+' bundle-js-sha256='+hash.digest('hex')+'\n');
  let providerCalls=0,egress=0,providerSha=null,confirmed=null,preview=null,created=null,cookie=null;
  let createPosts=0,patchPosts=0,filePosts=0,exportPosts=0,classifyPosts=0,confirmPosts=0,lookupGets=0,durableGets=0,pruned=false;
  const webhookKey=randomBytes(32);
  const config=convertV4MiniflareOptions({
    host:'127.0.0.1',port:0,telemetry:{enabled:false},log:new Log(LogLevel.NONE),
    compatibilityDate:local.compatibilityDate,compatibilityFlags:local.compatibilityFlags,
    modules:modules.map(s=>({type:'ESModule',path:resolve(dir,'bundle',s)})),modulesRoot:resolve(dir,'bundle'),name:'flaremail',
    serviceBindings:{ASSETS:()=>new Response(null,{status:404})},
    bindings:{APP_ENV:'preview',AUTH_MODE:'local',ALLOW_FAKE_SERVICES:'false',AUTO_REPLY_ENABLED:'false',INBOUND_NOTIFICATION_ENABLED:'false',TELEGRAM_ENABLED:'false',
      REAL_V2_ENABLED:'true',REAL_V2_PROVIDER:'resend',REAL_V2_OWNER_USER_ID:OWNER,REAL_V2_RESEND_API_KEY:PROVIDER_KEY,
      REAL_V2_WEBHOOK_ENABLED:'true',REAL_V2_RESEND_WEBHOOK_SECRET:'whsec_'+webhookKey.toString('base64')},
    d1Databases:{DB:'native-contract-fresh'},r2Buckets:{BUCKET:'native-contract-fresh'},kvNamespaces:{OAUTH_KV:'native-contract-fresh'},
    outboundService:async request=>{
      // This is the ONLY provider interception. Never forward any request,
      // including redirects, regardless of the caller's request.
      if(request.url!=='https://api.resend.com/emails'||request.method!=='POST'){egress++;return new Response(null,{status:503});}
      providerCalls++;
      try {
        assert(providerCalls===1&&confirmed!==null&&preview!==null,'provider-count');
        assert(request.headers.get('authorization')==='Bearer '+PROVIDER_KEY&&
          request.headers.get('idempotency-key')==='flaremail:confirmed:'+confirmed.operationId&&
          request.headers.get('content-type')==='application/json'&&request.headers.get('accept-encoding')==='identity','provider-headers');
        const bytes=Buffer.from(await request.arrayBuffer());assert(bytes.length<=MAX_BODY,'provider-size');
        providerSha=sha(bytes);assert(providerSha===preview.payloadSha256,'provider-payload-sha');
        const m=parsedJSON(bytes);
        assert(keys(m,['from','to','bcc','subject','text','headers','tags','attachments'])&&m.from==='Synthetic owner <owner@native.test>'&&
          same(m.to,['Reader <recipient@external.test>'])&&same(m.bcc,['Blind <blind@external.test>'])&&m.subject===SUBJECT&&m.text===FINAL_TEXT&&
          same(m.headers,{'Message-ID':'<'+confirmed.operationId+'@native.test>'})&&same(m.tags,[{name:'flaremail_kind',value:'workspace'}])&&
          same(m.attachments,[{filename:'contract.txt',content:FILE.toString('base64'),content_type:'text/plain'}]),'provider-shape');
        return Response.json({id:PROVIDER_ID});
      }catch(error){process.stderr.write('FIXTURE_PROVIDER_REJECT '+(typeof error?.message==='string'&&/^provider-[a-z-]+$/u.test(error.message)?error.message:'invalid')+'\n');return new Response(null,{status:503});}
    }
  });
  assert(config.workers.length===1&&config.workers[0].dev.outboundService.type==='fetcher'&&typeof config.workers[0].dev.outboundService.handler==='function','interception');
  mf=new Miniflare(config);
  deadline=setTimeout(()=>{process.stdin.destroy(Error('fixture-timeout'));void mf.dispose();},180_000);deadline.unref();
  stage='migrate';const endpoint=await mf.ready;assert(endpoint.hostname==='127.0.0.1','local-runtime');
  const db=await mf.getD1Database('DB'), bucket=await mf.getR2Bucket('BUCKET');
  const first=(sql,...args)=>db.prepare(sql).bind(...args).first(),run=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const migrationFiles=(await readdir(resolve(root,'migrations'))).filter(f=>/^\d+.*\.sql$/u.test(f)&&Number(f.slice(0,4))<=56).sort();
  const parser='import json,sqlite3,sys\nfor p in sys.argv[1:]:\n s="";a=[]\n for l in open(p,encoding="utf-8"):\n  s+=l\n  if sqlite3.complete_statement(s):\n   a.append(s.strip());s=""\n if s.strip() and any(x.strip() and not x.lstrip().startswith("--") for x in s.splitlines()): raise ValueError("unfinished SQL")\n print(json.dumps(a))';
  const parsed=spawnSync('python3',['-c',parser,...migrationFiles.map(f=>resolve(root,'migrations',f))],{encoding:'utf8',maxBuffer:8*1024*1024});
  assert(parsed.status===0&&migrationFiles.length===56,'migration-files');
  for(const line of parsed.stdout.trim().split('\n')){const statements=JSON.parse(line);if(statements.length)await db.batch(statements.map(s=>db.prepare(s)));}
  assert((await first("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")).schema_version===56,'schema-marker');
  const salt=randomBytes(16), pwhash=`scrypt-v1$65536$8$2$${salt.toString('base64url')}$${scryptSync(PASSWORD,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024}).toString('base64url')}`;
  await run("INSERT INTO workspace_users(id,name,role,email,forwarding_enabled) VALUES(?,'Synthetic owner','Owner','owner@native.test',0)",OWNER);
  await run('INSERT INTO workspace_owner VALUES(1,?)',OWNER);
  await run('INSERT INTO workspace_auth_credentials VALUES(?,?,?,?)',OWNER,USER,pwhash,new Date().toISOString());
  await run("INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name,enabled,resend_status,resend_sending_status,resend_checked_at) VALUES(?,?,'native.test','synthetic-zone','flaremail',1,'verified','enabled',?)",DOMAIN,OWNER,new Date().toISOString());
  await run("INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,signature,receive_enabled,send_enabled,lifecycle_status,routing_state,routing_owner,is_default_sender) VALUES(?,?,?,'owner@native.test','owner','Synthetic owner',?,1,1,'active','active','flaremail',1)",ADDRESS,OWNER,DOMAIN,SIGNATURE);

  // A fixed finite set of test routes. No generic HTTP forwarding, arbitrary
  // target, cookies, bearer tokens, user-supplied host or provider credentials.
  const routes=new Map([
    [SESSION,new Set(['GET','POST','DELETE'])],['/api/workspace/mail-identities',new Set(['GET'])],
    [V1+'/create/senders',new Set(['GET'])],[V1+'/create',new Set(['GET','POST'])],[V1+'/selection',new Set(['POST'])],
    [V1,new Set(['GET','PATCH'])],[V1+'/attachments',new Set(['GET','POST'])],[V1+'/attachments/export',new Set(['POST'])],
    [V2+'/draft-lineage',new Set(['POST'])],[V2+'/create/operation',new Set(['GET'])],
    [V2+'/send/preflight',new Set(['GET','POST'])],[V2+'/send',new Set(['GET','POST'])]
  ]);
  const headerAllowed=new Set(['accept','cache-control','content-type','origin','accept-encoding','x-composition-operation-id','x-composition-request-sha256']);
  const structuredKeys=['version','seq','method','url','headers','bodyBase64'];
  function requestFrame(f){
    assert(keys(f,structuredKeys)&&typeof f.method==='string'&&typeof f.url==='string'&&f.url.length<=1024&&
      f.headers&&typeof f.headers==='object'&&!Array.isArray(f.headers)&&Object.keys(f.headers).length<=8,'request-frame');
    const url=new URL(f.url),path=url.pathname;
    assert(url.origin===ORIGIN&&url.href===f.url&&!url.username&&!url.password&&!url.hash&&routes.get(path)?.has(f.method),'request-route');
    const queryExpected=f.method==='GET'&&[V1,V1+'/attachments',V2+'/send'].includes(path);
    if(queryExpected){
      const pairs=[...url.searchParams];
      assert(pairs.length===3&&same(pairs.map(p=>p[0]).sort(),['entityKind','folder','id'])&&url.searchParams.get('entityKind')==='draft'&&
        url.searchParams.get('folder')==='drafts'&&created!==null&&url.searchParams.get('id')===created.id,'request-query');
    }else assert(!url.search,'request-query');
    const headers=new Headers();
    for(const [k,v] of Object.entries(f.headers)){
      const name=k.toLowerCase();
      assert(headerAllowed.has(name)&&!headers.has(name)&&typeof v==='string'&&v.length<=256&&!/[\x00-\x1f\x7f]/u.test(v),'request-header');
      headers.set(name,v);
    }
    for(const [k,v] of headers){
      if(k==='origin')assert(v===ORIGIN,'request-origin');
      if(k==='accept')assert(v==='application/json','request-accept');
      if(k==='cache-control')assert(v==='no-store','request-cache');
      if(k==='accept-encoding')assert(v==='identity','request-encoding');
      if(k==='x-composition-request-sha256')assert(exact(sumPattern,v),'request-sha');
    }
    const isBody=['POST','PATCH'].includes(f.method);
    assert((f.bodyBase64!==null)===isBody,'request-body');
    let body;
    if(isBody){
      assert(typeof f.bodyBase64==='string'&&f.bodyBase64.length<=Math.ceil(MAX_BODY/3)*4,'request-body-size');
      body=Buffer.from(f.bodyBase64,'base64');
      assert(body.length>0&&body.length<=MAX_BODY&&body.toString('base64')===f.bodyBase64,'request-base64');
      assert(headers.get('origin')===ORIGIN&&headers.get('content-type')===(path===V1+'/attachments'?'application/octet-stream':'application/json'),'request-body-headers');
    }else assert(!headers.has('content-type'),'request-body-headers');
    if(f.method==='DELETE')assert(path===SESSION&&headers.get('origin')===ORIGIN,'request-delete');
    const receiptLookup=f.method==='GET'&&[V1,V1+'/create',V1+'/attachments',V2+'/create/operation',V2+'/send'].includes(path);
    assert(headers.has('x-composition-operation-id')===receiptLookup&&headers.has('x-composition-request-sha256')===receiptLookup,'request-receipt-headers');
    if(path===SESSION&&f.method==='POST'){
      const p=parsedJSON(body);assert(keys(p,['username','password','remember'])&&p.username===USER&&p.password===PASSWORD&&p.remember===false&&!cookie,'fixture-login');
    }
    if(path!==SESSION)assert(cookie!==null,'fixture-auth');
    return {url,path,headers,body,method:f.method};
  }
  let createSHA=null,acceptedReceipt=null,confirmSHA=null;
  const targetMatches=t=>keys(t,['entityKind','id','folder','addressId','domainId'])&&t.entityKind==='draft'&&t.folder==='drafts'&&
    created!==null&&t.id===created.id&&t.addressId===ADDRESS&&t.domainId===DOMAIN;
  function reviewCommand(req){
    const {path,method,body,headers}=req;
    if(method==='POST'&&path===V1+'/create'){
      const c=parsedJSON(body);
      assert(++createPosts===1&&c.ownerUserId===OWNER&&c.from?.addressId===ADDRESS&&c.from?.domainId===DOMAIN&&
        c.subject===SUBJECT&&c.body===BODY&&same(c.to,[TO])&&same(c.cc,[])&&same(c.bcc,[BCC]),'fixture-create');
    }
    if(method==='PATCH'&&path===V1){
      const c=parsedJSON(body);
      assert(++patchPosts===1&&c.ownerUserId===OWNER&&targetMatches(c.target)&&keys(c.patch,['body'])&&c.patch.body===EDITED,'fixture-patch');
    }
    if(method==='POST'&&path===V1+'/attachments'){
      assert(++filePosts===1&&body.length>4,'fixture-file');
      const n=body.readUInt32BE(0);assert(n>0&&n<body.length-4,'fixture-file-frame');
      const c=parsedJSON(body.subarray(4,4+n));
      assert(c.ownerUserId===OWNER&&targetMatches(c.target)&&c.change?.action==='add'&&c.change.filename==='contract.txt'&&
        c.change.contentType==='text/plain'&&c.change.size===FILE.length&&c.change.sha256===sha(FILE)&&body.subarray(4+n).equals(FILE),'fixture-file-bytes');
    }
    if(method==='POST'&&path===V1+'/attachments/export')assert(++exportPosts===1,'fixture-export');
    if(method==='POST'&&path===V2+'/draft-lineage'){
      const c=parsedJSON(body);assert(++classifyPosts<=4&&c.ownerUserId===OWNER&&targetMatches(c.target),'fixture-lineage');
    }
    if(method==='GET'&&path===V2+'/create/operation'){
      assert(++durableGets<=2&&created!==null&&headers.get('x-composition-operation-id')===created.operationId&&headers.get('x-composition-request-sha256')===createSHA,'fixture-create-recovery');
    }
    if(method==='POST'&&path===V2+'/send/preflight'){
      const c=parsedJSON(body);
      assert(preview===null&&created!==null&&patchPosts===1&&filePosts===1&&exportPosts===1&&classifyPosts>=1&&durableGets>=1&&
        c.ownerUserId===OWNER&&targetMatches(c.target)&&same(c.to,[TO])&&same(c.cc,[])&&same(c.bcc,[BCC])&&c.attachmentIds?.length===1,'fixture-preflight');
    }
    if(method==='POST'&&path===V2+'/send'){
      const c=parsedJSON(body);
      assert(++confirmPosts===1&&preview!==null&&c.confirm===true&&c.previewSha256===preview.previewSha256&&c.operationId===preview.operationId&&
        c.ownerUserId===OWNER&&targetMatches(c.target)&&same(c.to,[TO])&&same(c.cc,[])&&same(c.bcc,[BCC]),'fixture-confirm');
      confirmSHA=sha(body);confirmed=c;
    }
    if(method==='GET'&&path===V2+'/send'){
      assert(++lookupGets<=3&&acceptedReceipt!==null&&headers.get('x-composition-operation-id')===confirmed.operationId&&
        headers.get('x-composition-request-sha256')===confirmSHA,'fixture-lookup');
    }
  }
  async function boundedResponse(response){
    const reader=response.body?.getReader();if(!reader)return Buffer.alloc(0);
    const chunks=[];let size=0;
    try{while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;assert(size<=MAX_REPLY,'response-size');chunks.push(Buffer.from(value));}}
    finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    return Buffer.concat(chunks,size);
  }
  async function exchange(f){
    const req=requestFrame(f);reviewCommand(req);
    if(cookie)req.headers.set('cookie',cookie);
    // dispatchFetch preserves the caller's logical HTTPS origin internally.
    // Manual redirect ensures even an accidental redirect cannot leave the
    // local runtime. No Node or Worker outbound network fallback exists.
    const response=await mf.dispatchFetch(req.url.href,{method:req.method,headers:Object.fromEntries(req.headers),body:req.body,redirect:'manual',signal:AbortSignal.timeout(15000)});
    assert(response.status<300||response.status>=400,'redirect-denied');
    const bytes=await boundedResponse(response);
    if(req.path===SESSION&&req.method==='POST'&&response.status===200){
      const values=response.headers.getSetCookie();
      const secure=values.filter(v=>v.startsWith('__Host-flaremail_session='));
      assert(secure.length===1,'fixture-session-cookie');
      const pair=secure[0].split(';')[0];assert(/^__Host-flaremail_session=[A-Za-z0-9._~-]{16,512}$/u.test(pair),'fixture-session-cookie');cookie=pair;
    }
    if(req.path===SESSION&&req.method==='DELETE')cookie=null;
    if(response.status===200){
      if(req.method==='POST'&&req.path===V1+'/create'){
        const op=parsedJSON(bytes).data.operation;createSHA=sha(req.body);
        assert(op.outcome==='committed'&&op.requestSha256===createSHA&&exact(uuid,op.id)&&op.ownerUserId===OWNER,'create-receipt');
        created=op;
      }
      if(req.method==='GET'&&req.path===V2+'/create/operation'){
        const op=parsedJSON(bytes).data;
        assert(op.kind==='manual'&&op.id===created.id&&op.operationId===created.operationId&&op.requestSha256===createSHA&&op.draftAvailability==='active','durable-receipt');
      }
      if(req.method==='POST'&&req.path===V1+'/attachments/export')assert(bytes.equals(FILE),'exported-file');
      if(req.method==='POST'&&req.path===V2+'/draft-lineage')assert(parsedJSON(bytes).data.kind==='manual','origin-kind');
      if(req.method==='POST'&&req.path===V2+'/send/preflight'){
        preview=parsedJSON(bytes).data.preview;
        assert(preview.simulation===false&&preview.subject===SUBJECT&&preview.text===FINAL_TEXT&&preview.bccCount===1&&preview.attachments.length===1&&
          exact(sumPattern,preview.previewSha256)&&exact(sumPattern,preview.payloadSha256)&&exact(sumPattern,preview.objectPinsSha256),'preflight-receipt');
      }
      if(req.method==='POST'&&req.path===V2+'/send'){
        const op=parsedJSON(bytes).data.operation;
        assert(op.outcome==='accepted'&&op.providerMessageId===PROVIDER_ID&&op.draftConsumed===true&&op.handoffObserved===true&&op.retryAllowed===false&&op.requestSha256===confirmSHA,'accepted-receipt');
        acceptedReceipt=op;
      }
      if(req.method==='GET'&&req.path===V2+'/send')assert(same(parsedJSON(bytes).data.operation,acceptedReceipt),'lookup-receipt');
    }
    const headers={};
    for(const key of ['content-type','content-length','cache-control','content-disposition','content-digest','x-inbox-revision','x-attachment-revision','x-attachment-id','x-content-type-options','content-security-policy','referrer-policy','content-encoding','content-range']){
      const value=response.headers.get(key);if(value!==null)headers[key]=value;
    }
    await output({version:1,seq:f.seq,status:response.status,headers,bodyBase64:bytes.toString('base64')});
  }
  async function finish(seq){
    assert(createPosts===1&&patchPosts===1&&filePosts===1&&exportPosts===1&&classifyPosts>=1&&durableGets>=1&&confirmPosts===1&&lookupGets>=1&&providerCalls===1&&egress===0&&acceptedReceipt!==null,'finish-counts');
    const count=async(table)=>(await first('SELECT count(*) n FROM '+table)).n;
    assert(await count('workspace_real_send_intents')===1&&await count('workspace_real_send_results')===1&&await count('workspace_delivery_attempts')===1&&
      await count('workspace_messages')===1&&await count('workspace_draft_lineage')===1&&await count('workspace_drafts')===0&&await count('workspace_real_send_delivery_evidence')===0,'finish-ledgers');
    const lineage=await first('SELECT kind,owner_user_id,draft_id,request_sha256 FROM workspace_draft_lineage');
    assert(lineage.kind==='manual'&&lineage.owner_user_id===OWNER&&lineage.draft_id===created.id&&lineage.request_sha256===createSHA,'finish-lineage');
    const intent=await first('SELECT request_sha256,preview_sha256,payload_sha256,object_pins_sha256,claimed_at,handoff_at FROM workspace_real_send_intents');
    assert(intent.request_sha256===confirmSHA&&intent.preview_sha256===preview.previewSha256&&intent.payload_sha256===providerSha&&intent.object_pins_sha256===preview.objectPinsSha256&&intent.claimed_at&&intent.handoff_at,'finish-pins');
    const result=await first('SELECT outcome,provider_message_id,payload_sha256 FROM workspace_real_send_results');
    assert(result.outcome==='accepted'&&result.provider_message_id===PROVIDER_ID&&result.payload_sha256===providerSha,'finish-result');
    const delivery=await first('SELECT status,attempts,delivered_at FROM workspace_delivery_statuses');
    assert(same(delivery,{status:'submitted',attempts:1,delivered_at:null}),'finish-delivery');
    const file=await first("SELECT filename,content_type,size,sha256,r2_key FROM workspace_attachments WHERE relation_type='message' AND message_id=?",created.id);
    assert(file&&file.filename==='contract.txt'&&file.content_type==='text/plain'&&file.size===FILE.length&&file.sha256===sha(FILE)&&Buffer.from(await (await bucket.get(file.r2_key)).arrayBuffer()).equals(FILE),'finish-file');
    await output({version:1,seq,finished:true,providerCalls,confirmPosts,lookupGets,egress,accepted:true,lineage:true});
  }
  stage='stdio';await output({version:1,seq:0,ready:true,ownerUserId:OWNER});
  let seq=0,pending=Buffer.alloc(0),done=false;
  outer: for await(const chunk of process.stdin){
    let offset=0;
    while(offset<chunk.length){
      const newline=chunk.indexOf(10,offset),end=newline<0?chunk.length:newline;
      assert(pending.length+end-offset<=MAX_LINE,'line-size');
      pending=Buffer.concat([pending,chunk.subarray(offset,end)]);
      if(newline<0)break;
      const f=parsedJSON(pending);pending=Buffer.alloc(0);offset=newline+1;
      assert(f&&f.version===1&&Number.isSafeInteger(f.seq)&&f.seq===++seq&&seq<=MAX_CALLS,'sequence');
      if(keys(f,['version','seq','finish'])&&f.finish===true){await finish(seq);done=true;break outer;}
      if(keys(f,['version','seq','pruneCreateReceipt'])&&f.pruneCreateReceipt===true){
        assert(created!==null&&!pruned&&confirmPosts===0,'prune-state');
        const result=await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=? AND draft_id=? AND owner_user_id=?',created.operationId,created.id,OWNER);
        assert(result.meta.changes===1,'prune-count');pruned=true;await output({version:1,seq,pruned:true});continue;
      }
      await exchange(f);
    }
  }
  assert(done,'unfinished-contract');
}catch(error){
  // Never print request/response bodies, cookies, synthetic credentials or
  // provider header values, even in local fixture failure diagnostics.
  const code=typeof error?.message==='string'&&/^[a-z][a-z0-9-]{1,48}$/u.test(error.message)?error.message:'fixture-error';
  process.stderr.write('FAIL native-contract '+stage+' '+code+'\n');process.exitCode=1;
}finally{
  if(deadline)clearTimeout(deadline);
  process.stdin.destroy();
  if(mf)await mf.dispose();
}
