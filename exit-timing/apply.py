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
("        verifyReceipt();\n        assertCanPublish?.();\n        const cohort = await inventory();\n","        "+M+"('checkpoint-start');\n        verifyReceipt();\n        assertCanPublish?.();\n        const cohort = await inventory();\n        "+M+"('inventory-done');\n"),
("        checkpoint = { id, cohort };\n","        checkpoint = { id, cohort };\n        "+M+"('clean-exit-stored');\n"),
("        db.prepare('UPDATE clean_exit SET revision=? WHERE id=1 AND close_id=?').run(revision, exit.id);","        db.prepare('UPDATE clean_exit SET revision=? WHERE id=1 AND close_id=?').run(revision, exit.id);\n        "+M+"('revision-stored');"),
])
edit('apps/host/src/agent/retirement-coordinator.ts',[
("      const fingerprint = await fingerprintProfile(true);\n      barrier.assertCurrent();\n      witness.remember({ scope, ...boot, fingerprint });",
 "      "+M+"('scan-start');\n      const fingerprint = await fingerprintProfile(true);\n      "+M+"('scan-done');\n      barrier.assertCurrent();\n      witness.remember({ scope, ...boot, fingerprint });\n      "+M+"('reboot-record-stored');"),
])
edit('apps/host/src/main.ts',[
("  const attempt = async (operation: () => unknown) => {\n    try { await operation(); } catch (error) { errors.push(error); }\n  };\n  try {\n    startupQueuedResumeRunner?.cancel();",
 "  const attempt = async (operation: () => unknown) => {\n    const from = performance.now();\n    try { await operation(); } catch (error) { errors.push(error); }\n    const ms = Math.round(performance.now() - from);\n    if (ms >= 3) "+M+"('step', { step: String(operation).replace(/\\s+/g, ' ').slice(0, 90), ms });\n  };\n  "+M+"('attempts-start');\n  try {\n    startupQueuedResumeRunner?.cancel();"),
])
# case
src=open(root+'/apps/host/src/agent/shared-skills-shutdown-process.test.ts').read()
head=src[:src.index("test('with proxy auto-configuration on")]
a="  await writeFile(path.join(ownerRoot, 'model-disable-prefs.json')"
assert head.count(a)==1
head=head.replace(a,"  await fillProfile(profile);\n"+a)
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

test('how long the Host needs between SIGTERM and the record', { timeout: 1_500_000 }, async context => {
  const env = await createHostProfile(context, 'exit-time', false);
  const marks = path.join(env.root, 'marks.jsonl');
  const helper = await proxyHelper(env);
  for (let round = 0; round < Number(process.env.EXIT_ROUNDS ?? 6); round++) {
    const cold = round % 2 === 1 && process.env.EXIT_PURGE === '1';
    await rm(marks, { force: true });
    const host = await spawnHost(context, env, 'exit-time', { CINDY_EXIT_MARKS: marks, CINDY_HOST_TEST_PROXY_HELPER: helper });
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    // real-wait: let the started Host settle before it is stopped
    await delay(3_000);
    if (cold) assert.deepEqual(await once(spawn('sudo', ['purge'], { stdio: 'inherit' }), 'exit'), [0, null]);
    const exited = once(host.child, 'exit');
    host.child.kill('SIGTERM');
    const [code] = await exited;
    const rows = fs.readFileSync(marks, 'utf8').trim().split('\\n').map(line => JSON.parse(line));
    const start = rows.find(row => row.name === 'sigterm').at;
    console.log('EXIT', process.env.EXIT_LAYOUT, cold ? 'cold' : 'warm', 'code=' + code,
      rows.filter(row => row.name !== 'sigterm').map(row => row.name + '=' + Math.round(row.at - start) + (row.errors?.length ? JSON.stringify(row.errors) : '')).join(' '));
    if (code !== 0) console.log(host.output());
  }
});
'''
open(root+'/apps/host/src/agent/exit-timing.test.ts','w').write(head)
