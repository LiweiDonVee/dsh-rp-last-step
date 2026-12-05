import assert from 'node:assert/strict';
import test from 'node:test';
import { PresetError } from '../src/core.mjs';
import * as module from '../src/routes.mjs';
import {operationAccepted} from '../src/operations.mjs';
const request = (body, signal) => new Request('http://localhost/api/rp-last-step/request', { method: 'POST', body: JSON.stringify(body), signal });

function fixture() {
  const calls = [];
  const listeners = new Set();
  const service = { subscribe: (id, listener) => { listeners.add(listener); return () => listeners.delete(listener); } };
  for (const action of ['state', 'profile', 'source', 'createProfile', 'importSillyTavern', 'saveProfile', 'bindSession', 'preview', 'migrate', 'authorize']) {
    service[action] = async (...args) => { calls.push({ action, args }); return { action }; };
  }
  return { calls, listeners, service };
}

test('dispatches only the exact owner library and session DTOs', async () => {
  assert.equal(typeof module.createRpLastStepRoutes, 'function');
  const f = fixture();
  const routes = module.createRpLastStepRoutes(f.service);
  const cases = [
    { action: 'state', sessionId: 'story' },
    { action: 'profile', profileId: 'preset', version: 2 },
    { action: 'source', sourceId: 'original' },
    { action: 'createProfile', name: 'New', expectedRevision: 0 },
    { action: 'importSillyTavern', rawText: '{"prompts":[]}', name: 'Imported', orderCharacterId: 12, expectedRevision: 1 },
    { action: 'saveProfile', profile: { id: 'preset', entries: [] }, expectedRevision: 2 },
    { action: 'bindSession', sessionId: 'story', profileId: 'preset', version: 2, expectedRevision: 3 },
    { action: 'preview', profile: { id: 'preset', entries: [] }, phase: 'agent', variables: { user: '玩家' } },
    { action: 'migrate', sessionId: 'story', profileId: 'preset', version: 2, expectedRevision: 4 },
  ];
  for (const body of cases) {
    const response = await routes.request(request(body));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { action: body.action });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const call = f.calls.at(-1);
    if (body.action === 'state') assert.equal(call.args[0], 'story');
    else { const { action: _action, ...args } = body; assert.deepEqual(call.args[0], args); }
    assert.equal(call.args[1] instanceof AbortSignal, true);
  }
  assert.equal(f.calls.length, 9);
});

test('operation routes return a persisted new ACK as 202 and duplicate as 200, with no HTTP signal in admitted work',async()=>{
  const calls=[],body={action:'submitOperation',sessionId:'story',operationId:'owner-1',kind:'presentFact',input:{factReceiptId:'fact-1'}};
  const envelope={schemaVersion:1,operation:{operationId:'owner-1',sessionId:'story',kind:'presentFact',status:'accepted',revision:1}},service={submitOperation:async(input,signal)=>{calls.push({input,signal});const value=structuredClone(envelope);if(calls.length===1)Object.defineProperty(value,operationAccepted,{value:true});return value;}};
  const routes=module.createRpLastStepRoutes(service),abort=new AbortController(),first=await routes.request(request(body,abort.signal));assert.equal(first.status,202);assert.deepEqual(await first.json(),envelope);abort.abort();
  assert.equal((await routes.request(request(body))).status,200);assert.equal(Object.hasOwn(calls[0].input,'signal'),false);
  for(const invalid of [{...body,input:{...body.input,sessionId:'other'}},{...body,input:{...body.input,operationId:'hidden'}},{...body,input:{...body.input,signal:{}}},{...body,input:{...body.input,model:{}}},{...body,kind:'proxy'}])assert.equal((await routes.request(request(invalid))).status,400);
  assert.equal(calls.length,2);
});

test('owner draft and material actions validate exact references and refuse hidden extra fields',async()=>{
  const ref={sessionId:'story',presentationId:'receipt',assistantMessageId:'assistant',callSeq:4,baseResultSeq:5,resultSeq:5},calls=[];
  const service=Object.fromEntries(['narratives','drafts','material','createDraft','editDraft','adoptDraft','retryPresentation'].map(action=>[action,async(input,signal)=>{calls.push({action,input,signal});return{ok:true};}]));
  const routes=module.createRpLastStepRoutes(service);
  for(const body of [{action:'narratives',sessionId:'story'},{action:'drafts',sessionId:'story'},{action:'material',sessionId:'story',presentationId:'receipt'},{action:'createDraft',sessionId:'story',basedOn:ref,instruction:'Shorter'},{action:'editDraft',sessionId:'story',draftId:'draft',text:'Wording',expectedDraftVersion:2},{action:'adoptDraft',sessionId:'story',draftId:'draft',expectedNarrative:ref,expectedDraftVersion:2},{action:'retryPresentation',sessionId:'story',presentationId:'failed'}])assert.equal((await routes.request(request(body))).status,200);
  assert.equal(calls.length,7);
  for(const body of [{action:'createDraft',sessionId:'story',basedOn:{...ref,resultSeq:undefined}},{action:'adoptDraft',sessionId:'story',draftId:'draft',expectedNarrative:ref},{action:'adoptDraft',sessionId:'story',draftId:'draft',expectedNarrative:ref,expectedDraftVersion:2,skipChecks:true},{action:'editDraft',sessionId:'story',draftId:'draft',text:'Words',expectedDraftVersion:0}])assert.equal((await routes.request(request(body))).status,400);
  assert.equal(calls.length,7);
});

