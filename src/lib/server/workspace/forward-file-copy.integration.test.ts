import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { describe,expect,test } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import { hashSessionToken } from '$lib/server/auth/token';
import { POST as selectRoute } from '../../../routes/api/workspace/composition/v1/selection/+server';
import { POST as chooseRoute } from '../../../routes/api/workspace/composition/v1/attachments/copy/selection/+server';
import { POST as copyRoute } from '../../../routes/api/workspace/composition/v1/attachments/copy/+server';
import { GET as receiptRoute,POST as binaryRoute } from '../../../routes/api/workspace/composition/v1/attachments/+server';
import type { WorkspaceContext } from './shared';

class Statement {
  private values:SQLQueryBindings[]=[];
  constructor(private readonly db:Database,private readonly sql:string) {}
  bind(...v:unknown[]) {this.values=v as SQLQueryBindings[];return this as unknown as D1PreparedStatement;}
  async first<T>() {return (this.db.query(this.sql).get(...this.values) as T|null)??null;}
  async all<T>() {return {success:true,results:this.db.query(this.sql).all(...this.values) as T[]};}
  runSync(){const results=this.db.query(this.sql).all(...this.values);return {success:true,results,meta:{changes:Number((this.db.query('SELECT changes() n').get() as {n:number}).n)}};}
  async run(){return this.runSync();}
}
class D1 {
  batches=0; beforeBatch?:(n:number)=>void; afterCommit?:(n:number)=>void;
  constructor(readonly database:Database) {}
  prepare(sql:string){return new Statement(this.database,sql) as unknown as D1PreparedStatement;}
  async batch(statements:D1PreparedStatement[]){
    const batch=++this.batches;this.beforeBatch?.(batch);this.database.exec('BEGIN');
    try{const result=statements.map(s=>(s as unknown as Statement).runSync());this.database.exec('COMMIT');this.afterCommit?.(batch);return result;}
    catch(error){if(this.database.inTransaction)this.database.exec('ROLLBACK');throw error;}
  }
}
const encode=(v:unknown)=>new TextEncoder().encode(JSON.stringify(v));
const sha=(v:Uint8Array)=>createHash('sha256').update(v).digest('hex');
const textBytes=new TextEncoder().encode('原始附件\n');
const pdfBytes=new TextEncoder().encode('%PDF-1.7\nsynthetic');
const pngBytes=new Uint8Array([137,80,78,71,13,10,26,10,0]);
const owner='owner',token='synthetic-forward-copy-session';
const target={entityKind:'draft',folder:'drafts',id:'draft-1',addressId:'sender',domainId:'zone'};
const inbound={entityKind:'inbound',folder:'inbox',id:'email:original',addressId:'sender',domainId:'zone'};
const sent={entityKind:'message',folder:'sent',id:'sent-original',addressId:'sender',domainId:'zone'};
const session:WorkspaceContext={id:'session',userId:owner,profile:{name:'Owner',role:'Owner',email:'owner@example.test',
  company:'',location:'',timezone:'UTC',forwardingEnabled:false,signature:''},incomingSequence:0,createdAt:'',updatedAt:'',storage:'d1'};
