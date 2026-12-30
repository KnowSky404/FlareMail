/** Run from the exact old-base checkout's .task directory. Actual source, Bun SQLite, controlled R2/provider barriers. */
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { expect,test,spyOn } from 'bun:test';
import { handleInboundEmail, InboundIngestBusyError } from '../src/lib/server/email';
import { refreshPreviewCatchAllHealth } from '../src/lib/server/mail-identities/health-refresh';
import type { CloudflareEnv } from '../src/lib/server/cloudflare';
const migrationDir=process.env.FLAREMAIL_QUALIFICATION_MIGRATIONS;
if(!migrationDir)throw Error('Local qualification migration path is required');
const files=readdirSync(migrationDir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
if(files.length!==56||files.some((f,i)=>Number(f.slice(0,4))!==i+1))throw Error('Exact ordered migrations 0001–0056 required');
assert.deepEqual(Object.fromEntries(files.map(f=>[f,createHash('sha256').update(readFileSync(join(migrationDir,f))).digest('hex')])),JSON.parse(readFileSync(join(import.meta.dir,'migration-sha256.json'),'utf8')),'Migration input bytes differ');
function migrate(db:Database,from:number,to:number){
  for(const f of files.slice(from-1,to))db.exec(readFileSync(join(migrationDir!,f),'utf8'));
}
class Statement {
  values:SQLQueryBindings[]=[];
  constructor(readonly db:Database, readonly sql:string){}
  bind(...args:unknown[]){this.values=args as SQLQueryBindings[];return this;}
  async all(){return {success:true,results:this.db.query(this.sql).all(...this.values)};}
  async first(){return this.db.query(this.sql).get(...this.values)??null;}
  result(){return {success:true,meta:{changes:this.db.query(this.sql).run(...this.values).changes},results:[]};}
  async run(){return this.result();}
}
class D1 {
  constructor(readonly db:Database){}
  prepare(sql:string){return new Statement(this.db,sql);}
  async batch(stmts:Statement[]){return this.db.transaction(()=>stmts.map(s=>s.result()))();}
}
class Bucket {
  objects=new Map<string,Uint8Array>();
  async put(key:string,value:ArrayBuffer|Uint8Array){this.objects.set(key,value instanceof Uint8Array?new Uint8Array(value):new Uint8Array(value.slice(0)));return {};}
  async delete(key:string){this.objects.delete(key);}
}
function barrier(){let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>enter=r),released=new Promise<void>(r=>release=r);return {enter,entered,release,released};}
const zone='b'.repeat(32),account='c'.repeat(32),now=Date.parse('2026-12-30T01:00:00Z'),ts=new Date(now).toISOString();
function setup(){
  const prod=new Database(':memory:'),pre=new Database(':memory:'),registry=new Database(':memory:');migrate(prod,1,43);migrate(pre,1,43);
  registry.exec(readFileSync(join(import.meta.dir,'../routing-migrations/0001_ownership.sql'),'utf8'));
  for(const [db,owner,domain] of [[prod,'prod-owner','prod.test'],[pre,'pre-owner','preview.test']] as const){
    db.query('INSERT INTO workspace_users(id,name,role) VALUES(?,?,?)').run(owner,'Synthetic owner','Owner');
    db.query('INSERT INTO workspace_owner VALUES(1,?)').run(owner);
    db.query(`INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,cloudflare_account_id,worker_name,unknown_recipient_policy,catch_all_target,catch_all_checked_at,cloudflare_checked_at)
      VALUES('domain',?,?,?,?,'flaremail','collect','this_worker',?,?)`).run(owner,domain,zone,account,ts,ts);
    db.query(`INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,receive_enabled,routing_state,routing_owner)
      VALUES('address',?,'domain',?,'owner',1,'active','flaremail')`).run(owner,'owner@'+domain);
    registry.query('INSERT INTO inbound_routing_ownership(kind,route_key,environment) VALUES(?,?,?)').run('mailbox','owner@'+domain,db===prod?'production':'preview');
    registry.query('INSERT INTO inbound_routing_ownership(kind,route_key,environment) VALUES(?,?,?)').run('catch_all',domain,db===prod?'production':'preview');
  }
  const prodBucket=new Bucket(),preBucket=new Bucket();
  const env={APP_ENV:'production',OUTBOUND_PROVIDER:'resend',RESEND_API_KEY:'synthetic-no-egress',TELEGRAM_ENABLED:'true',AUTO_REPLY_ENABLED:'true',INBOUND_NOTIFICATION_ENABLED:'true',
    CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN:'synthetic',DB:new D1(prod),BUCKET:prodBucket,PRE_INBOUND_DB:new D1(pre),PRE_INBOUND_BUCKET:preBucket,
    INBOUND_ROUTING_DB:new D1(registry),INBOUND_ROUTING_SCOPE:{environment:'production',workerName:'flaremail'},PRE_INBOUND_SETTINGS:{recipient:null,enabled:true}} as unknown as CloudflareEnv;
  return {prod,pre,registry,prodBucket,preBucket,env,close(){prod.close();pre.close();registry.close();}};
}
const raw=new TextEncoder().encode(['From: synthetic@outside.test','To: owner@preview.test','Subject: In-flight additive migration','Message-ID: <inflight@sender.test>','Date: Wed, 30 Dec 2026 01:00:00 +0000','MIME-Version: 1.0','Content-Type: multipart/mixed; boundary="test"','','--test','Content-Type: text/plain','',('synthetic body '+'x'.repeat(65)+'\r\n').repeat(3400),'--test','Content-Type: text/plain; name="a.txt"','Content-Disposition: attachment; filename="a.txt"','Content-Transfer-Encoding: base64','','aGVsbG8=','--test--',''].join('\r\n'));
function message(){let rejected='';return {value:{from:'synthetic@outside.test',to:'owner@preview.test',raw:new ReadableStream({start(c){c.enqueue(raw);c.close();}}),rawSize:raw.length,headers:new Headers(),setReject(v:string){rejected=v;}} as unknown as ForwardableEmailMessage,rejected:()=>rejected};}

