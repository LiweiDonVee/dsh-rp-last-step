import test from 'node:test';
import assert from 'node:assert/strict';
import {baseEvents,baseRef,replacement,presentationId} from './fixtures/narrative-events.mjs';
const readers=await import('../src/narratives.mjs').catch(()=>({}));

test('effective narratives follow content replacements while retaining the actual original call',()=>{
  assert.equal(typeof readers.readNarratives,'function');
  const events=baseEvents();events.push(replacement(events));
  const records=readers.readNarratives('story',events);
  assert.deepEqual(records,[{id:JSON.stringify([presentationId,10]),ref:{...baseRef(),resultSeq:10},turn:1,action:'Push the gate.',actionSource:{messageId:'user',seq:2},text:'The closed gate resists.',createdAt:'2026-10-25T00:00:00Z'}]);
  assert.equal(events[5].data.meta.rpLastStep.record.text,'The gate stays shut.');
});

test('canonical narrative revisions preserve the original fact receipt association',()=>{
  const events=baseEvents();events[5].data.meta.rpLastStep.record.factReceiptId='fact-turn';
  assert.equal(readers.readNarratives('story',events)[0].factReceiptId,'fact-turn');
  events.push(replacement(events));
  assert.equal(readers.readNarratives('story',events)[0].factReceiptId,'fact-turn');
  assert.equal(readers.readNarratives('story',events)[0].text,'The closed gate resists.');
});

test('reading provenance preserves the exact player request and exposes only validated owner metadata',()=>{
  const events=baseEvents(),record=events[5].data.meta.rpLastStep.record;events[2].data.source.rpcId='opening-request';record.playerAction='Frozen original action.';record.ownerOperation={schemaVersion:1,kind:'regenerate-prose',operationId:'owner-1',requestHash:'a'.repeat(64)};
  for(const event of events)if(event.seq>=3){event.seq++;if(event.sourceEventSeqs)event.sourceEventSeqs=event.sourceEventSeqs.map(seq=>seq>=3?seq+1:seq);}
  events.splice(3,0,{seq:3,type:'user/message',surfaceOp:'append',data:{id:'owner-control',role:'user',source:{kind:'rp-last-step-owner',operation:'regenerateProse',operationId:'owner-1'},content:[{type:'text',text:'Only rp_present, do not simulate.'}]}});
  const value=readers.readNarratives('story',events)[0];assert.equal(value.action,'Frozen original action.');assert.equal(value.actionSource,undefined);assert.deepEqual(value.ownerOperation,record.ownerOperation);
  record.ownerOperation.requestHash='invalid';assert.equal(readers.readNarratives('story',events)[0].ownerOperation,undefined);
});

test('an owner fact presentation exposes player provenance only through the actual native receipt source',()=>{
  const events=baseEvents(),record=events[5].data.meta.rpLastStep.record;record.factReceiptId='fact-1';record.playerAction='Push the gate.';record.ownerOperation={schemaVersion:1,kind:'present-fact',operationId:'present-owner',requestHash:'b'.repeat(64)};events[2].data.source.rpcId='player-request';
  for(const event of events)if(event.seq>=3){event.seq+=3;if(event.sourceEventSeqs)event.sourceEventSeqs=event.sourceEventSeqs.map(seq=>seq>=3?seq+3:seq);}
  const receipt={schemaVersion:1,id:'fact-1',sessionId:'story',kind:'turn',packet:{playerAction:'Push the gate.'},source:{assistantMessageId:'fact-assistant',callId:'fact-call',callSeq:4,turnStartSeq:1}};
  events.splice(3,0,{seq:3,type:'assistant/message',surfaceOp:'append',data:{turn:1,step:0,message:{id:'fact-assistant',role:'assistant',source:{kind:'model'},content:[{type:'tool-call',id:'fact-call',name:'rp_commit_turn',arguments:'{}'}]}}},{seq:4,type:'tool/call',data:{turn:1,step:0,callId:'fact-call',name:'rp_commit_turn',arguments:'{}'}},{seq:5,type:'tool/result',surfaceOp:'append',sourceEventSeqs:[4],data:{turn:1,step:0,message:{role:'tool',source:{kind:'tool',callId:'fact-call'},toolCallId:'fact-call',content:[{type:'text',text:JSON.stringify(receipt)}]}}});
  assert.deepEqual(readers.readNarratives('story',events)[0].actionSource,{messageId:'user',requestId:'player-request',seq:2});events[4].data.name='foreign-tool';assert.equal(readers.readNarratives('story',events)[0].actionSource,undefined);
});

test('compaction preserves effective originals but a branch replacement removes them',()=>{
  const events=baseEvents();events.push(replacement(events));
  events.push({seq:12,type:'user/message',surfaceOp:{op:'replace',startSeq:2,endSeq:10},sourceEventSeqs:[2,3,10],data:{source:{kind:'compact-checkpoint'}}});
  assert.equal(readers.readNarratives('story',events)[0].text,'The closed gate resists.');
  events.push({seq:13,type:'user/message',surfaceOp:{op:'replace',startSeq:12,endSeq:12},data:{source:{kind:'runtime-context'}}});
  assert.deepEqual(readers.readNarratives('story',events),[]);
});

test('forged replacement source lists, changed metadata and unrelated assistant calls are excluded',()=>{
  for(const mutate of [event=>{event.sourceEventSeqs=[4]},event=>{event.sourceEventSeqs=[3,4,5]},event=>{event.data.meta.rpLastStep.record.text='forged'},event=>{event.data.message.id='foreign'}]){
    const events=baseEvents(),changed=replacement(events);mutate(changed);events.push(changed);
    assert.deepEqual(readers.readNarratives('story',events),[]);
  }
  const events=baseEvents();events[3].data.message.content[0].id='foreign';
  assert.deepEqual(readers.readNarratives('story',events),[]);
});

test('adoption gates compare the full current ref and reject downstream factual work',()=>{
  const events=baseEvents();
  assert.equal(readers.requireLatestNarrative('story',events,baseRef()).text,'The gate stays shut.');
  events.push(replacement(events));
  assert.throws(()=>readers.requireLatestNarrative('story',events,baseRef()),{code:'NARRATIVE_CONFLICT'});
  const current={...baseRef(),resultSeq:10};
  assert.equal(readers.requireLatestNarrative('story',events,current).ref.resultSeq,10);
  events.push({seq:13,type:'assistant/message',surfaceOp:'append',data:{turn:3,step:1,message:{id:'next-facts',role:'assistant',source:{kind:'model'},content:[{type:'tool-call',name:'rp_commit_turn',id:'fact-next'}]}}},{seq:14,type:'tool/call',data:{turn:3,step:1,name:'rp_commit_turn',callId:'fact-next'}});
  assert.throws(()=>readers.requireLatestNarrative('story',events,current),{code:'DOWNSTREAM_WORK'});
});
