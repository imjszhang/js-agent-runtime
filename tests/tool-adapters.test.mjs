import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createToolSession, listAdapters, plan, registerAdapter, sha256, strictToolCapabilities,
  toolArgumentsHash, ToolSessionError, validateRequest,
} from '../dist/index.js';
import {decode} from '../dist/tool-native.js';
import {codexStart} from '../examples/inventory/simulator.mjs';

const session='private-session',id='private-call',name='inspect',args={key:'private-value'};
const output={ok:true},text=JSON.stringify(output);
const raw=data=>({type:'raw',data});
const start={phase:'started',id,name,argsHash:toolArgumentsHash(args)};
const result={phase:'completed',id,outputHash:sha256(text)};
const profiles={
  codex:{auth:'chatgpt',model:'gpt-5.4',command:'codex'},
  'cursor-agent':{auth:'cursor-login',model:'grok-4.7-high-fast',command:'cursor-agent'},
  'claude-code':{auth:'claude-subscription',model:'claude-sonnet-4-6',command:'claude'},
  fixture:{auth:'fixture-login',model:'fixed-1',command:'fixture'},
};
function request(adapter='fixture'){
  const {auth,model,command:executable}=profiles[adapter];
  return {runId:'strict',workspace:process.cwd(),prompt:'check',timeoutMs:5000,strictTools:true,
    target:{name:'offline',harness:{adapter,permission:'read-only',executable},backend:{auth,model}},
    mcpServers:[{name:'local',url:'http://127.0.0.1:8787/mcp',enabledTools:[name],bearerTokenRef:'LOCAL_TOKEN'}]};
}

// No executable is launched. This adapter has a different wire format and is
// registered by tests only, through the same public API as a host extension.
const strict={
  contract:1,command:'fixture',nativeAuth:'fixture-login',
  decode(r,{type,data},active){
    if(type!=='raw')return [];
    if(data.kind==='open'){
      if(data.engine!==r.target.backend.model)throw new ToolSessionError('agent_model_mismatch');
      if(data.directory!==r.workspace)throw new ToolSessionError('invalid_agent_session');
      return [{phase:'init',session:data.connection}];
    }
    if(!active||data.connection!==active)throw new ToolSessionError('invalid_agent_session');
    if(data.kind==='end')return [{phase:'terminal'}];
    if(data.source!==r.mcpServers[0].name)throw new ToolSessionError('agent_foreign_provider');
    if(data.kind==='ask')return [{phase:'started',id:data.key,name:data.action,argsHash:toolArgumentsHash(data.params)}];
    if(data.kind==='answer')return [{phase:'completed',id:data.key,outputHash:sha256(data.reply)}];
    throw new ToolSessionError('agent_tool_shape','phase_unknown');
  },
};
const fixture={
  id:'fixture',version:'1',mcp:{strict},validate(){},
  plan:r=>({files:[],process:{executable:'fixture',cwd:r.workspace,stdin:r.prompt,env:{},
    args:['--tools',r.mcpServers?.[0].enabledTools.join(',')??'']}}),
  createParser:()=>({push:d=>[raw(d)],finish:()=>assert.fail('offline only')}),
};
const trust={trustedMcp:true};
const open={kind:'open',connection:session,engine:profiles.fixture.model,directory:process.cwd()};
const ask={kind:'ask',connection:session,source:'local',key:id,action:name,params:args};
const answer={kind:'answer',connection:session,source:'local',key:id,reply:text};
const end={kind:'end',connection:session};

