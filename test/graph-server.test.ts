import type { CompilerWorkspaceSnapshot } from "../src/compiler-protocol.js";
import { OutsideChecks } from "../src/outside-checks.js";
import {checkCallers, mergeCallerEdits, validateRename} from "../src/callers.js";
import { CancellationTokenSource } from "vscode-languageserver/node";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import type { CompletionItem, Hover, SignatureHelp, TextEdit } from "vscode-languageserver/node";
import { compilerUriKey } from "../src/encoding.js";
import { PositionMap } from "../src/positions.js";
import { CompilerClient, CompilerProtocolError } from "../src/compiler-client.js";
type Message = { id?:number; method?:string; result?:unknown; error?:{message:string;code?:number}; params?:unknown };
class Server {
 readonly child:ChildProcessWithoutNullStreams;
 readonly messages:Message[]=[];readonly pending=new Map<number,{resolve:(m:Message)=>void;reject:(e:Error)=>void}>();
 stderr='';buffer=Buffer.alloc(0);id=0;
 // A fake compiler's arguments reach the server through its environment: initialization options may only give analyze --stdio.
 constructor(compilerArguments?:string[], environment: NodeJS.ProcessEnv = {}){
  this.child=spawn(process.execPath,['dist/src/main.js','--stdio'],{stdio:['pipe','pipe','pipe'],env:{...process.env,...environment,...(compilerArguments===undefined?{}:{ABLA_COMPILER_ARGUMENTS:JSON.stringify(compilerArguments)})}});
  this.child.stderr.on('data',b=>{this.stderr+=String(b);});
  this.child.stdout.on('data',(chunk:Buffer)=>{this.buffer=Buffer.concat([this.buffer,chunk]);this.drain();});
  this.child.on('exit',()=>{for(const p of this.pending.values())p.reject(new Error('server exited '+this.stderr));this.pending.clear();});
 }
 drain():void {
  while(true){const end=this.buffer.indexOf('\r\n\r\n');if(end<0)return;const length=Number(/Content-Length: (\d+)/i.exec(this.buffer.subarray(0,end).toString())?.[1]);assert.ok(Number.isFinite(length));if(this.buffer.length<end+4+length)return;
   const value=JSON.parse(this.buffer.subarray(end+4,end+4+length).toString()) as Message;this.buffer=this.buffer.subarray(end+4+length);this.messages.push(value);
   if(value.id!==undefined){this.pending.get(value.id)?.resolve(value);this.pending.delete(value.id);}
  }
 }
 send(message:object):void {const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',...message}));this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);this.child.stdin.write(body);}
 request(method:string,params:unknown):Promise<Message>{const id=++this.id;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`timeout ${method}: ${this.stderr}`));},15000);this.pending.set(id,{resolve:m=>{clearTimeout(timer);resolve(m);},reject:e=>{clearTimeout(timer);reject(e);}});this.send({id,method,params});});}
 notify(method:string,params:unknown):void{this.send({method,params});}
 async wait(predicate:(m:Message)=>boolean):Promise<Message>{const deadline=Date.now()+15000;while(Date.now()<deadline){const found=this.messages.find(predicate);if(found)return found;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('notification timeout: '+this.stderr);}
 async start(root:string,compiler:{path:string;arguments?:string[]},options:{jsonConstruction?:boolean}={}):Promise<void>{const reply=await this.request('initialize',{processId:null,rootUri:pathToFileURL(root).href,capabilities:{},initializationOptions:{compiler:{...compiler,...options}}});assert.equal(reply.error,undefined);this.notify('initialized',{});await this.wait(m=>m.method==='window/logMessage'&&String((m.params as {message?:string})?.message).includes('connected to ablac'));}
 async stop():Promise<void>{if(this.child.exitCode!==null)return;await this.request('shutdown',null);const exited=new Promise<void>(resolve=>this.child.once('exit',()=>resolve()));this.notify('exit',null);await exited;}
}
async function fixture(){const root=await fs.mkdtemp(path.join(os.tmpdir(),'abla-lsp-server-'));const file=path.join(root,'main.ab');const text='// café 😀\nfun target(): int = 42\nfun main: int = target()\n';await fs.writeFile(path.join(root,'abla.toml'),'name = "lsp-test"\nentry = "main.ab"\n');await fs.writeFile(file,text);return{root,file,uri:pathToFileURL(file).href,text};}
async function trace(file:string):Promise<Array<{method:string;params:Record<string,unknown>;pid:number}>> {return (await fs.readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}
for(const mode of ['ignore','graph-no-queries','graph'])test(`LSP compiler negotiation and navigation: ${mode}`,{timeout:30000},async context=>{
 const f=await fixture();const log=path.join(f.root,'trace');const server=new Server([path.resolve('test/fixtures/fake-graph-ablac.mjs'),mode,log]);context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 await server.start(f.root,{path:process.execPath});
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text:f.text}});
 const params={textDocument:{uri:f.uri},position:{line:2,character:18}};
 const definition=await server.request('textDocument/definition',params);assert.equal(definition.error,undefined);assert.equal((definition.result as unknown[]).length,1);
 const hover=await server.request('textDocument/hover',params);assert.equal(hover.error,undefined);assert.match(JSON.stringify(hover.result),/compiler/);if(mode==='graph')assert.match(JSON.stringify(hover.result),/The answer to everything\./,'hover shows the declaration\'s documentation');
 const references=await server.request('textDocument/references',{...params,context:{includeDeclaration:false}});assert.equal(references.error,undefined);assert.equal((references.result as unknown[]).length,1);
 const before=await trace(log);
 if(mode==='graph'){
  assert.ok(before.some(m=>m.method==='query/definition'));assert.ok(before.some(m=>m.method==='query/hover'));assert.ok(before.some(m=>m.method==='query/references'));
  assert.ok(before.filter(m=>m.method==='analyze').every(m=>Array.isArray(m.params.fields)),'navigation forced an occurrence dump');
 }else assert.ok(!before.some(m=>m.method.startsWith('query/')));
 const rename=await server.request('textDocument/rename',{textDocument:{uri:f.uri},position:{line:1,character:5},newName:'renamed'});assert.equal(rename.error,undefined,JSON.stringify(rename.error));
 if(mode==='graph') {
  const requests = await trace(log);
  assert.ok(requests.some(m=>m.method==='analyze'&&m.params.fields===undefined),'rename did not fetch complete occurrences');
  const validate = requests.find(m => m.method === 'refactor/validate');
  assert.deepEqual(validate?.params.documents, [], 'rename only needs the validation verdict');
  assert.deepEqual(validate?.params.invariants, ['no-new-errors', 'preserve-unedited-symbols']);
 }
 if(mode==='graph'){
  const pending='// café 😀\nval waiting = #42\nfun main: int = waiting\n';await fs.writeFile(f.file,pending);
  server.notify('textDocument/didChange',{textDocument:{uri:f.uri,version:2},contentChanges:[{text:pending}]});
  const rejected=await server.request('textDocument/rename',{textDocument:{uri:f.uri},position:{line:1,character:5},newName:'next'});assert.match(rejected.error?.message??'',/incomplete/);
 }
});
test('member completion uses the edited receiver without requesting the occurrence snapshot', {timeout:30000}, async context => {
 const f=await fixture(); const log=path.join(f.root,'trace');
 const server=new Server([path.resolve('test/fixtures/fake-graph-ablac.mjs'),'members',log]);
 context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 await server.start(f.root,{path:process.execPath});
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text:f.text}});
 const text='// café 😀\nfun main: int = box.m\n';
 server.notify('textDocument/didChange',{textDocument:{uri:f.uri,version:2},contentChanges:[{text}]});
 const reply=await server.request('textDocument/completion',{textDocument:{uri:f.uri},position:{line:1,character:21}});
 assert.equal(reply.error,undefined);
 const items=reply.result as CompletionItem[];
 const own=items.find(item=>item.label==="memberAfterEdit");
 const inherited=items.find(item=>item.label==="mark");
 assert.ok(own && inherited);
 assert.equal(own.labelDetails?.description,undefined);
 assert.equal(inherited.labelDetails?.description,"Marked");
 assert.ok(own.sortText && inherited.sortText && own.sortText < inherited.sortText);
 assert.equal(items.filter(item=>item.label==="mark").length,1);
 assert.ok(!items.some(item=>item.label==="many" || item.label==="missingEdit"));
 const more=items.find(item=>item.label==="more");
 assert.ok(more);
 const start={line:1,character:0};
 assert.deepEqual(more.additionalTextEdits,[{range:{start,end:start},newText:'import "abla/e"\n'}]);
 server.notify('textDocument/didChange',{textDocument:{uri:f.uri,version:3},contentChanges:[{text:'// moved\n'+text}]});
 const stale=await server.request('completionItem/resolve',more);
 assert.equal(stale.error,undefined);
 assert.equal((stale.result as CompletionItem).additionalTextEdits,undefined);
 const requests=await trace(log);
 assert.ok(requests.some(m=>m.method==='query/members'));
 assert.ok(requests.filter(m=>m.method==='analyze').every(m=>Array.isArray(m.params.fields)),'member query forced an occurrence snapshot');
});
test('a compiler without graph analysis (the non-graph mode is gone, #832) is not used: graph-v2, then graph-v1, then syntax mode',{timeout:30000},async context=>{
 const f=await fixture();const log=path.join(f.root,'trace');const server=new Server([path.resolve('test/fixtures/fake-graph-ablac.mjs'),'reject',log]);context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 const waiting=server.wait(m=>m.method==='window/logMessage'&&String((m.params as {message?:string})?.message).includes('continuing in syntax mode'));
 const reply=await server.request('initialize',{processId:null,rootUri:pathToFileURL(f.root).href,capabilities:{},initializationOptions:{compiler:{path:process.execPath}}});assert.equal(reply.error,undefined);server.notify('initialized',{});
 await waiting;
 const init=(await trace(log)).filter(m=>m.method==='initialize');assert.deepEqual(init.map(m=>m.params.analysisMode),['graph-v2','graph-v1']);
});
test('unrelated initialization errors are visible and never silently downgrade',{timeout:30000},async context=>{
 const f=await fixture();const log=path.join(f.root,'trace');const server=new Server([path.resolve('test/fixtures/fake-graph-ablac.mjs'),'broken',log]);context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 const reply=await server.request('initialize',{rootUri:pathToFileURL(f.root).href,capabilities:{},initializationOptions:{compiler:{path:process.execPath}}});assert.equal(reply.error,undefined);server.notify('initialized',{});
 await server.wait(m=>m.method==='window/logMessage'&&String((m.params as {message?:string})?.message).includes('startup failure stays visible'));
 assert.deepEqual((await trace(log)).filter(m=>m.method==='initialize').map(m=>m.params.analysisMode),['graph-v2']);
});
const real=process.env.ABLA_COMPILER_GRAPH;

