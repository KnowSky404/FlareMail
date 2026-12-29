import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import { hashSessionToken } from '$lib/server/auth/token';
import { PATCH as editDraft } from '../../../routes/api/workspace/composition/v1/+server';
import { POST as selection } from '../../../routes/api/workspace/composition/v1/selection/+server';
import { POST as fileChange } from '../../../routes/api/workspace/composition/v1/attachments/+server';
import { POST as download } from '../../../routes/api/workspace/composition/v1/attachments/export/+server';
import type { WorkspaceContext } from './shared';

class Statement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly db: Database,private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.db.query(this.sql).get(...this.values) as T|null) ?? null; }
  async all<T>() { return { success:true,results:this.db.query(this.sql).all(...this.values) as T[] }; }
  runSync() { const results = this.db.query(this.sql).all(...this.values); return { success:true,results,
    meta:{ changes:Number((this.db.query('SELECT changes() AS n').get() as { n:number }).n) } }; }
  async run() { return this.runSync(); }
}
class D1 {
  writes=0;
  constructor(readonly database: Database) {}
  prepare(sql: string) { return new Statement(this.database,sql) as unknown as D1PreparedStatement; }
  async batch(statements: D1PreparedStatement[]) {
    this.writes++;
    this.database.exec('BEGIN');
    try {
      const results=statements.map(s => (s as unknown as Statement).runSync());
      this.database.exec('COMMIT');
      return results;
    } catch (error) { if (this.database.inTransaction) this.database.exec('ROLLBACK'); throw error; }
  }
}
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const json = (value: unknown) => JSON.stringify(value);
const firstPayload = new Uint8Array([0,255,3,128]);
const secondPayload = new TextEncoder().encode('草稿文件');
const target = { entityKind:'draft',folder:'drafts',id:'draft-1',addressId:'sender',domainId:'zone' };
const owner = 'owner';
const token = 'synthetic-draft-export-token';
const session: WorkspaceContext = { id:'session',userId:owner,profile:{ name:'Owner',role:'Owner',email:'owner@example.test',
  company:'',location:'',timezone:'UTC',forwardingEnabled:false,signature:'' },incomingSequence:0,createdAt:'',updatedAt:'',storage:'d1' };

type Pin = { id:string;filename:string;contentType:string;size:number;sha256:string };
type Select = { ownerUserId:string;target:typeof target;revision:string;updatedAt:string;bodyRevision:string|null;
  attachmentRevision:number;attachments:Pin[] };
type ObjectEntry = { bytes:Uint8Array;version:string;checksums:{sha256:ArrayBuffer};customMetadata:Record<string,string>;httpMetadata:R2HTTPMetadata };
class Bucket {
  objects = new Map<string,ObjectEntry>();
  puts=0; gets=0; deletes=0; heads=0;
  onHead?: (key:string,entry:ObjectEntry) => void;
  onGet?: (key:string,entry:ObjectEntry) => void;
  changeGet?: (bytes:Uint8Array) => Uint8Array;
  afterRead?: () => void;
  async put(key:string,bytes:Uint8Array,options:R2PutOptions) {
    this.puts++;
    expect(this.objects.has(key)).toBe(false);
    expect(options.sha256).toBe(sha(bytes));
    const entry: ObjectEntry = { bytes:bytes.slice(),version:crypto.randomUUID(),checksums:{sha256:Uint8Array.from(Buffer.from(sha(bytes),'hex')).buffer},
      customMetadata:{...options.customMetadata},httpMetadata:{...(options.httpMetadata as R2HTTPMetadata)} };
    this.objects.set(key,entry);
    return this.object(key,entry);
  }
  object(key:string,entry:ObjectEntry) {
    return { key,version:entry.version,size:entry.bytes.length,checksums:entry.checksums,
      customMetadata:{...entry.customMetadata},httpMetadata:{...entry.httpMetadata} };
  }
  async head(key:string) {
    this.heads++;
    const entry=this.objects.get(key);
    if (!entry) return null;
    this.onHead?.(key,entry);
    return this.object(key,entry);
  }
  async get(key:string) {
    this.gets++;
    const entry=this.objects.get(key);
    if (!entry) return null;
    this.onGet?.(key,entry);
    const bytes = this.changeGet?.(entry.bytes.slice()) ?? entry.bytes.slice();
    const body=new ReadableStream<Uint8Array>({ start:controller => {
      if (bytes.length) controller.enqueue(bytes);
      controller.close();
      this.afterRead?.();
    } });
    return { ...this.object(key,entry),body,arrayBuffer:async()=>bytes.slice().buffer };
  }
  async delete() { this.deletes++; throw new Error('unexpected delete'); }
}

