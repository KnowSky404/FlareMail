/** Real built Web UI + isolated Workerd/D1/R2. Never forwards any external request. */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, scryptSync, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, extname } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const root=fileURLToPath(new URL('../..',import.meta.url));
const dir=resolve(root,'worker/.cloudflare/output/v1/workers/default');
const arg=process.argv[2]??'';assert(process.argv.length<=3&&['','--legacy52','--closed54','--closed55','--reply55','--reply56','--manual56','--guard56','--lifecycle56','--forward56','--forward-ui56','--source-gates56','--copy56','--copy-ui56','--ready-files53','--ready-files54','--ready-files55','--ready-files56','--ready-ui56','--file-lanes56','--failed-recovery53','--failed-recovery54','--failed-recovery55','--failed-recovery56','--failed-client53','--failed-client54','--failed-client55','--failed-client56','--failed-ui55','--failed-ui56','--typed55','--typed56'].includes(arg),'fixed local fixtures only');
const readyFilesCase=/^--ready-files(53|54|55|56)$/.test(arg);
const failedRecoveryCase=/^--failed-recovery(53|54|55|56)$/.test(arg);
const failedClientCase=/^--failed-client(53|54|55|56)$/.test(arg);
const failedUICase=/^--failed-ui(55|56)$/.test(arg);
const schema=readyFilesCase||failedRecoveryCase||failedClientCase||failedUICase?Number(arg.slice(-2)):arg==='--legacy52'?52:arg==='--closed54'?54:['--typed56','--manual56','--reply56','--guard56','--lifecycle56','--forward56','--forward-ui56','--source-gates56','--copy56','--copy-ui56','--ready-ui56','--file-lanes56'].includes(arg)?56:55;
const copyCase=arg==='--copy56'||arg==='--copy-ui56';
const local=JSON.parse(await readFile(resolve(root,'cloudflare.local.json'),'utf8'));
assert.equal(local.vars.APP_ENV,'development');
const plugin=createRequire(await realpath(resolve(root,'node_modules/@cloudflare/vite-plugin/dist/index.mjs')));
const {Miniflare,convertV4MiniflareOptions}=await import(pathToFileURL(plugin.resolve('miniflare')));
const git=(...args)=>{const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'});assert.equal(r.status,0,'Git provenance failed; use fresh exact local build');return r.stdout.trim();};
git('diff','--quiet','HEAD','--','src','worker','migrations','schema.sql','bun.lock','package.json','cloudflare.config.ts','cloudflare.local.json','vite.config.ts','scripts/cloudflare.ts','scripts/cloudflare-target.ts');
const source=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}');
const modules=['index.js',...(await readdir(resolve(dir,'bundle/assets'),{recursive:true})).filter(s=>s.endsWith('.js')).map(s=>'assets/'+s).sort()];
const bundleHash=createHash('sha256');
for(const path of modules){const bytes=await readFile(resolve(dir,'bundle',path));bundleHash.update(path+'\0'+bytes.length+'\0').update(bytes);}
console.log('SOURCE',source,'tree='+tree,'bundle-js-sha256='+bundleHash.digest('hex'));
const owner='synthetic-owner', addressId='synthetic-address',domainId='synthetic-domain';
const assetRoot=resolve(dir,'assets');
const mime={'.js':'application/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'};
let providerCalls=[],unexpectedEgress=0;
const config=convertV4MiniflareOptions({
  host:'127.0.0.1',port:0,unsafeTriggerHandlers:true,telemetry:{enabled:false},compatibilityDate:local.compatibilityDate,compatibilityFlags:local.compatibilityFlags,
  modules:modules.map(s=>({type:'ESModule',path:resolve(dir,'bundle',s)})),modulesRoot:resolve(dir,'bundle'),name:'flaremail',
  serviceBindings:{ASSETS:async request=>{
    const path=resolve(assetRoot,'.'+decodeURIComponent(new URL(request.url).pathname));
    if(!path.startsWith(assetRoot+'/'))return new Response(null,{status:404});
    try{return new Response(await readFile(path),{headers:{'content-type':mime[extname(path)]??'application/octet-stream'}});}
    catch{return new Response(null,{status:404});}
  }},
  // No actual credentials; all fetches go to the fixture callback below.
  // APP_ENV preview exercises the exact deployed handler, not a test-only route.
  bindings:{AUTH_MODE:'local',AUTO_REPLY_ENABLED:'false',INBOUND_NOTIFICATION_ENABLED:'false',TELEGRAM_ENABLED:'false',
    ...(schema===52?{APP_ENV:'development',ALLOW_FAKE_SERVICES:'true',OUTBOUND_PROVIDER:'demo'}:
      {APP_ENV:'preview',ALLOW_FAKE_SERVICES:'false',REAL_V2_ENABLED:'true',REAL_V2_PROVIDER:'resend',REAL_V2_OWNER_USER_ID:owner,REAL_V2_RESEND_API_KEY:'re_SYNTHETIC_INVALID_ONLY_NOT_A_REAL_KEY',REAL_V2_WEBHOOK_ENABLED:'true',REAL_V2_RESEND_WEBHOOK_SECRET:'whsec_'+randomBytes(32).toString('base64')})},
  d1Databases:{DB:'web-real-composer-synthetic'},r2Buckets:{BUCKET:'web-real-composer-synthetic'},kvNamespaces:{OAUTH_KV:'web-real-composer-synthetic'},
  outboundService:async request=>{
    if(request.url!=='https://api.resend.com/emails'||request.method!=='POST'){
      unexpectedEgress++;return new Response(null,{status:503});
    }
    assert.equal(request.headers.get('authorization'),'Bearer re_SYNTHETIC_INVALID_ONLY_NOT_A_REAL_KEY');
    const body=await request.json();providerCalls.push(body);
    if(body.subject==='Synthetic unknown')return new Response(null,{status:503});
    return Response.json({id:'12345678-1234-4abc-8abc-'+(0x123456789abb+providerCalls.length).toString(16).padStart(12,'0')});
  }
});
assert.equal(config.workers.length,1);assert.equal(config.workers[0].dev.outboundService.type,'fetcher');
assert.equal(typeof config.workers[0].dev.outboundService.handler,'function');
const mf=new Miniflare(config);
let browser;
const saveEvidence=process.env.FLAREMAIL_SYNTHETIC_SCREENSHOT_DIR;
try{
  const endpoint=await mf.ready;assert.equal(endpoint.hostname,'127.0.0.1');
  const db=await mf.getD1Database('DB'), first=(sql,...args)=>db.prepare(sql).bind(...args).first(),run=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const migrationFiles=(await readdir(resolve(root,'migrations'))).filter(f=>/^\d+.*\.sql$/u.test(f)&&Number(f.slice(0,4))<=schema).sort();
  const parser='import json,sqlite3,sys\nfor p in sys.argv[1:]:\n s="";a=[]\n for l in open(p,encoding="utf-8"):\n  s+=l\n  if sqlite3.complete_statement(s):\n   a.append(s.strip());s=""\n if s.strip() and any(x.strip() and not x.lstrip().startswith("--") for x in s.splitlines()): raise ValueError("unfinished SQL")\n print(json.dumps(a))';
  const parsed=spawnSync('python3',['-c',parser,...migrationFiles.map(f=>resolve(root,'migrations',f))],{encoding:'utf8',maxBuffer:8*1024*1024});
  assert.equal(parsed.status,0);
  for(const line of parsed.stdout.trim().split('\n')){const statements=JSON.parse(line);if(statements.length)await db.batch(statements.map(s=>db.prepare(s)));}
  assert.equal((await first("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")).schema_version,schema);
  const pass=randomBytes(24).toString('base64url'),salt=randomBytes(16);
  const hash=`scrypt-v1$65536$8$2$${salt.toString('base64url')}$${scryptSync(pass,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024}).toString('base64url')}`;
  await run("INSERT INTO workspace_users(id,name,role,email,forwarding_enabled) VALUES(?,'Synthetic owner','Owner','owner@native.test',0)",owner);
  await run('INSERT INTO workspace_owner VALUES(1,?)',owner);
  await run("INSERT INTO workspace_auth_credentials VALUES(?,'syntheticowner',?,?)",owner,hash,new Date().toISOString());
  await run("INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name,enabled,resend_status,resend_sending_status,resend_checked_at) VALUES(?,?,'native.test','synthetic-zone','flaremail',1,'verified','enabled',?)",domainId,owner,new Date().toISOString());
  await run("INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,signature,receive_enabled,send_enabled,lifecycle_status,routing_state,routing_owner,is_default_sender) VALUES(?,?,?,'owner@native.test','owner','Synthetic owner','Synthetic signature',1,1,'active','active','flaremail',1)",addressId,owner,domainId);
  if(arg==='--forward56'||arg==='--forward-ui56'||arg==='--source-gates56'){
    for(const [id,subject] of [['fwd-source-inbox','Synthetic Inbox forward'],['fwd-source-lost','Synthetic lost forward'],['fwd-source-inactive','Synthetic inactive forward']]){
      const raw=Buffer.from(['From: Source Author <author@external.test>','To: owner@native.test, Other <other@external.test>','Cc: Team <team@external.test>','Message-ID: <'+id+'@external.test>','Subject: '+subject,'MIME-Version: 1.0','Content-Type: text/plain; charset=utf-8','','Synthetic forwarded body 中文 e\u0301',''].join('\r\n'));
      const response=await fetch(new URL('/cdn-cgi/local/email?from=author%40external.test&to=owner%40native.test',endpoint),{method:'POST',body:raw,headers:{'content-type':'message/rfc822'},redirect:'error'});
      assert.equal(response.status,200);assert(await first('SELECT id FROM email_messages WHERE message_id=?','<'+id+'@external.test>'));
    }
    // Historical Sent projection only; no provider or real mail is invoked to seed it.
    await run("INSERT INTO workspace_messages(id,user_id,folder,direction,from_name,from_email,to_name,to_email,to_json,subject,body,text_body,sent_at,sender_address_id) VALUES(?,?,'sent','outbound','Synthetic owner','owner@native.test','Prior recipient','other@external.test',?,'Synthetic Sent forward','Synthetic Sent body','Synthetic Sent body',?,?)",'forward-sent',owner,JSON.stringify([{name:'Prior recipient',email:'other@external.test'}]),new Date().toISOString(),addressId);
  }
  const copyPdf=Buffer.from('%PDF-1.7\nsynthetic original report'),copyText=Buffer.from('Synthetic original text attachment 中文'),copyPng=Buffer.from([137,80,78,71,13,10,26,10,0]);
  const copyBucket=copyCase?await mf.getR2Bucket('BUCKET'):null;
  if(copyCase){
    const raw=Buffer.from(['From: Source Author <author@external.test>','To: owner@native.test','Message-ID: <copy-inbox@external.test>','Subject: Synthetic Copy Inbox','MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="synthetic-copy-boundary"','','--synthetic-copy-boundary','Content-Type: text/plain; charset=utf-8','','Actual original body','--synthetic-copy-boundary','Content-Type: application/pdf; name="report.pdf"','Content-Disposition: attachment; filename="report.pdf"','Content-Transfer-Encoding: base64','',copyPdf.toString('base64'),'--synthetic-copy-boundary','Content-Type: text/plain; name="note.txt"','Content-Disposition: attachment; filename="note.txt"','Content-Transfer-Encoding: base64','',copyText.toString('base64'),'--synthetic-copy-boundary--',''].join('\r\n'));
    const response=await fetch(new URL('/cdn-cgi/local/email?from=author%40external.test&to=owner%40native.test',endpoint),{method:'POST',body:raw,headers:{'content-type':'message/rfc822'},redirect:'error'});
    assert.equal(response.status,200);const inbox=await first('SELECT id FROM email_messages WHERE message_id=?','<copy-inbox@external.test>');assert(inbox);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_attachments WHERE message_id=? AND relation_type='inbound' AND state='ready'",inbox.id)).n,2);
    await run("INSERT INTO workspace_messages(id,user_id,folder,direction,from_name,from_email,to_name,to_email,to_json,subject,body,text_body,sent_at,sender_address_id) VALUES(?,?,'sent','outbound','Synthetic owner','owner@native.test','Prior recipient','other@external.test',?,'Synthetic Copy Sent','Synthetic Sent body','Synthetic Sent body',?,?)",'copy-sent',owner,JSON.stringify([{name:'Prior recipient',email:'other@external.test'}]),new Date().toISOString(),addressId);
    const sourceFile='11111111-1111-4111-8111-111111111111',key='outbound/v1/2026-12-29/'+sourceFile+'/22222222-2222-4222-8222-222222222222.bin',sum=createHash('sha256').update(copyPng).digest('hex'),stamp=new Date().toISOString();
    await run("INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,disposition,updated_at) VALUES(?,?,?,'photo.png','image/png',?,?,'message','ready',?,'attachment',?)",sourceFile,owner,'copy-sent',copyPng.length,key,sum,stamp);
    const saved=await copyBucket.put(key,copyPng,{sha256:sum,httpMetadata:{contentType:'image/png'},customMetadata:{attachmentId:sourceFile,lifecycle:'draft'}});assert(saved&&saved.checksums.sha256);
  }
  if(arg==='--source-gates56'){
    await run("INSERT INTO workspace_drafts(id,user_id,from_name,from_email,sender_address_id,to_email,to_json,subject,body,updated_at) VALUES(?,?,'Synthetic owner','owner@native.test',?,'reader@external.test',?,'Synthetic unknown draft lineage','Old legacy text',?)",'unknown-source-draft',owner,addressId,JSON.stringify([{name:'Reader',email:'reader@external.test'}]),new Date().toISOString());
  }
  if(arg==='--reply55'||arg==='--reply56'){
    async function ingest(id,subject,replyHeader){
      const raw=Buffer.from(['From: Source Author <author@external.test>','To: owner@native.test, Other <other@external.test>','Cc: Team <team@external.test>',replyHeader,'Message-ID: <'+id+'@external.test>','Subject: '+subject,'MIME-Version: 1.0','Content-Type: text/plain; charset=utf-8','','Original synthetic reply text.',''].join('\r\n'));
      const url=new URL('/cdn-cgi/local/email?from=author%40external.test&to=owner%40native.test',endpoint);
      const response=await fetch(url,{method:'POST',body:raw,headers:{'content-type':'message/rfc822'},redirect:'error'});
      assert.equal(response.status,200);const row=await first('SELECT id,headers_json FROM email_messages WHERE message_id=?','<'+id+'@external.test>');assert(row);return row;
    }
    const fresh=await ingest('web-reply-fresh','Synthetic fresh source','Reply-To: Reply Target <reply@external.test>');
    const prior=await ingest('web-reply-old','Synthetic historical source','Reply-To: Reply Target <reply@external.test>');
    const invalid=await ingest('web-reply-invalid','Synthetic malformed source','Reply-To:');
    const missingParent=await ingest('web-reply-no-parent','Synthetic source without parent','Reply-To: Reply Target <reply@external.test>');
    const marker='flaremail-reply-authority-v1';
    assert(JSON.parse(fresh.headers_json).some(h=>h.kind===marker));assert(JSON.parse(missingParent.headers_json).some(h=>h.kind===marker));assert(!JSON.parse(invalid.headers_json).some(h=>h.kind===marker));
    await run('UPDATE email_messages SET headers_json=? WHERE id=?',JSON.stringify(JSON.parse(prior.headers_json).filter(h=>h.kind!==marker)),prior.id);
    // Workerd's local email HTTP tester requires a Message-ID before the
    // handler receives MIME. Its normal parser supports idless sources;
    // represent that persisted shape only in the disposable synthetic D1.
    // No body/raw read is requested for this source (without quote).
    const missingHeaders=JSON.parse(missingParent.headers_json).filter(h=>h.name?.toLowerCase()!=='message-id').map(h=>h.kind===marker?{...h,thread:{parent:null,inReplyTo:null,references:null}}:h);
    await run('UPDATE email_messages SET message_id=NULL,headers_json=? WHERE id=?',JSON.stringify(missingHeaders),missingParent.id);
  }
  browser=await chromium.launch({headless:true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{})});
  const context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900},serviceWorkers:'block'});
  let legacyCalls=0,legacyDraftWrites=0,confirmCalls=0,lookupCalls=0,browserUnexpected=0;
  let proofBeforePost=0,replyCreatePosts=0,replyCreateGets=0,replyProofBeforePost=0,loseReplyAck=false;
  let attachmentWrites=[],trashWrites=0,releaseLateAttachment,forwardCreatePosts=0,forwardProofBeforePost=0,loseForwardAck=false,copySelections=0,copyWrites=0,copyProofs=0,copyLookups=0,originalDownloads=0,copyLegacyFileWrites=0,loseCopyAck=false;
  let readyFileWrites=0,readyProofs=0,readyLookups=0,loseReadyAck=false,readyLegacyFileWrites=0,readyFileActions=[],releaseReadyAck;
  let recoveryAbandons=0,loseRecoveryAck=false,failedProofs=0,recoverySelections=0,tamperedDetails=0,tamperRecoveryDetail=false;
  let typedCreates=0,typedPatches=0,typedLookups=0,typedProofsBeforeWrite=0,durableLookups=0,typedClassifies=0,releasePatchAck;
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==endpoint.origin){browserUnexpected++;return route.abort();}
    if(/\/api\/workspace\/drafts\/[^/]+\/attachments\/[^/]+$/.test(u.pathname)&&['PUT','PATCH','DELETE'].includes(req.method())){
      attachmentWrites.push(req.method());
    }
    if(req.method()==='DELETE'&&u.pathname.startsWith('/api/workspace/messages/'))trashWrites++;
    if(schema>=53){
      if(/\/api\/workspace\/drafts\/[^/]+\/attachments(?:\/|$)/.test(u.pathname)&&req.method()!=='GET')readyLegacyFileWrites++;
      if(u.pathname==='/api/workspace/composition/v1/attachments'&&req.method()==='POST'){
        readyFileWrites++;const frame=req.postDataBuffer(),end=4+frame.readUInt32BE(0),c=JSON.parse(frame.subarray(4,end).toString('utf8')),payload=frame.subarray(end);readyFileActions.push(c.change.action);
        assert.equal(req.headers()['content-type'],'application/octet-stream');assert.deepEqual(Object.keys(c).sort(),['ownerUserId','target','revision','operationId','expectedUpdatedAt','bodyRevision','attachmentRevision','attachments','change'].sort());
        const proof=await page.evaluate(id=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))).find(p=>p.operationId===id),c.operationId);
        assert(proof);assert.equal(proof.kind,'file-'+c.change.action);assert.equal(proof.issuedSchema,schema);assert.equal(proof.requestSha256,createHash('sha256').update(frame).digest('hex'));
        assert.equal(proof.draftId,c.target.id);assert.equal(proof.attachmentRevision,c.attachmentRevision);assert.equal(proof.previousUpdatedAt,c.expectedUpdatedAt);
        assert.deepEqual(Object.keys(proof).sort(),['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'].sort());
        if(c.change.action==='add'){assert.equal(c.change.size,payload.length);assert.equal(c.change.sha256,createHash('sha256').update(payload).digest('hex'));}
        else assert.equal(payload.length,0);
        readyProofs++;
        if(arg==='--lifecycle56'&&c.change.action==='rename'){
          const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);
          await new Promise(resolve=>{releaseLateAttachment=resolve;});return route.fulfill({response:actual});
        }
        if(loseReadyAck){
          const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);
          if(arg==='--ready-ui56')await new Promise(resolve=>{releaseReadyAck=resolve;});
          return route.abort('failed');
        }
      }
      if(u.pathname==='/api/workspace/composition/v1/attachments'&&req.method()==='GET')readyLookups++;
    }
    if(failedUICase&&u.pathname==='/api/workspace/composition/v1/attachments/recovery/selection'&&req.method()==='POST')recoverySelections++;
    if(failedUICase&&tamperRecoveryDetail&&/^\/api\/workspace\/drafts\/[^/]+$/.test(u.pathname)&&u.searchParams.get('active')==='1'&&req.method()==='GET'){
      const real=await route.fetch({maxRedirects:0});assert.equal(real.status(),200);const payload=await real.json();if(tamperRecoveryDetail==='owner')payload.data.receipt.ownerUserId='foreign';else payload.data.message.deliveryStatus='sent';tamperedDetails++;
      return route.fulfill({status:200,contentType:'application/json',headers:{'x-request-id':payload.requestId},body:JSON.stringify(payload)});
    }
    if((failedRecoveryCase||failedClientCase||failedUICase)&&u.pathname==='/api/workspace/composition/v1/attachments/recovery/abandon'&&req.method()==='POST'){
      recoveryAbandons++;
      if(failedClientCase||failedUICase){
        const raw=req.postData(),c=JSON.parse(raw);
        const proof=await page.evaluate(id=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))).find(p=>p.operationId===id),c.operationId);
        assert(proof);assert.equal(proof.kind,'failed-abandon');assert.equal(proof.issuedSchema,schema);assert.equal(proof.requestSha256,createHash('sha256').update(raw).digest('hex'));
        assert.equal(proof.draftId,c.target.id);assert.equal(proof.attachmentRevision,c.attachmentRevision);assert.equal(proof.previousUpdatedAt,c.expectedUpdatedAt);
        assert.deepEqual(Object.keys(proof).sort(),['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'].sort());
        assert(!JSON.stringify(proof).includes('.txt')&&!JSON.stringify(proof).includes('outbound/v1')&&!JSON.stringify(proof).includes('bcc@external.test'));failedProofs++;
      }
      if(loseRecoveryAck){const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);return route.abort('failed');}
    }
    if(copyCase){
      if(/\/api\/workspace\/drafts\/[^/]+\/attachments(?:\/|$)/.test(u.pathname)&&req.method()!=='GET')copyLegacyFileWrites++;
      if(/\/api\/workspace\/messages\/[^/]+\/attachments/.test(u.pathname)||u.pathname.endsWith('/attachments/export'))originalDownloads++;
      if(u.pathname==='/api/workspace/composition/v1/attachments/copy/selection'&&req.method()==='POST'){
        copySelections++;const c=JSON.parse(req.postData());assert.deepEqual(Object.keys(c).sort(),['ownerUserId','target','revision','attachmentId'].sort());
      }
      if(u.pathname==='/api/workspace/composition/v1/attachments/copy'&&req.method()==='POST'){
        copyWrites++;const raw=req.postData(),c=JSON.parse(raw);assert(c.confirm===true);
        const proof=await page.evaluate(id=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))).find(p=>p.operationId===id),c.operationId);
        assert(proof);assert.equal(proof.kind,'forward-copy');assert.equal(proof.requestSha256,createHash('sha256').update(raw).digest('hex'));
        assert.deepEqual(Object.keys(proof).sort(),['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'].sort());
        copyProofs++;
        if(loseCopyAck){const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);return route.abort('failed');}
      }
      if(u.pathname==='/api/workspace/composition/v1/attachments'&&req.method()==='GET')copyLookups++;
    }
    if(u.pathname==='/api/send'&&req.method()==='POST')legacyCalls++;
    if(u.pathname==='/api/workspace/drafts'&&req.method()==='POST')legacyDraftWrites++;
    if(schema>=53){
      const create=u.pathname==='/api/workspace/composition/v1/create'&&req.method()==='POST';
      const patch=u.pathname==='/api/workspace/composition/v1'&&req.method()==='PATCH';
      if(create||patch){
        const raw=req.postData(),command=JSON.parse(raw),saved=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))));
        const proof=saved.find(p=>p.operationId===command.operationId);assert(proof);assert.equal(proof.requestSha256,createHash('sha256').update(raw).digest('hex'));
        assert.deepEqual(Object.keys(proof).sort(),['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'].sort());
        typedProofsBeforeWrite++;
        if(create){
          typedCreates++;
          if(arg==='--guard56'&&command.subject==='Synthetic guarded upload'){
            const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);
            const draft=await first("SELECT id,updated_at,attachment_revision FROM workspace_drafts WHERE subject='Synthetic guarded upload'");assert(draft);
            await injectTypedFileProof(draft);
            return route.fulfill({response:actual});
          }
          if(arg==='--typed56'&&typedCreates>1||arg==='--manual56'&&['Synthetic create ACK lost','Synthetic foreign ACK lost'].includes(command.subject)){const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);return route.abort('failed');}
        }else{
          typedPatches++;
          if((arg==='--typed55'||arg==='--typed56')&&typedPatches===1){assert(!Object.hasOwn(command.patch,'bcc'));const committed=await route.fetch({maxRedirects:0});assert.equal(committed.status(),200);return route.abort('failed');}
          if(arg==='--typed55'||arg==='--typed56')assert.deepEqual(command.patch.bcc,[]);
          if(arg==='--manual56'&&command.patch.subject==='Synthetic patch ACK lost'){const committed=await route.fetch({maxRedirects:0});assert.equal(committed.status(),200);await new Promise(resolve=>{releasePatchAck=resolve;});return route.abort('failed');}
        }
      }
      if(req.method()==='GET'&&u.pathname==='/api/workspace/composition/v1'&&u.searchParams.get('entityKind')==='draft')typedLookups++;
      if(req.method()==='GET'&&u.pathname==='/api/workspace/composition/v2/create/operation')durableLookups++;
      if(req.method()==='POST'&&u.pathname==='/api/workspace/composition/v2/draft-lineage')typedClassifies++;
    }
    if(u.pathname==='/api/workspace/composition/v1/create/from-source'&&req.method()==='POST'){
      if(arg==='--source-gates56'){
        // One fixture-only Reply All created as if from a different source
        // client. The rendered app must never create/send one automatically.
        const c=JSON.parse(req.postData());assert.equal(c.mode,'replyAll');replyCreatePosts++;return route.continue();
      }
      if(arg==='--forward56'||arg==='--forward-ui56'||copyCase){
        forwardCreatePosts++;
        const body=req.postData(),command=JSON.parse(body);
        assert.deepEqual({mode:command.mode,includeText:command.includeText,attachments:command.attachments},{mode:'forward',includeText:true,attachments:[]});
        const stored=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))));
        const p=stored.find(v=>v.operationId===command.operationId);assert(p);assert.equal(p.kind,'forward-create');assert.equal(p.requestSha256,createHash('sha256').update(body).digest('hex'));
        assert.deepEqual(Object.keys(p).sort(),['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'].sort());
        forwardProofBeforePost++;
        if(loseForwardAck){const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);return route.abort('failed');}
        return route.continue();
      }
      replyCreatePosts++;
      const body=req.postData(),command=JSON.parse(body),stored=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:reply-create:v1:')).map(k=>JSON.parse(localStorage.getItem(k))));
      const p=stored.find(v=>v.operationId===command.operationId);assert(p);assert.equal(p.requestSha256,createHash('sha256').update(body).digest('hex'));
      assert.equal(p.version,schema===56?2:1);
      if(schema===56)assert.equal(p.issuedSchema,56);
      assert.deepEqual(Object.keys(p).sort(),['version','ownerUserId','sourceId','addressId','domainId','operationId','requestSha256','expectedDraftSha256',...(schema===56?['issuedSchema']:[])].sort());replyProofBeforePost++;
      if(loseReplyAck){const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);return route.abort('failed');}
    }
    if(u.pathname==='/api/workspace/composition/v1/create'&&req.method()==='GET')replyCreateGets++;
    if(u.pathname==='/api/workspace/composition/v2/send'){
      if(req.method()==='POST'){
        confirmCalls++;
        const body=req.postData(),cmd=JSON.parse(body);
        const stored=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:real-send:v2:')).map(k=>JSON.parse(localStorage.getItem(k))));
        const proof=stored.find(p=>p.operationId===cmd.operationId);
        assert(proof);assert.deepEqual(Object.keys(proof).sort(),['version','ownerUserId','draftId','operationId','requestSha256','previewSha256'].sort());
        assert.equal(proof.requestSha256,createHash('sha256').update(body).digest('hex'));proofBeforePost++;
      }
      if(req.method()==='GET')lookupCalls++;
    }
    return route.continue();
  });
  const page=await context.newPage(),errors=[];page.setDefaultTimeout(15000);
  const consoleErrors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});
  // Record only synthetic/non-secret failure codes, never payloads.
  page.on('response',async response=>{
    if(response.status()>=400&&response.url().includes('/api/')){
      const data=await response.json().catch(()=>null);console.log('HTTP',response.status(),new URL(response.url()).pathname,data?.error?.code??'');
    }
  });
  await page.goto(endpoint.href);await page.getByLabel('管理员用户名').fill('syntheticowner');
  await page.getByLabel('密码').fill(pass);await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('main',{name:'邮件工作区'}).waitFor();
  assert(new URL(page.url()).origin===endpoint.origin);
  assert((await page.title()).length>0);
  async function compose(subject,target=page){
    await target.getByRole('button',{name:'写邮件',exact:true}).first().click();
    const editor=target.getByRole('dialog',{name:'新邮件'});
    const to=editor.locator('#compose-to');await to.fill('recipient@external.test');await to.press('Enter');
    await editor.getByRole('button',{name:'移除收件人 recipient@external.test'}).waitFor();
    await editor.locator('#compose-subject').fill(subject);
    await editor.locator('#compose-body').fill('Synthetic body');
    return editor;
  }
  async function injectTypedFileProof(row,target=page){
    const p={version:1,kind:'patch',ownerUserId:owner,issuedSchema:schema,draftId:row.id,addressId,domainId,operationId:Math.floor(Date.now()/1000)+'.12345678-1234-4abc-8abc-123456789abc',requestSha256:'c'.repeat(64),expectedDraftSha256:'d'.repeat(64),attachmentRevision:row.attachment_revision,previousUpdatedAt:row.updated_at};
    return target.evaluate(p=>{const key='flaremail:typed-draft:v1:'+encodeURIComponent(p.ownerUserId)+':'+encodeURIComponent(p.draftId)+':'+p.operationId;localStorage.setItem(key,JSON.stringify(p));return key;},p);
  }
  async function removeFixtureProof(key){
    // The storage entry is intentionally fabricated by this test, not a
    // real operation result. Never clear actual pending proof in the app.
    await page.evaluate(key=>{localStorage.removeItem(key);dispatchEvent(new StorageEvent('storage',{key,newValue:null,storageArea:localStorage}));},key);
    await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='查询保存结果'));
    while(await page.locator('.toast button.dismiss').count())await page.locator('.toast button.dismiss').first().click();
  }
  if(failedUICase){
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);console.log('failed-ui-browser-fixture-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));await page.addScriptTag({url:fixtureUrl});
    const bucket=await mf.getR2Bucket('BUCKET'),readyBytes=Buffer.from('Verified ready file kept during recovery'),failedBytes=Buffer.from('Failed historical bytes must remain');
    const subject='Rendered failed attachments '+schema;
    const d=await page.evaluate(subject=>window.__flaremailTypedSynthetic.startReadyDraft(subject),subject);
    await page.evaluate(bytes=>window.__flaremailTypedSynthetic.prepareReadyChange({action:'add',filename:'ready.txt',contentType:'text/plain',bytes}),[...readyBytes]);
    const ready=await page.evaluate(()=>window.__flaremailTypedSynthetic.commitReadyChange(false));
    const readyRow=await first('SELECT * FROM workspace_attachments WHERE id=?',ready.files[0].id),before=await first('SELECT * FROM workspace_drafts WHERE id=?',d.draftId);
    async function seed(name,state,object=true){
      const id=randomUUID(),key='outbound/v1/2026-12-29/'+id+'/'+randomUUID()+'.bin',now=new Date().toISOString(),retiring=new Date(Date.now()+3600000).toISOString();
      await run("INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,inline,content_id,disposition,created_at,updated_at,delete_after) VALUES(?,?,?,?,'text/plain',?,?,'draft',?,NULL,0,NULL,'attachment',?,?,?)",id,owner,d.draftId,name,failedBytes.length,key,state,now,now,retiring);
      if(object)await bucket.put(key,failedBytes,{sha256:createHash('sha256').update(failedBytes).digest('hex'),httpMetadata:{contentType:'text/plain'},customMetadata:{attachmentId:id,lifecycle:'draft'}});
      return {id,key};
    }
    const firstFile=await seed('first-failed.txt','failed'),secondFile=await seed('second-failed.txt','failed',false),active=await seed('uploading.txt','uploading',false);
    const panel=page.locator('#failed-file-recovery'),editor=page.locator('#compose-dialog'),pending=page.getByRole('region',{name:'待核对的发送操作'});
    const choose=name=>panel.getByRole('button',{name:'放弃失败附件 '+name,exact:true});
    const confirm=panel.getByRole('button',{name:'确认放弃此失败附件',exact:true}),refresh=panel.getByRole('button',{name:'重新核对附件',exact:true});
    async function editDraft(){
      await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();
      await page.getByText(subject,{exact:true}).first().click();
      const resume=page.getByRole('button',{name:'继续编辑草稿',exact:true});
      const result=tamperRecoveryDetail?page.locator('.toast').filter({hasText:'无法安全保存此草稿'}):panel;
      await result.or(resume).first().waitFor();if(await resume.isVisible().catch(()=>false))await resume.click();
    }
    // Exact active detail with forged owner cannot trigger the recovery
    // fallback even though real failed rows are present.
    for(const tampered of ['owner','status']){
      tamperRecoveryDetail=tampered;await editDraft();
      await page.locator('.toast').filter({hasText:'无法安全保存此草稿'}).waitFor();assert.equal(tamperedDetails,tampered==='owner'?1:2);
      assert.equal(await panel.count(),0);assert.equal(recoverySelections,0);assert.equal(recoveryAbandons,0);
      while(await page.locator('.toast button.dismiss').count())await page.locator('.toast button.dismiss').first().click();
    }
    tamperRecoveryDetail=false;
    await editDraft();await panel.waitFor();
    assert((await panel.innerText()).includes('正在上传的附件'));assert.equal(await choose('first-failed.txt').count(),0);assert.equal(await editor.count(),0);
    await run('DELETE FROM workspace_attachments WHERE id=?',active.id); // disposable fixture only
    await refresh.click();await choose('first-failed.txt').waitFor();assert((await panel.innerText()).includes('1 个就绪附件'));
    assert(!(await panel.innerText()).includes('bcc@external.test')&&!(await panel.innerText()).includes('Synthetic draft 中文'));
    await choose('first-failed.txt').click();await confirm.waitFor();
    await panel.getByRole('button',{name:'取消',exact:true}).click();await confirm.waitFor({state:'detached'});assert.equal(recoveryAbandons,0);
    // A typed pending proof arriving without a storage event must block the
    // actual abandonment under the same scope, even after file preview.
    await choose('first-failed.txt').click();await confirm.waitFor();
    const key=await injectTypedFileProof(await first('SELECT id,updated_at,attachment_revision FROM workspace_drafts WHERE id=?',d.draftId));
    await confirm.click();await confirm.waitFor({state:'detached'});assert.equal(recoveryAbandons,0);
    assert.equal((await first('SELECT state FROM workspace_attachments WHERE id=?',firstFile.id)).state,'failed');
    await removeFixtureProof(key);await refresh.click();await choose('first-failed.txt').waitFor();
    await choose('first-failed.txt').click();await confirm.waitFor();loseRecoveryAck=true;await confirm.click();
    await panel.getByText('本次操作尚无可确认的结果。只能查询原操作，不会重复放弃、重试或删除附件。',{exact:true}).waitFor();loseRecoveryAck=false;
    assert.equal(recoveryAbandons,1);assert.equal(await choose('second-failed.txt').count(),0);assert.equal(await refresh.count(),0);
    assert.equal((await first('SELECT state FROM workspace_attachments WHERE id=?',firstFile.id)).state,'delete_pending');
    assert.deepEqual(Buffer.from(await (await bucket.get(firstFile.key)).arrayBuffer()),failedBytes);
    await panel.getByRole('button',{name:'关闭',exact:true}).last().click();await panel.waitFor({state:'detached'});
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    await pending.getByRole('button',{name:/查询附件恢复结果/}).click();await panel.waitFor();await choose('second-failed.txt').waitFor();
    assert.equal(await choose('first-failed.txt').count(),0);assert.equal(recoveryAbandons,1);assert.equal(readyLookups,1);assert.equal(await editor.count(),0);
    await choose('second-failed.txt').click();await confirm.waitFor();await confirm.click();
    const open=panel.getByRole('button',{name:'核对并打开草稿',exact:true});await open.waitFor();
    assert.equal(await editor.count(),0);assert.equal(recoveryAbandons,2);assert.equal(await bucket.get(secondFile.key),null);
    assert.deepEqual(await first('SELECT * FROM workspace_attachments WHERE id=?',readyRow.id),readyRow);
    assert.deepEqual(Buffer.from(await (await bucket.get(readyRow.r2_key)).arrayBuffer()),readyBytes);
    const after=await first('SELECT * FROM workspace_drafts WHERE id=?',d.draftId);assert.deepEqual(after,{...before,updated_at:after.updated_at,attachment_revision:3});
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-failed-file-recovery-clear-'+schema+'.png')});
    await open.click();await panel.waitFor({state:'detached'});await editor.waitFor();await editor.getByRole('textbox',{name:'附件名称 ready.txt',exact:true}).waitFor();
    assert.equal(await editor.locator('#compose-body').inputValue(),before.body);assert.equal(await editor.locator('#compose-subject').inputValue(),subject);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),0);
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    if(schema===56){
      const review=page.locator('#real-send-review');await review.waitFor();assert((await review.innerText()).includes('ready.txt'));
      await review.getByRole('button',{name:'确认发送一次',exact:true}).click();const result=page.locator('#real-send-result');await result.waitFor();
      assert((await result.innerText()).includes('尚不代表送达'));assert.equal(providerCalls.length,1);assert.equal(providerCalls[0].attachments.length,1);
      assert.equal(providerCalls[0].attachments[0].filename,'ready.txt');assert.deepEqual(Buffer.from(providerCalls[0].attachments[0].content,'base64'),readyBytes);
    }else{
      await page.getByText('无法安全确认本次发送，未提交邮件。',{exact:true}).first().waitFor();assert.equal(providerCalls.length,0);
      assert.equal(await editor.locator('#compose-subject').inputValue(),subject);
    }
    assert.equal(recoveryAbandons,2);assert.equal(failedProofs,2);assert.equal(readyLookups,1);assert.equal(readyFileWrites,1);assert.equal(readyLegacyFileWrites,0);assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered schema'+schema+' failed recovery panel: foreign/malformed receipt no fallback, uploading read-only, explicit choice/cancel, stale shared proof no write, lost ACK dedicated strip GET after reload, second failed resolved, explicit clear→strict normal open, original R2 ready/failed bytes unchanged, '+(schema===56?'one synthetic ready-file submission':'new send closed')+', zero legacy/external.');
  }else if(failedClientCase){
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);console.log('failed-client-browser-bundle-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));await page.addScriptTag({url:fixtureUrl});
    const bucket=await mf.getR2Bucket('BUCKET'),readyBytes=Buffer.from('Current verified ready file'),failedBytes=Buffer.from('Failed synthetic R2 bytes must remain');
    const d=await page.evaluate(schema=>window.__flaremailTypedSynthetic.startReadyDraft('Failed client '+schema),schema);
    await page.evaluate(bytes=>window.__flaremailTypedSynthetic.prepareReadyChange({action:'add',filename:'ready.txt',contentType:'text/plain',bytes}),[...readyBytes]);
    const ready=await page.evaluate(()=>window.__flaremailTypedSynthetic.commitReadyChange(false));
    const readyRow=await first('SELECT * FROM workspace_attachments WHERE id=?',ready.files[0].id);
    const original=await first('SELECT * FROM workspace_drafts WHERE id=?',d.draftId);
    async function seed(name,state,object=true){
      const id=randomUUID(),key='outbound/v1/2026-12-29/'+id+'/'+randomUUID()+'.bin',now=new Date().toISOString(),retiring=new Date(Date.now()+3600000).toISOString();
      await run("INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,inline,content_id,disposition,created_at,updated_at,delete_after) VALUES(?,?,?,?,'text/plain',?,?,'draft',?,NULL,0,NULL,'attachment',?,?,?)",id,owner,d.draftId,name,failedBytes.length,key,state,now,now,retiring);
      if(object)await bucket.put(key,failedBytes,{sha256:createHash('sha256').update(failedBytes).digest('hex'),httpMetadata:{contentType:'text/plain'},customMetadata:{attachmentId:id,lifecycle:'draft'}});
      return {id,key};
    }
    const firstFile=await seed('first-failed.txt','failed'),secondFile=await seed('second-failed.txt','failed',false);
    const review=()=>page.evaluate(id=>window.__flaremailTypedSynthetic.reviewFailedRecovery(id),d.draftId);
    const abandon=(id,lost)=>page.evaluate(({id,lost})=>window.__flaremailTypedSynthetic.abandonFailedRecovery(id,lost),{id,lost});
    const recover=active=>page.evaluate(active=>window.__flaremailTypedSynthetic.recoverFailedAbandon(active),active);
    const active=await seed('uploading.txt','uploading',false);
    const blocked=await review();assert.equal(blocked.status,'uploading');assert.deepEqual(blocked.failed,[]);
    await assert.rejects(abandon(firstFile.id,false));assert.equal(recoveryAbandons,0);
    await run('DELETE FROM workspace_attachments WHERE id=?',active.id);
    await assert.rejects(page.evaluate(id=>window.__flaremailTypedSynthetic.observeReadyDraft(id),d.draftId));
    const s=await review();assert.equal(s.status,'failed');assert.equal(s.readyCount,1);assert.deepEqual(new Set(s.failed.map(f=>f.id)),new Set([firstFile.id,secondFile.id]));
    loseRecoveryAck=true;const pending=await abandon(firstFile.id,true);loseRecoveryAck=false;assert.equal(pending.kind,'lookup-only');assert.equal(recoveryAbandons,1);
    const before=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))));
    assert.equal(before.length,1);assert.equal(before[0].kind,'failed-abandon');assert.equal(before[0].operationId,pending.operationId);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});
    const got=await recover(true);assert.equal(got.status,'failed');assert.deepEqual(got.failed.map(f=>f.id),[secondFile.id]);assert.equal(got.attachmentRevision,2);assert.equal(readyLookups,1);
    assert.equal(recoveryAbandons,1);assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),0);
    const clear=await abandon(secondFile.id,false);assert.equal(clear.status,'clear');assert.deepEqual(clear.failed,[]);assert.equal(clear.attachmentRevision,3);
    assert.deepEqual(await page.evaluate(id=>window.__flaremailTypedSynthetic.observeReadyDraft(id),d.draftId),ready.files);
    assert.deepEqual(await first('SELECT * FROM workspace_attachments WHERE id=?',readyRow.id),readyRow);
    assert.deepEqual(Buffer.from(await (await bucket.get(readyRow.r2_key)).arrayBuffer()),readyBytes);
    assert.deepEqual(Buffer.from(await (await bucket.get(firstFile.key)).arrayBuffer()),failedBytes);assert.equal(await bucket.get(secondFile.key),null);
    assert.deepEqual(await first('SELECT * FROM workspace_drafts WHERE id=?',d.draftId),{...original,updated_at:clear.updatedAt,attachment_revision:3});
    // Stale selection after another client edits the same draft. The exact
    // request receives a conflict; client retains the digest proof and only
    // exact receipt GET may follow, no retry or generic typed adoption.
    const third=await seed('stale-failed.txt','failed');await review();
    const stamp=clear.updatedAt;await run("UPDATE workspace_drafts SET body='Changed after recovery selection',updated_at=? WHERE id=?",new Date(Date.parse(stamp)+1000).toISOString(),d.draftId);
    const stale=await abandon(third.id,true);assert.equal(stale.kind,'lookup-only');assert.equal(await recover(false),'lookup-only');
    assert.equal((await first('SELECT state FROM workspace_attachments WHERE id=?',third.id)).state,'failed');
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),1);
    assert.equal(recoveryAbandons,3);assert.equal(failedProofs,3);assert.equal(readyLookups,2);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_draft_file_operations WHERE action='remove'")).n,2);
    assert.equal(readyFileWrites,1);assert.equal(readyLegacyFileWrites,0);assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(providerCalls.length,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual schema'+schema+' failed recovery browser core: explicit one-time failed choice, uploading denied, minimal proof before POST, lost ACK exact GET after reload while sibling remains, clear only fresh strict typed ready read, actual R2 unchanged, stale source409/GET404 no replay or generic draft adoption, zero legacy/provider/external.');
  }else if(failedRecoveryCase){
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);console.log('failed-recovery-browser-bundle-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));await page.addScriptTag({url:fixtureUrl});
    const bucket=await mf.getR2Bucket('BUCKET'),body=Buffer.from('Ordinary ready original file'),failedBytes=Buffer.from('Synthetic historical failed object; do not delete');
    const d=await page.evaluate(schema=>window.__flaremailTypedSynthetic.startReadyDraft('Failed file recovery '+schema),schema);
    await page.evaluate(bytes=>window.__flaremailTypedSynthetic.prepareReadyChange({action:'add',filename:'ready.txt',contentType:'text/plain',bytes}),[...body]);
    const ready=await page.evaluate(()=>window.__flaremailTypedSynthetic.commitReadyChange(false));
    const readyRow=await first('SELECT * FROM workspace_attachments WHERE id=?',ready.files[0].id);
    assert(readyRow);assert.deepEqual(Buffer.from(await (await bucket.get(readyRow.r2_key)).arrayBuffer()),body);
    const target={entityKind:'draft',folder:'drafts',id:d.draftId,addressId,domainId};
    async function seed(name,state,object){
      const id=randomUUID(),key='outbound/v1/2026-12-29/'+id+'/'+randomUUID()+'.bin',now=new Date().toISOString(),retiring=new Date(Date.now()+3600000).toISOString();
      await run("INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,inline,content_id,disposition,created_at,updated_at,delete_after) VALUES(?,?,?,?,'text/plain',?,?,'draft',?,NULL,0,NULL,'attachment',?,?,?)",id,owner,d.draftId,name,failedBytes.length,key,state,now,now,retiring);
      if(object)await bucket.put(key,failedBytes,{sha256:createHash('sha256').update(failedBytes).digest('hex'),httpMetadata:{contentType:'text/plain'},customMetadata:{attachmentId:id,lifecycle:'draft'}});
      return {id,key};
    }
    const one=await seed('historical-failed.txt','failed',true),two=await seed('absent-failed.txt','failed',false);
    const originalDraft=await first('SELECT * FROM workspace_drafts WHERE id=?',d.draftId);
    const routeRoot='/api/workspace/composition/v1/attachments/recovery';
    const request=(path,input,headers={})=>page.evaluate(async({path,input,headers})=>{
      const r=await fetch(path,{method:input===null?'GET':'POST',body:input===null?undefined:input,credentials:'same-origin',cache:'no-store',redirect:'error',headers:input===null?headers:{'content-type':'application/json',...headers}});
      return {status:r.status,payload:await r.json()};
    },{path,input,headers});
    async function select(expected){
      const r=await request(routeRoot+'/selection',JSON.stringify({ownerUserId:owner,target}));assert.equal(r.status,200);assert.equal(r.payload.ok,true);
      assert.equal(r.payload.data.status,expected);assert.equal(r.payload.data.schemaVersion,schema);assert.deepEqual(r.payload.data.target,target);
      assert.deepEqual(Object.keys(r.payload.data).sort(),['version','ownerUserId','target','schemaVersion','revision','updatedAt','bodyRevision','attachmentRevision','readyCount','failed','status'].sort());
      assert(!JSON.stringify(r.payload.data).includes('outbound/v1')&&!JSON.stringify(r.payload.data).includes('bcc@external.test'));
      return r.payload.data;
    }
    const command=(s,id)=>({ownerUserId:owner,target,schemaVersion:s.schemaVersion,revision:s.revision,expectedUpdatedAt:s.updatedAt,bodyRevision:s.bodyRevision,
      attachmentRevision:s.attachmentRevision,attachmentId:id,operationId:Math.floor(Date.now()/1000)+'.'+randomUUID(),confirm:true});
    const post=c=>request(routeRoot+'/abandon',JSON.stringify(c));
    const receipt=c=>request('/api/workspace/composition/v1/attachments?entityKind=draft&folder=drafts&id='+d.draftId,null,
      {'x-composition-operation-id':c.operationId,'x-composition-request-sha256':createHash('sha256').update(JSON.stringify(c)).digest('hex')});
    const state=id=>first('SELECT state,delete_after FROM workspace_attachments WHERE id=?',id);
    const counts=()=>first("SELECT count(*) AS n FROM workspace_draft_file_operations WHERE action='remove'");
    await assert.rejects(page.evaluate(id=>window.__flaremailTypedSynthetic.observeReadyDraft(id),d.draftId));
    const s=await select('failed');assert.equal(s.readyCount,1);assert.deepEqual(new Set(s.failed.map(f=>f.id)),new Set([one.id,two.id]));assert.equal((await counts()).n,0);
    for(const item of s.failed)assert.deepEqual(Object.keys(item).sort(),['id','filename','contentType','size'].sort());
    const stale=command(s,one.id),active=await seed('still-uploading.txt','uploading',false);
    assert.deepEqual((await select('uploading')).failed,[]);assert.equal((await post(stale)).status,409);assert.equal((await state(active.id)).state,'uploading');
    assert.equal((await counts()).n,0);await run('DELETE FROM workspace_attachments WHERE id=?',active.id); // disposable fixture only
    const again=await select('failed');
    assert.equal((await post(command(again,readyRow.id))).status,409);
    const wrong=await request(routeRoot+'/selection',JSON.stringify({ownerUserId:'another-owner',target}));assert.equal(wrong.status,400);
    const staleABA=command(again,one.id);
    await run("UPDATE workspace_drafts SET body='another editor' WHERE id=?",d.draftId);await run('UPDATE workspace_drafts SET body=? WHERE id=?',originalDraft.body,d.draftId);
    assert.equal((await post(staleABA)).status,409);assert.equal((await counts()).n,0);
    // First abandonment is committed, browser ACK lost. GET is the only
    // recovery, even while another definitely failed row blocks ready selection.
    const c=command(await select('failed'),one.id);loseRecoveryAck=true;await assert.rejects(post(c));loseRecoveryAck=false;
    const got=await receipt(c);assert.equal(got.status,200);const r=got.payload.data.operation;
    assert.equal(r.action,'remove');assert.equal(r.attachmentId,one.id);assert.equal(r.attachmentRevision,2);assert.equal((await counts()).n,1);
    assert.equal((await state(one.id)).state,'delete_pending');assert((await state(one.id)).delete_after);
    assert.deepEqual(Buffer.from(await (await bucket.get(one.key)).arrayBuffer()),failedBytes);
    assert.deepEqual((await select('failed')).failed.map(f=>f.id),[two.id]);
    await assert.rejects(page.evaluate(id=>window.__flaremailTypedSynthetic.observeReadyDraft(id),d.draftId));
    const replay=await post(c);assert.equal(replay.status,200);assert.deepEqual(replay.payload.data.operation,r);assert.equal((await counts()).n,1);
    const second=command(await select('failed'),two.id),done=await post(second);assert.equal(done.status,200);
    assert.equal(done.payload.data.operation.attachmentRevision,3);assert.equal((await state(two.id)).state,'delete_pending');assert.equal(await bucket.get(two.key),null);
    assert.deepEqual((await select('clear')).failed,[]);
    const current=await page.evaluate(id=>window.__flaremailTypedSynthetic.observeReadyDraft(id),d.draftId);assert.deepEqual(current,ready.files);
    assert.deepEqual(await first('SELECT * FROM workspace_attachments WHERE id=?',readyRow.id),readyRow);
    assert.deepEqual(Buffer.from(await (await bucket.get(readyRow.r2_key)).arrayBuffer()),body);
    assert.deepEqual(await first('SELECT * FROM workspace_drafts WHERE id=?',d.draftId),{...originalDraft,updated_at:done.payload.data.operation.updatedAt,attachment_revision:3});
    await run('UPDATE workspace_draft_file_operations SET expires_at=0 WHERE operation_id=?',c.operationId);
    assert.equal((await receipt(c)).status,404);assert.equal((await counts()).n,2);
    await run("UPDATE workspace_schema_metadata SET schema_version=52 WHERE schema_name='flaremail'");
    assert.equal((await request(routeRoot+'/selection',JSON.stringify({ownerUserId:owner,target}))).status,503);
    assert.equal(recoveryAbandons,6);assert.equal(readyFileWrites,1);assert.equal(readyLegacyFileWrites,0);assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(providerCalls.length,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual schema'+schema+' definitely failed file recovery: minimal current selection, uploading/ready/foreign/ABA rejected, two exact failed abandon receipts incl lost ACK GET and replay no mutation, both durable cleanup references, actual R2 failed and ready bytes unchanged, aged GET404, strict typed ready gate and rollback closed, zero legacy/provider/external.');
  }else if(readyFilesCase){
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);console.log('ready-file-browser-bundle-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));await page.addScriptTag({url:fixtureUrl});
    const prepare=change=>page.evaluate(change=>window.__flaremailTypedSynthetic.prepareReadyChange(change),change);
    const commit=lost=>page.evaluate(lost=>window.__flaremailTypedSynthetic.commitReadyChange(lost),lost);
    const recover=active=>page.evaluate(active=>window.__flaremailTypedSynthetic.recoverReadyChange(active),active);
    const bucket=await mf.getR2Bucket('BUCKET'),a=Buffer.from([0,255,13,10,42]),b=Buffer.from('Exact synthetic document 中文');
    const row=await page.evaluate(schema=>window.__flaremailTypedSynthetic.startReadyDraft('Ready file '+schema),schema);
    const verifyFile=async(id,expected,name)=>{
      const f=await first("SELECT id,r2_key,sha256,filename,size,state FROM workspace_attachments WHERE id=? AND message_id=? AND relation_type='draft'",id,row.draftId);
      assert(f);assert.equal(f.state,'ready');assert.equal(f.filename,name);assert.equal(f.sha256,createHash('sha256').update(expected).digest('hex'));assert.equal(f.size,expected.length);
      const obj=await bucket.get(f.r2_key);assert(obj);assert.deepEqual(Buffer.from(await obj.arrayBuffer()),expected);
      assert.equal(Buffer.from(obj.checksums.sha256).toString('hex'),f.sha256);assert.equal(obj.customMetadata.attachmentId,id);return f;
    };
    await prepare({action:'add',filename:'first.bin',contentType:'application/octet-stream',bytes:[...a]});assert.equal(readyFileWrites,0);
    const one=await commit(false);assert.equal(one.revision,1);assert.equal(one.files.length,1);const firstId=one.files[0].id,firstObject=await verifyFile(firstId,a,'first.bin');
    assert.equal(one.bcc[0].email,'bcc@external.test');assert(one.body.includes('Synthetic draft 中文'));
    await prepare({action:'rename',attachmentId:firstId,filename:'renamed.bin'});const two=await commit(false);
    assert.equal(two.revision,2);assert.equal(two.files[0].id,firstId);const renamed=await verifyFile(firstId,a,'renamed.bin');assert.equal(renamed.r2_key,firstObject.r2_key);
    await prepare({action:'add',filename:'second.txt',contentType:'text/plain',bytes:[...b]});loseReadyAck=true;const lost=await commit(true);assert.equal(lost.kind,'file-add');
    const actualSecond=await first("SELECT id FROM workspace_attachments WHERE message_id=? AND filename='second.txt' AND state='ready'",row.draftId);assert(actualSecond);await verifyFile(actualSecond.id,b,'second.txt');
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});
    const recovered=await recover(true);assert.equal(recovered.revision,3);assert.deepEqual(recovered.files.map(f=>f.id),[firstId,actualSecond.id]);assert.equal(readyLookups,1);assert.equal(readyFileWrites,3);
    loseReadyAck=false;await prepare({action:'remove',attachmentId:firstId});const removed=await commit(false);assert.equal(removed.revision,4);assert.deepEqual(removed.files.map(f=>f.id),[actualSecond.id]);
    const old=await first('SELECT state FROM workspace_attachments WHERE id=?',firstId);assert(!old||old.state==='delete_pending');await verifyFile(actualSecond.id,b,'second.txt');
    // Another client changes the saved editor before prepare: no operation,
    // proof, or file write. Then change it again after a verified preparation;
    // the backend exact CAS rejects, proof remains and only receipt GET follows.
    const changeDraft=async subject=>{const d=await first('SELECT updated_at FROM workspace_drafts WHERE id=?',row.draftId);await run('UPDATE workspace_drafts SET subject=?,updated_at=? WHERE id=?',subject,new Date(Date.parse(d.updated_at)+1000).toISOString(),row.draftId);};
    await changeDraft('Changed by another client');
    await assert.rejects(prepare({action:'remove',attachmentId:actualSecond.id}));assert.equal(readyFileWrites,4);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),0);
    await page.evaluate(id=>window.__flaremailTypedSynthetic.observeReadyDraft(id),row.draftId);
    await prepare({action:'remove',attachmentId:actualSecond.id});await changeDraft('Changed after file prepare');const stale=await commit(true);assert.equal(stale.kind,'file-remove');
    assert.equal(await recover(false),'lookup-only');assert.equal(readyLookups,2);assert.equal(readyFileWrites,5);assert.equal(readyProofs,5);await verifyFile(actualSecond.id,b,'second.txt');
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),1);
    assert.equal(typedCreates,1);assert.equal(typedPatches,0);assert.equal(readyLegacyFileWrites,0);assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(providerCalls.length,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual schema'+schema+' ready-file binary add/rename/remove: exact frame+digest before POST, native R2 bytes and checksum, same object on rename, ordered add, lost ACK exact GET after reload, stale saved editor denied before POST and stale server CAS denied/GET-only, zero legacy/provider/external.');
  }else if(arg==='--copy56'){
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);console.log('copy-browser-bundle-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));await page.addScriptTag({url:fixtureUrl});
    const make=async(folder,subject)=>{await page.evaluate(({folder,subject})=>window.__flaremailTypedSynthetic.reviewForward(folder,subject),{folder,subject});return page.evaluate(()=>window.__flaremailTypedSynthetic.createForward(false));};
    const select=filename=>page.evaluate(filename=>window.__flaremailTypedSynthetic.reviewCopy(filename),filename);
    const confirm=lost=>page.evaluate(lost=>window.__flaremailTypedSynthetic.createCopy(lost),lost);
    const checkFile=async(id,expected,sourceId)=>{
      const row=await first("SELECT id,message_id,r2_key,sha256,size FROM workspace_attachments WHERE id=? AND relation_type='draft' AND state='ready'",id);assert(row);
      const prior=await first('SELECT id,r2_key,sha256,size FROM workspace_attachments WHERE id=?',sourceId);assert(prior);
      assert.notEqual(row.id,prior.id);assert.notEqual(row.r2_key,prior.r2_key);assert.equal(row.sha256,prior.sha256);assert.equal(row.size,prior.size);
      const dest=await copyBucket.get(row.r2_key),source=await copyBucket.get(prior.r2_key);assert(dest&&source);
      assert.deepEqual(Buffer.from(await dest.arrayBuffer()),expected);assert.deepEqual(Buffer.from(await source.arrayBuffer()),expected);
    };
    const inbox=await make('inbox','Synthetic Copy Inbox'),pdf=await select('report.pdf');assert.equal(copyWrites,0);assert.equal(pdf.sha256,createHash('sha256').update(copyPdf).digest('hex'));
    const firstCopy=await confirm(false);assert.equal(firstCopy.draftId,inbox.draftId);assert.equal(firstCopy.revision,1);await checkFile(firstCopy.file.id,copyPdf,pdf.id);
    await assert.rejects(select('report.pdf'));assert.equal(copyWrites,1);const note=await select('note.txt');const secondCopy=await confirm(false);
    assert.equal(secondCopy.draftId,inbox.draftId);assert.equal(secondCopy.revision,2);assert.deepEqual(secondCopy.ordered,['report.pdf','note.txt']);await checkFile(secondCopy.file.id,copyText,note.id);
    // Another client changes the saved editor's exact destination after
    // the original file was selected. Fresh typed read must not adopt it
    // implicitly or submit a copy command.
    const changed=await make('inbox','Synthetic Copy Inbox');await select('report.pdf');
    await run("UPDATE workspace_drafts SET body='Changed by synthetic other editor',updated_at=? WHERE id=?",new Date(Date.now()+1000).toISOString(),changed.draftId);
    await assert.rejects(confirm(false));assert.equal(copyWrites,2);assert.equal((await first("SELECT count(*) AS n FROM workspace_attachments WHERE message_id=? AND relation_type='draft'",changed.draftId)).n,0);
    assert.equal((await first('SELECT body FROM workspace_drafts WHERE id=?',changed.draftId)).body,'Changed by synthetic other editor');
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),0);
    const sent=await make('sent','Synthetic Copy Sent'),image=await select('photo.png');loseCopyAck=true;const pending=await confirm(true);
    const r=await first('SELECT attachment_id,attachment_revision,updated_at FROM workspace_draft_file_operations WHERE operation_id=?',pending.operationId);assert(r.updated_at);assert.equal(r.attachment_revision,1);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});
    const recovered=await page.evaluate(()=>window.__flaremailTypedSynthetic.recoverCopy());assert.equal(recovered.draftId,sent.draftId);assert.equal(recovered.file.id,r.attachment_id);await checkFile(recovered.file.id,copyPng,image.id);
    await assert.rejects(select('photo.png'));assert.equal(copyWrites,3);assert.equal(copyProofs,3);assert.equal(copyLookups,1);
    // Stale original after explicit verified file selection. The existing
    // backend guard refuses the copy; its exact proof remains lookup-only.
    loseCopyAck=false;const stale=await make('inbox','Synthetic Copy Inbox');await select('report.pdf');
    await run("UPDATE email_messages SET subject='Changed after copy review' WHERE message_id='<copy-inbox@external.test>'");
    const uncertain=await confirm(true);assert(uncertain.operationId);
    assert.equal(await page.evaluate(()=>window.__flaremailTypedSynthetic.checkCopyPending()),'lookup-only');
    assert.equal((await first("SELECT count(*) AS n FROM workspace_attachments WHERE message_id=? AND relation_type='draft'",stale.draftId)).n,0);
    assert.equal(copyWrites,4);assert.equal(copyProofs,4);assert.equal(copyLookups,2);assert.equal(copySelections,5);assert.equal(originalDownloads,0);
    assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(providerCalls.length,0);assert.equal(confirmCalls,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual schema56 original file copy core: Inbox PDF+text ordered append, Sent PNG lost ACK exact GET/readback after reload, same-window grant only, changed destination denied before POST and stale original denied/GET-only, actual native R2 bytes/IDs distinct, no browser download/legacy/provider/external.');
  }else if(arg==='--copy-ui56'){
    const preview=page.locator('#verified-forward-preview'),editor=page.locator('#compose-dialog'),review=page.locator('#real-send-review'),result=page.locator('#real-send-result');
    const originals=editor.getByRole('region',{name:'原邮件附件',exact:true});
    const confirm=originals.getByRole('button',{name:'保存并复制附件',exact:true});
    const verify=filename=>originals.getByRole('button',{name:'核对原附件 '+filename,exact:true});
    const pending=page.getByRole('region',{name:'待核对的发送操作'});
    const draft=subject=>first('SELECT id,body,to_json,updated_at,attachment_revision FROM workspace_drafts WHERE subject=?',subject);
    const originalInbox=await first('SELECT id FROM email_messages WHERE message_id=?','<copy-inbox@external.test>');
    const sourceFile=filename=>first("SELECT id,r2_key,sha256,size FROM workspace_attachments WHERE filename=? AND message_id=? AND relation_type=?",filename,filename==='photo.png'?'copy-sent':originalInbox.id,filename==='photo.png'?'message':'inbound');
    async function openForward(folder,subject){
      const back=page.getByRole('button',{name:'返回邮件列表',exact:true});if(await back.isVisible().catch(()=>false))await back.click();
      if(folder==='sent')await page.getByRole('button',{name:/^已发送(?: |$)/}).first().click();
      await page.getByText(subject,{exact:true}).first().click();
      await page.getByRole('button',{name:'转发',exact:true}).last().click();await preview.waitFor();
      assert((await preview.innerText()).includes('原附件不会自动带入'));
      await preview.getByRole('button',{name:'创建转发草稿',exact:true}).click();await editor.waitFor();await originals.waitFor();
      const row=await draft('Fwd: '+subject);assert(row);assert.equal(row.attachment_revision,0);
      assert.equal((await first("SELECT count(*) AS n FROM workspace_attachments WHERE message_id=? AND relation_type='draft'",row.id)).n,0);
      return row;
    }
    async function assertBytes(id,filename,bytes){
      const prior=await sourceFile(filename);
      const row=await first("SELECT id,r2_key,sha256,size FROM workspace_attachments WHERE message_id=? AND filename=? AND relation_type='draft' AND state='ready'",id,filename);
      assert(prior&&row);assert.notEqual(row.id,prior.id);assert.notEqual(row.r2_key,prior.r2_key);assert.equal(row.sha256,prior.sha256);assert.equal(row.size,prior.size);
      for(const key of [row.r2_key,prior.r2_key]){const object=await copyBucket.get(key);assert(object);assert.deepEqual(Buffer.from(await object.arrayBuffer()),bytes);}
    }
    async function finishSend(expected){
      await editor.getByRole('button',{name:'发送邮件',exact:true}).click();await review.waitFor();
      for(const [filename] of expected)assert((await review.innerText()).includes(filename));
      const prior=providerCalls.length;await review.getByRole('button',{name:'确认发送一次',exact:true}).click();await result.waitFor();
      assert((await result.innerText()).includes('尚不代表送达'));assert.equal(providerCalls.length,prior+1);
      const files=providerCalls.at(-1).attachments;assert.equal(files.length,expected.length);
      for(const [idx,[filename,bytes]] of expected.entries()){assert.equal(files[idx].filename,filename);assert.deepEqual(Buffer.from(files[idx].content,'base64'),bytes);}
      await result.getByRole('button',{name:'关闭',exact:true}).last().click();await result.waitFor({state:'detached'});
    }
    await page.setViewportSize({width:390,height:844});
    const inbox=await openForward('inbox','Synthetic Copy Inbox');
    assert((await originals.innerText()).includes('report.pdf')&&(await originals.innerText()).includes('note.txt'));
    await verify('report.pdf').click();await confirm.waitFor();assert.equal(copyWrites,0);
    await originals.getByRole('button',{name:'取消',exact:true}).click();await confirm.waitFor({state:'detached'});assert.equal(copyWrites,0);
    // Stale proof added without a storage event after the exact selection.
    await verify('report.pdf').click();await confirm.waitFor();
    const key=await injectTypedFileProof(inbox);
    await confirm.click();await editor.getByRole('button',{name:/查询保存结果/}).waitFor();
    assert.equal(copyWrites,0);assert.equal((await draft('Fwd: Synthetic Copy Inbox')).attachment_revision,0);
    await removeFixtureProof(key);
    await verify('report.pdf').click();await confirm.waitFor();
    // Explicit save-and-copy captures pending recipients and edited body.
    await editor.locator('#compose-to').fill('forwarded-with-files@external.test');
    await editor.locator('#compose-body').fill('Edited current body before copying');
    await confirm.click();
    await editor.getByRole('textbox',{name:'附件名称 report.pdf',exact:true}).waitFor();
    const afterFirst=await draft('Fwd: Synthetic Copy Inbox');assert.equal(afterFirst.attachment_revision,1);assert.equal(afterFirst.body,'Edited current body before copying');
    assert(JSON.parse(afterFirst.to_json).some(r=>r.email==='forwarded-with-files@external.test'));
    await assertBytes(inbox.id,'report.pdf',copyPdf);assert.equal(copyWrites,1);assert.equal(copyProofs,1);
    assert.equal(await verify('report.pdf').count(),0);
    await verify('note.txt').click();await confirm.waitFor();await confirm.click();
    await editor.getByRole('textbox',{name:'附件名称 note.txt',exact:true}).waitFor();
    assert.equal((await draft('Fwd: Synthetic Copy Inbox')).attachment_revision,2);
    await assertBytes(inbox.id,'note.txt',copyText);assert.equal(copyWrites,2);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-forward-original-files-mobile.png')});
    await page.setViewportSize({width:1280,height:900});
    await finishSend([['report.pdf',copyPdf],['note.txt',copyText]]);
    const sent=await openForward('sent','Synthetic Copy Sent');
    await editor.locator('#compose-to').fill('sent-with-file@external.test');await editor.locator('#compose-to').press('Enter');
    await verify('photo.png').click();await confirm.waitFor();loseCopyAck=true;await confirm.click();
    await pending.getByRole('button',{name:/查询保存结果/}).waitFor();
    const p=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k)))[0]);
    assert.equal(p.kind,'forward-copy');assert.equal(p.draftId,sent.id);
    assert.equal(copyWrites,3);await assertBytes(sent.id,'photo.png',copyPng);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    await pending.getByRole('button',{name:/查询保存结果/}).click();await editor.waitFor();
    await editor.getByRole('textbox',{name:'附件名称 photo.png',exact:true}).waitFor();assert.equal(await originals.count(),0);
    assert.equal(copyLookups,1);assert.equal(copyWrites,3);assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),0);
    loseCopyAck=false;
    await finishSend([['photo.png',copyPng]]);
    for(const [filename,bytes] of [['report.pdf',copyPdf],['note.txt',copyText],['photo.png',copyPng]]){const src=await sourceFile(filename);assert(src);const object=await copyBucket.get(src.r2_key);assert.deepEqual(Buffer.from(await object.arrayBuffer()),bytes);}
    assert.equal(forwardCreatePosts,2);assert.equal(copyWrites,3);assert.equal(copyProofs,3);assert.equal(copyLookups,1);assert.equal(originalDownloads,0);assert.equal(copyLegacyFileWrites,0);
    assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered schema56 original file forwarding: explicit selection/cancel, stale other-tab proof blocks copy, saved current dirty editor, two ordered actual R2 Inbox files, lost Sent copy ACK exact GET after reload without renewed source grant, both synthetic submits preserve exact attached bytes, source unchanged, zero legacy/download/reupload/external.');
  }else if(arg==='--forward56'){
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);assert(fixture.stdout.length>0);console.log('forward-browser-bundle-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));
    await page.addScriptTag({url:fixtureUrl});
    const review=(folder,subject)=>page.evaluate(({folder,subject})=>window.__flaremailTypedSynthetic.reviewForward(folder,subject),{folder,subject});
    const confirm=lost=>page.evaluate(lost=>window.__flaremailTypedSynthetic.createForward(lost),lost);
    const cancel=()=>page.evaluate(()=>window.__flaremailTypedSynthetic.cancelForward());
    const recover=active=>page.evaluate(active=>window.__flaremailTypedSynthetic.recoverForward(active),active);
    const reload=async()=>{await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});};
    const inbox=await review('inbox','Synthetic Inbox forward');assert(inbox.quoted.includes('Synthetic forwarded body'));
    assert.equal(forwardCreatePosts,0);await cancel();assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts')).n,0);
    await review('inbox','Synthetic Inbox forward');const a=await confirm(false);
    const sent=await review('sent','Synthetic Sent forward');assert(sent.quoted.includes('Synthetic Sent body'));const b=await confirm(false);assert(a.draftId!==b.draftId);
    for(const d of [a.draftId,b.draftId]){
      const row=await first('SELECT to_json,cc_json,bcc_json,in_reply_to,"references",attachment_revision FROM workspace_drafts WHERE id=?',d);
      assert.deepEqual(row,{to_json:'[]',cc_json:'[]',bcc_json:'[]',in_reply_to:null,references:null,attachment_revision:0});
      assert.equal((await first('SELECT kind FROM workspace_draft_lineage WHERE draft_id=?',d)).kind,'forward');
    }
    loseForwardAck=true;await review('inbox','Synthetic lost forward');const lost=await confirm(true);
    const durable=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',lost.operationId);assert.equal(durable.kind,'forward');
    await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',lost.operationId);
    await reload();assert.deepEqual(await recover(true),{draftId:durable.draft_id,active:true});
    await review('inbox','Synthetic inactive forward');const inactive=await confirm(true);
    const tomb=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',inactive.operationId);assert.equal(tomb.kind,'forward');
    await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',inactive.operationId);
    await run('DELETE FROM workspace_drafts WHERE id=?',tomb.draft_id);
    await reload();assert.deepEqual(await recover(false),{draftId:tomb.draft_id,active:false});
    assert.equal(forwardCreatePosts,4);assert.equal(forwardProofBeforePost,4);assert.equal(durableLookups,2);
    // Source changes after the reviewed preview. The exact write must stop
    // at the backend, and the client's original proof stays GET-only.
    loseForwardAck=false;await review('sent','Synthetic Sent forward');
    await run("UPDATE workspace_messages SET subject='Changed after forward review',updated_at=? WHERE id='forward-sent'",new Date().toISOString());
    const stale=await confirm(true);assert(stale.operationId);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_draft_lineage WHERE operation_id=?',stale.operationId)).n,0);
    assert.equal(await page.evaluate(()=>window.__flaremailTypedSynthetic.checkForwardPending()),'lookup-only');
    assert.equal(forwardCreatePosts,5);assert.equal(forwardProofBeforePost,5);assert.equal(durableLookups,3);assert.equal(replyCreateGets,0);assert.equal(typedCreates,0);assert.equal(typedPatches,0);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_draft_lineage')).n,4);assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts')).n,3);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_attachments')).n,0);
    assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual schema56 browser Forward core: Inbox and historical Sent selection+explicit text/no recipients/files, cancel read-only, 4 exact create proofs and forward lineage, lost ACK reload durable active/inactive after transient expiry, stale source refused and exact GET-only, 0 legacy/provider/external.');
  }else if(arg==='--source-gates56'){
    await page.getByText('Synthetic Inbox forward',{exact:true}).first().click();
    await page.getByRole('button',{name:'回复全部',exact:true}).last().click();
    await page.getByText(/真实发送的全部回复尚未完成独立核对/).first().waitFor();assert.equal(replyCreatePosts,0);assert.equal(typedCreates,0);
    while(await page.locator('.toast button.dismiss').count())await page.locator('.toast button.dismiss').first().click();
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));
    await page.addScriptTag({url:fixtureUrl});
    const replyAllId=await page.evaluate(()=>window.__flaremailTypedSynthetic.seedExistingReplyAll('Synthetic Inbox forward'));
    assert.equal((await first('SELECT kind FROM workspace_draft_lineage WHERE draft_id=?',replyAllId)).kind,'replyAll');
    assert.equal(replyCreatePosts,1);
    for(const [id,subject] of [['unknown-source-draft','Synthetic unknown draft lineage'],[replyAllId,'Re: Synthetic Inbox forward']]){
      await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
      await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();await page.getByText(subject,{exact:true}).first().click();
      const editor=page.locator('#compose-dialog'),resume=page.getByRole('button',{name:'继续编辑草稿',exact:true});await editor.or(resume).first().waitFor();if(await resume.isVisible().catch(()=>false))await resume.click();await editor.waitFor();
      const before=await first('SELECT body,updated_at FROM workspace_drafts WHERE id=?',id);assert(before);
      await editor.locator('#compose-body').fill('Must not be sent');
      await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
      await page.getByText(/仅发送已核对的新建/).first().waitFor();
      assert.equal(await page.locator('#real-send-review').count(),0);assert.deepEqual(await first('SELECT body,updated_at FROM workspace_drafts WHERE id=?',id),before);
      assert.equal(typedPatches,0);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);
    }
    assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered schema56 source gates: Reply All entry does not create, existing actual typed ReplyAll and unknown legacy lineage drafts cannot auto-save/send or become manual; drafts unchanged, 0 provider/legacy/external.');
  }else if(arg==='--forward-ui56'){
    const preview=page.locator('#verified-forward-preview'),editor=page.locator('#compose-dialog'),review=page.locator('#real-send-review'),result=page.locator('#real-send-result');
    async function forward(folder,subject){
      const back=page.getByRole('button',{name:'返回邮件列表',exact:true});if(await back.isVisible().catch(()=>false))await back.click();
      if(folder==='sent')await page.getByRole('button',{name:/^已发送(?: |$)/}).first().click();
      await page.getByText(subject,{exact:true}).first().click();
      await page.getByRole('button',{name:'转发',exact:true}).last().click();await preview.waitFor();
      const text=await preview.innerText();assert(text.includes('创建草稿后由你填写')&&text.includes('原附件不会自动带入')&&text.includes('Fwd: '+subject));
    }
    async function recipient(mail){
      await editor.locator('#compose-to').fill(mail);await editor.locator('#compose-to').press('Enter');
      await editor.getByRole('button',{name:'移除收件人 '+mail,exact:true}).waitFor();
    }
    await page.setViewportSize({width:390,height:844});
    await forward('inbox','Synthetic Inbox forward');
    const box=await preview.boundingBox();assert(box&&box.x>=0&&box.x+box.width<=390);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-forward-preview-mobile.png')});
    assert.equal(forwardCreatePosts,0);await preview.getByRole('button',{name:'取消',exact:true}).click();await preview.waitFor({state:'detached'});assert.equal(forwardCreatePosts,0);
    await forward('inbox','Synthetic Inbox forward');
    await preview.getByRole('button',{name:'创建转发草稿',exact:true}).click();await editor.waitFor();
    assert.equal(forwardCreatePosts,1);assert.equal(forwardProofBeforePost,1);assert.equal(await editor.locator('#compose-to').inputValue(),'');
    assert(!(await editor.innerText()).includes('other@external.test'));assert(await editor.getByRole('button',{name:'发送邮件',exact:true}).isDisabled());
    assert((await editor.locator('#compose-body').inputValue()).includes('Synthetic forwarded body'));
    await page.setViewportSize({width:1280,height:900});await recipient('new@external.test');
    await editor.getByRole('button',{name:'添加抄送',exact:true}).click();await editor.locator('#compose-cc').fill('copy@external.test');await editor.locator('#compose-cc').press('Enter');
    await editor.getByRole('button',{name:'添加密送',exact:true}).click();await editor.locator('#compose-bcc').fill('blind@external.test');await editor.locator('#compose-bcc').press('Enter');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();await review.waitFor();
    const rt=await review.innerText();for(const exact of ['new@external.test','copy@external.test','blind@external.test','Synthetic forwarded body','Synthetic signature'])assert(rt.includes(exact));
    assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);assert.equal(typedPatches,1);
    await review.getByRole('button',{name:'确认发送一次',exact:true}).click();await result.waitFor();assert((await result.innerText()).includes('尚不代表送达'));
    assert.equal(confirmCalls,1);assert.equal(providerCalls.length,1);assert(providerCalls[0].to[0].includes('new@external.test'));assert.equal(providerCalls[0].to.length,1);
    assert(providerCalls[0].cc[0].includes('copy@external.test'));assert(providerCalls[0].bcc[0].includes('blind@external.test'));
    assert.equal(providerCalls[0].headers?.['In-Reply-To'],undefined);assert.equal(providerCalls[0].headers?.References,undefined);
    await result.getByRole('button',{name:'关闭',exact:true}).last().click();await result.waitFor({state:'detached'});
    loseForwardAck=true;await forward('sent','Synthetic Sent forward');
    await preview.getByRole('button',{name:'创建转发草稿',exact:true}).click();await preview.waitFor({state:'detached'});
    const pending=page.getByRole('region',{name:'待核对的发送操作'});
    await pending.getByRole('button',{name:/查询保存结果/}).waitFor();
    const p=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k)))[0]);
    assert.equal(p.kind,'forward-create');const durable=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',p.operationId);assert.equal(durable.kind,'forward');
    await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',p.operationId);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    await pending.getByRole('button',{name:/查询保存结果/}).click();await editor.waitFor();
    assert.equal(forwardCreatePosts,2);assert.equal(durableLookups,1);assert.equal(await editor.locator('#compose-to').inputValue(),'');
    assert((await editor.locator('#compose-body').inputValue()).includes('Synthetic Sent body'));
    await recipient('sent-forward@external.test');await editor.getByRole('button',{name:'保存草稿',exact:true}).click();await editor.waitFor({state:'detached'});
    await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();await page.getByText('Fwd: Synthetic Sent forward',{exact:true}).first().click();
    const resume=page.getByRole('button',{name:'继续编辑草稿',exact:true});await editor.or(resume).first().waitFor();if(await resume.isVisible().catch(()=>false))await resume.click();await editor.waitFor();
    await editor.getByRole('button',{name:'移除收件人 sent-forward@external.test',exact:true}).waitFor();
    await editor.locator('#compose-body').fill('Edited from reopened forwarded draft');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();await review.waitFor();
    assert((await review.innerText()).includes('Edited from reopened forwarded draft'));await review.getByRole('button',{name:'确认发送一次',exact:true}).click();await result.waitFor();
    assert((await result.innerText()).includes('尚不代表送达'));assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);assert(providerCalls[1].to[0].includes('sent-forward@external.test'));
    assert.equal(providerCalls[1].headers?.['In-Reply-To'],undefined);assert.equal(providerCalls[1].headers?.References,undefined);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_messages WHERE subject='Synthetic Sent forward'")).n,1);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_messages WHERE subject IN ('Fwd: Synthetic Inbox forward','Fwd: Synthetic Sent forward') AND folder='sent'")).n,2);
    assert.equal(forwardCreatePosts,2);assert.equal(forwardProofBeforePost,2);assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(typedCreates,0);assert.equal(typedPatches,3);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-forward-accepted.png')});
    await result.getByRole('button',{name:'关闭',exact:true}).last().click();await result.waitFor({state:'detached'});
    await page.getByRole('button',{name:/^收件箱(?: |$)/}).first().click();
    loseForwardAck=false;await forward('inbox','Synthetic lost forward');
    await run("UPDATE email_messages SET subject='Changed after rendered preview' WHERE message_id='<fwd-source-lost@external.test>'");
    await preview.getByRole('button',{name:'创建转发草稿',exact:true}).click();await preview.waitFor({state:'detached'});
    await pending.getByRole('button',{name:/查询保存结果/}).waitFor();
    const staleLookupResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/workspace/composition/v2/create/operation'&&r.request().method()==='GET');
    await pending.getByRole('button',{name:/查询保存结果/}).click();
    const staleLookup=await staleLookupResponse;assert.equal(staleLookup.status(),404);
    await pending.getByRole('button',{name:/查询保存结果/}).waitFor();assert.equal(await editor.count(),0);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),1);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_draft_lineage WHERE kind='forward'")).n,2);
    assert.equal(forwardCreatePosts,3);assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);assert.equal(durableLookups,2);assert.equal(legacyDraftWrites,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered Workerd56 Inbox/Sent Forward: mobile quote review/cancel, no automatic recipients/files, explicit To/Cc/Bcc and preview, 2 accepted synthetic submissions with no thread, lost forward ACK durable GET + ordinary reopened lineage, stale source create/GET-only rejected, zero legacy/external.');
  }else if(arg==='--ready-ui56'){
    const editor=await compose('Synthetic typed local files');
    const fileInput=editor.getByLabel('选择附件');
    await page.waitForFunction(()=>!document.querySelector('input[type=file][aria-label="选择附件"]')?.disabled);
    const a=Buffer.from([0,255,13,10,42]),b=Buffer.from('Second exact local file 中文');
    // Invalid filename is rejected before any draft or file write, and only
    // its local failed queue item is discarded.
    await fileInput.setInputFiles({name:'ｆｏｏ.txt',mimeType:'text/plain',buffer:a});
    await editor.getByText('文件名不符合服务要求。请修改名称后重试。',{exact:true}).waitFor();
    assert.equal(typedCreates,0);assert.equal(readyFileWrites,0);
    await editor.getByRole('button',{name:'取消上传 ｆｏｏ.txt',exact:true}).click();
    // A blank browser MIME becomes octet-stream. Pending valid To text is
    // committed explicitly before save/add, without dropping existing roles.
    await editor.locator('#compose-to').fill('pending@external.test');
    await editor.locator('#compose-body').fill('Saved first local body');
    await fileInput.setInputFiles({name:'first.bin',mimeType:'',buffer:a});
    await editor.getByRole('textbox',{name:'附件名称 first.bin',exact:true}).waitFor();
    const draft=await first("SELECT id,body,to_json,attachment_revision FROM workspace_drafts WHERE subject='Synthetic typed local files'");assert(draft);
    assert.equal(draft.body,'Saved first local body');assert.equal(draft.attachment_revision,1);
    assert.deepEqual(JSON.parse(draft.to_json).map(r=>r.email),['recipient@external.test','pending@external.test']);
    const bucket=await mf.getR2Bucket('BUCKET');
    const checkFile=async(name,bytes,mime)=>{
      const row=await first("SELECT id,r2_key,sha256,content_type FROM workspace_attachments WHERE message_id=? AND filename=? AND state='ready'",draft.id,name);
      assert(row);assert.equal(row.content_type,mime);assert.equal(row.sha256,createHash('sha256').update(bytes).digest('hex'));
      const object=await bucket.get(row.r2_key);assert(object);assert.deepEqual(Buffer.from(await object.arrayBuffer()),bytes);return row;
    };
    const firstFile=await checkFile('first.bin',a,'application/octet-stream');assert.deepEqual(readyFileActions,['add']);
    await editor.locator('#compose-body').fill('Unsaved text while changing a file');
    await editor.locator('#compose-to').fill('dirty-before-rename@external.test');await editor.locator('#compose-to').press('Enter');
    // Metadata-only rename is uncertain with dirty body and roles ALREADY
    // present before admission, without any later typing.
    await editor.getByRole('textbox',{name:'附件名称 first.bin',exact:true}).fill('renamed.bin');
    loseReadyAck=true;releaseReadyAck=undefined;
    await editor.getByRole('button',{name:'重命名',exact:true}).click();
    for(let i=0;i<60&&!releaseReadyAck;i++)await page.waitForTimeout(100);
    assert(releaseReadyAck);releaseReadyAck();
    const check=editor.getByRole('button',{name:'查询保存结果',exact:true});await check.waitFor();await check.click();
    await editor.getByRole('textbox',{name:'附件名称 renamed.bin',exact:true}).waitFor();assert.equal(readyLookups,1);
    const renamed=await checkFile('renamed.bin',a,'application/octet-stream');assert.equal(renamed.id,firstFile.id);assert.equal(renamed.r2_key,firstFile.r2_key);
    const beforeSave=await first('SELECT body,to_json FROM workspace_drafts WHERE id=?',draft.id);
    assert.equal(beforeSave.body,'Saved first local body');assert(!beforeSave.to_json.includes('dirty-before-rename@external.test'));
    assert.equal(await editor.locator('#compose-body').inputValue(),'Unsaved text while changing a file');
    await editor.getByRole('button',{name:'移除收件人 dirty-before-rename@external.test',exact:true}).waitFor();
    assert((await editor.innerText()).includes('改动尚未保存'));
    await editor.getByRole('button',{name:'取消',exact:true}).last().click();const keep=page.getByRole('button',{name:'继续编辑',exact:true});await keep.waitFor();
    assert.equal(typedPatches,0);await keep.click();await keep.waitFor({state:'detached'});assert.equal(await editor.locator('#compose-body').inputValue(),'Unsaved text while changing a file');
    // Explicit new add saves the current dirty body, then loses the already
    // committed ACK. Later local typing must survive GET recovery; the local
    // queue may not offer retry/cancel for this admitted operation.
    loseReadyAck=true;releaseReadyAck=undefined;await fileInput.setInputFiles({name:'second.txt',mimeType:'text/plain',buffer:b});
    for(let i=0;i<60&&!releaseReadyAck;i++)await page.waitForTimeout(100);
    assert(releaseReadyAck);assert.equal((await first('SELECT body FROM workspace_drafts WHERE id=?',draft.id)).body,'Unsaved text while changing a file');
    await checkFile('second.txt',b,'text/plain');
    await editor.locator('#compose-body').fill('Later local typing during file ACK loss');
    releaseReadyAck();
    await check.waitFor();
    assert.equal(await editor.getByRole('button',{name:'重试上传 second.txt',exact:true}).count(),0);
    assert.equal(await editor.getByRole('button',{name:'取消上传 second.txt',exact:true}).count(),0);
    assert(await editor.getByRole('button',{name:'发送邮件',exact:true}).isDisabled());
    assert.deepEqual(readyFileActions,['add','rename','add']);
    await check.click();await editor.getByRole('textbox',{name:'附件名称 second.txt',exact:true}).waitFor();assert.equal(readyLookups,2);
    assert.equal(await editor.locator('#compose-body').inputValue(),'Later local typing during file ACK loss');
    // Repeat metadata-only uncertainty while local text is already dirty,
    // this time remove instead of rename. Nothing is typed after admission.
    loseReadyAck=true;releaseReadyAck=undefined;
    await editor.getByRole('button',{name:'删除附件 renamed.bin',exact:true}).click();
    for(let i=0;i<60&&!releaseReadyAck;i++)await page.waitForTimeout(100);
    assert(releaseReadyAck);releaseReadyAck();await check.waitFor();await check.click();
    await editor.getByRole('textbox',{name:'附件名称 renamed.bin',exact:true}).waitFor({state:'detached'});assert.equal(readyLookups,3);
    assert((await editor.innerText()).includes('改动尚未保存'));
    await editor.getByRole('button',{name:'取消',exact:true}).last().click();await keep.waitFor();await keep.click();await keep.waitFor({state:'detached'});
    loseReadyAck=false;
    assert.equal(await editor.locator('#compose-body').inputValue(),'Later local typing during file ACK loss');
    assert.equal((await first('SELECT body FROM workspace_drafts WHERE id=?',draft.id)).body,'Unsaved text while changing a file');
    assert.deepEqual(readyFileActions,['add','rename','add','remove']);
    await page.setViewportSize({width:390,height:844});if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-typed-local-files-mobile.png')});
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();const review=page.locator('#real-send-review');await review.waitFor();
    const text=await review.innerText();assert(text.includes('Later local typing during file ACK loss')&&text.includes('second.txt')&&!text.includes('renamed.bin'));
    await review.getByRole('button',{name:'确认发送一次',exact:true}).click();const result=page.locator('#real-send-result');await result.waitFor();
    assert((await result.innerText()).includes('尚不代表送达'));assert.equal(providerCalls.length,1);const sent=providerCalls[0];assert.equal(sent.attachments.length,1);
    assert.equal(sent.attachments[0].filename,'second.txt');assert.deepEqual(Buffer.from(sent.attachments[0].content,'base64'),b);
    assert.equal(readyFileWrites,4);assert.equal(readyProofs,4);assert.equal(readyLookups,3);assert.equal(readyLegacyFileWrites,0);assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(confirmCalls,1);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered schema56 typed local file editor: invalid filename local only, MIME fallback, pending recipients saved, binary add/rename/remove exact GET-only lost ACK preserves dirty-before body/roles and explicit close confirmation, lost add retains later typing/no retry or cancel, one synthetic send with exact remaining bytes, zero legacy/external.');
  }else if(arg==='--file-lanes56'){
    // Disposable schema metadata toggles exercise the actual authenticated
    // send-mode route without touching hosted data. The complete local56
    // fixture exists throughout, so an unintended old/new save would have
    // been observable in D1 and the intercepted HTTP counters.
    async function denyLane(from,to,subject){
      await run("UPDATE workspace_schema_metadata SET schema_version=? WHERE schema_name='flaremail'",from);
      // No text edits: isolate attachment preparation from the legacy lane's
      // separately supported normal autosave timer.
      await page.getByRole('button',{name:'写邮件',exact:true}).first().click();
      const editor=page.getByRole('dialog',{name:'新邮件'});await editor.waitFor();
      await page.waitForFunction(()=>{const input=document.querySelector('input[type=file][aria-label="选择附件"]');return !!input&&!input.disabled;});
      if(from===56)await editor.getByText('添加本地附件前会保存当前草稿。已提交的附件操作只核对结果，不会自动重试或删除。',{exact:true}).waitFor();
      else assert.equal(await editor.getByText('添加本地附件前会保存当前草稿。已提交的附件操作只核对结果，不会自动重试或删除。',{exact:true}).count(),0);
      await run("UPDATE workspace_schema_metadata SET schema_version=? WHERE schema_name='flaremail'",to);
      await editor.getByLabel('选择附件').setInputFiles({name:'lane-swap.txt',mimeType:'text/plain',buffer:Buffer.from('must not write')});
      await editor.getByText('服务版本或编辑状态已变化，请重新打开草稿后再操作附件。',{exact:true}).waitFor();
      assert.equal(typedCreates,0);assert.equal(typedPatches,0);assert.equal(legacyDraftWrites,0);assert.equal(readyFileWrites,0);assert.equal(readyLegacyFileWrites,0);
      assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts WHERE subject=?',subject)).n,0);
      assert.equal((await first('SELECT count(*) AS n FROM workspace_attachments')).n,0);
      // Explicit discard; the failed local file queue cannot mutate the
      // server, and no lane is inferred or silently retried.
      await editor.getByRole('button',{name:'取消',exact:true}).last().click();
      const discard=page.getByRole('button',{name:'放弃改动',exact:true});
      await Promise.race([editor.waitFor({state:'detached'}),discard.waitFor()]);
      if(await discard.isVisible())await discard.click();
      await editor.waitFor({state:'detached'});
      assert.equal(typedCreates,0);assert.equal(legacyDraftWrites,0);assert.equal(readyFileWrites,0);
    }
    await denyLane(56,52,'Synthetic modern to legacy lane');
    await denyLane(52,56,'Synthetic legacy to modern lane');
    assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts')).n,0);
    assert.equal(typedCreates,0);assert.equal(legacyDraftWrites,0);assert.equal(readyFileWrites,0);assert.equal(providerCalls.length,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered exact capability swap modern56→legacy52 and legacy52→modern56 before attachment preparation: fresh mode stops all draft create/patch, attachment writes and fallback, explicit discard, zero provider/external.');
  }else if(arg==='--lifecycle56'){
    const editor=await compose('Synthetic retired editor');
    await editor.getByLabel('选择附件').setInputFiles({name:'old.txt',mimeType:'text/plain',buffer:Buffer.from('old synthetic file')});
    await editor.locator('.compose-attachment-name').waitFor();
    await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='重命名')?.disabled);
    const old=await first("SELECT id FROM workspace_drafts WHERE subject='Synthetic retired editor'");assert(old);
    await editor.locator('.compose-attachment-name').fill('committed-old.txt');
    await editor.getByRole('button',{name:'重命名',exact:true}).click();
    for(let i=0;i<60&&!releaseLateAttachment;i++)await page.waitForTimeout(100);
    assert(releaseLateAttachment,'rename committed before delayed browser ACK');
    assert.equal((await first('SELECT filename FROM workspace_attachments WHERE message_id=?',old.id)).filename,'committed-old.txt');
    const other=await context.newPage();await other.goto(endpoint.href);await other.getByRole('main',{name:'邮件工作区'}).waitFor();
    await other.getByRole('button',{name:/^账号菜单/}).first().click();await other.getByRole('menuitem',{name:'退出登录',exact:true}).click();
    // Actual cross-tab logout rotates the session and destroys the old
    // composer while its already committed response is held.
    await page.getByLabel('管理员用户名').waitFor();
    await page.getByLabel('管理员用户名').fill('syntheticowner');await page.getByLabel('密码').fill(pass);
    await page.getByRole('button',{name:'登录',exact:true}).click();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    const replacement=await compose('Synthetic replacement editor');
    await replacement.locator('#compose-body').fill('Intact replacement text');
    releaseLateAttachment();await page.waitForTimeout(500);
    assert.equal(await replacement.locator('#compose-subject').inputValue(),'Synthetic replacement editor');
    assert.equal(await replacement.locator('#compose-body').inputValue(),'Intact replacement text');
    assert.equal(await replacement.locator('.compose-attachment-name').count(),0);
    assert.deepEqual(readyFileActions,['add','rename']);assert.equal(readyLegacyFileWrites,0);
    await replacement.getByRole('button',{name:'保存草稿',exact:true}).click();await replacement.waitFor({state:'detached'});
    const fresh=await first("SELECT id,body FROM workspace_drafts WHERE subject='Synthetic replacement editor'");assert(fresh&&fresh.id!==old.id);assert.equal(fresh.body,'Intact replacement text');
    assert.equal((await first('SELECT count(*) AS n FROM workspace_attachments WHERE message_id=?',fresh.id)).n,0);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_attachments WHERE message_id=?',old.id)).n,1);
    assert.deepEqual(readyFileActions,['add','rename']);assert.equal(readyLegacyFileWrites,0);assert.equal(typedCreates,2);assert.equal(legacyDraftWrites,0);assert.equal(providerCalls.length,0);
    const pending=page.getByRole('region',{name:'待核对的发送操作'});await pending.getByRole('button',{name:/查询保存结果/}).waitFor();
    const proof=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k)))[0]);assert.equal(proof.kind,'file-rename');assert.equal(proof.draftId,old.id);
    await pending.getByRole('button',{name:/查询保存结果/}).click();
    const recovered=page.locator('#compose-dialog');await recovered.waitFor();await recovered.getByRole('textbox',{name:'附件名称 committed-old.txt',exact:true}).waitFor();
    assert.equal(await recovered.locator('#compose-subject').inputValue(),'Synthetic retired editor');assert.equal(readyLookups,1);assert.deepEqual(readyFileActions,['add','rename']);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length),0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    await other.close();
    console.log('PASS actual schema56 delayed committed rename across real cross-tab logout/login: old server write retained, replacement editor/body/file scope untouched, no duplicate or external egress.');
  }else if(arg==='--guard56'){
    const editor=await compose('Synthetic attachment guard');
    await editor.getByLabel('选择附件').setInputFiles({name:'guard.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic guard bytes')});
    await editor.locator('.compose-attachment-name').first().waitFor();
    const rename=editor.getByRole('button',{name:'重命名',exact:true});
    await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='重命名')?.disabled);
    assert.deepEqual(readyFileActions,['add']);assert.equal(readyLegacyFileWrites,0);
    let draft=await first("SELECT id,updated_at,attachment_revision FROM workspace_drafts WHERE subject='Synthetic attachment guard'");assert(draft);
    let row=await first("SELECT id,filename FROM workspace_attachments WHERE message_id=? AND state='ready'",draft.id);assert.equal(row.filename,'guard.txt');
    let key=await injectTypedFileProof(draft);
    await editor.locator('.compose-attachment-name').first().fill('must-not-rename.txt');
    await rename.click();await editor.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();
    assert.deepEqual(readyFileActions,['add']);assert.equal(readyLegacyFileWrites,0);
    assert.equal((await first('SELECT filename FROM workspace_attachments WHERE id=?',row.id)).filename,'guard.txt');
    await removeFixtureProof(key);await rename.click();
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('.compose-attachment-delete')).some(b=>b.getAttribute('aria-label')?.includes('must-not-rename.txt')));
    assert.deepEqual(readyFileActions,['add','rename']);assert.equal(readyLegacyFileWrites,0);
    draft=await first('SELECT id,updated_at,attachment_revision FROM workspace_drafts WHERE id=?',draft.id);
    key=await injectTypedFileProof(draft);
    await editor.getByRole('button',{name:'删除附件 must-not-rename.txt',exact:true}).click();await editor.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();
    assert.deepEqual(readyFileActions,['add','rename']);assert.equal(readyLegacyFileWrites,0);assert.equal((await first('SELECT count(*) AS n FROM workspace_attachments WHERE id=?',row.id)).n,1);
    await removeFixtureProof(key);await editor.getByRole('button',{name:'删除附件 must-not-rename.txt',exact:true}).click();
    await editor.locator('.compose-attachment-name').waitFor({state:'detached'});
    assert.deepEqual(readyFileActions,['add','rename','remove']);assert.equal(readyLegacyFileWrites,0);
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();await editor.waitFor({state:'detached'});
    await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();
    const draftRow=page.getByRole('listitem').filter({hasText:'Synthetic attachment guard'});await draftRow.waitFor();
    draft=await first('SELECT id,updated_at,attachment_revision FROM workspace_drafts WHERE id=?',draft.id);
    key=await injectTypedFileProof(draft);
    await draftRow.getByRole('button',{name:'移入垃圾箱',exact:true}).click();
    await page.locator('.toast').filter({hasText:'草稿保存待核对'}).waitFor();
    assert.equal(trashWrites,0);assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts WHERE id=?',draft.id)).n,1);
    await removeFixtureProof(key);
    const second=await compose('Synthetic guarded upload');
    await second.getByLabel('选择附件').setInputFiles({name:'blocked.txt',mimeType:'text/plain',buffer:Buffer.from('never uploaded')});
    await second.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();
    const target=await first("SELECT id,attachment_revision FROM workspace_drafts WHERE subject='Synthetic guarded upload'");assert(target);
    assert.equal(target.attachment_revision,0);assert.equal((await first('SELECT count(*) AS n FROM workspace_attachments WHERE message_id=?',target.id)).n,0);
    assert.deepEqual(readyFileActions,['add','rename','remove']);assert.equal(readyLegacyFileWrites,0);
    const cancel=second.getByRole('button',{name:'取消上传 blocked.txt',exact:true});
    // Cancel may be disabled by the reactive lock; either way it does not
    // start cleanup while the exact original result remains unresolved.
    if(await cancel.isEnabled().catch(()=>false))await cancel.click({force:true});
    await page.waitForTimeout(500);assert.deepEqual(readyFileActions,['add','rename','remove']);assert.equal(readyLegacyFileWrites,0);
    assert.equal(legacyDraftWrites,0);assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual schema56 attachment guard: stale typed proof blocks rename/delete and proof between save ACK/upload blocks upload+cancel cleanup, normal ready upload/rename/delete works, stale draft trash blocked, no provider or external egress.');
  }else if(arg==='--typed55'||arg==='--typed56'){
    // Browser executes the actual imported core and strict browser fetch on
    // this isolated origin. This test-only entry never ships in app builds.
    const fixture=spawnSync('bun',['build',resolve(root,'scripts/e2e/web-typed-draft-browser-entry.ts'),'--target=browser','--format=iife'],{cwd:root,encoding:'utf8',maxBuffer:2*1024*1024});
    assert.equal(fixture.status,0);assert(fixture.stdout.length>0);console.log('typed-browser-bundle-sha256='+createHash('sha256').update(fixture.stdout).digest('hex'));
    const fixtureUrl=new URL('/__local_synthetic_typed_draft.js',endpoint).href;
    await context.route(fixtureUrl,r=>r.fulfill({status:200,contentType:'application/javascript',body:fixture.stdout}));
    await page.addScriptTag({url:fixtureUrl});
    const started=await page.evaluate(schema=>window.__flaremailTypedSynthetic.start(schema),schema);
    assert.equal(typedCreates,1);assert.equal(typedPatches,1);assert.equal(typedProofsBeforeWrite,2);assert.equal(typedLookups,0);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});
    const recovered=await page.evaluate(()=>window.__flaremailTypedSynthetic.recover());
    assert.equal(recovered.draftId,started.draftId);assert(recovered.bodyBytes>600000&&recovered.hasBodyObject&&!recovered.hasBcc);
    assert.equal(typedCreates,1);assert.equal(typedPatches,2);assert.equal(typedProofsBeforeWrite,3);assert.equal(typedLookups,1);
    if(schema===56){
      // Real create commits but response is lost. Remove only the transient
      // receipt in disposable D1 to simulate the genuine post-expiry cohort.
      const pending=await page.evaluate(()=>window.__flaremailTypedSynthetic.startDurable('Synthetic durable active'));
      const durable=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',pending.operationId);assert.equal(durable.kind,'manual');
      await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',pending.operationId);
      await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});
      const active=await page.evaluate(()=>window.__flaremailTypedSynthetic.recoverDurable(true));
      assert.deepEqual(active,{draftId:durable.draft_id,active:true});assert.equal(durableLookups,1);
      const pendingInactive=await page.evaluate(()=>window.__flaremailTypedSynthetic.startDurable('Synthetic durable inactive'));
      const tomb=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',pendingInactive.operationId);assert.equal(tomb.kind,'manual');
      await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',pendingInactive.operationId);
      await run('DELETE FROM workspace_drafts WHERE id=?',tomb.draft_id);
      await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.addScriptTag({url:fixtureUrl});
      const beforeInactive=typedClassifies,inactive=await page.evaluate(()=>window.__flaremailTypedSynthetic.recoverDurable(false));
      assert.deepEqual(inactive,{draftId:tomb.draft_id,active:false});assert.equal(typedClassifies,beforeInactive);
      assert.equal(durableLookups,2);assert.equal(typedCreates,3);assert.equal(typedPatches,2);assert.equal(typedProofsBeforeWrite,5);
      assert.equal((await first('SELECT count(*) AS n FROM workspace_draft_lineage')).n,3);
      assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts')).n,2);
      assert(typedClassifies>0);
    }else{
      assert.equal(typedClassifies,0);assert.equal(durableLookups,0);
      assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts')).n,1);
    }
    assert.equal((await first('SELECT count(*) AS n FROM workspace_messages')).n,0);assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_intents')).n,0);
    assert.equal(legacyCalls,0);assert.equal(legacyDraftWrites,0);assert.equal(providerCalls.length,0);assert.equal(confirmCalls,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS typed Web core actual Workerd'+schema+' browser: owner lock, explicit typed create, unchanged no write, 600k R2 PATCH Bcc omitted, lost ACK reload exact GET, explicit Bcc clear'+(schema===56?', classified manual and durable active/inactive create after transient receipt removal':'')+', 0 legacy/provider/external.');
  }else if(arg==='--manual56'){
    const editorSelector=page.locator('#compose-dialog');
    const proofCount=()=>page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).length);
    async function reopen(subject){
      await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();
      await page.getByText(subject,{exact:true}).first().click();
      const resume=page.getByRole('button',{name:'继续编辑草稿',exact:true});await editorSelector.or(resume).first().waitFor();
      if(await resume.isVisible().catch(()=>false))await resume.click();
      await editorSelector.waitFor();return editorSelector;
    }
    // No background mutation on a fresh modern editor; save is explicit.
    let editor=await compose('Synthetic explicit draft');
    await editor.locator('#compose-body').fill('  Exact synthetic draft text  ');
    await editor.getByRole('button',{name:'添加密送',exact:true}).click();
    await editor.locator('#compose-bcc').fill('blind@external.test');await editor.locator('#compose-bcc').press('Enter');
    await editor.getByText('改动尚未保存。请手动保存草稿。',{exact:true}).first().waitFor();
    await page.waitForTimeout(1000);
    assert.equal(typedCreates,0);assert.equal(typedPatches,0);assert.equal(legacyDraftWrites,0);assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts')).n,0);
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();await editor.waitFor({state:'detached'});
    const firstDraft=await first("SELECT id,body,bcc_json FROM workspace_drafts WHERE subject='Synthetic explicit draft'");
    assert(firstDraft);assert.equal(firstDraft.body,'  Exact synthetic draft text  ');assert(JSON.parse(firstDraft.bcc_json)[0].email==='blind@external.test');
    assert.equal((await first('SELECT kind FROM workspace_draft_lineage WHERE draft_id=?',firstDraft.id)).kind,'manual');
    assert.equal(typedCreates,1);assert.equal(await proofCount(),0);
    editor=await reopen('Synthetic explicit draft');assert.equal(await editor.locator('#compose-body').inputValue(),'  Exact synthetic draft text  ');
    await editor.locator('#compose-subject').fill('Synthetic patch ACK lost');await editor.locator('#compose-body').fill('Explicit patched body');
    await page.waitForTimeout(1000);assert.equal(typedPatches,0);
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();
    for(let i=0;i<100&&!releasePatchAck;i++)await page.waitForTimeout(50);assert(releasePatchAck);
    // The first patch committed, while the open editor is allowed to keep
    // typing. Recovery must merge metadata rather than replace later text.
    await editor.locator('#compose-body').fill('Later unsaved local text');
    releasePatchAck();
    await editor.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();assert.equal(typedPatches,1);assert.equal(await proofCount(),1);
    await editor.getByRole('button',{name:'查询保存结果',exact:true}).click();
    await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('flaremail:typed-draft:v1:')));
    await page.getByText('已核对并找回保存结果。',{exact:true}).first().waitFor();
    assert.equal(typedLookups,1);assert.equal(await proofCount(),0);
    assert.equal(await editor.locator('#compose-body').inputValue(),'Later unsaved local text');
    const originalPatch=await first("SELECT id,body,bcc_json FROM workspace_drafts WHERE subject='Synthetic patch ACK lost'");
    assert.equal(originalPatch.id,firstDraft.id);assert.equal(originalPatch.body,'Explicit patched body');
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();await editor.waitFor({state:'detached'});
    assert.equal(typedPatches,2);
    const patched=await first("SELECT id,body,bcc_json FROM workspace_drafts WHERE subject='Synthetic patch ACK lost'");
    assert.equal(patched.id,firstDraft.id);assert.equal(patched.body,'Later unsaved local text');assert.equal(JSON.parse(patched.bcc_json)[0].email,'blind@external.test');
    // A lost create response is looked up on the same editor, not recreated.
    editor=await compose('Synthetic create ACK lost');
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();
    await editor.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();assert.equal(typedCreates,2);assert.equal(await proofCount(),1);
    await editor.getByRole('button',{name:'查询保存结果',exact:true}).click();await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('flaremail:typed-draft:v1:')));await page.getByText('已核对并找回保存结果。',{exact:true}).first().waitFor();
    assert.equal(durableLookups,1);assert.equal(await proofCount(),0);assert.equal(await editor.locator('#compose-subject').inputValue(),'Synthetic create ACK lost');
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();await editor.waitFor({state:'detached'});assert.equal(typedCreates,2);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_drafts WHERE subject='Synthetic create ACK lost'")).n,1);
    // Two real browser tabs share only scoped lookup proof, never local
    // input or editor authority. Adopt the other tab's result without
    // replacing this tab's still-unassigned unsaved draft.
    editor=await compose('Synthetic local unsaved');await editor.locator('#compose-body').fill('Local tab unsaved body');
    const tab=await context.newPage();tab.setDefaultTimeout(15000);tab.on('pageerror',error=>errors.push(error.message));
    await tab.goto(endpoint.href);await tab.getByRole('main',{name:'邮件工作区'}).waitFor();
    const foreign=await compose('Synthetic foreign ACK lost',tab);await foreign.locator('#compose-body').fill('Foreign tab body');
    await foreign.getByRole('button',{name:'保存草稿',exact:true}).click();await foreign.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();
    await editor.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();assert.equal(await proofCount(),1);
    await editor.getByRole('button',{name:'查询保存结果',exact:true}).click();await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('flaremail:typed-draft:v1:')));await page.getByText('已核对并找回保存结果。',{exact:true}).first().waitFor();
    assert.equal(durableLookups,2);assert.equal(await proofCount(),0);
    assert.equal(await editor.locator('#compose-subject').inputValue(),'Synthetic local unsaved');
    assert.equal(await editor.locator('#compose-body').inputValue(),'Local tab unsaved body');
    assert.equal((await first("SELECT count(*) AS n FROM workspace_drafts WHERE subject='Synthetic local unsaved'")).n,0);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_drafts WHERE subject='Synthetic foreign ACK lost'")).n,1);
    await editor.getByRole('button',{name:'保存草稿',exact:true}).click();await editor.waitFor({state:'detached'});
    assert.equal((await first("SELECT count(*) AS n FROM workspace_drafts WHERE subject='Synthetic local unsaved'")).n,1);
    assert.equal(typedCreates,4);await tab.close();
    // Real manual send starts from explicit typed attachment preparation.
    editor=await compose('Synthetic accepted');
    await editor.getByRole('button',{name:'添加抄送',exact:true}).click();
    await editor.locator('#compose-cc').fill('copy@external.test');await editor.locator('#compose-cc').press('Enter');
    await editor.getByRole('button',{name:'添加密送',exact:true}).click();
    await editor.locator('#compose-bcc').fill('blind@external.test');await editor.locator('#compose-bcc').press('Enter');
    await editor.getByLabel('选择附件').setInputFiles({name:'synthetic-file.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic payload')});
    await page.waitForFunction(()=>!document.querySelector('.compose-send')?.disabled);
    assert.equal(typedCreates,5);assert.equal(legacyDraftWrites,0);
    const fileDraft=await first("SELECT id FROM workspace_drafts WHERE subject='Synthetic accepted'");assert(fileDraft);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_attachments WHERE message_id=? AND relation_type='draft' AND state='ready'",fileDraft.id)).n,1);
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    const review=page.locator('#real-send-review');await review.waitFor();
    const reviewText=await review.innerText();for(const expected of ['recipient@external.test','copy@external.test','blind@external.test','Synthetic signature','synthetic-file.txt'])assert(reviewText.includes(expected));
    assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-typed56-review.png')});
    await review.getByRole('button',{name:'取消',exact:true}).click();await review.waitFor({state:'detached'});assert.equal(confirmCalls,0);
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();await review.waitFor();await review.getByRole('button',{name:'确认发送一次',exact:true}).click();
    const result=page.locator('#real-send-result');await result.waitFor();assert((await result.innerText()).includes('尚不代表送达'));
    assert.equal(providerCalls.length,1);assert.equal(confirmCalls,1);assert.equal(proofBeforePost,1);
    assert(providerCalls[0].to[0].includes('recipient@external.test'));assert(providerCalls[0].cc[0].includes('copy@external.test'));assert(providerCalls[0].bcc[0].includes('blind@external.test'));assert.equal(providerCalls[0].attachments[0].filename,'synthetic-file.txt');
    await result.getByRole('button',{name:'关闭',exact:true}).last().click();await result.waitFor({state:'detached'});
    editor=await compose('Synthetic unknown');await editor.getByRole('button',{name:'发送邮件',exact:true}).click();await review.waitFor();
    assert.equal(typedCreates,6);await review.getByRole('button',{name:'确认发送一次',exact:true}).click();await result.waitFor();
    assert((await result.innerText()).includes('尚无法确认发送结果'));assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.setViewportSize({width:390,height:844});
    const pending=page.getByRole('region',{name:'待核对的发送操作'});await pending.getByRole('button',{name:/查询状态/}).click();await result.waitFor();
    assert((await result.innerText()).includes('尚无法确认发送结果'));assert.equal(lookupCalls,1);assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);
    const box=await result.boundingBox();assert(box&&box.x>=0&&box.x+box.width<=390);if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-typed56-unknown-mobile.png')});
    assert.equal(typedProofsBeforeWrite,8);assert.equal(legacyCalls,0);assert.equal(legacyDraftWrites,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_messages WHERE subject='Synthetic accepted' AND folder='sent'")).n,1);
    console.log('PASS rendered schema56 explicit typed create/PATCH, no background or legacy save, lost create/PATCH ACK GET-only recovery preserves later text and other-tab unsaved input, exact Bcc/file review cancel+accepted synthetic send, unknown GET-only reload, 2 provider/0 external.');
  }else if(arg==='--reply55'||arg==='--reply56'){
    async function reply(subject){
      const back=page.getByRole('button',{name:'返回邮件列表',exact:true});
      if(await back.isVisible().catch(()=>false))await back.click();
      await page.getByText(subject,{exact:true}).first().click();
      await page.getByRole('button',{name:'回复',exact:true}).last().click();
      const choice=page.locator('#verified-reply-choice');await choice.waitFor();return choice;
    }
    const preview=page.locator('#verified-reply-preview'),recovery=page.locator('#verified-reply-recovery'),editor=page.locator('#compose-dialog');
    const malformed=await reply('Synthetic malformed source');
    await malformed.getByRole('button',{name:'引用原文',exact:true}).click();
    await malformed.getByRole('alert').getByText('无法安全核对原件或回复草稿，未发送邮件。可手动新建邮件。',{exact:true}).waitFor();
    assert.equal(await preview.count(),0);assert.equal(replyCreatePosts,0);assert.equal(providerCalls.length,0);
    await malformed.getByRole('button',{name:'关闭',exact:true}).click();
    const noParent=await reply('Synthetic source without parent');
    const nullPreviewResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/workspace/composition/v1/preview'&&r.status()===200);
    await noParent.getByRole('button',{name:'不引用原文',exact:true}).click();
    const nullCandidate=(await (await nullPreviewResponse).json()).data.draft;
    assert.equal(nullCandidate.inReplyTo,null);assert.equal(nullCandidate.references,null);
    await noParent.getByRole('alert').getByText('无法安全核对原件或回复草稿，未发送邮件。可手动新建邮件。',{exact:true}).waitFor();
    assert.equal(await preview.count(),0);assert.equal(replyCreatePosts,0);assert.equal(providerCalls.length,0);
    await noParent.getByRole('button',{name:'关闭',exact:true}).click();
    const choice=await reply('Synthetic fresh source');
    await choice.getByRole('button',{name:'引用原文',exact:true}).click();await preview.waitFor();
    const text=await preview.innerText();assert(text.includes('reply@external.test'));assert(!text.includes('author@external.test')&&!text.includes('other@external.test')&&!text.includes('team@external.test'));assert(text.includes('Original synthetic reply text.'));
    assert.equal(replyCreatePosts,0);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-single-reply-preview.png')});
    const source=(await first("SELECT id FROM email_messages WHERE message_id='<web-reply-fresh@external.test>'")).id;
    const lockName='flaremail:reply-create:'+encodeURIComponent(owner)+':'+encodeURIComponent('email:'+source);
    // An already-held same-origin lock must fail immediately, not queue a
    // second confirmation. This fixture holds the exact source lock itself.
    await page.evaluate(name=>{void navigator.locks.request(name,{mode:'exclusive'},()=>new Promise(resolve=>{window.__releaseSyntheticReplyLock=resolve;}));},lockName);
    await page.waitForFunction(()=>typeof window.__releaseSyntheticReplyLock==='function');
    await preview.getByRole('button',{name:'创建回复草稿',exact:true}).click();await preview.waitFor({state:'detached'});
    assert.equal(replyCreatePosts,0);assert.equal(providerCalls.length,0);
    await page.evaluate(()=>window.__releaseSyntheticReplyLock());
    const again=await reply('Synthetic fresh source');await again.getByRole('button',{name:'引用原文',exact:true}).click();await preview.waitFor();
    await preview.getByRole('button',{name:'创建回复草稿',exact:true}).click();await editor.waitFor();
    assert((await editor.innerText()).includes('reply@external.test'));assert(await editor.locator('#compose-from').isDisabled());
    assert.equal(replyCreatePosts,1);assert.equal(replyCreateGets,0);assert.equal(replyProofBeforePost,1);assert.equal(providerCalls.length,0);
    await editor.locator('#compose-body').fill('Synthetic response\n\n> Original synthetic reply text.');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    if(schema===56){
      const review=page.locator('#real-send-review');await review.waitFor();
      assert((await review.innerText()).includes('reply@external.test'));assert((await review.innerText()).includes('Synthetic response'));assert((await review.innerText()).includes('Synthetic signature'));
      await review.getByRole('button',{name:'确认发送一次',exact:true}).click();const sent=page.locator('#real-send-result');await sent.waitFor();
      assert((await sent.innerText()).includes('尚不代表送达'));assert.equal(providerCalls.length,1);assert.equal(confirmCalls,1);assert.equal(providerCalls[0].to.length,1);assert(providerCalls[0].to[0].includes('reply@external.test'));
      assert.equal(providerCalls[0].headers['In-Reply-To'],'<web-reply-fresh@external.test>');assert.equal(providerCalls[0].headers.References,'<web-reply-fresh@external.test>');
      assert.equal(typedPatches,1);await sent.getByRole('button',{name:'关闭',exact:true}).last().click();
    }else{
      await page.getByText('无法安全确认本次发送，未提交邮件。',{exact:true}).first().waitFor();
      assert.equal(await page.locator('#real-send-review').count(),0);assert.equal(providerCalls.length,0);assert.equal(confirmCalls,0);assert.equal(legacyCalls,0);
      const savedReply=await first(`SELECT in_reply_to, "references" AS refs FROM workspace_drafts WHERE subject='Re: Synthetic fresh source'`);
      assert.deepEqual(savedReply,{in_reply_to:'<web-reply-fresh@external.test>',refs:'<web-reply-fresh@external.test>'});
      assert((await editor.locator('#compose-body').inputValue()).includes('Synthetic response'));
    }
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    await page.setViewportSize({width:390,height:844});
    const old=await reply('Synthetic historical source');assert((await old.innerText()).includes('旧邮件需要核验'));
    await old.getByRole('button',{name:'不引用原文',exact:true}).click();await preview.waitFor();
    assert((await preview.innerText()).includes('reply@external.test'));
    const replyBox=await preview.boundingBox();assert(replyBox&&replyBox.x>=0&&replyBox.x+replyBox.width<=390);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-single-reply-mobile.png')});
    loseReplyAck=true;await preview.getByRole('button',{name:'创建回复草稿',exact:true}).click();await recovery.waitFor();
    assert.equal(replyCreatePosts,2);assert.equal(replyProofBeforePost,2);assert.equal(providerCalls.length,schema===56?1:0);
    const replyProof=()=>page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:reply-create:v1:')).map(k=>JSON.parse(localStorage.getItem(k)))[0]);
    if(schema===56){
      const proof=await replyProof();assert.equal(proof.version,2);assert.equal(proof.issuedSchema,56);
      const durable=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',proof.operationId);assert.equal(durable.kind,'reply');
      // Disposable fixture only: simulate transient receipt expiry after a
      // genuine create committed and its response was lost.
      await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',proof.operationId);
    }
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    const back=page.getByRole('button',{name:'返回邮件列表',exact:true});if(await back.isVisible().catch(()=>false))await back.click();
    const pending=page.getByRole('region',{name:'待核对的发送操作'});
    await pending.getByRole('button',{name:/查询草稿/}).click();await editor.waitFor();
    assert.equal(replyCreateGets,schema===56?0:1);assert.equal(durableLookups,schema===56?1:0);assert.equal(replyCreatePosts,2);assert.equal(providerCalls.length,schema===56?1:0);
    await page.getByText(schema===56?'回复草稿已找回，发送前会重新核对当前草稿与收件人。':'已找回原草稿。当前会话没有原件核对证据，暂不能直接真实发送。',{exact:true}).first().waitFor();
    await editor.locator('#compose-body').fill('Recovered reply review test');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    const reopenedReview=page.locator('#real-send-review');
    if(schema===56){
      await reopenedReview.waitFor();assert((await reopenedReview.innerText()).includes('reply@external.test'));
      await reopenedReview.getByRole('button',{name:'取消',exact:true}).click();await reopenedReview.waitFor({state:'detached'});
    }else await page.getByText(/仅发送已核对的新建/).first().waitFor();
    assert.equal(confirmCalls,schema===56?1:0);assert.equal(legacyCalls,0);assert.equal(legacyDraftWrites,0);assert.equal(providerCalls.length,schema===56?1:0);
    // No ephemeral original creation grant survives ordinary Drafts reopen.
    await page.reload();await page.setViewportSize({width:1280,height:900});
    await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();
    await page.getByText('Re: Synthetic historical source',{exact:true}).first().click();
    const continueDraft=page.getByRole('button',{name:'继续编辑草稿',exact:true});
    await editor.or(continueDraft).first().waitFor();
    if(await continueDraft.isVisible().catch(()=>false))await continueDraft.click();
    await editor.waitFor();
    await editor.getByRole('button',{name:'移除收件人 reply@external.test',exact:true}).waitFor();
    await editor.locator('#compose-body').fill('Explicit ordinary reopened reply');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    if(schema===56){
      await reopenedReview.waitFor();assert((await reopenedReview.innerText()).includes('Explicit ordinary reopened reply'));
      await reopenedReview.getByRole('button',{name:'确认发送一次',exact:true}).click();const sent=page.locator('#real-send-result');await sent.waitFor();
      assert((await sent.innerText()).includes('尚不代表送达'));assert.equal(providerCalls.length,2);assert.equal(confirmCalls,2);
      assert.equal(providerCalls[1].headers['In-Reply-To'],'<web-reply-old@external.test>');assert.equal(providerCalls[1].headers.References,'<web-reply-old@external.test>');assert.equal(providerCalls[1].to.length,1);assert(providerCalls[1].to[0].includes('reply@external.test'));
    }else{
      await page.getByText(/仅发送已核对的新建/).first().waitFor();assert.equal(await reopenedReview.count(),0);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);
    }
    assert.equal(legacyCalls,0);assert.equal(legacyDraftWrites,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_drafts WHERE subject='Re: Synthetic historical source'")).n,schema===56?0:1);
    if(schema===56){
      const sent=page.locator('#real-send-result');await sent.getByRole('button',{name:'关闭',exact:true}).last().click();await sent.waitFor({state:'detached'});
      await page.getByRole('button',{name:/^收件箱(?: |$)/}).first().click();
      const inactiveChoice=await reply('Synthetic fresh source');await inactiveChoice.getByRole('button',{name:'不引用原文',exact:true}).click();await preview.waitFor();
      await preview.getByRole('button',{name:'创建回复草稿',exact:true}).click();await recovery.waitFor();
      const proof=await replyProof(),tomb=await first('SELECT draft_id,kind FROM workspace_draft_lineage WHERE operation_id=?',proof.operationId);assert.equal(tomb.kind,'reply');
      await run('DELETE FROM workspace_draft_create_operations WHERE operation_id=?',proof.operationId);
      await run('DELETE FROM workspace_drafts WHERE id=?',tomb.draft_id);
      await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
      const result=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/workspace/composition/v2/create/operation'&&r.status()===200);
      await page.getByRole('region',{name:'待核对的发送操作'}).getByRole('button',{name:/查询草稿/}).click();
      const inactive=(await (await result).json()).data;assert.equal(inactive.kind,'reply');assert.equal(inactive.draftAvailability,'not-active');
      const acknowledge=page.getByRole('button',{name:'已了解',exact:true});await acknowledge.waitFor();
      assert.equal(await editor.count(),0);assert(await replyProof());assert.equal(replyCreatePosts,3);assert.equal(replyProofBeforePost,3);assert.equal(replyCreateGets,0);assert.equal(durableLookups,2);
      await acknowledge.click();await page.waitForFunction(()=>!Object.keys(localStorage).some(k=>k.startsWith('flaremail:reply-create:v1:')));
      assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts WHERE id=?',tomb.draft_id)).n,0);
      assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);assert.equal(legacyCalls,0);assert.equal(legacyDraftWrites,0);
    }
    console.log('PASS actual Workerd'+schema+' single reply marker + historical, malformed/missing parent refused, source lock and proof-before-create, exact Reply-To and RFC parent, '+(schema===56?'lost ACK durable active/inactive after transient expiry, same-editor and ordinary reopened reply fresh server lineage + 2 accepted synthetic provider calls':'old proof original transient GET-only, new V2 denied, reopened source closed')+', 0 legacy/external.');
  }else if(schema===52){
    // A previously staged real-v2 proof remains authoritative for client
    // recovery after a schema rollback. Inject a valid synthetic local proof
    // without a storage event, reproducing the stale other-tab UI list.
    const guarded=await compose('Legacy guarded');
    let guardedId;
    for(let i=0;i<30&&!guardedId;i++){guardedId=(await first("SELECT id FROM workspace_drafts WHERE subject='Legacy guarded'"))?.id;if(!guardedId)await page.waitForTimeout(150);}
    assert(guardedId,'autosaved synthetic identifier unavailable');
    const prior={version:2,ownerUserId:owner,draftId:guardedId,operationId:'real-v1.12345678-1234-4abc-8abc-123456789abc',requestSha256:'a'.repeat(64),previewSha256:'b'.repeat(64)};
    await page.evaluate(p=>localStorage.setItem('flaremail:real-send:v2:'+encodeURIComponent(p.ownerUserId)+':'+encodeURIComponent(p.draftId)+':'+p.operationId,JSON.stringify(p)),prior);
    await guarded.getByRole('button',{name:'发送邮件',exact:true}).click();
    const recovery=page.getByRole('dialog',{name:'发送结果',exact:true});await recovery.waitFor();
    assert((await recovery.innerText()).includes('尚无法确认发送结果'));
    assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);
    await recovery.getByRole('button',{name:'关闭',exact:true}).last().click();
    await guarded.getByRole('button',{name:'关闭',exact:true}).last().click();await guarded.waitFor({state:'detached'});
    assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts WHERE id=?',guardedId)).n,1);
    const typedGuard=await compose('Legacy typed guarded');
    let typedRow;for(let i=0;i<30&&!typedRow;i++){typedRow=await first("SELECT id,updated_at,attachment_revision FROM workspace_drafts WHERE subject='Legacy typed guarded'");if(!typedRow)await page.waitForTimeout(150);}
    assert(typedRow);
    const pendingTyped={version:1,kind:'patch',ownerUserId:owner,issuedSchema:56,draftId:typedRow.id,addressId,domainId,operationId:Math.floor(Date.now()/1000)+'.12345678-1234-4abc-8abc-123456789abc',requestSha256:'c'.repeat(64),expectedDraftSha256:'d'.repeat(64),attachmentRevision:typedRow.attachment_revision,previousUpdatedAt:typedRow.updated_at};
    await page.evaluate(p=>localStorage.setItem('flaremail:typed-draft:v1:'+encodeURIComponent(p.ownerUserId)+':'+encodeURIComponent(p.draftId)+':'+p.operationId,JSON.stringify(p)),pendingTyped);
    await typedGuard.getByRole('button',{name:'发送邮件',exact:true}).click();
    await typedGuard.getByRole('button',{name:'查询保存结果',exact:true}).waitFor();
    assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);
    await typedGuard.getByRole('button',{name:'关闭',exact:true}).last().click();
    await page.getByRole('button',{name:'关闭而不再保存',exact:true}).click();await typedGuard.waitFor({state:'detached'});
    assert.equal((await first('SELECT count(*) AS n FROM workspace_drafts WHERE id=?',typedRow.id)).n,1);
    const editor=await compose('Legacy synthetic');await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await editor.waitFor({state:'detached'});
    assert.equal(legacyCalls,1);assert.equal(confirmCalls,0);assert.equal(lookupCalls,0);assert.equal(providerCalls.length,0);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_messages WHERE subject='Legacy synthetic' AND folder='sent'")).n,1);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:real-send:v2:')).length),1);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors,[]);
    console.log('PASS actual rendered schema52 explicit legacy compose: real/typed prior proofs block despite stale UI, unrelated one local demo send, no V2 or external egress.');
  }else if(schema===54){
    const editor=await compose('Closed synthetic');await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await page.getByText('无法安全确认本次发送，未提交邮件。',{exact:true}).first().waitFor();
    assert.equal(await editor.locator('#compose-subject').inputValue(),'Closed synthetic');
    assert.equal(await page.getByRole('dialog',{name:'确认发送',exact:true}).count(),0);
    assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);assert.equal(lookupCalls,0);assert.equal(providerCalls.length,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual rendered schema54 closed capability: preserves visible draft, no old fallback/confirm/provider or egress.');
  }else{
    // Stage B closes new submission on schema55, including valid provider
    // configuration. Preserve real rendered controls and saved attachments; no
    // old positive review/confirm path remains meaningful on this version.
    const editor=await compose('Synthetic closed55');
    await editor.getByRole('button',{name:'添加抄送',exact:true}).click();
    await editor.locator('#compose-cc').fill('copy@external.test');await editor.locator('#compose-cc').press('Enter');
    await editor.getByRole('button',{name:'添加密送',exact:true}).click();
    await editor.locator('#compose-bcc').fill('blind@external.test');await editor.locator('#compose-bcc').press('Enter');
    await editor.getByLabel('选择附件').setInputFiles({name:'synthetic-file.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic payload')});
    await page.waitForFunction(()=>!document.querySelector('.compose-send')?.disabled);
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await page.getByText('无法安全确认本次发送，未提交邮件。',{exact:true}).first().waitFor();
    assert.equal(await page.locator('#real-send-review').count(),0);
    assert.equal(await editor.locator('#compose-subject').inputValue(),'Synthetic closed55');
    assert((await editor.innerText()).includes('copy@external.test'));assert((await editor.innerText()).includes('blind@external.test'));
    assert.equal(await editor.locator('.compose-attachment-name').first().inputValue(),'synthetic-file.txt');
    assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_intents')).n,0);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_messages')).n,0);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-closed55-desktop.png')});
    const draft=await first("SELECT id FROM workspace_drafts WHERE subject='Synthetic closed55'");assert(draft);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_attachments WHERE message_id=? AND relation_type='draft' AND state='ready'",draft.id)).n,1);
    // Separately seed one exact historic unknown reservation from BEFORE this
    // source upgrade. Its scoped receipt remains available, never authority to
    // resend. This is synthetic D1 state only, not a provider operation.
    const prior={version:2,ownerUserId:owner,draftId:draft.id,operationId:'real-v1.12345678-1234-4abc-8abc-123456789abc',
      requestSha256:'a'.repeat(64),previewSha256:'b'.repeat(64)};
    await run(`INSERT INTO workspace_real_send_intents(operation_id,draft_id,owner_user_id,request_sha256,preview_sha256,payload_sha256,
      source_revision,identity_revision,executor_sha256,object_pins_sha256,outcome,reserved_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'unknown',?)`,prior.operationId,draft.id,owner,prior.requestSha256,prior.previewSha256,
      ...Array(5).fill('c'.repeat(64)),new Date().toISOString());
    await page.evaluate(p=>localStorage.setItem('flaremail:real-send:v2:'+encodeURIComponent(p.ownerUserId)+':'+encodeURIComponent(p.draftId)+':'+p.operationId,JSON.stringify(p)),prior);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();await page.setViewportSize({width:390,height:844});
    const pending=page.getByRole('region',{name:'待核对的发送操作'});await pending.waitFor();
    await pending.getByRole('button',{name:/查询状态/}).click();
    const result=page.getByRole('dialog',{name:'发送结果',exact:true});await result.waitFor();
    assert((await result.innerText()).includes('尚无法确认发送结果'));
    assert.equal(lookupCalls,1);assert.equal(confirmCalls,0);assert.equal(providerCalls.length,0);assert.equal(legacyCalls,0);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_intents')).n,1);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_delivery_attempts')).n,0);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_messages')).n,0);
    const box=await result.boundingBox();assert(box&&box.x>=0&&box.x+box.width<=390);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-historical55-mobile.png')});
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS rendered schema55 new send closed, explicit CC/Bcc and uploaded file retained, exact old unknown receipt GET-only, 0 confirm/legacy/provider/external.');

  }
}finally{await browser?.close();await mf.dispose();}