const renameCompiler = real ?? process.env.ABLA_COMPILER;
test("prepareRename selects the requesting occurrence across files and within a file", {
  skip: renameCompiler === undefined ? "set ABLA_COMPILER or ABLA_COMPILER_GRAPH" : false,
  timeout: 60000,
}, async context => {
  const f = await fixture();
  const server = new Server();
  context.after(async () => {
    await server.stop().catch(() => undefined);
    await fs.rm(f.root, { recursive: true, force: true });
  });
  const text = 'import "./rates.ab"\nfun local(): int = 1\nfun main: int = "😀".size + hourly(7) + local()\n';
  await fs.writeFile(f.file, text);
  await fs.writeFile(path.join(f.root, "rates.ab"), "fun hourly(hours: int): int = hours * 6\n");
  await server.start(f.root, { path: renameCompiler ?? "ablac" });
  server.notify("textDocument/didOpen", { textDocument: { uri: f.uri, languageId: "abla", version: 1, text } });
  for (const [line, name] of [[2, "hourly"], [2, "local"], [1, "local"]] as const) {
    const character = text.split("\n")[line]!.indexOf(name);
    const reply = await server.request("textDocument/prepareRename", {
      textDocument: { uri: f.uri }, position: { line, character: character + 1 },
    });
    assert.equal(reply.error, undefined);
    assert.deepEqual(reply.result, { start: { line, character }, end: { line, character: character + name.length } });
  }
});

test('real graph LSP JSON construction lint is opt-in and exposes the compiler fix',{
 skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000,
},async context=>{
 const help=spawnSync(real??'ablac',['--help'],{encoding:'utf8',timeout:15000});assert.ifError(help.error);
 if(!`${help.stdout}${help.stderr}`.includes('--warn-json-construction')){context.skip('compiler lacks JSON construction lint');return;}
 const f=await fixture();context.after(async()=>{await fs.rm(f.root,{recursive:true,force:true});});
 const expression='"{\\"n\\":${n}}"';
 const text=['// café 😀','import "abla/json"',`fun payload(n: int): string = ${expression}`,'fun main: int = payload(2).size',''].join('\n');
 await fs.writeFile(f.file,text);
 for(const enabled of [false,true]){
  const server=new Server();context.after(async()=>{await server.stop().catch(()=>undefined);});
  await server.start(f.root,{path:real??'ablac'},{jsonConstruction:enabled});
  server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text}});
  const symbols=await server.request('textDocument/documentSymbol',{textDocument:{uri:f.uri}});assert.equal(symbols.error,undefined);
  const latest=server.messages.filter(m=>m.method==='textDocument/publishDiagnostics'&&(m.params as {uri?:string}).uri===f.uri).at(-1);
  type Diagnostic={code?:string;source?:string;severity?:number;tags?:number[];range:unknown;data?:unknown};
  const diagnostics=(latest?.params as {diagnostics:Diagnostic[]}).diagnostics;
  const warning=diagnostics.find(d=>d.code==='W_JSON_CONSTRUCTION');
  if(!enabled){assert.equal(warning,undefined);await server.stop();continue;}
  assert.ok(warning,JSON.stringify(diagnostics));assert.equal(warning.severity,2);assert.ok(!warning.tags?.includes(1));
  const positions=new PositionMap(text);const begin=text.indexOf(expression);
  assert.deepEqual(warning.range,positions.range({start:begin,end:begin+expression.length}));
  const response=await server.request('textDocument/codeAction',{textDocument:{uri:f.uri},range:warning.range,context:{diagnostics:[warning]}});assert.equal(response.error,undefined);
  const action=(response.result as Array<{title:string;edit?:{changes?:Record<string,Array<{range:{start:{line:number;character:number};end:{line:number;character:number}};newText:string}>>}}>).find(a=>a.title==='Use a JSON literal');
  const edit=action?.edit?.changes?.[f.uri]?.[0];assert.ok(edit,JSON.stringify(response.result));assert.match(edit.newText,/jsonStringify\(\$json/);
  const fixed=text.slice(0,positions.offset(edit.range.start))+edit.newText+text.slice(positions.offset(edit.range.end));
  server.messages.length=0;
  server.notify('textDocument/didChange',{textDocument:{uri:f.uri,version:2},contentChanges:[{text:fixed}]});
  const refreshed=await server.request('textDocument/documentSymbol',{textDocument:{uri:f.uri}});assert.equal(refreshed.error,undefined);
  const published=server.messages.filter(m=>m.method==='textDocument/publishDiagnostics'&&(m.params as {uri?:string}).uri===f.uri).at(-1);
  const after=(published?.params as {diagnostics:Diagnostic[]}).diagnostics;
  assert.ok(!after.some(d=>d.code==='W_JSON_CONSTRUCTION'||d.severity===1),JSON.stringify(after));
  await server.stop();
 }
});

let documentationFields: Promise<ReadonlySet<string>> | undefined;
async function documentationFixture(context: TestContext, required: 'signature'|'documentation'|'parameters') {
 const f=await fixture();
 const signature='fun decorate(\n    /** The text to display, café 😀. */\n    text: string,\n    /** How many copies to display. */\n    count: int = 1\n): string';
 const text='import "abla/math"\nimport "other.ab" as other\n\n/** Decorate a display label. */\n'+signature+' = text\n\nfun main: int {\n    val label = decorate("comma,(", 2)\n    val otherLabel = other.decorate(3)\n    val rounded = roundEven(2.5)\n    label.size\n}\n';
 await fs.writeFile(f.file,text);
 await fs.writeFile(path.join(f.root,'other.ab'),'/** A different decoration. */\nfun decorate(\n    /** A numeric label. */\n    number: int\n): string = "other"\n');
 context.after(async()=>{await fs.rm(f.root,{recursive:true,force:true});});
 // Probe the compiler independently of the LSP: an LSP regression must not turn an assertion into a skip.
 documentationFields??=(async()=>{
  const compiler=new CompilerClient({executable:real??'ablac'});
  try{
   await compiler.start({workspaceRoots:[f.root],clientName:'documentation-feature-test',clientVersion:'0',analysisMode:'graph-v1',entryPoints:[f.file]});
   const snapshot=await compiler.analyze({fields:['symbols']});
   const symbol=snapshot.documents.find(doc=>doc.uri===f.uri)?.symbols.find(symbol=>symbol.name==='decorate');
   assert.ok(symbol,'compiler did not analyze the documentation fixture');
   return new Set(Object.keys(symbol));
  }finally{await compiler.stop();}
 })();
 if(!(await documentationFields).has(required)){
  context.skip('compiler does not export symbol.'+required);
  return undefined;
 }
 const server=new Server();context.after(async()=>{await server.stop().catch(()=>undefined);});
 await server.start(f.root,{path:real??'ablac'});
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text}});
 const params=(offset:number)=>({textDocument:{uri:f.uri},position:new PositionMap(text).position(offset)});
 return {...f,text,signature,server,params};
}

test('real graph LSP documentation: hover preserves exact local and stdlib signatures',{
 skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000,
},async context=>{
 const f=await documentationFixture(context,'signature');if(f===undefined)return;
 const local=await f.server.request('textDocument/hover',f.params(f.text.indexOf('decorate("')+2));
 assert.equal(local.error,undefined);
 const contents=(local.result as Hover).contents as {value:string};
 assert.ok(contents.value.includes('```abla\n'+f.signature+'\n```'),contents.value);
 assert.match(contents.value,/Decorate a display label\./);
 assert.doesNotMatch(contents.value,/A different decoration/);
 const standard=await f.server.request('textDocument/hover',f.params(f.text.indexOf('roundEven(')+2));
 assert.equal(standard.error,undefined);
 const markdown=((standard.result as Hover).contents as {value:string}).value;
 assert.match(markdown,/fun roundEven\(value: f64\): f64/);
 assert.match(markdown,/Round half to even/);
});

test('real graph LSP documentation: completion carries local and stdlib doc comments',{
 skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000,
},async context=>{
 const f=await documentationFixture(context,'documentation');if(f===undefined)return;
 for(const [name,doc] of [['decorate','Decorate a display label.'],['roundEven','Round half to even']] as const){
  const reply=await f.server.request('textDocument/completion',f.params(f.text.indexOf(name+'(')+3));
  assert.equal(reply.error,undefined);
  const listed=(reply.result as CompletionItem[]).find(item=>item.label===name);
  assert.ok(listed,'missing completion '+name);
  // A compiler that resolves (analysis-resolve-v1) leaves the documentation and signature to completionItem/resolve.
  const item:CompletionItem=listed.data===undefined?listed:(await f.server.request('completionItem/resolve',listed)).result as CompletionItem;
  if(listed.data!==undefined)assert.equal(listed.documentation,undefined,'a resolving list carries no documentation');
  assert.ok((JSON.stringify(item.documentation)??'').includes(doc),JSON.stringify(item));
  assert.ok(item.detail?.startsWith('fun '+name+'('),JSON.stringify(item));
  if(name==='roundEven')assert.equal((reply.result as CompletionItem[]).filter(item=>item.label===name).length,2,'both f32 and f64 overloads remain available');
 }
 const qualified=await f.server.request('textDocument/completion',f.params(f.text.indexOf('other.decorate(')+'other.dec'.length));
 assert.equal(qualified.error,undefined);
 const importedItem=(qualified.result as CompletionItem[]).find(item=>item.label==='decorate');
 assert.ok(importedItem,'missing qualified completion');
 const imported:CompletionItem=importedItem.data===undefined?importedItem:(await f.server.request('completionItem/resolve',importedItem)).result as CompletionItem;
 assert.match(JSON.stringify(imported?.documentation)??'',/A different decoration/);
});

test('real graph LSP completion: an imported package\'s exports, resolved with their module',{
 skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000,
},async context=>{
 const f=await fixture();context.after(async()=>{await fs.rm(f.root,{recursive:true,force:true});});
 const rev='1'.repeat(40),digest='2'.repeat(40);
 const text='import "package/pkg"\n\nfun main: int = pkgValue()\n';
 await fs.writeFile(f.file,text);
 await fs.writeFile(path.join(f.root,'abla.lock'),`version = 2\n\n[[package]]\nname = "pkg"\nprovider = "git"\nidentity = "git:/nowhere"\nsource = "/nowhere"\nselector-kind = "branch"\nselector = "main"\nrevision = "${rev}"\ndigest = "${digest}"\nentry = "pkg.ab"\n`);
 await fs.mkdir(path.join(f.root,'vendor/pkg'),{recursive:true});
 await fs.writeFile(path.join(f.root,'vendor/pkg/.abla-revision'),rev);
 await fs.writeFile(path.join(f.root,'vendor/pkg/.abla-digest'),digest);
 await fs.writeFile(path.join(f.root,'vendor/pkg/pkg.ab'),'/** The package value. */\nfun pkgValue: int = 1\n');
 // Probe the compiler on its own: one that does not send imports is skipped, not failed.
 const compiler=new CompilerClient({executable:real??'ablac'});
 let imports=false;
 try{
  await compiler.start({workspaceRoots:[f.root],clientName:'package-completion-test',clientVersion:'0',analysisMode:'graph-v2'});
  imports=(await compiler.analyze({fields:['symbols']})).documents.some(doc=>doc.uri===f.uri&&doc.imports!==undefined);
 }finally{await compiler.stop();}
 if(!imports){context.skip('compiler does not send imports');return;}
 const server=new Server();context.after(async()=>{await server.stop().catch(()=>undefined);});
 await server.start(f.root,{path:real??'ablac'});
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text}});
 const reply=await server.request('textDocument/completion',{textDocument:{uri:f.uri},position:new PositionMap(text).position(text.indexOf('pkgValue(')+3)});
 assert.equal(reply.error,undefined);
 const listed=(reply.result as CompletionItem[]).find(item=>item.label==='pkgValue');
 assert.ok(listed,'the package export is not completed: '+JSON.stringify((reply.result as CompletionItem[]).map(item=>item.label)));
 const item:CompletionItem=listed.data===undefined?listed:(await server.request('completionItem/resolve',listed)).result as CompletionItem;
 assert.match(JSON.stringify(item.documentation)??'',/The package value\./);
 assert.match(JSON.stringify(item.documentation)??'',/pkg\/pkg\.ab/,'the item names its module');
});

