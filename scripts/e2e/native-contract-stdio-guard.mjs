/** Negative acceptance of the fixed local stdio fixture. No HTTP client. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../..',import.meta.url)),prefix='FM_CONTRACT_V1 ',origin='https://native-contract.invalid:9443';
assert(process.argv.length===2&&process.env.FLAREMAIL_ACTUAL_CONTRACT==='1','explicit local fixture opt-in required');
const path='/api/workspace/session';
const request=(overrides={})=>JSON.stringify({version:1,seq:1,method:'GET',url:origin+path,headers:{},bodyBase64:null,...overrides})+'\n';
const cases=[
  ['opt-in',null,null],
  ['request-route',request({url:'https://other.invalid'+path}),true],
  ['request-route',request({url:origin+'/api/send',method:'POST'}),true],
  ['request-header',request({headers:{Authorization:'synthetic-forbidden'}}),true],
  ['request-base64',request({method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},bodyBase64:'!!!'}),true],
  ['sequence',request({seq:2}),true],
  ['line-size','x'.repeat(128*1024+1)+'\n',true],
  ['finish-counts',JSON.stringify({version:1,seq:1,finish:true})+'\n',true]
];
for(const [code,input,optin] of cases){
  const state=await mkdtemp(resolve(tmpdir(),'native-contract-guard-'));
  await mkdir(resolve(state,'home'));await mkdir(resolve(state,'tmp'));
  const env={PATH:process.env.PATH??'/usr/bin:/bin',HOME:resolve(state,'home'),TMPDIR:resolve(state,'tmp'),...(optin?{FLAREMAIL_ACTUAL_CONTRACT:'1'}:{})};
  const child=spawn(process.execPath,['scripts/e2e/native-contract-stdio.mjs'],{cwd:root,env,stdio:['pipe','pipe','pipe']});
  let stderr='',exited=false;
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-16*1024);});
  const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{exited=true;resolve({code,signal});});});
  const timer=setTimeout(()=>child.kill('SIGKILL'),45_000);
  try{
    const stdout=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
    if(optin){
      const ready=await stdout.next();assert(!ready.done&&ready.value.startsWith(prefix));
      assert.deepEqual(JSON.parse(ready.value.slice(prefix.length)),{version:1,seq:0,ready:true,ownerUserId:'synthetic-owner'});
      child.stdin.end(input);
    }else child.stdin.end();
    assert((await stdout.next()).done,'forbidden request produced a protocol response');
    const status=await exit;assert.equal(status.signal,null);assert.equal(status.code,1);
    assert(stderr.includes('FAIL native-contract '+(optin?'stdio ':'start ')+code+'\n'),'expected fixed sanitized failure '+code);
  }finally{
    clearTimeout(timer);if(!exited)child.kill('SIGKILL');await exit.catch(()=>{});await rm(state,{recursive:true,force:true});
  }
}
console.log('PASS native-contract stdio 8 fail-closed guard cases; no provider handoff.');
