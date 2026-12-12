import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { ExtensionDatabaseStorage } from '../extension-database.mjs';
import { Usage, RunContext } from '@openai/agents';
import { createExtensionRuntime } from '../extension-runtime.mjs';

function fixture() {
 const data={local:{},session:{}}; const operations=[];
 const rpc=async(operation,payload)=>{
  operations.push({operation,payload:structuredClone(payload)});
  if(operation==='browser') {
   assert.ok(!JSON.stringify(payload).includes('localhost'));
   if(payload.method==='tabs')return [{id:12,title:'Test page',url:'https://example.com/'}];
   if(payload.method==='snapshot')return {title:'Example Domain',url:'https://example.com/',text:'Example Domain',truncated:false,elements:[]};
   throw new Error('Unexpected browser action');
  }
  const area=data[payload.area];
  if(operation==='storage-set'){Object.assign(area,structuredClone(payload.items));return;}
  if(operation==='storage-remove'){for(const key of Array.isArray(payload.key)?payload.key:[payload.key])delete area[key];return;}
  if(operation==='storage-get')return structuredClone(payload.key===null?area:Object.fromEntries((Array.isArray(payload.key)?payload.key:[payload.key]).filter(k=>k in area).map(k=>[k,area[k]])));
  throw new Error('Unknown operation');
 };
 return {rpc,data,operations,scope:randomUUID(),profileId:randomUUID()};
}
const secret='test-provider-key-not-for-display';
const settings={provider:'openai',model:'test-model',maxTurns:8,timeoutMs:60000,approvalMode:'important',soundAlerts:false,downloadDirectory:'/browser/downloads'};
async function until(check){for(let n=0;n<500;n++){if(check())return;await new Promise(r=>setTimeout(r,5));}assert.fail('Task did not settle');}

const ember={executionMode:'extension',provider:'meta',model:'muse-ember-1.1'};
const toolRequest=()=>({usage:new Usage({requests:1}),output:[{type:'function_call',callId:'check1',name:'read_test_card',arguments:'{"color":"blue"}'}]});
const reply=text=>({usage:new Usage({requests:1}),output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text}]}]});

test('model test verifies a fresh tool result using a draft or stored key without tab, task or storage access',async t=>{
 const f=fixture(),requests=[],configs=[];let closed=0;
 f.data.session.extensionSessionCredentials={META_API_KEY:secret,OPENAI_API_KEY:'another-key',TELEGRAM_BOT_TOKEN:'unused'};
 const model={async getResponse(request){
  const input=JSON.stringify(request.input);
  requests.push({tools:request.tools.map(tool=>tool.name),input});
  const reference=input.match(/TP-[0-9A-F]{8}/)?.[0];
  return reference?reply(reference):toolRequest();
 }};
 const runtime=await createExtensionRuntime({...f,enabled:false,configure:async(env,options)=>{
  configs.push({env,options});return {model,close:async()=>{closed++;}};
 }});t.after(()=>runtime.close());
 const before=runtime.snapshot();f.operations.length=0;
 for(const apiKey of ['temporary-key',undefined]){
  const response=await runtime.command('model-test',{...ember,apiKey});
  assert.equal(response.ok,true);
  assert.equal(response.check.ok,true,response.check.message);
  assert.equal(response.check.message,'Tool call and response verified.');
  assert.ok(response.check.elapsedMs>=0);
  assert.deepEqual(configs.at(-1),{env:{AGENT_PROVIDER:'meta',AGENT_MODEL:ember.model,META_API_KEY:apiKey??secret},options:{browser:true}});
  assert.doesNotMatch(requests.at(-2).input,/TP-[0-9A-F]{8}/);
  assert.match(requests.at(-1).input,/TP-[0-9A-F]{8}/);
 }
 assert.equal(closed,2);
 assert.equal(requests.length,4);
 for(const request of requests)assert.deepEqual(request.tools,['read_test_card']);
 assert.doesNotMatch(JSON.stringify(requests),/temporary-key|test-provider-key|Example Domain/);
 assert.deepEqual(f.operations,[]);
 assert.deepEqual(runtime.snapshot(),before);
});