test('real graph LSP documentation: signature help uses call identity and parameter comments',{
 skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000,
},async context=>{
 const f=await documentationFixture(context,'parameters');if(f===undefined)return;
 const reply=await f.server.request('textDocument/signatureHelp',f.params(f.text.indexOf('decorate("')+'decorate("comma,(", '.length));
 assert.equal(reply.error,undefined);
 const help=reply.result as SignatureHelp;
 assert.equal(help.activeParameter,1);
 assert.equal(help.signatures.length,1);
 const signature=help.signatures[0];
 assert.equal(signature?.label,f.signature);
 assert.match(JSON.stringify(signature?.documentation),/Decorate a display label/);
 assert.deepEqual(signature?.parameters?.map(p=>p.label),['text: string','count: int = 1']);
 assert.match(JSON.stringify(signature?.parameters?.[0]?.documentation),/The text to display, café 😀\./);
 assert.match(JSON.stringify(signature?.parameters?.[1]?.documentation),/How many copies to display\./);
 const other=await f.server.request('textDocument/signatureHelp',f.params(f.text.indexOf('other.decorate(3')+'other.decorate('.length));
 assert.equal(other.error,undefined);
 const imported=(other.result as SignatureHelp).signatures[0];
 assert.match(JSON.stringify(imported?.documentation),/A different decoration/);
 assert.match(JSON.stringify(imported?.parameters?.[0]?.documentation),/A numeric label/);
 assert.deepEqual(imported?.parameters?.map(p=>p.label),['number: int']);
 const standard=await f.server.request('textDocument/signatureHelp',f.params(f.text.indexOf('roundEven(')+'roundEven('.length));
 assert.equal(standard.error,undefined);
 const math=(standard.result as SignatureHelp).signatures[0];
 assert.equal(math?.label,'fun roundEven(value: f64): f64');
 assert.match(JSON.stringify(math?.documentation),/Round half to even/);
 assert.deepEqual(math?.parameters?.map(p=>p.label),['value: f64']);
});

test('real master compiler through LSP: graph queries and incomplete refactor refusal',{skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000},async context=>{
 const f=await fixture();const server=new Server();context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 await server.start(f.root,{path:real??'ablac'});server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text:f.text}});
 const params={textDocument:{uri:f.uri},position:{line:2,character:18}};
 const definition=await server.request('textDocument/definition',params);assert.equal(definition.error,undefined);assert.equal((definition.result as Array<{uri:string}>)[0]?.uri,f.uri);
 const hover=await server.request('textDocument/hover',params);assert.equal(hover.error,undefined);assert.match(JSON.stringify(hover.result),/Type: `(int|i64)`/);
 const refs=await server.request('textDocument/references',{...params,context:{includeDeclaration:false}});assert.equal(refs.error,undefined);assert.equal((refs.result as unknown[]).length,1);
 const rename=await server.request('textDocument/rename',{textDocument:{uri:f.uri},position:{line:1,character:5},newName:'renamed'});assert.equal(rename.error,undefined,JSON.stringify(rename.error));
 const pending='// café 😀\nval waiting = #42\nfun main: int = waiting\n';server.notify('textDocument/didChange',{textDocument:{uri:f.uri,version:2},contentChanges:[{text:pending}]});
 const rejected=await server.request('textDocument/rename',{textDocument:{uri:f.uri},position:{line:1,character:5},newName:'next'});assert.match(rejected.error?.message??'',/incomplete/);
});

test('real graph LSP keeps private identities and contract implementation opaque',{skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000},async context=>{
 const f=await fixture();const server=new Server();context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 const files:Record<string,string>={
  'main.ab':'import "a.ab" as a\nimport "b.ab" as b\nimport contract "api.ab" as api\nfun main: int = a.exposed() + b.exposed()\n',
  'a.ab':'private fun hidden: int = 1\nfun exposed: int = hidden()\n',
  'b.ab':'private fun hidden: int = 2\nfun exposed: int = hidden()\n',
  'api.ab':'private fun implementation: int = missing()\nfun remote(value: int): int = implementation() + value\n',
 };
 await Promise.all(Object.entries(files).map(([name,text])=>fs.writeFile(path.join(f.root,name),text)));
 await fs.writeFile(path.join(f.root,'abla.toml'),'name = "lsp-test"\nentry = "main.ab"\nvisibility = "imports"\n');
 await server.start(f.root,{path:real??'ablac'});
 for(const name of ['a.ab','b.ab']){
  const uri=pathToFileURL(path.join(f.root,name)).href;
  server.notify('textDocument/didOpen',{textDocument:{uri,languageId:'abla',version:1,text:files[name]}});
  const reply=await server.request('textDocument/definition',{textDocument:{uri},position:{line:1,character:21}});
  assert.equal(reply.error,undefined);assert.equal((reply.result as Array<{uri:string}>)[0]?.uri,uri);
 }
 const api=pathToFileURL(path.join(f.root,'api.ab')).href;
 server.notify('textDocument/didOpen',{textDocument:{uri:api,languageId:'abla',version:1,text:files['api.ab']}});
 const hidden=await server.request('textDocument/definition',{textDocument:{uri:api},position:{line:1,character:34}});
 assert.equal(hidden.error,undefined);assert.deepEqual(hidden.result,[],'private contract body acquired guessed semantic identity');
 const invalid=files['main.ab']+'fun forbidden: int = hidden()\n';
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text:invalid}});
 const denied=await server.request('textDocument/definition',{textDocument:{uri:f.uri},position:{line:4,character:23}});
 assert.equal(denied.error,undefined);assert.deepEqual(denied.result,[]);
 await server.wait(m=>m.method==='textDocument/publishDiagnostics'&&JSON.stringify(m.params).includes('E_'));
});

test('real graph LSP switches projects without merging same-name declarations',{skip:real===undefined?'set ABLA_COMPILER_GRAPH':false,timeout:60000},async context=>{
 const a=await fixture();const b=await fixture();const server=new Server();context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(a.root,{recursive:true,force:true});await fs.rm(b.root,{recursive:true,force:true});});
 const init=await server.request('initialize',{workspaceFolders:[a,b].map(f=>({uri:pathToFileURL(f.root).href,name:path.basename(f.root)})),capabilities:{},initializationOptions:{compiler:{path:real}}});assert.equal(init.error,undefined);server.notify('initialized',{});
 await server.wait(m=>m.method==='window/logMessage'&&String((m.params as {message?:string})?.message).includes('connected to ablac'));
 for(const f of [a,b])server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text:f.text}});
 for(const f of [a,b,a]){
  const reply=await server.request('textDocument/definition',{textDocument:{uri:f.uri},position:{line:2,character:18}});
  assert.equal(reply.error,undefined);assert.equal((reply.result as Array<{uri:string}>)[0]?.uri,f.uri);
  const refs=await server.request('textDocument/references',{textDocument:{uri:f.uri},position:{line:2,character:18},context:{includeDeclaration:true}});
  assert.equal(refs.error,undefined);assert.ok((refs.result as Array<{uri:string}>).every(v=>v.uri===f.uri));
 }
});

test('real graph LSP cannot rename imported sources outside owned workspace, including symlinks', {
  skip: real === undefined ? 'set ABLA_COMPILER_GRAPH' : false, timeout: 60000,
}, async context => {
  const f = await fixture();
  const external = await fs.mkdtemp(path.join(os.tmpdir(), 'abla-lsp-external-'));
  const library = path.join(external, 'library.ab');
  await fs.writeFile(library, 'fun externalAnswer: int = 42\n');
  await fs.symlink(external, path.join(f.root, 'linked'));
  const server = new Server();
  context.after(async () => {
    await server.stop().catch(() => undefined);
    await fs.rm(f.root, { recursive: true, force: true });
    await fs.rm(external, { recursive: true, force: true });
  });
  await server.start(f.root, { path: real ?? 'ablac' });
  for (const imported of [library, 'linked/library.ab']) {
    const text = `import "${imported}"\nfun main: int = externalAnswer()\n`;
    server.notify('textDocument/didOpen', { textDocument: { uri: f.uri, languageId: 'abla', version: imported === library ? 1 : 2, text } });
    const result = await server.request('textDocument/rename', {
      textDocument: { uri: f.uri }, position: { line: 1, character: 20 }, newName: 'renamed',
    });
    assert.match(result.error?.message ?? '', /read.only|outside.*workspace|symlink/i);
    assert.equal(await fs.readFile(library, 'utf8'), 'fun externalAnswer: int = 42\n');
  }
});

// A move or an extraction names a target file by URI. Where the compiler's edit would create that file is the server's to refuse when it is outside the workspace
// roots (an absolute path, or through a link inside them): the edit a client then applies must not create or write anything outside (#1139 programme).
test('real graph LSP refuses to create the target of a move or an extraction outside the workspace, directly or through a link', {
  skip: real === undefined ? 'set ABLA_COMPILER_GRAPH' : false, timeout: 90000,
}, async context => {
  const f = await fixture();
  const external = await fs.mkdtemp(path.join(os.tmpdir(), 'abla-lsp-external-'));
  await fs.symlink(external, path.join(f.root, 'linked'));
  const server = new Server();
  context.after(async () => {
    await server.stop().catch(() => undefined);
    await fs.rm(f.root, { recursive: true, force: true });
    await fs.rm(external, { recursive: true, force: true });
  });
  const text = 'fun helper(): int = 1\nfun main: int = helper()\n';
  await fs.writeFile(f.file, text);
  await server.start(f.root, { path: real ?? 'ablac' });
  server.notify('textDocument/didOpen', { textDocument: { uri: f.uri, languageId: 'abla', version: 1, text } });
  const move = (target: string) => server.request('workspace/executeCommand', {
    command: 'abla.moveDeclarations',
    arguments: [{ selections: [{ uri: f.uri, position: { line: 0, character: 5 } }], targetUri: pathToFileURL(target).href, createTarget: true }],
  });
  // The control: a target inside the workspace is planned (so the command works at all in this test).
  const inside = await move(path.join(f.root, 'moved.ab'));
  assert.equal(inside.error, undefined, JSON.stringify(inside.error));
  assert.match(JSON.stringify(inside.result), /moved\.ab/);
  for (const target of [path.join(external, 'moved.ab'), path.join(f.root, 'linked', 'moved.ab'), path.join(f.root, 'linked', 'deeper', 'moved.ab')]) {
    const refused = await move(target);
    assert.match(refused.error?.message ?? '', /outside|symlink|owned/i, `${target}: ${JSON.stringify(refused)}`);
    assert.deepEqual(await fs.readdir(external), [], `${target}: something was written outside the workspace`);
  }
  assert.equal(await fs.readFile(f.file, 'utf8'), text);
});
test('implementations and the type hierarchy come from the compiler when it has analysis-hierarchy-v1',{timeout:30000},async context=>{
 const f=await fixture();const log=path.join(f.root,'trace');const server=new Server([path.resolve('test/fixtures/fake-graph-ablac.mjs'),'hierarchy',log]);context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 await server.start(f.root,{path:process.execPath});
 const text=`${f.text}class Impl\n`;
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text}});
 const params={textDocument:{uri:f.uri},position:{line:2,character:18}};
 const implementation=await server.request('textDocument/implementation',params);assert.equal(implementation.error,undefined,JSON.stringify(implementation.error));
 assert.deepEqual(implementation.result,[{uri:f.uri,range:{start:{line:3,character:6},end:{line:3,character:10}}}],'the compiler\'s answer, not a header reading');
 // A hierarchy item asks about its own declaration: the selection's UTF-8 byte offset (the line before has é and 😀).
 const item={name:'target',kind:12,uri:f.uri,range:{start:{line:1,character:0},end:{line:1,character:22}},selectionRange:{start:{line:1,character:4},end:{line:1,character:10}},data:{id:'x'}};
 for(const method of ['typeHierarchy/supertypes','typeHierarchy/subtypes']){
  const reply=await server.request(method,{item});assert.equal(reply.error,undefined,JSON.stringify(reply.error));
  const items=reply.result as Array<{name:string;uri:string;selectionRange:{start:{line:number;character:number}}}>;
  assert.equal(items.length,1);assert.equal(items[0]?.name,'Impl');assert.deepEqual(items[0]?.selectionRange.start,{line:3,character:6});
 }
 const sent=await trace(log);
 for(const method of ['query/implementations','query/supertypes','query/subtypes'])assert.ok(sent.some(m=>m.method===method),`${method} was not asked`);
 assert.equal(sent.find(m=>m.method==='query/supertypes')?.params.offset,18,'the item\'s position as a UTF-8 byte offset');
});
test('without analysis-hierarchy-v1 the server reads the headers itself and asks the compiler no hierarchy query',{timeout:30000},async context=>{
 const f=await fixture();const log=path.join(f.root,'trace');const server=new Server([path.resolve('test/fixtures/fake-graph-ablac.mjs'),'graph',log]);context.after(async()=>{await server.stop().catch(()=>undefined);await fs.rm(f.root,{recursive:true,force:true});});
 await server.start(f.root,{path:process.execPath});
 server.notify('textDocument/didOpen',{textDocument:{uri:f.uri,languageId:'abla',version:1,text:`${f.text}class Impl\n`}});
 const implementation=await server.request('textDocument/implementation',{textDocument:{uri:f.uri},position:{line:2,character:18}});assert.equal(implementation.error,undefined);
 assert.ok(!(await trace(log)).some(m=>m.method==='query/implementations'||m.method==='query/supertypes'||m.method==='query/subtypes'));
});

