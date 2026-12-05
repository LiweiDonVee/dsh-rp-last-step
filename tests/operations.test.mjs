import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createOperationStore,createDurableOperations,operationAccepted} from '../src/operations.mjs';

const input={sessionId:'story',operationId:'owner-1',kind:'presentFact',input:{factReceiptId:'fact-1'}};
async function directory(t){const parent=await fs.mkdtemp(join(tmpdir(),'rpls-operations-'));t.after(()=>fs.rm(parent,{recursive:true,force:true}));return join(parent,'last-step');}
async function settled(runtime,id='owner-1'){
  for(let index=0;index<100;index++){const value=await runtime.operation({sessionId:'story',operationId:id});if(['complete','failed','cancelled','interrupted'].includes(value.operation.status))return value.operation;await new Promise(resolve=>setTimeout(resolve,5));}
  throw Error('Operation did not settle');
}

test('durable acceptance precedes execution, survives a lost ACK and deduplicates concurrent same-ID submissions',async t=>{
  const root=await directory(t);let release,entered,calls=0;
  const hold=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const runtime=await createDurableOperations({directory:root,authorize:async()=>{},admit:work=>work(),execute:async()=>{calls++;const persisted=(await createOperationStore({directory:root}));assert.equal((await persisted.get(input)).status,'running');entered();await hold;return{presentationId:'accepted'};},reconcile:async()=>null});
  t.after(()=>runtime.close());const submissions=await Promise.all(Array.from({length:6},()=>runtime.submitOperation(input)));await started;
  assert.equal(submissions.filter(value=>value[operationAccepted]).length,1);assert.equal(calls,1);
  await assert.rejects(runtime.submitOperation({...input,input:{factReceiptId:'other'}}),{code:'OPERATION_ID_CONFLICT'});
  assert.equal(Object.hasOwn(submissions[0].operation,'input'),false);assert.equal(JSON.stringify(submissions[0]).includes('requestHash'),false);
  release();assert.equal((await settled(runtime)).status,'complete');const prior=await runtime.submitOperation(input);assert.equal(prior[operationAccepted],undefined);assert.equal(calls,1);
  await assert.rejects(runtime.operation({sessionId:'story',operationId:'unaccepted'}),{code:'OPERATION_NOT_FOUND'});
});

test('restart reconciles actual results or interrupts accepted, running and cancelling operations without dispatch',async t=>{
  const root=await directory(t),store=await createOperationStore({directory:root});
  for(const [index,status] of ['accepted','running','cancelling'].entries()){const request={...input,operationId:`restart-${index}`};await store.accept(request);if(status!=='accepted')await store.update(request,()=>({status}));}
  let dispatches=0;const runtime=await createDurableOperations({directory:root,authorize:async()=>{},admit:work=>work(),execute:async()=>{dispatches++;},reconcile:async record=>record.operationId==='restart-1'?{presentationId:'actual-result'}:null});
  await runtime.recover();const values=(await runtime.operations({sessionId:'story'})).operations;assert.deepEqual(values.map(value=>value.status),['interrupted','complete','interrupted']);assert.deepEqual(values[1].result,{presentationId:'actual-result'});assert.equal(dispatches,0);
  await runtime.submitOperation({...input,operationId:'restart-0'});assert.equal(dispatches,0);await runtime.close();
});

test('explicit cancellation is scoped, terminal revisions are stable and subsequent work has its own lifetime',async t=>{
  const root=await directory(t),signals=[];let entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const runtime=await createDurableOperations({directory:root,authorize:async()=>{},admit:work=>work(),execute:async(record,signal)=>{signals.push(signal);if(record.operationId==='owner-1'){entered();await new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}return{presentationId:'next'};},reconcile:async()=>null});
  await runtime.submitOperation(input);await started;
  assert.equal((await runtime.cancelOperation(input)).operation.status,'cancelling');const cancelled=await settled(runtime);assert.equal(cancelled.status,'cancelled');assert.equal(signals[0].aborted,true);
  assert.equal((await runtime.cancelOperation(input)).operation.revision,cancelled.revision);
  await runtime.submitOperation({...input,operationId:'next'});assert.equal((await settled(runtime,'next')).status,'complete');await runtime.cancelOperation(input);assert.equal(signals[1].aborted,false);await runtime.close();
});

test('a result already committed wins a concurrent cancel and validation never admits hidden identities or arbitrary dispatch',async t=>{
  const root=await directory(t);let entered,release,committed=false;
  const hold=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const runtime=await createDurableOperations({directory:root,authorize:async()=>{},admit:work=>work(),execute:async(_record,signal)=>{committed=true;entered();await hold;signal.throwIfAborted();},reconcile:async()=>committed?{presentationId:'actual'}:null});
  for(const invalid of [{...input,kind:'proxy'},{...input,input:{...input.input,sessionId:'other'}},{...input,input:{...input.input,operationId:'other'}},{...input,input:{...input.input,signal:{}}}])await assert.rejects(runtime.submitOperation(invalid),{code:'INVALID_REQUEST'});
  assert.deepEqual((await runtime.operations({sessionId:'story'})).operations,[]);await runtime.submitOperation(input);await started;await runtime.cancelOperation(input);release();assert.equal((await settled(runtime)).status,'complete');await runtime.close();
});
