import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {decode} from '../dist/tool-native.js';
import {createToolSession, plan, strictToolCapabilities, toolArgumentsHash, sha256} from '../dist/index.js';
import {createParser} from '../dist/parsers.js';
import {createCursorParser} from '../dist/cursor-parser.js';

const cursor='cursor-agent',claude='claude-code';
// Plan only supported native login configurations. Decoder fixtures below run on every OS.
const adapters=process.platform==='darwin'?[claude,cursor]:process.platform==='win32'?[cursor]:[claude];
const primary=adapters[0];
const request=(adapter=primary)=>({
  runId:'strict',workspace:process.cwd(),prompt:'test',timeoutMs:5000,strictTools:true,
  target:{name:'target',harness:{adapter,permission:'read-only',executable:adapter===cursor?cursor:'claude',
    ...(adapter===cursor?{useCurrentUserHomeForLogin:true}:{})},backend:adapter===cursor?
    {auth:'cursor-login',model:'grok-4.7-high-fast'}:{auth:'claude-subscription',model:'claude-sonnet-4-6',
      ...(process.platform==='darwin'?{}:{claudeConfigDir:path.join(tmpdir(),'strict-tools-claude')})}},
  mcpServers:[{name:'local',url:'http://127.0.0.1:31337/mcp',bearerTokenRef:'LOOPBACK_TOKEN',enabledTools:['run','read']}]
});

test('restricted mode rejects unreviewed profiles and network scope, other callers are unchanged',()=>{
  for(const change of [
    r=>delete r.mcpServers, r=>r.mcpServers[0].enabledTools=[],r=>delete r.mcpServers[0].enabledTools,
    r=>r.mcpServers[0].url='https://example.org',r=>r.target.backend.model='auto',
    r=>r.target.harness.permission='workspace-write',r=>r.target.backend.auth='claude-config',
    r=>r.target={...r.target,harness:{...r.target.harness,adapter:'codex'},backend:{auth:'chatgpt',model:'gpt-latest'}},
    r=>r.mcpServers.push({...r.mcpServers[0],name:'other'})
  ]) {
    const r=request();change(r);assert.throws(()=>plan(r));
  }
  const normal=request();delete normal.strictTools;
  const p=plan(normal);
  assert.throws(()=>createToolSession(p));
  if(primary===claude) assert.ok(p.process.args.includes('Read,Glob,Grep'));
  else assert.ok(p.process.args.some(a=>a.includes('read_tool_call')));
  assert.equal(strictToolCapabilities({name:'other',harness:{adapter:'codex',permission:'read-only',executable:'codex'},
    backend:{auth:'chatgpt',model:'gpt-5.4'}}).supported,true);
});

const session_id='private-native-session',secret='hidden-input';
const result={sessionId:session_id,status:'completed',exitCode:0};
const args={b:secret,a:1},output={reply:'private-return'};
const raw=(data)=>({type:'raw',data});
function setup(adapter=primary,options={},auto=true) {
  const r=request(adapter),p=plan(r),receipts=[],trace=[];
  const parser=adapter===cursor?createCursorParser(r):createParser(claude);
  const s=createToolSession(p,{onTrace:e=>trace.push(e),onReceipt:e=>receipts.push(e),...options});
  const emit=data=>parser.push(data).forEach(s.event);
  const init=(fields={})=>emit({type:'system',subtype:'init',session_id,cwd:r.workspace,apiKeySource:'login',
    model:adapter===cursor?'Grok 4.7 256K High Fast\u200b\u200b':r.target.backend.model,...fields});
  const send=(id,reply,params=args,name='run')=>{
    const text=JSON.stringify(reply);
    if(adapter===cursor) emit({type:'tool_call',subtype:reply?'completed':'started',session_id,call_id:id,
      tool_call:{mcpToolCall:{args:{providerIdentifier:'local',toolName:name,args:params},
        ...(reply?{result:{success:{content:[{text:{text}}]}}}:{})}}});
    else emit({type:reply?'user':'assistant',session_id,message:{model:r.target.backend.model,content:[reply?
      {type:'tool_result',tool_use_id:id,content:[{type:'text',text}]}:{type:'tool_use',id,name:'mcp__local__'+name,input:params}]}});
  };
  const invoke=(id=1,handle=()=>output,ticket=s.capture(),params={a:1,b:secret})=>s.invoke(ticket,'run',params,id,handle);
  if(auto)init();
  return {s,p,init,send,invoke,trace,receipts};
}