test('hover on a new import in a document outside the entry uses the query revision', {
  skip: real === undefined ? 'set ABLA_COMPILER_GRAPH' : false, timeout: 60000,
}, async context => {
  const f = await fixture();
  const server = new Server();
  context.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true, force: true }); });
  const file = path.join(f.root, 'outside.ab');
  const uri = pathToFileURL(file).href;
  const text = 'fun main: int = 0\n';
  await fs.writeFile(path.join(f.root, 'abla.toml'), 'name = "hover"\nentry = "main.ab"\n');
  await fs.writeFile(file, text);
  await server.start(f.root, { path: real! });
  server.notify('textDocument/didOpen', { textDocument: { uri, text, version: 1, languageId: 'abla' } });
  const edited = 'import "abla/crypto"\n// café 😀\nfun main: int = hexEncode("layout").size\n';
  server.notify('textDocument/didChange', { textDocument: { uri, version: 2 }, contentChanges: [{ text: edited }] });
  const hover = await server.request('textDocument/hover', {
    textDocument: { uri }, position: new PositionMap(edited).position(edited.indexOf('hexEncode') + 1),
  });
  assert.equal(hover.error, undefined);
  assert.match(JSON.stringify(hover.result), /hexEncode/);
});

test("real graph LSP completion: interface members follow a class's own members", {
  skip: !real && !process.env.ABLA_COMPILER ? "set ABLA_COMPILER or ABLA_COMPILER_GRAPH" : false, timeout: 60_000,
}, async (context) => {
  const f = await fixture();
  context.after(async () => {
    await fs.rm(f.root, { recursive: true, force: true });
  });
  const text = [
    "interface Named {",
    "    fun label(): string",
    "    fun shout(): string = this.label()",
    "}",
    "class Dog(val legs: int) : Named {",
    '    fun label(): string = "d"',
    "    fun zoom(): int = 1",
    "}",
    "fun main: int {",
    "    val rex = Dog(4)",
    "    rex.zoom()",
    "}",
    "",
  ].join("\n");
  await fs.writeFile(f.file, text);
  const executable = real ?? process.env.ABLA_COMPILER ?? "ablac";
  const compiler = new CompilerClient({ executable });
  try {
    const info = await compiler.start({
      workspaceRoots: [f.root], clientName: "interface-completion-test", clientVersion: "0", analysisMode: "graph-v2",
    });
    if (!info.capabilities.includes("analysis-members-v1")) {
      context.skip("compiler does not support member queries");
      return;
    }
  } finally {
    await compiler.stop();
  }
  const server = new Server();
  context.after(() => server.stop());
  await server.start(f.root, { path: executable });
  server.notify("textDocument/didOpen", { textDocument: { uri: f.uri, languageId: "abla", version: 1, text } });
  const reply = await server.request("textDocument/completion", {
    textDocument: { uri: f.uri }, position: new PositionMap(text).position(text.indexOf("rex.") + "rex.".length),
  });
  assert.equal(reply.error, undefined);
  const items = (reply.result as CompletionItem[]).filter((item) => ["legs", "label", "zoom", "shout"].includes(item.label));
  items.sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label));
  assert.deepEqual(items.map((item) => item.label), ["label", "legs", "zoom", "shout"]);
  assert.deepEqual(items.map((item) => item.labelDetails?.description), [undefined, undefined, undefined, "Named"]);
});

