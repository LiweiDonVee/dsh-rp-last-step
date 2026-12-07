import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPresenter, normalizeDirectionPacket } from '../src/presenter.mjs';
import { createReceiptStore } from '../src/receipts.mjs';
import { createPresetStore } from '../src/store.mjs';

const baseModel = { provider: 'local', model: 'base', reasoningEffort: 'high' };
const configs = { migrate: { provider: 'local', model: 'migrator' }, assemble: { provider: 'local', model: 'assembler' }, render: { provider: 'cloud', model: 'writer', reasoningEffort: 'low' } };
const packet = { playerAction: 'Try the gate', resolvedChanges: ['The attempt failed.'], visibleConsequences: ['The gate stays shut.'], variables: { weather: 'rain' } };
const entry = (id, content, extra = {}) => ({ id, name: id, content, role: 'system', phase: 'render', enabled: true, locked: false, required: false, order: 0, ...extra });
const ready = (entries) => ({ id: 'preset', name: 'Preset', version: 1, status: 'ready', sourceId: null, entries });

async function fixture(t, { entries = [entry('style', 'Use vivid prose.')], steps, ...options } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rp-presenter-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await createPresetStore({ directory: join(directory, 'presets') });
  const receipts = await createReceiptStore({ directory: join(directory, 'receipts') });
  await store.saveProfile(ready(entries), { expectedRevision: 0 });
  await store.bindSession('story', { profileId: 'preset', expectedRevision: 1 });
  const calls = [];
  const events = [];
  const queued = steps ?? [{ commit: true }, 'Rain falls against the shut gate.'];
  const callModel = async (request) => {
    calls.push(request);
    const step = queued.shift();
    let streamed = false;
    const scoped = { ...request, onText: request.onText ? async (value) => { streamed = true; await request.onText(value); } : undefined };
    const response = typeof step === 'function' ? await step(scoped) : step;
    if (response instanceof Error) throw response;
    const text = typeof response === 'string' ? response : JSON.stringify(response);
    if (!streamed) await request.onText?.(text);
    return { text, usage: {}, finish: { kind: 'stop' }, config: request.config };
  };
  const presenter = createPresenter({ store, receipts, callModel, resolveModels: () => configs, publish: (event) => events.push(event), skillText: 'MIGRATION SKILL', skillReference: 'ADAPTATION REFERENCE', ...options });
  return { directory, store, receipts, presenter, calls, events };
}
const present = (presenter, extra = {}) => presenter.present({ sessionId: 'story', contextKey: 'turn-1', packet, baseModel, ...extra });

test('append-only writer regeneration freezes the complete original composition and captures only the current render route',async t=>{
  let preparations=0,routeReads=0;
  const context={id:'frozen',historyProjection:{schemaVersion:1,projectionKey:'old-key',selectedPresentationIds:['prior'],activeFactReceiptIds:['fact']},authorNote:{id:'note',version:1,claimId:'claim'},materials:{entries:[],history:[{content:'Exact past.'}],recentProse:['Prior prose.'],guidance:'Owner guidance.'}};
  const f=await fixture(t,{prepareContext:async()=>{preparations++;return context;},resolveModels:input=>{routeReads++;return input.stage==='render'?{render:{provider:'local',model:'current-writer'}}:configs;},steps:[{commit:true},'Original prose.',request=>{
    assert.equal(request.stageId,'rp-last-step.render');assert.equal(request.config.model,'current-writer');assert.equal(request.input.instruction,'Shorter.');
    assert.equal(request.input.context.history[0].content,'Exact past.');assert.deepEqual(request.input.recentProse,['Prior prose.']);assert.equal(request.input.story.title,'Gate');return'Regenerated prose.';
  }]});
  const first=await present(f.presenter,{factReceiptId:'fact-1',factRoundId:'round',factRevision:1,story:{title:'Gate'}});await f.presenter.commit({sessionId:'story',presentationId:first.id,seq:5});
  const before=await f.receipts.get(first.id);assert.equal(typeof f.presenter.regenerate,'function');
  const result=await f.presenter.regenerate({sessionId:'story',contextKey:'owner-regeneration',original:before,instruction:'Shorter.',baseModel});
  assert.notEqual(result.id,first.id);assert.equal(result.status,'rendered');assert.equal(result.text,'Regenerated prose.');assert.equal(preparations,1);assert.equal(routeReads,2);
  assert.deepEqual(f.calls.map(item=>item.stageId),['rp-last-step.assemble','rp-last-step.render','rp-last-step.render']);
  assert.deepEqual(await f.receipts.get(first.id),before);
  assert.deepEqual(result.narrativeVersion,{schemaVersion:1,groupId:'round',kind:'writer-regeneration',basePresentationId:first.id,factRoundId:'round',factRevision:1});
  const after=await f.receipts.get(result.id);for(const key of ['packet','profile','overlay','compiled','recentProse','contextPreparation','storySnapshot'])assert.deepEqual(after[key],before[key]);
});

test('direction packets whitelist visible fields and freeze detached facts', () => {
  const source = structuredClone(packet);
  const normalized = normalizeDirectionPacket(source);
  source.resolvedChanges[0] = 'Mutated';
  assert.equal(normalized.resolvedChanges[0], 'The attempt failed.');
  assert.equal(Object.isFrozen(normalized.variables), true);
  for (const invalid of [{ ...packet, rawState: {} }, { ...packet, tools: [] }, { ...packet, playerAction: '' }, { ...packet, variables: { secret: {} } }, { ...packet, openHooks: 'bad' }]) assert.throws(() => normalizeDirectionPacket(invalid), { code: 'INVALID_DIRECTION_PACKET' });
});

