import sys
root=sys.argv[1]
def edit(p, pairs):
    p=root+'/'+p; s=open(p).read()
    for a,b in pairs:
        assert s.count(a)==1,(p,s.count(a),a); s=s.replace(a,b)
    open(p,'w').write(s)
M='(globalThis as any).__exitMark?.'
edit('apps/host/src/finish-host-shutdown.ts',[
("        const [drain, prepared] = await Promise.allSettled([requests, ports.prepare(errors)]);",
 "        "+M+"('drain-start');\n        const [drain, prepared] = await Promise.allSettled([requests.finally(() => "+M+"('requests-done')), ports.prepare(errors).finally(() => "+M+"('prepare-done'))]);"),
("      dispose: ports.dispose,","      dispose: () => ports.dispose().finally(() => "+M+"('dispose-done')),"),
("    try { await ports.stopProxy(); } catch (error) { errors.push(error); }",
 "    try { await ports.stopProxy(); } catch (error) { errors.push(error); }\n    "+M+"('proxy-done', { errors: errors.map(String) });"),
])
edit('apps/host/src/agent/production-cutover.ts',[
*([("        const processes = inventory();\n","        "+M+"('checkpoint-start');\n        const processes = inventory();\n        void processes.then(() => "+M+"('inventory-done'));\n")]
   if 'const processes = inventory();' in open(root+'/apps/host/src/agent/production-cutover.ts').read() else
   [("        const cohort = await inventory();\n        const fingerprint","        "+M+"('checkpoint-start');\n        const cohort = await inventory();\n        "+M+"('inventory-done');\n        const fingerprint")]),
("        checkpoint = { id, cohort };\n","        checkpoint = { id, cohort };\n        "+M+"('clean-exit-stored');\n"),
("        db.prepare('UPDATE clean_exit SET revision=? WHERE id=1 AND close_id=?').run(revision, exit.id);","        db.prepare('UPDATE clean_exit SET revision=? WHERE id=1 AND close_id=?').run(revision, exit.id);\n        "+M+"('revision-stored');"),
])
edit('apps/host/src/agent/retirement-coordinator.ts',[
(("      const [fingerprint] = await Promise.all([fingerprintProfile(true), before]);\n" if 'fingerprintProfile(true), before' in open(root+'/apps/host/src/agent/retirement-coordinator.ts').read() else "      const fingerprint = await fingerprintProfile(true);\n")
  , "      "+M+"('scan-start');\n      const fingerprint = await fingerprintProfile(true);\n      "+M+"('scan-done');\n" + ("      await before;\n" if 'fingerprintProfile(true), before' in open(root+'/apps/host/src/agent/retirement-coordinator.ts').read() else "")),
("      witness.remember({ scope, ...boot, fingerprint });\n      return fingerprint;","      witness.remember({ scope, ...boot, fingerprint });\n      "+M+"('reboot-record-stored');\n      return fingerprint;"),
])
edit('apps/host/src/main.ts',[
("  const attempt = async (operation: () => unknown) => {\n    try { await operation(); } catch (error) { errors.push(error); }\n  };\n  try {\n    startupQueuedResumeRunner?.cancel();",
 "  const attempt = async (operation: () => unknown) => {\n    const from = performance.now();\n    try { await operation(); } catch (error) { errors.push(error); }\n    const ms = Math.round(performance.now() - from);\n    if (ms >= 3) "+M+"('step', { step: String(operation).replace(/\\s+/g, ' ').slice(0, 90), ms });\n  };\n  "+M+"('attempts-start');\n  try {\n    startupQueuedResumeRunner?.cancel();"),
])
p=root+'/apps/host/src/agent/retirement-coordinator.ts'; s=open(p).read()
if 'openProfileScanPool' in s:
    s=s.replace("  try { return await scan(undefined, SINGLE_THREAD_ENTRIES); }","  if (process.env.SCAN_SINGLE === '1') return scan();\n  try { return await scan(undefined, SINGLE_THREAD_ENTRIES); }"); open(p,'w').write(s)
import os,subprocess
pool=root+'/apps/host/src/agent/profile-scan-pool.ts'
if os.path.exists(pool):
    subprocess.run(['npx','esbuild','apps/host/src/agent/profile-scan-worker.ts','--bundle','--platform=node','--format=esm','--target=node22','--log-level=error','--outfile=apps/host/src/agent/profile-scan-worker.mjs'],cwd=root,check=True)
    s=open(pool).read(); assert './profile-scan-worker.ts\' :' in s; open(pool,'w').write(s.replace("./profile-scan-worker.ts' :","./profile-scan-worker.mjs' :"))
