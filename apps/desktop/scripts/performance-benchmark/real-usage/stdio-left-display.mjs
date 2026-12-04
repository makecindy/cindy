import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const passivePages=new WeakSet();
export const registerPassivePage=page=>passivePages.add(page);
export const isPassivePage=page=>passivePages.has(page);
const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const leftScript=fileURLToPath(new URL('./stdio-left-display.py',import.meta.url));
const capability='cindy-stdio-left-main-v1';

function readNative(args, allowRefusal=false) {
  const result=spawnSync('python',[leftScript,...args],{encoding:'utf8',windowsHide:true,timeout:10000});
  if(result.error)throw result.error;
  if(result.status!==0 && !(allowRefusal && result.status===1 && result.stdout.trim().startsWith('{')))
    throw Error('Dedicated Win32 display/process check failed');
  return {...JSON.parse(result.stdout),eligible:result.status===0};
}
export function preparePassiveDisplay({repo,build,ownedHome,base,id,scene,mode}) {
  const expected=process.env.CINDY_BENCH_STDIO_LEFT_ASAR;
  if(expected===undefined)return null;
  assert(process.platform==='win32' && uuid.test(id) && /^[a-f\d]{64}$/.test(expected) &&
    expected===build.asarSha256 && ownedHome && process.env.LOCALAPPDATA,'Left-screen package/profile identity mismatch');
  const prep=!scene && path.basename(base)==='account';
  assert(prep || ['codex-native-stdio','claude-native-stdio'].includes(scene),'Unsupported left-screen scene');
  assert(['open','turn','status','close'].includes(mode),'Unsupported left-screen UI operation');
  const canonical=fs.realpathSync.native(ownedHome);
  const dedicated=fs.realpathSync.native(path.join(process.env.LOCALAPPDATA,'CindyPerformance','account-profiles'));
  assert(uuid.test(path.basename(canonical)) && path.relative(dedicated,path.dirname(canonical))==='' &&
    path.relative(canonical,path.resolve(ownedHome))==='' &&
    path.relative(path.join(canonical,'profile'),fs.realpathSync.native(path.join(canonical,'profile')))==='',
    'Expected real dedicated account profile');
  if(mode!=='open')return {binding:id};
  const archive=path.join(build.packageDir,'resources/app.asar');
  const asar=createRequire(path.join(repo,'package.json'))('@electron/asar');
  const sources=asar.listPackage(archive).map(s=>s.replaceAll('\\','/').replace(/^\//,''))
    .filter(s=>/^\.vite\/build\/bootstrap-electron-[\w-]+\.js$/.test(s));
  assert(sources.length===1 && asar.extractFile(archive,path.normalize(sources[0])).includes(Buffer.from(capability)),
    'Candidate lacks packaged left-screen startup capability');
  const {monitors}=readNative([]);
  const [left]=monitors.filter(m=>!m.primary && m.device.endsWith('DISPLAY1'));
  const [x,y,right,bottom]=left.work, w=right-x,h=bottom-y;
  assert(left.dpi.every(n=>n>=48 && n<=768) && w*96/left.dpi[0]>=832 && h*96/left.dpi[1]>=632 && w<=16384 && h<=16384,'Invalid left monitor work area');
  return {binding:id,target:{x:x+Math.floor(w/2),y:y+Math.floor(h/2)},monitors};
}
export function nativePassiveReceipt({identity,exe}) {
  const parts=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?Z$/.exec(identity.createdUtc);
  assert(parts,'Invalid Windows candidate creation date');
  const ticks=(BigInt(Date.parse(parts[1]+'Z'))+11644473600000n)*10000n+
    BigInt((parts[2]??'').padEnd(7,'0'));
  return readNative(['--once','--pid',String(identity.pid),'--birth-filetime',String(ticks),'--exe',exe],true);
}
