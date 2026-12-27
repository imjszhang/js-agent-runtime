#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const lines = stream => createInterface({input:stream})[Symbol.asyncIterator]();
const iter = lines(process.stdin);
const next = async it => JSON.parse((await it.next()).value);
const send = x => console.log(JSON.stringify({jsonrpc:'2.0',...x}));
const reply = (id, result) => send({id,result});
const sessionId = 'fixture-session';
const scenario = process.env.ACP_SCENARIO;
const update = u => send({method:'session/update',params:{sessionId,update:u}});
const audit = x => appendFileSync(process.env.ACP_AUDIT,JSON.stringify(x)+'\n');

if (process.argv[2] === '--version') {
  assert.equal(process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0,undefined);
  console.log('1.5.29');
  process.exit(0);
}

if (process.argv[2] === 'local') {
  assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,undefined);
  const log = txt => appendFileSync(process.argv[3],txt+'\n');
  assert.equal(process.env.ACP_AUDIT,undefined);
  assert.equal(process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0,undefined);
  log('pid '+process.pid);
  if (process.argv[4] === 'eof') process.exit(0);
  for await (const line of iter) {
    const {method,id,params} = JSON.parse(line);
    if (method === 'initialize') reply(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}}});
    if (method === 'tools/list') reply(id,{tools:['view','secret','read'].map(name=>({name,inputSchema:{type:'object'}}))});
    if (method === 'tools/call') {
      log('call '+params.name);
      if (params.arguments.mode === 'hang') continue;
      reply(id,{isError:params.arguments.mode === 'tool-error',content:[{type:'image',mimeType:'image/png',data:'iVBORw0KGgo='}]});
    }
  }
  process.exit(0);
}

