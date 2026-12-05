import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {sdkSupported,nativeIdentity,detachRuntime,personalBundleId,preparePersonalInput,preparePersonalCredentials} from '../personal-build/native-capabilities.mjs';
test('Live Activity SDK gate rejects old/invalid SDKs and accepts newer SDKs',()=>{
 for(const v of ['27.0','27.2','26.9','','invalid']) assert.equal(sdkSupported(v),false,v);
 for(const v of ['27.3','27.3.1','28.0']) assert.equal(sdkSupported(v),true,v);
});
test('native capability identity detects removed/replaced artifacts and rejects incomplete receipts',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'personal-native-test-'));
 try {
  assert.equal(nativeIdentity(root),null);
  const file=path.join(root,'apps/desktop/resources/personal-native.json');fs.mkdirSync(path.dirname(file),{recursive:true});
  const files={};for(const name of ['addon','extension','plist']){fs.writeFileSync(path.join(root,name),name);files[name]=createHash('sha256').update(name).digest('hex');}
  const save=files=>fs.writeFileSync(file,JSON.stringify({version:1,state:'built',files}));save(files);
  const identity=nativeIdentity(root);assert.equal(identity.length,64);
  fs.writeFileSync(path.join(root,'addon'),'replacement');assert.throws(()=>nativeIdentity(root),/changed/);
  fs.writeFileSync(path.join(root,'addon'),'addon');assert.equal(nativeIdentity(root),identity);
  save({addon:files.addon});assert.throws(()=>nativeIdentity(root),/Incomplete/);
  save(files);fs.unlinkSync(path.join(root,'extension'));assert.throws(()=>nativeIdentity(root));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('runtime copy preserves signed framework links and breaks shared file hard links',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'personal-runtime-test-'));
 try {
  const app=path.join(root,'Electron.app');fs.mkdirSync(path.join(app,'Versions/A'),{recursive:true});
  const store=path.join(root,'store');fs.writeFileSync(store,'original');fs.linkSync(store,path.join(app,'Versions/A/binary'));
  fs.symlinkSync('A',path.join(app,'Versions/Current'));fs.symlinkSync('Versions/Current/binary',path.join(app,'binary'));
  detachRuntime(app);
  assert.equal(fs.readlinkSync(path.join(app,'binary')),'Versions/Current/binary');
  assert.equal(fs.readlinkSync(path.join(app,'Versions/Current')),'A');
  fs.writeFileSync(path.join(app,'binary'),'changed');assert.equal(fs.readFileSync(store,'utf8'),'original');
  assert.equal(fs.readFileSync(app+'.before-native/binary','utf8'),'original');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('mac app launch preserves argv, waits for exit, and resolves the project before LaunchServices changes cwd',async()=>{
 const {macAppArgs}=await import('../personal-build/macos-app-launch.mjs');
 const args=macAppArgs('/tmp/Personal App.app',['.','--flag','a b'],'/tmp/project','/dev/ttys123');
 assert.deepEqual(args,['-W','-n','-a','/tmp/Personal App.app','-o','/dev/ttys123','--stderr','/dev/ttys123','--args','/tmp/project','--flag','a b']);
 assert.throws(()=>macAppArgs('/tmp/App.app',['.'],'/tmp','/tmp/not-terminal'));
});

test('personal bundle identity is stable across releases and separates named profiles and regions',()=>{
 assert.equal(personalBundleId('me','global'),personalBundleId('me','global'));
 assert.notEqual(personalBundleId('me','global'),personalBundleId('me','cn'));
 assert.notEqual(personalBundleId('me','global'),personalBundleId('another','global'));
 assert.match(personalBundleId('a b/复杂','global'),/^app\.cindy\.personal\.[a-f0-9]{16}$/);
});

// Value: production prepare/select must reuse a signed shell for distinct business releases,
// retain the previous shell and refuse tampering/live replacement. Existing tests only covered
// per-checkout copies. Minimal fixture: two runtime keys, one active shell. Tier: filesystem integration.
test('runtime reuse, failure isolation, live selection guard and previous-version retention',async()=>{
 const {prepareRuntime,selectRuntime,verifyRuntime}=await import('../personal-build/runtime-store.mjs');
 const store=fs.mkdtempSync(path.join(os.tmpdir(),'personal-runtime-store-'));
 try {
  let builds=0;
  const options={store,inputs:{electron:'1',native:'a'},signingIdentity:'fixture',
   build:app=>{builds++;fs.mkdirSync(app);fs.writeFileSync(path.join(app,'binary'),'runtime');},verifySignature:()=>{}};
  const first=prepareRuntime(options), same=prepareRuntime(options);
  assert.deepEqual(first,same);assert.equal(builds,1);
  const link=selectRuntime(first,{isRunning:()=>false,verifySignature:()=>{}});
  const second=prepareRuntime({...options,inputs:{electron:'2',native:'a'}});
  assert.equal(fs.realpathSync(link),path.join(first.directory,'Cindy.app'));
  assert.throws(()=>selectRuntime(second,{isRunning:()=>true,verifySignature:()=>{}}),/still in use/);
  selectRuntime(second,{isRunning:()=>false,verifySignature:()=>{}});
  assert.equal(fs.realpathSync(link),path.join(second.directory,'Cindy.app'));
  verifyRuntime(first);
  assert.throws(()=>prepareRuntime({...options,inputs:{electron:'bad'},build:()=>{throw Error('signing failed');}}),/signing failed/);
  assert.equal(fs.realpathSync(link),path.join(second.directory,'Cindy.app'));
  fs.writeFileSync(path.join(first.directory,'Cindy.app/binary'),'tampered');
  assert.throws(()=>prepareRuntime(options),/runtime changed/);
 }finally{fs.rmSync(store,{recursive:true,force:true});}
});

// Fixed installation must keep one physical app path, refuse replacement while running,
// and resume an interrupted rename without deleting the old bundle or touching user data.
// Existing cache tests only covered a symlink. Tier: filesystem integration, injected rename failure.
test('fixed installation reuses its path and resumes a failed switch with old runtime retained',async()=>{
 const {prepareRuntime}=await import('../personal-build/runtime-store.mjs');
 const {installFixedRuntime,verifyInstalledRuntime,preflightFixedRuntime}=await import('../personal-build/fixed-install.mjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'personal-fixed-install-'));
 try {
  const prepare=(v,identity='fixture')=>prepareRuntime({store:path.join(dir,'store'),inputs:{bundleId:'personal-test',version:v},signingIdentity:identity,
   build:app=>{
    fs.mkdirSync(app);
    const binary = path.join(app, 'binary');
    fs.writeFileSync(binary, v);
    fs.chmodSync(binary, 0o755);
   },verifySignature:()=>{}});
  const first=prepare('one'), second=prepare('two');
  const app=path.join(fs.realpathSync(dir),'Applications','Cindy Personal.app');
  const options={isRunning:()=>false,verifySignature:()=>{}};
  // A supervisor protects its logs and backups with umask 077. The signed copy
  // must still match the reviewed bundle at both preflight and installation.
  const previousMask = process.umask();
  try {
    if (process.platform === 'darwin') process.umask(0o077);
    assert.deepEqual(preflightFixedRuntime(first,app,options), {installed:false});
    assert.equal(fs.existsSync(app), false);
    installFixedRuntime(first,app,options);
    if (process.platform === 'darwin') assert.equal(process.umask(), 0o077);
  } finally { if (process.platform === 'darwin') process.umask(previousMask); }
  assert.deepEqual(preflightFixedRuntime(second,app,{...options,requirement:()=> 'same designated requirement'}),{installed:true,sameRequirement:true});
  // Only the staged copy fails signature verification. Reject it during the real
  // restart preflight and leave the running app and install receipt intact.
  const {restartWithSupervisorLock} = await import('../personal-build/automatic.mjs');
  const receiptBefore = fs.readFileSync(app+'.personal-install.json');
  const entriesBefore = fs.readdirSync(path.dirname(app)).sort();
  const phases = [];
  let stopped = false, activated = false;
  await assert.rejects(restartWithSupervisorLock(path.join(dir,'supervisor.lock'),42,{
    prepare: () => preflightFixedRuntime(second,app,{
      requirement: () => 'same',
      verifySignature: candidate => {
        if (candidate !== app && candidate !== path.join(second.directory,'Cindy.app')) throw Error('candidate copy rejected');
      },
    }),
    observe: () => ({ready:true, pid:42}), stop: () => {stopped=true;},
    activate: () => {activated=true;}, record: state => phases.push(state.phase),
  }), /candidate copy rejected/);
  assert.equal(phases.at(-1),'blocked-before-stop');
  assert.equal(stopped,false);
  assert.equal(activated,false);
  assert.equal(fs.readFileSync(path.join(app,'binary'),'utf8'),'one');
  assert.deepEqual(fs.readFileSync(app+'.personal-install.json'),receiptBefore);
  assert.deepEqual(fs.readdirSync(path.dirname(app)).sort(),entriesBefore);
  // Same certificate/bundle ID is insufficient: reject changed designated requirements before quit.
  assert.throws(()=>preflightFixedRuntime(second,app,{...options,requirement:where=>where === app ? 'old' : 'new'}),/signing requirement changed/);
  assert.equal(fs.lstatSync(app).isSymbolicLink(),false);
  const before=fs.statSync(path.join(app,'binary')).mtimeMs;
  installFixedRuntime(first,app,{...options,isRunning:()=>true});
  assert.equal(fs.statSync(path.join(app,'binary')).mtimeMs,before);
  assert.throws(()=>installFixedRuntime(second,app,{...options,isRunning:()=>true}),/still running/);
  assert.throws(()=>installFixedRuntime(prepare('three','different'),app,options),/identity changed/);
  let renames=0;
  assert.throws(()=>installFixedRuntime(second,app,{...options,rename:(a,b)=>{if(++renames===2)throw Error('power interrupted');fs.renameSync(a,b);}}),/power interrupted/);
  assert.equal(fs.existsSync(app),false);
  const pending=JSON.parse(fs.readFileSync(app+'.personal-transition.json'));
  assert.equal(fs.readFileSync(path.join(pending.backup,'binary'),'utf8'),'one');
  assert.equal(path.dirname(pending.backup),path.join(fs.realpathSync(dir),'store','install-backups'));
  assert.ok(!pending.backup.endsWith('.app'));
  installFixedRuntime(second,app,options);
  assert.equal(verifyInstalledRuntime(second,app,()=>{}),app);
  assert.equal(fs.readFileSync(path.join(app,'binary'),'utf8'),'two');
  assert.equal(fs.existsSync(app+'.personal-transition.json'),false);
  assert.equal(fs.readFileSync(path.join(pending.backup,'binary'),'utf8'),'one');
  // A crash after publishing the new directory must only finish metadata on retry,
  // even if that app has since started. Never move the running bundle again.
  const third=prepare('three');let moves=0;
  assert.throws(()=>installFixedRuntime(third,app,{...options,rename:(a,b)=>{fs.renameSync(a,b);if(++moves===2)throw Error('after promotion');}}),/after promotion/);
  const inode=fs.statSync(app).ino;
  installFixedRuntime(third,app,{...options,isRunning:()=>true});
  assert.equal(fs.statSync(app).ino,inode);
  verifyInstalledRuntime(third,app,()=>{});
  // OS registration failures must never strand the installation or its recovery.
  const fourth=prepare('four');const registrations=[];
  installFixedRuntime(fourth,app,{...options,registry:{unregister:()=>{throw Error('registry unavailable');},register:fixed=>registrations.push(fixed)}});
  assert.equal(fs.existsSync(app+'.personal-transition.json'),false);
  assert.deepEqual(registrations,[app]);
  const metadata=JSON.parse(fs.readFileSync(app+'.personal-install.json'));
  assert.deepEqual(metadata.registrationPending.errors,['registry unavailable']);
  verifyInstalledRuntime(fourth,app,()=>{});
  // Recovery to the old runtime also completes even if indexing remains unavailable.
  installFixedRuntime(third,app,{...options,registry:{unregister:()=>{throw Error('registry unavailable');},register:()=>{throw Error('index offline');}}});
  verifyInstalledRuntime(third,app,()=>{});
  assert.equal(fs.existsSync(app+'.personal-transition.json'),false);
  const foreign=path.join(dir,'Other.app');fs.mkdirSync(foreign);fs.writeFileSync(path.join(foreign,'keep'),'mine');
  assert.throws(()=>installFixedRuntime(first,foreign,options),/unmanaged/);
  assert.equal(fs.readFileSync(path.join(foreign,'keep'),'utf8'),'mine');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

// Regression: a renamed Electron shell omitted Finder associations entirely.
// These are optional handlers, not a takeover of the official app's default.
test('personal shell accepts task URLs, folders and cartridges without claiming session-share files', async()=>{
 const {personalOpenTypes}=await import('../personal-build/native-capabilities.mjs');
 for(const region of ['global','cn']) {
  const p=personalOpenTypes(region);
  assert.deepEqual(p.CFBundleURLTypes[0].CFBundleURLSchemes,['cindy','xdt-maker']);
  assert.ok(p.CFBundleDocumentTypes.some(t=>t.LSItemContentTypes.includes('public.folder')));
  const cartridge=p.CFBundleDocumentTypes.find(t=>t.CFBundleTypeExtensions?.includes('cindy'));
  assert.ok(cartridge);
  assert.equal(cartridge.LSHandlerRank,'Alternate');
  assert.equal(cartridge.LSItemContentTypes[0],p.UTImportedTypeDeclarations[0].UTTypeIdentifier);
  assert.ok(!p.CFBundleDocumentTypes.some(t=>t.CFBundleTypeExtensions?.includes('cshare')));
 }
 assert.throws(()=>personalOpenTypes('unknown'),/Invalid/);
});

// Regression (2026-11): the personal shell kept Electron's plist without
// NSLocalNetworkUsageDescription, so macOS silently denied LAN access to it and
// every child process (SSH hosts, LAN health checks got EHOSTUNREACH even to the
// gateway). The personal runtime must declare the same usage strings as Forge.
test('personal shell declares the packaged privacy usage descriptions, including local network', async()=>{
 const {personalUsageDescriptions}=await import('../personal-build/native-capabilities.mjs');
 const root=path.resolve(path.dirname(new URL(import.meta.url).pathname),'../..');
 const usage=personalUsageDescriptions(root);
 assert.ok(usage.NSLocalNetworkUsageDescription);
 for(const [key,value] of Object.entries(usage)) assert.match(key,/^NS[A-Za-z]+UsageDescription$/), assert.ok(value.trim(),key);
 const empty=fs.mkdtempSync(path.join(os.tmpdir(),'personal-usage-test-'));
 try {
  fs.mkdirSync(path.join(empty,'apps/desktop/resources'),{recursive:true});
  fs.writeFileSync(path.join(empty,'apps/desktop/resources/mac-permission-locales.json'),JSON.stringify({en:{NSMicrophoneUsageDescription:'Cindy mic'}}));
  assert.throws(()=>personalUsageDescriptions(empty),/local network/);
 } finally { fs.rmSync(empty,{recursive:true,force:true}); }
});

// Regression: native preparation omitted the input executable, forcing a profile
// cache build with an unrelated ad-hoc identity. Filesystem integration with a
// fake compiler checks the production build entry and cleanup on compiler failure.
test('personal preparation embeds the input helper and propagates build failure',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'personal-input-build-'));
 try {
  for(const [file,text] of [
   ['packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift','caller fixture'],
   ['apps/desktop/native/remote-desktop/macos-input.swift','input fixture'],
  ]) {const p=path.join(root,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text);}
  const app=path.join(root,'Cindy.app');let temporary;
  preparePersonalInput(root,app,(cmd,args)=>{
   assert.equal(cmd,'xcrun');assert.deepEqual(args.slice(0,4),['swiftc','-D','DESKTOP_INPUT_PERSONAL','-O']);
   temporary=path.dirname(args[4]);assert.equal(fs.readFileSync(args[4],'utf8'),'caller fixture\ninput fixture');
   // The owner-verification prompt must name Cindy (docs/product-rules/privacy-screen.md).
   assert.ok(args.at(-1).endsWith('apps/desktop/native/remote-desktop/macos-input-Info.plist'));
   fs.writeFileSync(args[args.indexOf('-o')+1],'compiled fixture');
  });
  assert.equal(fs.readFileSync(path.join(app,'Contents/Resources/tools/remote-desktop/cindy-macos-desktop-input'),'utf8'),'compiled fixture');
  assert.equal(fs.existsSync(temporary),false);
  assert.throws(()=>preparePersonalInput(root,app,(_cmd,args)=>{
   temporary=path.dirname(args[4]);throw Error('compiler failed');
  }),/compiler failed/);
  assert.equal(fs.existsSync(temporary),false);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

// Filesystem integration: the input-only fixture cannot catch a Personal runtime
// that omits the signed caller variant or SwiftPM's labels for the credential prompt.
test('stages the Personal credential helper together with its localized resources', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-credentials-build-'));
  try {
    const app = path.join(root, 'Cindy.app');
    const binary = 'cindy-macos-remote-credentials';
    const label = 'CindyRemoteCredentials_CindyRemoteCredentials.bundle/Contents/Resources/labels.json';
    preparePersonalCredentials(root, app, (cmd, args) => {
      assert.equal(cmd, 'xcrun');
      assert.ok(args.includes('-DDESKTOP_INPUT_PERSONAL'));
      assert.equal(args[args.indexOf('--product') + 1], binary);
      const output = path.join(args[args.indexOf('--scratch-path') + 1], 'release');
      fs.mkdirSync(path.dirname(path.join(output, label)), { recursive: true });
      fs.writeFileSync(path.join(output, binary), 'compiled fixture', { mode: 0o755 });
      fs.writeFileSync(path.join(output, label), 'labels fixture');
    });
    const staged = path.join(app, 'Contents/Resources/tools/remote-desktop');
    fs.accessSync(path.join(staged, binary), fs.constants.X_OK);
    assert.equal(fs.readFileSync(path.join(staged, label), 'utf8'), 'labels fixture');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Registration is not filesystem retention: even a renamed .bundle can remain registered.
// Exercise exact bundle-ID selection and the production unregister/register order without system writes.
test('LaunchServices retirement removes the old path then re-registers the stable installation',async()=>{
 const {parseRegisteredApps,appRegistry}=await import('../personal-build/app-registry.mjs');
 const dump='--------------------\npath: /tmp/old.bundle (0x123)\nidentifier: app.cindy.personal.fixture\n--------------------\npath: /tmp/official.app (0x456)\nidentifier: com.xd.cindy\n';
 assert.deepEqual(parseRegisteredApps(dump,'app.cindy.personal.fixture'),['/tmp/old.bundle']);
 const calls=[];appRegistry(args=>calls.push(args)).retire('/tmp/old.bundle','/tmp/Personal.app');
 assert.deepEqual(calls,[['-u','/tmp/old.bundle'],['-f','/tmp/Personal.app']]);
});

test('registry repair preserves running, foreign and unverifiable copies',async()=>{
 const {reconcileRegistrations}=await import('../personal-build/app-registry.mjs');
 const removed=[],registered=[];
 const result=reconcileRegistrations('/fixed.app',{paths:['/fixed.app','/old.bundle','/running.app','/foreign.app','/tampered.app'],
  canonical:copy=>copy,
  verify:copy=>{if(copy==='/tampered.app')throw Error('invalid signature');},
  isRunning:copy=>copy==='/running.app',sameBundle:copy=>copy!=='/foreign.app',
  registry:{unregister:copy=>removed.push(copy),register:copy=>registered.push(copy)}});
 assert.deepEqual(removed,['/old.bundle']);assert.deepEqual(registered,['/fixed.app']);
 assert.equal(result.ok,false);assert.equal(result.results.filter(r=>r.state==='retained').length,3);
});

test('registry repair never unregisters an alias of the fixed application',async t=>{
 const {reconcileRegistrations}=await import('../personal-build/app-registry.mjs');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'registry-alias-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const app=path.join(dir,'Fixed.app'),alias=path.join(dir,'Alias.app');
 fs.mkdirSync(app);fs.symlinkSync(app,alias);
 const removed=[];
 const result=reconcileRegistrations(app,{paths:[alias],verify:()=>{},isRunning:()=>false,sameBundle:()=>true,
  registry:{unregister:copy=>removed.push(copy),register:()=>{}}});
 assert.deepEqual(removed,[]);assert.equal(result.ok,false);
 assert.match(result.results[0].reason,/Alias/);
});

test('registry repair retires managed ad-hoc copies and missing entries without touching foreign apps',async()=>{
 const {reconcileRegistrations}=await import('../personal-build/app-registry.mjs');
 const removed=[];
 const result=reconcileRegistrations('/fixed.app',{
  paths:['/state/old.bundle','/state/foreign.bundle','/external/ad-hoc.app','/missing.app','/state/running.bundle'],
  canonical:copy=>{if(copy==='/missing.app')throw Object.assign(Error('missing'),{code:'ENOENT'});return copy;},
  managed:copy=>copy.startsWith('/state/'),sameBundle:copy=>copy!=='/state/foreign.bundle',
  isRunning:copy=>copy==='/state/running.bundle',verify:copy=>{if(copy!=='/fixed.app')throw Error('certificate differs');},
  registry:{unregister:copy=>removed.push(copy),register:()=>{}}});
 assert.deepEqual(removed,['/state/old.bundle','/missing.app']);
 assert.equal(result.results.filter(r=>r.state==='retained').length,3);
 assert.equal(result.ok,false);
});

// Regression (2026-11): identical CFBundleVersion across personal builds let PlugInKit keep
// a retired legacy backup's CindyAgentActivity.appex active over the updated fixed app.
test('PlugInKit registration parses duplicates, unregisters retired extensions and stops stale widget processes',async()=>{
 const {parseRegisteredExtensions,appRegistry,reconcileRegistrations,stopExtensionProcesses}=await import('../personal-build/app-registry.mjs');
 const extId='app.cindy.personal.fixture.agent-activity';
 const out=[
  `     ${extId}(42.11.12)\tUUID-1\t2026-11-25 12:56:27 +0000\t/Users/me/Applications/Cindy Personal.app/Contents/PlugIns/CindyAgentActivity.appex`,
  ` +   ${extId}(42.11.12)\tUUID-2\t2026-11-25 12:28:07 +0000\t/Users/me/Applications/.Cindy Personal.app.previous-old/Contents/PlugIns/CindyAgentActivity.appex`,
  '     com.other.activity(1.0)\tUUID-3\t2026-11-25 12:00:00 +0000\t/Applications/Other.app/Contents/PlugIns/Other.appex',
  ' (3 plug-ins)',
 ].join('\n');
 assert.deepEqual(parseRegisteredExtensions(out,extId),[
  '/Users/me/Applications/Cindy Personal.app/Contents/PlugIns/CindyAgentActivity.appex',
  '/Users/me/Applications/.Cindy Personal.app.previous-old/Contents/PlugIns/CindyAgentActivity.appex',
 ]);
 const lsCalls=[], pkCalls=[], stopped=[];
 const reg=appRegistry(args=>lsCalls.push(args),{
  runPlugin:args=>{
   pkCalls.push(args);
   if(args[0]==='-r' && args[1].includes('already-gone'))throw Object.assign(Error('pluginkit'),{stderr:'remove: no plugin at '+args[1]});
  },
  listExtensions:app=>[path.join(app,'Contents/PlugIns/CindyAgentActivity.appex')],
  stopExtension:ext=>{stopped.push(ext);return [];},
 });
 reg.retire('/tmp/old.bundle','/tmp/Personal.app',{refreshExtensions:true});
 assert.deepEqual(lsCalls,[['-u','/tmp/old.bundle'],['-f','/tmp/Personal.app']]);
 assert.deepEqual(pkCalls,[
  ['-r','/tmp/old.bundle/Contents/PlugIns/CindyAgentActivity.appex'],
  ['-a','/tmp/Personal.app/Contents/PlugIns/CindyAgentActivity.appex'],
 ]);
 assert.deepEqual(stopped,[
  '/tmp/old.bundle/Contents/PlugIns/CindyAgentActivity.appex',
  '/tmp/Personal.app/Contents/PlugIns/CindyAgentActivity.appex',
 ]);
 assert.doesNotThrow(()=>reg.unregisterExtension('/tmp/already-gone.bundle/Contents/PlugIns/CindyAgentActivity.appex'));
 // Failure in one OS registration subsystem must not skip the other (unregister, register, retire).
 const partialLs=[], partialPk=[], partialStopped=[];
 const partial=appRegistry(args=>{
  partialLs.push(args);
  if(args[0]==='-f')throw Error('lsregister register failed');
 },{
  runPlugin:args=>{
   partialPk.push(args);
   if(args[0]==='-r')throw Error('pluginkit timeout');
  },
  listExtensions:app=>[path.join(app,'Contents/PlugIns/CindyAgentActivity.appex')],
  stopExtension:ext=>{partialStopped.push(ext);return [];},
 });
 assert.throws(()=>partial.unregister('/tmp/old.bundle'),/pluginkit timeout/);
 assert.deepEqual(partialLs,[['-u','/tmp/old.bundle']]);
 assert.deepEqual(partialStopped,['/tmp/old.bundle/Contents/PlugIns/CindyAgentActivity.appex']);
 assert.throws(()=>partial.register('/tmp/Personal.app',{refreshExtensions:true}),/lsregister register failed/);
 assert.deepEqual(partialPk,[
  ['-r','/tmp/old.bundle/Contents/PlugIns/CindyAgentActivity.appex'],
  ['-a','/tmp/Personal.app/Contents/PlugIns/CindyAgentActivity.appex'],
 ]);
 assert.deepEqual(partialStopped,[
  '/tmp/old.bundle/Contents/PlugIns/CindyAgentActivity.appex',
  '/tmp/Personal.app/Contents/PlugIns/CindyAgentActivity.appex',
 ]);
 assert.throws(()=>partial.retire('/tmp/old.bundle','/tmp/Personal.app'),/pluginkit timeout; lsregister register failed/);
 const killed=[];
 const pids=stopExtensionProcesses('/apps/.old/Contents/PlugIns/CindyAgentActivity.appex',{
  listProcesses:()=>[
   '  101 /apps/.old/Contents/PlugIns/CindyAgentActivity.appex/Contents/MacOS/CindyAgentActivity',
   '  202 /apps/Cindy Personal.app/Contents/PlugIns/CindyAgentActivity.appex/Contents/MacOS/CindyAgentActivity',
   '  303 /usr/bin/grep /apps/.old/Contents/PlugIns/CindyAgentActivity.appex',
  ].join('\n'),
  kill:(pid,sig)=>killed.push([pid,sig]),
 });
 assert.deepEqual(pids,[101]);
 assert.deepEqual(killed,[[101,'SIGTERM']]);
 const extRemoved=[], appRegistered=[];
 const reconciled=reconcileRegistrations('/fixed.app',{
  paths:[],
  extensionPaths:[
   '/fixed.app/Contents/PlugIns/CindyAgentActivity.appex',
   '/state/old.bundle/Contents/PlugIns/CindyAgentActivity.appex',
   '/missing.app/Contents/PlugIns/CindyAgentActivity.appex',
   '/foreign.app/Contents/PlugIns/CindyAgentActivity.appex',
   '/running.app/Contents/PlugIns/CindyAgentActivity.appex',
  ],
  listExtensions:app=>[path.join(app,'Contents/PlugIns/CindyAgentActivity.appex')],
  canonical:p=>{if(p.startsWith('/missing.app'))throw Object.assign(Error('missing'),{code:'ENOENT'});return p;},
  managed:copy=>copy.startsWith('/state/'),
  sameBundle:copy=>copy!=='/foreign.app',
  isRunning:copy=>copy==='/running.app',
  verify:copy=>{if(copy!=='/fixed.app')throw Error('certificate differs');},
  registry:{unregister:()=>{},unregisterExtension:ext=>extRemoved.push(ext),register:app=>appRegistered.push(app)},
 });
 assert.deepEqual(extRemoved,[
  '/state/old.bundle/Contents/PlugIns/CindyAgentActivity.appex',
  '/missing.app/Contents/PlugIns/CindyAgentActivity.appex',
 ]);
 assert.deepEqual(appRegistered,['/fixed.app']);
 assert.equal(reconciled.results.filter(r=>r.kind==='extension' && r.state==='retained').length,2);
 assert.equal(reconciled.ok,false);
});

test('late Forge build cannot open a fixed app after its waiter or supervisor gave up', async t => {
  const {assertPersonalLaunchActive} = await import('../personal-build/macos-app-launch.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-cancelled-launch-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const status = path.join(dir, 'startup.json');
  const env = {CINDY_PERSONAL_FIXED_APP:'/tmp/fixed.app', CINDY_PERSONAL_MONITOR_DIR:dir,
    CINDY_PERSONAL_GENERATION:'g1', XDT_DESKTOP_DEV_STARTUP_STATUS_FILE:status};
  fs.writeFileSync(status, '{"state":"pending"}');
  assert.doesNotThrow(() => assertPersonalLaunchActive(env));
  fs.writeFileSync(status, '{"state":"abandoned"}');
  assert.throws(() => assertPersonalLaunchActive(env), /timed out/);
  fs.unlinkSync(status);
  assert.doesNotThrow(() => assertPersonalLaunchActive(env));
  fs.writeFileSync(path.join(dir,'cancelled.json'), '{"generation":"g1"}');
  assert.throws(() => assertPersonalLaunchActive(env), /cancelled/);
  assert.doesNotThrow(() => assertPersonalLaunchActive({...env,CINDY_PERSONAL_FIXED_APP:undefined}));
});
