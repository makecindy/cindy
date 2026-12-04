import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {codexHandoffWorkspace} from './handoff-workspace.mjs';
import {readChain} from './experience-task.mjs';

const sid = 'aa101010-bbbb-4000-8000-1234567890ab';
test('Codex handoff is confined to the current session and its actual retained workspace', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cindy-handoff-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const profile = path.join(home,'profile');
  const day = path.join(profile,'owners','0123456789abcdef0123','dialogues','2026-12-02');
  const cwd = path.join(day,sid), other = path.join(day,'aa101010-bbbb-4000-8000-1234567890ac');
  const legacy = path.join(home,'benchmark-inputs','old');
  for (const p of [cwd,other,legacy]) await mkdir(p,{recursive:true});
  const row = {id:sid,agentKind:'codex',workspaceKind:'dialogue',workingDir:cwd};
  const page = (current, route = '#/cc-agent/'+sid) => ({
    evaluate: (fn, id) => runInNewContext('('+fn.toString()+')(id)', {
      id, location:{hash:route}, window:{electronAPI:{localDb:{sessions:{get:async requested=>requested===id?current:null}}}},
    }),
  });
  assert.equal(await codexHandoffWorkspace(page(row),profile,sid),cwd);
  for(const invalid of [{workingDir:legacy},{workingDir:other},{id:'stale'},{workspaceKind:'project'},{agentKind:'pi'}])
    await assert.rejects(codexHandoffWorkspace(page({...row,...invalid}),profile,sid));
  await assert.rejects(codexHandoffWorkspace(page(row,'#/cc-agent/new'),profile,sid));
  const basename = 'handoff-blind.txt', code = 'a1b2c3d4'.repeat(4);
  await writeFile(path.join(cwd,basename),code,{flag:'wx'});
  const prompt = 'Read the file in this workspace: '+basename;
  assert(!prompt.includes(code));
  const question = {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:prompt}]}};
  const call = {type:'response_item',payload:{type:'function_call',call_id:'read-1',name:'exec_command',arguments:JSON.stringify({cmd:'type '+basename})}};
  const result = {type:'response_item',payload:{type:'function_call_output',call_id:'read-1',output:await readFile(path.join(cwd,basename),'utf8')}};
  const chain = input=>readChain(input.map(i=>JSON.stringify(i)),'codex',basename,code);
  assert.equal(chain([question,call,result]).length,1);
  assert.deepEqual(chain([question]),[]);
  assert.deepEqual(chain([question,call,{...result,payload:{...result.payload,output:'Access denied'}}]),[]);
  assert.deepEqual(chain([question,call,{...result,payload:{...result.payload,call_id:'wrong'}}]),[]);
});
