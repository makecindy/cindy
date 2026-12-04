import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, unlink, writeFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const runFile = promisify(execFile);
export const digest = (s) => createHash('sha256').update(s).digest('hex');
async function optionalRead(file) {
  try { return await readFile(file,'utf8'); }
  catch (error) { if(error.code==='ENOENT')return null; throw error; }
}

// Ignore private settings after parsing. Never put raw configuration or parser
// error text into a receipt, log or temporary copy.
function codexProbeSlot(text){
  const {parse}=createRequire(import.meta.url)('smol-toml');
  try{return parse(text).mcp_servers?.cindy_batch_lookup;}
  catch{throw Error('Invalid dedicated Codex configuration; preserving it');}
}

// A previous interrupted driver can leave a live tool namespace in the retained
// account. Preserve any existing configuration rather than attributing its calls
// to this scene. Only inspect the engine that the current operation will use.
export async function checkPriorProbe(home,engine) {
  if(engine==='codex'){
    const config=await optionalRead(path.join(home,'profile','codex-home','config.toml'));
    assert(!config || codexProbeSlot(config)===undefined,'Existing dedicated Codex lookup probe; ownership unresolved');
  }else if(engine==='claude-code'){
    const json=await optionalRead(path.join(home,'.claude.json'));
    assert(!json || !Object.hasOwn(JSON.parse(json).mcpServers??{},'cindy_batch_lookup'),'Existing dedicated Claude lookup probe; ownership unresolved');
  }else if(engine==='pi'){
    const directory=path.join(home,'.hermes','profiles');
    const names=await readdir(directory).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for(const name of names.filter(n=>/^cindy-probe-[a-f0-9]{10}$/.test(n))){
      if(await optionalRead(path.join(directory,name,'config.yaml'))!==null)
        throw Error('Existing dedicated Pi lookup probe; ownership unresolved');
    }
  }
}