const textId='original-001',pdfId='original-002',sentId='11111111-1111-4111-8111-111111111111';
const textKey='inbound/2026-12-29/original/attachments/'+textId+'/note.txt';
const pdfKey='inbound/2026-12-29/original/attachments/'+pdfId+'/report.pdf';
const sentKey='outbound/v1/2026-12-29/'+sentId+'/22222222-2222-4222-8222-222222222222.bin';
type Entry={bytes:Uint8Array;version:string;checksums:{sha256:ArrayBuffer};customMetadata:Record<string,string>;httpMetadata:R2HTTPMetadata};
class Bucket {
  entries=new Map<string,Entry>();puts=0;gets=0;heads=0;deletes=0;
  getKeys:string[]=[];putKeys:string[]=[];
  afterRead?:(key:string)=>void;onGet?:(key:string,e:Entry)=>void;onHead?:(key:string,e:Entry)=>void;
  onPut?:(key:string,e:Entry)=>void;corrupt?:(key:string,bytes:Uint8Array)=>Uint8Array;
  seed(key:string,bytes:Uint8Array,mime:string,metadata:Record<string,string>){
    const e={bytes:bytes.slice(),version:crypto.randomUUID(),checksums:{sha256:Uint8Array.from(Buffer.from(sha(bytes),'hex')).buffer},
      httpMetadata:{contentType:mime},customMetadata:{...metadata}};
    this.entries.set(key,e);return e;
  }
  shape(key:string,e:Entry){return{key,size:e.bytes.length,version:e.version,checksums:e.checksums,
    customMetadata:{...e.customMetadata},httpMetadata:{...e.httpMetadata}};}
  async head(key:string){this.heads++;const e=this.entries.get(key);if(!e)return null;this.onHead?.(key,e);return this.shape(key,e);}
  async get(key:string){this.gets++;this.getKeys.push(key);const e=this.entries.get(key);if(!e)return null;this.onGet?.(key,e);
    const bytes=this.corrupt?.(key,e.bytes.slice())??e.bytes.slice();
    const body=new ReadableStream<Uint8Array>({start:c=>{if(bytes.length)c.enqueue(bytes);c.close();this.afterRead?.(key);}});
    return {...this.shape(key,e),body,arrayBuffer:async()=>bytes.slice().buffer};}
  async put(key:string,bytes:Uint8Array,o:R2PutOptions){this.puts++;this.putKeys.push(key);expect(this.entries.has(key)).toBe(false);
    expect(o.onlyIf).toEqual({etagDoesNotMatch:'*'});expect(o.sha256).toBe(sha(bytes));
    const e=this.seed(key,bytes,(o.httpMetadata as R2HTTPMetadata).contentType!,o.customMetadata!);this.onPut?.(key,e);return this.shape(key,e);}
  async delete(){this.deletes++;throw new Error('never delete a source or compensate a failed write');}
}
type Pin={id:string;filename:string;contentType:string;size:number;sha256:string};
type Selection={ownerUserId:string;target:typeof target;revision:string;attachments:Pin[];updatedAt:string;bodyRevision:string|null;attachmentRevision:number};
type Choice={version:number;ownerUserId:string;target:typeof target;revision:string;attachment:Pin;copyRevision:string};
type Receipt={version:number;outcome:string;id:string;ownerUserId:string;action:string;attachmentId:string;requestSha256:string;attachmentRevision:number;operationId:string};
const op=()=>Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
const path='/api/workspace/composition/v1';
function targetPins(s:Selection){return{ownerUserId:s.ownerUserId,target:s.target,revision:s.revision,expectedUpdatedAt:s.updatedAt,
  bodyRevision:s.bodyRevision,attachmentRevision:s.attachmentRevision,attachments:s.attachments};}