test('model test rejects missing keys and never reuses saved credentials at a different endpoint',async t=>{
 const f=fixture(),configs=[];
 const runtime=await createExtensionRuntime({...f,enabled:false,configure:async env=>{
  configs.push(env);throw Object.assign(new Error('echo '+env.COMPATIBLE_API_KEY),{status:401});
 }});t.after(()=>runtime.close());
 await assert.rejects(runtime.command('model-test',ember),/API key/);
 await assert.rejects(runtime.command('model-test',{...ember,executionMode:'bridge'}),/execution mode/);
 const original='https://example.com/v1',changed='https://other.example/v1';
 await runtime.command('runtime-configure',{credentials:{COMPATIBLE_BASE_URL:original,COMPATIBLE_API_KEY:secret}});
 const selection={...ember,provider:'openai-compatible',compatibleBaseUrl:changed};
 await assert.rejects(runtime.command('model-test',selection),/key again/);
 await assert.rejects(runtime.command('runtime-configure',{credentials:{COMPATIBLE_BASE_URL:changed}}),/key again/);
 await assert.rejects(runtime.command('model-test',{...selection,apiKey:'other',compatibleBaseUrl:'http://localhost:9000'}),/HTTPS/);
 assert.equal(configs.length,0);
 for(const overrides of [{compatibleBaseUrl:original+'/'},{apiKey:'replacement'}]){
  const {check}=await runtime.command('model-test',{...selection,...overrides});
  assert.equal(check.ok,false);assert.match(check.message,/Access denied/);
  assert.doesNotMatch(JSON.stringify(check),/echo|test-provider-key|replacement/);
 }
 assert.deepEqual(configs.map(env=>env.COMPATIBLE_API_KEY),[secret,'replacement']);
 assert.equal(runtime.snapshot().runtime.compatibleBaseUrl,original);
});

test('model tests prevent duplicate requests, leave controls responsive and reject unchecked or incorrect replies',async t=>{
 const f=fixture();let unblock,turn=0,closed=0;
 const model={async getResponse(){
  turn++;
  if(turn===1)await new Promise(resolve=>{unblock=resolve;});
  if(turn===2)return toolRequest();
  return reply('invented result');
 }};
 const runtime=await createExtensionRuntime({...f,enabled:false,configure:async()=>({model,close:async()=>{closed++;}})});
 t.after(()=>runtime.close());
 const testModel=()=>runtime.command('model-test',{...ember,apiKey:secret});
 const first=testModel();
 await until(()=>unblock);
 try{
  assert.equal((await runtime.command('state')).state.status,'idle');
  await assert.rejects(testModel(),/already running/);
 }finally{unblock();}
 const missing=(await first).check;
 assert.equal(missing.ok,false);assert.match(missing.message,/without calling/);
 const wrong=(await testModel()).check;
 assert.equal(wrong.ok,false);assert.match(wrong.message,/expected reference/);
 assert.equal(closed,2);
});

test('model test times out an unresponsive provider and releases the next check without exposing cleanup errors',async t=>{
 const f=fixture(),started=Promise.withResolvers(),pending=Promise.withResolvers();
 let attempts=0,closed=0;
 const model={async getResponse(request){
  if(attempts===1){started.resolve(request.signal);return pending.promise;}
  return reply('no tool');
 }};
 const runtime=await createExtensionRuntime({...f,enabled:false,configure:async()=>{
  attempts++;
  return {model,close:async()=>{closed++;throw new Error('cleanup '+secret);}};
 }});t.after(()=>runtime.close());
 t.mock.timers.enable({apis:['setTimeout']});
 const first=runtime.command('model-test',{...ember,apiKey:secret});
 const signal=await started.promise;
 t.mock.timers.tick(20000);
 const {check}=await first;
 assert.equal(check.ok,false);assert.match(check.message,/timed out/);
 assert.equal(signal.aborted,true);
 pending.resolve(reply('late answer'));
 const retry=await runtime.command('model-test',{...ember,apiKey:secret});
 assert.match(retry.check.message,/without calling/);
 assert.equal(closed,2);
});

test('History deletion and saved retention are scoped to the current browser profile',async t=>{
 const f=fixture();
 const database=new ExtensionDatabaseStorage({indexedDB:new IDBFactory(),name:'retention-'+randomUUID()});
 const runtime=await createExtensionRuntime({...f,dataStorage:database});t.after(()=>runtime.close());
 const olderScope=randomUUID(),otherScope=randomUUID(),otherProfile=randomUUID();
 const trace=runtime.manager.traceStore;
 await trace.rememberScope(olderScope,f.profileId);
 await trace.rememberScope(otherScope,otherProfile);
 const oldTime=Date.now()-45*24*60*60*1000;
 const seed=async(scope,startedAt=oldTime)=>{
  const runId=randomUUID(),tabId=12;
  await database.set({[trace.path(scope,tabId,runId)+'meta']:{scope,tabId,runId,startedAt,status:'completed'}});
  return {scope,tabId,runId};
 };
 const previous=await seed(olderScope),foreign=await seed(otherScope),active=await seed(f.scope,Date.now());
 await runtime.command('settings',{...settings,historyRetentionDays:30});
 await until(()=>runtime.manager.nextHistoryCleanup>Date.now());
 assert.equal(f.data.local.extensionAgentSettings.historyRetentionDays,30);
 assert.equal((await trace.list(previous)).runs.length,0);
 assert.equal((await trace.list(foreign)).runs.length,1);
 await assert.rejects(runtime.command('history-delete',foreign),/different browser session/);
 assert.equal((await runtime.command('history-delete',{tabId:active.tabId,runId:active.runId})).history.deleted,true);
 assert.deepEqual((await runtime.command('history-list',{tabId:12})).history.runs,[]);
});