test('manual candidate creation accepts only the contracted kind and manual text fields',async()=>{
  const basedOn={sessionId:'story',presentationId:'receipt',assistantMessageId:'assistant',callSeq:4,baseResultSeq:5,resultSeq:5},calls=[];
  const routes=module.createRpLastStepRoutes({createDraft:async input=>{calls.push(input);return{kind:input.kind};}});
  for(const input of [{sessionId:'story',basedOn,kind:'manual'},{sessionId:'story',basedOn,kind:'manual',text:'Owner wording.'}]){
    const response=await routes.request(request({action:'createDraft',...input}));assert.equal(response.status,200);assert.deepEqual(calls.at(-1),input);
  }
  for(const extra of [{text:'Writer text bypass'},{kind:'writer',text:'Writer text bypass'},{kind:'unknown'},{kind:'manual',text:5},{kind:'manual',models:{render:{provider:'injected',model:'route'}}}])assert.equal((await routes.request(request({action:'createDraft',sessionId:'story',basedOn,...extra}))).status,400);
  assert.equal(calls.length,2);
});

test('presentation summary route forwards only an authorized session identifier',async()=>{
  const calls=[],routes=module.createRpLastStepRoutes({presentationSummaries:async(input,signal)=>{calls.push({input,signal});return{presentations:[],capabilities:{retryDispatch:false}};}});
  const response=await routes.request(request({action:'presentationSummaries',sessionId:'story'}));assert.equal(response.status,200);assert.deepEqual(calls[0].input,{sessionId:'story'});assert.equal(calls[0].signal instanceof AbortSignal,true);
  assert.equal((await routes.request(request({action:'presentationSummaries',sessionId:'story',agent:{}}))).status,400);assert.equal(calls.length,1);
});

test('revision routes accept only static owner DTOs and reject source, model and composition injection',async()=>{
  const calls=[],basedOn={sessionId:'story',presentationId:'receipt',assistantMessageId:'assistant',callSeq:4,baseResultSeq:5,resultSeq:5};
  const routes=module.createRpLastStepRoutes(Object.fromEntries(['storyHistory','presentFact','regenerateProse'].map(action=>[action,async input=>{calls.push({action,input});return{ok:true};}])));
  const requests=[{action:'storyHistory',sessionId:'story'},{action:'presentFact',sessionId:'story',factReceiptId:'fact',operationId:'present'},{action:'regenerateProse',sessionId:'story',basedOn,operationId:'regenerate',instruction:'Shorter.'}];
  for(const body of requests)assert.equal((await routes.request(request(body))).status,200);
  for(const body of requests)for(const extra of [{source:{runSeq:1}},{agent:{}},{baseModel:{model:'override'}},{material:{}}])assert.equal((await routes.request(request({...body,...extra}))).status,400);
  for(const body of [{...requests[1],operationId:undefined},{...requests[2],basedOn:{...basedOn,resultSeq:undefined}},{...requests[2],instruction:{}},{...requests[2],basedOn:{...basedOn,sessionId:'other'}}])assert.equal((await routes.request(request(body))).status,400);
  assert.equal(calls.length,3);
});

test('rejects unknown actions, extra fields and malformed required arguments before dispatch', async () => {
  const f = fixture();
  const routes = module.createRpLastStepRoutes(f.service);
  for (const body of [
    null, [], { action: 'proxy', path: '/private' }, { action: 'state' }, { action: 'state', sessionId: 'story', rawState: {} },
    { action: 'profile', profileId: 'preset', version: -1 }, { action: 'source', sourceId: '' },
    { action: 'createProfile', name: 'Draft' }, { action: 'createProfile', name: 'Draft', expectedRevision: -1 },
    { action: 'bindSession', sessionId: 'story', profileId: 'preset', expectedRevision: 0 },
    { action: 'preview', profile: {}, phase: 'simulation' }, { action: 'preview', profile: {}, phase: 'render', variables: { secret: {} } },
    { action: 'migrate', sessionId: 'story', profileId: 'preset', version: 1, expectedRevision: 0, baseModel: { provider: 'cloud' } },
  ]) assert.equal((await routes.request(request(body))).status, 400);
  const malformed = new Request('http://localhost/api/rp-last-step/request', { method: 'POST', body: '{invalid' });
  assert.equal((await routes.request(malformed)).status, 400);
  assert.equal(f.calls.length, 0);
});