test("real graph LSP: overlapping edits, repair and rename agree with fresh full typing", {
  skip: !real && !process.env.ABLA_COMPILER ? "set ABLA_COMPILER or ABLA_COMPILER_GRAPH" : false,
  timeout: 60_000,
}, async context => {
  const executable = real ?? process.env.ABLA_COMPILER!;
  // The barrier waits for query/hover, which the server only sends in graph query mode.
  const compiler = new CompilerClient({ executable });
  try {
    const info = await compiler.start({
      workspaceRoots: [], clientName: "edit-replay-test", clientVersion: "0", analysisMode: "graph-v2",
    });
    for (const capability of ["module-graph-analysis-v1", "no-eval-ct", "analysis-queries-v1"]) {
      if (!info.capabilities.includes(capability)) {
        context.skip("compiler without " + capability);
        return;
      }
    }
  } catch (error) {
    if (!(error instanceof CompilerProtocolError) || error.code !== "unsupported_analysis_mode") throw error;
    context.skip("compiler without graph-v2");
    return;
  } finally {
    await compiler.stop();
  }
  const f = await fixture();
  const lib = path.join(f.root, "lib.ab");
  await fs.writeFile(lib, "fun answer(): int = 42\n");
  const live = new Server([path.resolve("test/fixtures/hold-hover.mjs"), executable, f.root],
    { ABLA_ANALYSIS_INCREMENTAL_TYPING: "2" });
  const cold = new Server(undefined, { ABLA_ANALYSIS_INCREMENTAL_TYPING: "0" });
  const flag = (name: string) => path.join(f.root, name);
  context.after(async () => {
    await fs.writeFile(flag("release"), "");
    await Promise.all([live, cold].map(s => s.stop().catch(() => s.child.kill())));
    await fs.rm(f.root, { recursive: true, force: true });
  });
  const textDocument = { uri: f.uri };
  const open = (server: Server, text: string, version: number) => server.notify("textDocument/didOpen", {
    textDocument: { ...textDocument, languageId: "abla", version, text },
  });
  const edit = (text: string, version: number) => live.notify("textDocument/didChange", {
    textDocument: { ...textDocument, version }, contentChanges: [{ text }],
  });
  const at = (text: string, word: string) => {
    const index = text.lastIndexOf(word);
    assert.ok(index >= 0);
    return { textDocument, position: new PositionMap(text).position(index + 1) };
  };
  const imported = 'import "lib.ab"\nfun main: int {\n    val before = answer()\n    before + 1\n}\n';
  await live.start(f.root, { path: process.execPath });
  open(live, f.text, 1);
  edit(imported, 2);
  const old = live.request("textDocument/hover", at(imported, "before"));
  for (let i = 0; i < 1000 && !(await fs.stat(flag("held")).catch(() => false)); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await fs.access(flag("held"));
  const invalid = imported.replace("answer()", "missingName()");
  edit(invalid, 3);
  const definition = live.request("textDocument/definition", at(invalid, "missingName"));
  const completion = live.request("textDocument/completion", at(invalid, "before"));
  // Folding reads the open document synchronously without joining the compiler queue.
  const barrier = await live.request("textDocument/foldingRange", { textDocument });
  assert.equal(barrier.error, undefined);
  await fs.writeFile(flag("release"), "");
  const [obsolete, unresolved, suggestions] = await Promise.all([old, definition, completion]);
  assert.equal(unresolved.error, undefined);
  assert.deepEqual(unresolved.result, []);
  assert.equal(suggestions.error, undefined);
  assert.ok((suggestions.result as CompletionItem[]).some(item => item.label === "before"));
  assert.equal(obsolete.error?.code, -32801, "the older hover must report ContentModified");
  await live.wait(m => m.method === "textDocument/publishDiagnostics" &&
    (m.params as {version: number}).version === 3 && JSON.stringify(m.params).includes("missingName"));
  edit(imported, 4);
  const rename = await live.request("textDocument/rename", { ...at(imported, "before"), newName: "healed" });
  assert.equal(rename.error, undefined);
  const edits = (rename.result as { changes: Record<string, TextEdit[]> }).changes[f.uri]!;
  assert.equal(edits.length, 2);
  const map = new PositionMap(imported);
  let final = imported;
  for (const e of edits.sort((a, b) => map.offset(b.range.start) - map.offset(a.range.start))) {
    final = final.slice(0, map.offset(e.range.start)) + e.newText + final.slice(map.offset(e.range.end));
  }
  assert.equal(final, imported.replaceAll("before", "healed"));
  edit(final, 5);
  await cold.start(f.root, { path: executable });
  open(cold, final, 5);

  async function snapshot(server: Server) {
    const [hover, definition, completion] = await Promise.all([
      server.request("textDocument/hover", at(final, "healed")),
      server.request("textDocument/definition", at(final, "answer")),
      server.request("textDocument/completion", at(final, "healed")),
    ]);
    for (const reply of [hover, definition, completion]) assert.equal(reply.error, undefined);
    await server.wait(m => m.method === "textDocument/publishDiagnostics" &&
      (m.params as {uri: string}).uri === f.uri && (m.params as {version: number}).version === 5);
    const latest = server.messages.filter(m => m.method === "textDocument/publishDiagnostics" &&
      (m.params as {uri: string}).uri === f.uri).at(-1)?.params as { version: number; diagnostics: unknown[] };
    const labels = (completion.result as CompletionItem[]).map(item => item.label).sort();
    return { hover: hover.result, definition: definition.result, labels, latest };
  }
  const expected = await snapshot(cold);
  assert.match(JSON.stringify(expected.hover), /healed/);
  assert.equal((expected.definition as {uri: string}[])[0]?.uri, pathToFileURL(lib).href);
  assert.ok(expected.labels.includes("healed"));
  assert.equal(expected.latest.version, 5);
  assert.deepEqual(expected.latest.diagnostics, []);
  const assertCurrent = (actual: typeof expected) => assert.deepEqual(actual, expected);
  assertCurrent(await snapshot(live));
  await fs.writeFile(flag("plant"), "");
  const stale = await snapshot(live);
  assert.match(JSON.stringify(stale.hover), /before/);
  assert.deepEqual({ ...stale, hover: expected.hover }, expected);
  assert.throws(() => assertCurrent(stale), assert.AssertionError);
});

test("real graph LSP extension import uses the current document's insertion point", {
  skip: !real && !process.env.ABLA_COMPILER ? "set ABLA_COMPILER or ABLA_COMPILER_GRAPH" : false, timeout: 60_000,
}, async context => {
  const f = await fixture();
  context.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const executable = real ?? process.env.ABLA_COMPILER!;
  const compiler = new CompilerClient({ executable });
  try {
    const info = await compiler.start({
      workspaceRoots: [f.root], clientName: "extension-import-test", clientVersion: "0", analysisMode: "graph-v2",
    });
    if (!info.capabilities.includes("analysis-members-v1")) return context.skip("no member queries");
  } finally {
    await compiler.stop();
  }
  const header = 'import "abla/http"\n';
  const body = 'fun check(request: HttpRequest): bool = request.parseJ().succeeded\nfun main: int = 0\n';
  await fs.writeFile(f.file, header + body);
  const server = new Server();
  context.after(() => server.stop());
  await server.start(f.root, { path: executable });
  const complete = async (version: number, text: string) => {
    const textDocument = { uri: f.uri, version };
    if (version === 1) server.notify("textDocument/didOpen", { textDocument: { ...textDocument, languageId: "abla", text } });
    else server.notify("textDocument/didChange", { textDocument, contentChanges: [{ text }] });
    const position = new PositionMap(text).position(text.indexOf("parseJ") + "parseJ".length);
    const reply = await server.request("textDocument/completion", { textDocument: { uri: f.uri }, position });
    assert.equal(reply.error, undefined);
    const item = (reply.result as CompletionItem[]).find(i => i.label === "parseJson");
    assert.ok(item);
    const resolved = await server.request("completionItem/resolve", item);
    assert.equal(resolved.error, undefined);
    return resolved.result as CompletionItem;
  };
  const line = 'import "abla/http/json"\n';
  for (const [i, comment] of ["", "// 💡\n"].entries()) {
    const text = comment + header + body;
    const item = await complete(i + 1, text);
    const start = { line: i + 1, character: 0 };
    assert.deepEqual(item.additionalTextEdits, [{ range: { start, end: start }, newText: line }]);
    if (i === 1) {
      const edit = item.additionalTextEdits[0]!;
      const at = new PositionMap(text).offset(edit.range.start);
      const fixed = text.slice(0, at) + edit.newText + text.slice(at).replace("parseJ", item.label);
      assert.equal((await complete(3, fixed)).additionalTextEdits, undefined);
    }
  }
});

test("top-level import completion filters context, competing providers and stale edits", async context => {
  const f = await fixture();
  const log = path.join(f.root, "trace");
  const server = new Server([path.resolve("test/fixtures/fake-graph-ablac.mjs"), "imports", log]);
  context.after(async () => { await server.stop(); await fs.rm(f.root, { recursive: true, force: true }); });
  await server.start(f.root, { path: process.execPath });
  server.notify("textDocument/didOpen", { textDocument: { uri: f.uri, languageId: "abla", version: 1, text: f.text } });
  let version = 1;
  const complete = async (tail: string, triggerKind: number) => {
    const text = f.text + "fun probe(): int = " + tail;
    server.notify("textDocument/didChange", { textDocument: { uri: f.uri, version: ++version }, contentChanges: [{ text }] });
    const reply = await server.request("textDocument/completion", {
      textDocument: { uri: f.uri }, position: new PositionMap(text).position(text.length), context: { triggerKind },
    });
    assert.equal(reply.error, undefined);
    return (reply.result as CompletionItem[]).filter(item => item.additionalTextEdits);
  };
  const imports = await complete("ta", 1);
  assert.deepEqual(imports.map(item => item.label), ["takeOne"]);
  const start = { line: 1, character: 0 };
  assert.deepEqual(imports[0]?.additionalTextEdits, [{ range: { start, end: start }, newText: 'import "abla/m1"\n' }]);
  assert.deepEqual(await complete("ta", 3), []);
  const stale = await server.request("completionItem/resolve", imports[0]);
  assert.equal(stale.error, undefined);
  assert.equal((stale.result as CompletionItem).additionalTextEdits, undefined);
  assert.deepEqual((await complete("tak", 3)).map(item => item.label), ["takeOne"]);
  assert.deepEqual(await complete("cap", 1), []);
  assert.deepEqual(await complete("val tak", 3), []);
  for (const tail of ["obj.tak", "obj. /* gap */ tak", '"tak', '"""raw\n = tak', '"${call("tak', "// tak", "/* tak"]) {
    assert.deepEqual(await complete(tail, 1), [], tail);
  }
  assert.deepEqual((await trace(log)).filter(r => r.method === "query/importable").map(r => r.params.prefix), ["ta", "tak", "cap"]);
});

test("a syntax pass does not clear an unchanged error or offer a stale spelling repair", {
  skip: real === undefined, timeout: 30000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  await server.start(f.root, { path: real! });
  const doc = { uri: f.uri };
  const broken = f.text.replace("= target()", "= targe()");
  server.notify("textDocument/didOpen", { textDocument: { ...doc, languageId: "abla", version: 1, text: broken } });
  type Push = { uri: string; version: number; diagnostics: { range: unknown; data?: unknown }[] };
  const push = (m: Message) => m.method === "textDocument/publishDiagnostics" ? m.params as Push : undefined;
  const wait = (v: number, error: boolean) => server.wait(m => {
    const p = push(m);
    return p?.uri === f.uri && p.version === v && Boolean(p.diagnostics.length) === error;
  });
  const first = push(await wait(1, true))!;
  const diagnostic = first.diagnostics[0]!;
  assert.ok(diagnostic.data);
  const actions = () => server.request("textDocument/codeAction", {
    textDocument: doc, range: diagnostic.range, context: { diagnostics: [diagnostic], only: ["quickfix"] },
  });
  assert.ok(((await actions()).result as unknown[]).length > 0);
  const edit = (version: number, line: number, character: number, text: string) => {
    const at = { line, character };
    server.notify("textDocument/didChange", { textDocument: { ...doc, version },
      contentChanges: [{ range: { start: at, end: at }, text }] });
  };
  edit(2, 3, 0, "// notes");
  await wait(2, true);
  edit(3, 2, "fun main: int = targe".length, "t");
  await wait(3, false);
  assert.deepEqual((await actions()).result, [], "the client still holds the old fix");
  assert.ok(!server.messages.some(m => push(m)?.version === 2 && !push(m)?.diagnostics.length),
    "provisional empty diagnostics hid an unchanged error");
});

test("definition on an import opens the compiler's resolved module only", {
  skip: real === undefined, timeout: 30000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  const local = path.join(f.root, "greeting.ab");
  await fs.writeFile(local, 'fun greeting(): string = "hello"\n');
  await server.start(f.root, { path: real! });
  const text = 'import "abla/io"\nimport "./greeting.ab"\nfun main { println("abla/io") }\n';
  const textDocument = { uri: f.uri };
  server.notify("textDocument/didOpen", {textDocument: {...textDocument, languageId: "abla", version: 1, text}});
  const definition = async (line: number, character: number) => {
    const reply = await server.request("textDocument/definition", {textDocument, position: {line, character}});
    assert.equal(reply.error, undefined);
    return (reply.result as {uri: string}[]).map(item => item.uri);
  };
  assert.match((await definition(0, 9))[0] ?? "", /\/abla\/io\/entry\.ab$/);
  assert.deepEqual(await definition(1, 13), [pathToFileURL(local).href]);
  assert.deepEqual(await definition(2, 22), []);
  assert.deepEqual(await definition(0, 2), []);
});

test("quoted imports complete the current path segment, including in an incomplete graph", {
  skip: real === undefined, timeout: 30000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  await fs.writeFile(path.join(f.root, "greeting.ab"), "fun greeting(): string = \"hello\"\n");
  await server.start(f.root, { path: real! });
  const doc = { uri: f.uri };
  let version = 1;
  let line = 'import "abla/te"';
  const rest = '\nimport "abla/io"\nfun main { println("hello") }\n';
  server.notify("textDocument/didOpen", { textDocument: { ...doc, languageId: "abla", version, text: line + rest } });
  async function complete(next: string) {
    if (line !== next) {
      server.notify("textDocument/didChange", { textDocument: { ...doc, version: ++version },
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: line.length } }, text: next }] });
      line = next;
    }
    const position = { line: 0, character: line.length - Number(line.endsWith('"')) };
    const reply = await server.request("textDocument/completion", { textDocument: doc, position, context: { triggerKind: 1 } });
    assert.equal(reply.error, undefined);
    return reply.result as CompletionItem[];
  }
  const modules = await complete(line);
  assert.deepEqual(modules.find(item => item.label === "text")?.textEdit, {
    range: { start: { line: 0, character: 13 }, end: { line: 0, character: 15 } }, newText: "text",
  });
  assert.ok(!(await complete('import "abla/"')).some(item => item.label === "println"));
  for (const prefix of ['import "gree"', 'export import "./gree', 'import contract "gree"']) {
    assert.deepEqual((await complete(prefix)).map(item => item.label), ["greeting.ab"], prefix);
  }
  assert.ok((await complete('import "abla/te')).some(item => item.label === "text"));
  assert.deepEqual(await complete('// import "gree'), []);
  assert.deepEqual(await complete('import "../"'), []);
});

test("real graph LSP top-level import completes jsonParse once and respects a local shadow", {
  skip: !real && !process.env.ABLA_COMPILER ? "set ABLA_COMPILER or ABLA_COMPILER_GRAPH" : false, timeout: 60_000,
}, async context => {
  const f = await fixture();
  context.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const executable = real ?? process.env.ABLA_COMPILER!;
  const compiler = new CompilerClient({ executable });
  try {
    const info = await compiler.start({
      workspaceRoots: [f.root], clientName: "auto-import-test", clientVersion: "0", analysisMode: "graph-v2",
    });
    if (!info.capabilities.includes("analysis-importable-v1")) return context.skip("no importable query");
  } finally {
    await compiler.stop();
  }
  const original = '// 💡\nfun check(): bool = jsonPar("{}").succeeded\nfun main: int = 0\n';
  await fs.writeFile(f.file, original);
  const server = new Server();
  context.after(() => server.stop());
  await server.start(f.root, { path: executable });
  const complete = async (version: number, text: string) => {
    const textDocument = { uri: f.uri, version };
    if (version === 1) server.notify("textDocument/didOpen", { textDocument: { ...textDocument, languageId: "abla", text } });
    else server.notify("textDocument/didChange", { textDocument, contentChanges: [{ text }] });
    const position = new PositionMap(text).position(text.lastIndexOf("jsonPar") + 7);
    const reply = await server.request("textDocument/completion", { textDocument: { uri: f.uri }, position });
    assert.equal(reply.error, undefined);
    return (reply.result as CompletionItem[]).filter(item => item.label === "jsonParse");
  };
  const [item] = await complete(1, original);
  const start = { line: 1, character: 0 };
  assert.deepEqual(item?.additionalTextEdits, [{ range: { start, end: start }, newText: 'import "abla/json"\n' }]);
  const edit = item.additionalTextEdits[0]!;
  const at = new PositionMap(original).offset(edit.range.start);
  const fixed = original.slice(0, at) + edit.newText + original.slice(at).replace("jsonPar", item.label);
  for (const [i, text] of [fixed, 'fun check(jsonParse: int): int = jsonPar\nfun main: int = 0\n'].entries()) {
    const visible = await complete(i + 2, text);
    assert.equal(visible.length, 1);
    assert.equal(visible[0]?.additionalTextEdits, undefined);
  }
});