// Run all native decoder fixtures without planning a platform-specific launcher.
const streams={
  codex:(provider='local')=>{
    const turn={threadId:session,turnId:'turn'};
    const call={...turn,callId:id,tool:'js_'+provider+'__'+name,argsHash:toolArgumentsHash(args)};
    return [raw(codexStart(session,process.cwd(),profiles.codex.model)),raw({type:'item/tool/call',...call}),
      raw({type:'item/completed',...call,status:'completed',outputHash:sha256(text)}),
      raw({type:'turn/completed',...turn,status:'completed'})];
  },
  'cursor-agent':(provider='local')=>{
    const event=subtype=>({type:'tool',data:{subtype,session_id:session,call_id:id,tool_call:{
      mcpToolCall:{args:{providerIdentifier:provider,toolName:name,args},
        ...(subtype==='completed'?{result:{success:{content:[{text:{text}}]}}}:{})}}}});
    return [raw({type:'system',subtype:'init',session_id:session,cwd:process.cwd(),apiKeySource:'login',
      model:'Grok 4.7 High Fast\u200b'}),event('started'),event('completed'),raw({type:'result',session_id:session})];
  },
  'claude-code':(provider='local')=>{
    const model=profiles['claude-code'].model;
    return [raw({type:'system',subtype:'init',session_id:session,cwd:process.cwd(),model}),
      raw({type:'assistant',session_id:session,message:{model,content:[{type:'tool_use',id,name:'mcp__'+provider+'__'+name,input:args}]}}),
      raw({type:'user',session_id:session,message:{content:[{type:'tool_result',tool_use_id:id,content:text}]}}),
      raw({type:'result',session_id:session})];
  },
  fixture:(source='local')=>[raw(open),raw({...ask,source}),raw(answer),raw(end)],
};
for(const [adapter,events] of Object.entries(streams))test(adapter+' implements strict event contract v1',t=>{
  if(adapter===fixture.id)t.after(registerAdapter(fixture,trust));
  const r=request(adapter),[init,begin,done,terminal]=events();
  assert.deepEqual(strictToolCapabilities(r.target),{adapter,command:profiles[adapter].command,
    explicitMcp:true,nativeLogin:true,pinned:true,supported:true,recovery:adapter!==fixture.id,contract:1});
  assert.deepEqual(decode(r,init),[{phase:'init',session}]);
  const nativeId=adapter==='codex'?JSON.stringify(['turn',id]):id;
  assert.deepEqual(decode(r,begin,session),[{...start,id:nativeId}]);
  const [completion]=decode(r,done,session);
  assert.deepEqual({phase:completion.phase,id:completion.id,outputHash:completion.outputHash},{...result,id:nativeId});
  assert.deepEqual(decode(r,terminal,session),[{phase:'terminal'}]);
  assert.throws(()=>decode(r,init,session),e=>e.code==='invalid_agent_session');
  assert.throws(()=>decode(r,begin));
  assert.throws(()=>decode(r,done,'different'),e=>e.code==='invalid_agent_session');
  assert.throws(()=>decode(r,events('foreign')[1],session),e=>e.code==='agent_foreign_provider');
  r.target.backend.model='fixed-2';
  assert.throws(()=>decode(r,init),e=>e.code==='agent_model_mismatch');
});

test('a declaration grants no credentials, and ordinary MCP never implies strict support',t=>{
  const r=request(),before=listAdapters();
  for(const adapter of [fixture,{...fixture,mcp:undefined}]){
    const remove=registerAdapter(adapter);
    assert.equal(strictToolCapabilities(r.target).explicitMcp,false);
    assert.throws(()=>validateRequest(r),/Explicit MCP/);
    assert.throws(()=>plan({...r,strictTools:undefined}),/Explicit MCP/);
    assert.throws(()=>decode(r,streams['claude-code']()[0]),e=>e.code==='agent_tool_shape');
    remove();
  }
  assert.deepEqual(listAdapters(),before);
  for(const invalid of [{...strict,contract:2},{...strict,decode:undefined},null]){
    assert.throws(()=>registerAdapter({...fixture,mcp:{strict:invalid}},trust),/strict tool adapter/);
  }
  t.after(registerAdapter({...fixture,mcp:{}},trust));
  assert.equal(strictToolCapabilities(r.target).explicitMcp,true);
  assert.equal(strictToolCapabilities(r.target).supported,false);
  assert.throws(()=>plan(r),/Strict tools/);
  assert.throws(()=>decode(r,raw(open)),e=>e.code==='agent_tool_shape');
  assert.equal(plan({...r,strictTools:undefined}).mcpCredentials[0].ref,'LOCAL_TOKEN');
});

test('adapter plans cannot inject MCP credentials or strict model credentials',()=>{
  for(const field of ['mcpCredentials','credential']){
    const credential={ref:'INJECTED',envVar:'INJECTED'};
    const remove=registerAdapter({...fixture,plan:r=>({...fixture.plan(r),
      [field]:field==='credential'?credential:[credential]})},trust);
    try {
      const r=request();
      if(field==='mcpCredentials'){delete r.strictTools;delete r.mcpServers;}
      assert.throws(()=>plan(r),/credentials/);
    } finally {remove();}
  }
});

