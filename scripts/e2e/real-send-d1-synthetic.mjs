/** Real built Worker + isolated Workerd/D1/R2: D1 depth and one-shot send. Never forwards external requests. */
import assert from 'node:assert/strict';
import { randomBytes, scryptSync, randomUUID, createHash, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';

const root=fileURLToPath(new URL('../..',import.meta.url));
const dir=resolve(root,'worker/.cloudflare/output/v1/workers/default');
assert.equal(process.argv.length,2,'fixed local fixture only');
const local=JSON.parse(await readFile(resolve(root,'cloudflare.local.json'),'utf8'));
assert.equal(local.vars.APP_ENV,'development');
const plugin=createRequire(await realpath(resolve(root,'node_modules/@cloudflare/vite-plugin/dist/index.mjs')));
const {Miniflare,convertV4MiniflareOptions}=await import(pathToFileURL(plugin.resolve('miniflare')));
const git=(...args)=>{const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'});assert.equal(r.status,0,'Git provenance failed; use exact fresh build');return r.stdout.trim();};
git('diff','--quiet','HEAD','--','src','worker','migrations','schema.sql','bun.lock','package.json','cloudflare.config.ts','cloudflare.local.json','vite.config.ts','scripts/cloudflare.ts','scripts/cloudflare-target.ts');
const source=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}');
const modules=['index.js',...(await readdir(resolve(dir,'bundle/assets'),{recursive:true})).filter(s=>s.endsWith('.js')).map(s=>'assets/'+s).sort()];
const bundleHash=createHash('sha256');
for(const path of modules){const bytes=await readFile(resolve(dir,'bundle',path));bundleHash.update(path+'\0'+bytes.length+'\0').update(bytes);}
console.log('SOURCE',source,'tree='+tree,'bundle-js-sha256='+bundleHash.digest('hex'));
const owner='synthetic-owner', addressId='synthetic-address',domainId='synthetic-domain';
const webhookKey=randomBytes(32);
let providerCalls=[],unexpectedEgress=0;
const config=convertV4MiniflareOptions({
  host:'127.0.0.1',port:0,telemetry:{enabled:false},compatibilityDate:local.compatibilityDate,compatibilityFlags:local.compatibilityFlags,
  modules:modules.map(s=>({type:'ESModule',path:resolve(dir,'bundle',s)})),modulesRoot:resolve(dir,'bundle'),name:'flaremail',
  serviceBindings:{ASSETS:()=>new Response(null,{status:404})},
  // No actual credentials; all fetches go to the fixture callback below.
  // APP_ENV preview exercises the exact deployed handler, not a test-only route.
  bindings:{APP_ENV:'preview',AUTH_MODE:'local',ALLOW_FAKE_SERVICES:'false',
    AUTO_REPLY_ENABLED:'false',INBOUND_NOTIFICATION_ENABLED:'false',TELEGRAM_ENABLED:'false',
    REAL_V2_ENABLED:'true',REAL_V2_PROVIDER:'resend',REAL_V2_OWNER_USER_ID:owner,REAL_V2_RESEND_API_KEY:'re_SYNTHETIC_INVALID_ONLY_NOT_A_REAL_KEY',
    REAL_V2_WEBHOOK_ENABLED:'true',REAL_V2_RESEND_WEBHOOK_SECRET:'whsec_'+webhookKey.toString('base64')},
  d1Databases:{DB:'web-real-composer-synthetic'},r2Buckets:{BUCKET:'web-real-composer-synthetic'},kvNamespaces:{OAUTH_KV:'web-real-composer-synthetic'},
  outboundService:async request=>{
    if(request.url!=='https://api.resend.com/emails'||request.method!=='POST'){
      unexpectedEgress++;return new Response(null,{status:503});
    }
    assert.equal(request.headers.get('authorization'),'Bearer re_SYNTHETIC_INVALID_ONLY_NOT_A_REAL_KEY');
    const body=await request.json();providerCalls.push(body);
    if(body.subject==='Synthetic unknown')return new Response(null,{status:503});
    if(body.subject==='Synthetic redirect')return new Response(null,{status:307,headers:{location:'https://redirect.invalid/never'}});
    return Response.json({id:'12345678-1234-4abc-8abc-123456789abc'});
  }
});
assert.equal(config.workers.length,1);
assert.equal(config.workers[0].dev.outboundService.type,'fetcher');
assert.equal(typeof config.workers[0].dev.outboundService.handler,'function');
const mf=new Miniflare(config);
try{
  const endpoint=await mf.ready;assert.equal(endpoint.hostname,'127.0.0.1');
  const db=await mf.getD1Database('DB'), first=(sql,...args)=>db.prepare(sql).bind(...args).first(),run=(sql,...args)=>db.prepare(sql).bind(...args).run();
  const migrationFiles=(await readdir(resolve(root,'migrations'))).filter(f=>/^\d+.*\.sql$/u.test(f)&&Number(f.slice(0,4))<=55).sort();
  const parser='import json,sqlite3,sys\nfor p in sys.argv[1:]:\n s="";a=[]\n for l in open(p,encoding="utf-8"):\n  s+=l\n  if sqlite3.complete_statement(s):\n   a.append(s.strip());s=""\n if s.strip() and any(x.strip() and not x.lstrip().startswith("--") for x in s.splitlines()): raise ValueError("unfinished SQL")\n print(json.dumps(a))';
  const parsed=spawnSync('python3',['-c',parser,...migrationFiles.map(f=>resolve(root,'migrations',f))],{encoding:'utf8',maxBuffer:8*1024*1024});
  assert.equal(parsed.status,0);
  for(const line of parsed.stdout.trim().split('\n')){const statements=JSON.parse(line);if(statements.length)await db.batch(statements.map(s=>db.prepare(s)));}
  assert.equal((await first("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")).schema_version,55);
  const pass=randomBytes(24).toString('base64url'),salt=randomBytes(16);
  const hash=`scrypt-v1$65536$8$2$${salt.toString('base64url')}$${scryptSync(pass,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024}).toString('base64url')}`;
  await run("INSERT INTO workspace_users(id,name,role,email,forwarding_enabled) VALUES(?,'Synthetic owner','Owner','owner@native.test',0)",owner);
  await run('INSERT INTO workspace_owner VALUES(1,?)',owner);
  await run("INSERT INTO workspace_auth_credentials VALUES(?,'syntheticowner',?,?)",owner,hash,new Date().toISOString());
  await run("INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name,enabled,resend_status,resend_sending_status,resend_checked_at) VALUES(?,?,'native.test','synthetic-zone','flaremail',1,'verified','enabled',?)",domainId,owner,new Date().toISOString());
  await run("INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,signature,receive_enabled,send_enabled,lifecycle_status,routing_state,routing_owner,is_default_sender) VALUES(?,?,?,'owner@native.test','owner','Synthetic owner','Synthetic signature',1,1,'active','active','flaremail',1)",addressId,owner,domainId);

  let cookie='';
  const sha=b=>createHash('sha256').update(b).digest('hex');
  const v1='/api/workspace/composition/v1',v2='/api/workspace/composition/v2/send';
  async function http(path,{method='GET',body,headers={},status=200,auth=true,sendOrigin=true}={}){
    const url=new URL(path,endpoint);assert.equal(url.origin,endpoint.origin);
    const response=await fetch(url,{method,redirect:'error',headers:{...(auth&&cookie?{cookie}:{}),...(sendOrigin&&method!=='GET'?{origin:endpoint.origin}:{}),...(body?{'content-type':'application/json'}:{}),...headers},body});
    if(response.status!==status){const problem=await response.json().catch(()=>null);throw Error(method+' '+url.pathname+' expected '+status+' got '+response.status+' '+(problem?.error?.code??''));}
    return response;
  }
  const post=(path,body,status=200)=>http(path,{method:'POST',body:JSON.stringify(body),status});
  const data=async(path,body,status=200)=>(await(await post(path,body,status)).json()).data;
  const login=await post('/api/workspace/session',{username:'syntheticowner',password:pass,remember:false});
  cookie=login.headers.getSetCookie().find(c=>/session=/u.test(c))?.split(';')[0]??'';assert(cookie);
  assert.deepEqual((await(await http(v2+'/preflight')).json()).data,{version:2,action:'real-send',simulation:false,available:true});
  assert.equal((await(await http('/api/readiness?scope=system')).json()).ok,true);
  assert.equal(providerCalls.length,0);
  const recipient={name:'Reader',email:'recipient@external.test'};
  const target=id=>({entityKind:'draft',folder:'drafts',id,addressId,domainId});
  const select=t=>data(v1+'/selection',{ownerUserId:owner,target:t});
  const pins=s=>({ownerUserId:owner,target:s.target,revision:s.revision,expectedUpdatedAt:s.updatedAt,bodyRevision:s.bodyRevision,attachmentRevision:s.attachmentRevision});
  const op=()=>Math.floor(Date.now()/1000)+'.'+randomUUID();
  async function upload(s,n){
    const bytes=Buffer.from('Synthetic local attachment '+n);
    const command={...pins(s),attachments:s.attachments,change:{action:'add',filename:'file-'+n+'.txt',contentType:'text/plain',size:bytes.length,sha256:sha(bytes)},operationId:op()};
    const json=Buffer.from(JSON.stringify(command)),prefix=Buffer.alloc(4);prefix.writeUInt32BE(json.length);
    const response=await http(v1+'/attachments',{method:'POST',body:Buffer.concat([prefix,json,bytes]),headers:{'content-type':'application/octet-stream'}});
    assert((await response.json()).data.operation.attachmentId);
    return select(s.target);
  }
  async function create(subject,body,n=0){
    const draft=await data('/api/workspace/drafts',{senderAddressId:addressId,to:[recipient],cc:[],bcc:[],subject,body:'Initial short body',html:''});
    let s=await select(target(draft.message.id));
    if(body!=='Initial short body'){
      const command={...pins(s),attachmentIds:s.attachments.map(f=>f.id),operationId:op(),patch:{body}};
      await http(v1,{method:'PATCH',body:JSON.stringify(command)});s=await select(s.target);
    }
    for(let i=0;i<n;i++)s=await upload(s,i);
    return s;
  }
  async function send(s,expectedOutcome){
    const operationId='real-v1.'+randomUUID(),command={...pins(s),operationId,attachmentIds:s.attachments.map(f=>f.id),to:s.to,cc:s.cc,bcc:[]};
    const preview=(await data(v2+'/preflight',command)).preview;
    assert.equal(preview.simulation,false);assert(preview.text.endsWith('Synthetic signature'));
    const bytes=JSON.stringify({...command,previewSha256:preview.previewSha256,confirm:true});
    const confirmed=(await(await http(v2,{method:'POST',body:bytes})).json()).data.operation;
    if(confirmed.outcome!==expectedOutcome)console.log('Synthetic outcome mismatch',{outcome:confirmed.outcome,claimed:confirmed.draftConsumed,handoff:confirmed.handoffObserved,reason:confirmed.reason,calls:providerCalls.length});
    assert.equal(confirmed.outcome,expectedOutcome);assert.equal(confirmed.draftConsumed,true);assert.equal(confirmed.handoffObserved,true);assert.equal(confirmed.retryAllowed,false);
    const receipt=(await(await http(v2+'?entityKind=draft&folder=drafts&id='+encodeURIComponent(s.target.id),{headers:{'x-composition-operation-id':operationId,'x-composition-request-sha256':sha(bytes)}})).json()).data.operation;
    assert.deepEqual(receipt,confirmed);
    const calls=providerCalls.length;
    const replay=(await(await http(v2,{method:'POST',body:bytes})).json()).data.operation;
    assert.deepEqual(replay,confirmed);assert.equal(providerCalls.length,calls);
    assert.equal(await first('SELECT id FROM workspace_drafts WHERE id=?',s.target.id),null);
    assert.equal((await first('SELECT count(*) AS n FROM workspace_delivery_attempts WHERE message_id=?',s.target.id)).n,1);
    return confirmed;
  }
  const stale=await create('Synthetic stale','Initial short body');
  const staleCommand={...pins(stale),operationId:'real-v1.'+randomUUID(),attachmentIds:[],to:stale.to,cc:stale.cc,bcc:[]};
  const stalePreview=(await data(v2+'/preflight',staleCommand)).preview;
  await http(v1,{method:'PATCH',body:JSON.stringify({...pins(stale),attachmentIds:[],operationId:op(),patch:{subject:'Changed synthetic stale'}})});
  await post(v2,{...staleCommand,previewSha256:stalePreview.previewSha256,confirm:true},409);
  assert.equal(providerCalls.length,0);assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_intents')).n,0);
  assert.equal((await first('SELECT subject FROM workspace_drafts WHERE id=?',stale.target.id)).subject,'Changed synthetic stale');
  const inline=await create('Synthetic accepted','Initial short body');assert.equal(inline.bodyRevision,null);
  const accepted=await send(inline,'accepted');assert.equal(providerCalls.length,1);
  const deliveryPath=v2+'/delivery?entityKind=draft&folder=drafts&id='+encodeURIComponent(inline.target.id);
  const deliveryHeaders={'x-composition-operation-id':accepted.operationId,'x-composition-request-sha256':accepted.requestSha256};
  assert.equal((await(await http(deliveryPath,{headers:deliveryHeaders})).json()).data.evidence,null);
  const eventAt=new Date().toISOString(),payload=JSON.stringify({type:'email.delivered',created_at:eventAt,
    data:{email_id:accepted.providerMessageId,to:[recipient.email],subject:'Synthetic accepted'}});
  const svixId='msg_synthetic_combined_delivery',timestamp=String(Math.floor(Date.now()/1000));
  const signature='v1,'+createHmac('sha256',webhookKey).update(`${svixId}.${timestamp}.${payload}`).digest('base64');
  const callback=()=>http('/api/webhooks/resend/real-v2',{method:'POST',auth:false,sendOrigin:false,body:payload,
    headers:{'svix-id':svixId,'svix-timestamp':timestamp,'svix-signature':signature}});
  assert.deepEqual(await(await callback()).json(),{ok:true,result:'observed'});
  assert.deepEqual(await(await callback()).json(),{ok:true,result:'duplicate'});
  const proof=(await(await http(deliveryPath,{headers:deliveryHeaders})).json()).data;
  assert.equal(proof.evidence.scope,'at-least-one-recipient');assert.equal(proof.evidence.eventAt,eventAt);
  assert.equal(proof.requestSha256,accepted.requestSha256);assert.equal(providerCalls.length,1);
  assert.deepEqual(await first('SELECT status,delivered_at,attempts FROM workspace_delivery_statuses WHERE message_id=?',inline.target.id),{status:'submitted',delivered_at:null,attempts:1});
  assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_delivery_evidence')).n,1);
  const large=await create('Synthetic unknown','Long body '.repeat(60000),10);assert(large.bodyRevision);assert.equal(large.attachments.length,10);
  await send(large,'unknown');assert.equal(providerCalls.length,2);
  assert.equal(providerCalls[1].attachments.length,10);
  const redirect=await create('Synthetic redirect','Initial short body');
  const redir=await send(redirect,'unknown');assert.equal(redir.remoteStatus,307);assert.equal(providerCalls.length,3);
  assert.equal((await first('SELECT count(*) AS n FROM workspace_real_send_results')).n,3);
  assert.equal(unexpectedEgress,0);
  console.log('PASS actual Workerd D1 reservation/claim/handoff/result/GET/replay: inline accepted + exact signed individual-recipient evidence; large typed body and 10 R2 attachments unknown; 3 synthetic calls incl redirect denied, 0 external egress.');
}finally{await mf.dispose();}