test("owned callers outside the entry graph are named or included in references and rename", {
  skip: real === undefined, timeout: 60000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop(); await fs.rm(f.root, { recursive: true }); });
  const text = "fun <T> total(item: T): T = item\n";
  const uri = pathToFileURL(path.join(f.root, "total.ab")).href;
  await fs.writeFile(new URL(uri), text);
  await fs.writeFile(f.file, 'export import "total.ab"\n');
  await fs.mkdir(path.join(f.root, "tests"));
  const file = path.join(f.root, "tests", "client.test.ab");
  const caller = 'import "../main.ab"\nfun main: int = total(1) + total(2)\n';
  await server.start(f.root, { path: real! });
  const open = (uri: string, text: string) => server.notify("textDocument/didOpen", {
    textDocument: { uri, text, languageId: "abla", version: 1 },
  });
  open(uri, text);
  const position = {line: 0, character: 9};
  const at = { textDocument: {uri}, position };
  const refs = () => server.request("textDocument/references", {...at, context: {includeDeclaration: false}});
  const rename = () => server.request("textDocument/rename", {...at, newName: "subtotal"});
  await fs.writeFile(file, caller.replaceAll("total", "totals"));
  assert.equal((await rename()).error, undefined);
  await fs.writeFile(file, caller);
  const testUri = pathToFileURL(file).href;
  const cancelled = rename();
  const id = server.id;
  setTimeout(() => server.notify("$/cancelRequest", {id}), 100);
  assert.equal((await cancelled).error?.code, -32800);
  const closed = await rename();
  assert.equal(closed.error, undefined);
  assert.equal((closed.result as {changes:Record<string, TextEdit[]>}).changes[testUri]?.length, 2);
  assert.deepEqual(((await refs()).result as {uri:string}[]).map(r=>r.uri), [testUri, testUri]);
  await fs.writeFile(file, "fun total(): int = 1\nfun main: int = total()\n");
  assert.equal((await rename()).error, undefined);
  await fs.writeFile(file, "fun main: int = total(\n");
  assert.match((await rename()).error?.message ?? "", /client\.test\.ab/);
  assert.equal((await refs()).error, undefined);
  await server.wait(m => m.method === "window/showMessageRequest" && JSON.stringify(m.params).includes("client.test.ab"));
  await fs.writeFile(file, caller);
  const extra = Array.from({length:5}, (_,i) => path.join(f.root, "tests", i + ".ab"));
  for (const other of extra) await fs.writeFile(other, caller);
  assert.match((await rename()).error?.message ?? "", /6 possible callers/);
  assert.equal((await refs()).error, undefined);
  for (const other of extra) await fs.unlink(other);
  open(testUri, caller);
  const found = await refs();
  assert.equal(found.error, undefined);
  assert.deepEqual((found.result as {uri:string}[]).map(r=>r.uri), [testUri, testUri]);
  const edit = await rename();
  assert.equal(edit.error, undefined);
  assert.equal((edit.result as {changes:Record<string, TextEdit[]>}).changes[testUri]?.length, 2);
});

test("rename runs both checks and cancels the other on either refusal", async () => {
  for (const fail of ["live", "closed"]) {
    const source = new CancellationTokenSource();
    const started: string[] = [];
    let cancelled = "";
    const check = validateRename(source.token, async token => {
      started.push("closed");
      if (fail === "closed") throw Error(fail);
      await new Promise<void>(resolve => token.onCancellationRequested(() => { cancelled = "closed"; resolve(); }));
    }, async signal => {
      started.push("live");
      if (fail === "live") throw Error(fail);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => { cancelled = "live"; resolve(); }));
    });
    assert.deepEqual(started, ["closed", "live"]);
    await assert.rejects(check, new RegExp(fail));
    assert.equal(cancelled, fail === "live" ? "closed" : "live");
    source.dispose();
  }
});

test("prepare checks the candidate count without creating a compiler", async t => {
  const f = await fixture();
  t.after(() => fs.rm(f.root, {recursive:true}));
  const symbol = {uri:f.uri, name:"target", topLevel:true, kind:"function" as const, id:"fn", detail:"",
    range:{start:0,end:6}, selectionRange:{start:0,end:6}};
  let launches = 0;
  const check = () => checkCallers([{symbol}], {revision:"1",documents:[]}, [f.root], [],
    () => { launches++; throw Error("unexpected worker"); }, undefined, true);
  assert.equal((await check()).problem, undefined);
  for (let i=0; i<5; i++) await fs.writeFile(path.join(f.root, i+".ab"), f.text);
  assert.match((await check()).problem ?? "", /6 possible callers.*5-file limit/);
  assert.equal(launches, 0);
});

test("closed callers join documentChanges when the primary edit uses them", () => {
  const primary = { textDocument:{uri:"file:///main.ab",version:1}, edits:[] };
  const uri = "file:///test.ab";
  const edits = [{range:new PositionMap("total").range({start:0,end:5}),newText:"subtotal"}];
  assert.deepEqual(mergeCallerEdits({documentChanges:[primary]}, {[uri]:edits}),
    {documentChanges:[primary, {textDocument:{uri,version:null}, edits}]});
});

test('real graph LSP keeps navigation, diagnostics and rename coverage in an open layout test', {
 skip: real === undefined ? 'set ABLA_COMPILER_GRAPH' : false, timeout: 120000,
}, async context => {
 const f = await fixture();
 const layout = 'fun measure(): int = 1\n';
 const paint = '// café 😀\nclass Hit(val kind: string)\n';
 const unit = [
   'import "./layout.ab"', 'import "./paint.ab"', 'fun main: int {',
   '    var count = measure()', '    count = count + 1',
   '    if (Hit("press").kind == "press") count else 0', '}', '',
 ].join('\n');
 const app = 'import "./layout.ab"\nfun main: int = measure()\n';
 const files = { 'main.ab': app, 'layout.ab': layout, 'paint.ab': paint, 'layout-test.ab': unit };
 const manifest = path.join(f.root, 'abla.toml');
 const select = (name: keyof typeof files) => fs.writeFile(manifest, 'name = "lsp-test"\nentry = "' + name + '"\n');
 await select('layout-test.ab');
 await Promise.all(Object.entries(files).map(([name, text]) => fs.writeFile(path.join(f.root, name), text)));
 const uri = (name: string) => pathToFileURL(path.join(f.root, name)).href;
 const server = new Server();
 context.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true, force: true }); });
 await server.start(f.root, { path: real ?? 'ablac' });
 const open = (name: keyof typeof files) => server.notify('textDocument/didOpen', {
   textDocument: { uri: uri(name), text: files[name], version: 1, languageId: 'abla' },
 });
 const position = (name: keyof typeof files, marker: string) => ({
   textDocument: { uri: uri(name) }, position: new PositionMap(files[name]).position(files[name].indexOf(marker) + 1),
 });
 type Diagnostic = { code?: string; message: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
 const diagnostics = (message: Message) => message.method === 'textDocument/publishDiagnostics' &&
   (message.params as { uri: string }).uri === uri('layout-test.ab')
   ? (message.params as { diagnostics: Diagnostic[] }).diagnostics : undefined;

 open('layout-test.ab');
 await server.request('textDocument/hover', position('layout-test.ab', 'measure()'));
 await server.wait(message => diagnostics(message)?.some(d => d.code === 'W_COMPOUND_ASSIGNMENT') === true);
 await select('main.ab');
 server.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uri('abla.toml'), type: 2 }] });
 open('main.ab');
 await server.request('textDocument/hover', position('main.ab', 'measure'));
 const point = position('layout-test.ab', 'kind');
 const definition = await server.request('textDocument/definition', point);
 assert.equal(definition.error, undefined);
 assert.deepEqual(definition.result, [{ uri: uri('paint.ab'), range: { start: { line: 1, character: 14 }, end: { line: 1, character: 18 } } }]);
 const hover = await server.request('textDocument/hover', point);
 assert.match(JSON.stringify(hover.result), /kind/);
 const where = await server.request('textDocument/references', { ...point, context: { includeDeclaration: true } });
 assert.equal(where.error, undefined);
 assert.match(JSON.stringify(where.result), /paint\.ab/);
 const afterSwitch = server.messages.map(diagnostics).filter(d => d !== undefined).at(-1);
 assert.ok(afterSwitch?.some(d => d.code === 'W_COMPOUND_ASSIGNMENT'), JSON.stringify(afterSwitch));

 const target = position('layout.ab', 'measure');
 const refs = await server.request('textDocument/references', { ...target, context: { includeDeclaration: true } });
 assert.equal(refs.error, undefined);
 if (!JSON.stringify(refs.result).includes('layout-test.ab')) {
   await server.wait(m => (m.method === 'window/showMessage' || m.method === 'window/showMessageRequest') &&
     JSON.stringify(m.params).includes('Partial references'));
 }
 const rename = await server.request('textDocument/rename', { ...target, newName: 'measureWidth' });
 assert.equal(rename.error, undefined, JSON.stringify(rename.error));
 const edits = rename.result as { changes?: Record<string, unknown[]> };
 assert.equal(edits.changes?.[uri('layout-test.ab')]?.length, 1, JSON.stringify(rename.result));
});

test("missing destination text keeps known references and prevents a partial rename", async t => {
  const f = await fixture();
  const server = new Server([path.resolve("test/fixtures/fake-graph-ablac.mjs"), "missing-source"]);
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  await server.start(f.root, { path: process.execPath });
  server.notify("textDocument/didOpen", { textDocument: { uri: f.uri, languageId: "abla", version: 1, text: f.text } });
  const point = { textDocument: { uri: f.uri }, position: { line: 1, character: 5 } };
  const refs = await server.request("textDocument/references", { ...point, context: { includeDeclaration: true } });
  assert.equal(refs.error, undefined);
  assert.equal((refs.result as unknown[]).length, 2);
  await server.wait(m => m.method?.startsWith("window/showMessage") === true && JSON.stringify(m.params).includes("missing.ab"));
  const rename = await server.request("textDocument/rename", { ...point, newName: "another" });
  assert.equal(rename.result, undefined);
  assert.match(rename.error?.message ?? "", /missing\.ab/);
});

test("named argument order and loop variable completion during incremental typing", {
  skip: real === undefined, timeout: 60000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  const lines = [
    "class Box<T>(val item: T) { fun wrap(by: T): Box<T> = this }",
    "fun area(width: int, height: int, scale: int = 1): int = width * height * scale",
    "fun main: int {", "    val xs = [Box(1)]", "    for (bx in xs) {", "        val k = 1", "    }", "    0", "}",
  ];
  const text = lines.join("\n") + "\n";
  await fs.writeFile(f.file, text);
  await server.start(f.root, { path: real! });
  const doc = { uri: f.uri };
  server.notify("textDocument/didOpen", { textDocument: { ...doc, version: 1, languageId: "abla", text } });
  await server.request("textDocument/hover", { textDocument: doc, position: { line: 1, character: 5 } });
  let version = 1;
  async function complete(line: number, value: string) {
    const start = { line, character: 0 };
    const position = { line, character: value.length };
    server.notify("textDocument/didChange", { textDocument: { ...doc, version: ++version },
      contentChanges: [{ range: { start, end: { line, character: lines[line]!.length } }, text: value }] });
    lines[line] = value;
    const reply = await server.request("textDocument/completion", { textDocument: doc, position, context: { triggerKind: 1 } });
    assert.equal(reply.error, undefined);
    return reply.result as CompletionItem[];
  }
  const loop = await complete(5, "        bx.");
  assert.match(loop.find(item => item.label === "wrap")?.detail ?? "", /wrap\(by: int\): Box<int>/);
  await complete(5, "        val k = 1");
  for (const [prefix, expected] of [
    ["", ["width", "height", "scale"]], ["1, ", ["height", "scale"]], ["1, height = 2, ", ["scale"]],
    ["scale = 2, ", ["width", "height"]], ["1, sc", ["scale"]], ["width = ", []], ["1 + ", []],
  ] as const) {
    const list = await complete(7, "    area(" + prefix);
    const named = list.filter(i => i.label.endsWith(" =")).sort((a,b) => a.sortText!.localeCompare(b.sortText!));
    assert.deepEqual(named.map(i => i.textEdit?.newText), expected.map(name => name + " = "), prefix);
    for (const item of list.filter(i => i.additionalTextEdits)) {
      assert.ok(named.every(n => n.sortText! < item.sortText!));
    }
  }
});