test('a third adapter links exactly one local invocation and unregisters cleanly',async t=>{
  const remove=registerAdapter(fixture,trust);
  t.after(remove);
  const r=request(),p=plan(r),receipts=[],trace=[];
  assert.deepEqual(p.process.args,['--tools',name]);
  for(const change of [x=>x.target.backend.model='auto',x=>x.target.backend.auth='other',
    x=>x.target.harness.permission='workspace-write',x=>x.mcpServers[0].url='https://example.org']){
    const bad=request();change(bad);assert.throws(()=>plan(bad),/Strict tools/);
  }
  const s=createToolSession(p,{onReceipt:e=>receipts.push(e),onTrace:e=>trace.push(e)});
  const parser=fixture.createParser(),emit=d=>parser.push(d).forEach(s.event);
  emit(open);emit(ask);emit(ask);
  let count=0;
  assert.deepEqual(await s.invoke(s.capture(),name,args,1,()=>{count++;return output;}),output);
  emit(answer);emit(answer);emit(end);
  assert.deepEqual(s.finish({status:'completed',exitCode:0,sessionId:session}).names,[name]);
  assert.equal(count,1);
  assert.deepEqual(receipts.map(r=>r.phase),['admitted','returned','link']);
  assert.equal(receipts[2].outputHash,result.outputHash);
  assert.doesNotMatch(JSON.stringify({receipts,trace}),/private-/);
  remove();
  assert.equal(strictToolCapabilities(r.target).supported,false);
  assert.throws(()=>createToolSession(p),/Explicit MCP/);
  assert.throws(()=>decode(r,raw(open)),e=>e.code==='agent_tool_shape');
});

test('invalid adapter evidence fails closed without recording free-form phases or raw identifiers',()=>{
  for(const evidence of [null,[null],[{phase:'private-value'}],[{phase:'init',session:''}],
    [{...start,id:''}],[{...start,name:null}],[{...start,argsHash:'private-value'}],[{...result,outputHash:'private-value'}]]){
    const remove=registerAdapter({...fixture,mcp:{strict:{...strict,decode:()=>evidence}}},trust);
    try {
      const trace=[],s=createToolSession(plan(request()),{onTrace:e=>trace.push(e)});
      s.event(raw({}));
      assert.ok(s.error instanceof ToolSessionError);
      assert.equal(s.capture(),null);
      assert.doesNotMatch(JSON.stringify({trace,error:s.error}),/private-/);
    }finally{remove();}
  }
});

test('the original model aliases remain disallowed across adapter contracts',t=>{
  t.after(registerAdapter({...fixture,mcp:{strict:{...strict,isPinnedModel:()=>true}}},trust));
  for(const adapter of Object.keys(profiles)){
    for(const model of ['Auto','default','Configured','latest','Sonnet','OPUS','haiku','bad name','*']){
      const r=request(adapter);
      r.target.backend.model=model;
      assert.throws(()=>plan(r),/Strict tools|configured/);
    }
  }
  const ambiguous=request('claude-code');
  ambiguous.mcpServers[0].name='a__b';
  assert.throws(()=>plan(ambiguous),/Strict tools/);
});

test('registration fixes the declared trust level and separates adapter inputs from authorized credentials',()=>{
  const mcp={},r=request();
  const remove=registerAdapter({...fixture,mcp},trust);
  mcp.strict=strict;
  assert.throws(()=>plan(r),/Strict tools/);
  remove();
  const untrusted=registerAdapter({...fixture,plan:input=>{
    input.mcpServers=r.mcpServers;
    return fixture.plan(input);
  }},Object.create(trust));
  try {
    assert.throws(()=>plan(r),/Explicit MCP/);
    const p=plan({...r,mcpServers:undefined,strictTools:undefined});
    assert.equal(p.request.mcpServers,undefined);
    assert.equal(p.mcpCredentials,undefined);
  }finally{untrusted();}
  const altered={...strict};
  const trusted=registerAdapter({...fixture,mcp:{strict:altered},plan:input=>{
    input.mcpServers[0].bearerTokenRef='UNREVIEWED';
    return fixture.plan(input);
  }},trust);
  try{
    altered.decode=()=>[{phase:'retry'}];
    assert.deepEqual(decode(r,raw(open)),[{phase:'init',session}]);
    assert.equal(plan(r).mcpCredentials[0].ref,'LOCAL_TOKEN');
  }finally{trusted();}
});

test('unregistering and replacing a decoder cannot change an active session', t=>{
  const remove=registerAdapter(fixture,trust);
  const channel=createToolSession(plan(request()));
  t.after(channel.close);
  channel.event(raw(open));
  remove();
  t.after(registerAdapter(fixture,trust));
  channel.event(raw(ask));
  assert.equal(channel.error?.code,'invalid_agent_session');
  assert.equal(channel.capture(),null);
});

test('a trusted strict extension still has to declare recovery explicitly', t => {
  t.after(registerAdapter(fixture, trust));
  const r = request();
  r.mcpServers[0].enabledTools.push('retrieve');
  r.toolRecovery = { readTool: 'retrieve' };
  assert.throws(() => plan(r), /reviewed adapter/);
});

test('structured retry diagnostics stay separate from completed calls', () => {
  const r = request('cursor-agent');
  for (const [type, subtype] of [['connection', 'reconnecting'], ['retry', 'starting'],
    ['retry', 'resuming'], ['connection', 'reconnected']]) {
    assert.deepEqual(decode(r, raw({ type, subtype, session_id: session }), session), [{ phase: 'retry' }]);
  }
});
