import { Database,type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync,readdirSync } from 'node:fs';
import { describe,expect,test } from 'bun:test';
import { FLAREMAIL_SCHEMA_VERSION } from '$lib/server/db/schema-version';
import { hashSessionToken } from '$lib/server/auth/token';
import type { WorkspaceContext } from '$lib/server/workspace/shared';
import { GET } from './+server';

async function setup(schema:number){
  const db=new Database(':memory:');
  const dir=new URL('../../../../../migrations/',import.meta.url);
  for(const file of readdirSync(dir).filter(f=>/^\d{4}_.*\.sql$/u.test(f)&&Number(f.slice(0,4))<=schema).sort()){
    db.exec(readFileSync(new URL(file,dir),'utf8'));
  }
  db.exec("INSERT INTO workspace_users(id,name,role) VALUES('owner','Owner','Owner'),('foreign','Foreign','User'); INSERT INTO workspace_owner(singleton,user_id) VALUES(1,'owner')");
  const token='synthetic-session-token',stamp=new Date().toISOString();
  db.query(`INSERT INTO workspace_sessions(id,user_id,token_hash,created_at,expires_at,auth_method)
    VALUES('sess','owner',?,?,'2099-01-01T00:00:00.000Z','local')`).run(await hashSessionToken(token),stamp);
  const context:WorkspaceContext={id:'sess',userId:'owner',authMethod:'local',principalId:null,storage:'d1',
    profile:{name:'Owner',email:'owner@example.test',role:'Owner',company:'',location:'',timezone:'UTC',forwardingEnabled:false,signature:''},
    createdAt:stamp,updatedAt:stamp,incomingSequence:0};
  let reads=0;
  const D1={prepare(sql:string){return { bind(...values:SQLQueryBindings[]){return {async first(){reads++;return db.query(sql).get(...values);}};} };}};
  const call=(options:{token?:string|null;session?:WorkspaceContext|null;query?:string;headers?:HeadersInit;storage?:boolean}={})=>{
    const url=new URL('https://mail.example.test/api/workspace/send-mode'+(options.query??''));
    return GET({url,request:new Request(url,{headers:options.headers}),platform:{env:{DB:options.storage===false?undefined:D1}},
      locals:{workspaceSession:options.session===undefined?context:options.session,workspaceSessionToken:options.token===undefined?token:options.token}} as never);
  };
  return {db,context,call,reads:()=>reads};
}

describe('Web send-mode discovery (read-only, actual historical migration)',()=>{
  test.each([42,43,44,48,49,50,51,52,53,...(FLAREMAIL_SCHEMA_VERSION>=54?[54]:[])])('exact schema %i selects only its transport family; no mutations',async schema=>{
    const f=await setup(schema);
    const before=f.db.query('SELECT total_changes() n').get();
    const r=await f.call();
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect((await r.json() as {data:unknown}).data).toEqual({version:1,ownerUserId:'owner',schemaVersion:schema,mode:schema>=53?'real-v2':'legacy'});
    expect(f.db.query('SELECT total_changes() n').get()).toEqual(before);
    expect(f.reads()).toBe(1);
    f.db.close();
  });

  test('unknown version, revoked session, wrong principal/owner/token and invalid request never return legacy',async()=>{
    const f=await setup(53),before=f.db.query('SELECT total_changes() n').get();
    const attempts: NonNullable<Parameters<typeof f.call>[0]>[]=[
      {session:null},{token:null},{token:'wrong'},{session:{...f.context,userId:'foreign'}},
      {session:{...f.context,id:'other'}},{session:{...f.context,principalId:'other'}},{storage:false},
      {query:'?mode=legacy'},{headers:{'Idempotency-Key':'legacy'}},{headers:{'x-composition-operation-id':'x'}}
    ];
    for(const a of attempts){
      const r=await f.call(a);expect(r.status).toBeGreaterThanOrEqual(400);
      const body=await r.json() as {ok:boolean;data?:unknown};expect(body.ok).toBe(false);expect(body.data).toBeUndefined();
    }
    expect(f.db.query('SELECT total_changes() n').get()).toEqual(before);
    f.db.exec('UPDATE workspace_sessions SET revoked_at=\'now\'');
    expect((await f.call()).status).toBe(503);
    f.db.exec('UPDATE workspace_sessions SET revoked_at=NULL; UPDATE workspace_schema_metadata SET schema_version='+(FLAREMAIL_SCHEMA_VERSION+1));
    expect((await f.call()).status).toBe(503);
    f.db.close();
  });
});