test("completion respects resolved exports, privacy and written receiver bounds", {
  skip: real === undefined, timeout:60000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async()=>{ await server.stop(); await fs.rm(f.root,{recursive:true}); });
  await fs.writeFile(path.join(f.root,"api.ab"), 'export import "index.ab"\nimport "internal.ab"\nprivate fun discount(): int = 0\n');
  await fs.writeFile(path.join(f.root,"internal.ab"), "fun secret(): int = 0\n");
  await fs.writeFile(path.join(f.root,"index.ab"), 'export import "types.ab"\n');
  await fs.writeFile(path.join(f.root,"types.ab"),
    "interface Ticket { fun cents(): int }\nclass Single(val cost: int): Ticket { fun cents(): int = this.cost }\nprivate fun rebate(): int = 0\n");
  const text = 'import "api.ab"\nfun <T: Ticket> read(x: T): int = x.cents()\n' +
    'fun <U: Ticket> total(xs: array<U>): int {\n    var sum = 0\n    for (item in xs) sum += item.cents()\n    return sum\n}\n' +
    'fun main: int = read(Single(42))\n';
  await fs.writeFile(f.file,text);
  await server.start(f.root,{path:real!});
  server.notify("textDocument/didOpen",{textDocument:{uri:f.uri,version:1,languageId:"abla",text}});
  const complete = async (marker:string, offset:number) => {
    const reply = await server.request("textDocument/completion",{textDocument:{uri:f.uri},
      position:new PositionMap(text).position(text.indexOf(marker)+offset)});
    assert.equal(reply.error,undefined);
    return reply.result as CompletionItem[];
  };
  const labels = (await complete("Single",0)).map(i=>i.label);
  assert.ok(labels.includes("Single"));
  for (const hidden of ["discount","secret","rebate"]) assert.ok(!labels.includes(hidden),hidden);
  assert.deepEqual((await complete("Single",3)).filter(i=>i.label==="Single").map(i=>i.additionalTextEdits),[undefined]);
  for (const receiver of ["x.","item."]) assert.deepEqual((await complete(receiver,receiver.length)).map(i=>i.label),["cents"]);
});

test("builtin extension completions use the compiler prelude without an import", {
  skip: real === undefined, timeout:60000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async()=>{ await server.stop(); await fs.rm(f.root,{recursive:true}); });
  const text = 'fun main: int {\n    val s = "hello"\n    val xs = [1, 2]\n    val m: Map<string, int> = Map()\n' +
    '    val a = "hello".trim()\n    val b = s.trim()\n    xs.removeLast()\n    return m.getOrDefault("a", 0)\n}\n';
  await fs.writeFile(f.file,text);
  await server.start(f.root,{path:real!});
  server.notify("textDocument/didOpen",{textDocument:{uri:f.uri,version:1,languageId:"abla",text}});
  for (const [prefix,name] of [["s.","trim"],["xs.","removeLast"],['"hello".',"trim"],["m.","getOrDefault"]] as const) {
    const reply = await server.request("textDocument/completion",{textDocument:{uri:f.uri},
      position:new PositionMap(text).position(text.indexOf(prefix+name)+prefix.length)});
    assert.equal(reply.error,undefined);
    assert.deepEqual((reply.result as CompletionItem[]).filter(i=>i.label===name).map(i=>i.additionalTextEdits),[undefined],prefix);
  }
});

for (const mode of ["graph", "graph2"]) test("manifest issues use byte offsets and clear on " + mode, async t => {
  const f = await fixture();
  const log = path.join(f.root, "trace");
  const file = path.join(f.root, "abla.toml");
  const uri = pathToFileURL(file).href;
  const before = "# café 🍋\r\n";
  const line = 'entry = "🍎';
  const range = { start: Buffer.byteLength(before), end: Buffer.byteLength(before + line) };
  await fs.writeFile(file, before + line);
  const issues = [
    { code: "E_PACKAGE_MANIFEST", message: "missing quote", uri, range },
    { code: "E_PACKAGE_LOCK_MISSING", message: "run ablac package update", uri, range: { start: 0, end: 0 } },
    { code: "E_ANALYSIS_SCOPE", message: "old scope issue" },
  ];
  const server = new Server([path.resolve("test/fixtures/fake-graph-ablac.mjs"), mode, log],
    { ABLA_FAKE_ISSUES: JSON.stringify(issues) });
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  await server.start(f.root, { path: process.execPath });
  const doc = { uri: f.uri };
  const publish = async (send: () => void) => {
    const n = server.messages.length;
    send();
    const m = await server.wait(m => server.messages.indexOf(m) >= n && m.method === "textDocument/publishDiagnostics" &&
      (m.params as { uri: string }).uri === uri);
    return (m.params as { diagnostics: import("vscode-languageserver/node").Diagnostic[] }).diagnostics;
  };
  const text = f.text + "// manifestIssue";
  const first = await publish(() => server.notify("textDocument/didOpen", {
    textDocument: { ...doc, version: 1, languageId: "abla", text },
  }));
  assert.deepEqual(first.map(d => d.code), ["E_PACKAGE_MANIFEST", "E_PACKAGE_LOCK_MISSING"]);
  assert.deepEqual(first[0]!.range, { start: { line: 1, character: 0 }, end: { line: 1, character: line.length } });
  assert.equal(first[1]!.message, "run ablac package update");
  const dirty = (dirty: boolean) => publish(() => server.notify("abla/manifestDirty", { uri, dirty }));
  assert.equal((await dirty(true))[0]!.range.start.line, 0);
  assert.equal((await dirty(false))[0]!.range.start.line, 1);
  await fs.writeFile(file, "short");
  const stale = await publish(() => server.notify("workspace/didChangeWatchedFiles", { changes: [{ uri, type: 2 }] }));
  assert.deepEqual(stale[0]!.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } });
  const cleared = await publish(() => server.notify("textDocument/didChange", {
    textDocument: { ...doc, version: 2 }, contentChanges: [{ text: f.text }],
  }));
  assert.deepEqual(cleared, []);
  const requests = await trace(log);
  assert.equal(requests.some(r => r.method === "analyze" && r.params.since !== undefined), mode === "graph2");
  assert.ok(!requests.some(r => r.method.startsWith("document/") && r.params.uri === uri));
});

test("package alias completion follows resolved provider edges and exports", {
  skip: real === undefined, timeout: 60000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop(); await fs.rm(f.root, { recursive: true }); });
  const rev = "1".repeat(40);
  const digest = "2".repeat(40);
  const dir = path.join(f.root, "vendor/meter");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(f.root, "abla.lock"),
    `version = 2\n[[package]]\nname = "meter"\nprovider = "git"\nidentity = "git:/nowhere"\nsource = "/nowhere"\nselector-kind = "branch"\nselector = "main"\nrevision = "${rev}"\ndigest = "${digest}"\nentry = "api.ab"\n`);
  await fs.writeFile(path.join(dir, ".abla-revision"), rev);
  await fs.writeFile(path.join(dir, ".abla-digest"), digest);
  await fs.writeFile(path.join(dir, "api.ab"), 'export import "ops.ab"\nimport "hidden.ab"\n');
  await fs.writeFile(path.join(dir, "ops.ab"), 'class Step(val n: int)\nfun ticks(): int = 1\nprivate fun internal(): int = 0\n');
  await fs.writeFile(path.join(dir, "hidden.ab"), 'fun unseen(): int = 0\n');
  const text = 'import gitImportSource("meter", "/nowhere", "branch", "main") as m\nfun main: int = m.ticks()\n';
  await fs.writeFile(f.file, text);
  await server.start(f.root, { path: real! });
  server.notify("textDocument/didOpen", { textDocument: { uri: f.uri, version: 1, languageId: "abla", text } });
  const reply = await server.request("textDocument/completion", { textDocument: { uri: f.uri },
    position: new PositionMap(text).position(text.indexOf("m.ticks") + 2) });
  assert.equal(reply.error, undefined);
  assert.deepEqual((reply.result as CompletionItem[]).map(item => item.label).sort(), ["Step", "ticks"]);
});

for (const mode of ["slow", "superseded", "die", "fail", "cancel", "stall"]) {
  test("pending diagnostics with a fake compiler: " + mode, {timeout:20_000}, async t => {
    const f = await fixture();
    const log = path.join(f.root, "trace");
    // Shorten the stall timer only in the test server. Log expiry to distinguish
    // a real fallback from a late clear after a failed or cancelled request.
    const preload = `
      const timer = globalThis.setTimeout;
      globalThis.setTimeout = (fn, delay, ...args) => delay === 5000
        ? timer(() => { process.stderr.write("stall cap fired\\n"); fn(...args); }, 1200)
        : timer(fn, delay, ...args);
    `;
    const server = new Server([path.resolve("test/fixtures/fake-graph-ablac.mjs"), "diagnostic-delay", log],
      mode === "slow" || mode === "superseded" ? {} :
        {NODE_OPTIONS:"--import=data:text/javascript," + encodeURIComponent(preload)});
    t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, {recursive:true, force:true}); });
    await server.start(f.root, {path:process.execPath});
    const {uri} = f;
    type Push = {uri:string; version:number; diagnostics:{message:string}[]};
    const publication = (m:Message) => m.method === "textDocument/publishDiagnostics" ? m.params as Push : undefined;
    const wait = (v:number, error:boolean) => server.wait(m => {
      const p = publication(m);
      return p?.uri === uri && p.version === v && (error ? p.diagnostics[0]?.message === "version " + v : !p.diagnostics.length);
    });
    server.notify("textDocument/didOpen", {textDocument:{uri,languageId:"abla",version:1,text:f.text}});
    await wait(1,true);
    const edit = (version:number, previous:string, next:string) => server.notify("textDocument/didChange", {
      textDocument:{uri,version}, contentChanges:[{range:{start:{line:3,character:0},end:{line:3,character:previous.length}},text:next}],
    });
    edit(2, "", mode === "superseded" ? "// slow" : "// " + mode);
    if (mode === "slow" || mode === "superseded") {
      if (mode === "superseded") {
        // Wait until the old request is actually in flight.
        await server.wait(m => m.method === "window/logMessage" &&
          (m.params as {message:string}).message.includes("delaying version 2"));
        edit(3, "// slow", "// next");
        await wait(3,true);
      } else {
        await wait(2,true);
        edit(3, "// slow", "// fixed");
        await wait(3,false);
      }
      assert(!server.messages.map(publication).some(p => p?.uri === uri && p.version === 2 &&
          (mode === "superseded" || !p.diagnostics.length)));
    } else {
      await wait(2,false);
      assert.equal(server.stderr.includes("stall cap fired"), mode === "stall");
    }
  });
}

