import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {rmSync,mkdirSync} from 'node:fs';
import {scan} from '../src/scan.js';
import {main} from '../src/cli.js';
import {analyze} from '../src/analyze.js';
import {warningCategory} from '../src/model.js';
import {fixture,git} from './helpers.js';
async function scanFiles(items:Record<string,string>,roots=['','src']){
 const files=new Map(Object.entries(items));return scan({files,paths:new Set(files.keys()),warnings:[]},'head',roots,Date.now()+60000);
}
test('explicit custom Python roots do not falsely classify unique packages as ambiguous',async()=>{
 const result=await scanFiles({'lib/pkg/__init__.py':'','lib/pkg/core.py':'value=1','lib/api.py':'from pkg import core'},['','lib']);
 assert.equal(result.warnings.length,0);assert.ok(result.edges.some(e=>e.from==='file:lib/api.py'&&e.to==='file:lib/pkg/core.py'));
});
test('actual multiple Python roots and module/package ambiguity are excluded visibly',async()=>{
 const result=await scanFiles({'pkg/__init__.py':'','pkg/core.py':'value=1','lib/pkg/__init__.py':'','lib/pkg/core.py':'value=2','api.py':'from pkg import core'},['','lib']);
 assert.ok(result.warnings.some(w=>w.code==='AMBIGUOUS_IMPORT'));assert.equal(result.edges.length,0);
 const dual=await scanFiles({'pkg.py':'value=1','pkg/__init__.py':'','api.py':'import pkg'},['']);
 assert.ok(dual.warnings.some(w=>w.code==='AMBIGUOUS_IMPORT'));assert.equal(dual.edges.length,0);
});
test('a Python module file does not import a sidecar package member implicitly',async()=>{
 const result=await scanFiles({'pkg.py':'value=1','pkg/member.py':'value=2','api.py':'from pkg import member'},['']);
 assert.deepEqual(result.edges.map(e=>e.to),['file:pkg.py']);
});
test('emitted JS/JSX and declaration imports map to their supported source extensions',async()=>{
 const result=await scanFiles({'api.ts':"import './component.js'; import './view.jsx'; import type {X} from './types.mjs';",'component.tsx':'export const component=1;','view.tsx':'export const view=1;','types.d.mts':'export interface X {}'});
 assert.equal(result.warnings.length,0);assert.deepEqual(result.edges.map(e=>e.to),['file:component.tsx','file:view.tsx','file:types.d.mts']);
});
test('tsconfig aliases use exact match and longest wildcard prefix, not rule insertion order',async()=>{
 const result=await scanFiles({'tsconfig.json':JSON.stringify({compilerOptions:{paths:{'*':['broad/*'],'@/*':['generic/*'],'@/specific/*':['specific/*'],'@/exact':['exact.ts']}}}),'api.ts':"import '@/specific/core'; import '@/exact';",'generic/specific/core.ts':'export const wrong=1;','specific/core.ts':'export const right=1;','generic/exact.ts':'export const wrong=1;','exact.ts':'export const right=1;'});
 assert.equal(result.warnings.length,0);assert.deepEqual(result.edges.map(e=>e.to),['file:specific/core.ts','file:exact.ts']);
});
test('a child tsconfig paths map replaces inherited aliases',async()=>{
 const result=await scanFiles({
  'tsconfig.base.json':JSON.stringify({compilerOptions:{paths:{'@parent/*':['parent/*']}}}),
  'packages/app/tsconfig.json':JSON.stringify({extends:'../../tsconfig.base.json',compilerOptions:{paths:{'@child/*':['child/*']}}}),
  'packages/app/src/api.ts':"import '@parent/core'; import '@child/core';",
  'parent/core.ts':'export const stale=1;','packages/app/child/core.ts':'export const current=1;'
 });
 assert.deepEqual(result.edges.map(e=>e.to),['file:packages/app/child/core.ts']);
 assert.ok(!result.edges.some(e=>e.to==='file:parent/core.ts'));
});
test('CLI ceiling violations and empty required values are usage errors',async()=>{
 const args=['analyze','--repo','.','--base','HEAD','--head','HEAD','--repository','https://github.com/example/project','--out','unused'];
 for(const [flag,value]of [['--max-nodes','501'],['--max-depth','21'],['--max-files','5001'],['--timeout-ms','60001']])assert.equal(await main([...args,flag,value]),2);
 assert.equal(await main(['analyze','--repo','','--base','HEAD','--head','HEAD','--repository','https://github.com/example/project','--out','unused']),2);
});
test('read-only doctor validates exact history and outside output paths without writing',async()=>{
 const f=fixture({'core.ts':'export const x=1;'});const base=git(f.repo,'rev-parse','HEAD'),out=path.join(f.dir,'doctor-output');
 try{
  const args=['doctor','--repo',f.repo,'--base',base,'--head',base,'--out',out];assert.equal(await main(args),0);
  mkdirSync(out);assert.equal(await main(args),1);
  assert.equal(await main(['doctor','--repo',f.repo,'--base','missing','--head',base,'--out',path.join(f.dir,'other-output')]),1);
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});
test('local package entry metadata resolves main before considering index files',async()=>{
 const result=await scanFiles({'api.ts':"import './library';",'library/package.json':'{"main":"other.js"}','library/index.ts':'export const wrong=1;','library/other.ts':'export const right=1;'});
 assert.deepEqual(result.edges.map(e=>e.to),['file:library/other.ts']);assert.equal(result.warnings.length,0);
});
test('expected external imports remain visible without making local analysis incomplete',async()=>{
 const f=fixture({'src/api.ts':"import React from 'react'; export const view=React;"});
 try{const base=git(f.repo,'rev-parse','HEAD');f.write({'src/api.ts':"import React from 'react'; import './missing'; export const view=React+1;"});const head=f.commit('external and unresolved imports');
  const graph=await analyze({repo:f.repo,base,head,repository:'https://github.com/example/project'});
  const external=graph.warnings.find(w=>w.code==='EXPECTED_EXTERNAL_IMPORT'),local=graph.warnings.find(w=>w.code==='UNRESOLVED_IMPORT');
  assert.equal(external?.category,'expected-external');assert.equal(local?.category,'unresolved-local');assert.equal(graph.completeness.complete,false);
  f.write({'src/api.ts':"import React from 'react'; export const view=React+2;"});const cleanHead=f.commit('only external import');const clean=await analyze({repo:f.repo,base,head:cleanHead,repository:'https://github.com/example/project'});
  assert.ok(clean.warnings.some(w=>w.code==='EXPECTED_EXTERNAL_IMPORT'));assert.equal(clean.completeness.complete,true);assert.equal(warningCategory(clean.warnings[0]),'expected-external');
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});
test('workspace exports and nested inherited TypeScript aliases resolve without loading config code',async()=>{
 const result=await scanFiles({
  'package.json':JSON.stringify({workspaces:['packages/*']}),
  'tsconfig.base.json':JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@shared/*':['shared/*']}}}),
  'packages/app/package.json':JSON.stringify({name:'@demo/app'}),
  'packages/app/tsconfig.json':JSON.stringify({extends:'../../tsconfig.base.json'}),
  'packages/app/src/api.ts':"import '@shared/core'; import '@demo/ui';",
  'shared/core.ts':'export const shared=1;',
  'packages/ui/package.json':JSON.stringify({name:'@demo/ui',exports:{'.':{types:'./src/index.d.ts',import:'./src/index.js'}}}),
  'packages/ui/src/index.ts':'export const component=1;',
  'packages/ui/src/index.d.ts':'export declare const component:number;'
 });
 assert.equal(result.warnings.length,0);assert.deepEqual(result.edges.map(e=>e.to),['file:shared/core.ts','file:packages/ui/src/index.ts']);
});
test('workspace conditional exports follow import, require, and type-only forms',async()=>{
 const result=await scanFiles({
  'package.json':JSON.stringify({workspaces:['packages/*']}),
  'packages/lib/package.json':JSON.stringify({name:'lib',exports:{'.':{import:'./src/esm.js',require:'./src/cjs.js',types:'./src/index.d.ts'}}}),
  'packages/lib/src/esm.ts':'export const flavor="esm";',
  'packages/lib/src/cjs.ts':'export const flavor="cjs";',
  'packages/lib/src/index.d.ts':'export declare const flavor:string;',
  'api.ts':"import 'lib'; require('lib'); import type {Flavor} from 'lib'; export type {Flavor};"
 });
 assert.deepEqual(result.edges.map(e=>[e.kind,e.to]),[
  ['static','file:packages/lib/src/esm.ts'],
  ['require','file:packages/lib/src/cjs.ts'],
  ['type-only','file:packages/lib/src/index.d.ts']
 ]);
 assert.equal(result.warnings.length,0);
});
test('workspace glob matching stops at a deterministic work budget',async()=>{
 const directory='a/'.repeat(119)+'pkg',pattern='**/'.repeat(120)+'wanted';
 const files:Record<string,string>={'package.json':JSON.stringify({workspaces:Array.from({length:256},()=>pattern)}),'api.ts':"import '@demo/deep';"};
 files[directory+'/package.json']=JSON.stringify({name:'@demo/deep'});
 const result=await scanFiles(files);
 assert.ok(result.warnings.some(w=>w.code==='CONFIG_UNSUPPORTED'&&w.detail.includes('safety budget')));
 assert.equal(result.edges.length,0);
});
test('workspace glob matcher preserves recursive directory patterns',async()=>{
 const result=await scanFiles({
  'package.json':JSON.stringify({workspaces:['packages/**']}),
  'packages/group/lib/package.json':JSON.stringify({name:'@demo/lib',exports:{'.':'./src/index.js'}}),
  'packages/group/lib/src/index.ts':'export const value=1;',
  'api.ts':"import '@demo/lib';"
 });
 assert.ok(result.edges.some(e=>e.to==='file:packages/group/lib/src/index.ts'));
 assert.equal(result.warnings.length,0);
});
test('deep workspace export conditions are bounded and reported',async()=>{
 let target:unknown='./src/index.js';
 for(let depth=0;depth<128;depth++)target={default:target};
 const result=await scanFiles({
  'package.json':JSON.stringify({workspaces:['packages/*']}),
  'packages/lib/package.json':JSON.stringify({name:'lib',exports:{'.':target}}),
  'packages/lib/src/index.ts':'export const value=1;',
  'api.ts':"import 'lib';"
 });
 assert.ok(result.warnings.some(w=>w.code==='CONFIG_UNSUPPORTED'&&w.detail.includes('nesting exceeds 64 levels')));
 assert.ok(result.warnings.some(w=>w.code==='UNRESOLVED_WORKSPACE_IMPORT'));
 assert.equal(result.edges.length,0);
});
test('unsupported workspace export conditions remain unresolved instead of inventing a target',async()=>{
 const result=await scanFiles({'package.json':'{"workspaces":["packages/*"]}','packages/lib/package.json':'{"name":"lib","exports":{".":{"browser":"./src/browser.js"}}}','packages/lib/src/browser.ts':'export const browser=true;','api.ts':"require('lib');"});
 assert.equal(result.edges.length,0);
 assert.ok(result.warnings.some(w=>w.code==='UNRESOLVED_WORKSPACE_IMPORT'&&w.detail.includes('unambiguous supported require target')));
});
test('adjacent test suggestions include common cross-extension TSX tests',async()=>{
 const f=fixture({'src/button.tsx':'export const button=1;','src/button.test.ts':''});
 try{
  const base=git(f.repo,'rev-parse','HEAD');f.write({'src/button.tsx':'export const button=2;'});const head=f.commit('change TSX component');
  const graph=await analyze({repo:f.repo,base,head,repository:'https://github.com/example/project'}),testNode=graph.nodes.find(n=>n.path==='src/button.test.ts');
  assert.ok(testNode?.roles.includes('test'));
  assert.ok(testNode?.testReasons.some(reason=>reason.includes('Naming convention for src/button.tsx')));
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});
test('workspace import with a missing export target is incomplete instead of treated as external',async()=>{
 const result=await scanFiles({'package.json':'{"workspaces":["packages/*"]}','packages/ui/package.json':'{"name":"@demo/ui","exports":{".":"./src/index.js"}}','api.ts':"import '@demo/ui';",'src/changed.ts':'export const x=1;'});
 assert.ok(result.warnings.some(w=>w.code==='UNRESOLVED_WORKSPACE_IMPORT'&&warningCategory(w)==='unresolved-local'));
});
test('duplicate workspace names stay unresolved and negative workspace patterns are excluded',async()=>{
 const duplicate=await scanFiles({'package.json':'{"workspaces":["packages/*"]}','packages/one/package.json':'{"name":"@demo/ui"}','packages/two/package.json':'{"name":"@demo/ui"}','api.ts':"import '@demo/ui';"});
 assert.ok(duplicate.warnings.some(w=>w.code==='UNRESOLVED_WORKSPACE_IMPORT'));
 const excluded=await scanFiles({'package.json':'{"workspaces":["packages/*","!packages/ignored"]}','packages/ignored/package.json':'{"name":"@demo/ignored"}','api.ts':"import '@demo/ignored';"});
 assert.ok(excluded.warnings.some(w=>w.code==='EXPECTED_EXTERNAL_IMPORT'));assert.ok(!excluded.warnings.some(w=>w.code==='UNRESOLVED_WORKSPACE_IMPORT'));
});
test('common Python src package roots are discovered from package initializers',async()=>{
 const result=await scanFiles({'packages/service/src/service_pkg/__init__.py':'','packages/service/src/service_pkg/core.py':'value=1','packages/service/src/service_pkg/api.py':'from service_pkg.core import value'});
 assert.equal(result.warnings.length,0);assert.ok(result.edges.some(e=>e.from==='file:packages/service/src/service_pkg/api.py'&&e.to==='file:packages/service/src/service_pkg/core.py'));
});
test('zero-change comparison yields a valid empty impact graph',async()=>{
 const f=fixture({'core.ts':'export const x=1;'});
 try{const sha=git(f.repo,'rev-parse','HEAD');const graph=await analyze({repo:f.repo,base:sha,head:sha,repository:'https://github.com/example/project'});
 assert.deepEqual(graph.changes,[]);assert.deepEqual(graph.nodes,[]);assert.deepEqual(graph.edges,[]);assert.equal(graph.completeness.complete,true);
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});
test('unrelated histories require explicit direct mode instead of silently changing PR semantics',async()=>{
 const f=fixture({'core.ts':'export const x=1;'});
 try{const base=git(f.repo,'rev-parse','HEAD');git(f.repo,'checkout','--orphan','independent');f.write({'core.ts':'export const x=2;'});const head=f.commit('independent root');
  await assert.rejects(analyze({repo:f.repo,base,head,repository:'https://github.com/example/project'}),/Git input/);
  const graph=await analyze({repo:f.repo,base,head,repository:'https://github.com/example/project',mode:'direct'});assert.equal(graph.change.analysisBaseSha,base);assert.equal(graph.changes.length,1);
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});

test('array and object workspace declarations preserve matching and exclusion behavior',async()=>{
 for(const workspaces of [['./packages/*/','!packages/ignored'],{packages:['./packages/*/','!packages/ignored']}] ){
  const result=await scanFiles({
   'package.json':JSON.stringify({workspaces}),
   'packages/ok/package.json':JSON.stringify({name:'@demo/ok',main:'src/index.js'}),
   'packages/ok/src/index.ts':'export const value=1;',
   'packages/ignored/package.json':JSON.stringify({name:'@demo/ignored'}),
   'packages/ignored/index.ts':'export const value=2;',
   'api.ts':"import '@demo/ok'; import '@demo/ignored';"
  });
  assert.deepEqual(result.edges,[{from:'file:api.ts',to:'file:packages/ok/src/index.ts',kind:'static',revision:'head'}]);
  assert.deepEqual(result.warnings,[{code:'EXPECTED_EXTERNAL_IMPORT',path:'api.ts',revision:'head',detail:'External package is excluded from the local import graph: @demo/ignored'}]);
 }
});

test('workspace discovery warnings precede import warnings and retain revision and paths',async()=>{
 const files=new Map(Object.entries({
  'package.json':JSON.stringify({workspaces:['packages/*',42,'packages/{a,b}','../escape']}),
  'packages/one/package.json':'{"name":"dup"}',
  'packages/two/package.json':'{"name":"dup"}',
  'packages/three/package.json':'{"name":"dup"}',
  'broken/package.json':'{',
  'api.ts':"import 'dup'; import './missing';"
 }));
 for(const revision of ['base','head'] as const){
  const result=await scan({files,paths:new Set(files.keys()),warnings:[]},revision,[''],Date.now()+60000);
  assert.deepEqual(result.edges,[]);
  assert.deepEqual(result.warnings,[
   {code:'CONFIG_UNSUPPORTED',path:'broken/package.json',revision,detail:'Invalid package.json; package metadata was ignored'},
   {code:'CONFIG_UNSUPPORTED',path:'package.json',revision,detail:'Unsupported workspace pattern: 42'},
   {code:'CONFIG_UNSUPPORTED',path:'package.json',revision,detail:'Unsupported or oversized workspace pattern: packages/{a,b}'},
   {code:'CONFIG_UNSUPPORTED',path:'package.json',revision,detail:'Unsupported or oversized workspace pattern: ../escape'},
   {code:'CONFIG_UNSUPPORTED',path:'package.json',revision,detail:'Duplicate workspace package name is ambiguous: dup'},
   {code:'UNRESOLVED_WORKSPACE_IMPORT',path:'api.ts',revision,detail:'Duplicate workspace package name is ambiguous: dup'},
   {code:'EXPECTED_EXTERNAL_IMPORT',path:'api.ts',revision,detail:'External package is excluded from the local import graph: dup'},
   {code:'UNRESOLVED_IMPORT',path:'api.ts',revision,detail:'Cannot resolve local import ./missing'}
  ]);
 }
});

test('invalid workspace declarations and oversized patterns remain visible',async()=>{
 const cases:[unknown,string[]][]=[
  [{packages:'packages/*'},['Workspace declarations must be a string array or an object with a packages array']],
  [['packages/[ab]','x'.repeat(513),null],['Unsupported or oversized workspace pattern: packages/[ab]','Unsupported or oversized workspace pattern: '+'x'.repeat(513),'Unsupported workspace pattern: null']],
  [Array(257).fill('packages/*'),['Workspace pattern count exceeds 256; workspace resolution was skipped']]
 ];
 for(const [workspaces,details] of cases){
  const result=await scanFiles({'package.json':JSON.stringify({workspaces}),'packages/lib/package.json':'{"name":"lib"}','packages/lib/index.ts':'export const x=1;','api.ts':"import 'lib';"});
  assert.deepEqual(result.edges,[]);
  assert.deepEqual(result.warnings.map(w=>[w.code,w.path,w.revision,w.detail]),[
   ...details.map(detail=>['CONFIG_UNSUPPORTED','package.json','head',detail]),
   ['EXPECTED_EXTERNAL_IMPORT','api.ts','head','External package is excluded from the local import graph: lib']
  ]);
 }
});

test('exhausting the shared glob budget clears previously discovered and ambiguous workspaces',async()=>{
 const deep='a/'.repeat(119)+'pkg',expensive='**/'.repeat(120)+'wanted';
 const result=await scanFiles({
  'package.json':JSON.stringify({workspaces:['packages/*',...Array(255).fill('!'+expensive)]}),
  'packages/one/package.json':'{"name":"dup"}',
  'packages/two/package.json':'{"name":"dup"}',
  'packages/lib/package.json':'{"name":"lib"}',
  [deep+'/package.json']:'{"name":"deep"}',
  'packages/lib/index.ts':'export const x=1;',
  'api.ts':"import 'dup'; import 'lib';"
 });
 assert.deepEqual(result.edges,[]);
 assert.deepEqual(result.warnings.map(w=>[w.code,w.path,w.revision,w.detail]),[
  ['CONFIG_UNSUPPORTED','package.json','head','Duplicate workspace package name is ambiguous: dup'],
  ['CONFIG_UNSUPPORTED','package.json','head','Workspace glob matching exceeded its safety budget; workspace resolution was skipped'],
  ['EXPECTED_EXTERNAL_IMPORT','api.ts','head','External package is excluded from the local import graph: dup'],
  ['EXPECTED_EXTERNAL_IMPORT','api.ts','head','External package is excluded from the local import graph: lib']
 ]);
});

test('workspace resolution uncertainty propagates to graph completeness across revisions',async()=>{
 const f=fixture({'package.json':'{"workspaces":{"packages":["packages/*"]}}',
  'packages/lib/package.json':'{"name":"lib"}','packages/lib/index.ts':'export const x=1;',
  'api.ts':"import 'lib'; import 'missing';"});
 try{
  const base=git(f.repo,'rev-parse','HEAD');f.write({'packages/lib/index.ts':'export const x=2;'});const head=f.commit('change workspace target');
  const clean=await analyze({repo:f.repo,base,head,repository:'https://github.com/example/project'});
  assert.equal(clean.completeness.complete,true);
  assert.deepEqual(clean.edges.map(e=>[e.from,e.to,e.kind,e.revision]),[
   ['file:api.ts','file:packages/lib/index.ts','static','base'],['file:api.ts','file:packages/lib/index.ts','static','head']
  ]);
  f.write({'packages/other/package.json':'{"name":"lib"}'});const duplicate=f.commit('duplicate workspace name');
  const uncertain=await analyze({repo:f.repo,base,head:duplicate,repository:'https://github.com/example/project'});
  assert.equal(uncertain.completeness.complete,false);
  assert.deepEqual(uncertain.warnings.filter(w=>w.revision==='head'&&w.code!=='EXPECTED_EXTERNAL_IMPORT').map(w=>[w.code,w.path,w.revision,w.detail]),[
   ['CONFIG_UNSUPPORTED','package.json','head','Duplicate workspace package name is ambiguous: lib'],
   ['UNRESOLVED_WORKSPACE_IMPORT','api.ts','head','Duplicate workspace package name is ambiguous: lib']
  ]);
  assert.ok(!uncertain.edges.some(e=>e.revision==='head'&&e.to==='file:packages/lib/index.ts'));
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});
