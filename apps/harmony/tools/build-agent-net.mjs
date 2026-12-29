import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const sdk=process.env.DEVECO_SDK_HOME || process.env.OHOS_SDK_HOME;
if (!sdk) throw Error('Set DEVECO_SDK_HOME to the DevEco Studio SDK directory');
const target='aarch64-unknown-linux-ohos';
const native=['default/openharmony/native','openharmony/native','native',''].map(part=>resolve(sdk,part))
  .find(dir=>existsSync(resolve(dir,'llvm/bin')));
if (!native) throw Error('The HarmonyOS native SDK is required for Agent-Net');
const bin=resolve(native,'llvm/bin');
const tool=name=>resolve(bin,name+(process.platform==='win32'?'.exe':''));
const rust=resolve(root,'packages/agent-net-native');
const build=resolve(root,'apps/harmony/build/agent-net');
const destination=resolve(root,'apps/harmony/entry/libs/arm64-v8a/libcindy_agent_net.so');
const opts={cwd:rust,stdio:'inherit',env:{...process.env,
  CC_aarch64_unknown_linux_ohos:tool(target+'-clang'),
  AR_aarch64_unknown_linux_ohos:tool('llvm-ar'),
  CARGO_TARGET_AARCH64_UNKNOWN_LINUX_OHOS_LINKER:tool(target+'-clang')}};
execFileSync(process.env.CARGO || 'cargo',['build','--locked','--release','--target',target,'--target-dir',build,'--lib'],opts);
mkdirSync(dirname(destination),{recursive:true});
execFileSync(tool(target+'-clang++'),['-std=c++17','-shared','-fPIC','-O2','-fvisibility=hidden','-static-libstdc++',
  '-I',resolve(rust,'include'),resolve(root,'apps/harmony/entry/src/main/cpp/agent_net.cpp'),
  resolve(build,target,'release/libcindy_agent_net_native.a'),'-Wl,--exclude-libs,ALL','-Wl,--no-undefined',
  '-lace_napi.z','-ldl','-lm','-o',destination],opts);
