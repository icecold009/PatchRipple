import {posix} from 'node:path';
import type {Snapshot} from './git.js';
import {safePath} from './model.js';

const MAX_WORKSPACE_PATTERNS=256;
const MAX_WORKSPACE_PATTERN_LENGTH=512;
const MAX_WORKSPACE_PATH_LENGTH=4096;
const MAX_WORKSPACE_GLOB_WORK=2_000_000;

export function discoverWorkspaces(snapshot:Snapshot,warn:(code:string,p:string,detail:string)=>void):{
 packageDirs:Map<string,Record<string,unknown>>;
 workspaces:Map<string,{dir:string;manifest:Record<string,unknown>}>;
 ambiguousWorkspaces:Set<string>;
}{
 const packageFiles=[...snapshot.files].filter(([p])=>p.endsWith('/package.json')||p==='package.json');
 const packageDirs=new Map<string,Record<string,unknown>>();
 for(const [p,text] of packageFiles){try{const value=JSON.parse(text);if(!value||typeof value!=='object'||Array.isArray(value))continue;const dir=p==='package.json'?'':posix.dirname(p);packageDirs.set(dir,value);}catch{warn('CONFIG_UNSUPPORTED',p,'Invalid package.json; package metadata was ignored');}}
 const rootManifest=packageDirs.get('')??{};
 const workspaceObject=rootManifest.workspaces&&typeof rootManifest.workspaces==='object'&&!Array.isArray(rootManifest.workspaces)?rootManifest.workspaces as {packages?:unknown}:undefined;
 const workspaceFieldValid=Array.isArray(rootManifest.workspaces)||!!workspaceObject&&Array.isArray(workspaceObject.packages);
 const workspacesRaw=Array.isArray(rootManifest.workspaces)?rootManifest.workspaces:workspaceFieldValid?(workspaceObject!.packages as string[]):[];
 if(rootManifest.workspaces!==undefined&&!workspaceFieldValid)warn('CONFIG_UNSUPPORTED','package.json','Workspace declarations must be a string array or an object with a packages array');
 type WorkspacePattern={exclude:boolean;tokens:({kind:'literal';value:string}|{kind:'one'}|{kind:'star';crossesSlash:boolean})[]};
 const workspacePatterns:WorkspacePattern[]=[];
 const workspacePatternLimitExceeded=workspacesRaw.length>MAX_WORKSPACE_PATTERNS;
 if(workspacePatternLimitExceeded)warn('CONFIG_UNSUPPORTED','package.json','Workspace pattern count exceeds 256; workspace resolution was skipped');
 if(!workspacePatternLimitExceeded)for(const raw of workspacesRaw){
  if(typeof raw!=='string'){warn('CONFIG_UNSUPPORTED','package.json','Unsupported workspace pattern: '+String(raw));continue;}
  const exclude=raw.startsWith('!'),pattern=raw.replace(/^!/,'').replace(/^\.\//,'').replace(/\/$/,'');
  if(pattern.includes('{')||pattern.includes('[')||pattern.includes(']')||pattern.length>MAX_WORKSPACE_PATTERN_LENGTH||!safePath(pattern.replaceAll('*','x').replaceAll('?','x'))){
   warn('CONFIG_UNSUPPORTED','package.json','Unsupported or oversized workspace pattern: '+raw);continue;
  }
  const chars=Array.from(pattern),tokens:WorkspacePattern['tokens']=[];
  for(let i=0;i<chars.length;i++){
   if(chars[i]==='*'){const crossesSlash=chars[i+1]==='*';tokens.push({kind:'star',crossesSlash});if(crossesSlash)i++;}
   else if(chars[i]==='?')tokens.push({kind:'one'});
   else tokens.push({kind:'literal',value:chars[i]});
  }
  workspacePatterns.push({exclude,tokens});
 }
 const includePatterns=workspacePatterns.filter(pattern=>!pattern.exclude),excludePatterns=workspacePatterns.filter(pattern=>pattern.exclude);
 const workspaces=new Map<string,{dir:string;manifest:Record<string,unknown>}>();
 const ambiguousWorkspaces=new Set<string>();
 let workspaceGlobWork=0,workspaceGlobLimitExceeded=false;
 const globMatches=(pattern:WorkspacePattern,value:string):boolean|undefined=>{
  if(value.length>MAX_WORKSPACE_PATH_LENGTH){workspaceGlobLimitExceeded=true;return;}
  const close=(states:Set<number>):Set<number>|undefined=>{
   const closed=new Set(states),pending=[...states];
   while(pending.length){
    if(++workspaceGlobWork>MAX_WORKSPACE_GLOB_WORK){workspaceGlobLimitExceeded=true;return;}
    const state=pending.pop()!,token=pattern.tokens[state];
    if(token?.kind==='star'&&!closed.has(state+1)){closed.add(state+1);pending.push(state+1);}
   }
   return closed;
  };
  let states=close(new Set([0]));if(!states)return;
  for(const character of value){
   const next=new Set<number>();
   for(const state of states){
    if(++workspaceGlobWork>MAX_WORKSPACE_GLOB_WORK){workspaceGlobLimitExceeded=true;return;}
    const token=pattern.tokens[state];if(!token)continue;
    if(token.kind==='star'){if(token.crossesSlash||character!=='/')next.add(state);}
    else if(token.kind==='one'){if(character!=='/')next.add(state+1);}
    else if(token.value===character)next.add(state+1);
   }
   if(next.size===0)return false;
   states=close(next);if(!states)return;
  }
  return states.has(pattern.tokens.length);
 };
 const matchesAny=(patterns:WorkspacePattern[],value:string):boolean=>{
  for(const pattern of patterns){const matched=globMatches(pattern,value);if(matched===undefined)return false;if(matched)return true;}
  return false;
 };
 for(const [dir,manifest] of packageDirs){
  if(workspaceGlobLimitExceeded)break;
  if(!dir||typeof manifest.name!=='string')continue;
  const included=matchesAny(includePatterns,dir),excluded=matchesAny(excludePatterns,dir);
  if(workspaceGlobLimitExceeded)break;
  if(included&&!excluded){if(workspaces.has(manifest.name)&&workspaces.get(manifest.name)!.dir!==dir){ambiguousWorkspaces.add(manifest.name);workspaces.delete(manifest.name);warn('CONFIG_UNSUPPORTED','package.json','Duplicate workspace package name is ambiguous: '+manifest.name);}else if(!ambiguousWorkspaces.has(manifest.name))workspaces.set(manifest.name,{dir,manifest});}
 }
 if(workspaceGlobLimitExceeded){workspaces.clear();ambiguousWorkspaces.clear();warn('CONFIG_UNSUPPORTED','package.json','Workspace glob matching exceeded its safety budget; workspace resolution was skipped');}
 return {packageDirs,workspaces,ambiguousWorkspaces};
}
