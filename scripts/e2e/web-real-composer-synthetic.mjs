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
const arg=process.argv[2]??'';assert(process.argv.length<=3&&['','--legacy52','--closed54'].includes(arg),'fixed local fixtures only');
const schema=arg==='--legacy52'?52:arg==='--closed54'?54:55;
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
  host:'127.0.0.1',port:0,telemetry:{enabled:false},compatibilityDate:local.compatibilityDate,compatibilityFlags:local.compatibilityFlags,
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
  browser=await chromium.launch({headless:true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{})});
  const context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900},serviceWorkers:'block'});
  let legacyCalls=0, confirmCalls=0, lookupCalls=0, browserUnexpected=0;
  let proofBeforePost=0;
  await context.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==endpoint.origin){browserUnexpected++;return route.abort();}
    if(u.pathname==='/api/send'&&req.method()==='POST')legacyCalls++;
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
  if(schema===52){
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