test('extension starts without a server, keeps keys session-only by default, never returns credentials',async t=>{
 const f=fixture();const runtime=await createExtensionRuntime(f);t.after(()=>runtime.close());
 assert.equal(runtime.snapshot().executionMode,'extension');
 assert.equal(runtime.snapshot().runtime.rememberCredentials,false);
 const response=await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 assert.ok(!JSON.stringify(response).includes(secret));
 assert.equal(f.data.session.extensionSessionCredentials.OPENAI_API_KEY,secret);
 assert.equal(f.data.local.extensionCredentials,undefined);
 await runtime.command('settings',settings);
 const persisted=await runtime.command('runtime-configure',{rememberCredentials:true});
 assert.equal(persisted.runtime.rememberCredentials,true);
 assert.equal(f.data.local.extensionCredentials.OPENAI_API_KEY,secret);
 assert.equal(f.data.session.extensionSessionCredentials,undefined);
 await runtime.command('runtime-configure',{rememberCredentials:false});
 assert.equal(f.data.local.extensionCredentials,undefined);
 await runtime.command('runtime-configure',{clearCredentials:['OPENAI_API_KEY']});
 assert.ok(!runtime.snapshot().runtime.configuredFields.includes('OPENAI_API_KEY'));
 await assert.rejects(runtime.command('runtime-configure',{credentials:{unexpected:'value'}}));
 await assert.rejects(runtime.command('runtime-configure',{credentials:{COMPATIBLE_BASE_URL:'https://user:pass@example.com/api'}}));
});

