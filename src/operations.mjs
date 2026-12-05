import * as fs from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {PresetError} from './core.mjs';
import {validNarrativeRef} from './narratives.mjs';

export const operationAccepted=Symbol.for('dsh.rp.operation.accepted');
const queues=new Map();
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const id=value=>typeof value==='string'&&Boolean(value.trim())&&value.length<=256&&!value.includes('\0');
const operationId=value=>id(value)&&!(/\s/u.test(value));
const version=value=>Number.isSafeInteger(value)&&value>=1;
const kinds=['presentFact','regenerateProse','adoptDraft','retryPresentation','createDraft'];
const terminal=new Set(['complete','failed','cancelled','interrupted']);
const statuses=new Set(['accepted','running','cancelling',...terminal]);
const ordered=value=>Array.isArray(value)?value.map(ordered):object(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
const key=value=>JSON.stringify([value.sessionId,value.operationId]);
const safeError=(code,message)=>({code,message});

export function validateOperationIdentity(input,sessionOnly=false){
  if(!object(input)||!id(input.sessionId)||!sessionOnly&&!operationId(input.operationId))throw new PresetError('INVALID_REQUEST','A story and single-token operation ID are required');
}
export function validateOperationRequest(input){
  validateOperationIdentity(input);
  if(Object.keys(input).some(field=>!['sessionId','operationId','kind','input'].includes(field))||!kinds.includes(input.kind)||!object(input.input))throw new PresetError('INVALID_REQUEST','A supported operation kind and input are required');
  const request=input.input,fields={presentFact:['factReceiptId'],regenerateProse:['basedOn','instruction'],adoptDraft:['draftId','expectedNarrative','expectedDraftVersion'],retryPresentation:['presentationId'],createDraft:['basedOn','instruction','kind','text']};
  if(Object.keys(request).some(field=>!fields[input.kind].includes(field)))throw new PresetError('INVALID_REQUEST','The operation input contains unsupported fields');
  const ref=value=>validNarrativeRef(value)&&value.sessionId===input.sessionId;
  if(input.kind==='presentFact'&&!id(request.factReceiptId)
    ||input.kind==='regenerateProse'&&(!ref(request.basedOn)||request.instruction!==undefined&&typeof request.instruction!=='string')
    ||input.kind==='adoptDraft'&&(!id(request.draftId)||!ref(request.expectedNarrative)||!version(request.expectedDraftVersion))
    ||input.kind==='retryPresentation'&&!id(request.presentationId)
    ||input.kind==='createDraft'&&(!ref(request.basedOn)||request.instruction!==undefined&&typeof request.instruction!=='string'||request.kind!==undefined&&!['writer','manual'].includes(request.kind)||request.text!==undefined&&(request.kind!=='manual'||typeof request.text!=='string'||!request.text.trim())))throw new PresetError('INVALID_REQUEST','The operation input is incomplete or invalid');
  // Capture JSON wire values, so caller mutation and undefined fields cannot alter an admitted request.
  return JSON.parse(JSON.stringify(input));
}
function envelope(record,created=false){
  const {requestHash:_requestHash,input:_input,progress:_progress,...operation}=record;
  const value={schemaVersion:1,operation:structuredClone(operation)};
  if(created)Object.defineProperty(value,operationAccepted,{value:true});
  return value;
}

/** The execution ledger is separate from content generations and the restore journal. */
export async function createOperationStore({directory,filesystem=fs}){
  const root=resolve(directory),parent=dirname(root),stem=basename(root),file=join(parent,`.${stem}-operations.json`);
  await filesystem.mkdir(parent,{recursive:true});
  const serial=work=>{const pending=(queues.get(file)??Promise.resolve()).then(work),settled=pending.then(()=>undefined,()=>undefined);queues.set(file,settled);void settled.then(()=>{if(queues.get(file)===settled)queues.delete(file);});return pending;};
  async function read(){
    try{const value=JSON.parse(await filesystem.readFile(file,'utf8'));if(value.schemaVersion!==1||!Array.isArray(value.operations)||value.operations.some(record=>!id(record.sessionId)||!operationId(record.operationId)||!kinds.includes(record.kind)||!statuses.has(record.status)||!version(record.revision)||!object(record.input)||!(/^[a-f0-9]{64}$/u.test(record.requestHash))))throw Error('Invalid operations');return value;}
    catch(error){if(error.code==='ENOENT')return{schemaVersion:1,operations:[]};throw new PresetError('OPERATION_STORE_UNAVAILABLE','The operation ledger could not be read',503);}
  }
  async function persist(state){
    const temporary=join(parent,`.${stem}-operation-${randomUUID()}.tmp`);let handle;
    try{handle=await filesystem.open(temporary,'wx');await handle.writeFile(JSON.stringify(state)+'\n');await handle.sync();await handle.close();handle=undefined;await filesystem.rename(temporary,file);}
    finally{await handle?.close();await filesystem.rm(temporary,{force:true});}
  }
  return Object.freeze({
    accept(input,beforeAccept){const captured=validateOperationRequest(input),requestHash=createHash('sha256').update(JSON.stringify(ordered({sessionId:captured.sessionId,kind:captured.kind,input:captured.input}))).digest('hex');return serial(async()=>{
      const state=await read(),previous=state.operations.find(record=>key(record)===key(captured));
      if(previous){if(previous.requestHash!==requestHash)throw new PresetError('OPERATION_ID_CONFLICT','The operation ID identifies a different request',409);return{record:structuredClone(previous),created:false};}
      beforeAccept?.();
      const now=new Date().toISOString(),record={...captured,requestHash,status:'accepted',revision:1,createdAt:now,updatedAt:now};state.operations.push(record);await persist(state);return{record:structuredClone(record),created:true};
    });},
    update(identity,change){return serial(async()=>{const state=await read(),index=state.operations.findIndex(record=>key(record)===key(identity));if(index<0)throw new PresetError('OPERATION_NOT_FOUND','The operation was not accepted',404);const current=state.operations[index],patch=change(structuredClone(current));if(!patch)return structuredClone(current);const next={...current,...patch,revision:current.revision+1,updatedAt:new Date().toISOString()};state.operations[index]=next;await persist(state);return structuredClone(next);});},
    get(identity){return serial(async()=>{const record=(await read()).operations.find(record=>key(record)===key(identity));if(!record)throw new PresetError('OPERATION_NOT_FOUND','The operation was not accepted',404);return structuredClone(record);});},
    list(sessionId){return serial(async()=>(await read()).operations.filter(record=>sessionId===undefined||record.sessionId===sessionId).map(record=>structuredClone(record)));},
  });
}

/** Accepted work belongs to this host; HTTP readers never own its AbortController. */
export async function createDurableOperations({directory,authorize,admit,own=work=>work(),execute,reconcile,onChanged=()=>{}}){
  const store=await createOperationStore({directory}),active=new Map();let stopped=false;
  const publish=record=>{onChanged(record.sessionId);return record;};
  async function finish(identity,patch){return publish(await store.update(identity,current=>terminal.has(current.status)?null:patch));}
  async function actual(record){try{return await reconcile(record);}catch{return null;}}
  async function run(record,controller){
    try{
      const current=await store.update(record,value=>value.status==='accepted'?{status:'running'}:null);
      controller.signal.throwIfAborted();if(current.status!=='running')return;
      const checkpoint=progress=>store.update(record,value=>terminal.has(value.status)?null:{progress:{...value.progress,...structuredClone(progress)}});
      const result=await execute(current,controller.signal,checkpoint);
      if(result?.status==='failed'||result?.result?.kind==='error')throw new PresetError(result.errorCode??'OPERATION_FAILED','The owner operation did not complete',409);
      if(['interrupted','cancelled'].includes(result?.status))throw new DOMException('The operation was interrupted','AbortError');
      await finish(record,{status:'complete',result});
    }catch(error){
      const latest=await store.get(record),result=await actual(latest);
      if(result)await finish(record,{status:'complete',result});
      else if(latest.status==='cancelling')await finish(record,{status:'cancelled',error:safeError('OPERATION_CANCELLED','The operation was cancelled')});
      else if(stopped||controller.signal.aborted||error?.name==='AbortError')await finish(record,{status:'interrupted',error:safeError(stopped?'HOST_UNLOADED':'OPERATION_INTERRUPTED','The operation stopped before a result could be confirmed')});
      else await finish(record,{status:'failed',error:safeError(error instanceof PresetError?error.code:'OPERATION_FAILED',error instanceof PresetError?error.message:'The operation did not complete')});
    }finally{active.delete(key(record));}
  }
  return Object.freeze({
    async recover(){for(const record of await store.list())if(!terminal.has(record.status)){const result=await actual(record);await finish(record,result?{status:'complete',result}:{status:'interrupted',error:safeError('HOST_RESTARTED','The host restarted before a result could be confirmed')});}},
    async submitOperation(input,signal){
      const captured=validateOperationRequest(input);if(stopped)throw new PresetError('UNAVAILABLE','The operation host has unloaded',503);
      await authorize(captured.sessionId,signal);signal?.throwIfAborted();
      const {record,created}=await admit(async()=>{
        const accepted=await store.accept(captured,()=>{
          if(stopped)throw new PresetError('UNAVAILABLE','The operation host has unloaded',503);
          signal?.throwIfAborted();
        });
        if(accepted.created){
          if(stopped)accepted.record=await finish(accepted.record,{status:'interrupted',error:safeError('HOST_UNLOADED','The host unloaded before dispatch')});
          else{const controller=new AbortController(),job=own(()=>run(accepted.record,controller));active.set(key(accepted.record),{controller,job});void job.catch(()=>{/* A failed ledger write remains recoverable as interrupted on restart. */});}
        }
        return accepted;
      });
      return envelope(record,created);
    },
    async operation(input,signal){validateOperationIdentity(input);await authorize(input.sessionId,signal);return envelope(await store.get(input));},
    async operations(input,signal){validateOperationIdentity(input,true);await authorize(input.sessionId,signal);return{schemaVersion:1,operations:(await store.list(input.sessionId)).map(record=>envelope(record).operation)};},
    async cancelOperation(input,signal){
      validateOperationIdentity(input);await authorize(input.sessionId,signal);signal?.throwIfAborted();
      const record=await store.update(input,current=>terminal.has(current.status)||current.status==='cancelling'?null:{status:'cancelling'});
      if(!terminal.has(record.status))active.get(key(record))?.controller.abort(new DOMException('Owner operation cancelled','AbortError'));
      onChanged(record.sessionId);return envelope(record);
    },
    async close(){if(stopped)return;stopped=true;for(const value of active.values())value.controller.abort(new DOMException('LastStep unloaded','AbortError'));await Promise.allSettled([...active.values()].map(value=>value.job));},
  });
}
