import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const mode=process.argv[2] ?? 'graph'; const trace=process.argv[3];
let saves = 0;
const documents=new Map(); let revision=0; let graph=false; let stable=false; const generations=new Map();
const write=(id,result)=>process.stdout.write(JSON.stringify({schema:1,id,result})+'\n');
const error=(id,code,message)=>process.stdout.write(JSON.stringify({schema:1,id,error:{code,message}})+'\n');
const bytes=(text,at)=>Buffer.byteLength(text.slice(0,at),'utf8');
function document(value) {
 const matches=[...value.text.matchAll(/\btarget\b/g)];const at=matches[0]?.index??-1;
 const id=value.uri+'#target';
 const symbol=at<0?undefined:{id,name:'target',kind:'function',uri:value.uri,range:{start:0,end:Buffer.byteLength(value.text)},selectionRange:{start:bytes(value.text,at),end:bytes(value.text,at+6)},detail:'fun int',topLevel:true,documentation:'The answer to everything.'};
 return {...value,symbols:symbol?[symbol]:[],occurrences:matches.map(m=>({name:'target',range:{start:bytes(value.text,m.index),end:bytes(value.text,m.index+6)},declarationId:id,type:'i64'})),diagnostics:[]};
}
createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);if(trace)appendFileSync(trace,JSON.stringify({...request,pid:process.pid})+'\n');
 const {id,method,params}=request;if(method==='cancel')return;
 if(method==='initialize') {
  if(params.analysisMode && mode==='reject'){error(id,'unsupported_analysis_mode','old compiler');return;}
  if(params.analysisMode && mode==='broken'){error(id,'internal_error','startup failure stays visible');return;}
  // 'graph2' has graph-v2 (stable ids, since); the others know graph-v1 only and refuse a mode they do not know, as the compiler does.
  if(params.analysisMode==='graph-v2' && mode!=='graph2' && mode!=='ignore'){error(id,'unsupported_analysis_mode','this compiler has graph-v1 only');return;}
  stable=params.analysisMode==='graph-v2' && mode==='graph2';
  graph=(params.analysisMode==='graph-v1'||stable) && mode!=='ignore';
  write(id,{compilerVersion:'test',protocolVersion:1,capabilities:graph?['module-graph-analysis-v1','no-eval-ct','analysis-fields-v1',...(mode==='ownership' && params.ownershipOnSave ? ['analysis-ownership-v1'] : []),...(stable?['stable-declaration-ids-v1','analysis-since-v1']:[]),...(mode==='graph-no-queries'?[]:['analysis-queries-v1']),...(mode==='hierarchy'?['analysis-hierarchy-v1']:[]),...(mode==='missing-source'?['analysis-document-v1']:[]),...(mode==='imports'?['analysis-importable-v1']:[]),...(mode==='members'?['analysis-members-v1']:[])]:['declarations']});return;
 }
 if(method==='document/open'||method==='document/change'){documents.set(params.uri,{uri:params.uri,version:params.version,text:params.text});revision++;write(id,null);return;}
 if(method==='document/close'){documents.delete(params.uri);revision++;write(id,null);return;}
 const docs=[...documents.values()].map(document);
 const pending=docs.flatMap(d=>{const at=d.text.indexOf('#');return at<0?[]:[{code:'E_ANALYSIS_CT_REQUIRED',uri:d.uri,range:{start:bytes(d.text,at),end:bytes(d.text,at+3)},message:'compile-time evaluation was not performed'}];});
 if(method==='analyze') {
  if (mode === 'diagnostic-delay' && docs.length) {
    const doc = docs[0];
    const fail = doc.text.split('\n').at(-1);
    if (fail === '// die') process.exit(1);
    if (fail === '// stall') return;
    if (fail === '// cancel') return error(id, 'cancelled', 'no replacement');
    if (fail === '// fail') return error(id, 'internal_error', 'analysis failed');
    if (fail !== '// fixed') doc.diagnostics.push({code:'E_SEMANTIC',message:'version '+doc.version,range:{start:0,end:1}});
    const result = {revision:String(revision), documents:docs, analysisMode:'graph-v1', complete:true};
    if (fail === '// slow') {
      process.stderr.write('delaying version ' + doc.version + '\n');
      return setTimeout(() => write(id,result), 1000);
    }
    return write(id,result);
  }
  const fields=graph?params.fields:undefined;
  const values=fields===undefined?docs:docs.map(d=>Object.fromEntries(Object.entries(d).filter(([k])=>['uri','version','text',...fields].includes(k))));
  // The graph fingerprints the document before projecting the requested fields.
  const current=new Map(docs.map(d=>[d.uri,JSON.stringify(d)]));
  let delta={};let shown=values;
  if(stable&&params.since!==undefined){
   const previous=generations.get(params.since);
   if(previous===undefined)delta={since:params.since,full:true};
   else{shown=values.filter(d=>previous.get(d.uri)!==current.get(d.uri));delta={since:params.since,full:false,unchanged:values.filter(d=>previous.get(d.uri)===current.get(d.uri)).map(d=>d.uri),removed:[...previous.keys()].filter(uri=>!current.has(uri))};}
  }
  if(stable)generations.set(String(revision),current);
  const issues = process.env.ABLA_FAKE_ISSUES && docs.some(d => d.text.includes('manifestIssue'))
    ? JSON.parse(process.env.ABLA_FAKE_ISSUES) : undefined;
  write(id,{revision:String(revision),documents:shown,issues,...(graph?{analysisMode:stable?'graph-v2':'graph-v1',complete:pending.length===0,pending,entry:'main.ab',...(fields===undefined?{}:{fields}),...delta}:{})});return;
 }
 if(method==='query/ownership' && mode==='ownership'){
  const token={...params,phase:'ownership'};
  if(++saves===2) write(id,{...token,checked:false,message:'ownership not checked yet'});
  else write(id,{...token,checked:true,diagnostics:[{code:'E_OWNERSHIP',message:'moved',range:{start:0,end:1}}]});
  return;
 }
 if(method.startsWith('query/')) {
  if(!graph||mode==='graph-no-queries'){error(id,'method_not_found','unsupported query');return;}
  if(params.revision!==String(revision)){error(id,'stale_revision','stale');return;}
  const doc=docs.find(d=>d.uri===params.uri);const occurrence=doc?.occurrences.find(o=>o.range.start<=params.offset&&params.offset<o.range.end);const symbol=occurrence?doc.symbols[0]:null;
  if(method==='query/importable' && mode==='imports'){
   const names=params.prefix==='cap'?Array.from({length:60},(_,i)=>'cap'+i):['target','takeOne','takeTwo','takeTwo'];
   const items=names.map((name,i)=>({name,kind:'function',module:'abla/m'+i,signature:'fun '+name+'()',
     import:{offset:bytes(doc.text,doc.text.indexOf('fun')),newText:'import "abla/m'+i+'"\n'}}));
   write(id,{items});return;
  }
  if(method==='query/members' && mode==='members'){
   const at=doc?.text.indexOf('box.m') ?? -1;
   if(at<0 || params.offset!==bytes(doc.text,at+5)){write(id,null);return;}
   const name=doc.version===2?'memberAfterEdit':'memberBeforeEdit';
   write(id,{receiver:{type:"Box",owner:"Box"},items:[
    {name,kind:"property",signature:`val ${name}: int`,module:doc.uri,imported:true,own:true},
    {name:"mark",kind:"function",signature:"fun mark(): int",module:doc.uri,imported:true,own:true,inheritedFrom:"Marked"},
    ...["abla/a", "abla/b"].map(module=>({name:"many",kind:"function",signature:"fun many()",module,imported:false,import:{offset:0,newText:`import "${module}"\n`}})),
    {name:"mark",kind:"function",signature:"fun mark()",module:"abla/c",imported:false,import:{offset:0,newText:'import "abla/c"\n'}},
    {name:"missingEdit",kind:"function",signature:"fun missingEdit()",module:"abla/d",imported:false},
    {name:"more",kind:"function",signature:"fun more()",module:"abla/e",imported:false,import:{offset:bytes(doc.text,doc.text.indexOf("fun")),newText:'import "abla/e"\n'}},
   ]});return;
  }
  // 'hierarchy': every relation of target is the class Impl, wherever the program declares it.
  if(method==='query/supertypes'||method==='query/subtypes'||method==='query/implementations'){
   const impls=docs.flatMap(d=>{const at=d.text.indexOf('Impl');return at<0||!occurrence?[]:[{id:d.uri+'#Impl',name:'Impl',kind:'class',uri:d.uri,range:{start:bytes(d.text,at),end:bytes(d.text,at+4)},selectionRange:{start:bytes(d.text,at),end:bytes(d.text,at+4)},detail:'class Impl',topLevel:true}];});
   write(id,{revision:String(revision),complete:pending.length===0,pending,value:impls});return;
  }
  if(mode==='missing-source' && method==='query/document'){write(id,{revision:String(revision),document:null});return;}
  const value=method==='query/definition'?symbol:method==='query/hover'?(occurrence?{range:occurrence.range,type:'i64',symbol}:null):occurrence?doc.occurrences.map(o=>({uri:doc.uri,range:o.range})):[];
  if(mode==='missing-source' && method==='query/references')value.push({uri:new URL('missing.ab',params.uri).href,range:{start:0,end:6}});
  write(id,{revision:String(revision),complete:pending.length===0,pending,value});return;
 }
 if(method==='refactor/validate'){write(id,{valid:true});return;}
 if(method==='shutdown'){write(id,null);process.exitCode=0;process.stdin.destroy();return;}
 error(id,'method_not_found','unsupported method');
});