const path = '/api/workspace/composition/v1';
async function setup() {
  const database=new Database(':memory:');
  database.exec(readFileSync(new URL('../../../../schema.sql',import.meta.url),'utf8'));
  database.exec(`INSERT INTO workspace_users(id,login_email,name,role,email,company,location,timezone,forwarding_enabled,signature,incoming_sequence)
    VALUES('owner','owner@example.test','Owner','Owner','owner@example.test','','','UTC',0,'',0),
      ('foreign','foreign@example.test','Foreign','Owner','foreign@example.test','','','UTC',0,'',0);
    INSERT INTO workspace_owner VALUES(1,'owner');
    INSERT INTO workspace_schema_metadata VALUES('flaremail',50,'now');
    INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,worker_name) VALUES('zone','owner','example.test','zone','worker');
    INSERT INTO mail_addresses(id,owner_user_id,domain_id,email,local_part,display_name,receive_enabled,send_enabled,routing_state)
      VALUES('sender','owner','zone','sender@example.test','sender','Sender',1,1,'active'),
      ('second','owner','zone','second@example.test','second','Second',1,1,'active');
    INSERT INTO workspace_drafts(id,user_id,sender_address_id,from_name,from_email,to_email,subject,body,bcc_json)
      VALUES('draft-1','owner','sender','Sender','sender@example.test','friend@example.test','Subject','Private body',
        '[{"name":"Secret","email":"hidden@example.test"}]');`);
  database.query("INSERT INTO workspace_sessions(id,user_id,token_hash,expires_at) VALUES('session','owner',?,'2999-01-01T00:00:00Z')")
    .run(await hashSessionToken(token));
  const DB=new D1(database), bucket=new Bucket();
  const env={DB,BUCKET:bucket};
  const call=async <E extends RequestEvent>(handler:(event:E)=>Response|Promise<Response>,subpath:string,input:unknown, options:{headers?:Record<string,string>;raw?:Uint8Array;
    query?:string;session?:WorkspaceContext|null;token?:string;method?:string;contentType?:string}={}) => {
    const h=new Headers({'content-type':options.contentType??'application/json',...options.headers});
    const url=new URL('https://synthetic.example.test'+path+subpath+(options.query??''));
    const method=options.method??'POST';
    const request=new Request(url,{ method,headers:h,...(method==='GET'||method==='HEAD'?{}:{ body: options.raw !== undefined
      ? new Uint8Array(options.raw).buffer : typeof input==='string' ? input : json(input) }) });
    return handler({ request,url,params:{},locals:{ workspaceSession:options.session===null?undefined:options.session??session,
      workspaceSessionToken:options.token??token },platform:{env} } as unknown as E);
  };
  const select=async () => {
    const response=await call(selection,'/selection',{ownerUserId:owner,target});
    expect(response.status).toBe(200);
    return ((await response.json()) as {data:Select}).data;
  };
  const pins = (s:Select) => ({ownerUserId:s.ownerUserId,target:s.target,revision:s.revision,expectedUpdatedAt:s.updatedAt,
    bodyRevision:s.bodyRevision,attachmentRevision:s.attachmentRevision,attachments:s.attachments});
  async function add(data:Uint8Array,filename:string,contentType='application/octet-stream') {
    const s=await select();
    const add={...pins(s),operationId:Math.floor(Date.now()/1000)+'.'+crypto.randomUUID(),change:{action:'add',filename,contentType,size:data.length,sha256:sha(data)}};
    const meta=new TextEncoder().encode(json(add)),frame=new Uint8Array(4+meta.length+data.length);
    new DataView(frame.buffer).setUint32(0,meta.length);frame.set(meta,4);frame.set(data,4+meta.length);
    const response=await call(fileChange,'/attachments',null,{raw:frame,contentType:'application/octet-stream'});
    expect(response.status).toBe(200);
    return ((await response.json()) as { data:{operation:{attachmentId:string}} }).data.operation.attachmentId;
  }
  const first=await add(firstPayload,'测试🙂.bin');
  const second=await add(secondPayload,"O'Brien (草稿).txt",'text/plain');
  const selected=await select();
  const input={ ...pins(selected),attachmentId:first };
  const post=(patch:Record<string,unknown>={},options:Parameters<typeof call>[3]={}) => call(download,'/attachments/export',{...input,...patch},options);
  const key = (id=first) => (database.query('SELECT r2_key AS k FROM workspace_attachments WHERE id=?').get(id) as {k:string}).k;
  const snapshot=()=>({drafts:database.query('SELECT * FROM workspace_drafts ORDER BY id').all(),
    attachments:database.query('SELECT * FROM workspace_attachments ORDER BY id').all(),
    receipts:database.query('SELECT * FROM workspace_draft_file_operations ORDER BY operation_id').all(),
    compositions:database.query('SELECT * FROM workspace_composition_operations').all(),
    deliveries:database.query('SELECT * FROM workspace_delivery_attempts').all(),
    messages:database.query('SELECT * FROM workspace_messages').all(),writes:DB.writes,puts:bucket.puts,deletes:bucket.deletes });
  return { database,bucket,DB,call,select,pins,add,post,input,first,second,key,snapshot };
}

