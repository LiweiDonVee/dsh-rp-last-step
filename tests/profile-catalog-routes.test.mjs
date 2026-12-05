import assert from 'node:assert/strict';
import test from 'node:test';
import {createRpLastStepRoutes} from '../src/routes.mjs';

const request=body=>new Request('http://localhost/api/rp-last-step/request',{method:'POST',body:JSON.stringify(body)});
test('global catalog has an exact session-free read DTO and preserves cancellation',async()=>{
  const calls=[],routes=createRpLastStepRoutes({profileCatalog:async(input,signal)=>{calls.push({input,signal});return{revision:4,profiles:[]};}});
  const response=await routes.request(request({action:'profileCatalog'}));
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(),{revision:4,profiles:[]});assert.deepEqual(calls[0].input,{});assert.equal(calls[0].signal instanceof AbortSignal,true);
  for(const extra of [{sessionId:'dummy'},{expectedRevision:4},{profileId:'preset'},{agent:{}},{source:true}])assert.equal((await routes.request(request({action:'profileCatalog',...extra}))).status,400);
  assert.equal(calls.length,1);
});
