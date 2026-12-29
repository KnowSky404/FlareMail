/** Real built Web UI + isolated Workerd/D1/R2. Never forwards any external request. */
import assert from 'node:assert/strict';
import { randomBytes, scryptSync, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, extname } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const root=fileURLToPath(new URL('../..',import.meta.url));
const dir=resolve(root,'worker/.cloudflare/output/v1/workers/default');
const arg=process.argv[2]??'';assert(process.argv.length<=3&&['','--legacy52','--closed54','--reply55','--typed55','--typed56'].includes(arg),'fixed local fixtures only');
const schema=arg==='--legacy52'?52:arg==='--closed54'?54:arg==='--typed56'?56:55;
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
    return Response.json({id:'12345678-1234-4abc-8abc-123456789abc'});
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
  if(arg==='--reply55'){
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
  let legacyCalls=0, confirmCalls=0, lookupCalls=0, browserUnexpected=0;
  let proofBeforePost=0,replyCreatePosts=0,replyCreateGets=0,replyProofBeforePost=0,loseReplyAck=false;
  let typedCreates=0,typedPatches=0,typedLookups=0,typedProofsBeforeWrite=0,durableLookups=0,typedClassifies=0;
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==endpoint.origin){browserUnexpected++;return route.abort();}
    if(u.pathname==='/api/send'&&req.method()==='POST')legacyCalls++;
    if(arg==='--typed55'||arg==='--typed56'){
      if(u.pathname==='/api/workspace/drafts'&&req.method()==='POST')legacyCalls++;
      const create=u.pathname==='/api/workspace/composition/v1/create'&&req.method()==='POST';
      const patch=u.pathname==='/api/workspace/composition/v1'&&req.method()==='PATCH';
      if(create||patch){
        const raw=req.postData(),command=JSON.parse(raw),saved=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:typed-draft:v1:')).map(k=>JSON.parse(localStorage.getItem(k))));
        const proof=saved.find(p=>p.operationId===command.operationId);assert(proof);assert.equal(proof.requestSha256,createHash('sha256').update(raw).digest('hex'));
        assert.deepEqual(Object.keys(proof).sort(),['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'].sort());
        typedProofsBeforeWrite++;
        if(create){
          typedCreates++;
          if(arg==='--typed56'&&typedCreates>1){const actual=await route.fetch({maxRedirects:0});assert.equal(actual.status(),200);return route.abort('failed');}
        }else{
          typedPatches++;
          if(typedPatches===1){assert(!Object.hasOwn(command.patch,'bcc'));const committed=await route.fetch({maxRedirects:0});assert.equal(committed.status(),200);return route.abort('failed');}
          assert.deepEqual(command.patch.bcc,[]);
        }
      }
      if(req.method()==='GET'&&u.pathname==='/api/workspace/composition/v1'&&u.searchParams.get('entityKind')==='draft')typedLookups++;
      if(req.method()==='GET'&&u.pathname==='/api/workspace/composition/v2/create/operation')durableLookups++;
      if(req.method()==='POST'&&u.pathname==='/api/workspace/composition/v2/draft-lineage')typedClassifies++;
    }
    if(u.pathname==='/api/workspace/composition/v1/create/from-source'&&req.method()==='POST'){
      replyCreatePosts++;
      const body=req.postData(),command=JSON.parse(body),stored=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:reply-create:v1:')).map(k=>JSON.parse(localStorage.getItem(k))));
      const p=stored.find(v=>v.operationId===command.operationId);assert(p);assert.equal(p.requestSha256,createHash('sha256').update(body).digest('hex'));
      assert.deepEqual(Object.keys(p).sort(),['version','ownerUserId','sourceId','addressId','domainId','operationId','requestSha256','expectedDraftSha256'].sort());replyProofBeforePost++;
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
  async function compose(subject){
    await page.getByRole('button',{name:'写邮件',exact:true}).first().click();
    const editor=page.getByRole('dialog',{name:'新邮件'});
    const to=editor.locator('#compose-to');await to.fill('recipient@external.test');await to.press('Enter');
    await editor.getByRole('button',{name:'移除收件人 recipient@external.test'}).waitFor();
    await editor.locator('#compose-subject').fill(subject);
    await editor.locator('#compose-body').fill('Synthetic body');
    return editor;
  }
  if(arg==='--typed55'||arg==='--typed56'){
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
    assert.equal(legacyCalls,0);assert.equal(providerCalls.length,0);assert.equal(confirmCalls,0);assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS typed Web core actual Workerd'+schema+' browser: owner lock, explicit typed create, unchanged no write, 600k R2 PATCH Bcc omitted, lost ACK reload exact GET, explicit Bcc clear'+(schema===56?', classified manual and durable active/inactive create after transient receipt removal':'')+', 0 legacy/provider/external.');
  }else if(arg==='--reply55'){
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
    const review=page.locator('#real-send-review');await review.waitFor();
    assert((await review.innerText()).includes('reply@external.test'));assert((await review.innerText()).includes('Synthetic response'));assert((await review.innerText()).includes('Synthetic signature'));
    await review.getByRole('button',{name:'确认发送一次',exact:true}).click();
    const sent=page.locator('#real-send-result');await sent.waitFor();assert((await sent.innerText()).includes('尚不代表送达'));
    assert.equal(providerCalls.length,1);assert.equal(confirmCalls,1);assert.equal(providerCalls[0].to.length,1);assert(providerCalls[0].to[0].includes('reply@external.test'));
    assert.equal(providerCalls[0].headers['In-Reply-To'],'<web-reply-fresh@external.test>');assert.equal(providerCalls[0].headers.References,'<web-reply-fresh@external.test>');
    await sent.getByRole('button',{name:'关闭',exact:true}).last().click();
    await page.setViewportSize({width:390,height:844});
    const old=await reply('Synthetic historical source');assert((await old.innerText()).includes('旧邮件需要核验'));
    await old.getByRole('button',{name:'不引用原文',exact:true}).click();await preview.waitFor();
    assert((await preview.innerText()).includes('reply@external.test'));
    const replyBox=await preview.boundingBox();assert(replyBox&&replyBox.x>=0&&replyBox.x+replyBox.width<=390);
    if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-single-reply-mobile.png')});
    loseReplyAck=true;await preview.getByRole('button',{name:'创建回复草稿',exact:true}).click();await recovery.waitFor();
    assert.equal(replyCreatePosts,2);assert.equal(replyProofBeforePost,2);assert.equal(providerCalls.length,1);
    await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    const back=page.getByRole('button',{name:'返回邮件列表',exact:true});if(await back.isVisible().catch(()=>false))await back.click();
    const pending=page.getByRole('region',{name:'待核对的发送操作'});
    await pending.getByRole('button',{name:/查询草稿/}).click();await editor.waitFor();
    assert.equal(replyCreateGets,1);assert.equal(replyCreatePosts,2);assert.equal(providerCalls.length,1);
    await page.getByText('已找回原草稿。当前会话没有原件核对证据，暂不能直接真实发送。',{exact:true}).first().waitFor();
    await editor.locator('#compose-body').fill('Unverified recovered reply test');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await page.getByText(/当前仅支持已核对的纯文本手动草稿/).first().waitFor();
    assert.equal(confirmCalls,1);assert.equal(legacyCalls,0);assert.equal(providerCalls.length,1);
    // Reload closes the recovered unverified editor. Open that exact saved
    // draft through the ordinary Drafts entry; no local authority can survive.
    await page.reload();await page.setViewportSize({width:1280,height:900});
    await page.getByRole('main',{name:'邮件工作区'}).waitFor();
    await page.getByRole('button',{name:/^草稿箱(?: |$)/}).first().click();
    await page.getByText('Re: Synthetic historical source',{exact:true}).first().click();
    const continueDraft=page.getByRole('button',{name:'继续编辑草稿',exact:true});
    await editor.or(continueDraft).first().waitFor();
    if(await continueDraft.isVisible().catch(()=>false))await continueDraft.click();
    await editor.waitFor();
    await editor.getByRole('button',{name:'移除收件人 reply@external.test',exact:true}).waitFor();
    await editor.locator('#compose-body').fill('Explicit ordinary reopened draft attempt');
    await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await page.getByText(/当前仅支持已核对的纯文本手动草稿/).first().waitFor();
    assert.equal(await page.locator('#real-send-review').count(),0);
    assert.equal(confirmCalls,1);assert.equal(legacyCalls,0);assert.equal(providerCalls.length,1);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_drafts WHERE subject='Re: Synthetic historical source'")).n,1);
    console.log('PASS actual Workerd55 single reply marker + historical, malformed and missing RFC parent refused, reopened recovered draft blocked, competing source lock denied, exact Reply-To and RFC parent, draft create proof before POST, lost ACK reload GET-only no new authority, one synthetic V2 send, 0 external.');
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
    const editor=await compose('Legacy synthetic');await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await editor.waitFor({state:'detached'});
    assert.equal(legacyCalls,1);assert.equal(confirmCalls,0);assert.equal(lookupCalls,0);assert.equal(providerCalls.length,0);
    assert.equal((await first("SELECT count(*) AS n FROM workspace_messages WHERE subject='Legacy synthetic' AND folder='sent'")).n,1);
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:real-send:v2:')).length),1);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors,[]);
    console.log('PASS actual rendered schema52 explicit legacy compose: same prior proof blocked despite stale UI, unrelated one local demo send, no V2 or external egress.');
  }else if(schema===54){
    const editor=await compose('Closed synthetic');await editor.getByRole('button',{name:'发送邮件',exact:true}).click();
    await page.getByText('无法安全确认本次发送，未提交邮件。',{exact:true}).first().waitFor();
    assert.equal(await editor.locator('#compose-subject').inputValue(),'Closed synthetic');
    assert.equal(await page.getByRole('dialog',{name:'确认发送',exact:true}).count(),0);
    assert.equal(legacyCalls,0);assert.equal(confirmCalls,0);assert.equal(lookupCalls,0);assert.equal(providerCalls.length,0);
    assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
    console.log('PASS actual rendered schema54 closed capability: preserves visible draft, no old fallback/confirm/provider or egress.');
  }else{
  const editor=await compose('Synthetic accepted');
  await editor.getByRole('button',{name:'添加抄送',exact:true}).click();
  await editor.locator('#compose-cc').fill('copy@external.test');await editor.locator('#compose-cc').press('Enter');
  await editor.getByRole('button',{name:'添加密送',exact:true}).click();
  await editor.locator('#compose-bcc').fill('blind@external.test');await editor.locator('#compose-bcc').press('Enter');
  await editor.getByLabel('选择附件').setInputFiles({name:'synthetic-file.txt',mimeType:'text/plain',buffer:Buffer.from('synthetic payload')});
  const sendButton=editor.getByRole('button',{name:'发送邮件',exact:true});
  await page.waitForFunction(()=>!document.querySelector('.compose-send')?.disabled);
  await sendButton.click();
  const review=page.getByRole('dialog',{name:'确认发送',exact:true});
  await review.waitFor();
  assert((await review.innerText()).includes('recipient@external.test'));
  assert((await review.innerText()).includes('Synthetic signature'));
  for(const v of ['copy@external.test','blind@external.test','synthetic-file.txt'])assert((await review.innerText()).includes(v));
  assert.equal(providerCalls.length,0);assert.equal(confirmCalls,0);
  if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-review-desktop.png')});
  await review.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await review.count(),0);assert.equal(await editor.locator('#compose-subject').inputValue(),'Synthetic accepted');
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:real-send:v2:')).length),0);
  await editor.getByRole('button',{name:'发送邮件',exact:true}).click();await review.waitFor();
  await review.getByRole('button',{name:'确认发送一次',exact:true}).click();
  const result=page.getByRole('dialog',{name:'发送结果',exact:true});
  await result.waitFor();
  if(!(await result.innerText()).includes('尚不代表送达')){console.log('SYNTHETIC diagnostic', {providerCalls:providerCalls.length,intents:(await db.prepare('SELECT claimed_at IS NOT NULL AS claimed,handoff_at IS NOT NULL AS handoff FROM workspace_real_send_intents').all()).results,drafts:(await first('SELECT count(*) AS n FROM workspace_drafts')).n,attempts:(await first('SELECT count(*) AS n FROM workspace_delivery_attempts')).n,results:(await first('SELECT count(*) AS n FROM workspace_real_send_results')).n});}
  assert((await result.innerText()).includes('尚不代表送达'));
  assert.equal(providerCalls.length,1);assert.equal(confirmCalls,1);
  assert.equal(providerCalls[0].subject,'Synthetic accepted');
  assert(providerCalls[0].text.includes('Synthetic signature'));
  assert(providerCalls[0].cc.includes('copy@external.test'));assert(providerCalls[0].bcc.includes('blind@external.test'));
  assert.equal(providerCalls[0].attachments[0].filename,'synthetic-file.txt');
  assert.equal(Buffer.from(providerCalls[0].attachments[0].content,'base64').toString(),'synthetic payload');
  await result.getByRole('button',{name:'关闭',exact:true}).last().click();
  const unknownEditor=await compose('Synthetic unknown');
  try{await unknownEditor.getByRole('button',{name:'发送邮件',exact:true}).click();}catch(error){console.log('Synthetic disabled editor:',await unknownEditor.innerText().catch(()=>''));if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-disabled-debug.png')});throw error;}await review.waitFor();
  await page.setViewportSize({width:390,height:844});
  await review.waitFor();await page.waitForTimeout(100);
  const box=await review.boundingBox();assert(box&&box.x>=0&&box.x+box.width<=390&&box.y>=0&&box.y+box.height<=844);
  if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-review-mobile.png')});
  await review.getByRole('button',{name:'确认发送一次',exact:true}).click();await result.waitFor();
  assert((await result.innerText()).includes('尚无法确认发送结果'));
  assert.equal(providerCalls.length,2);assert.equal(confirmCalls,2);
  await result.getByRole('button',{name:'查询状态',exact:true}).click();
  await page.waitForTimeout(500);assert.equal(lookupCalls,1);assert.equal(confirmCalls,2);
  await result.getByRole('button',{name:'关闭',exact:true}).last().click();
  await page.reload();await page.getByRole('main',{name:'邮件工作区'}).waitFor();
  const pending=page.getByRole('region',{name:'待核对的发送操作'});
  await pending.waitFor();await pending.getByRole('button',{name:/查询状态/}).click();await result.waitFor();
  assert((await result.innerText()).includes('尚无法确认发送结果'));
  assert.equal(lookupCalls,2);assert.equal(confirmCalls,2);assert.equal(providerCalls.length,2);
  if(saveEvidence)await page.screenshot({path:resolve(saveEvidence,'web-send-unknown-mobile.png')});
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('flaremail:real-send:v2:')).length),1);
  assert.equal(proofBeforePost,2);assert.equal(legacyCalls,0); assert.equal(unexpectedEgress,0);assert.equal(browserUnexpected,0);assert.deepEqual(errors,[]);
  if(consoleErrors.length)console.log('Synthetic browser console diagnostics:',consoleErrors);
  assert.deepEqual(consoleErrors,[]);
  console.log('PASS real rendered desktop/mobile review, explicit CC/Bcc, actual file upload, cancellation, proof-before-POST, accepted not delivered, unknown, reload GET-only; 2 synthetic provider calls, 2 POST, 2 GET, 0 legacy/external egress or page errors.');
  }
}finally{await browser?.close();await mf.dispose();}