test('returns safe owner conflicts and never exposes provider or gateway errors', async () => {
  const f = fixture();
  const routes = module.createRpLastStepRoutes(f.service);
  const conflict = new PresetError('REVISION_CONFLICT', 'The profile changed.', 409);
  conflict.diagnostics = [{ code: 'UNRESOLVED_MACRO', severity: 'error', message: 'Needs adaptation', entryId: 'one' }];
  f.service.saveProfile = async () => { throw conflict; };
  const response = await routes.request(request({ action: 'saveProfile', profile: {}, expectedRevision: 0 }));
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: { code: 'REVISION_CONFLICT', message: 'The profile changed.', diagnostics: conflict.diagnostics } });
  for (const [error, status, code] of [
    [Object.assign(new Error('PRIVATE path/key'), { code: 'gateway/forbidden' }), 403, 'FORBIDDEN'],
    [Object.assign(new Error('PRIVATE path/key'), { code: 'session/not-found' }), 404, 'SESSION_NOT_FOUND'],
    [new Error('provider token=secret'), 503, 'UNAVAILABLE'],
    [new DOMException('secret abort', 'AbortError'), 499, 'CANCELLED'],
  ]) {
    f.service.state = async () => { throw error; };
    const failed = await routes.request(request({ action: 'state', sessionId: 'story' }));
    assert.equal(failed.status, status);
    const body = await failed.json();
    assert.equal(body.error.code, code);
    assert.doesNotMatch(JSON.stringify(body), /secret|PRIVATE|token=/u);
  }
});

test('authorizes event access and emits only bounded metadata with abort and cancel cleanup', async () => {
  const f = fixture();
  const routes = module.createRpLastStepRoutes(f.service);
  const abort = new AbortController();
  const response = await routes.events(new Request('http://localhost/api/rp-last-step/events?sessionId=story', { signal: abort.signal }));
  assert.equal(response.status, 200);
  assert.equal(f.calls[0].action, 'authorize');
  assert.equal(f.calls[0].args[0], 'story');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /event: connected/u);
  const [listener] = f.listeners;
  listener({ type: 'stage', sessionId: 'other', stageId: 'rp-last-step.render', status: 'rendering', delta: 'Thought or public text', secret: 'secret', packet: {} });
  const stage = decoder.decode((await reader.read()).value);
  assert.match(stage, /event: stage/u);
  assert.match(stage, /"sessionId":"story"/u);
  assert.doesNotMatch(stage, /delta|secret|packet|other/u);
  listener({ type: 'changed', sessionId: 'story' });
  assert.match(decoder.decode((await reader.read()).value), /event: changed/u);
  abort.abort();
  assert.equal((await reader.read()).done, true);
  assert.equal(f.listeners.size, 0);
  const second = await routes.events(new Request('http://localhost/api/rp-last-step/events?sessionId=story'));
  await second.body.cancel();
  assert.equal(f.listeners.size, 0);
  await routes.close();
});

test('stalled SSE queues and plugin unload release subscribers', async () => {
  const f = fixture();
  const routes = module.createRpLastStepRoutes(f.service);
  const response = await routes.events(new Request('http://localhost/api/rp-last-step/events?sessionId=story'));
  const [listener] = f.listeners;
  for (let index = 0; index < 500; index++) listener({ type: 'changed' });
  assert.equal(f.listeners.size, 0);
  await response.body.cancel();
  const live = await routes.events(new Request('http://localhost/api/rp-last-step/events?sessionId=story'));
  assert.equal(f.listeners.size, 1);
  await routes.close();
  assert.equal(f.listeners.size, 0);
  const reader = live.body.getReader();
  await reader.read();
  assert.equal((await reader.read()).done, true);
  assert.equal((await routes.request(request({ action: 'state', sessionId: 'story' }))).status, 503);
  assert.equal((await routes.events(new Request('http://localhost/api/rp-last-step/events?sessionId=story'))).status, 503);
});

test('denied and malformed SSE requests never subscribe', async () => {
  const f = fixture();
  const routes = module.createRpLastStepRoutes(f.service);
  assert.equal((await routes.events(new Request('http://localhost/api/rp-last-step/events'))).status, 400);
  f.service.authorize = async () => { throw Object.assign(new Error('private session'), { code: 'gateway/access-denied' }); };
  assert.equal((await routes.events(new Request('http://localhost/api/rp-last-step/events?sessionId=story'))).status, 403);
  assert.equal(f.listeners.size, 0);
});
