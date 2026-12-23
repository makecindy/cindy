import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { inventory } from './verify-candidate.mts';

const denied = 'throw Error("Disabled in qualification process")';
const ports: Record<string, string> = {
  readClaudeSubscriptionState: 'return {cliLoggedIn:false,allowed:false,connected:false}',
  createHostChromiumProbe: 'return async()=>({available:false,code:"CHROMIUM_START_FAILED"})',
  invokeSnapshotCodec: denied, createNativeCredentialCodec: denied, readLinuxKeyringSecret: denied,
  openSystemBrowser: denied, createHostPowerMonitor: denied,
  createChromiumProxyHelper: 'return {warmUp:async()=>{},close:async()=>{},state:()=>"unavailable",resolveProxy:async()=>"DIRECT"}',
  startHostSystemProxySettings: 'return',
};
const codec = `{encrypt:s=>Buffer.from('qualification:'+s).toString('base64'),decrypt:s=>{
  const v=Buffer.from(s,'base64').toString();if(!v.startsWith('qualification:'))throw Error('unrecognized fixture');return v.slice(14)}}`;
const auth = `async (input,init,admit)=>{admit?.();const p=new URL(input).pathname;
  const membership={id:'qualification-owner',kind:'personal',role:'owner',displayName:'Fixture',email:null,orgId:null,orgName:null};
  if(p==='/api/me')return Response.json({membership,passportId:'fixture',identities:[membership]});
  if(p==='/api/auth/refresh' && JSON.parse(init.body).refreshToken==='qualification')
    return Response.json({membership,accessToken:'qualification',refreshToken:'qualification'});
  throw Error('Unapproved fixture request')}`;