test('real SDK runs selected-tab tools directly, pauses for actual input, completes with scoped persistent history',async t=>{
 const f=fixture();const states=[];let turn=0;
 const call=(name,args)=>({usage:new Usage({requests:1}),output:[{type:'function_call',callId:'call-'+turn,name,arguments:JSON.stringify(args)}]});
 const model={async getResponse(request){
  ++turn;
  assert.ok(request.tools.some(tool=>tool.name==='browser_snapshot'));
  assert.ok(!request.tools.some(tool=>tool.name==='browser_download_local'));
  if(turn===1)return call('browser_snapshot',{tabId:12});
  if(turn===2){assert.match(JSON.stringify(request.input),/Example Domain/);return call('request_user_help',{kind:'information',question:'Which title should I report?',detail:'Test question'});}
  if(turn===3){assert.match(JSON.stringify(request.input),/Use the observed title/);return call('complete_task',{summary:'Example Domain',evidence:'Observed Example Domain in selected-tab snapshot'});}
  return {usage:new Usage({requests:1}),output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Example Domain'}]}]};
 },async *getStreamedResponse(){throw new Error('Not requested');}};
 const runtime=await createExtensionRuntime({...f,onState:state=>states.push(state),configure:async(env,options)=>{assert.equal(env.OPENAI_API_KEY,secret);assert.equal(options.browser,true);return {model,modelSettings:{store:false},close:async()=>{}};}});t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 await runtime.command('settings',settings);
 await runtime.command('task-create',{prompt:'Read the title and ask which title to report.',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await until(()=>runtime.snapshot().requests.length===1);
 const pending=runtime.snapshot().requests[0];assert.equal(turn,2);
 await assert.rejects(runtime.command('runtime-configure',{rememberCredentials:true}),/Stop active/);
 await assert.rejects(runtime.command('human-response',{id:pending.id,runId:pending.runId,scope:randomUUID(),decision:'answer',text:'Wrong scope'}),/no longer pending|Reconnect the browser|different browser session/);
 await runtime.command('human-response',{id:pending.id,runId:pending.runId,scope:f.scope,decision:'answer',text:'Use the observed title'});
 await until(()=>!runtime.manager.active);
 assert.equal(runtime.snapshot().jobs[0].status,'completed');assert.equal(runtime.snapshot().jobs[0].evidence,'Observed Example Domain in selected-tab snapshot');
 assert.ok(states.some(state=>state.status==='needs-input'));
 const list=await runtime.command('history-list',{tabId:12});
 assert.equal(list.history.runs.length,1);
 const history=await runtime.command('history-events',{tabId:12,runId:list.history.runs[0].runId});
 assert.match(JSON.stringify(history),/Example Domain/);
 assert.ok(!JSON.stringify(states).includes(secret));
 assert.ok(f.operations.filter(op=>op.operation==='browser').every(op=>op.payload.tabId===undefined||op.payload.tabId===12));
});

test('saved coordinator history links to all stages of its specialist on another tab',async t=>{
 const f=fixture();
 let workerStages=0;
 const invoke=(options,name,args)=>options.extraTools.find(tool=>tool.name===name).invoke(new RunContext(),JSON.stringify(args));
 const runtime=await createExtensionRuntime({...f,rpc:async(operation,payload)=>{
    if(operation==='browser'&&payload.method==='tabs')return [{id:12},{id:34}];
    if(operation==='browser'&&payload.method==='open')return {tabId:34};
    return f.rpc(operation,payload);
 },configure:async()=>({model:{},modelSettings:{},close:async()=>{}}),run:async(_prompt,options)=>{
    if(options.targetTabId===12) {
        const {workerId}=JSON.parse(await invoke(options,'delegate_research',{url:'https://example.com/',task:'Read the source'}));
        await invoke(options,'collect_worker_result',{workerId});
    } else if(++workerStages===1) return {answer:'First pass',history:[]};
    await invoke(options,'complete_task',{summary:'Found the title',evidence:'Observed in the source'});
    return {answer:'Found the title',history:[]};
 }});
 t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 await runtime.command('start',{prompt:'Compare sources',tabId:12,mode:'browser',maxStages:2});
 await until(()=>!runtime.manager.active);
 await runtime.close();
 const reopened=await createExtensionRuntime(f);
 t.after(()=>reopened.close());
 const list=await reopened.command('history-list',{tabId:12});
 assert.equal(list.history.runs.length,1);
 const [parent]=list.history.runs;
 assert.deepEqual(parent.specialists.map(worker=>worker.stage),[1,2]);
 assert.equal(parent.specialists[0].tabId,34);
 const trace=await reopened.command('history-events',{tabId:12,runId:parent.runId});
 assert.deepEqual(trace.history.run.specialists,parent.specialists);
 const [first,second]=parent.specialists;
 assert.notEqual(first.runId,second.runId);
 const detail=await reopened.command('history-events',{taskId:first.id,tabId:first.tabId,runId:first.runId});
 assert.match(JSON.stringify(detail.history.events),/First pass/);
 await assert.rejects(reopened.command('history-events',{taskId:first.id,tabId:first.tabId,runId:parent.runId}),/trace is not available/);
});

test('persisted extension tasks recover interrupted runs and suspend/activate without a bridge',async t=>{
 const f=fixture();let entered=false;
 const runtime=await createExtensionRuntime({...f,run:async(_prompt,options)=>{entered=true;await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));},configure:async()=>({model:{},modelSettings:{},close:async()=>{}})});
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 await runtime.command('task-create',{prompt:'Wait',tabId:12,mode:'browser',maxStages:1});
 await until(()=>entered);
 await runtime.command('suspend');
 assert.equal(runtime.manager.connection,null);
 assert.equal(runtime.snapshot().jobs.length,0);
 const next=await createExtensionRuntime({...f,enabled:false});t.after(()=>next.close());
 await next.command('activate');
 assert.equal(next.snapshot().jobs[0].status,'interrupted');
 assert.equal(next.snapshot().jobs[0].interruption,'connection-lost');
 assert.equal(next.manager.active,false);
 await runtime.close();
});

test('restart keeps the old trace, requires a fresh snapshot, and continues on the selected tab',async t=>{
 const f=fixture();
 let entered=false;
 const config=async model=>({model,modelSettings:{},close:async()=>{}});
 const first=await createExtensionRuntime({...f,configure:()=>config({}),run:async(_prompt,options)=>{
  options.onActivity({tool:'browser_click',phase:'running'});
  entered=true;
  await new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
 }});t.after(()=>first.close());
 await first.command('runtime-configure',{rememberCredentials:true,credentials:{OPENAI_API_KEY:secret}});
 const prompt='x'.repeat(12000);
 await first.command('start',{prompt,tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await until(()=>entered&&f.data.local['extension.tasks.v1']?.[0]?.lastStep?.phase==='running');
 const old=first.snapshot().jobs[0];
 assert.ok(old.runId);
 const reopened=fixture();
 Object.assign(reopened.data.local,structuredClone(f.data.local));
 assert.notEqual(reopened.scope,f.scope);
 let turn=0;
 const tools=[];
 const model={async getResponse(request){
  turn++;
  const call=(name,args)=>({usage:new Usage({requests:1}),output:[{type:'function_call',callId:'restart-'+turn,name,arguments:JSON.stringify(args)}]});
  if(turn===1)return call('browser_click',{tabId:34,ref:'old'});
  if(turn===2){assert.match(JSON.stringify(request.input),/fresh browser snapshot/);return call('browser_snapshot',{tabId:34});}
  if(turn===3)return call('browser_click',{tabId:34,ref:'fresh'});
  if(turn===4)return call('complete_task',{summary:'Done',evidence:'Checked the selected tab'});
  return {usage:new Usage({requests:1}),output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Done'}]}]};
 },async *getStreamedResponse(){}};
 const next=await createExtensionRuntime({...reopened,profileId:f.profileId,configure:()=>config(model),rpc:async(operation,payload)=>{
  if(operation!=='browser')return reopened.rpc(operation,payload);
  if(payload.method==='tabs')return [{id:34,title:'New target'}];
  if(payload.method==='approval-context') {
   assert.deepEqual(payload.params.action,{method:'click',params:{ref:'fresh'}});
   return {token:old.runId,label:'Open fixture detail',ambiguous:false};
  }
  if(payload.method==='click')assert.equal(payload.approval,old.runId);
  tools.push(payload.method);
  return {title:'New target',url:'https://example.test/',elements:[]};
 }});t.after(()=>next.close());
 assert.equal(next.snapshot().jobs[0].interruption,'runtime-restarted');
 assert.equal(next.snapshot().jobs[0].needsRebind,true);
 assert.equal(turn,0);
 const query={taskId:old.id,tabId:12,runId:old.runId};
 const trace=await next.command('history-events',query);
 assert.equal(trace.history.run.runId,old.runId);
 await assert.rejects(next.command('history-events',{...query,tabId:34}),/trace is not available/);
 await assert.rejects(next.command('task-resume',{taskId:old.id,tabId:12}),/access enabled/);
 await next.command('task-resume',{taskId:old.id,tabId:34});
 await until(()=>!next.manager.active);
 assert.deepEqual(tools,['snapshot','click']);
 assert.equal(next.snapshot().jobs.find(job=>job.resumedFrom===old.id).status,'completed');
 assert.equal(next.snapshot().selectedTabId,34);
 await assert.rejects(next.command('task-resume',{taskId:old.id,tabId:34}),/cannot be resumed|already has a continuation/);
 const other=await createExtensionRuntime({...reopened,profileId:randomUUID(),scope:randomUUID()});
 t.after(()=>other.close());
 await assert.rejects(other.command('history-events',query),/trace is not available/);
});

test('history storage failures preserve successful browser tool results and never cause action replay',async t=>{
 const f=fixture();let turn=0,actions=0;
 const rpc=async(op,payload)=>{
  if(op==='browser'&&payload.method==='fill'){actions++;return {filled:true,text:'verified'};}
  return f.rpc(op,payload);
 };
 const call=(name,args)=>({usage:new Usage({requests:1}),output:[{type:'function_call',callId:'quota-'+turn,name,arguments:JSON.stringify(args)}]});
 const model={async getResponse(request){
  ++turn;
  if(turn===1)return call('browser_fill',{tabId:12,ref:'search-field',text:'verified'});
  if(turn===2){assert.match(JSON.stringify(request.input),/filled.*true/);assert.ok(!JSON.stringify(request.input).includes('Quota reached'));return call('complete_task',{summary:'Filled once',evidence:'Browser confirmed filled true'});}
  return {usage:new Usage({requests:1}),output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Filled once'}]}]};
 },async *getStreamedResponse(){}};
 const runtime=await createExtensionRuntime({...f,rpc,configure:async()=>({model,modelSettings:{store:false},close:async()=>{}})});t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 runtime.manager.traceStore.append=async()=>{throw new Error('Quota reached');};
 await runtime.command('task-create',{prompt:'Fill the search field',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await until(()=>!runtime.manager.active);
 assert.equal(actions,1);assert.equal(runtime.snapshot().jobs[0].status,'completed');
 assert.match(runtime.snapshot().historyWarning,/Quota reached/);
});

test('credential writes finish before concurrent task creation can observe a partially changed configuration',async t=>{
 const f=fixture();let release,writing=false,started=false;
 const barrier=new Promise(resolve=>release=resolve);
 const rpc=async(op,payload)=>{
  if(op==='storage-set'&&payload.items.extensionSessionCredentials){writing=true;await barrier;}
  return f.rpc(op,payload);
 };
 const runtime=await createExtensionRuntime({...f,rpc,configure:async env=>{assert.equal(env.OPENAI_API_KEY,secret);return {model:{},modelSettings:{},close:async()=>{}};},run:async()=>{started=true;return {answer:'No browser action needed',history:[]};}});t.after(()=>runtime.close());
 const saving=runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 await until(()=>writing);
 const starting=runtime.command('task-create',{prompt:'Test configuration ordering',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await new Promise(resolve=>setTimeout(resolve,10));assert.equal(started,false);
 release();await saving;await starting;await until(()=>!runtime.manager.active);assert.equal(started,true);
});


test('global settings and notification destinations survive a task, new chat, tab switch and runtime reopen',async t=>{
 const f=fixture();
 const runtime=await createExtensionRuntime({...f,configure:async()=>({model:{},modelSettings:{},close:async()=>{}}),run:async(_prompt,options)=>{
  await options.extraTools.find(tool=>tool.name==='complete_task').invoke(new RunContext(),JSON.stringify({summary:'Done',evidence:'Controlled fixture task completed'}));return {answer:'Done',history:[]};
 }});
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret,TABPILOT_TELEGRAM_CHAT_ID:'12345',TABPILOT_EMAIL_TO:'alerts@example.com'}});
 await runtime.command('settings',settings);
 await runtime.command('task-create',{prompt:'Fixture task',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await until(()=>!runtime.manager.active);
 await runtime.command('settings',{...settings,model:'next-model'});
 assert.equal(runtime.snapshot().settings.model,'next-model','An old task cannot override current global settings');
 await runtime.command('clear');
 await runtime.command('select-tab',{tabId:34});
 assert.equal(runtime.snapshot().runtime.savedValues.TABPILOT_TELEGRAM_CHAT_ID,'12345');
 assert.equal(runtime.snapshot().runtime.savedValues.TABPILOT_EMAIL_TO,'alerts@example.com');
 assert.ok(!JSON.stringify(runtime.snapshot()).includes(secret));
 await runtime.close();
 const reopened=await createExtensionRuntime(f);t.after(()=>reopened.close());
 assert.equal(reopened.snapshot().settings.model,'next-model');
 assert.ok(reopened.snapshot().runtime.configuredFields.includes('OPENAI_API_KEY'));
 assert.equal(reopened.snapshot().runtime.savedValues.TABPILOT_TELEGRAM_CHAT_ID,'12345');
 await reopened.command('runtime-configure',{clearCredentials:['OPENAI_API_KEY']});
 assert.equal(reopened.snapshot().providers.find(provider=>provider.id==='openai').configured,false);
});


test('automatic intervention alerts expose Telegram acceptance or rejection without exposing provider bodies',async t=>{
 for(const accepted of [true,false]) {
  const f=fixture();let sends=0;
  const runtime=await createExtensionRuntime({...f,notificationFetch:async(url)=>{
    assert.equal(new URL(url).hostname,'api.telegram.org');sends++;
    return accepted?Response.json({ok:true,result:{message_id:10}}):new Response('private bot token must not appear',{status:403});
  },configure:async()=>({model:{},modelSettings:{},close:async()=>{}}),run:async(_prompt,options)=>{
    await options.requestHuman({kind:'information',question:'Which title?',detail:'Test intervention'});
    await options.extraTools.find(tool=>tool.name==='complete_task').invoke(new RunContext(),JSON.stringify({summary:'Title observed',evidence:'Fixture title verified'}));return {answer:'Done',history:[]};
  }});t.after(()=>runtime.close());
  await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret,TELEGRAM_BOT_TOKEN:'123456:test-token-fixture',TABPILOT_TELEGRAM_CHAT_ID:'12345'}});
  await runtime.command('task-create',{prompt:'Read and ask',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
  await until(()=>runtime.snapshot().notificationDeliveries.some(item=>item.results[0]?.accepted!==undefined));
  const request=runtime.snapshot().requests[0];const result=runtime.snapshot().notificationDeliveries.find(item=>item.requestId===request.id).results[0];
  assert.equal(result.accepted,accepted);assert.equal(sends,1);assert.equal(runtime.manager.active,true);
  if(!accepted)assert.match(result.error,/HTTP 403/);
  assert.ok(!JSON.stringify(runtime.snapshot()).includes('private bot token'));
  await runtime.command('human-response',{id:request.id,runId:request.runId,decision:'answer',text:'Title only'});
  await until(()=>!runtime.manager.active&&sends===2);
  assert.equal(runtime.snapshot().jobs[0].status,'completed');
 }
});

test('a direct private Telegram reply resolves only the matching live approval',async t=>{
 const f=fixture();
 const chat={id:12345,type:'private'};
 const from={id:12345,is_bot:false};
 const token=randomUUID();
 let turns=0, clicks=0;
 const call=(name,args)=>({usage:new Usage({requests:1}),output:[{type:'function_call',callId:'telegram-'+turns,name,arguments:JSON.stringify(args)}]});
 const model={async getResponse(){
  turns++;
  if(turns===1)return call('browser_snapshot',{tabId:12});
  if(turns===2)return call('browser_click',{tabId:12,ref:'fixture-action'});
  if(turns===3)return call('complete_task',{summary:'Approved',evidence:'Fixture acted after approval'});
  return {usage:new Usage({requests:1}),output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Done'}]}]};
 },async *getStreamedResponse(){}};
 const rpc=async(operation,payload)=>{
  if(operation!=='browser')return f.rpc(operation,payload);
  if(payload.method==='snapshot')return {title:'Fixture',url:'https://example.com/',elements:[{ref:'fixture-action',name:'Publish fixture',role:'button'}]};
  if(payload.method==='approval-context') {
   assert.deepEqual(payload.params.action,{method:'click',params:{ref:'fixture-action'}});
   return {token,title:'Fixture',site:'example.com',label:'Publish fixture',ambiguous:false};
  }
  if(payload.method==='click') {
   assert.equal(payload.approval,token);
   clicks++;
   return {clicked:true};
  }
  return f.rpc(operation,payload);
 };
 const reply=(update_id, overrides={})=>({update_id,message:{chat,from,text:'OK',reply_to_message:{message_id:10},...overrides}});
 let updates=[reply(1,{chat:{id:12345,type:'group'}}),reply(2,{from:{id:42,is_bot:false}}),
     reply(3,{reply_to_message:undefined}),reply(4,{reply_to_message:{message_id:9}}),reply(5,{text:'OK to do something else'})];
 const offsets=[];
 const runtime=await createExtensionRuntime({...f,rpc,notificationFetch:async(url,options)=>{
   const body=JSON.parse(options.body);
   if(url.endsWith('/getUpdates')) {
    offsets.push(body.offset);
    return Response.json({ok:true,result:updates});
   }
   if(body.text.includes('Publish fixture')) {
    assert.equal(body.reply_markup.force_reply,true);
    assert.match(body.text,/Reply directly to this alert with OK to approve this action/);
    assert.doesNotMatch(body.text,/Open TabPilot|does not approve/);
    return Response.json({ok:true,result:{message_id:10,chat}});
   }
   return Response.json({ok:true,result:{message_id:11,chat}});
 },configure:async()=>({model,modelSettings:{},close:async()=>{}})});t.after(()=>runtime.close());
 clearInterval(runtime.manager.timer);
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret,TELEGRAM_BOT_TOKEN:'123456:test-token-fixture',TABPILOT_TELEGRAM_CHAT_ID:'12345'}});
 await runtime.command('start',{prompt:'Ask before acting',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await until(()=>runtime.snapshot().notificationDeliveries.some(item=>item.results[0]?.accepted));
 await runtime.manager.pollTelegram();
 assert.equal(runtime.snapshot().requests.length,1);
 assert.equal(clicks,0);
 updates=[reply(6,{text:' ok '})];
 runtime.manager.telegramPollAfter=0;
 await runtime.manager.pollTelegram();
 await until(()=>!runtime.manager.active);
 assert.deepEqual(offsets,[undefined,6]);
 assert.equal(runtime.snapshot().requests.length,0);
 assert.equal(runtime.snapshot().jobs[0].status,'completed');
 assert.equal(clicks,1);
});

test('Telegram settings test reports invalid configuration without a network send',async t=>{
 const f=fixture();const runtime=await createExtensionRuntime({...f,notificationFetch:async()=>assert.fail('Invalid settings cannot send')});t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{TELEGRAM_BOT_TOKEN:'bot123:wrong-format',TABPILOT_TELEGRAM_CHAT_ID:'@wrong-destination'}});
 assert.equal(runtime.snapshot().runtime.notificationStatus.telegram.invalid,true);
 const result=await runtime.command('notification-test',{channel:'telegram'});
 assert.equal(result.notification.accepted,false);assert.match(result.notification.results[0].error,/not configured/);
});


test('IndexedDB runtime preserves legacy tasks and sends completion alerts after saving checkpoints beyond the old 2 MiB limit',async t=>{
 const f=fixture();const legacy={id:randomUUID(),scope:f.scope,profileId:f.profileId,tabId:34,prompt:'Legacy saved task',mode:'browser',createdAt:1,status:'completed'};
 f.data.local['extension.tasks.v1']=[legacy];
 const database=new ExtensionDatabaseStorage({indexedDB:new IDBFactory(),name:'runtime-large-'+randomUUID()});let sends=0;
 const runtime=await createExtensionRuntime({...f,dataStorage:database,notificationFetch:async()=>{sends++;return Response.json({ok:true,result:{message_id:sends}});},configure:async()=>({model:{},modelSettings:{},close:async()=>{}}),run:async(_prompt,options)=>{
  await options.requestHuman({kind:'information',question:'Which title?',detail:'A controlled test'});
  await options.extraTools.find(tool=>tool.name==='complete_task').invoke(new RunContext(),JSON.stringify({summary:'Title verified',evidence:'Read current page title'}));
  return {answer:'Title verified',history:[{role:'assistant',content:'page observation '.repeat(200000)}]};
 }});t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret,TELEGRAM_BOT_TOKEN:'123456:test-token-fixture',TABPILOT_TELEGRAM_CHAT_ID:'12345'}});
 await runtime.command('task-create',{prompt:'Read and ask',tabId:12,mode:'browser',maxStages:1,allowResearch:false});
 await until(()=>sends===1&&runtime.snapshot().requests.length===1);
 const request=runtime.snapshot().requests[0];
 await runtime.command('human-response',{id:request.id,runId:request.runId,decision:'answer',text:'Main heading'});
 await until(()=>!runtime.manager.active&&sends===2);
 const records=(await database.get('extension.tasks.v1'))['extension.tasks.v1'];
 const result=records.find(record=>record.id!==legacy.id);
 assert.equal(result.status,'completed');assert.ok(JSON.stringify(result.checkpoint).length>2*1024*1024);
 assert.equal(records.find(record=>record.id===legacy.id).prompt,legacy.prompt);
 assert.deepEqual(f.data.local['extension.tasks.v1'],[legacy],'Original migration source remains intact');
 assert.equal(runtime.snapshot().notificationWarning,undefined);
});


test('browser runtime delegates notification transport to background without forwarding model keys or unsanitized messages',async t=>{
 const f=fixture();const calls=[];
 const runtime=await createExtensionRuntime({...f,notificationSend:async payload=>{calls.push(payload);return {accepted:true,results:[{channel:'telegram',accepted:true}]};},notificationCheck:async payload=>{calls.push(payload);return {ok:true,message:'Verified. No alert was sent.'};}});t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret,TELEGRAM_BOT_TOKEN:'12345:fixture-token',TABPILOT_TELEGRAM_CHAT_ID:'12345'}});
 await runtime.command('notification-test',{channel:'telegram'});
 assert.deepEqual(Object.keys(calls[0].env).sort(),['TABPILOT_TELEGRAM_CHAT_ID','TELEGRAM_BOT_TOKEN']);
 assert.equal(JSON.stringify(calls[0]).includes(secret),false);
 const result=await runtime.command('notification-check');assert.equal(result.check.ok,true);assert.equal(calls.length,2);
 assert.equal(Object.hasOwn(calls[1],'input'),false);
});