test("outside callers follow a transitive import through an unsaved overlay", {skip: !real, timeout: 60000}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, {recursive:true, force:true}); });
  const source = "fun answer(): int = 1\n";
  const middle = 'export import "dep.ab"\n';
  const caller = 'import "middle.ab"\nfun main: int = answer()\n';
  const uri = (name: string) => pathToFileURL(path.join(f.root, name)).href;
  const callers = ["a.ab","b.ab"];
  for (const [file, text] of Object.entries({
    "dep.ab":source, "old.ab":source, "middle.ab":'export import "old.ab"\n',
    "a.ab":caller, "b.ab":caller.replace("answer()", "answer() + 1"),
  })) await fs.writeFile(path.join(f.root,file), text);
  const open = async (target: Server, dependency: string) => {
    await target.start(f.root,{path:real!});
    for (const file of [...callers,"middle.ab","dep.ab"]) {
      const text = file === "middle.ab" ? middle : file === "dep.ab" ? dependency : await fs.readFile(path.join(f.root,file),"utf8");
      target.notify("textDocument/didOpen", {textDocument:{uri:uri(file),text,version:1,languageId:"abla"}});
    }
  };
  const diagnostics = (m:Message,file:string) => {
    if (m.method !== "textDocument/publishDiagnostics") return;
    const p = m.params as {uri:string,diagnostics:{severity:number,message:string}[]};
    return p.uri === uri(file) ? p.diagnostics : undefined;
  };
  const answers = (target: Server, broken:boolean) => Promise.all(callers.map(async file => {
    const message = await target.wait(m => diagnostics(m,file)?.some(d => d.severity === 1) === broken);
    return diagnostics(message,file);
  }));
  await open(server,source);
  await server.request("textDocument/documentSymbol", {textDocument:{uri:uri("dep.ab")}});
  const bad = source.replace("answer", "missing");
  const change = (version:number,text:string) => server.notify("textDocument/didChange",
    {textDocument:{uri:uri("dep.ab"), version}, contentChanges:[{text}]});
  server.messages.length = 0;
  change(2,bad);
  const broken = await answers(server,true);
  for (const file of callers) assert.ok(!server.messages.some(m => diagnostics(m,file)?.length === 0));
  const fresh = new Server();
  try {
    await open(fresh,bad);
    assert.deepEqual(broken,await answers(fresh,true));
  } finally { await fresh.stop(); }
  server.messages.length = 0;
  change(3,source);
  assert.deepEqual(await answers(server,false),[[],[]]);
});


// A file URL that is absolute on this system: Windows needs the drive.
const rootUri = (name: string) => pathToFileURL(path.resolve(path.sep, name)).href;

test("outside callers discard a late answer, retain unknowns and invalidate only reachable edges", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const root = {uri:rootUri("a.ab"), text:'import "b.ab"', version:1, symbols:[], diagnostics:[], occurrences:[],
    imports:[{uri:rootUri("b.ab"), source:"b.ab", alias:""}]};
  const overlays = new Map([[compilerUriKey(root.uri), root]]);
  const snapshot: CompilerWorkspaceSnapshot = {analysisMode:"graph-v2", revision:"a", complete:true,
    documents:[{...root, syntaxOnly:true}]};
  const fresh = {...snapshot,documents:[root]};
  let starts = 0;
  let release!: (s: CompilerWorkspaceSnapshot) => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let published = 0;
  const checks = new OutsideChecks(() => ({
    async start() { return {compilerVersion:"test",protocolVersion:1,capabilities:[]}; },
    async open() {}, terminate() {},
    async analyze() {
      starts++;
      if (starts === 1) return new Promise<CompilerWorkspaceSnapshot>(r => {release = r; entered();});
      return {...fresh,complete:starts !== 2};
    },
  }), {workspaceRoots:[],clientName:"test",clientVersion:"1"}, () => published++, assert.fail);
  const refresh = async () => {
    checks.schedule(snapshot, overlays);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  checks.schedule(snapshot,overlays);
  t.mock.timers.tick(999);
  assert.equal(starts,0);
  t.mock.timers.tick(1);
  await waiting;
  checks.invalidate(rootUri("b.ab"));
  release(fresh);
  await refresh();
  assert.equal(published,0);
  await refresh();
  checks.invalidate(rootUri("other.ab"));
  await refresh();
  assert.equal(published,1);
  checks.invalidate(rootUri("b.ab"));
  await refresh();
  assert.equal(published,2);
});

test("outside callers run newest first, one per quiet period, and stop on edit", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const files = [1,2,3,4,5].map(i => ({uri:rootUri(i+".ab"),text:'import "b.ab"',version:1,
    symbols:[], diagnostics:[], occurrences:[], syntaxOnly:true}));
  const order: string[] = [];
  const checks = new OutsideChecks(() => ({
    async start() { return {compilerVersion:"test",protocolVersion:1,capabilities:[]}; },
    async open() {}, terminate() {},
    async analyze(params) {
      order.push(params!.roots![0]!);
      return {revision:"a",documents:[],complete:false};
    },
  }), {workspaceRoots:[],clientName:"test",clientVersion:"1"}, () => assert.fail(), assert.fail);
  checks.schedule({revision:"a",analysisMode:"graph-v2",documents:files},
    new Map(files.map(file => [compilerUriKey(file.uri),file])));
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order,[fileURLToPath(rootUri("5.ab"))]);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order,[fileURLToPath(rootUri("5.ab")),fileURLToPath(rootUri("4.ab"))]);
  checks.invalidate();
  t.mock.timers.tick(2000);
  assert.equal(order.length,2);
});

test("enum patterns rank unused cases first and exclude factories only in arms", {skip: !real}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop(); await fs.rm(f.root,{recursive:true,force:true}); });
  const text = 'enum Mode { Small, Large }\nfun show(m: Mode): string = when (m) {\n    Mode.Small -> "small"\n    Mode. -> "large"\n}\nfun main { val x = Mode. }\n';
  await fs.writeFile(f.file,text);
  await server.start(f.root,{path:real!});
  const textDocument = {uri:f.uri};
  server.notify("textDocument/didOpen", {textDocument:{...textDocument,text,version:1,languageId:"abla"}});
  const complete = async (offset:number) => (await server.request("textDocument/completion",
    {textDocument,position:new PositionMap(text).position(offset)})).result as CompletionItem[];
  const items = await complete(text.indexOf("Mode. ->")+5);
  assert.deepEqual(items.map(item=>item.label),["Large","Small"]);
  assert.ok(items[0]!.sortText! < items[1]!.sortText!);
  assert.ok((await complete(text.lastIndexOf("Mode.")+5)).some(item=>item.label==="fromValue"));
});

test("an edit cancels the real outside compiler and its Linux worker", {
  skip: !real || process.platform !== "linux", timeout: 30000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root,{recursive:true,force:true}); });
  const children = async (pid: number) => {
    const list = await fs.readFile("/proc/"+pid+"/task/"+pid+"/children","utf8").catch(() => "");
    return list.trim().split(/\s+/).filter(Boolean).map(Number);
  };
  const entry = server.child.pid!;
  await server.start(f.root,{path:real!});
  const [primary] = await children(entry);
  assert.ok(primary);
  const dependency = pathToFileURL(path.join(f.root,"dep.ab")).href;
  for (const [file,text] of [["caller.ab",'import "dep.ab"\nfun main: int = value()\n'],["dep.ab","fun value(): int = 0\n"]] as const) {
    await fs.writeFile(path.join(f.root,file), text);
    server.notify("textDocument/didOpen", {textDocument:{uri:pathToFileURL(path.join(f.root,file)).href,text,version:1,languageId:"abla"}});
  }
  const until = Date.now()+15000;
  while (Date.now()<until) {
    const side = (await children(entry)).find(pid => pid !== primary);
    const worker = side && (await children(side))[0];
    if (!side || !worker) { await new Promise(resolve => setTimeout(resolve,10)); continue; }
    // Wait until the worker has initialized, then interrupt the first analysis.
    const stat = await fs.readFile("/proc/"+worker+"/stat","utf8").catch(() => "");
    if (Number(stat.split(" ")[13] ?? 0)<3) { await new Promise(resolve => setTimeout(resolve,5)); continue; }
    server.notify("textDocument/didChange",{textDocument:{uri:dependency,version:2},contentChanges:[{text:"fun value(): int = 1\n"}]});
    for (let i=0;i<30;i++) {
      await new Promise(resolve => setTimeout(resolve,20));
      const listing = spawnSync("ps",["-p",side+","+worker,"-o","pid=,ppid=,stat=,comm="],{encoding:"utf8"});
      if (listing.status===1 && !listing.stdout.trim()) {
        assert.ok((await children(entry)).includes(primary));
        return;
      }
    }
    assert.fail("outside compiler still listed after edit: "+side+", "+worker);
  }
  assert.fail("outside compiler was never observed");
});

test("the next root waits for worker close and another idle second", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  let closed!: () => void;
  const closing = new Promise<void>(resolve => { closed = resolve; });
  let started = 0;
  const checks = new OutsideChecks(() => ({
    async start() { started++; return {compilerVersion:"test",protocolVersion:1,capabilities:[]}; },
    async open() {}, terminate() { return closing; },
    async analyze() { return {revision:"r",documents:[],complete:false}; },
  }), {workspaceRoots:[],clientName:"test",clientVersion:"1"}, () => assert.fail(), assert.fail);
  const files = [1,2].map(i => ({uri:rootUri(i+".ab"),text:'import "b.ab"',version:1,
    symbols:[], diagnostics:[], occurrences:[], syntaxOnly:true}));
  checks.schedule({revision:"r",analysisMode:"graph-v2",documents:files},
    new Map(files.map(file => [compilerUriKey(file.uri),file])));
  const advance = async (ms:number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  await advance(1000);
  await advance(5000);
  assert.equal(started,1);
  closed();
  await advance(0);
  await advance(999);
  assert.equal(started,1);
  await advance(1);
  assert.equal(started,2);
});

test("method signature and argument labels inside a string interpolation", {
  skip: real === undefined, timeout: 60000,
}, async t => {
  const f = await fixture();
  const server = new Server();
  t.after(async () => { await server.stop().catch(() => undefined); await fs.rm(f.root, { recursive: true }); });
  const text = 'class Grid { fun dark(x: int = 0, y: int = 0): bool = x == y }\n' +
    'fun main: int {\n    val r = Grid()\n    val cell = "${r.dark()}"\n    cell.size\n}\n';
  await fs.writeFile(f.file, text);
  await server.start(f.root, { path: real! });
  const textDocument = { uri: f.uri };
  server.notify("textDocument/didOpen", { textDocument: { ...textDocument, version: 1, languageId: "abla", text } });
  const position = new PositionMap(text).position(text.indexOf("r.dark(") + "r.dark(".length);
  const params = { textDocument, position };
  const help = await server.request("textDocument/signatureHelp", params);
  assert.match((help.result as SignatureHelp | null)?.signatures[0]?.label ?? "", /dark\(x: int.*y: int/);
  const items = (await server.request("textDocument/completion", params)).result as CompletionItem[];
  for (const label of ["x =", "y ="]) {
    assert.deepEqual(items.find(i => i.label === label)?.textEdit, { range: { start: position, end: position }, newText: label + " " });
  }
});