# case
src=open(root+'/apps/host/src/agent/shared-skills-shutdown-process.test.ts').read()
head=src[:src.index("test('with proxy auto-configuration on")]
a="  await writeFile(path.join(ownerRoot, 'model-disable-prefs.json')"
assert head.count(a)==1
head=head.replace(a,"  await fillProfile(profile);\n"+a)
a='    .filter(file => !fs.lstatSync(file).isSymbolicLink())'
assert head.count(a)==1
head=head.replace(a,'    .filter(file => fs.lstatSync(file).isFile())')
b="    '--import', './src/test-support/host-cutover-process.ts',\n"
assert head.count(b)==1
head=head.replace(b,b+"    '--import', process.env.EXIT_MARK_MODULE!,\n")
import re
head=re.sub(r"test\('Host logs tolerate.*?\n}\);\n","",head,flags=re.S)
head+='''
async function fillProfile(profile: string) {
  const layout = process.env.EXIT_LAYOUT!;
  if (layout === 'empty') return;
  const made = spawn(process.execPath, [process.env.EXIT_MAKE!, profile, layout], { stdio: 'inherit' });
  assert.deepEqual(await once(made, 'exit'), [0, null]);
}

test('how long the Host needs between SIGTERM and the record', { timeout: 1_500_000, skip: !!process.env.EXIT_TASK }, async context => {
  const env = await createHostProfile(context, 'exit-time', false);
  const marks = path.join(env.root, 'marks.jsonl');
  const helper = await proxyHelper(env);
  for (let round = 0; round < Number(process.env.EXIT_ROUNDS ?? 6); round++) {
    const cold = round % 4 > 1 && process.env.EXIT_PURGE === '1';
    const single = round % 2 === 0;
    await rm(marks, { force: true });
    const host = await spawnHost(context, env, 'exit-time', { SCAN_SINGLE: single ? '1' : '0', CINDY_EXIT_MARKS: marks, CINDY_HOST_TEST_PROXY_HELPER: helper });
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    // real-wait: let the started Host settle before it is stopped
    await delay(3_000);
    if (cold) assert.deepEqual(await once(spawn('sudo', ['purge'], { stdio: 'inherit' }), 'exit'), [0, null]);
    const exited = once(host.child, 'exit');
    host.child.kill('SIGTERM');
    const [code] = await exited;
    const rows = fs.readFileSync(marks, 'utf8').trim().split('\\n').map(line => JSON.parse(line));
    const start = rows.find(row => row.name === 'sigterm').at;
    console.log('EXIT', process.env.EXIT_LAYOUT, cold ? 'cold' : 'warm', single ? 'single' : 'threads', 'code=' + code,
      rows.filter(row => row.name !== 'sigterm').map(row => row.name + '=' + Math.round(row.at - start) + (row.errors?.length ? JSON.stringify(row.errors) : '')).join(' '));
    if (code !== 0) console.log(host.output());
  }
});

test('how long the Host needs while a task runs', { timeout: 300_000, skip: !process.env.EXIT_TASK }, async context => {
  const { createServer } = await import('node:http');
  const { openHostIpcSession } = await import('../host-ipc-client.js');
  const asked: string[] = [];
  const upstream = createServer((request, response) => {
    request.resume();
    asked.push(request.url ?? '');
    if (request.url?.includes('count_tokens')) { response.end('{"input_tokens":1}'); return; }
    if (request.url?.includes('/v1/models') && process.env.EXIT_TASK_HANG === '1') return;
    if (!request.url?.includes('/v1/messages')) { response.writeHead(404).end('{}'); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event: string, data: object) => response.write('event: ' + event + '\\ndata: ' + JSON.stringify({ type: event, ...data }) + '\\n\\n');
    send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    if (process.env.EXIT_TASK_TOOL === '1' && asked.filter(url => url.includes('/v1/messages')).length < 40) {
      send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tool_1', name: 'Bash', input: {} } });
      send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: 'trap "" TERM; sleep 120', timeout: 200000 }) } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } });
      send('message_stop', {}); response.end(); return;
    }
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    const timer = setInterval(() => send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'still working ' } }), 200);
    response.on('close', () => clearInterval(timer));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const env = await createHostProfile(context, 'exit-task', false);
  env.t.after(async () => { upstream.closeAllConnections(); upstream.close(); });
  const marks = path.join(env.root, 'marks.jsonl');
  const work = path.join(env.root, 'work'); await mkdir(work);
  const helper = await proxyHelper(env);
  const kind = process.env.EXIT_TASK!;
  for (let round = 0; round < Number(process.env.EXIT_ROUNDS ?? 3); round++) {
    await rm(marks, { force: true });
    const host = await spawnHost(context, env, 'exit-task', { CINDY_EXIT_MARKS: marks, CINDY_HOST_TEST_PROXY_HELPER: helper,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    const client = await openHostIpcSession(env.profile);
    const ipc = async (channel: string, ...args: unknown[]) => {
      const reply = await client.invoke(channel, args, 60_000) as any;
      if (process.env.EXIT_DEBUG) console.log(channel, JSON.stringify(reply)?.slice(0, 400));
      return reply;
    };
    if (round === 0) await ipc('maker:provider:custom:create', { id: 'fixture', name: 'Fixture', auth: { method: 'apiKey' },
      runtimes: { [kind]: { baseUrl: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port, wireProtocol: 'anthropic-messages', models: [{ id: 'claude-sonnet-4-5', name: 'fixture' }] } } }, { [kind]: 'not-a-credential' });
    const post = async (pathname: string, body: unknown) => {
      const reply = await client.request(pathname, body, 60_000) as any;
      if (process.env.EXIT_DEBUG) console.log(pathname, JSON.stringify(reply)?.slice(0, 300));
      return reply;
    };
    const session = await post('/api/sessions/create', { title: 'Exit check', workingDir: work, workspaceKind: 'project', agentKind: kind, model: 'claude-sonnet-4-5', providerId: 'fixture', permissionMode: 'bypassPermissions' });
    const before = asked.length;
    const sending = post('/api/input/enqueue', { sessionId: session.id ?? session.session?.id, item: { clientId: 'exit-' + round, text: 'go' } }).then(value => 'answered ' + JSON.stringify(value).slice(0, 80), error => 'failed ' + error.message);
    await waitFor(context, host, env.profile, 'model request', () => asked.slice(before).some(url => /messages(?!\\/count)/.test(url)));
    // real-wait: let the running task produce output before the stop
    await delay(3_000);
    let hung = ''; let from = performance.now();
    if (process.env.EXIT_TASK_HANG === '1') {
      const waiting = asked.length; const since = () => Math.round(performance.now() - from);
      ipc('maker:provider:models-fetch', { agent: kind, baseUrl: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port, wireProtocol: 'anthropic-messages', apiKey: 'not-a-credential', authMethod: 'apiKey' })
        .then(value => { hung = 'answered ' + JSON.stringify(value) + ' at ' + since(); }, error => { hung = 'cut ' + error.message + ' at ' + since(); });
      await waitFor(context, host, env.profile, 'hanging request', () => asked.slice(waiting).some(url => url.includes('/v1/models')));
      // real-wait: the request must be waiting before the stop
      await delay(300);
    }
    from = performance.now(); let answered = '';
    void sending.then(value => { answered = value + ' at ' + Math.round(performance.now() - from); });
    await delay(1);
    const pids = spawn('pgrep', ['-P', String(host.pid)], { stdio: ['ignore', 'pipe', 'inherit'] }); let children = ''; pids.stdout.on('data', chunk => { children += chunk; }); await once(pids, 'exit');
    const exited = once(host.child, 'exit');
    host.child.kill('SIGTERM');
    const [code] = await exited;
    const rows = fs.readFileSync(marks, 'utf8').trim().split('\\n').map(line => JSON.parse(line));
    const start = rows.find(row => row.name === 'sigterm').at;
    console.log('EXIT task', kind, 'tool=' + (process.env.EXIT_TASK_TOOL ?? 0), 'code=' + code, 'children=' + children.trim().split('\\n').length, 'send: ' + answered.slice(0, 30), hung && 'hanging request: ' + hung,
      rows.filter(row => row.name !== 'sigterm').map(row => row.name + '=' + Math.round(row.at - start) + (row.ms ? '(' + row.ms + 'ms ' + row.step.slice(0, 60) + ')' : '') + (row.errors?.length ? JSON.stringify(row.errors) : '')).join(' '));
    if (code !== 0) console.log(host.output().slice(-1500));
  }
});
'''
open(root+'/apps/host/src/agent/exit-timing.test.ts','w').write(head)
