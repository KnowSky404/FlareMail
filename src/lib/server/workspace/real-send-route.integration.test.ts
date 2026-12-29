import { Database,type SQLQueryBindings } from 'bun:sqlite';
import { describe,expect,test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hashSessionToken } from '$lib/server/auth/token';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { OutboundFetch } from '$lib/server/outbound/gateway';
import { GET as liveLookup,POST as liveSend } from '../../../routes/api/workspace/composition/v2/send/+server';
import { GET as liveCapability,POST as livePreflight } from '../../../routes/api/workspace/composition/v2/send/preflight/+server';
import { POST as legacySend } from '../../../routes/api/send/+server';
import { POST as fakePreflight } from '../../../routes/api/workspace/composition/v1/send/preflight/+server';
import { loadComposition } from './composition';
import { realSendHandler } from './real-send-route';
import type { WorkspaceContext } from './shared';

import { appendRealDeliveryEvidence,hasRealDeliveryEvidenceStorage,readRealDeliveryEvidence } from '$lib/server/db/real-send-delivery';
const deliveryMigration=readFileSync(new URL('../../../../migrations/0054_real_send_delivery_evidence.sql',import.meta.url),'utf8');
const deliveryTail=deliveryMigration.slice(deliveryMigration.indexOf('CREATE TABLE workspace_real_send_delivery_evidence'));
const hash=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const providerID='12345678-1234-4abc-8abc-123456789abc';
const key='re_synthetic_only_not_a_real_key';
const root='https://isolated.example.test/api/workspace/composition/v2/send';
const target={entityKind:'draft',folder:'drafts',id:'route-draft',addressId:'ada',domainId:'zone'} as const;
const addr=(email:string,name='')=>({name,email});
const owner='user-1',token='synthetic-local-session';
const response=(id=providerID)=>new Response(JSON.stringify({id}),{headers:{'content-type':'application/json'}});

class Statement {
  private values:SQLQueryBindings[]=[];
  constructor(private db:D1,private sql:string) {}
  bind(...values:unknown[]) {
    this.values=values as SQLQueryBindings[];
    this.db.maxBindings=Math.max(this.db.maxBindings,values.length);
    if(values.length>100)throw Error('D1 bind cap');
    return this as unknown as D1PreparedStatement;
  }
  async first<T>() {return this.db.database.query(this.sql).get(...this.values) as T|null;}
  async all<T>() {return {success:true,results:this.db.database.query(this.sql).all(...this.values) as T[]};}
  async run(){return this.runSync();}
  runSync(){
    const results=this.db.database.query(this.sql).all(...this.values);
    const changes=(this.db.database.query('SELECT changes() AS n').get() as {n:number}).n;
    this.db.afterRun?.(this.sql,changes);
    return {success:true,results,meta:{changes}};
  }
}
class D1 {
  maxBindings=0;
  afterRun?:(sql:string,changes:number)=>void;
  afterBatch?:()=>void;
  constructor(readonly database:Database){}
  prepare(sql:string){return new Statement(this,sql) as unknown as D1PreparedStatement;}
  async batch(statements:D1PreparedStatement[]){
    this.database.exec('BEGIN');
    try{
      const results=statements.map(s=>(s as unknown as Statement).runSync());
      this.database.exec('COMMIT');
      this.afterBatch?.();
      return results;
    }catch(e){if(this.database.inTransaction)this.database.exec('ROLLBACK');throw e;}
  }
}
class Bucket {
  reads=0;writes=0;
  private objects=new Map<string,{bytes:Uint8Array;options:R2PutOptions}>();
  async put(key:string,bytes:Uint8Array,options:R2PutOptions){
    this.writes++;
    expect(options.onlyIf).toEqual({etagDoesNotMatch:'*'});
    expect(options.sha256).toBe(hash(bytes));
    expect(this.objects.has(key)).toBe(false);
    this.objects.set(key,{bytes:bytes.slice(),options});return this.meta(key);
  }
  private meta(key:string){
    const o=this.objects.get(key);if(!o)return null;
    return {key,size:o.bytes.length,version:key,checksums:{sha256:Buffer.from(hash(o.bytes),'hex')},
      customMetadata:o.options.customMetadata,httpMetadata:o.options.httpMetadata};
  }
  async head(key:string){return this.meta(key);}
  async get(key:string){
    this.reads++;
    const o=this.objects.get(key);if(!o)return null;
    const bytes=o.bytes.slice();
    return {...this.meta(key),body:new Response(bytes).body,arrayBuffer:async()=>bytes.buffer};
  }
  async delete(){throw Error('no deletion expected');}
}