for(const adapter of adapters){
  test(adapter+' native stream uses only the selected tools and links an already waiting RPC once',async()=>{
    const {s,p,send,invoke,trace,receipts}=setup(adapter);
    const argv=p.process.args;
    if(adapter===cursor){
      assert.equal(argv[argv.indexOf('--allowed-tools')+1],'mcp_tool_call,get_mcp_tools_tool_call');
      const cfg=JSON.parse(p.files.find(x=>x.path.endsWith('cli-config.json')).content);
      assert.deepEqual(cfg.permissions.allow,['Mcp(local:run)','Mcp(local:read)']);
    }else{
      assert.equal(argv[argv.indexOf('--tools')+1],'');
      assert.equal(argv[argv.indexOf('--allowedTools')+1],'mcp__local__run,mcp__local__read');
    }
    send('a');
    assert.deepEqual(await invoke(),output);
    send('b');
    let count=0;
    const waiting=invoke(2,()=>{count++;return output;});
    send('a');send('b');
    await delay(10);
    assert.equal(count,0);
    assert.equal(receipts.length,2);
    send('a',output);send('a',output);
    assert.deepEqual(await waiting,output);
    send('b',output);
    assert.equal(count,1);
    assert.deepEqual(s.finish(result).names,['run','run']);
    assert.deepEqual(receipts.map(x=>x.phase),['admitted','returned','link','admitted','returned','link']);
    assert.equal(receipts[0].argsHash,toolArgumentsHash(args));
    assert.equal(receipts[2].outputHash,sha256(JSON.stringify(output)));
    assert.notEqual(receipts[0].nativeIdHash,receipts[3].nativeIdHash);
    assert.ok(trace.some(x=>x.phase==='queued'));
    assert.doesNotMatch(JSON.stringify({trace,receipts}),/private-|hidden-input/);
  });
  test(adapter+' rejects mismatched model, state, foreign tools and malformed stream',()=>{
    for(const [change,code] of [
      [t=>t.init({model:'wrong'}),'agent_model_mismatch'],
      [t=>t.init({session_id:''}),'invalid_agent_session'],
      [t=>t.init({cwd:'/not/a/real/workspace'}),'invalid_agent_session'],
      [t=>{t.init();t.init();},'invalid_agent_session'],
      [t=>{t.init();t.send('a',undefined,args,'other');},'agent_unknown_tool'],
      [t=>t.s.event(raw({text:secret})),'agent_stream_error']
    ]){
      const t=setup(adapter,{},false);change(t);assert.equal(t.s.error?.code,code);
      assert.doesNotMatch(JSON.stringify(t.s.error),/private-|hidden-input/);
    }
  });
}

test('a lost completion expires with or without an announcement, including after a synchronous burst',async()=>{
  for(const kind of ['idle','queued','burst']){
    const {s,send,invoke,receipts}=setup(primary,{completionTimeoutMs:30});
    send('a');await invoke();
    if(kind!=='idle')send('b');
    const blocked=kind==='queued'?assert.rejects(invoke(2,()=>assert.fail()),e=>e.detail==='completion_timeout'):null;
    if(kind==='burst'){
      const until=performance.now()+45;
      while(performance.now()<until) { /* event-loop stall */ }
      send('a',output);
    }else await once(s.signal,'abort');
    if(blocked)await blocked;
    assert.equal(s.error.detail,'completion_timeout');
    assert.equal(s.error.diagnostic.trace.at(-1).phase,'expired');
    assert.equal(receipts.length,2);
    send('a',output);
    assert.equal(receipts.length,2);
  }
});