export async function installProbe(home, ctx) {
  const profile = path.join(home, 'profile');
  assert.equal(await realpath(profile), path.resolve(profile));
  const files = [];
  let removeClaude, removeCodex;
  async function exclusive(file, text) {
    await mkdir(path.dirname(file), { recursive: true });
    assert.equal(await realpath(path.dirname(file)), path.dirname(file));
    await writeFile(file, text, { flag: 'wx' });
    files.push({ file, text });
  }
  ctx.removeProbe = async () => {
    if(removeCodex){await removeCodex();removeCodex=null;}
    if (removeClaude) {await removeClaude();removeClaude=null;}
    while(files.length) {
      const {file,text}=files.at(-1);
      const current=await optionalRead(file);
      if(current!==null){
        assert(current===text,'Dedicated probe configuration changed; preserving it');
        await unlink(file);
      }
      files.pop();
    }
  };
  ctx.lookups = {};
  for (const [engine, enabled] of [
    ['codex', ctx.probeCodex],
    ['claude-code', ctx.probeClaude],
    ['pi', ctx.probePi],
  ]) {
    if (!enabled) continue;
    const parent=path.join(ctx.out,'stdio-service-'+engine);
    if(ctx.accountSceneId)await mkdir(parent,{recursive:true});
    const directory=ctx.accountSceneId?path.join(parent,ctx.accountSceneId):parent;
    await mkdir(directory);
    const scope = randomUUID().replaceAll('-', '');
    const args = [
      fileURLToPath(new URL('./batch-lookup-stdio.mjs', import.meta.url)),
      directory,
      scope,
    ];
    const config =
      '[mcp_servers.cindy_batch_lookup]\ncommand = ' +
      JSON.stringify(process.execPath) +
      '\nargs = ' +
      JSON.stringify(args) +
      '\n';
    if (engine === 'codex'){
      const file=path.join(profile,'codex-home','config.toml');
      try {await exclusive(file,config);}
      catch(error){
        if(error.code!=='EEXIST')throw error;
        assert.equal(await realpath(file),path.resolve(file),'Redirected dedicated Codex config');
        const handle=await open(file,'r+');
        try{
          const stat=await handle.stat();
          assert(stat.isFile()&&stat.nlink===1,'Unsupported dedicated Codex configuration');
          const original=await handle.readFile(), suffix=Buffer.from('\n'+config);
          assert(codexProbeSlot(original.toString('utf8'))===undefined,'Existing Codex tool slot');
          const installed=Buffer.concat([original,suffix]);
          assert(codexProbeSlot(installed.toString('utf8'))?.command===process.execPath,'Cannot install dedicated Codex tool slot');
          const installedHash=digest(installed), priorLength=original.length, priorHash=digest(original);
          // Keep only hashes, length and inode for cleanup. The existing file
          // remains in place and only this temporary suffix is written.
          removeCodex=async()=>{
            assert.equal(await realpath(file),path.resolve(file),'Redirected dedicated Codex config');
            const output=await open(file,'r+');
            try{
              const current=await output.stat(),hash=digest(await output.readFile());
              assert(current.ino===stat.ino && current.dev===stat.dev && current.nlink===1,'Dedicated Codex configuration replaced; preserving it');
              if(hash!==priorHash){
                assert(hash===installedHash,'Dedicated Codex configuration changed; preserving it');
                await output.truncate(priorLength);
              }
            }finally{await output.close();}
          };
          await handle.writeFile(suffix);
        }finally{await handle.close();}
      }
    }
    if (engine === 'claude-code') {
      const version = ctx.claudeVersion;
      assert(/^\d+\.\d+\.\d+$/.test(version));
      const exe = path.join(profile, 'claude-code', version, 'claude.exe');
      const name = 'cindy_batch_lookup',
        sdkConfig = path.join(home, '.claude.json');
      const readSlot = async () => JSON.parse(await readFile(sdkConfig, 'utf8')).mcpServers?.[name];
      assert.equal(await realpath(sdkConfig), sdkConfig);
      assert.equal(await readSlot(), undefined, 'Dedicated Claude tool name already exists');
      const env = Object.fromEntries(
        ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'Path', 'PATHEXT']
          .filter((k) => process.env[k])
          .map((k) => [k, process.env[k]]),
      );
      Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        TEMP: path.join(home, 'temp'),
        TMP: path.join(home, 'temp'),
      });
      const configCommand = (...argv) =>
        runFile(exe, ['mcp', ...argv], { cwd: home, env, windowsHide: true, timeout: 20000 });
      removeClaude = async () => {
        const slot = await readSlot();
        if(slot===undefined)return;
        assert(slot.command===process.execPath && JSON.stringify(slot.args)===JSON.stringify(args),
          'Dedicated Claude probe changed; preserving it');
        await configCommand('remove', '--scope', 'user', name);
        assert.equal(await readSlot(), undefined);
      };
      await configCommand(
        'add-json',
        '--scope',
        'user',
        name,
        JSON.stringify({ type: 'stdio', command: process.execPath, args }),
      );
    }
    if (engine === 'pi') {
      const name = 'cindy-probe-' + scope.slice(0, 10),
        source = path.join(home, '.hermes', 'profiles', name);
      const lease = path.join(directory, 'active');
      await exclusive(lease, scope);
      await exclusive(
        path.join(source, 'config.yaml'),
        JSON.stringify({
          name,
          workdir: source,
          mcpServers: {
            cindy_batch_lookup: { command: process.execPath, args: [...args, lease], cwd: source },
          },
        }),
      );
      ctx.lookups[engine] = { scope, directory, name };
    } else ctx.lookups[engine] = { scope, directory };
  }
}
export async function serviceRecords(dir) {
  const files = await readdir(dir),
    events = [];
  for (const file of files.filter((s) => /^[0-9a-f-]{36}\.jsonl$/.test(s))) {
    const text = await readFile(path.join(dir, file), 'utf8');
    events.push(
      ...text
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
  }
  return events;
}
export function joinLookup(events, ticket, code) {
  const hits = events.filter(
    (e) => e.phase === 'lookup' && e.ticket === ticket && e.codeHash === digest(code),
  );
  assert.equal(hits.length, 1, 'Missing or ambiguous service-side lookup');
  const h = hits[0],
    instance = events.filter((e) => e.instance === h.instance);
  const received = instance.find(
    (e) => e.id === h.id && e.phase === 'received' && e.method === 'tools/call',
  );
  const sent = instance.find(
    (e) => e.id === h.id && e.phase === 'sent' && e.method === 'tools/call',
  );
  assert(received && sent && received.at <= h.at && h.at <= sent.at);
  const resultReady = instance.filter(e => e.id === h.id && e.method === 'tools/call' && e.phase === 'result-ready');
  const ready = instance.find((e) => e.phase === 'runtime-ready'),
    list = instance.find((e) => e.method === 'tools/list' && e.phase === 'received');
  const listed =
    list &&
    instance.find((e) => e.method === 'tools/list' && e.id === list.id && e.phase === 'sent');
  const init = instance.find((e) => e.method === 'initialize' && e.phase === 'received');
  const initEnd =
    init &&
    instance.find((e) => e.method === 'initialize' && e.id === init.id && e.phase === 'sent');
  const warm = instance.some((e) => e.phase === 'lookup' && e.at < h.at);
  return {
    ticket,
    codeHash: h.codeHash,
    instance: h.instance,
    pid: h.pid,
    peer: h.peer,
    rpcId: h.id,
    scope: 'MCP stdio service clock',
    condition: warm ? 'reused-process' : 'first-lookup-in-process',
    serviceMs: sent.at - received.at,
    resultReadyMs: resultReady.length === 1 && h.at <= resultReady[0].at && resultReady[0].at <= sent.at
      ? resultReady[0].at - received.at : null,
    lookupComputeMs:
      received.at <= h.started && h.started <= h.finished && h.finished <= sent.at
        ? h.finished - h.started
        : null,
    listRpcId: list?.id,
    initializeRpcId: init?.id,
    initializeToListedMs: initEnd && listed && initEnd.at <= listed.at ? listed.at - init.at : null,
    runtimeReadyToListedMs: ready && listed ? listed.at - ready.at : null,
  };
}
