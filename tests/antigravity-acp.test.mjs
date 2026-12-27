import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { plan, probe, run, strictToolCapabilities } from '../dist/index.js';

const grant = {name:'local_work',enabledTools:['view']};
const remote = {name:'remote',url:'http://127.0.0.1:1/mcp',bearerTokenRef:'TEST_TOKEN',enabledTools:['lookup']};
const target = {name:'agy',harness:{adapter:'antigravity',permission:'read-only',executable:'agy'},
  backend:{auth:'agy-login',model:'gemini-test-medium'}};
const input = {runId:'acp',workspace:resolve('/tmp/acp-workspace'),prompt:'test',timeoutMs:7000,target};
const options = {skip:process.platform==='win32' && 'Antigravity ACP requires POSIX'};

test('ACP is opt-in, keeps the old print route, and does not grant strict tool support', async () => {
  const print = plan(input), empty = plan({...input,mcpServers:[],stdioMcpServers:[]});
  assert.deepEqual(print.process,empty.process);
  assert.deepEqual(print.files,empty.files);
  assert.ok(print.process.args.includes('--print'));
  assert.equal(print.process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,undefined);
  for (const servers of [{mcpServers:[remote]},{stdioMcpServers:[grant]}]) {
    const request = {...input,...servers}, execution = plan(request);
    assert.deepEqual(plan(request),execution);
    assert.equal(execution.adapter.version,'3');
    assert.equal(execution.process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'true');
    assert.equal(execution.process.args[0],'acp');
    assert.ok(!execution.process.args.includes(input.prompt));
    assert.equal(execution.process.stdin,input.prompt);
    assert.deepEqual(execution.mcpCredentials,servers.mcpServers?[{ref:'TEST_TOKEN',envVar:'JS_AGENT_RUNTIME_MCP_TOKEN_0'}]:undefined);
    assert.equal((await probe(execution)).ok,true);
    assert.throws(()=>plan({...request,strictTools:true}),/Strict tools/);
    assert.throws(()=>plan({...request,target:{...target,harness:{...target.harness,permission:'bypass'}}}),/sandboxed/);
    assert.throws(()=>plan({...request,target:{...target,backend:{auth:'gemini-api-key',model:'gemini-test'}}}),/agy-login/);
    assert.throws(()=>plan({...request,target:{...target,backend:{...target.backend,reasoningEffort:'high'}}}),/exact model/);
  }
  assert.equal(strictToolCapabilities(target).explicitMcp,true);
  assert.equal(strictToolCapabilities(target).supported,false);
});