for(const gate of ['help','browser-action'])test(`real SDK denial at ${gate} ends execution before another model call or browser action`,async t=>{
 const f=fixture();let turns=0,actions=0;
 const rpc=async(operation,payload)=>{
  if(operation==='browser'&&payload.method==='snapshot')return {title:'Test page',url:'https://example.com',text:'Send report',truncated:false,elements:[{ref:'send',name:'Send report',role:'button'}]};
  if(operation==='browser'&&payload.method==='approval-context')return {token:randomUUID(),title:'Test page',site:'example.com',label:'Send report',ambiguous:false};
  if(operation==='browser'&&payload.method==='click'){actions++;return {clicked:true};}
  return f.rpc(operation,payload);
 };
 const call=(name,args)=>({usage:new Usage({requests:1}),output:[{type:'function_call',callId:'deny-'+turns,name,arguments:JSON.stringify(args)}]});
 const model={async getResponse(){
  turns++;
  if(gate==='help')return call('request_user_help',{kind:'handoff',question:'Please take over',detail:'Controlled denial test'});
  if(turns===1)return call('browser_snapshot',{tabId:12});
  return call('browser_click',{tabId:12,ref:'send'});
 },async *getStreamedResponse(){}};
 const runtime=await createExtensionRuntime({...f,rpc,configure:async()=>({model,modelSettings:{store:false},close:async()=>{}})});t.after(()=>runtime.close());
 await runtime.command('runtime-configure',{credentials:{OPENAI_API_KEY:secret}});
 await runtime.command('task-create',{prompt:'Test denial gate',tabId:12,mode:'browser',maxStages:4,allowResearch:false});
 await until(()=>runtime.snapshot().requests.length===1);
 const request=runtime.snapshot().requests[0];const before=turns;
 await assert.rejects(runtime.command('human-response',{id:request.id,runId:'stale-run',decision:'deny'}));
 assert.equal(runtime.manager.active,true,'Stale denial cannot stop current work');
 await runtime.command('human-response',{id:request.id,runId:request.runId,decision:'deny'});
 await until(()=>!runtime.manager.active);
 assert.equal(turns,before);assert.equal(actions,0);assert.equal(runtime.snapshot().jobs[0].stage,1);
 assert.equal(runtime.snapshot().jobs[0].status,'paused');assert.equal(runtime.snapshot().status,'needs-review');
 assert.equal(runtime.snapshot().requests.length,0);
 await runtime.command('tick');assert.equal(turns,before);
});
