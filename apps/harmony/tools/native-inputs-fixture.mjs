import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

export async function nativeInputs(name) {
  const modules = {
    '@ohos.bundle.bundleManager': 'export default globalThis.nativeInputTest.bundleManager;',
    '@hms.core.push.pushService': 'export default globalThis.nativeInputTest.push;',
    '@ohos.notificationManager': 'export default globalThis.nativeInputTest.notification;',
    '@hms.collaboration.systemShare': 'export default {getSharedData:async want=>({getRecords:()=>want.records})};',
    './platform': 'export const { request, readSession, saveSession, sessionKeys, notificationPreferences }=globalThis.nativeInputTest;',
    './nativeMedia': 'export let cleanStaging,cleanExpiredShares,pickFile,uploadFile,uploadPublicAvatarFile,stageFilePreview,readPreviewBytes,downloadFilePreview;',
    './dictation': 'export let dictation;',
    './callAudio': 'export let callAudio, callPermission;',
    './sso': 'export function receiveWant(){}',
    './protocol.generated': "export const deviceLinkApiBaseUrl='https://test.invalid', chatApiBaseUrl='https://chat.test.invalid';export let buildLegacyAttachmentOssRef; export const parseSharedTaskPeer=()=>null; export const parseSharedTaskInvitationIntent=value=>null;export const parseAgentNetSharingInvitation=value=>null;"
  };
  const files = await build({entryPoints:[fileURLToPath(new URL('../entry/src/main/ets/services/nativeEntry.js',import.meta.url))],
    bundle:true, write:false, format:'esm', plugins:[{name:'native-input-test',setup(b) {
      b.onResolve({filter:/.*/},a=>a.path in modules?{namespace:'port',path:a.path}:null);
      b.onLoad({filter:/.*/,namespace:'port'},a=>({contents:modules[a.path]}));
    }}]});
  return import('data:text/javascript;base64,' + Buffer.from(files.outputFiles[0].text).toString('base64') + '#' + name);
}