test('stdio grants cannot specify commands, inherit broad grants or collide with HTTP names', () => {
  for(const override of [{name:'bad.'},{enabledTools:[]},{enabledTools:['*']},{enabledTools:['ok','ok']},{command:'/bin/sh'},{args:[]},{env:{}}])
    assert.throws(()=>plan({...input,stdioMcpServers:[{...grant,...override}]}));
  assert.throws(()=>plan({...input,stdioMcpServers:[grant],mcpServers:[{...remote,name:grant.name}]}),/unique/);
  assert.throws(()=>plan({...input,stdioMcpServers:[grant],target:{...target,harness:{...target.harness,adapter:'codex'}}}),/stdio MCP/);
  assert.throws(()=>plan({...input,stdioMcpServers:[grant],mcpServers:Array(16).fill(remote)}),/16/);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'agy-acp-'));
  const old = process.env.HOME;
  process.env.HOME = join(dir,'user');
  t.after(async()=>{process.env.HOME=old; await rm(dir,{recursive:true,force:true});});
  const workspace=join(dir,'workspace'), executable=join(dir,'test.mjs'), log=join(dir,'local.audit'), audit=join(dir,'audit');
  await mkdir(workspace);
  const login=join(process.env.HOME,'.gemini','antigravity-cli');
  await mkdir(login,{recursive:true,mode:0o700});
  await writeFile(join(login,'antigravity-oauth-token'),'fixture-only',{mode:0o600});
  await writeFile(executable,await readFile(new URL('./support/agy-acp.mjs',import.meta.url)),{mode:0o700});
  const request = {...input,workspace,target:{...target,harness:{...target.harness,executable}},stdioMcpServers:[grant],stateDir:join(dir,'state')};
  const events=[];
  const runtime = {trustedStdioMcp:{local_work:{command:process.execPath,args:[executable,'local',log],enabledTools:['view','read']}},
    runDir:join(dir,'logs'),env:{ACP_AUDIT:audit},onEvent:event=>events.push(event)};
  async function check() {
    assert.equal(await readFile(join(login,'antigravity-oauth-token'),'utf8'),'fixture-only');
    assert.equal(existsSync(request.stateDir),false);
    const local = existsSync(log)?await readFile(log,'utf8'):'';
    if(local) assert.throws(()=>process.kill(Number(/pid (\d+)/.exec(local)[1]),0),{code:'ESRCH'});
    const rows = existsSync(audit)?(await readFile(audit,'utf8')).trim().split('\n').map(JSON.parse):[];
    for(const item of rows) if(item.socket) assert.equal(existsSync(item.socket),false);
    if (existsSync(runtime.runDir)) for(const file of await readdir(runtime.runDir)) {
      const data=await readFile(join(runtime.runDir,file),'utf8');
      assert.doesNotMatch(data,/fixture-http-credential|private-fixture-metadata|fixture-only|fixture-refreshed|local\.audit|iVBORw0KGgo=/);
      if(file.endsWith('.log')) assert.equal(data,'');
    }
    return {local,rows};
  }
  return {dir,request,runtime,events,check};
}

test('missing, inherited, relative or overbroad local commands cannot start',options,async t=>{
  const {request,runtime,check}=await fixture(t), binding=runtime.trustedStdioMcp.local_work;
  for (const trustedStdioMcp of [undefined,Object.create(runtime.trustedStdioMcp),
      {local_work:{...binding,enabledTools:['read']}},{local_work:{...binding,command:'node'}},
      {local_work:{...binding,env:{}}}]) {
    const result=await run(plan(request),{...runtime,trustedStdioMcp});
    assert.equal(result.status,'failed');
    assert.match(result.error,/trusted|Trusted/);
  }
  await mkdir(join(request.workspace,'.agents'));
  assert.match((await run(plan(request),runtime)).error,/customizations/);
  assert.equal((await check()).local,'');
});

test('real relay transports native image blocks and only the requested local tools',options,async t=>{
  const {request,runtime,events,check}=await fixture(t);
  const execution = plan(request);
  assert.ok((await probe(execution,{checkExecutable:true})).ok);
  const result=await run(JSON.parse(JSON.stringify(execution)),runtime);
  const {local,rows}=await check();
  assert.equal(result.status,'completed',result.error);
  assert.equal(result.text,'completed 1');
  assert.equal(result.sessionId,'fixture-session');
  assert.equal(result.responseModel,'gemini-test-medium');
  assert.equal(result.cost,null);
  assert.equal(result.usage,null);
  assert.deepEqual(rows.slice(1),[{name:'local_work',tools:['view']},{prompt:true},{close:true}]);
  assert.match(local,/call view\n$/);
  assert.deepEqual(events.map(e=>e.type),['started','tool','tool','message','completed']);
  assert.deepEqual(events.slice(1,3).map(e=>e.data.status),['started','completed']);
  assert.doesNotMatch(JSON.stringify(events),/private-fixture|iVBOR/);
});