test('old production email claim crosses every PRE migration while R2 is paused; competing invocation cannot duplicate or touch production',async()=>{
 const f=setup(),gate=barrier(),put= f.preBucket.put.bind(f.preBucket),egress=spyOn(globalThis,'fetch').mockImplementation(async()=>{throw Error('provider egress not allowed');});
 const pause=spyOn(f.preBucket,'put').mockImplementationOnce(async(k,v)=>{gate.enter();await gate.released;return put(k,v);});
 const inbound=message();const pending=handleInboundEmail(inbound.value,f.env);
 try{
  await gate.entered;expect(f.pre.query("SELECT status FROM workspace_inbound_ingest_claims").get()).toEqual({status:'processing'});
  await expect(handleInboundEmail(message().value,f.env)).rejects.toBeInstanceOf(InboundIngestBusyError);
  migrate(f.pre,44,56);expect(f.pre.query('SELECT schema_version FROM workspace_schema_metadata').get()).toEqual({schema_version:56});
  gate.release();await pending;expect(inbound.rejected()).toBe('');await handleInboundEmail(message().value,f.env);
  expect(f.pre.query('SELECT count(*) n FROM email_messages').get()).toEqual({n:1});
  expect(f.pre.query('SELECT status FROM workspace_inbound_ingest_claims').get()).toEqual({status:'completed'});
  expect(f.pre.query('SELECT generation FROM workspace_filing_clock').get()).toEqual({generation:1});
  expect(f.pre.query("SELECT count(*) n FROM workspace_attachments WHERE relation_type='inbound'").get()).toEqual({n:1});
  expect(f.pre.query("SELECT count(*) n FROM mail_body_objects WHERE entity_type='email_message'").get()).toEqual({n:1});
  expect([...f.preBucket.objects.values()].some(v=>Buffer.from(v).equals(Buffer.from(raw)))).toBe(true);
  expect(f.preBucket.objects.size).toBe(3);expect(f.prodBucket.objects.size).toBe(0);
  expect(f.prod.query('SELECT count(*) n FROM email_messages').get()).toEqual({n:0});
  expect(f.pre.query('SELECT count(*) n FROM workspace_real_send_intents').get()).toEqual({n:0});
  expect(egress).not.toHaveBeenCalled();
 }finally{gate.release();await pending.catch(()=>{});pause.mockRestore();egress.mockRestore();f.close();}
});

test('old production PRE health lease crosses 43→56 while provider GET observation is paused; only expected PRE observation is finalized',async()=>{
 const f=setup(),gate=barrier(),egress=spyOn(globalThis,'fetch').mockImplementation(async()=>{throw Error('provider egress not allowed');});
 const pending=refreshPreviewCatchAllHealth(f.env,{nowMs:()=>now,randomUUID:()=> 'synthetic-lease',cloudflareClientFactory:()=>({
    async getZone(id){expect(id).toBe(zone);gate.enter();await gate.released;return {id,name:'preview.test',accountId:account};},
    async getCatchAll(id){expect(id).toBe(zone);return {enabled:true,actions:[{type:'worker',value:['flaremail']}]};},
    async listRules(){throw Error('exact route enumeration not allowed');}
 })});
 try{
  await gate.entered;expect(f.pre.query("SELECT cloudflare_check_token FROM mail_domains").get()).toEqual({cloudflare_check_token:'synthetic-lease'});
  migrate(f.pre,44,56);gate.release();expect(await pending).toMatchObject({checked:1});
  expect(f.pre.query('SELECT catch_all_target,last_error_code,cloudflare_check_token FROM mail_domains').get()).toEqual({catch_all_target:'this_worker',last_error_code:'preview_catch_all_cron_verified',cloudflare_check_token:null});
  expect(f.pre.query('SELECT generation FROM workspace_send_clock').get()).toEqual({generation:1});
  expect(f.prod.query('SELECT last_error_code,cloudflare_check_token FROM mail_domains').get()).toEqual({last_error_code:null,cloudflare_check_token:null});
  expect(f.pre.query('SELECT count(*) n FROM workspace_real_send_intents').get()).toEqual({n:0});
  expect(egress).not.toHaveBeenCalled();
 }finally{gate.release();await pending.catch(()=>{});egress.mockRestore();f.close();}
});