test('reject pre-announcement headers, duplicate, concurrent, conflicting and reordered operations',async()=>{
  for(const [expected,scenario] of [
    ['early_rpc',async({s,send,invoke})=>{const ticket=s.capture();send('a');await invoke(1,null,ticket);}],
    ['id_conflict',async({send,invoke})=>{send('a');await invoke();send('a',output);send('b');await invoke();}],
    ['argument_mismatch',async({send,invoke})=>{send('a');await invoke(1,null,undefined,{});}],
    ['completion_orphan',({send})=>send('a',output)],
    ['completion_order',({send})=>{send('a');send('a',output);}],
    ['admission_order',({send})=>{send('a');send('b');}],
    ['duplicate_conflict',({send})=>{send('a');send('a',undefined,{});}],
    ['overlap_limit',async({send,invoke})=>{send('a');await invoke();send('b');send('c');}],
    ['return_mismatch',async({send,invoke})=>{send('a');await invoke();send('a',{wrong:true});}],
    ['completion_order',async({send,invoke})=>{send('a');await invoke();send('b');send('b',output);}],
    ['early_rpc',async({send,invoke})=>{send('a');await invoke();send('b');await Promise.allSettled([invoke(2),invoke(3)]);}],
  ]){
    const t=setup();try{await scenario(t);}catch(e){assert.equal(e,t.s.error);}
    assert.equal(t.s.error?.detail,expected);
  }
});

test('abort or receipt persistence failure cannot release a queued request',async()=>{
  const controller=new AbortController(),a=setup(primary,{signal:controller.signal});
  a.send('a');await a.invoke();a.send('b');
  let ran=false;
  const p=a.invoke(2,()=>{ran=true;});
  controller.abort();a.send('a',output);await assert.rejects(p);
  const b=setup(primary,{onReceipt(){throw Error('disk');}});
  b.send('a');await assert.rejects(b.invoke(1,()=>{ran=true;}),/disk/);
  assert.equal(ran,false);
});

test('receipt gate checks mutation even across the asynchronous wait',async()=>{
  const {s,send,invoke}=setup();
  send('a');await invoke();send('b');
  const body={...args};
  const p=invoke(2,()=>assert.fail(),s.capture(),body);
  body.b='changed';send('a',output);
  await assert.rejects(p,e=>e.detail==='argument_mismatch');
});

test('Cursor events reject ambiguity, wrong provider, hidden tier changes and foreign sessions',()=>{
  for(const model of [null,undefined,'Auto','Grok 4.7 High','grok-4.7-high-fast-extra','Grok 4.7\u200b High Fast']) {
    assert.throws(()=>decode(request(cursor),raw({type:'system',subtype:'init',session_id,
      apiKeySource:'login',cwd:process.cwd(),model})),e=>e.code==='agent_model_mismatch');
  }
  for(const [edit,detail] of [
    [d=>d.tool_call_id='other','id_conflict'],
    [d=>delete d.call_id,'id_missing'],
    [d=>d.session_id='changed','session_mismatch'],
    [d=>d.tool_call.readToolCall={},'variant_mixed'],
    [(_,m)=>delete m.args.providerIdentifier,'provider_missing'],
    [(_,m)=>delete m.args.toolName,'name_missing'],
    [(_,m)=>delete m.args,'envelope_missing'],
    [(_,m)=>m.args=false,'envelope_type'],
    [(_,m)=>delete m.args.args,'arguments_missing'],
    [(_,m)=>m.args.args=[],'arguments_type']
  ]){
    const m={args:{toolName:'run',providerIdentifier:'local',args}};
    const data={call_id:'private-id',subtype:'started',tool_call:{mcpToolCall:m}};
    edit(data,m);
    assert.throws(()=>decode(request(cursor),{type:'tool',data},session_id),e=>{
      assert.doesNotMatch(JSON.stringify(e),/private-|hidden-input/);
      return e.detail===detail;
    });
  }
  for(const [tool_call,code] of [
    [{readToolCall:{args}},'agent_native_tool'],
    [{mcpToolCall:{args:{toolName:'run',providerIdentifier:'other',args}}},'agent_foreign_provider']
  ]){
    assert.throws(()=>decode(request(cursor),{type:'tool',data:{subtype:'started',call_id:'x',tool_call}},session_id),
      e=>e.code===code);
  }
});