test('HTTP and local servers share one ACP session without sharing credentials',options,async t=>{
  const {request,runtime,check}=await fixture(t);
  const token='fixture-http-credential', seen=[];
  const server=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);
    if(req.method==='DELETE'){seen.push('DELETE');res.writeHead(204);res.end();return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    const {id,method,params}=JSON.parse(raw); seen.push(method);
    if(!id){res.writeHead(202);res.end();return;}
    const result=method==='initialize'?{protocolVersion:params.protocolVersion}
      :method==='tools/list'?{tools:['lookup','not_allowed'].map(name=>({name,inputSchema:{type:'object'}}))}
      :{content:[{type:'text',text:'remote '+token}]};
    res.writeHead(200,{'Content-Type':'application/json','Mcp-Session-Id':'mcp-session'});
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/mcp';
  const result=await run(plan({...request,mcpServers:[{...remote,url}]}),{...runtime,resolveCredential:ref=>ref==='TEST_TOKEN'?token:undefined});
  assert.equal(result.status,'completed',result.error);
  assert.equal(result.text,'completed 2');
  const {rows}=await check();
  assert.deepEqual(rows.filter(x=>x.name),[{name:'remote',tools:['lookup']},{name:'local_work',tools:['view']}]);
  assert.deepEqual(seen,['initialize','notifications/initialized','tools/list','tools/call','DELETE']);
});

for (const scenario of ['fallback','mismatch','not-authenticated','no-discovery','missing-tool','eof','ambiguous']) {
  test('ACP rejects incomplete initialization or tool discovery: '+scenario,options,async t=>{
    const {request,runtime,check}=await fixture(t);
    const binding=runtime.trustedStdioMcp.local_work;
    runtime.env.ACP_SCENARIO=scenario;
    if(scenario==='eof') binding.args.push('eof');
    if(scenario==='missing-tool'){
      binding.enabledTools.push('absent');
      request.stdioMcpServers=[{name:'local_work',enabledTools:['absent']}];
    }
    if(scenario==='ambiguous'){
      runtime.trustedStdioMcp.other={...binding};
      request.stdioMcpServers=[grant,{...grant,name:'other'}];
    }
    const result=await run(plan(request),runtime);
    const {local,rows}=await check();
    assert.equal(result.status,'failed',result.error);
    assert.doesNotMatch(result.error,/private-fixture/);
    assert.doesNotMatch(local,/call /);
    if(scenario!=='no-discovery')assert.ok(!rows.some(x=>x.prompt));
  });
}

for(const mode of ['no-permission','replay','other-tool','no-once','builtin','forged','identity','no-end',
  'cancelled','late','duplicate','malformed','oversize','tool-error','timeout','abort','callback']) {
  test('ACP fails closed and revokes both child processes on '+mode,options,async t=>{
    const {request,runtime,check}=await fixture(t);
    const controller=new AbortController();
    request.prompt=mode==='timeout'?'hang':mode;
    if(mode==='timeout') request.timeoutMs=1500;
    if(mode==='oversize') request.maxOutputBytes=4096;
    const result=await run(plan(request),{...runtime,signal:controller.signal,onEvent:e=>{
      if(e.type==='tool'&&e.data.status==='started'){
        if(mode==='abort')controller.abort();
        if(mode==='callback')throw new Error('stop');
      }
    }});
    const {local}=await check();
    assert.equal(result.status,mode==='timeout'?'timed_out':mode==='abort'?'cancelled':'failed',result.error);
    assert.equal(result.usage,null);
    const count=(local.match(/call view/g)??[]).length;
    assert.equal(count,['replay','cancelled','late','tool-error','timeout'].includes(mode)?1:0);
    assert.doesNotMatch(local,/call secret/);
  });
}

const measured = {inputTokens:12257,outputTokens:33,totalTokens:12290,cachedInputTokens:0,
  cachedWriteTokens:0,reasoningTokens:31};
for (const [mode,expected] of Object.entries({
  terminal:measured,repeat:measured,context:measured,conflict:null,invalid:null,'update-only':null,
  partial:{...measured,cachedInputTokens:null,cachedWriteTokens:null,reasoningTokens:null},
  split:{inputTokens:26991,outputTokens:481,totalTokens:27472,cachedInputTokens:10906,cachedWriteTokens:0,reasoningTokens:400},
})) test('ACP terminal usage, '+mode,options,async t=>{
  const {request,runtime,events,check}=await fixture(t);
  const result=await run(plan({...request,prompt:'usage-'+mode}),runtime);
  assert.equal(result.status,'completed',result.error);
  assert.equal(result.text,'completed 1');
  assert.deepEqual(result.usage,expected);
  assert.equal(result.cost,null);
  assert.deepEqual(events.map(e=>e.type),['started','tool','tool','message','completed']);
  assert.doesNotMatch(JSON.stringify([events,result]),/private-fixture|turnUsage|124552|1048576/);
  const {local}=await check();
  assert.equal((local.match(/call view/g)??[]).length,1);
});