export function instrumentHost(source: string) {
  const ast = ts.createSourceFile('host.mjs', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const edits: { start: number; end: number; text: string }[] = [];
  const seen = new Set<string>();
  function replace(key: string, start: number, end: number, text: string) {
    assert(!seen.has(key), 'Ambiguous bundled port: ' + key);
    seen.add(key); edits.push({ start, end, text });
  }
  for (const s of ast.statements) {
    if (ts.isFunctionDeclaration(s) && s.name && s.body) {
      const key = s.name.text;
      const start = s.body.getStart(ast) + 1;
      if (Object.hasOwn(ports, key)) replace(key, start, s.body.end - 1, ports[key]);
      if (key === 'createCredentialStore') {
        const parameter = s.parameters[0].name;
        assert(ts.isIdentifier(parameter));
        assert.match(parameter.text, /^options\d*$/);
        replace(key, start, start, parameter.text + '={...' + parameter.text + ',codec:' + codec + '};');
      }
    }
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
      if (d.name.getText(ast) === 'hostAuthFetch' && d.initializer) replace('hostAuthFetch', d.initializer.getStart(ast), d.initializer.end, auth);
    }
  }
  for (const key of [...Object.keys(ports), 'createCredentialStore', 'hostAuthFetch']) assert(seen.has(key), 'Missing bundled port: ' + key);
  for (const e of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, e.start) + e.text + source.slice(e.end);
  return source;
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
export async function prepareCopy(original: string, bundle: string, state: string, digest: string) {
  assert.equal((await inventory(original)).digest, digest);
  for (const s of [original, state, path.dirname(bundle)]) assert.equal(fs.realpathSync(s), s);
  assert(![state, bundle].some(s => s === original || s.startsWith(original + '/')));
  const bin = path.join(bundle, 'bin/node'), main = path.join(bundle, 'bin/host.mjs');
  fs.mkdirSync(bundle, { mode: fs.statSync(original).mode & 0o777 });
  fs.cpSync(original, bundle, { recursive: true, verbatimSymlinks: true, filter(source) {
    if (fs.lstatSync(source).isSymbolicLink()) {
      const relative = path.relative(original, source);
      assert(/^resources\/(chromium|credential-runtime)\//.test(relative), 'Unexpected link in qualification payload');
    }
    return true;
  } });
  assert.equal((await inventory(bundle)).digest, digest, 'Copied payload differs');
  const code = instrumentHost(fs.readFileSync(main, 'utf8'));
  const machineId = fs.realpathSync(createRequire(main).resolve('node-machine-id'));
  assert(machineId.startsWith(path.join(bundle, 'node_modules', 'node-machine-id') + path.sep));
  const privateDir = path.join(state, 'runtime');
  fs.mkdirSync(privateDir, { mode: 0o700 });
  const tmp = path.join(privateDir, 'tmp');
  fs.mkdirSync(tmp, { mode: 0o700 });
  const sb = JSON.stringify;
  const policy = `(version 1)(deny default)(allow process-exec (literal ${sb(bin)}))(allow process-info* sysctl-read)
(allow file-read* (subpath ${sb(bundle)}) (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/urandom") (literal "/dev/null"))
(allow file-read* file-write* (subpath ${sb(privateDir)}))(allow file-read-metadata)
(allow file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (literal ${sb(bin)})
(subpath ${sb(path.join(bundle,'node_modules/better-sqlite3'))}) (literal ${sb(path.join(bundle,'resources/native/vec0.dylib'))}))
(allow network-bind network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))`;
  fs.writeFileSync(main, code);
  fs.writeFileSync(machineId, 'module.exports = { machineIdSync: () => "qualification-physical" };\n');
  fs.writeFileSync(path.join(bundle, 'qualification.sb'), policy);
  const guard = path.join(bundle, 'bin/qualification.cjs');
  fs.writeFileSync(guard, `const cp=require('node:child_process'),fs=require('node:fs');
if(!process.permission || process.permission.has('child') || process.permission.has('worker'))throw Error('Unconfined process');
for(const k of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])cp[k]=()=>{
fs.appendFileSync(process.env.HOME+'/denials','x');throw Error('Process creation forbidden')};
require('node:module').syncBuiltinESMExports();
if(process.argv[2]==='serve')setInterval(()=>{try{const e=JSON.parse(fs.readFileSync(process.env.CINDY_HOST_DATA_DIR+'/host-endpoint.json'));
if(e.pid===process.pid && fs.readFileSync(process.env.HOME+'/crash-instance','utf8')===e.instanceId)process.exit(42);
}catch(err){if(err.code!=='ENOENT')throw err}},500).unref();`);
  const args = ['/usr/bin/sandbox-exec','-f',path.join(bundle,'qualification.sb'),bin,'--permission','--allow-addons',
    '--allow-fs-read='+bundle,'--allow-fs-read='+privateDir,'--allow-fs-write='+privateDir,'--require',guard,main];
  const launcher = path.join(bundle, 'cindy-host');
  const originalLauncher = fs.readFileSync(launcher, 'utf8');
  const entry = 'exec "$HOST_ROOT/bin/node" "$HOST_ROOT/bin/host.mjs" "$@"';
  assert(originalLauncher.trimEnd().endsWith(entry), 'Unknown package launcher');
  fs.writeFileSync(launcher, originalLauncher.trimEnd().slice(0, -entry.length) + 'exec /usr/bin/env -i ' + [
    'PATH=/usr/bin:/bin', 'LANG=zh_CN.UTF-8', 'HOME='+privateDir, 'TMPDIR='+tmp, 'CINDY_HOST_DATA_DIR='+path.join(privateDir,'profile'),
    'CINDY_HOST_APP_DATA_DIR='+path.join(privateDir,'app-data'), 'CINDY_HOST_PORT=0', 'XDT_DEVICE_ID_OVERRIDE=qualification',
    ...args].map(quote).join(' ') + ' "$@"\n');
  const credentials = path.join(privateDir, 'profile/safe-storage');
  fs.mkdirSync(credentials, { recursive: true, mode: 0o700 });
  const record = {version:1,realm:JSON.parse(fs.readFileSync(path.join(bundle,'release.json'),'utf8')).region,refreshToken:'qualification'};
  fs.writeFileSync(path.join(credentials,'cindy_auth_session_v1.enc'), Buffer.from('qualification:'+JSON.stringify(record)).toString('base64'));
  return (await inventory(bundle)).digest;
}
