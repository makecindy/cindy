import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const mode=process.argv[2];if(!['package','make'].includes(mode))throw Error('Expected package or make');
// Match package.json prepackage/prebuild before the actual Forge launcher. No publish command.
let active;
process.on('SIGTERM',()=>{active?.kill('SIGTERM');process.exitCode=143;});
for(const [script,args] of [['../build-remote-bundles.mjs',[]],['../forge-cli.mjs',[mode]]]){
 const result=await new Promise((resolve,reject)=>{active=spawn(process.execPath,[fileURLToPath(new URL(script,import.meta.url)),...args],{stdio:'inherit',windowsHide:true});active.once('error',reject);active.once('exit',(code,signal)=>resolve({code,signal}));});
 if(result.code!==0||result.signal){process.exitCode=result.code??143;break;}
 if(process.exitCode)break;
}