async function rejected(response:Response,status:number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(response.headers.get('content-digest')).toBeNull();
  expect(response.headers.get('x-attachment-id')).toBeNull();
  const text=await response.text();
  expect(text).not.toMatch(/outbound\/v1|Private body|hidden@example\.test|synthetic-draft-export-token/);
}

describe('typed draft attachment export actual API handler',() => {
  test('downloads exact chosen bytes and safe complete headers using actual typed add/selection routes',async () => {
    const {post,snapshot,first,second,input}=await setup(), before=snapshot();
    const response=await post();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-length')).toBe(String(firstPayload.length));
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="___.bin"; filename*=UTF-8''${encodeURIComponent('测试🙂.bin')}`);
    expect(response.headers.get('x-attachment-id')).toBe(first);
    expect(response.headers.get('x-attachment-revision')).toBe('d1.'+input.revision);
    expect(response.headers.get('content-digest')).toBe('sha-256=:'+Buffer.from(sha(firstPayload),'hex').toString('base64')+':');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(firstPayload);
    const next=await post({attachmentId:second});
    expect(next.status).toBe(200);
    expect(next.headers.get('content-disposition')).toContain("filename*=UTF-8''O%27Brien%20%28");
    expect(new Uint8Array(await next.arrayBuffer())).toEqual(secondPayload);
    expect(snapshot()).toEqual(before);
  });

  test('supports zero bytes, maximum size and long Unicode names without partial escapes',async()=>{
    const state=await setup();
    const name='中'.repeat(82)+'.txt';
    const empty=await state.add(new Uint8Array(),name,'text/plain');
    const current=await state.select();
    const result=await state.post({...state.pins(current),attachmentId:empty});
    expect(result.status).toBe(200);
    expect(result.headers.get('content-length')).toBe('0');
    expect(result.headers.get('content-disposition')).toEndWith("filename*=UTF-8''"+encodeURIComponent(name));
    expect((await result.arrayBuffer()).byteLength).toBe(0);
    const largest=new Uint8Array(8*1024*1024).fill(0x5a);
    const full=await state.add(largest,'large.bin');
    const after=await state.select();
    const loaded=await state.post({...state.pins(after),attachmentId:full});
    expect(loaded.status).toBe(200);
    expect(loaded.headers.get('content-length')).toBe(String(largest.length));
    expect(sha(new Uint8Array(await loaded.arrayBuffer()))).toBe(sha(largest));
  });

  test('rejects old schemas and missing attachment storage before any object read',async()=>{
    const {database,bucket,post}=await setup();
    const gets=bucket.gets,heads=bucket.heads;
    for (const version of [43,48,49,57]) {
      database.exec('UPDATE workspace_schema_metadata SET schema_version='+version);
      await rejected(await post(),503);
    }
    expect(bucket.gets).toBe(gets);expect(bucket.heads).toBe(heads);
    for (const version of [50,51,52,53,54,55,56]) {
      database.exec('UPDATE workspace_schema_metadata SET schema_version='+version);
      const result=await post();expect(result.status).toBe(200);await result.arrayBuffer();
    }
    expect(bucket.gets).toBe(gets+7);
    const currentGets=bucket.gets,currentHeads=bucket.heads;
    database.exec('DROP INDEX idx_draft_file_owner');
    await rejected(await post(),503);
    expect(bucket.gets).toBe(currentGets);expect(bucket.heads).toBe(currentHeads);
  });

  test('pins the actual split body object version without reading body bytes during attachment export',async()=>{
    const {call,select,pins,post,bucket,database,first,snapshot}=await setup();
    const original=await select();
    const patch={...pins(original),attachmentIds:original.attachments.map(f=>f.id),operationId:Math.floor(Date.now()/1000)+'.'+crypto.randomUUID(),
      patch:{body:'synthetic body '.repeat(20000)}};
    const {attachments:_,...command}=patch;
    const stored=await call(editDraft,'',command,{method:'PATCH'});
    expect(stored.status).toBe(200);
    const selected=await select();expect(selected.bodyRevision).toBeTruthy();
    const bodyKey=(database.query('SELECT r2_key AS k FROM mail_body_objects WHERE id=?').get(selected.bodyRevision) as {k:string}).k;
    const gets=bucket.gets,before=snapshot();
    const result=await post({...pins(selected),attachmentId:first});
    expect(result.status).toBe(200);expect(new Uint8Array(await result.arrayBuffer())).toEqual(firstPayload);
    expect(bucket.gets).toBe(gets+1);expect(snapshot()).toEqual(before);
    const body=bucket.objects.get(bodyKey)!;const version=body.version;
    bucket.afterRead=()=>{body.version='body-after-read';};
    await rejected(await post({...pins(selected),attachmentId:first}),409);
    body.version=version;bucket.afterRead=undefined;
    expect(snapshot()).toEqual(before);
  });

  test('honors only exact Owner current session, draft and managed identity',async()=>{
    const {post,bucket,database,snapshot}=await setup(), before=snapshot(), gets=bucket.gets;
    await rejected(await post({}, {session:null}),401);
    await rejected(await post({ownerUserId:'foreign'}),400);
    await rejected(await post({}, {token:'different'}),409);
    await rejected(await post({target:{...target,entityKind:'message',folder:'sent'}}),400);
    await rejected(await post({target:{...target,id:'other-draft'}}),409);
    await rejected(await post({target:{...target,addressId:'second'}}),409);
    await rejected(await post({attachmentId:'wrong-file'}),409);
    const changes=["UPDATE workspace_sessions SET revoked_at='now'","UPDATE mail_addresses SET send_enabled=0 WHERE id='sender'",
      "UPDATE mail_domains SET enabled=0","UPDATE workspace_drafts SET deleted_at='now'","UPDATE workspace_drafts SET user_id='foreign'"];
    for (const change of changes) {
      database.exec('SAVEPOINT alter_row;'+change);
      await rejected(await post(),409);
      database.exec('ROLLBACK TO alter_row;RELEASE alter_row');
    }
    expect(bucket.gets).toBe(gets);expect(snapshot()).toEqual(before);
  });

  test('strict JSON, ordered metadata and header pins, rejects old proof/range/conditional headers',async()=>{
    const {post,input,bucket,snapshot}=await setup(), before=snapshot(), gets=bucket.gets;
    const malformed=[{extra:true},{attachmentId:1},{revision:'0'},{attachmentRevision:-1},{attachmentRevision:1.2},
      {attachmentRevision:9007199254740992},{attachmentRevision:'1'},{bodyRevision:4},{attachments:[input.attachments[0],input.attachments[0]]},
      {attachments:[{...input.attachments[0],filename:'../x'},input.attachments[1]]},
      {attachments:[{...input.attachments[0],filename:'\u2028x'},input.attachments[1]]},
      {attachments:[{...input.attachments[0],size:-1},input.attachments[1]]},
      {attachments:[{...input.attachments[0],contentType:'text/plain;evil'},input.attachments[1]]}];
    for (const m of malformed) await rejected(await post(m),400);
    const stale=[{revision:'0'.repeat(64)},{expectedUpdatedAt:'other'},{attachmentRevision:999},{bodyRevision:'old'},
      {attachments:input.attachments.slice(0,1)},{attachments:input.attachments.slice().reverse()},
      {attachments:[{...input.attachments[0],sha256:'0'.repeat(64)},input.attachments[1]]},
      {attachments:[{...input.attachments[0],filename:'other.bin'},input.attachments[1]]},
      {attachments:[{...input.attachments[0],size:5},input.attachments[1]]},
      {attachments:[{...input.attachments[0],contentType:'text/plain'},input.attachments[1]]}];
    for (const m of stale) await rejected(await post(m),409);
    const encoded = new TextEncoder();
    for (const text of ['\ufeff'+json(input),json(input).replace('"revision":','"revision":"x","revi\\u0073ion":'),
      json(input).slice(0,-1)+',}','{"ownerUserId":"owner"}']) await rejected(await post({}, {raw:encoded.encode(text)}),400);
    await rejected(await post({}, {raw:new Uint8Array([0xff,0xfe])}),400);
    await rejected(await post({}, {raw:encoded.encode(' '.repeat(16385))}),413);
    await rejected(await post({}, {headers:{'content-length':'1'}}),400);
    await rejected(await post({}, {query:'?mode=metadata'}),400);
    await rejected(await post({}, {method:'GET'}),400);
    for (const contentType of ['application/octet-stream','application/json; charset=utf-16','application/vnd.test+json']) {
      await rejected(await post({}, {contentType}),415);
    }
    for (const name of ['content-encoding','range','if-range','if-match','if-none-match','if-modified-since','if-unmodified-since',
      'x-attachment-revision','x-attachment-sha256','x-inbox-revision','x-search-proof','x-flaremail-sha256','x-trash-revision',
      'x-draft-request-sha256','x-composition-operation-id','x-composition-request-sha256']) {
      await rejected(await post({}, {headers:{[name]:'unexpected'}}),400);
    }
    expect(bucket.gets).toBe(gets);expect(snapshot()).toEqual(before);
  });

  test('refuses changed or unsafe stored rows and any shared object reference',async()=>{
    const {database,bucket,post,first,key}=await setup(), gets=bucket.gets;
    const changes=["UPDATE workspace_drafts SET updated_at='2020-01-01T00:00:00Z'","UPDATE workspace_drafts SET subject='Edited'",
      "UPDATE workspace_drafts SET body='Edited'","UPDATE workspace_drafts SET attachment_revision=9",
      "UPDATE workspace_attachments SET state='delete_pending'","UPDATE workspace_attachments SET state='failed'",
      "UPDATE workspace_attachments SET inline=1","UPDATE workspace_attachments SET disposition='inline'",
      "UPDATE workspace_attachments SET content_id='cid:test'","UPDATE workspace_attachments SET filename='../x'",
      "UPDATE workspace_attachments SET r2_key='legacy/key' WHERE id='"+first+"'","UPDATE workspace_attachments SET size=8388609",
      "UPDATE workspace_attachments SET sha256=NULL","UPDATE workspace_attachments SET relation_type='message'"];
    for (const sql of changes) {
      database.exec('SAVEPOINT alter_row;'+sql);
      await rejected(await post(),409);
      database.exec('ROLLBACK TO alter_row;RELEASE alter_row');
    }
    database.exec('SAVEPOINT shared');
    database.query(`INSERT INTO workspace_attachments(id,user_id,message_id,filename,content_type,size,r2_key,relation_type,state,sha256,disposition)
      VALUES('foreign-file','foreign','foreign-draft','other.bin','application/octet-stream',4,?,'draft','ready',?,'attachment')`)
      .run(key(first),sha(firstPayload));
    await rejected(await post(),409);
    database.exec('ROLLBACK TO shared;RELEASE shared');
    expect(bucket.gets).toBe(gets);
  });

  test('does not release bytes on corrupt/truncated/oversize stream or get metadata/key/version mismatch',async()=>{
    const {bucket,post,key,snapshot}=await setup(), before=snapshot();
    for (const change of [(b:Uint8Array)=>{ b[0]^=1;return b; },(b:Uint8Array)=>b.subarray(1),
      (b:Uint8Array)=>new Uint8Array(b.length+1)]) {
      bucket.changeGet=change;await rejected(await post(),409);
    }
    bucket.changeGet=undefined;
    const original=bucket.objects.get(key())!;
    for (const alter of [(entry:ObjectEntry)=>{entry.version='new';},(entry:ObjectEntry)=>{entry.customMetadata.attachmentId='other';},
      (entry:ObjectEntry)=>{entry.customMetadata.lifecycle='sent';},(entry:ObjectEntry)=>{entry.customMetadata.messageId='other';},
      (entry:ObjectEntry)=>{entry.customMetadata.sha256='0'.repeat(64);},(entry:ObjectEntry)=>{entry.httpMetadata.contentEncoding='gzip';},
      (entry:ObjectEntry)=>{entry.httpMetadata.contentType='text/html';},(entry:ObjectEntry)=>{entry.checksums.sha256=new Uint8Array(32).buffer;}]) {
      bucket.objects.set(key(),structuredClone(original));
      bucket.onGet=(_key,entry)=>alter(entry);
      await rejected(await post(),409);
    }
    bucket.onGet=undefined;bucket.objects.set(key(),original);
    bucket.objects.delete(key());await rejected(await post(),409);bucket.objects.set(key(),original);
    expect(snapshot()).toEqual(before);
  });

  test('fails closed if attachment or composition capability is withdrawn before or during byte read',async()=>{
    for (const sql of ['UPDATE workspace_schema_metadata SET schema_version=49','DROP INDEX idx_draft_file_owner',
      'DROP TRIGGER composition_draft_update']) {
      const {bucket,post,database,snapshot}=await setup(),before=snapshot(),gets=bucket.gets;
      database.exec('SAVEPOINT before_get');
      // Change storage just after the initial route gate, while reading the scoped selection.
      bucket.onHead=()=>{bucket.onHead=undefined;database.exec(sql);};
      await rejected(await post(),503);expect(bucket.gets).toBe(gets);
      database.exec('ROLLBACK TO before_get;RELEASE before_get');
      database.exec('SAVEPOINT during_get');
      bucket.afterRead=()=>database.exec(sql);
      await rejected(await post(),503);
      bucket.afterRead=undefined;
      database.exec('ROLLBACK TO during_get;RELEASE during_get');
      expect(snapshot()).toEqual(before);
    }
  });

  test('revalidates all selected references and current scope after byte read, no write side effects',async()=>{
    const {bucket,post,key,second,database,snapshot}=await setup(),before=snapshot();
    const other=bucket.objects.get(key(second))!;
    bucket.afterRead=()=>{other.version='changed-after-read';};
    const previous=other.version;
    await rejected(await post(),409);
    other.version=previous;bucket.afterRead=undefined;
    for (const sql of ["UPDATE workspace_sessions SET revoked_at='now'","UPDATE workspace_drafts SET subject='changed'",
      "UPDATE workspace_drafts SET attachment_revision=9","UPDATE mail_addresses SET send_enabled=0 WHERE id='sender'",
      "UPDATE workspace_attachments SET filename='new.txt'"]) {
      database.exec('SAVEPOINT race');
      bucket.afterRead=()=>database.exec(sql);
      await rejected(await post(),409);
      database.exec('ROLLBACK TO race;RELEASE race');
    }
    bucket.afterRead=undefined;
    expect(snapshot()).toEqual(before);
  });
});