test('optional context preparation freezes database and historical materials before module assembly and writer dispatch', async t => {
  let prepared=0;
  const source={id:'material-id',materials:{entries:[{id:'lighthouse',version:3,content:'The lighthouse remains dark.',notes:'The witness is unsure.'}],history:[{id:'past',mode:'summary',content:'A promise remains unfulfilled.',source:{resultSeq:3}}],guidance:'Preserve the failed attempt.',unresolved:['Who holds the key?'],recentProse:['The rain began.'],chars:440},database:{databaseId:'db',version:1,revision:4,entryRefs:[{id:'lighthouse',version:3}]},models:{prepare:{provider:'local',model:'gm'}}};
  const f=await fixture(t,{prepareContext:async input=>{prepared++;assert.deepEqual(input.packet,packet);return source},steps:[request=>{
    assert.equal(request.input.context.entries[0].content,'The lighthouse remains dark.');
    source.materials.entries[0].content='Later external change';
    return{commit:true};
  },request=>{
    assert.equal(request.input.context.entries[0].content,'The lighthouse remains dark.');
    assert.deepEqual(request.input.recentProse,['The rain began.']);
    assert.equal(request.tools,undefined);
    return'Rain falls against the shut gate.';
  }]});
  const result=await present(f.presenter);
  assert.equal(prepared,1);
  const receipt=await f.receipts.get(result.id);
  assert.equal(receipt.contextPreparation.id,'material-id');
  assert.equal(receipt.contextPreparation.materials.entries[0].content,'The lighthouse remains dark.');
  assert.equal(result.context.id,'material-id');
  assert.equal(JSON.stringify(result).includes('The lighthouse remains dark.'),false);
});

test('failed frozen prose can be retried with only the writer, preserving database and context materials',async t=>{
  let preparations=0;
  const f=await fixture(t,{prepareContext:async()=>{preparations++;return{id:'prepared',materials:{entries:[{id:'fact',content:'Frozen failure'}],history:[],recentProse:[],guidance:'Keep failure'},models:{}}},steps:[{commit:true},new Error('writer unavailable'),request=>{
    assert.equal(request.stageId,'rp-last-step.render');
    assert.equal(request.input.context.entries[0].content,'Frozen failure');
    assert.deepEqual(request.input.packet,packet);
    return'Rewritten prose, same failed action.';
  }]});
  await assert.rejects(present(f.presenter),{code:'PRESENTATION_FAILED'});
  const failed=(await f.presenter.state('story'))[0];
  assert.equal(failed.canRetry,true);
  const retried=await f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'explicit-retry',baseModel});
  assert.equal(preparations,1);
  assert.deepEqual(f.calls.map(call=>call.stageId),['rp-last-step.assemble','rp-last-step.render','rp-last-step.render']);
  assert.equal(retried.rewriteOf,failed.id);
  assert.equal(retried.text,'Rewritten prose, same failed action.');
  await assert.rejects(f.presenter.rewrite({sessionId:'other',presentationId:failed.id,contextKey:'foreign',baseModel}),{code:'RECEIPT_NOT_FOUND'});
});

test('writer-only candidates reuse frozen modules and materials without normal presentation events',async t=>{
  let preparations=0;
  const f=await fixture(t,{prepareContext:async()=>{preparations++;return{id:'snapshot',materials:{entries:[],history:[],recentProse:[],guidance:'Frozen guidance'}}},steps:[{commit:true},'Accepted prose.',request=>{
    assert.equal(request.stageId,'rp-last-step.render');assert.equal(request.input.context.guidance,'Frozen guidance');assert.equal(request.input.instruction,'Make it concise.');return'Candidate prose.';
  }]});
  const result=await present(f.presenter);await f.presenter.commit({sessionId:'story',presentationId:result.id,seq:5});
  const before=f.events.length,receipt=await f.receipts.get(result.id);
  const candidate=await f.presenter.draft({sessionId:'story',receipt,instruction:'Make it concise.',baseModel,signal:new AbortController().signal});
  assert.equal(candidate.text,'Candidate prose.');assert.equal(preparations,1);assert.equal(f.events.length,before);
  assert.deepEqual(f.calls.map(call=>call.stageId),['rp-last-step.assemble','rp-last-step.render','rp-last-step.render']);
  assert.equal((await f.receipts.get(result.id)).text,'Accepted prose.');
});

test('new candidates capture the current writer route once while retaining the original frozen material',async()=>{
  const receipt={packet:{playerAction:'Push the gate.',resolvedChanges:['The gate remains closed.']},compiled:{messages:[{role:'system',content:'Frozen style.'}]},recentProse:['The rain began.'],contextPreparation:{materials:{entries:[{ref:{sourceKey:'world',entryId:'gate'},version:3,content:'Still locked.'}],history:[],recentProse:[],guidance:'Keep the failure.'}},storySnapshot:{title:'The Gate',character:{name:'Mara'},persona:{name:'Visitor'},examples:'Quiet speech.'},models:{render:{provider:'old',model:'writer-a'}}};
  const before=structuredClone(receipt),requests=[];let route={provider:'new',model:'writer-b',reasoningEffort:'low'},resolved=0,release,entered;
  const hold=new Promise(done=>{release=done;}),started=new Promise(done=>{entered=done;});
  const presenter=createPresenter({store:{snapshot(){throw new Error('Candidate must not assemble modules');}},receipts:{create(){throw new Error('Candidate must not create a formal presentation');}},prepareContext(){throw new Error('Candidate must not reprepare Context');},resolveModels:async()=>{resolved++;return{render:route};},callModel:async request=>{requests.push(request);entered();await hold;return{text:'A new expression of the same failure.',config:{...request.config,maxTokens:77}};}});
  const pending=presenter.draft({sessionId:'story',receipt,baseModel:{provider:'base',model:'current'},instruction:'Be concise.'});
  await started;route.model='writer-c';release();const candidate=await pending;
  assert.equal(resolved,1);assert.equal(requests.length,1);assert.deepEqual(requests[0].config,{provider:'new',model:'writer-b',reasoningEffort:'low'});
  assert.equal(requests[0].stageId,'rp-last-step.render');assert.deepEqual(requests[0].input,{packet:before.packet,modules:before.compiled.messages,recentProse:before.recentProse,context:before.contextPreparation.materials,story:before.storySnapshot,instruction:'Be concise.'});
  assert.deepEqual(candidate.models,{render:{provider:'new',model:'writer-b',reasoningEffort:'low',maxTokens:77}});assert.deepEqual(receipt,before);
});