function sourcePins(c:Choice){return{target:c.target,revision:c.revision,attachment:c.attachment,copyRevision:c.copyRevision};}
async function setup(){
  const database=new Database(':memory:');database.exec(readFileSync(new URL('../../../../schema.sql',import.meta.url),'utf8'));
  database.exec(`INSERT INTO workspace_users(id,login_email,name,role,email,company,location,timezone,forwarding_enabled,signature,incoming_sequence)
    VALUES('owner','owner@example.test','Owner','Owner','owner@example.test','','','UTC',0,'',0),
      ('foreign','foreign@example.test','Foreign','Owner','foreign@example.test','','','UTC',0,'',0);
    INSERT INTO workspace_owner VALUES(1,'owner');INSERT INTO workspace_schema_metadata VALUES('flaremail',50,'now');
    INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name) VALUES('zone','owner','example.test','zone','worker');
    INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,receive_enabled,send_enabled,routing_state)
      VALUES('sender','owner','zone','sender@example.test','sender','Sender',1,1,'active'),
        ('second','owner','zone','second@example.test','second','Second',1,1,'active');
    INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_name,from_email,to_email,subject,body,bcc_json)
      VALUES('draft-1','owner','sender','Sender','sender@example.test','','Fwd: Subject','Forward text','[]'),
        ('draft-2','owner','sender','Sender','sender@example.test','','Other draft','Other','[]'),
        ('draft-other','owner','second','Second','second@example.test','','Wrong identity','Other','[]');
    INSERT INTO email_messages(id,owner_user_id,"from","to","timestamp",subject,text_body,raw_key,mail_address_id,mail_domain_id,
      recipient_status,dedupe_key,idempotency_key,message_id) VALUES('original','owner','External <external@example.net>',
      'sender@example.test','2026-12-29T00:00:00Z','Original','Source body','private-raw','sender','zone','managed','synthetic','synthetic','<original@example.net>');
    INSERT INTO workspace_messages(id,user_id,folder,from_name,from_email,to_name,to_email,subject,preview,body,sent_at,
      labels_json,is_read,is_starred,sender_address_id,bcc_json,reply_to_json,cc_json)
      VALUES('sent-original','owner','sent','Sender','sender@example.test','Recipient','recipient@example.net','Sent','','Sent body',
      '2026-12-29T00:00:00Z','[]',1,0,'sender','[]','[]','[]');`);
  database.query("INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('session','owner',?,'2999-01-01T00:00:00Z')")
    .run(await hashSessionToken(token));
  const DB=new D1(database),bucket=new Bucket(),env={DB,BUCKET:bucket};
  const seed=(id:string,entity:string,kind:'inbound'|'message',filename:string,mime:string,bytes:Uint8Array,key:string)=>{
    database.query(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,disposition,updated_at)
      VALUES(?,'owner',?,?,?,?,?,?,'ready',?,'attachment','2026-12-29T00:00:00Z')`).run(id,entity,filename,mime,bytes.length,key,kind,sha(bytes));
    bucket.seed(key,bytes,mime,kind==='inbound'?{attachmentId:id,messageId:entity,sha256:sha(bytes)}:{attachmentId:id,lifecycle:'draft'});
  };
  seed(textId,'original','inbound','note.txt','text/plain',textBytes,textKey);
  seed(pdfId,'original','inbound','report.pdf','application/pdf',pdfBytes,pdfKey);
  seed(sentId,'sent-original','message','photo.png','image/png',pngBytes,sentKey);
  const call=async <E extends RequestEvent>(handler:(e:E)=>Response|Promise<Response>,subpath:string,input:unknown,
    options:{headers?:Record<string,string>;raw?:Uint8Array;query?:string;method?:string;session?:WorkspaceContext|null;token?:string}={})=>{
    const method=options.method??'POST',url=new URL('https://synthetic.example.test'+path+subpath+(options.query??''));
    const request=new Request(url,{method,headers:{'content-type':'application/json',...options.headers},
      ...(method==='GET'?{}:{body:options.raw!==undefined?new Uint8Array(options.raw).buffer:JSON.stringify(input)})});
    return handler({request,url,params:{},locals:{workspaceSession:options.session===null?undefined:options.session??session,
      workspaceSessionToken:options.token??token},platform:{env}} as unknown as E);
  };
  async function select(t=target){const r=await call(selectRoute,'/selection',{ownerUserId:owner,target:t});expect(r.status).toBe(200);
    return ((await r.json()) as {data:Selection}).data;}
  async function choose(t=inbound,id=pdfId){const s=await select(t);const r=await call(chooseRoute,'/attachments/copy/selection',
    {ownerUserId:owner,target:t,revision:s.revision,attachmentId:id});expect(r.status).toBe(200);return ((await r.json()) as {data:Choice}).data;}
  async function plan(t=inbound,id=pdfId,dest=target){return {...targetPins(await select(dest)),source:sourcePins(await choose(t,id)),operationId:op(),confirm:true};}
  const submit=(input:unknown,options:Parameters<typeof call>[3]={})=>call(copyRoute,'/attachments/copy',input,options);
  const receipt=(input:ReturnType<typeof targetPins>&{operationId:string},raw?:Uint8Array)=>call(receiptRoute,'/attachments',null,{method:'GET',
    query:'?entityKind=draft&folder=drafts&id='+input.target.id,headers:{'x-composition-operation-id':input.operationId,
      'x-composition-request-sha256':sha(raw??encode(input))}});
  const original=()=>({mail:database.query('SELECT * FROM email_messages').all(),sent:database.query('SELECT * FROM workspace_messages').all(),
    state:database.query('SELECT * FROM workspace_email_states').all(),files:database.query("SELECT * FROM workspace_attachments WHERE relation_type<>'draft' ORDER BY id").all(),
    objects:[textKey,pdfKey,sentKey].map(k=>structuredClone(bucket.entries.get(k))),deletes:bucket.deletes});
  const counts=()=>database.query(`SELECT (SELECT count(*) FROM workspace_attachments WHERE relation_type='draft' AND state='ready') ready,
    (SELECT count(*) FROM workspace_attachments WHERE relation_type='draft' AND state='delete_pending') pending,
    (SELECT count(*) FROM workspace_draft_file_operations) ledger,
    (SELECT count(*) FROM workspace_draft_file_operations WHERE updated_at IS NOT NULL) committed,
    (SELECT count(*) FROM workspace_delivery_attempts) deliveries`).get();
  const untouched={ready:0,pending:0,ledger:0,committed:0,deliveries:0};
  return {database,DB,bucket,call,select,choose,plan,submit,receipt,original,counts,untouched,seed};
}
async function ok(response:Response){expect(response.status).toBe(200);return ((await response.json()) as {data:{operation:Receipt}}).data.operation;}
async function reject(response:Response,status:number){expect(response.status).toBe(status);expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.text()).not.toMatch(/private-raw|outbound\/v1|inbound\/2026|Source body|synthetic-forward-copy-session/);}

describe('native forward file copy actual handlers',()=>{
  test('one-file metadata discovery then exact Inbox PDF and Sent image copies with fresh destination keys and historical add receipts',async()=>{
    const s=await setup(),before=s.original(),gets=s.bucket.gets;
    const choice=await s.choose();expect(choice).toMatchObject({version:1,ownerUserId:owner,target:inbound,attachment:{id:pdfId,filename:'report.pdf',contentType:'application/pdf',sha256:sha(pdfBytes)}});
    expect(choice.copyRevision).toMatch(/^fc1\.[0-9a-f]{64}$/u);expect(s.bucket.gets).toBe(gets);
    expect(JSON.stringify(choice)).not.toMatch(/private-raw|inbound\/2026|Source body|version.*uuid/);
    const command={...targetPins(await s.select()),source:sourcePins(choice),operationId:op(),confirm:true};
    const first=await ok(await s.submit(command));expect(first).toMatchObject({version:1,outcome:'committed',ownerUserId:owner,id:'draft-1',action:'add',
      attachmentRevision:1,operationId:command.operationId,requestSha256:sha(encode(command))});
    expect(first.attachmentId).not.toBe(pdfId);expect(await ok(await s.submit(command))).toEqual(first);
    expect(await ok(await s.receipt(command))).toEqual(first);
    const secondCommand=await s.plan(sent,sentId);const second=await ok(await s.submit(secondCommand));
    expect(second.attachmentRevision).toBe(2);
    expect(s.bucket.puts).toBe(2);expect(s.bucket.getKeys).toEqual([pdfKey,s.bucket.putKeys[0],sentKey,s.bucket.putKeys[1]]);
    const draft=(await s.select()).attachments;expect(draft).toEqual([
      {id:first.attachmentId,filename:'report.pdf',contentType:'application/pdf',size:pdfBytes.length,sha256:sha(pdfBytes)},
      {id:second.attachmentId,filename:'photo.png',contentType:'image/png',size:pngBytes.length,sha256:sha(pngBytes)}]);
    expect(s.bucket.putKeys[0]).not.toBe(pdfKey);expect(s.bucket.putKeys[1]).not.toBe(sentKey);
    expect(s.bucket.entries.get(s.bucket.putKeys[0]!)?.bytes).toEqual(pdfBytes);expect(s.bucket.entries.get(s.bucket.putKeys[1]!)?.bytes).toEqual(pngBytes);
    expect(s.original()).toEqual(before);expect(s.counts()).toEqual({ready:2,pending:0,ledger:2,committed:2,deliveries:0});
  });
  test('copies supported UTF-8 text without quoting or exposing plaintext and cannot cross-replay binary frame or another draft',async()=>{
    const s=await setup(),command=await s.plan(inbound,textId);const first=await ok(await s.submit(command));
    expect(s.bucket.entries.get(s.bucket.putKeys[0]!)?.bytes).toEqual(textBytes);
    const current=await s.select();const binary={...targetPins(current),operationId:command.operationId,change:{action:'add',filename:'local.txt',contentType:'text/plain',size:textBytes.length,sha256:sha(textBytes)}};
    const metadata=encode(binary),frame=new Uint8Array(4+metadata.length+textBytes.length);new DataView(frame.buffer).setUint32(0,metadata.length);frame.set(metadata,4);frame.set(textBytes,4+metadata.length);
    await reject(await s.call(binaryRoute,'/attachments',null,{raw:frame,headers:{'content-type':'application/octet-stream'}}),409);
    const other=await s.plan(inbound,textId,{...target,id:'draft-2'});
    await reject(await s.submit({...other,operationId:command.operationId}),409);
    await reject(await s.submit({...command,source:{...command.source,attachment:{...command.source.attachment,filename:'other.txt'}}}),409);
    expect(s.bucket.puts).toBe(1);expect((await s.select()).attachments[0]?.id).toBe(first.attachmentId);
  });
  test('binary add ledger cannot be replayed as a forward copy, regardless of exact destination refresh',async()=>{
    const s=await setup(),current=await s.select();const operationId=op();
    const binary={...targetPins(current),operationId,change:{action:'add',filename:'manual.txt',contentType:'text/plain',size:textBytes.length,sha256:sha(textBytes)}};
    const metadata=encode(binary),frame=new Uint8Array(4+metadata.length+textBytes.length);new DataView(frame.buffer).setUint32(0,metadata.length);frame.set(metadata,4);frame.set(textBytes,4+metadata.length);
    expect((await ok(await s.call(binaryRoute,'/attachments',null,{raw:frame,headers:{'content-type':'application/octet-stream'}}))).action).toBe('add');
    const command=await s.plan();await reject(await s.submit({...command,operationId}),409);
    expect(s.bucket.puts).toBe(1);expect(s.counts()).toEqual({ready:1,pending:0,ledger:1,committed:1,deliveries:0});
  });
  test('rejects ineligible source or destination identity, malformed selectors and missing confirmation before reads',async()=>{
    const s=await setup(),command=await s.plan(),gets=s.bucket.gets;
    await reject(await s.submit({...command,confirm:false}),400);
    await reject(await s.submit({...command,ownerUserId:'foreign'}),400);
    await reject(await s.submit(command,{session:null}),401);
    await reject(await s.submit(command,{token:'wrong'}),409);
    for(const source of [{...command.source,target:{...inbound,folder:'trash'}},{...command.source,target:target},
      {...command.source,copyRevision:'fc1.bad'},{...command.source,attachment:{...command.source.attachment,filename:'../other'}},
      {...command.source,attachment:{...command.source.attachment,bytes:'encoded'}}]) await reject(await s.submit({...command,source}),400);
    const other=await s.select({...target,id:'draft-other',addressId:'second'});
    await reject(await s.submit({...command,...targetPins(other)}),409);
    const malformedOptions:NonNullable<Parameters<typeof s.submit>[1]>[]=[{query:'?source=other'},
      {headers:{range:'bytes=0-1'}},{headers:{'content-encoding':'gzip'}},
      {headers:{'x-composition-operation-id':op()}},{raw:new Uint8Array([0xef,0xbb,0xbf,0x7b,0x7d])}];
    for(const opts of malformedOptions) await reject(await s.submit(command,opts),400);
    const bad=JSON.stringify(command).replace('\"source\":','\"source\":{},\"so\\u0075rce\":');
    await reject(await s.submit(command,{raw:new TextEncoder().encode(bad)}),400);
    await reject(await s.submit(command,{raw:new Uint8Array(16385).fill(32)}),413);
    expect(s.bucket.gets).toBe(gets);expect(s.counts()).toEqual(s.untouched);
  });
  test('source proof is bound to selected bytes version and exact revision; no fallback when source becomes unavailable',async()=>{
    const s=await setup(),command=await s.plan(),gets=s.bucket.gets;
    const updates=["UPDATE email_messages SET text_body='changed'","UPDATE email_messages SET owner_user_id='foreign'",
      "INSERT INTO workspace_email_states(user_id,email_message_id,archived_at) VALUES('owner','original','now')",
      "INSERT INTO workspace_email_states(user_id,email_message_id,deleted_at) VALUES('owner','original','now')",
      "INSERT INTO workspace_email_states(user_id,email_message_id,quarantined_at) VALUES('owner','original','now')",
      "UPDATE workspace_attachments SET state='delete_pending' WHERE id='original-002'","UPDATE workspace_attachments SET inline=1 WHERE id='original-002'",
      "UPDATE workspace_attachments SET content_id='cid:x' WHERE id='original-002'","UPDATE workspace_attachments SET filename='other.pdf' WHERE id='original-002'",
      "UPDATE workspace_attachments SET r2_key='foreign/key' WHERE id='original-002'"];
    for(const sql of updates){s.database.exec('SAVEPOINT source_drift;'+sql);await reject(await s.submit(command),409);s.database.exec('ROLLBACK TO source_drift;RELEASE source_drift');}
    const object=s.bucket.entries.get(pdfKey)!;const version=object.version;object.version='other';await reject(await s.submit(command),409);object.version=version;
    for(const patch of [{copyRevision:'fc1.'+'0'.repeat(64)},{revision:'0'.repeat(64)},{attachment:{...command.source.attachment,sha256:'0'.repeat(64)}},
      {attachment:{...command.source.attachment,id:textId}}]) await reject(await s.submit({...command,source:{...command.source,...patch}}),409);
    expect(s.bucket.gets).toBe(gets);expect(s.counts()).toEqual(s.untouched);
  });
  test('metadata proof fails closed if source scope or capability is withdrawn during final object HEAD',async()=>{
    for(const [sql,status] of [["UPDATE workspace_sessions SET revoked_at='now'",409],
      ["INSERT INTO workspace_email_states(user_id,email_message_id,archived_at) VALUES('owner','original','now')",409],
      ['UPDATE workspace_schema_metadata SET schema_version=49',503],['DROP INDEX idx_draft_file_owner',503]] as const){
      const s=await setup(),selected=await s.select(inbound);let heads=0;
      s.bucket.onHead=key=>{if(key===pdfKey&&++heads===2)s.database.exec(sql);};
      const result=await s.call(chooseRoute,'/attachments/copy/selection',{ownerUserId:owner,target:inbound,revision:selected.revision,attachmentId:pdfId});
      await reject(result,status);expect(s.bucket.gets).toBe(0);expect(s.counts()).toEqual(s.untouched);
    }
  });
  test('refuses shared/unsafe attachment states at proof selection and incompatible formats',async()=>{
    const s=await setup();
    const select=async(id:string)=>{const t=await s.select(inbound);return s.call(chooseRoute,'/attachments/copy/selection',{ownerUserId:owner,target:inbound,revision:t.revision,attachmentId:id});};
    s.database.query(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,disposition)
      VALUES('shared','foreign','foreign','other.pdf','application/pdf',?,?,'message','ready',?,'attachment')`).run(pdfBytes.length,pdfKey,sha(pdfBytes));
    await reject(await select(pdfId),409);s.database.exec("DELETE FROM workspace_attachments WHERE id='shared'");
    for(const sql of ["UPDATE workspace_attachments SET disposition='inline' WHERE id='original-002'",
      "UPDATE workspace_attachments SET delete_after='future' WHERE id='original-002'","UPDATE workspace_attachments SET state='failed' WHERE id='original-002'",
      "UPDATE workspace_attachments SET sha256=NULL WHERE id='original-002'", "UPDATE workspace_attachments SET r2_key='legacy/key' WHERE id='original-002'"]){
      s.database.exec('SAVEPOINT bad;'+sql);await reject(await select(pdfId),409);s.database.exec('ROLLBACK TO bad;RELEASE bad');}
    const unsafeId='original-003',unsafeKey='inbound/2026-12-29/original/attachments/'+unsafeId+'/bad.html';
    s.seed(unsafeId,'original','inbound','bad.html','text/html',new TextEncoder().encode('<script></script>'),unsafeKey);
    await reject(await select(unsafeId),415);expect(s.bucket.gets).toBe(0);expect(s.counts()).toEqual(s.untouched);
  });
  test('rejects corrupt source bytes, malformed actual signature and GET or HEAD metadata before reserving any destination',async()=>{
    const s=await setup(),command=await s.plan();
    for(const corrupt of [(bytes:Uint8Array)=>{bytes[0]^=1;return bytes;},(bytes:Uint8Array)=>bytes.slice(1),
      (bytes:Uint8Array)=>new Uint8Array(bytes.length+1)]){
      s.bucket.corrupt=(k,b)=>k===pdfKey?corrupt(b):b;await reject(await s.submit(command),409);}
    s.bucket.corrupt=undefined;
    const original=structuredClone(s.bucket.entries.get(pdfKey)!);
    for(const alter of [(e:Entry)=>{e.version='changed';},(e:Entry)=>{e.customMetadata.messageId='wrong';},
      (e:Entry)=>{e.customMetadata.sha256='0'.repeat(64);},(e:Entry)=>{e.customMetadata.attachmentId='other';},
      (e:Entry)=>{e.customMetadata.lifecycle='draft';},(e:Entry)=>{e.httpMetadata.contentEncoding='gzip';},
      (e:Entry)=>{e.httpMetadata.contentType='text/html';},(e:Entry)=>{e.checksums.sha256=new Uint8Array(32).buffer;}]){
      s.bucket.entries.set(pdfKey,structuredClone(original));s.bucket.onGet=(k,e)=>{if(k===pdfKey)alter(e);};
      await reject(await s.submit(command),409);}
    s.bucket.onGet=undefined;s.bucket.entries.set(pdfKey,original);
    const invalid=new TextEncoder().encode('not a PDF');s.database.query("UPDATE workspace_attachments SET size=?,sha256=? WHERE id='original-002'").run(invalid.length,sha(invalid));
    s.bucket.seed(pdfKey,invalid,'application/pdf',{attachmentId:pdfId,messageId:'original',sha256:sha(invalid)});
    await reject(await s.submit(await s.plan()),415);
    const binary=new Uint8Array([255,0]);s.database.query("UPDATE workspace_attachments SET size=?,sha256=? WHERE id='original-001'").run(binary.length,sha(binary));
    s.bucket.seed(textKey,binary,'text/plain',{attachmentId:textId,messageId:'original',sha256:sha(binary)});
    await reject(await s.submit(await s.plan(inbound,textId)),415);
    expect(s.counts()).toEqual(s.untouched);expect(s.bucket.puts).toBe(0);expect(s.bucket.deletes).toBe(0);
  });
  test('rejects destination stale metadata, capacity and different selected refs before creating another copy',async()=>{
    const s=await setup(),command=await s.plan();const first=await ok(await s.submit(command));
    await reject(await s.submit({...command,operationId:op()}),409);
    const updated=await s.plan(inbound,textId);await reject(await s.submit({...updated,attachments:[]}),409);
    await reject(await s.submit({...updated,attachments:[{...updated.attachments[0],filename:'other.pdf'}]}),409);
    for(let i=0;i<9;i++){await ok(await s.submit(await s.plan(inbound,textId)));}
    const capacity=await s.plan(inbound,textId);await reject(await s.submit(capacity),409);
    expect(s.counts()).toEqual({ready:10,pending:0,ledger:10,committed:10,deliveries:0});
    expect(s.bucket.puts).toBe(10);expect((await s.select()).attachments[0]?.id).toBe(first.attachmentId);
  });
  test('enforces total bytes and rejects drift of an already attached destination file',async()=>{
    const s=await setup();const id='original-003',key='inbound/2026-12-29/original/attachments/'+id+'/large.pdf';
    const bytes=new Uint8Array(8*1024*1024);bytes.set(new TextEncoder().encode('%PDF-1.7'));
    s.seed(id,'original','inbound','large.pdf','application/pdf',bytes,key);
    await ok(await s.submit(await s.plan(inbound,id)));
    const over=await s.plan(inbound,id);await reject(await s.submit(over),409);
    const originalKey=s.bucket.putKeys[0]!,entry=s.bucket.entries.get(originalKey)!;
    const command=await s.plan(inbound,textId);s.bucket.onPut=()=>{entry.version='dest-overwritten';};
    await reject(await s.submit(command),409);
    expect(s.counts()).toEqual({ready:1,pending:1,ledger:2,committed:1,deliveries:0});expect(s.bucket.deletes).toBe(0);
  });
  test('refuses an archived Sent source even with a previously valid copy proof',async()=>{
    const s=await setup(),command=await s.plan(sent,sentId);s.database.exec("UPDATE workspace_messages SET archived_at='now' WHERE id='sent-original'");
    await reject(await s.submit(command),409);expect(s.counts()).toEqual(s.untouched);expect(s.bucket.puts).toBe(0);
  });
  test('dual reserve transaction rejects late source or destination change without reservation or R2 put',async()=>{
    for(const sql of ["UPDATE email_messages SET subject='late-source'","UPDATE workspace_attachments SET filename='late.pdf' WHERE id='original-002'",
      "UPDATE workspace_drafts SET body='late-destination' WHERE id='draft-1'","UPDATE mail_addresses SET send_enabled=0 WHERE id='sender'",
      "UPDATE workspace_schema_metadata SET schema_version=49","DROP INDEX idx_draft_file_owner","DROP TRIGGER composition_attachment_insert"]){
      const s=await setup(),command=await s.plan();s.DB.beforeBatch=n=>{if(n===1)s.database.exec(sql);};
      const response=await s.submit(command);expect([409,503]).toContain(response.status);expect(s.counts()).toEqual(s.untouched);expect(s.bucket.puts).toBe(0);
    }
  });
  test('dual final transaction rejects late source or destination change, preserves original and pending delayed cleanup only',async()=>{
    for(const sql of ["UPDATE email_messages SET subject='late-source'","UPDATE workspace_attachments SET filename='late.pdf' WHERE id='original-002'",
      "UPDATE workspace_drafts SET body='late-destination' WHERE id='draft-1'","UPDATE mail_addresses SET send_enabled=0 WHERE id='sender'",
      "UPDATE workspace_schema_metadata SET schema_version=49","DROP INDEX idx_draft_file_owner","DROP TRIGGER composition_attachment_update"]){
      const s=await setup(),command=await s.plan();s.DB.beforeBatch=n=>{if(n===2)s.database.exec(sql);};
      const response=await s.submit(command);expect([409,503]).toContain(response.status);expect(s.counts()).toEqual({ready:0,pending:1,ledger:1,committed:0,deliveries:0});
      expect(s.bucket.puts).toBe(1);expect(s.bucket.deletes).toBe(0);expect(s.bucket.entries.get(pdfKey)?.bytes).toEqual(pdfBytes);
      expect(s.database.query("SELECT delete_after FROM workspace_attachments WHERE relation_type='draft'").get()).toMatchObject({delete_after:expect.any(String)});
    }
  });
  test('rechecks source and destination R2 versions plus actual destination readback metadata after upload',async()=>{
    for(const fault of ['source-drift','destination-get','destination-head','source-read-drift']){
      const s=await setup(),command=await s.plan();
      if(fault==='source-drift')s.bucket.onPut=()=>{s.bucket.entries.get(pdfKey)!.version='new';};
      if(fault==='destination-get')s.bucket.onGet=(k,e)=>{if(k.startsWith('outbound/')&&k!==sentKey)e.customMetadata.lifecycle='sent';};
      if(fault==='destination-head')s.bucket.onHead=(k,e)=>{if(k.startsWith('outbound/')&&k!==sentKey)e.httpMetadata.contentEncoding='gzip';};
      if(fault==='source-read-drift')s.bucket.afterRead=k=>{if(k===pdfKey)s.bucket.entries.get(pdfKey)!.version='new';};
      await reject(await s.submit(command),409);expect(s.bucket.deletes).toBe(0);expect(s.bucket.entries.get(pdfKey)?.bytes).toEqual(pdfBytes);
      expect(s.counts()).toEqual(fault==='source-read-drift'?s.untouched:{ready:0,pending:1,ledger:1,committed:0,deliveries:0});
    }
  });
  test('same operation id converges once; lost reserve ack freezes and lost final ack allows only receipt lookup',async()=>{
    const same=await setup(),command=await same.plan();const responses=await Promise.all([same.submit(command),same.submit(command)]);
    const successes=responses.filter(r=>r.status===200);expect(successes.length).toBeGreaterThan(0);expect(responses.every(r=>[200,503,409].includes(r.status))).toBe(true);
    const winner=await ok(await same.receipt(command));expect(winner.action).toBe('add');expect(same.bucket.puts).toBe(1);
    expect(same.counts()).toEqual({ready:1,pending:0,ledger:1,committed:1,deliveries:0});
    const reserve=await setup(),reserveCommand=await reserve.plan();reserve.DB.afterCommit=n=>{if(n===1)throw new Error('lost ack');};
    await reject(await reserve.submit(reserveCommand),503);const gets=reserve.bucket.gets;await reject(await reserve.submit(reserveCommand),503);
    expect(reserve.bucket.gets).toBe(gets);expect(reserve.bucket.puts).toBe(0);await reject(await reserve.receipt(reserveCommand),404);
    expect(reserve.counts()).toEqual({ready:0,pending:1,ledger:1,committed:0,deliveries:0});
    const final=await setup(),finalCommand=await final.plan();const prepare=final.DB.prepare.bind(final.DB);
    final.DB.afterCommit=n=>{if(n===2){final.DB.prepare=()=>{throw new Error('db unavailable');};throw new Error('lost final ack');}};
    await reject(await final.submit(finalCommand),503);final.DB.prepare=prepare;
    const result=await ok(await final.receipt(finalCommand));expect(result.outcome).toBe('committed');expect(final.bucket.puts).toBe(1);
    expect(final.counts()).toEqual({ready:1,pending:0,ledger:1,committed:1,deliveries:0});
  });
  test('schema 43 and 49 unavailable; all supported 50–52 use same ledger with no deployment or source mutations',async()=>{
    for(const version of [43,49,50,51,52]){
      const s=await setup(),command=await s.plan(),before=s.original();s.database.exec('UPDATE workspace_schema_metadata SET schema_version='+version);
      if(version<50){await reject(await s.submit(command),503);expect(s.counts()).toEqual(s.untouched);}
      else {await ok(await s.submit(command));expect(s.counts()).toEqual({ready:1,pending:0,ledger:1,committed:1,deliveries:0});}
      expect(s.original()).toEqual(before);
    }
  });
});
