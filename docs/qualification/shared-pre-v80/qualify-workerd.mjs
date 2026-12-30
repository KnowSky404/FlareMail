/** Actual old-base built Worker, local-only Workerd D1/R2/KV, no external requests. */
import assert from 'node:assert/strict';
import { randomBytes, scryptSync, randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';
const [candidateDir, migrationDir] = process.argv.slice(2);
assert.equal(process.argv.length, 4, 'candidate checkout and reviewed migration directory only');
const root = await realpath(candidateDir), migrations = await realpath(migrationDir);
const git = (...args) => {
  const result = spawnSync('git', ['-C',root,...args], {encoding:'utf8'});
  assert.equal(result.status, 0, 'candidate Git provenance failed'); return result.stdout.trim();
};
assert.equal(git('rev-parse','HEAD'),'d5a8bfa2fa78a5e9a58cc5a279699dc24c406b0c');
assert.equal(git('status','--porcelain','--untracked-files=normal'),'','Candidate checkout must be clean');
assert.equal(git('rev-parse','HEAD^'),'c655e89ef8be342c4e8fa49be99f45209bbc7076');
assert.equal(git('rev-parse','HEAD^{tree}'),'8bcca176d4bb7de08b645472bc035c452ca83a14');
git('diff','--quiet','HEAD','--','src','worker','migrations','schema.sql','package.json','bun.lock','cloudflare.config.ts','cloudflare.local.json','vite.config.ts');
const dir=resolve(root,'worker/.cloudflare/output/v1/workers/default');
const local=JSON.parse(await readFile(resolve(root,'cloudflare.local.json'),'utf8'));
assert.equal(local.vars.APP_ENV,'development');
const plugin=createRequire(await realpath(resolve(root,'node_modules/@cloudflare/vite-plugin/dist/index.mjs')));
const {Miniflare,convertV4MiniflareOptions}=await import(pathToFileURL(plugin.resolve('miniflare')));
const modules=['index.js',...(await readdir(resolve(dir,'bundle/assets'),{recursive:true})).filter(s=>s.endsWith('.js')).map(s=>'assets/'+s).sort()];
const bundleHash=createHash('sha256');
for(const path of modules){const bytes=await readFile(resolve(dir,'bundle',path));bundleHash.update(path+'\0'+bytes.length+'\0').update(bytes);}
console.log('SOURCE',git('rev-parse','HEAD'),'tree='+git('rev-parse','HEAD^{tree}'),'bundle-js-sha256='+bundleHash.digest('hex'));
const zone='b'.repeat(32), productionZone='a'.repeat(32), account='c'.repeat(32), workerName='flaremail';
const owner='synthetic-owner', previewOwner='synthetic-pre-owner';
let reads=0, unexpected=0, providerPosts=0;
const config=convertV4MiniflareOptions({
  host:'127.0.0.1',port:0,unsafeTriggerHandlers:true,telemetry:{enabled:false},compatibilityDate:local.compatibilityDate,compatibilityFlags:local.compatibilityFlags,
  modules:modules.map(s=>({type:'ESModule',path:resolve(dir,'bundle',s)})),modulesRoot:resolve(dir,'bundle'),name:workerName,
  serviceBindings:{ASSETS:()=>new Response(null,{status:404})},
  bindings:{APP_ENV:'production',AUTH_MODE:'local',APP_VERSION:'production+'+git('rev-parse','--short=7','HEAD'),OUTBOUND_PROVIDER:'resend',
    RESEND_API_KEY:'re_SYNTHETIC_NEVER_NETWORK', RESEND_WEBHOOK_SECRET:'whsec_'+randomBytes(32).toString('base64'),
    AUTO_REPLY_ENABLED:'false',INBOUND_NOTIFICATION_ENABLED:'false',TELEGRAM_ENABLED:'true',
    TELEGRAM_BOT_TOKEN:'123456:abcdefghijklmnopqrstuvwxyz',TELEGRAM_BOT_USERNAME:'flaremail_bot',TELEGRAM_WEBHOOK_SECRET:'synthetic-webhook-only',
    APP_BASE_URL:'https://mail.example.test',ALLOW_FAKE_SERVICES:'false',CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN:'synthetic-read-only',
    PRE_INBOUND_SETTINGS:{recipient:'reserved@preview.test',enabled:true},
    INBOUND_ROUTING_SCOPE:{environment:'production',workerName}},
  d1Databases:{DB:'bridge-prod',PRE_INBOUND_DB:'bridge-pre',INBOUND_ROUTING_DB:'bridge-registry'},
  r2Buckets:{BUCKET:'bridge-prod',PRE_INBOUND_BUCKET:'bridge-pre'},kvNamespaces:{OAUTH_KV:'bridge-prod'},
  outboundService:async request=>{
    const url=new URL(request.url);
    if(url.origin==='https://api.cloudflare.com'&&request.method==='GET'&&request.headers.get('authorization')==='Bearer synthetic-read-only'){
      if(url.pathname===`/client/v4/zones/${zone}`){reads++;return Response.json({success:true,result:{id:zone,name:'preview.test',account:{id:account}}});}
      if(url.pathname===`/client/v4/zones/${zone}/email/routing/rules/catch_all`){reads++;return Response.json({success:true,result:{enabled:true,actions:[{type:'worker',value:[workerName]}]}});}
    }
    if(request.method==='POST')providerPosts++;
    unexpected++;return new Response(null,{status:503});
  }
});
assert.equal(config.workers.length,1);assert.equal(config.workers[0].dev.outboundService.type,'fetcher');
assert.equal(typeof config.workers[0].dev.outboundService.handler,'function');
const mf=new Miniflare(config);
const migrationFiles=(await readdir(migrations)).filter(f=>/^\d{4}_.+\.sql$/u.test(f)).sort();
assert.deepEqual(migrationFiles.map(f=>Number(f.slice(0,4))),Array.from({length:56},(_,i)=>i+1));
const migrationManifest=JSON.parse(await readFile(new URL('./migration-sha256.json',import.meta.url),'utf8'));
assert.deepEqual(Object.fromEntries(await Promise.all(migrationFiles.map(async name=>[name,createHash('sha256').update(await readFile(resolve(migrations,name))).digest('hex')]))),migrationManifest,'Migration input bytes must match the reviewed sequence');
// Python's SQLite parser is solely for statement boundaries. D1 itself is
// real Workerd SQLite; each actual migration is a single atomic D1 batch.
const parser='import json,sqlite3,sys\nfor p in sys.argv[1:]:\n s="";a=[]\n for l in open(p,encoding="utf-8"):\n  s+=l\n  if sqlite3.complete_statement(s):\n   a.append(s.strip());s=""\n if s.strip() and any(x.strip() and not x.lstrip().startswith("--") for x in s.splitlines()): raise ValueError("unfinished SQL")\n print(json.dumps(a))';
const parsed=spawnSync('python3',['-c',parser,...migrationFiles.map(f=>resolve(migrations,f)),resolve(root,'routing-migrations/0001_ownership.sql')],{encoding:'utf8',maxBuffer:8*1024*1024});
assert.equal(parsed.status,0,'ordered migration parse failed');
const plans=parsed.stdout.trim().split('\n').map(line=>JSON.parse(line));assert.equal(plans.length,57);
const apply=(db,i)=>db.batch(plans[i-1].map(sql=>db.prepare(sql)));
const first=(db,sql,...args)=>db.prepare(sql).bind(...args).first();
const all=async(db,sql,...args)=>(await db.prepare(sql).bind(...args).all()).results;
const run=(db,sql,...args)=>db.prepare(sql).bind(...args).run();
const count=async(db,table)=>Number((await first(db,`SELECT count(*) n FROM ${table}`)).n);
const sha=x=>createHash('sha256').update(x).digest('hex');
const ts=()=>new Date().toISOString(), future=()=>new Date(Date.now()+86400000).toISOString();
const marker=async(db)=>Number((await first(db,"SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")).schema_version);
const mime=(recipient,tag)=>{
 const attachment=Buffer.from('synthetic attachment '+tag);
 return {attachment,raw:Buffer.from([
    'From: Synthetic sender <sender@outside.test>',`To: ${recipient}`,`Subject: Shared PRE ${tag}`,
    `Message-ID: <${tag}@sender.test>`,'Date: Wed, 30 Dec 2026 00:00:00 +0000','MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="synthetic-boundary"','','--synthetic-boundary',
    'Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: 8bit','',`Synthetic message ${tag}\r\n${('synthetic canonical body ' + 'x'.repeat(60) + '\r\n').repeat(3400)}`,
    '--synthetic-boundary','Content-Type: text/plain; name="file.txt"','Content-Disposition: attachment; filename="file.txt"',
    'Content-Transfer-Encoding: base64','',attachment.toString('base64'),'--synthetic-boundary--',''
  ].join('\r\n'))};
};
try {
 const endpoint=await mf.ready;assert.equal(endpoint.hostname,'127.0.0.1');
 const prod=await mf.getD1Database('DB'),pre=await mf.getD1Database('PRE_INBOUND_DB'),registry=await mf.getD1Database('INBOUND_ROUTING_DB');
 const prodBucket=await mf.getR2Bucket('BUCKET'),preBucket=await mf.getR2Bucket('PRE_INBOUND_BUCKET');
 for(let n=1;n<=43;n++){await apply(prod,n);await apply(pre,n);}await apply(registry,57);
 assert.equal(await marker(prod),43);assert.equal(await marker(pre),43);
 const pass=randomBytes(24).toString('base64url'),salt=randomBytes(16);
 const hash=`scrypt-v1$65536$8$2$${salt.toString('base64url')}$${scryptSync(pass,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024}).toString('base64url')}`;
 for(const [db,id,dom,z] of [[prod,owner,'prod.test',productionZone],[pre,previewOwner,'preview.test',zone]]){
  await run(db,"INSERT INTO workspace_users(id,name,role,email,forwarding_enabled) VALUES(?,'Synthetic owner','Owner',?,0)",id,'owner@'+dom);
  await run(db,'INSERT INTO workspace_owner VALUES(1,?)',id);
  await run(db,`INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,cloudflare_account_id,worker_name,enabled,
     unknown_recipient_policy,catch_all_target,catch_all_checked_at,cloudflare_checked_at,cloudflare_next_check_at,resend_next_check_at)
     VALUES(?,?,?,?,?,?,1,'collect','this_worker',?,?,?,?)`,'domain-'+dom,id,dom,z,account,workerName,ts(),ts(),future(),future());
  for(const localPart of db===prod?['owner']:['pre','reserved']){
   await run(db,`INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,receive_enabled,send_enabled,lifecycle_status,routing_state,routing_owner)
      VALUES(?,?,?,?,?,1,1,'active','active','flaremail')`,localPart+'-'+dom,id,'domain-'+dom,localPart+'@'+dom,localPart);
   await run(registry,'INSERT INTO inbound_routing_ownership(kind,route_key,environment) VALUES(?,?,?)','mailbox',localPart+'@'+dom,db===prod?'production':'preview');
  }
  await run(registry,'INSERT INTO inbound_routing_ownership(kind,route_key,environment) VALUES(?,?,?)','catch_all',dom,db===prod?'production':'preview');
 }
 await run(prod,"INSERT INTO workspace_auth_credentials VALUES(?,'syntheticowner',?,?)",owner,hash,ts());
 await run(pre,"INSERT INTO workspace_drafts(id,user_id,subject,idempotency_key) VALUES('historical-draft',?,'historical draft','historic-key')",previewOwner);
 const draftFile=Buffer.from('historical file'); const draftBody=Buffer.from('historical body');
 await preBucket.put('synthetic/draft-file',draftFile); await preBucket.put('synthetic/draft-body',draftBody);
 await run(pre,`INSERT INTO workspace_attachments(id,user_id,message_id,filename,r2_key,relation_type,state,sha256,size)
   VALUES('historic-file',?,'historical-draft','historic.txt','synthetic/draft-file','draft','ready',?,?)`,previewOwner,sha(draftFile),draftFile.length);
 await run(pre,`INSERT INTO mail_body_objects(id,owner_user_id,entity_type,entity_id,r2_key,size_bytes,sha256,state,created_at,updated_at)
   VALUES('historic-body',?,'draft','historical-draft','synthetic/draft-body',?,?,'active',?,?)`,previewOwner,draftBody.length,sha(draftBody),ts(),ts());
 await run(pre,"UPDATE workspace_drafts SET body_object_id='historic-body' WHERE id='historical-draft'");
 let cookie='';
 async function http(path,{method='GET',body,auth=true}={}){
   const url=new URL(path,endpoint);assert.equal(url.origin,endpoint.origin);
   return fetch(url,{method,redirect:'error',headers:{...(auth&&cookie?{cookie}:{}),...(method!=='GET'?{origin:endpoint.origin}:{}),...(body?{'content-type':'application/json'}:{})},body});
 }
 const login=await http('/api/workspace/session',{method:'POST',body:JSON.stringify({username:'syntheticowner',password:pass,remember:false})});
 assert.equal(login.status,200);cookie=login.headers.getSetCookie().find(c=>/session=/u.test(c))?.split(';')[0]??'';assert(cookie);
 async function readiness(status,code){
  const response=await http('/api/readiness?scope=system'); const body=await response.json();
  assert.equal(response.status,status,JSON.stringify({status:response.status,error:body.error?.code}));
  if(code)assert.equal(body.error.code,code);
  else {assert.equal(body.ok,true);assert.deepEqual(body.inboundRouting,{environment:'production',readOnly:false});}
 }
 async function deliver(recipient,payload){
  const url=new URL('/cdn-cgi/local/email',endpoint);url.searchParams.set('from','sender@outside.test');url.searchParams.set('to',recipient);url.searchParams.set('format','json');
  const response=await fetch(url,{method:'POST',redirect:'error',body:payload.raw});
  const body=await response.json();assert.equal(body.forwards?.length??0,0);assert.equal(body.replies?.length??0,0);return {status:response.status,body};
 }
 const accepted=res=>{assert.equal(res.status,200);assert.equal(res.body.outcome,'ok');assert(!res.body.rejectReason);};
 const rejected=res=>{assert.equal(res.body.outcome,'ok');assert(res.body.rejectReason);};
 async function checkStored(db,bucket,recipient,tag,payload){
   const row=await first(db,'SELECT id,owner_user_id,"to",recipient_status,raw_key,body_object_id FROM email_messages WHERE message_id=?','<'+tag+'@sender.test>');
   assert(row,`missing ${tag}`);assert.equal(row.to,recipient);const raw=await bucket.get(row.raw_key);assert(raw);assert.deepEqual(Buffer.from(await raw.arrayBuffer()),payload.raw);
   const attachment=await first(db,"SELECT r2_key,sha256,size FROM workspace_attachments WHERE message_id=? AND relation_type='inbound'",row.id);
   assert.equal(attachment.sha256,sha(payload.attachment));assert.equal(Number(attachment.size),payload.attachment.length);
   const file=await bucket.get(attachment.r2_key);assert(file);assert.deepEqual(Buffer.from(await file.arrayBuffer()),payload.attachment);
   const body=await first(db,'SELECT r2_key,sha256 FROM mail_body_objects WHERE id=?',row.body_object_id);assert(body);
   const obj=await bucket.get(body.r2_key);assert(obj);assert.equal(sha(Buffer.from(await obj.arrayBuffer())),body.sha256);
   const claim=await first(db,'SELECT status FROM workspace_inbound_ingest_claims WHERE storage_id=?',row.id);assert.equal(claim.status,'completed');
   return row;
 }
 async function refreshPre(v){
   const previousClock=v>=51?Number((await first(pre,'SELECT generation FROM workspace_send_clock WHERE singleton=1')).generation):null;
   const reset=await run(pre,"UPDATE mail_domains SET cloudflare_next_check_at=NULL WHERE id='domain-preview.test'");
   if(previousClock!==null){
     // D1 counts the direct domain UPDATE plus the clock trigger.
     assert.equal(reset.meta.changes,2);
     assert.equal(Number((await first(pre,'SELECT generation FROM workspace_send_clock WHERE singleton=1')).generation),previousClock+1);
   }
   const before=reads;
   const clock=v>=51?Number((await first(pre,'SELECT generation FROM workspace_send_clock WHERE singleton=1')).generation):null;
   const url=new URL('/cdn-cgi/local/scheduled',endpoint);url.searchParams.set('cron','* * * * *');url.searchParams.set('time',String(Date.now()));url.searchParams.set('format','json');
   const response=await fetch(url,{redirect:'error'});assert.equal(response.status,200);
   // Scheduled handler dispatch returns before its waitUntil tasks necessarily finish.
   // Observe this invocation's two reads and released lease, with a bounded timeout.
   let health;const deadline=Date.now()+5000;
   do {
     health=await first(pre,"SELECT catch_all_target,catch_all_checked_at,last_error_code,cloudflare_check_token FROM mail_domains WHERE id='domain-preview.test'");
     if(reads-before===2&&health.cloudflare_check_token===null)break;
     await new Promise(resolve=>setTimeout(resolve,20));
   }while(Date.now()<deadline);
   assert.equal(health.last_error_code,'preview_catch_all_cron_verified');assert.equal(health.catch_all_target,'this_worker');assert.equal(health.cloudflare_check_token,null);assert.equal(reads-before,2);
   if(clock!==null)assert.equal(Number((await first(pre,'SELECT generation FROM workspace_send_clock WHERE singleton=1')).generation),clock+2);
 }
 let historical;
 await readiness(200);
 await run(pre,"UPDATE workspace_schema_metadata SET schema_version=56 WHERE schema_name='flaremail'");await readiness(503,'INBOUND_ROUTING_NOT_READY');
 await run(pre,"UPDATE workspace_schema_metadata SET schema_version=43 WHERE schema_name='flaremail'");
 for(const [rec,tag] of [['owner@prod.test','ordinary-prod'],['unknown@prod.test','catchall-prod']]){
   let data=mime(rec,tag);accepted(await deliver(rec,data));assert.equal((await checkStored(prod,prodBucket,rec,tag,data)).owner_user_id,owner);
 }
 const prodRows=await count(prod,'email_messages'),prodKeys=(await prodBucket.list()).objects.map(x=>x.key).sort();
 const rowCount=(db,table)=>count(db,table);
 const histData=mime('reserved@preview.test','historical-pre');accepted(await deliver('reserved@preview.test',histData));historical=await checkStored(pre,preBucket,'reserved@preview.test','historical-pre',histData);
 await run(pre,"INSERT INTO blocked_senders(owner_user_id,email,created_at) VALUES(?, 'sender@outside.test',?)",previewOwner,ts());
 let reservation=null, draftProtected=null, fileProtected=null, bodyProtected=null, generationProtected=null;
 for(let v=43;v<=56;v++){
   if(v>43)await apply(pre,v);
   assert.equal(await marker(pre),v);assert.equal(await marker(prod),43);
   await readiness(200);
   if(v===53){const id='real-v1.'+randomUUID();const d='a'.repeat(64);
      await run(pre,`INSERT INTO workspace_real_send_intents(operation_id,draft_id,owner_user_id,request_sha256,preview_sha256,payload_sha256,source_revision,identity_revision,executor_sha256,object_pins_sha256,outcome,reserved_at)
       VALUES(?,'historical-draft',?,?,?,?,?,?,?,?,'unknown',?)`,id,previewOwner,d,d,d,d,d,d,d,ts());
      reservation=await first(pre,'SELECT * FROM workspace_real_send_intents WHERE operation_id=?',id);
      draftProtected=await first(pre,"SELECT * FROM workspace_drafts WHERE id='historical-draft'");
      fileProtected=await first(pre,"SELECT * FROM workspace_attachments WHERE id='historic-file'");
      bodyProtected=await first(pre,"SELECT * FROM mail_body_objects WHERE id='historic-body'");
      generationProtected=await first(pre,"SELECT * FROM workspace_draft_generations WHERE draft_id='historical-draft'");
   }
   await refreshPre(v);
   const selection=v>=47?Number((await first(pre,'SELECT selection FROM workspace_organization_clock WHERE singleton=1')).selection):null;
   const filing=v>=52?Number((await first(pre,'SELECT generation FROM workspace_filing_clock WHERE singleton=1')).generation):null;
   const n=await rowCount(pre,'email_messages');
   for(const [rec,kind] of [['pre@preview.test','managed'],['unknown@preview.test','unregistered']]){
     const tag=`stage-${v}-${kind}`,data=mime(rec,tag);accepted(await deliver(rec,data));accepted(await deliver(rec,data));
     const row=await checkStored(pre,preBucket,rec,tag,data);assert.equal(row.owner_user_id,previewOwner);assert.equal(row.recipient_status,kind);
     assert(await first(pre,'SELECT 1 FROM workspace_email_states WHERE email_message_id=? AND quarantined_at IS NOT NULL',row.id));
   }
   rejected(await deliver('reserved+tag@preview.test',mime('reserved+tag@preview.test',`stage-${v}-reserved-sub`)));
   rejected(await deliver('outside@unowned.test',mime('outside@unowned.test',`stage-${v}-unowned`)));
   assert.equal(await rowCount(pre,'email_messages'),n+2);assert.equal(await rowCount(prod,'email_messages'),prodRows);
   assert.deepEqual((await prodBucket.list()).objects.map(x=>x.key).sort(),prodKeys);
   if(selection!==null)assert.equal(Number((await first(pre,'SELECT selection FROM workspace_organization_clock WHERE singleton=1')).selection),selection+2);
   if(filing!==null)assert.equal(Number((await first(pre,'SELECT generation FROM workspace_filing_clock WHERE singleton=1')).generation),filing+2);
   assert.equal(await count(pre,'workspace_telegram_deliveries'),0);assert.equal(await count(pre,'mail_ai_jobs'),0);
   assert.deepEqual(await checkStored(pre,preBucket,'reserved@preview.test','historical-pre',histData),historical);
   assert.deepEqual(Buffer.from(await (await preBucket.get('synthetic/draft-file')).arrayBuffer()),draftFile);
   assert.deepEqual(Buffer.from(await (await preBucket.get('synthetic/draft-body')).arrayBuffer()),draftBody);
   assert.equal((await first(pre,"SELECT subject FROM workspace_drafts WHERE id='historical-draft'")).subject,'historical draft');
   if(v>=53){assert.deepEqual(await first(pre,'SELECT * FROM workspace_real_send_intents WHERE operation_id=?',reservation.operation_id),reservation);
     assert.deepEqual(await first(pre,"SELECT * FROM workspace_drafts WHERE id='historical-draft'"),draftProtected);
     assert.deepEqual(await first(pre,"SELECT * FROM workspace_attachments WHERE id='historic-file'"),fileProtected);
     assert.deepEqual(await first(pre,"SELECT * FROM mail_body_objects WHERE id='historic-body'"),bodyProtected);
     assert.deepEqual(await first(pre,"SELECT * FROM workspace_draft_generations WHERE draft_id='historical-draft'"),generationProtected);
     assert.equal(await count(pre,'workspace_real_send_results'),0);}
   assert.equal(unexpected,0);assert.equal(providerPosts,0);
   console.log(`STAGE ${v} PASS readiness + actual SMTP managed/collect/dedupe/subaddress + scheduled catchall + preserved historical draft and reservation when present`);
 }
 // Current fully migrated secondary PRE is ready; primary old workspace remains strict.
 await run(prod,"UPDATE workspace_schema_metadata SET schema_version=56 WHERE schema_name='flaremail'");await readiness(503,'SCHEMA_NOT_READY');
 await run(prod,"UPDATE workspace_schema_metadata SET schema_version=43 WHERE schema_name='flaremail'");await readiness(200);
 await run(pre,"UPDATE workspace_schema_metadata SET schema_version=57 WHERE schema_name='flaremail'");await readiness(503,'INBOUND_ROUTING_NOT_READY');
 await run(pre,"UPDATE workspace_schema_metadata SET schema_version=56 WHERE schema_name='flaremail'");
 const trigger=(await first(pre,"SELECT sql FROM sqlite_master WHERE type='trigger' AND name='draft_lineage_delete'")).sql;
 await run(pre,'DROP TRIGGER draft_lineage_delete');await readiness(503,'INBOUND_ROUTING_NOT_READY');
 await run(pre,"CREATE TRIGGER draft_lineage_delete BEFORE DELETE ON workspace_draft_lineage BEGIN SELECT 1; END");await readiness(503,'INBOUND_ROUTING_NOT_READY');
 await run(pre,'DROP TRIGGER draft_lineage_delete');await run(pre,trigger);await readiness(200);
 const clock=(await first(pre,'SELECT generation FROM workspace_filing_clock WHERE singleton=1')).generation;
 await run(pre,'DELETE FROM workspace_filing_clock WHERE singleton=1');await readiness(503,'INBOUND_ROUTING_NOT_READY');
 await run(pre,'INSERT INTO workspace_filing_clock VALUES(1,?)',clock);await readiness(200);
 const beforeKeys=(await preBucket.list()).objects.map(x=>x.key).sort(),beforeRows=await count(pre,'email_messages');
 await run(pre,"CREATE TRIGGER synthetic_ingest_fault BEFORE INSERT ON email_messages BEGIN SELECT RAISE(ABORT,'synthetic ingest fault'); END");
 await readiness(503,'INBOUND_ROUTING_NOT_READY');
 const fault=mime('pre@preview.test','fault-cleanup');const failed=await deliver('pre@preview.test',fault);assert.equal(failed.status,500);
 assert.equal(await count(pre,'email_messages'),beforeRows);assert.deepEqual((await preBucket.list()).objects.map(x=>x.key).sort(),beforeKeys);
 assert.equal(await first(pre,"SELECT 1 FROM workspace_inbound_ingest_claims WHERE dedupe_key LIKE '%fault-cleanup@sender.test%'"),null);
 assert.equal(await count(prod,'email_messages'),prodRows);await run(pre,'DROP TRIGGER synthetic_ingest_fault');accepted(await deliver('pre@preview.test',fault));await checkStored(pre,preBucket,'pre@preview.test','fault-cleanup',fault);
 const race=mime('pre@preview.test','parallel-dedupe'), prior=await count(pre,'email_messages');
 const parallel=await Promise.all([deliver('pre@preview.test',race),deliver('pre@preview.test',race)]);assert(parallel.some(x=>x.status===200&&!x.body.rejectReason));
 accepted(await deliver('pre@preview.test',race));assert.equal(await count(pre,'email_messages'),prior+1);await checkStored(pre,preBucket,'pre@preview.test','parallel-dedupe',race);
 await readiness(200);assert.equal(await marker(prod),43);assert.equal(await marker(pre),56);
 assert.equal(await count(prod,'email_messages'),prodRows);assert.deepEqual((await prodBucket.list()).objects.map(x=>x.key).sort(),prodKeys);
 assert.deepEqual(await all(pre,'PRAGMA foreign_key_check'),[]);assert.equal(unexpected,0);assert.equal(providerPosts,0);
 console.log('PASS actual Workerd stages 43→56 (14), strict readiness negatives, SMTP rollback/retry/race, synthetic-only health GETs='+reads+', unexpected='+unexpected+', providerPosts='+providerPosts);
}finally{await mf.dispose();}
