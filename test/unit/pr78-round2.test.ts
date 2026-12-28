import {spawnSync} from "node:child_process";
// Review probes. Run from repository root with node --import tsx --test test/unit/pr78-round2.test.ts
// No network. Supabase transport and embedding API use synthetic responses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { Brain } from '../../src/brain.js';
import { loadConfig } from '../../src/config.js';
import { OpenAILargeEmbedder, createEmbedder, type RecallEmbedder } from '../../src/embeddings.js';
import { OPENAI_CONSENT_VERSION } from '../../src/openai-consent.js';
import { runReembed, LARGE_PRICE_PER_M } from '../../src/reembed.js';
const owner = '00000000-0000-4000-8000-000000000001';
const vector = [1, ...Array<number>(3071).fill(0)];
const base = {name:'synthetic', embedMany:async()=>[vector.slice(0,384)]};
const opts = {sweepLimit:5, semanticThreshold:0.4};
const cue = (i:number, text='x') => ({id:String(i),cue_text:text,owner_id:owner,kind:'semantic'});
function fixture(n:number, text='x') {
  const rows=Array.from({length:n},(_,i)=>cue(i+1,text));
  const saved=new Set<string>();
  const state={active:true, beforeClaim:()=>{}, onRead:()=>{}, matches:[] as string[]};
  const db=createClient('https://example.invalid','synthetic',{global:{fetch: async(input,init)=>{
    const u=new URL(String(input)), name=u.pathname.split('/').at(-1);
    if(name==='memory_cues'){
      if(init?.method==='PATCH') state.beforeClaim();
      const eligible=state.active||!u.searchParams.has('memories.status');
      const after=Number(u.searchParams.get('id')?.replace(/^gt\./,'')||0);
      const result=eligible?rows.filter(r=>!saved.has(r.id)&&Number(r.id)>(after||0)).slice(0, Number(u.searchParams.get('limit')??1000)):[];
      const body=Response.json(result);
      if(init?.method!=='PATCH') state.onRead();
      return body;
    }
    if(name==='brain_cue_large_set'){
      const before=saved.size;
      for(const r of JSON.parse(String(init?.body)).p_rows) saved.add(r.id);
      return Response.json(saved.size-before);
    }
    if(name==='brain_match_cues_large'||name==='brain_match_cues'){
      state.matches.push(name);
      if(!state.active || (name==='brain_match_cues_large'&&saved.size<rows.length))return Response.json([]);
      return Response.json([{memory_id:'target',summary:'match',activation:0.8,created_at:'2026-01-01',strength:0.5,salience:0.9,similarity:0.8,exact:false}]);
    }
    if(name==='openai_consent_now')return Response.json(u.searchParams.get('owner_id')==='gt.'+owner?[]:[{owner_id:owner,state:'agreed',version:OPENAI_CONSENT_VERSION}]);
    if(name==='openai_spend_reserve')return Response.json('ok');
    throw Error('unexpected request '+name);
  }}});
  const brain=(embedder:RecallEmbedder,startsAt=0)=>new Brain(db,owner,base,{...opts,recall:{embedder,floor:0.4,top:2,startsAt}});
  return {brain,db,state,rows};
}
function watch(sent:string[]):RecallEmbedder{
  return {dims:3072,name:'synthetic',async embedMany(texts,lane){if(lane==='backfill')sent.push(...texts);return texts.map(()=>vector)}};
}
for(const mode of ['already archived','archive before claim','archive before CLI claim']){
  test(mode+' excludes a cue from provider requests',async()=>{
    const f=fixture(1);
    const sent:string[]=[];
    if(mode==='already archived')f.state.active=false;
    else f.state.beforeClaim=()=>{f.state.active=false};
    if(mode.includes('CLI'))await runReembed(f.db,watch(sent),{maxUsd:1});
    else await f.brain(watch(sent)).sweep('question',null,new Date(),{dryRun:true});
    assert.deepEqual(sent,[]);
  });
}
test('activation during backfill does not silently drop the new semantic match',async()=>{
  const f=fixture(1);
  const e:RecallEmbedder={dims:3072,name:'synthetic',async embedMany(texts,lane){
    if(lane==='backfill')f.rows.push(cue(2,"target"));
    return texts.map(()=>vector);
  }};
  const s=await f.brain(e).sweep('paraphrase',null,new Date(),{dryRun:true});
  assert.equal(s.hits.length,1,'matchers called: '+f.state.matches.join(','));
});
for(const mode of ['reported','missing usage','lost response']){
  test('CLI budget covers '+mode,async()=>{
    const retry=mode==='lost response';
    const f=fixture(retry?1:150,retry?'1a2b3c':'x');
    const cap=retry?7:100;
    let counted=0, sent=0, attempts=0;
    const e=new OpenAILargeEmbedder('synthetic',(_,u)=>{counted+=u.inputTokens},async(_,init)=>{
      const texts:string[]=JSON.parse(String(init?.body)).input;
      const tokens=retry?6:texts.length;
      sent+=tokens;
      attempts++;
      if(retry && attempts===1)throw new Error('answer lost after processing');
      return Response.json({data:texts.map((_,index)=>({index,embedding:vector})),...(mode==='missing usage'?{}:{usage:{prompt_tokens:tokens}})});
    },0);
    await runReembed(f.db,e,{maxUsd:cap*LARGE_PRICE_PER_M/1e6,tokensSoFar:()=>counted});
    assert.ok(sent<=cap,JSON.stringify({cap,sent,counted,attempts}));
  });
}
test('future notice prevents paid base provider from sending text or rejects conflicting configuration', async t=>{
  for (const [k,v] of Object.entries({SUPABASE_URL:'https://example.invalid',SUPABASE_ANON_KEY:'synthetic',SUPABASE_SERVICE_ROLE_KEY:'synthetic',OPENAI_API_KEY:'synthetic',EMBED_PROVIDER:'openai',RECALL_EMBEDDER:'openai-large',RECALL_OPENAI_FROM:'2099-01-05T15:00:00Z'})){
    const old=process.env[k];process.env[k]=v;t.after(()=>{if(old===undefined) delete process.env[k];else process.env[k]=old});
  }
  const sent:string[]=[];
  t.mock.method(globalThis,'fetch',async (_:unknown,init:RequestInit)=>{
    sent.push(JSON.parse(String(init.body)).model);
    return Response.json({data:[{index:0,embedding:vector.slice(0,384)}]});
  });
  let cfg;try{cfg=loadConfig()}catch(error){assert.match(String(error),/EMBED_PROVIDER/);return}
  const f=fixture(0);
  const b=new Brain(f.db,owner,createEmbedder(cfg.embedProvider),{...opts,recall:{...cfg.recall!,embedder:watch(sent)}});
  await b.sweep('question',null,new Date(),{dryRun:true});
  assert.deepEqual(sent,[]);
});