async function fixture(file=true,body='Original route body',viaRegistry=false) {
  const database=new Database(':memory:');
  if(viaRegistry){
    const directory=join(import.meta.dir,'../../../../migrations');
    for(const name of readdirSync(directory).filter(file=>file.endsWith('.sql')&&Number(file.slice(0,4))<=53).sort())
      database.exec(readFileSync(join(directory,name),'utf8'));
  }else{
    const snapshot=readFileSync(new URL('../../../../schema.sql',import.meta.url),'utf8');
    if(!snapshot.endsWith(deliveryTail))throw Error('snapshot must end with 0054 evidence');
    database.exec(snapshot.slice(0,-deliveryTail.length));
    database.exec("INSERT INTO workspace_schema_metadata VALUES('flaremail',53,'now')");
  }
  expect(database.query("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").get()).toEqual({schema_version:53});
  database.exec(`INSERT INTO workspace_users(id,login_email,name,role,email,company,location,timezone,forwarding_enabled,signature,incoming_sequence)
      VALUES ('user-1','owner@example.test','Owner','Owner','owner@example.test','','','UTC',0,'',0);
    INSERT INTO workspace_owner VALUES(1,'user-1');
    INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name,resend_status,resend_sending_status,resend_checked_at)
      VALUES('zone','user-1','example.test','zone','worker','verified','enabled',strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute'));
    INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,signature,receive_enabled,send_enabled,routing_state)
      VALUES('ada','user-1','zone','ada@example.test','ada','Ada','-- Ada',1,1,'active'),
      ('team','user-1','zone','team@example.test','team','Team','',1,1,'active');
    INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_name,from_email,to_email,to_json,cc,cc_json,bcc_json,
      reply_to_json,subject,body,in_reply_to,"references",thread_key,idempotency_key,is_starred)
      VALUES('route-draft','user-1','ada','Ada','ada@example.test','friend@example.test',
        '[{"name":"Friend","email":"friend@example.test"}]','copy@example.test','[{"name":"","email":"copy@example.test"}]',
        '[{"name":"Secret","email":"hidden@example.test"}]','[{"name":"Team","email":"team@example.test"}]',
        'Draft subject','Original','<parent@example.test>','<root@example.test> <parent@example.test>','thread','key',1);`);
  database.query('UPDATE workspace_drafts SET body=?').run(body);
  const tokenHash=await hashSessionToken(token);
  database.query(`INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('session-1','user-1',?,'2999-01-01T00:00:00Z')`).run(tokenHash);
  const DB=new D1(database),bucket=new Bucket();
  const env={DB,BUCKET:bucket,APP_ENV:'test',REAL_V2_ENABLED:'true',REAL_V2_OWNER_USER_ID:owner,
    REAL_V2_PROVIDER:'resend',REAL_V2_RESEND_API_KEY:key} as unknown as CloudflareEnv;
  const session:WorkspaceContext={id:'session-1',userId:owner,profile:{name:'Owner',role:'Owner',email:'owner@example.test',
    company:'',location:'',timezone:'UTC',forwardingEnabled:false,signature:''},incomingSequence:0,createdAt:'',updatedAt:'',storage:'d1'};
  if(file){
    const data=new Uint8Array([0,1,2,255]),attachment=crypto.randomUUID(),r2Key=`outbound/v1/2026-12-29/${attachment}/${crypto.randomUUID()}.bin`;
    await bucket.put(r2Key,data,{onlyIf:{etagDoesNotMatch:'*'},sha256:hash(data),httpMetadata:{contentType:'application/octet-stream'},
      customMetadata:{attachmentId:attachment,lifecycle:'draft'}});
    database.query(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256)
      VALUES(?,'user-1','route-draft','synthetic.bin','application/octet-stream',4,?,'draft','ready',?)`).run(attachment,r2Key,hash(data));
  }
  const current=await loadComposition(env,{...session,tokenHash},target,true);
  const pins={ownerUserId:owner,target,operationId:'real-v1.'+crypto.randomUUID(),revision:current.revision,
    expectedUpdatedAt:current.row.updatedAt,bodyRevision:current.row.bodyId,attachmentRevision:current.row.attachmentRevision,
    attachmentIds:current.files.map(f=>f.id),to:[addr('friend@example.test','Friend')],cc:[addr('copy@example.test')],bcc:[addr('hidden@example.test','Secret')]};
  const requests:{digest:string;key:string|null}[]=[];
  let responder:()=>Promise<Response>|Response=()=>response();
  const fetch:OutboundFetch=async(url,init)=>{
    expect(String(url)).toBe('https://api.resend.com/emails');expect(init?.method).toBe('POST');expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer '+key);
    expect(database.query('SELECT handoff_at FROM workspace_real_send_intents').get()).toEqual({handoff_at:expect.any(String)});
    requests.push({digest:hash(String(init?.body)),key:new Headers(init?.headers).get('idempotency-key')});
    return responder();
  };
  const capability=realSendHandler('capability',fetch),preflight=realSendHandler('preflight',fetch),confirm=realSendHandler('confirm',fetch);
  const event=(url:string,method:string,body?:string,options:{headers?:HeadersInit;signal?:AbortSignal;authenticated?:boolean;session?:WorkspaceContext;token?:string}={})=>{
    const headers=new Headers({'origin':'https://isolated.example.test','content-type':'application/json'});
    new Headers(options.headers).forEach((v,k)=>headers.set(k,v));
    const request=new Request(url,{method,body,headers,signal:options.signal});
    return {request,url:new URL(url),locals:options.authenticated===false?{}:{workspaceSession:options.session??session,
      workspaceSessionToken:options.token??token},platform:{env},params:{}} as never;
  };
  const preview=async()=>{
    const r=await preflight(event(root+'/preflight','POST',JSON.stringify(pins)));
    expect(r.status).toBe(200);
    return (await r.json() as {data:{preview:{previewSha256:string;payloadSha256:string;[key:string]:unknown}}}).data.preview;
  };
  const command=async()=>{const p=await preview();return {p,raw:JSON.stringify({...pins,previewSha256:p.previewSha256,confirm:true})};};
  const read=(raw:string,extra:Record<string,string>={},options:Parameters<typeof event>[3]={})=>liveLookup(event(
    root+'?entityKind=draft&folder=drafts&id='+target.id,'GET',undefined,{...options,headers:{
      'x-composition-operation-id':pins.operationId,'x-composition-request-sha256':hash(raw),...extra}}));
  const changes=()=>({sql:(database.query('SELECT total_changes() n').get() as {n:number}).n,r2:bucket.writes});
  const counts=()=>database.query(`SELECT (SELECT count(*) FROM workspace_real_send_intents) claims,
    (SELECT count(*) FROM workspace_messages) sent,(SELECT count(*) FROM workspace_drafts) drafts,
    (SELECT count(*) FROM workspace_delivery_attempts) attempts`).get();
  return {env,database,DB,bucket,session,pins,event,preview,command,capability,preflight,confirm,read,requests,changes,counts,setResponder:(f:typeof responder)=>responder=f};
}

const readEnvelope=async(r:Response)=>await r.json() as {ok:boolean;data:{operation:Record<string,unknown>;preview:Record<string,unknown>};error:{code:string;message:string;retryable?:boolean}};

describe('real-v2 HTTP route (synthetic provider only)',()=>{
  test('actual exported handlers are default-closed and test transport cannot be selected by wire or environment',async()=>{
    const f=await fixture(),before=f.changes();
    for(const config of [undefined,'false','TRUE',' true','1']){
      f.env.REAL_V2_ENABLED=config;
      for(const handler of [livePreflight,liveSend]){
        const r=await handler(f.event(root,'POST',JSON.stringify(f.pins)));
        expect(r.status).toBe(503);expect((await readEnvelope(r)).error).toEqual({code:'REAL_SEND_UNAVAILABLE',message:expect.any(String),retryable:false});
      }
    }
    f.env.REAL_V2_ENABLED='true'; // actual API cannot use test environment even with fully valid dedicated settings
    expect((await livePreflight(f.event(root+'/preflight','POST',JSON.stringify(f.pins)))).status).toBe(503);
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
  });

  test('explicit config rejects legacy/fake/provider/owner/key conflicts before any mutation',async()=>{
    const f=await fixture(),before=f.changes(),baseline={...f.env};
    const rows=[{REAL_V2_OWNER_USER_ID:'other'},{REAL_V2_PROVIDER:'fake'},{REAL_V2_PROVIDER:'Resend'},
      {REAL_V2_RESEND_API_KEY:undefined},{REAL_V2_RESEND_API_KEY:'bad'},{REAL_V2_RESEND_API_KEY:key+'\n'},
      {RESEND_API_KEY:key},{OUTBOUND_PROVIDER:'resend'},{OUTBOUND_PROVIDER:'demo'},{OUTBOUND_PROVIDER:'fake'},
      {ALLOW_FAKE_SERVICES:'true'},{ALLOW_FAKE_SERVICES:'TRUE'},{DEV_FAKE_SERVICES:'true'},{USE_FAKE_SERVICES:'true'},
      {AUTO_REPLY_ENABLED:'true'},{INBOUND_NOTIFICATION_ENABLED:'true'},{RESEND_API_BASE_URL:'https://other.example.test'},
      {APP_ENV:'production'},{APP_ENV:'preview'}];
    for(const change of rows){
      Object.assign(f.env,change);
      for(const handler of [f.preflight,f.confirm]){
        const r=await handler(f.event(root,'POST',JSON.stringify(f.pins)));
        expect(r.status).toBe(503);expect((await readEnvelope(r)).error.code).toBe('REAL_SEND_UNAVAILABLE');
      }
      for(const name of Object.keys(change)) delete (f.env as unknown as Record<string,unknown>)[name];
      Object.assign(f.env,baseline);
    }
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
  });

  test('authenticated capability handshake is owner-scoped, minimal, read-only and never enables actual test runtime',async()=>{
    const f=await fixture(),before=f.changes(),req=()=>f.event(root+'/preflight','GET');
    const r=await f.capability(req());expect(r.status).toBe(200);
    const envelope=await r.json() as {data:unknown};
    expect(envelope.data).toEqual({version:2,action:'real-send',simulation:false,available:true});
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect((await liveCapability(req())).status).toBe(503);
    expect((await f.capability(f.event(root+'/preflight','GET',undefined,{authenticated:false}))).status).toBe(401);
    expect((await f.capability(f.event(root+'/preflight?id=other','GET'))).status).toBe(400);
    f.env.OUTBOUND_PROVIDER='resend';expect((await f.capability(req())).status).toBe(503);
    delete f.env.OUTBOUND_PROVIDER;f.env.REAL_V2_ENABLED='false';expect((await f.capability(req())).status).toBe(503);
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
  });

  test('actual production-profile capability and preflight are read-only; invalid confirm cannot reach transport',async()=>{
    const f=await fixture(),before=f.changes();
    // Exact actual exported handlers, with a synthetic placeholder key and
    // no provider call. Only the read-only paths and a deliberately invalid
    // confirmation are exercised here, never a live-valid confirmation.
    f.env.APP_ENV='production';
    const cap=await liveCapability(f.event(root+'/preflight','GET'));
    expect((await cap.json() as {data:unknown}).data).toEqual({version:2,action:'real-send',simulation:false,available:true});
    const pre=await livePreflight(f.event(root+'/preflight','POST',JSON.stringify(f.pins)));
    expect(pre.status).toBe(200);const preview=(await readEnvelope(pre)).data.preview;
    expect(preview.simulation).toBe(false);
    const bad=await liveSend(f.event(root,'POST',JSON.stringify({...f.pins,previewSha256:'0'.repeat(64),confirm:true})));
    expect(bad.status).toBe(409);expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
  });

  test('actual wire freezes immutable content, accepts once, scoping GET survives flag off and is read-only',async()=>{
    const f=await fixture(),before=f.changes(),{p,raw}=await f.command();
    expect(f.changes()).toEqual(before);
    expect(p).toMatchObject({version:2,simulation:false,text:'Original route body\n\n-- Ada',bccCount:1,
      attachments:[{filename:'synthetic.bin',sha256:hash(new Uint8Array([0,1,2,255]))}]});
    expect(JSON.stringify(p)).not.toMatch(/hidden@example|Secret|re_synthetic|outbound\/v1/);
    const confirmed=await f.confirm(f.event(root,'POST',raw));
    expect(confirmed.status).toBe(200);expect(confirmed.headers.get('cache-control')).toBe('private, no-store');
    const receipt=(await readEnvelope(confirmed)).data.operation;
    expect(receipt).toMatchObject({version:2,action:'real-send',simulation:false,outcome:'accepted',draftConsumed:true,
      handoffObserved:true,providerMessageId:providerID,requestSha256:hash(raw),previewSha256:p.previewSha256,retryAllowed:false});
    expect(JSON.stringify(receipt)).not.toMatch(/hidden@example|Secret|re_synthetic|payloadSha256|executorSha256|deliver(ed|y)/);
    expect(f.requests).toEqual([{digest:p.payloadSha256,key:'flaremail:confirmed:'+f.pins.operationId}]);
    expect(f.counts()).toEqual({claims:1,sent:1,drafts:0,attempts:1});
    expect(f.database.query('SELECT status,delivered_at FROM workspace_delivery_statuses').get()).toEqual({status:'submitted',delivered_at:null});
    const after=f.changes();
    expect((await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation).toEqual(receipt);
    f.env.REAL_V2_ENABLED='false';delete f.env.REAL_V2_RESEND_API_KEY;
    expect((await readEnvelope(await f.read(raw))).data.operation).toEqual(receipt);
    expect((await f.confirm(f.event(root,'POST',raw))).status).toBe(503);
    expect((await f.read(raw,{'x-composition-request-sha256':'0'.repeat(64)})).status).toBe(409);
    expect((await f.read(raw,{'x-composition-operation-id':'confirmed-v1.'+crypto.randomUUID()})).status).toBe(400);
    expect((await f.read(raw,{}, {authenticated:false})).status).toBe(401);
    expect(f.changes()).toEqual(after);expect(f.requests).toHaveLength(1);expect(f.DB.maxBindings).toBeLessThanOrEqual(100);
  });

  test('formal migration registry supports real-v2 HTTP; old fake and direct handlers remain blocked before writes',async()=>{
    const f=await fixture(true,'Original route body',true),{p,raw}=await f.command(),before=f.changes();
    const legacy=f.event('https://isolated.example.test/api/send','POST',JSON.stringify({toEmail:'sink@example.test',subject:'Synthetic',body:'No send'}),
      {headers:{'idempotency-key':f.pins.operationId}});
    const old=await legacySend(legacy);expect(old.status).toBe(503);
    expect((await readEnvelope(old)).error.code).toBe('LEGACY_SEND_UNAVAILABLE');
    f.env.ALLOW_FAKE_SERVICES='true';f.env.OUTBOUND_PROVIDER='fake';
    const v1=await fakePreflight(f.event('https://isolated.example.test/api/workspace/composition/v1/send/preflight','POST',JSON.stringify(f.pins)));
    expect(v1.status).toBe(503);expect((await readEnvelope(v1)).error.code).toBe('SEND_UNAVAILABLE');
    delete f.env.ALLOW_FAKE_SERVICES;delete f.env.OUTBOUND_PROVIDER;
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
    const result=(await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation;
    expect(result).toMatchObject({outcome:'accepted',previewSha256:p.previewSha256,retryAllowed:false});
    expect(f.requests).toEqual([{digest:p.payloadSha256,key:'flaremail:confirmed:'+f.pins.operationId}]);
  });

  test('real-v2 unavailable on a pre-53 marker despite a supplied dedicated config',async()=>{
    const f=await fixture(),{raw}=await f.command();
    f.database.exec("UPDATE workspace_schema_metadata SET schema_version=52 WHERE schema_name='flaremail'");
    const before=f.changes();
    expect((await f.capability(f.event(root+'/preflight','GET'))).status).toBe(503);
    expect((await f.preflight(f.event(root+'/preflight','POST',JSON.stringify(f.pins)))).status).toBe(503);
    expect((await f.confirm(f.event(root,'POST',raw))).status).toBe(503);
    expect((await f.read(raw)).status).toBe(503);
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
  });

  test('strict envelope, headers, limits, roles, scope, stale preview and forbidden legacy keys have no writes',async()=>{
    const f=await fixture(),{p,raw}=await f.command(),before=f.changes();
    const pre=(body:string,headers:HeadersInit={})=>f.preflight(f.event(root+'/preflight','POST',body,{headers}));
    for(const bad of [JSON.stringify({...f.pins,body:'untrusted'}),JSON.stringify({...f.pins,operationId:'confirmed-v1.'+crypto.randomUUID()}),
      JSON.stringify({...f.pins,to:[addr('Friend@EXAMPLE.TEST','Friend')]}),JSON.stringify({...f.pins,bcc:[...f.pins.bcc,...f.pins.to]}),
      JSON.stringify({...f.pins,ownerUserId:'other'}),JSON.stringify({...f.pins,attachmentIds:Array(11).fill('a')}),
      '{"ownerUserId":"user-1",'+JSON.stringify(f.pins).slice(1),'\ufeff'+JSON.stringify(f.pins)]){
      expect((await pre(bad)).status).toBe(400);
    }
    for(const [headers,status] of [[{'idempotency-key':'real-v1.x'},400],[{'x-composition-request-sha256':'a'.repeat(64)},400],
      [{'origin':'https://malicious.example.test'},403],[{'content-type':'text/plain'},415],[{'content-encoding':'gzip'},400],
      [{'content-length':'1'},400],[{'content-length':'32769'},413]] as const){expect((await pre(JSON.stringify(f.pins),headers)).status).toBe(status);}
    expect((await pre(' '.repeat(32769))).status).toBe(413);
    expect((await f.preflight(f.event(root+'/preflight?owner=wrong','POST',JSON.stringify(f.pins)))).status).toBe(400);
    for(const change of [{confirm:false},{previewSha256:'0'.repeat(64)},{payloadSha256:p.payloadSha256}]) {
      expect((await f.confirm(f.event(root,'POST',JSON.stringify({...JSON.parse(raw),...change})))).status).toBeGreaterThanOrEqual(400);
    }
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
  });

  test('cancelled and revoked actor stop before reservation',async()=>{
    const f=await fixture(),{raw}=await f.command(),before=f.changes();
    const abort=new AbortController();abort.abort();
    const r=await f.confirm(f.event(root,'POST',raw,{signal:abort.signal}));
    expect(r.status).toBe(409);expect((await readEnvelope(r)).error.code).toBe('REAL_SEND_CANCELLED');
    expect(f.changes()).toEqual(before);
    f.database.exec("UPDATE workspace_sessions SET revoked_at='2026-12-29T00:00:00Z'");
    const revoked=f.changes();expect((await f.confirm(f.event(root,'POST',raw))).status).toBe(401);
    expect((await f.read(raw)).status).toBe(401);expect(f.changes()).toEqual(revoked);expect(f.requests).toHaveLength(0);
  });

  test('unhealthy identity and rate-limited confirmation cannot reserve or consume the draft',async()=>{
    const f=await fixture(),{raw}=await f.command();
    f.database.exec("UPDATE mail_domains SET resend_sending_status='disabled'");
    const before=f.changes();
    expect((await f.confirm(f.event(root,'POST',raw))).status).toBe(409);
    expect(f.changes()).toEqual(before);expect(f.requests).toHaveLength(0);
    const g=await fixture(),cmd=await g.command();
    const now=Date.now();
    g.database.query('INSERT INTO workspace_outbound_rate_limits(user_id,attempt_count,window_started_at,reset_at,updated_at) VALUES(?,10,?,?,?)')
      .run(owner,now,now+60_000,now);
    const r=await g.confirm(g.event(root,'POST',cmd.raw));expect(r.status).toBe(429);
    expect((await readEnvelope(r)).error.code).toBe('REAL_SEND_RATE_LIMITED');
    expect(g.counts()).toEqual({claims:0,sent:0,drafts:1,attempts:0});expect(g.requests).toHaveLength(0);
  });

  test('session revoked during provider call cannot read receipt, newly authenticated same Owner can recover existing evidence',async()=>{
    const f=await fixture(),{raw}=await f.command();
    f.setResponder(()=>{f.database.exec("UPDATE workspace_sessions SET revoked_at='2026-12-29T00:00:00Z'");return response();});
    const r=await f.confirm(f.event(root,'POST',raw));expect(r.status).toBe(503);
    expect((await readEnvelope(r)).error).toMatchObject({code:'REAL_SEND_UNKNOWN',retryable:false});
    expect(f.requests).toHaveLength(1);expect((await f.read(raw)).status).toBe(401);
    const newToken='synthetic-local-session2',session={...f.session,id:'session-2'};
    f.database.query("INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('session-2','user-1',?,'2999-01-01T00:00:00Z')")
      .run(await hashSessionToken(newToken));
    const receipt=(await readEnvelope(await f.read(raw,{}, {session,token:newToken}))).data.operation;
    expect(receipt).toMatchObject({outcome:'accepted',providerMessageId:providerID,retryAllowed:false});
    expect(f.requests).toHaveLength(1);
  });

  test('config disable after reservation or cancellation after claim prevents any provider handoff',async()=>{
    for(const boundary of ['reserve','claim'] as const){
      const f=await fixture(),{raw}=await f.command(),abort=new AbortController();
      if(boundary==='reserve')f.DB.afterRun=(sql,changes)=>{if(changes===1&&sql.includes('INSERT INTO workspace_real_send_intents'))f.env.REAL_V2_ENABLED='false';};
      else f.DB.afterBatch=()=>abort.abort();
      const r=await f.confirm(f.event(root,'POST',raw,{signal:abort.signal}));
      expect(r.status).toBe(200);const receipt=(await readEnvelope(r)).data.operation;
      expect(receipt).toMatchObject({outcome:'unknown',draftConsumed:boundary==='claim',handoffObserved:false,retryAllowed:false});
      expect(f.requests).toHaveLength(0);expect((await readEnvelope(await f.read(raw))).data.operation).toEqual(receipt);
    }
  });

  test('unknown transport is permanently lookup-only; concurrent confirmation submits once',async()=>{
    const f=await fixture(),{raw}=await f.command();
    let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
    f.setResponder(async()=>{await wait;throw Error('sensitive provider detail');});
    const first=f.confirm(f.event(root,'POST',raw));
    // A concurrent exact request can observe reservation/claim but never obtains a second live grant.
    const second=f.confirm(f.event(root,'POST',raw));
    await new Promise(resolve=>setTimeout(resolve,10));release();
    await Promise.all([first,second]);
    const r=await f.read(raw),receipt=(await readEnvelope(r)).data.operation;
    expect(receipt).toMatchObject({outcome:'unknown',reason:'transport',handoffObserved:true,draftConsumed:true,retryAllowed:false});
    expect(JSON.stringify(receipt)).not.toContain('sensitive provider detail');
    expect(f.requests).toHaveLength(1);const after=f.changes();
    expect((await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation).toEqual(receipt);
    expect(f.changes()).toEqual(after);expect(f.requests).toHaveLength(1);
  });

  test('definitive rejection and config disable after handoff yield bounded evidence without replay',async()=>{
    const f=await fixture(),{raw}=await f.command();
    f.setResponder(()=>new Response(JSON.stringify({name:'invalid_parameter',statusCode:422,message:'sensitive detail'}),{status:422,headers:{'content-type':'application/json'}}));
    const result=(await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation;
    expect(result).toMatchObject({outcome:'rejected',reason:'invalid_parameter',remoteStatus:422,retryAllowed:false});
    expect(JSON.stringify(result)).not.toContain('sensitive detail');expect(f.requests).toHaveLength(1);
    const g=await fixture(),cmd=await g.command();
    g.DB.afterRun=(sql,changes)=>{if(changes===1&&sql.includes('SET handoff_at='))g.env.REAL_V2_ENABLED='false';};
    const stopped=(await readEnvelope(await g.confirm(g.event(root,'POST',cmd.raw)))).data.operation;
    expect(stopped).toMatchObject({outcome:'stopped',reason:'configuration',handoffObserved:true,draftConsumed:true,retryAllowed:false});
    expect(g.requests).toHaveLength(0);
    expect((await readEnvelope(await g.read(cmd.raw))).data.operation).toEqual(stopped);
  });
});

describe('append-only schema54 delivery evidence',()=>{
  const evidence=(overrides:Partial<Parameters<typeof appendRealDeliveryEvidence>[1]>={})=>({ownerUserId:owner,
    providerMessageId:providerID,svixId:'msg_synthetic_event',eventAt:new Date().toISOString(),bodySha256:hash('signed synthetic event'),
    observedAt:new Date().toISOString(),...overrides});
  const upgrade=(f:Awaited<ReturnType<typeof fixture>>)=>f.database.exec(deliveryMigration);
  const forAccepted=async()=>{
    const f=await fixture(true,'Original route body',true),{raw}=await f.command();
    const accepted=(await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation;
    expect(accepted.outcome).toBe('accepted');
    const before=f.database.query('SELECT * FROM workspace_real_send_results').all();
    upgrade(f);
    const db=f.env.DB,a={...f.session,tokenHash:await hashSessionToken(token)};
    const read=(id=f.pins.operationId,targetId:string=target.id,sha=hash(raw),actor=a)=>readRealDeliveryEvidence(db,actor,id,targetId,sha);
    return {f,raw,accepted,before,db,a,read};
  };
  test('schema54 preserves old accepted receipt and records only first exact signed recipient observation',async()=>{
    const {f,raw,accepted,before,db,a,read}=await forAccepted();
    expect(await hasRealDeliveryEvidenceStorage(db)).toBe(true);expect(await read()).toBeNull();
    expect((await f.capability(f.event(root+'/preflight','GET'))).status).toBe(503);
    expect((await f.preflight(f.event(root+'/preflight','POST',JSON.stringify(f.pins)))).status).toBe(503);
    expect((await f.confirm(f.event(root,'POST',raw))).status).toBe(503);
    expect((await readEnvelope(await f.read(raw))).data.operation).toEqual(accepted);
    const e=evidence();expect(await appendRealDeliveryEvidence(db,e)).toBe('observed');
    expect(await appendRealDeliveryEvidence(db,e)).toBe('duplicate');
    expect(await appendRealDeliveryEvidence(db,{...e,bodySha256:hash('other')})).toBe('conflict');
    expect(await appendRealDeliveryEvidence(db,{...e,providerMessageId:crypto.randomUUID()})).toBe('conflict');
    expect(await appendRealDeliveryEvidence(db,{...e,ownerUserId:'other'})).toBe('conflict');
    expect(await appendRealDeliveryEvidence(db,{...e,svixId:'msg_second_recipient'})).toBe('already_observed');
    expect(await read()).toEqual({observed:true,scope:'at-least-one-recipient',eventAt:e.eventAt,observedAt:e.observedAt});
    expect(await read(crypto.randomUUID())).toBeNull();expect(await read(undefined,'other')).toBeNull();
    expect(await read(undefined,undefined,'0'.repeat(64))).toBeNull();expect(await read(undefined,undefined,undefined,{...a,userId:'other'})).toBeNull();
    expect(await read(undefined,undefined,undefined,{...a,tokenHash:hash('wrong token')})).toBeNull();
    expect(f.database.query('SELECT * FROM workspace_real_send_results').all()).toEqual(before);
    expect(f.database.query('SELECT status,delivered_at,attempts FROM workspace_delivery_statuses').get()).toEqual({status:'submitted',delivered_at:null,attempts:1});
    expect(f.database.query('SELECT count(*) n FROM workspace_real_send_delivery_evidence').get()).toEqual({n:1});
    expect(f.requests).toHaveLength(1);expect((await readEnvelope(await f.read(raw))).data.operation).toEqual(accepted);
    f.database.exec("UPDATE workspace_sessions SET revoked_at='2026-12-29T00:00:00Z'");expect(await read()).toBeNull();
  });
  test('early and uncertain provider observations cannot establish delivery or reserve a real submission on schema54',async()=>{
    const f=await fixture(),{raw}=await f.command();f.setResponder(()=>{throw Error('synthetic transport');});
    expect((await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation.outcome).toBe('unknown');
    upgrade(f);const db=f.env.DB;
    expect(await appendRealDeliveryEvidence(db,evidence())).toBe('unmatched');
    expect(f.database.query('SELECT count(*) n FROM workspace_real_send_delivery_evidence').get()).toEqual({n:0});
    const early=await fixture(),cmd=await early.command();upgrade(early);
    expect(await appendRealDeliveryEvidence(early.env.DB,evidence())).toBe('unmatched');
    expect((await early.confirm(early.event(root,'POST',cmd.raw))).status).toBe(503);
    expect(early.counts()).toEqual({claims:0,sent:0,drafts:1,attempts:0});expect(early.requests).toHaveLength(0);
    for(const invalid of [{eventAt:'bogus'},{eventAt:'2999-01-01T00:00:00.000Z'},{svixId:'msg_bad\n'},
      {bodySha256:'A'.repeat(64)},{providerMessageId:'arbitrary'},{ownerUserId:''}]){
      await expect(appendRealDeliveryEvidence(db,evidence(invalid))).rejects.toThrow('Real delivery evidence unavailable.');
    }
  });
  test('wrong coordinates, impossible timestamps, replacement, update and delete are fenced by SQLite itself',async()=>{
    const {f,db}=await forAccepted(),e=evidence();
    const insert=`INSERT INTO workspace_real_send_delivery_evidence(operation_id,draft_id,owner_user_id,provider_message_id,
      executor_sha256,payload_sha256,handoff_at,accepted_at,svix_id,event_type,event_created_at,event_body_sha256,observed_at)
      SELECT operation_id,draft_id,owner_user_id,?,executor_sha256,payload_sha256,handoff_at,observed_at,?,'email.delivered',?,?,?
      FROM workspace_real_send_results`;
    expect(()=>f.database.query(insert).run(crypto.randomUUID(),e.svixId,e.eventAt,e.bodySha256,e.observedAt)).toThrow();
    expect(()=>f.database.query(insert).run(e.providerMessageId,e.svixId,'2000-01-01T00:00:00.000Z',e.bodySha256,e.observedAt)).toThrow();
    for(const field of ['executor_sha256','payload_sha256','operation_id','owner_user_id','handoff_at','draft_id']){
      const changed=insert.replace(`SELECT operation_id,draft_id,owner_user_id,?,executor_sha256,payload_sha256,handoff_at,observed_at,`,
        `SELECT ${['operation_id','draft_id','owner_user_id','?','executor_sha256','payload_sha256','handoff_at','observed_at'].map(x=>x===field?"'wrong'":x).join(',')},`);
      expect(()=>f.database.query(changed).run(e.providerMessageId,e.svixId,e.eventAt,e.bodySha256,e.observedAt)).toThrow();
    }
    expect(await appendRealDeliveryEvidence(db,e)).toBe('observed');
    f.database.exec('PRAGMA recursive_triggers=OFF');
    expect(()=>f.database.query(insert.replace('INSERT INTO','INSERT OR REPLACE INTO')).run(e.providerMessageId,e.svixId,e.eventAt,e.bodySha256,e.observedAt)).toThrow();
    expect(()=>f.database.exec("UPDATE workspace_real_send_delivery_evidence SET svix_id='msg_other'")).toThrow();
    expect(()=>f.database.exec('DELETE FROM workspace_real_send_delivery_evidence')).toThrow();
    expect(await appendRealDeliveryEvidence(db,e)).toBe('duplicate');
    f.database.exec('DROP TRIGGER real_delivery_evidence_delete');
    expect(await hasRealDeliveryEvidenceStorage(db)).toBe(false);
    await expect(appendRealDeliveryEvidence(db,e)).rejects.toThrow('Real delivery evidence unavailable.');
  });
  test('schema upgrade fences new handoff but preserves an already authorized provider observation',async()=>{
    const f=await fixture(),{raw}=await f.command();
    f.DB.afterRun=(sql,changes)=>{if(sql.includes('SET handoff_at=')&&changes===1)upgrade(f);};
    const stopped=(await readEnvelope(await f.confirm(f.event(root,'POST',raw)))).data.operation;
    expect(stopped).toMatchObject({outcome:'unknown',handoffObserved:true,retryAllowed:false});expect(f.requests).toHaveLength(0);
    const g=await fixture(),cmd=await g.command();g.setResponder(()=>{upgrade(g);return response();});
    const accepted=(await readEnvelope(await g.confirm(g.event(root,'POST',cmd.raw)))).data.operation;
    expect(accepted).toMatchObject({outcome:'accepted',providerMessageId:providerID,retryAllowed:false});expect(g.requests).toHaveLength(1);
    expect((await readEnvelope(await g.read(cmd.raw))).data.operation).toEqual(accepted);
    expect(await appendRealDeliveryEvidence(g.env.DB,evidence())).toBe('observed');
  });
  test('lost write acknowledgement recovers by exact immutable read, not a second write',async()=>{
    const {f,db}=await forAccepted(),e=evidence();let writes=0;
    f.DB.afterRun=(sql,changes)=>{if(sql.includes('INSERT INTO workspace_real_send_delivery_evidence')&&changes===1){writes++;throw Error('lost ACK');}};
    expect(await appendRealDeliveryEvidence(db,e)).toBe('duplicate');
    expect(await appendRealDeliveryEvidence(db,e)).toBe('duplicate');expect(writes).toBe(1);
  });
});