for (const [mode, titleValid, catalog, priorStage] of [
  ['reject-title', false, 'unchecked', null],
  ['reject-other', true, 'outside', null],
  ['reject-id', true, 'match', 'completed'],
  ['reject-both', true, 'outside', 'completed'],
  ['reject-pending', true, 'match', 'new'],
]) {
  test('ACP reports only bounded rejection facts for '+mode, options, async t => {
    const {request, runtime, events, check} = await fixture(t);
    request.prompt = mode;
    const result = await run(plan(request), runtime);
    const {local} = await check();
    const priorCount = mode === 'reject-pending' ? 0 : 1;
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Unknown or duplicate tool/);
    assert.equal(result.usage, null);
    assert.equal((local.match(/call view/g) ?? []).length, priorCount);
    assert.equal(events.filter(e => e.type === 'tool').length, 2 * priorCount);
    const diagnostic = events.filter(e => e.type === 'diagnostic').map(e => e.data);
    assert.deepEqual(diagnostic, [{
      code:'acp_tool_rejected', titleValid, catalog, duplicateId:priorStage !== null, priorStage,
      outstanding:mode === 'reject-pending' ? 1 : 0,
    }]);
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-fixture|call-1|rawInput|sessionId/);
    assert.equal(events.at(-1).type, 'failed');
  });
}

test('ACP does not misclassify a declaration before tools/list as an unknown name', options, async t => {
  const {request, runtime, events, check} = await fixture(t);
  runtime.env.ACP_SCENARIO = 'early-call';
  const result = await run(plan(request), runtime);
  assert.equal(result.status, 'failed');
  assert.deepEqual(events.filter(e => e.type === 'diagnostic').map(e => e.data), [{
    code:'acp_tool_rejected', titleValid:true, catalog:'unlisted', duplicateId:false,
    priorStage:null, outstanding:0,
  }]);
  assert.doesNotMatch((await check()).local, /call /);
});

for (const catalog of ['unlisted', 'outside']) {
  test('ACP classifies '+catalog+' by the owning server during partial discovery', options, async t => {
    const {dir, request, runtime, events, check} = await fixture(t);
    const second = join(dir, 'second.audit');
    request.stdioMcpServers = [grant, {name:'second', enabledTools:['read']}];
    runtime.trustedStdioMcp.second = {
      command:process.execPath, args:[request.target.harness.executable,'local',second], enabledTools:['read'],
    };
    runtime.env.ACP_SCENARIO = 'partial-discovery';
    request.prompt = catalog;
    const result = await run(plan(request), runtime);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /Unknown or duplicate tool/);
    assert.equal(result.usage, null);
    const {local, rows} = await check();
    assert.deepEqual(rows.filter(r => r.tools), [{name:'local_work', tools:['view']}]);
    assert.doesNotMatch(local + await readFile(second, 'utf8'), /call /);
    assert.deepEqual(events.filter(e => e.type === 'diagnostic').map(e => e.data), [{
      code:'acp_tool_rejected', titleValid:true, catalog, duplicateId:false, priorStage:null, outstanding:0,
    }]);
    assert.equal(events.at(-1).type, 'failed');
  });
}

test('ACP permits the same tool twice with independent declarations and updates', options, async t => {
  const {request, runtime, events, check} = await fixture(t);
  request.prompt = 'twice';
  const result = await run(plan(request), runtime);
  assert.equal(result.status, 'completed', result.error);
  assert.equal((await check()).local.match(/call view/g).length, 2);
  assert.equal(events.some(e => e.type === 'diagnostic'), false);
  const ids = events.filter(e => e.type === 'tool').map(e => e.data.toolCallId);
  assert.deepEqual(ids, ['call-1', 'call-1', 'call-2', 'call-2']);
});