test('final result must match the native session',async()=>{
  const {s,send,invoke}=setup();
  send('x');await invoke();send('x',output);
  assert.throws(()=>s.finish({...result,sessionId:'different'}),e=>e.detail==='unpaired');
});

test('Claude rejects tool calls before init, subagents and model changes',()=>{
  const r=request(claude),model=r.target.backend.model;
  const event={type:'assistant',session_id,message:{model,content:[]}};
  assert.throws(()=>decode(r,raw(event)),e=>e.code==='invalid_agent_session');
  assert.throws(()=>decode(r,raw({...event,parent_tool_use_id:'child'}),session_id),e=>e.code==='invalid_agent_session');
  assert.throws(()=>decode(r,raw({...event,message:{model:'wrong',content:[]}}),session_id),e=>e.code==='agent_model_mismatch');
});

test('retry diagnostics and native replay do not grant another execution or leak private content',async()=>{
  const {s,send,invoke,trace}=setup();
  send('id');await invoke();
  s.event({type:'diagnostic',data:{stream:'stderr',text:'Reconnecting to private-url hidden-input'}});
  for(let i=0;i<90;i++)send('id');
  send('id',{mismatch:secret});
  assert.equal(s.error.detail,'return_mismatch');
  assert.equal(s.error.diagnostic.trace.length,24);
  assert.equal(trace.filter(x=>x.phase==='retry').length,1);
  assert.doesNotMatch(JSON.stringify({...s.error,trace}),/private-|hidden-input/);
});

test('failed persistence cannot release the next callback or turn a result into a link',async()=>{
  for(const phase of ['returned','link']){
    const {s,send,invoke}=setup(primary,{onReceipt(r){if(r.phase===phase)throw Error('disk');}});
    send('a');
    if(phase==='returned') await assert.rejects(invoke(),/disk/);
    else {
      await invoke();send('b');
      const pending=invoke(2,()=>assert.fail());
      send('a',output);await assert.rejects(pending,/disk/);
    }
    assert.equal(s.signal.aborted,true);
  }
});

for(const adapter of adapters){
  test(adapter+' retains first-call progress independently of later events',async()=>{
    for (const state of ['unobserved','announced','rpc','admitted','returned','linked']) {
      const {s,send,invoke,receipts}=setup(adapter);
      const stop=()=>s.event({type:'failed',data:{error:'agent failure'}});
      if(state!=='unobserved')send('first');
      if(state==='rpc')await assert.rejects(invoke(1,()=>assert.fail(),s.capture(),{wrong:1}));
      if(state==='admitted')await assert.rejects(invoke(1,()=>{stop();return output;}));
      if(state==='returned'||state==='linked')await invoke();
      if(state==='linked'){
        send('first',output);
        for(let i=0;i<32;i++)send('first',output);
        send('second');
        await invoke(2);
      }
      stop();
      assert.deepEqual(s.error.toolFailure,{firstCall:state});
      if(state==='linked')assert.equal(s.error.diagnostic.trace.length,24);
      if(['unobserved','announced','rpc'].includes(state))assert.equal(receipts.length,0);
    }
  });
}
