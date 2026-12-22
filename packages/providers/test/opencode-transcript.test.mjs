import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, renameSync, readFileSync } from 'node:fs';import { join } from 'node:path';import { tmpdir } from 'node:os';import { DatabaseSync } from 'node:sqlite';
import { opencodeTranscriptSource, opencodeSessionId } from '../dist/opencode-transcript.js';
const m=JSON.parse(readFileSync(new URL('../manifest/opencode-macos-2.6.json',import.meta.url)));
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'opencode-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const home=join(root,'data'),cwd=join(root,'work');mkdirSync(home);mkdirSync(cwd);const path=join(home,'opencode.db');const db=new DatabaseSync(path);t.after(()=>db.close());
 db.exec('CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT); CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);');
 const binding={session_id:'12345678-1234-4234-8234-1234567890ab',runtime_epoch:2},id=opencodeSessionId(binding.session_id);
 db.prepare('INSERT INTO session_v2 VALUES(?,?,NULL)').run(id,cwd);
 const ctx={binding,cwd,provider_home:home,spawned_at:100,now:200,provider_session_id:null};
 const put=(seq,at,type,data,sid=id)=>db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run('m'+seq,sid,type,seq,at,typeof data==='string'?data:JSON.stringify(data));
 return {root,home,cwd,path,db,id,ctx,put,source:opencodeTranscriptSource(m)};
}
test('exact session/worktree binding excludes foreign main sessions and subagents',t=>{
 const f=fixture(t);assert.equal(f.source.locate(f.ctx).ok,true);
 assert.equal(f.source.locate({...f.ctx,provider_session_id:'ses_99999999999999999999999999999999'}).ok,false);
 f.db.prepare('UPDATE session_v2 SET parent_id=?').run('ses_parent');assert.equal(f.source.locate(f.ctx).ok,false);
 f.db.prepare('UPDATE session_v2 SET parent_id=NULL,directory=?').run(f.home);assert.equal(f.source.locate(f.ctx).ok,false);
});
test('poll captures input once, excludes old records and reports only successful idle as turn end',t=>{
 const f=fixture(t);f.put(1,50,'user',{text:'OLD'});f.put(2,110,'user',{text:'CURRENT'});f.put(3,120,'assistant',{finish:'stop'});f.put(4,125,'idle',{outcome:'succeeded'});
 const reader=f.source.open(f.path,f.ctx),out=reader.poll(200);assert.deepEqual(out.prompts.map(p=>p.text),['CURRENT']);assert.deepEqual(out.observations.map(o=>o.provider_state),['user','idle']);assert.equal(reader.poll(201).observations.length,0);
 f.put(5,205,'idle',{outcome:'failed'});assert.equal(reader.poll(210).observations[0].provider_state,'idle_error');
});
test('foreign path, symlink, malformed JSON and oversize rows never expose content',t=>{
 const f=fixture(t);f.put(1,110,'user','{bad PRIVATE');const out=f.source.open(f.path,f.ctx).poll(200);assert.deepEqual(out.prompts,[]);assert.equal(JSON.stringify(out).includes('PRIVATE'),false);
 assert.equal(f.source.open(join(f.root,'else.db'),f.ctx).poll(200).identity,null);
 const other=join(f.home,'other.db');symlinkSync(f.path,other);assert.equal(f.source.open(other,f.ctx).poll(200).identity,null);
});
test('large input is bounded without splitting a UTF-8 code point',t=>{
 const f=fixture(t);f.put(1,110,'user',{text:'界'.repeat(30000)});const p=f.source.open(f.path,f.ctx).poll(200).prompts[0];assert.equal(p.truncated,true);assert.ok(Buffer.byteLength(p.text)<=65536);assert.equal(p.text.includes('\uFFFD'),false);
});

test('a replaced database cannot inject messages into an already bound reader',t=>{
 const f=fixture(t),reader=f.source.open(f.path,f.ctx);assert.equal(reader.poll(200).identity,f.id);
 renameSync(f.path,f.path+'.old');symlinkSync(f.path+'.old',f.path);
 assert.equal(reader.poll(201).identity,null);
});

test('resume restores an old idle only for an explicit resumed identity and never replays prompts',t=>{
 const f=fixture(t);f.put(1,10,'user',{text:'old'});f.put(2,20,'idle',{outcome:'succeeded'});
 assert.equal(f.source.open(f.path,f.ctx).poll(200).observations.length,0);
 const reader=f.source.open(f.path,{...f.ctx,resumed_provider_session_id:f.id});
 const first=reader.poll(200);assert.equal(first.observations[0].provider_state,'resume:idle');assert.deepEqual(first.prompts,[]);assert.equal(reader.poll(201).observations.length,0);
});

test('UTF-8 capture preserves a literal replacement character at the byte cap',t=>{
 const f=fixture(t);f.put(1,110,'user',{text:'x'.repeat(65533)+'\uFFFD'+'extra'});
 const prompt=f.source.open(f.path,f.ctx).poll(200).prompts[0];assert.equal(prompt.text,'x'.repeat(65533)+'\uFFFD');assert.equal(prompt.truncated,true);
});