// Intercept every fetch in the CLI subprocess. Never inherit project keys.
const interceptor = `globalThis.fetch=async(url,init)=>{
  const u=new URL(String(url));
  if(u.hostname==='api.openai.com'){
    console.log('MOCK_PROVIDER_REACHED')
    return Response.json({data:[{index:0,embedding:[1,...Array(3071).fill(0)]}],usage:{prompt_tokens:1}})
  }
  if(u.hostname!=='example.invalid')throw Error('unexpected host');
  if(u.pathname.endsWith('memory_cues')){
    if(u.searchParams.has('id')&&u.searchParams.get('id').startsWith('gt.')) return Response.json([]);
    if(init?.method==='HEAD')return new Response(null,{status:200,headers:{'content-range':'0-0/1'}});
    return Response.json([{id:'1',owner_id:'00000000-0000-4000-8000-000000000001',cue_text:'synthetic'}]);
  }
  if(u.pathname.endsWith('brain_cue_large_set'))return Response.json(1);
  if(u.pathname.endsWith('admin_count'))return new Response(null,{status:204});
  throw Error('unexpected request');
};
`;
for (const value of ['2099-01-01T13:00:00Z','0']) {
  test('Bulk command refuses early or malformed start '+value,()=>{
    const result = spawnSync(process.execPath, ['--import','tsx','--import','data:text/javascript,'+encodeURIComponent(interceptor),
      'scripts/reembed-large.ts','--run','--max-usd','0.000002'], {
      encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH, SUPABASE_URL:'https://example.invalid',SUPABASE_SERVICE_ROLE_KEY:'synthetic',
      OPENAI_API_KEY:'synthetic',RECALL_OPENAI_FROM:value},
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout,/MOCK_PROVIDER_REACHED/);
    assert.match(result.stderr,/notice date|RECALL_OPENAI_FROM/i);
    assert.notEqual(result.status,0);
  });
}