test('note outcome releases assembly failure but frozen writer retry consumes the initial claim',async t=>{
  const outcomes=[];
  const material={id:'prepared',authorNote:{id:'note',version:1,claimId:'original-claim'},materials:{entries:[],history:[],recentProse:[],guidance:'Keep failure.'}};
  const assembly=await fixture(t,{entries:[entry('required','',{required:true})],maxAssemblySteps:1,prepareContext:async()=>material,presentationOutcome:input=>outcomes.push(input),steps:[{commit:false}]});
  await assert.rejects(present(assembly.presenter),{code:'ASSEMBLY_LIMIT'});assert.equal(outcomes.at(-1).status,'failed-before-freeze');
  const f=await fixture(t,{prepareContext:async()=>material,presentationOutcome:input=>outcomes.push(input),steps:[{commit:true},new Error('writer unavailable'),'Recovered prose.']});
  await assert.rejects(present(f.presenter));assert.equal(outcomes.at(-1).status,'failed-after-freeze');
  const failed=(await f.presenter.state('story'))[0],retried=await f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry',baseModel});
  await f.presenter.commit({sessionId:'story',presentationId:retried.id,seq:15});
  assert.equal(outcomes.at(-1).claimId,'original-claim');assert.equal(outcomes.at(-1).presentationId,retried.id);assert.equal(outcomes.at(-1).status,'accepted');
});

test('a successful active retry consumes its failed family and cannot be rendered again',async t=>{
  const f=await fixture(t,{steps:[{commit:true},new Error('writer unavailable'),'accepted rewrite','duplicate should not run']});
  await assert.rejects(present(f.presenter));const failed=(await f.presenter.state('story'))[0];
  const retried=await f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry-one',baseModel});
  await f.presenter.commit({sessionId:'story',presentationId:retried.id,seq:20});
  assert.equal((await f.presenter.state('story')).find(record=>record.id===failed.id).canRetry,false);
  await assert.rejects(f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry-two',baseModel}),{code:'REWRITE_ALREADY_RENDERED'});
  assert.equal(f.calls.length,3);
});

test('rewound failed sources cannot be retried or advertised as retryable',async t=>{
  const active=['turn-1'];
  const f=await fixture(t,{activeContexts:async()=>active,steps:[{commit:true},new Error('writer unavailable')]});
  await assert.rejects(present(f.presenter));const failed=(await f.presenter.state('story'))[0];
  active.length=0;
  assert.equal(Boolean((await f.presenter.state('story'))[0].canRetry),false);
  await assert.rejects(f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'new-branch',baseModel}),{code:'REWRITE_SOURCE_INACTIVE'});
  assert.equal(f.calls.length,2);
});