assert.deepEqual(process.argv.slice(2),['acp','--sandbox','--include-default-customizations=false','--disable-telemetry']);
assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,'true');
const login = process.env.HOME+'/.gemini/antigravity-cli/antigravity-oauth-token';
assert.ok(lstatSync(login).isFile());
assert.equal(lstatSync(login).mode & 0o777,0o600);
assert.equal(readFileSync(login,'utf8'),'fixture-only');
writeFileSync(login,'fixture-refreshed');
const config = JSON.parse(readFileSync(process.env.HOME+'/.gemini/antigravity-cli/settings.json','utf8'));
assert.equal(config.useG1Credits,false);
assert.equal(config.toolPermission,'request-review');
assert.ok(config.permissions.deny.includes('command(*)'));
assert.equal(process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0,undefined);
const init = await next(iter);
assert.equal(init.method,'initialize');
console.error('private-fixture-metadata');
reply(init.id,{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}},private:'private-fixture-metadata'});
const start = await next(iter);
assert.equal(start.method,'session/new');
assert.equal(start.params.cwd,process.cwd());
assert.ok(!JSON.stringify(start).includes('fixture-http-credential'));
assert.ok(!JSON.stringify(start).includes('local.audit'));
const servers=[];
for (const server of start.params.mcpServers) {
  assert.deepEqual(server.env,[]);
  audit({socket:server.args.at(-1)});
  const child = spawn(server.command,server.args,{stdio:['pipe','pipe','inherit']});
  const out = lines(child.stdout);
  let n=0;
  async function rpc(method,params) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++n,method,params})+'\n');
    const response = await next(out);
    assert.equal(response.id,n);
    if (method==='server/discover') assert.equal(response.error.code,-32601);
    return response.result;
  }
  await rpc('server/discover',{_meta:{}});
  await rpc('initialize',{protocolVersion:'2025-11-25'});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}})+'\n');
  if (scenario==='no-discovery' || scenario==='early-call') continue;
  if (scenario==='partial-discovery' && server.name==='second') continue;
  const {tools} = await rpc('tools/list',{});
  audit({name:server.name,tools:tools.map(x=>x.name)});
  servers.push({name:server.name,rpc,tools});
}
if (scenario==='not-authenticated') {
  send({id:start.id,error:{code:-32000,message:'private-fixture-metadata'}});
  await next(iter);
}
reply(start.id,{sessionId,models:{currentModelId:'default',availableModels:[{modelId:scenario==='fallback'?'other':'gemini-test-medium'}]}});
const set = await next(iter);
assert.equal(set.method,'session/set_model');
assert.equal(set.params.modelId,'gemini-test-medium');
reply(set.id,scenario==='mismatch'?{modelId:'other'}:{});
const prompt = await next(iter);
assert.equal(prompt.method,'session/prompt');
const mode = prompt.params.prompt[0].text;
audit({prompt:true});
if (mode==='malformed') {console.log('not-JSON private-fixture-metadata');await next(iter);}
if (mode==='identity') {send({method:'session/update',params:{sessionId:'wrong',update:{sessionUpdate:'usage_update'}}});await next(iter);}
if (mode==='no-end') process.exit(0);
if (mode==='oversize') {console.log('x'.repeat(65000));await next(iter);}
if (mode==='duplicate') {console.log('{"jsonrpc":"2.0","id":4,"id":4,"result":{"stopReason":"end_turn"}}');await next(iter);}
if (scenario==='early-call') {
  update({sessionUpdate:'tool_call',title:'MCP Tool view',toolCallId:'private-fixture-metadata-id'});
  await next(iter);
}
if (scenario==='partial-discovery') {
  const title = 'MCP Tool '+(mode==='unlisted'?'read':'secret');
  update({sessionUpdate:'tool_call',title,toolCallId:'private-fixture-metadata-id'});
  await next(iter);
}
let count=0;
for (const server of servers) {
  const tools = mode==='twice' ? [...server.tools,...server.tools] : server.tools;
  for (const {name} of tools) {
    const id = 40 + ++count;
    const toolCallId = mode==='reject-pending' ? 'private-fixture-metadata-id' : 'call-'+count;
    const title = mode==='builtin' ? 'Run command' : 'MCP Tool '+name;
    const toolCall = {toolCallId,title,status:'in_progress'};
    update({sessionUpdate:'tool_call',...toolCall});
    if (mode==='reject-pending') {
      update({sessionUpdate:'tool_call',...toolCall,rawInput:{private:'private-fixture-metadata'}});
      await next(iter);
    }
    const call = n => server.rpc('tools/call',{name:n,arguments:{mode}});
    if (mode==='no-permission') await call(name);
    const options = [{optionId:'always',kind:'allow_always'}, {optionId:'deny',kind:'reject_once'}];
    if (mode!=='no-once') options.push({optionId:'single',kind:'allow_once'});
    send({id,method:'session/request_permission',params:{sessionId,toolCall,options}});
    const permission = await next(iter);
    assert.equal(permission.id,id);
    assert.deepEqual(permission.result.outcome,{outcome:'selected',optionId:'single'});
    if (mode!=='forged') {
      const result = await call(mode==='other-tool'?'secret':name);
      if (mode==='replay') await call(name);
      if (server.name==='local_work') assert.deepEqual(result.content,[{type:'image',mimeType:'image/png',data:'iVBORw0KGgo='}]);
      else assert.deepEqual(result.content,[{type:'text',text:'remote [REDACTED]'}]);
    }
    update({sessionUpdate:'tool_call_update',toolCallId,status:'completed'});
    if (mode.startsWith('reject-')) {
      const duplicate = ['reject-id','reject-both'].includes(mode);
      const name = mode==='reject-title' ? 'private-fixture-metadata command'
        : ['reject-other','reject-both'].includes(mode) ? 'MCP Tool private-fixture-metadata' : title;
      update({sessionUpdate:'tool_call', toolCallId:duplicate ? toolCallId : 'private-fixture-metadata-new',
        title:name, rawInput:{private:'private-fixture-metadata'}});
      await next(iter);
    }
  }
}
update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'completed '+count}});
const counters = {inputTokens:12257,outputTokens:33,cachedReadTokens:0,cachedWriteTokens:0,
  thoughtTokens:31,totalTokens:12290,debug:'private-fixture-metadata'};
const snapshot = turnUsage => update({sessionUpdate:'usage_update',used:124552,size:1048576,
  _meta:{antigravity:{turnUsage,account:'private-fixture-metadata'}}});
let usage;
if (mode.startsWith('usage-') || mode==='cancelled' || mode==='late') {
  usage = counters;
  if (mode==='usage-repeat') {
    snapshot({...counters,inputTokens:4,totalTokens:37});
    snapshot(counters);
    snapshot(counters);
  }
  if (mode==='usage-conflict') snapshot({...counters,cachedReadTokens:1});
  if (mode==='usage-split') {
    usage={inputTokens:16085,outputTokens:481,cachedReadTokens:10906,cachedWriteTokens:0,
      thoughtTokens:400,totalTokens:27472};
    snapshot(usage);
    snapshot(usage);
  }
  if (mode==='usage-invalid') usage={...counters,thoughtTokens:99};
  if (mode==='usage-partial') {
    snapshot(counters);
    usage={inputTokens:12257,outputTokens:33,totalTokens:12290};
  }
  if (mode==='usage-update-only') { snapshot(counters); usage=undefined; }
  if (mode==='usage-context') update({sessionUpdate:'usage_update',used:124552,size:1048576});
}
reply(prompt.id,{stopReason:mode==='cancelled'?'cancelled':'end_turn',usage});
const close = await next(iter);
assert.equal(close.method,'session/close');
assert.equal(close.params.sessionId,sessionId);
audit({close:true});
reply(close.id,{});
if (mode==='late') reply(close.id,{});
for await (const extra of iter) assert.fail(extra);