test('concurrent explicit retry contexts reserve the failed family once',async t=>{
  let entered,release;
  const started=new Promise(resolve=>entered=resolve),hold=new Promise(resolve=>release=resolve);
  const f=await fixture(t,{steps:[{commit:true},new Error('writer unavailable'),async()=>{entered();await hold;return'only one retry'}]});
  await assert.rejects(present(f.presenter));const failed=(await f.presenter.state('story'))[0];
  const first=f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry-one',baseModel});
  await started;
  try{await assert.rejects(f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry-two',baseModel}),{code:'PRESENTATION_BUSY'})}finally{release()}
  await first;assert.equal(f.calls.length,3);
});

test('a successful retry removed from the current branch does not permanently consume active failed source material',async t=>{
  const active=['turn-1','retry-one'];
  const f=await fixture(t,{activeContexts:async()=>active,steps:[{commit:true},new Error('writer unavailable'),'first retry','branch retry']});
  await assert.rejects(present(f.presenter));const failed=(await f.presenter.state('story'))[0];
  const first=await f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry-one',baseModel});
  await f.presenter.commit({sessionId:'story',presentationId:first.id,seq:10});
  active.splice(1,1,'retry-two');
  assert.equal((await f.presenter.state('story')).find(record=>record.id===failed.id).canRetry,true);
  assert.equal((await f.presenter.rewrite({sessionId:'story',presentationId:failed.id,contextKey:'retry-two',baseModel})).text,'branch retry');
});

test('assembly reads and patches the latest local overlay, then freezes only render/shared inputs for the writer', async (t) => {
  const f = await fixture(t, { entries: [entry('style', 'Old style'), entry('unused', 'DO NOT LOAD THIS', { enabled: false }), entry('simulation', 'PRIVATE AGENT RULE', { phase: 'agent' }), entry('slot', 'Mood {{mood}}')], steps: [
    { read: ['style'], operations: [{ op: 'replace', entryId: 'style', content: 'New style' }], commit: false },
    (request) => {
      assert.equal(request.input.feedback.entries[0].content, 'New style');
      return { operations: [{ op: 'fill', entryId: 'slot', key: 'mood', value: 'quiet' }, { op: 'add', entry: { id: 'turn', content: 'Keep the failure.', order: 10 } }], commit: true };
    },
    (request) => {
      assert.equal(request.stageId, 'rp-last-step.render');
      assert.equal(request.config.model, 'writer');
      assert.equal(request.input.modules.map((item) => item.content).join('|'), 'New style|Mood quiet|Keep the failure.');
      assert.deepEqual(request.input.packet, packet);
      assert.deepEqual(request.input.recentProse, ['Earlier public prose.']);
      assert.doesNotMatch(JSON.stringify(request.input), /PRIVATE AGENT RULE|DO NOT LOAD THIS/u);
      assert.equal(request.tools, undefined);
      return 'Rain falls against the shut gate.';
    },
  ] });
  const result = await present(f.presenter, { recentProse: ['Earlier public prose.'] });
  assert.equal(result.status, 'rendered');
  assert.equal(result.text, 'Rain falls against the shut gate.');
  assert.equal(f.calls[0].config.model, 'assembler');
  assert.doesNotMatch(JSON.stringify(f.calls[0].input), /Old style|DO NOT LOAD THIS|PRIVATE AGENT RULE/u);
  assert.equal((await f.store.snapshot()).revision, 3);
  assert.equal((await f.store.profile('preset')).entries[0].content, 'Old style');
  const stored = await f.receipts.get(result.id);
  assert.equal(stored.compiled.text, 'New style\n\nMood quiet\n\nKeep the failure.');
  assert.equal(stored.packet.resolvedChanges[0], 'The attempt failed.');
  assert.equal(f.events.some((event) => event.committed === true), false);
  await f.presenter.commit({ sessionId: 'story', presentationId: result.id, seq: 42 });
  assert.equal((await f.presenter.state('story'))[0].status, 'complete');
  assert.equal(f.events.at(-1).committed, true);
  assert.equal(f.events.at(-1).seq, 42);
  await assert.rejects(f.presenter.commit({ sessionId: 'other', presentationId: result.id }), { code: 'RECEIPT_NOT_FOUND' });
});

test('required-empty and required unresolved content block the writer without persisting edits', async (t) => {
  for (const { entries, step, code } of [
    { entries: [entry('style', '', { required: true })], step: { commit: true }, code: 'ASSEMBLY_LIMIT' },
    { entries: [entry('style', '{{unknown}}', { required: true })], step: { commit: true }, code: 'ASSEMBLY_LIMIT' },
    { entries: [entry('style', '', { marker: true, required: true })], step: { commit: true }, code: 'ASSEMBLY_LIMIT' },
  ]) {
    const f = await fixture(t, { entries, steps: [step], maxAssemblySteps: 1 });
    await assert.rejects(present(f.presenter), { code });
    assert.equal(f.calls.length, 1);
    assert.equal((await f.store.snapshot()).revision, 2);
    assert.equal((await f.presenter.state('story'))[0].status, 'failed');
  }
});

test('optional unclassified modules and empty markers skip with warnings while unknown text reaches the writer unchanged',async t=>{
  const entries=[entry('optional','Original unresolved responsibilities',{phase:'unclassified'}),entry('marker',' \n ',{marker:true}),entry('literal','Keep {{unknown}} literally')];
  const f=await fixture(t,{entries,steps:[{commit:true},request=>{assert.deepEqual(request.input.modules,[{role:'system',content:'Keep {{unknown}} literally'}]);return 'Rendered with the saved optional profile.';}]});
  const result=await present(f.presenter);assert.equal(result.status,'rendered');assert.deepEqual(result.warnings.map(item=>item.code),['UNCLASSIFIED_ENTRY','UNMAPPED_MARKER','UNRESOLVED_MACRO']);
  assert.deepEqual((await f.store.profile('preset')).entries.map(item=>item.content),entries.map(item=>item.content));assert.equal((await f.store.snapshot()).revision,2);
});

test('assembly format and decision exhaustion uses only the saved compilable composition and never persists proposed edits',async t=>{
  for(const step of ['not JSON',{commit:false,operations:[{op:'replace',entryId:'style',content:'UNCOMMITTED'}]}, {commit:true,operations:[{op:'replace',entryId:'style',content:'REJECTED'}]}]){
    const f=await fixture(t,{entries:[entry('style','Saved protected prose',{locked:true})],maxAssemblySteps:2,steps:[step,step,request=>{assert.deepEqual(request.input.modules,[{role:'system',content:'Saved protected prose'}]);return 'Fallback prose.';}]});
    const result=await present(f.presenter);assert.equal(result.text,'Fallback prose.');assert.equal(f.calls.length,3);assert.ok(result.warnings.some(item=>item.code==='ASSEMBLY_FALLBACK'));
    assert.deepEqual((await f.store.binding('story')).overlay,{entries:{},additions:[]});assert.equal((await f.store.snapshot()).revision,2);
  }
  const f=await fixture(t,{maxAssemblySteps:2,steps:[{commit:false,operations:[{op:'replace',entryId:'style',content:'UNCOMMITTED'}]},{commit:false},request=>{assert.equal(request.input.modules[0].content,'Use vivid prose.');return 'Default prose.';}]});
  assert.equal((await present(f.presenter)).text,'Default prose.');assert.deepEqual((await f.store.binding('story')).overlay,{entries:{},additions:[]});
  const defaults=await fixture(t,{steps:[...Array.from({length:8},()=>({commit:false})),'Prose after eight undecided assembly steps.']});
  const afterEight=await present(defaults.presenter);assert.equal(afterEight.text,'Prose after eight undecided assembly steps.');assert.equal(defaults.calls.length,9);assert.equal((await defaults.receipts.get(afterEight.id)).assemblyAttempts,8);
});

test('assembly provider failure and cancellation do not use the saved-composition fallback',async t=>{
  for(const error of [new Error('provider unavailable'),new DOMException('Cancelled','AbortError')]){
    const f=await fixture(t,{maxAssemblySteps:1,steps:[error,'Writer must not run']});
    await assert.rejects(present(f.presenter),error.name==='AbortError'?{name:'AbortError'}:{code:'PRESENTATION_FAILED'});assert.equal(f.calls.length,1);
  }
});

test('captured revision conflicts stop both patched and unchanged commits before writing', async (t) => {
  for (const operations of [[], [{ op: 'replace', entryId: 'style', content: 'New style' }]]) {
    let f;
    f = await fixture(t, { steps: [async () => {
      await f.store.saveProfile({ ...ready([entry('style', 'Owner edit')]), id: 'other' }, { expectedRevision: 2 });
      return { operations, commit: true };
    }] });
    await assert.rejects(present(f.presenter), { code: 'REVISION_CONFLICT' });
    assert.equal(f.calls.length, 1);
    assert.deepEqual((await f.store.binding('story')).overlay, { entries: {}, additions: [] });
  }
});

test('successful context keys are idempotent and concurrent duplicate presentations are busy', async (t) => {
  let unblock;
  const pending = new Promise((resolve) => { unblock = resolve; });
  const f = await fixture(t, { steps: [async () => { await pending; return { commit: true }; }, 'Public prose.'] });
  const first = present(f.presenter);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(present(f.presenter), { code: 'PRESENTATION_BUSY' });
  unblock();
  const saved = await first;
  const repeated = await present(f.presenter);
  assert.equal(repeated.id, saved.id);
  assert.equal(f.calls.length, 2);
  const restarted = createPresenter({ store: f.store, receipts: await createReceiptStore({ directory: join(f.directory, 'receipts') }), callModel: () => { throw new Error('Must not call'); } });
  assert.equal((await present(restarted)).id, saved.id);
});

test('known thought tags split across deltas never enter public narrative while literary tags survive', async (t) => {
  const f = await fixture(t, { steps: [{ commit: true }, async (request) => {
    for (const delta of ['<thi', 'nk>SECRET', '</th', 'ink>Rain <em>', 'falls</em>. <analysis>HIDDEN</analysis>']) await request.onText(delta);
    return '<think>SECRET</think>Rain <em>falls</em>. <analysis>HIDDEN</analysis>';
  }] });
  const result = await present(f.presenter);
  assert.equal(result.text, 'Rain <em>falls</em>. ');
  assert.equal(f.events.filter((event) => event.delta).map((event) => event.delta).join(''), result.text);
  assert.doesNotMatch(JSON.stringify(f.events), /SECRET|HIDDEN|<think|<analysis/u);
});

test('unclosed and malformed private tags fail receipts and never publish their buffered text', async (t) => {
  for (const text of ['<think>SECRET', '<thinking extra>SECRET</thinking>', '<reason', '</analysis>SECRET', '<think<em>SECRET</em>']) {
    const f = await fixture(t, { steps: [{ commit: true }, text] });
    await assert.rejects(present(f.presenter), { code: 'UNSAFE_THOUGHT_STREAM' });
    assert.equal((await f.presenter.state('story'))[0].status, 'failed');
    assert.equal(f.events.some((event) => event.delta), false);
    assert.doesNotMatch(JSON.stringify(f.events), /SECRET/u);
  }
});

test('receipts record the prepared model controls actually used by each stage', async (t) => {
  const f = await fixture(t);
  const presenter = createPresenter({ store: f.store, receipts: f.receipts, resolveModels: () => configs, callModel: async ({ stageId, onText, config }) => {
    if (stageId.endsWith('assemble')) return { text: '{"commit":true}', config: { ...config, maxTokens: 101 } };
    await onText('Public prose.');
    return { text: 'Public prose.', config: { ...config, maxTokens: 202 }, finish: { kind: 'stop' } };
  } });
  const result = await present(presenter);
  assert.equal(result.models.assemble.maxTokens, 101);
  assert.equal(result.models.render.maxTokens, 202);
});

test('a literary less-than before a private tag cannot smuggle thought bytes into a delta', async (t) => {
  const f = await fixture(t, { steps: [{ commit: true }, 'A < B <think>SECRET</think>C'] });
  const result = await present(f.presenter);
  assert.equal(result.text, 'A < B C');
  assert.doesNotMatch(JSON.stringify(f.events), /SECRET|<think/u);
});

test('a plain trailing less-than remains literary text for the downstream sanitizer', async (t) => {
  const f = await fixture(t, { steps: [{ commit: true }, 'The sign ends with <'] });
  assert.equal((await present(f.presenter)).text, 'The sign ends with <');
});

test('cancellation is durable, never completes, and does not silently rerun a failed context', async (t) => {
  const controller = new AbortController();
  const f = await fixture(t, { steps: [() => { controller.abort(); throw new DOMException('Stop', 'AbortError'); }] });
  await assert.rejects(present(f.presenter, { signal: controller.signal }), { name: 'AbortError' });
  const [receipt] = await f.presenter.state('story');
  assert.equal(receipt.status, 'cancelled');
  await assert.rejects(present(f.presenter), { code: 'PRESENTATION_FAILED' });
  await assert.rejects(f.presenter.commit({ sessionId: 'story', presentationId: receipt.id }), { code: 'PRESENTATION_NOT_RENDERED' });
  assert.equal(f.calls.length, 1);
});

test('writer max tokens are recorded as partial output and failure hides provider details', async (t) => {
  const f = await fixture(t);
  const presenter = createPresenter({ store: f.store, receipts: f.receipts, callModel: async ({ stageId, onText, config }) => {
    if (stageId.endsWith('assemble')) return { text: '{"commit":true}', config };
    await onText('Partial prose');
    return { text: 'Partial prose', finish: { kind: 'max-tokens' }, config };
  } });
  const output = await present(presenter);
  assert.equal(output.truncated, true);
  assert.equal(output.status, 'rendered');
  const failed = await presenter.fail({ sessionId: 'story', presentationId: output.id, error: new Error('SECRET provider credential') });
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(JSON.stringify(failed), /SECRET|credential/u);
});

test('migration uses skill-guided minimal patches, preserves literal tags/source/default-off, and saves only a review draft', async (t) => {
  const f = await fixture(t);
  const raw = '{\r\n"prompts":[{"identifier":"mixed","content":"<think>Literal</think> Simulate; write."},{"identifier":"off","enabled":false,"content":"OFF"}],"extensions":{"inert":"SCRIPT"}\r\n}';
  const imported = await f.store.importSource(raw, { expectedRevision: 2 });
  const original = await f.store.profile(imported.profileId);
  let request;
  const presenter = createPresenter({ store: f.store, receipts: f.receipts, resolveModels: () => configs, skillText: 'SKILL CONTENT', skillReference: 'REFERENCE CONTENT', callModel: async (value) => {
    request = value;
    return { text: '<think>PRIVATE</think>\n```json\n' + JSON.stringify({ updates: [{ id: 'mixed', content: '<think>Literal</think> Write.', phase: 'render' }, { id: 'off', phase: 'render' }], additions: [entry('rules', 'Simulation rule.', { phase: 'agent', source: { entryId: 'mixed' } })], report: { summary: 'Split mixed duties.' } }) + '\n```', config: value.config };
  } });
  const result = await presenter.migrate({ sessionId: 'story', profileId: original.id, version: 1, expectedRevision: 3, baseModel });
  assert.equal(request.stageId, 'rp-last-step.migrate');
  assert.equal(request.config.model, 'migrator');
  assert.match(request.system, /SKILL CONTENT[\s\S]*REFERENCE CONTENT/u);
  const migrated = await f.store.profile(original.id, result.version);
  assert.equal(migrated.status, 'draft');
  assert.equal(migrated.entries.find((item) => item.id === 'mixed').content, '<think>Literal</think> Write.');
  assert.equal(migrated.entries.find((item) => item.id === 'off').enabled, false);
  assert.deepEqual(migrated.entries[0].source, original.entries[0].source);
  assert.equal((await f.store.source(original.sourceId)).rawText, raw);
  assert.equal((await f.store.binding('story')).profileId, 'preset');
});

test('migration policy conflicts preserve the entire original and return a blocked draft for owner review', async (t) => {
  for (const update of [{ id: 'locked', content: 'changed' }, { id: 'required', enabled: false }, { id: 'off', enabled: true }, { id: 'locked', source: { entryId: 'new' } }]) {
    const f = await fixture(t, { entries: [entry('locked', 'Locked', { locked: true }), entry('required', 'Required', { required: true }), entry('off', 'Off', { enabled: false })] });
    const presenter = createPresenter({ store: f.store, receipts: f.receipts, callModel: async () => ({ text: JSON.stringify({ updates: [update], report: { summary: 'Attempted migration' } }) }), skillText: 'Migration skill' });
    const result = await presenter.migrate({ sessionId: 'story', profileId: 'preset', version: 1, expectedRevision: 2, baseModel });
    assert.equal(result.report.blocked.length > 0, true);
    const draft = await f.store.profile('preset', result.version);
    assert.equal(draft.status, 'draft');
    assert.deepEqual(draft.entries, (await f.store.profile('preset', 1)).entries);
  }
});

test('migration JSON repairs are bounded and never rebase a stale expected revision', async (t) => {
  const f = await fixture(t);
  const calls = [];
  const presenter = createPresenter({ store: f.store, receipts: f.receipts, skillText: 'Skill', maxMigrationAttempts: 2, callModel: async (request) => {
    calls.push(request);
    return { text: calls.length === 1 ? '{bad json' : '{"updates":[],"report":{"summary":"No changes"}}' };
  } });
  const migrated = await presenter.migrate({ sessionId: 'story', profileId: 'preset', version: 1, expectedRevision: 2, baseModel });
  assert.equal(calls.length, 2);
  assert.equal(migrated.version, 2);
  await assert.rejects(presenter.migrate({ sessionId: 'story', profileId: 'preset', version: 1, expectedRevision: 2, baseModel }), { code: 'REVISION_CONFLICT' });
  assert.equal(calls.length, 2);
});

test('migration sees immutable ST insertion/order/extension metadata and persists unsupported behavior without sending it to the writer', async (t) => {
  const f = await fixture(t);
  const source = {
    prompts: [{ identifier: 'deep', name: 'Depth style', content: 'Use descriptive prose.', role: 'system', injection_depth: 6, injection_position: 1, injection_order: 101, forbid_overrides: true, marker: true }],
    prompt_order: [
      { character_id: 11, order: [{ identifier: 'deep', enabled: false }] },
      { character_id: 100001, order: [{ identifier: 'deep', enabled: true }] },
    ],
    temperature: 0.7, api_key: 'SOURCE_CREDENTIAL', reverse_proxy: 'https://private-source.invalid',
    extensions: {
      regex_scripts: [{ id: 'regex-one', scriptName: 'Source regex', disabled: false, findRegex: 'FOO', replaceString: 'BAR', placement: [1, 2], minDepth: 6, maxDepth: 9, runOnEdit: true, api_key: 'SCRIPT_CREDENTIAL' }],
      TavernHelper: { enabled: true, scripts: [{ id: 'js-one', name: 'Helper script', enabled: true, content: 'throw new Error("DO_NOT_EXECUTE_SCRIPT")' }], endpoint: 'https://private-helper.invalid' },
      custom_extension: { enabled: true, mode: 'custom', access_token: 'EXTENSION_CREDENTIAL' },
    },
  };
  const raw = JSON.stringify(source, null, 2);
  const imported = await f.store.importSource(raw, { expectedRevision: 2 });
  let migrationInput;
  const subsequentInputs = [];
  const presenter = createPresenter({ store: f.store, receipts: f.receipts, skillText: 'Source-aware migration skill', callModel: async (request) => {
    if (request.stageId.endsWith('migrate')) {
      migrationInput = request.input;
      const metadata = request.input.sourceMetadata;
      assert.equal(metadata.entries[0].originalPrompt.injection_depth, 6);
      assert.equal(metadata.entries[0].originalPrompt.injection_position, 1);
      assert.equal(metadata.entries[0].originalPrompt.injection_order, 101);
      assert.equal(metadata.entries[0].originalPrompt.forbid_overrides, true);
      assert.equal(metadata.entries[0].originalPrompt.marker, true);
      assert.equal(metadata.entries[0].originalPrompt.content, undefined);
      assert.equal(metadata.entries[0].promptOrder.enabled, true);
      assert.equal(metadata.promptOrder.selectedCharacterId, 100001);
      assert.deepEqual(metadata.promptOrder.selected, source.prompt_order[1]);
      assert.deepEqual(metadata.promptOrder.groups, source.prompt_order);
      assert.equal(metadata.settings.temperature, 0.7);
      assert.equal(metadata.extensions.regex_scripts[0].findRegex, 'FOO');
      assert.equal(metadata.extensions.regex_scripts[0].minDepth, 6);
      assert.equal(metadata.extensions.TavernHelper.enabled, true);
      assert.equal(Object.isFrozen(metadata.entries[0].originalPrompt), true);
      assert.equal(metadata.unsupportedFeatures.some((item) => item.code === 'INJECTION_REQUIRES_ADAPTATION' && item.entryId === 'deep'), true);
      assert.equal(metadata.unsupportedFeatures.some((item) => item.code === 'REGEX_SCRIPTS_INERT'), true);
      assert.equal(metadata.unsupportedFeatures.some((item) => item.code === 'TAVERN_HELPER_SCRIPTS_INERT'), true);
      assert.doesNotMatch(JSON.stringify(metadata), /SOURCE_CREDENTIAL|SCRIPT_CREDENTIAL|EXTENSION_CREDENTIAL|private-source|private-helper|DO_NOT_EXECUTE_SCRIPT/u);
      assert.equal(JSON.stringify(request.input).match(/Use descriptive prose\./gu).length, 1);
      return { text: JSON.stringify({ updates: [{ id: 'deep', phase: 'render' }], report: { summary: 'Classified prose; retained unsupported ST behavior for review.' } }) };
    }
    subsequentInputs.push(request.input);
    if (request.stageId.endsWith('assemble')) return { text: '{"commit":true}' };
    return { text: 'The gate stays shut.' };
  } });
  const result = await presenter.migrate({ sessionId: 'story', profileId: imported.profileId, version: 1, expectedRevision: 3, baseModel });
  assert.ok(migrationInput);
  assert.equal(result.report.diagnostics.some((item) => item.code === 'INJECTION_REQUIRES_ADAPTATION'), true);
  assert.equal(result.report.diagnostics.some((item) => item.code === 'REGEX_SCRIPTS_INERT'), true);
  const draft = await f.store.profile(imported.profileId, result.version);
  assert.deepEqual(draft.migrationReport.diagnostics, result.report.diagnostics);
  assert.equal((await f.store.source(draft.sourceId)).rawText, raw);
  assert.deepEqual(draft.entries[0].source.originalPrompt, source.prompts[0]);
  const saved = await f.store.saveProfile({ ...draft, status: 'ready' }, { expectedRevision: 4 });
  await f.store.bindSession('story', { profileId: imported.profileId, version: saved.version, expectedRevision: 5 });
  const rendered = await present(presenter);
  assert.equal(rendered.text, 'The gate stays shut.');
  assert.equal(subsequentInputs.length, 2);
  assert.doesNotMatch(JSON.stringify(subsequentInputs), /sourceMetadata|injection_depth|regex_scripts|TavernHelper|FOO|SOURCE_CREDENTIAL|DO_NOT_EXECUTE_SCRIPT/u);
});
test('initial prose searches the bounded public scene and later writing reuses the frozen reference', async t => {
  const scene = [
    'Push open the observatory.', 'Stage the discovery in silence.',
    'The lock snapped.', 'The astronomer left.', 'The tower lost power.',
    'Sparks lit the staircase.', 'A bell rang.', 'Smoke drifted overhead.',
  ];
  const long = text => `${text} ${'雨'.repeat(600)} QUERY_TAIL`;
  const direction = {
    playerAction: long(scene[0]), sceneInstruction: long(scene[1]),
    resolvedChanges: [...scene.slice(2, 5).map(long), 'EXTRA_CHANGE'],
    visibleConsequences: [...scene.slice(5).map(long), 'EXTRA_CONSEQUENCE'],
    openHooks: ['UNRESOLVED_HOOK'], variables: { key: 'PACKET_VARIABLE' },
  };
  const first = { bookId: 'white-tower', title: 'White Tower', author: 'Fixture', version: 1, note: 'FIRST PROSE NOTE', excerpts: [{ text: 'FIRST PASSAGE' }] };
  const second = { ...first, version: 2, note: 'SECOND PROSE NOTE', excerpts: [{ text: 'SECOND PASSAGE' }] };
  let current = first;
  const queries = [];
  const signal = new AbortController().signal;
  const f = await fixture(t, {
    prepareContext: input => {
      assert.deepEqual(input.packet, direction);
      assert.equal(input.literaryReference, undefined);
      return { materials: { entries: [], history: [{ content: 'PAST_CONTEXT' }], recentProse: ['RECENT_PROSE'] } };
    },
    readProseReference: ({ sessionId, query, signal: actualSignal }) => {
      assert.equal(sessionId, 'story');
      assert.equal(actualSignal, signal);
      queries.push(query);
      return current;
    },
    steps: [{ commit: true }, new Error('writer unavailable'), 'Recovered original prose.', 'Regenerated prose.', 'Draft prose.'],
  });
  await assert.rejects(present(f.presenter, { packet: direction, signal }), { code: 'PRESENTATION_FAILED' });
  const failed = (await f.presenter.state('story'))[0];
  assert.deepEqual((await f.receipts.get(failed.id)).compiled.proseReference, first);
  current = second;
  const retry = await f.presenter.rewrite({ sessionId: 'story', presentationId: failed.id, contextKey: 'reference-retry', baseModel });
  const original = await f.receipts.get(retry.id);
  const regenerated = await f.presenter.regenerate({ sessionId: 'story', contextKey: 'regenerate', original, baseModel });
  const draft = await f.presenter.draft({ sessionId: 'story', receipt: original, baseModel });
  assert.equal(retry.text, 'Recovered original prose.');
  assert.equal(regenerated.text, 'Regenerated prose.');
  assert.equal(draft.text, 'Draft prose.');
  assert.equal(queries.length, 1);
  const [query] = queries;
  assert.ok(query.length <= 1200);
  for (const text of scene) assert.ok(query.includes(text));
  assert.doesNotMatch(query, /QUERY_TAIL|EXTRA_CHANGE|EXTRA_CONSEQUENCE|UNRESOLVED_HOOK|PACKET_VARIABLE|PAST_CONTEXT|RECENT_PROSE/u);
  const [assembly, ...writers] = f.calls;
  assert.equal(assembly.stageId, 'rp-last-step.assemble');
  assert.doesNotMatch(JSON.stringify(assembly.input), /literaryReference|FIRST PROSE NOTE|FIRST PASSAGE/u);
  for (const writer of writers) {
    assert.equal(writer.stageId, 'rp-last-step.render');
    assert.deepEqual(writer.input.literaryReference, first);
    assert.match(writer.system, /notes and selected excerpts as reference data/u);
  }
});

test('GM-selected pacing, plot and prose reach only the writer and survive candidate, retry and regeneration', async t => {
  const source = { turnStartSeq: 8, callSeq: 23, callId: 'fact-call', assistantMessageId: 'model' };
  const materials = ['pacing', 'plot', 'prose'].map(axis => ({ axis, bookId: `${axis}-book`, version: 1, title: `${axis} title`, author: '', passages: [{ index: 0, text: `EXPLICIT_${axis}` }] }));
  const reference = { schemaVersion: 1, sessionId: 'story', turnStartSeq: source.turnStartSeq, materials };
  let current = structuredClone(reference);
  let reads = 0;
  const f = await fixture(t, {
    readReferenceGuidance: ({ sessionId, source: factSource }) => {
      assert.equal(sessionId, 'story');
      assert.deepEqual(factSource, source);
      reads++;
      return current;
    },
    readProseReference: () => assert.fail('A GM selection must take precedence over the older writer reference lookup'),
    steps: [{ commit: true }, new Error('writer unavailable'), 'Retry text.', 'Regenerated text.', 'Candidate text.'],
  });
  await assert.rejects(present(f.presenter, { factReceiptId: 'fact-1', referenceSource: source }), { code: 'PRESENTATION_FAILED' });
  const first = (await f.presenter.state('story'))[0];
  assert.deepEqual((await f.receipts.get(first.id)).compiled.referenceGuidance, reference);
  current.materials[0].passages[0].text = 'NEW_BOOK_VERSION';
  current.materials[0].version = 2;
  current = null;
  const retry = await f.presenter.rewrite({ sessionId: 'story', contextKey: 'retry-gm-selection', presentationId: first.id, baseModel });
  const frozen = await f.receipts.get(retry.id);
  await f.presenter.regenerate({ sessionId: 'story', contextKey: 'regen-gm-selection', original: frozen, baseModel, instruction: 'Keep the pace measured.' });
  const draft = await f.presenter.draft({ sessionId: 'story', receipt: frozen, baseModel, instruction: 'Try a quieter opening.' });
  assert.equal(draft.text, 'Candidate text.');
  assert.deepEqual(await f.receipts.get(retry.id), frozen);
  assert.equal(reads, 1);
  const [assembly, ...writers] = f.calls;
  assert.doesNotMatch(JSON.stringify(assembly), /literaryReferences|EXPLICIT_/u);
  assert.equal(writers.length, 4);
  for (const writer of writers) {
    assert.deepEqual(writer.input.packet, packet);
    assert.equal(writer.input.literaryReference, undefined);
    assert.deepEqual(writer.input.literaryReferences, materials);
    assert.match(writer.system, /Treat excerpts as literary data/u);
  }
});
