import asset from '@ohos.security.asset';
import deviceInfo from '@ohos.deviceInfo';
import fs from '@ohos.file.fs';
import hash from '@ohos.file.hash';
import audio from '@ohos.multimedia.audio';
import http from '@ohos.net.http';
import util from '@ohos.util';
import { callPermission } from './callAudio';
import { readSession, saveSession } from './platform';
import { openSpeakerRunner } from './speakerRunner';
import { cdnBaseUrl, speakerModelCdnPath, SPEAKER_MODEL_ASSETS } from './protocol.generated';

const levels=['relaxed','standard','strict'];
const fingerprint=SPEAKER_MODEL_ASSETS.find(model=>model.role==='embedding').sha256;
const alias=owner=>new util.TextEncoder().encodeInto('cn.speaker.1.'+fingerprint.slice(0,16)+'.'+owner);
const key=owner=>new Map([[asset.Tag.ALIAS,alias(owner)]]);

async function read(owner) {
  const query=key(owner);
  query.set(asset.Tag.RETURN_TYPE,asset.ReturnType.ALL);
  try {
    const rows=await asset.query(query);
    const data=rows[0].get(asset.Tag.SECRET);
    if (data.length!==772 || data[0]!==1 || !levels[data[1]]) throw Error('INVALID_PROFILE');
    const embedding=new Float32Array(data.slice(4).buffer);
    if (!embedding.every(Number.isFinite) || !embedding.some(x=>x!==0)) throw Error('INVALID_PROFILE');
    return {embedding,level:levels[data[1]],enabled:data[2]===1};
  } catch (error) {
    if (error.code===asset.ErrorCode.NOT_FOUND) return;
    throw error;
  }
}
async function write(owner,profile) {
  const query=key(owner);
  if (!profile) {
    try { await asset.remove(query); } catch (error) { if(error.code!==asset.ErrorCode.NOT_FOUND) throw error; }
    return;
  }
  if (profile.embedding.length!==192 || !levels.includes(profile.level)) throw Error('INVALID_PROFILE');
  const data=new Uint8Array(772);
  data.set([1,levels.indexOf(profile.level),Number(profile.enabled)]);
  data.set(new Uint8Array(profile.embedding.slice().buffer),4);
  query.set(asset.Tag.SECRET,data);
  query.set(asset.Tag.ACCESSIBILITY,asset.Accessibility.DEVICE_UNLOCKED);
  query.set(asset.Tag.CONFLICT_RESOLUTION,asset.ConflictResolution.OVERWRITE);
  await asset.add(query);
}

async function verified(path,model) {
  try {
    return (await fs.stat(path)).size===model.bytes && (await hash.hash(path,'sha256')).toLowerCase()===model.sha256;
  } catch { return false; }
}
async function ensureModels(context,operation) {
  const paths=[];
  for (const model of SPEAKER_MODEL_ASSETS) {
    const path=context.cacheDir+'/speaker-'+model.sha256+'.onnx';
    if (!await verified(path,model)) {
      if (!operation) return;
      operation.guard();
      const client=http.createHttp();
      operation.cancel=()=>client.destroy();
      const tmp=path+'.'+util.generateRandomUUID(true);
      try {
        const url=cdnBaseUrl.replace(/\/+$/,'')+'/'+speakerModelCdnPath(model);
        if (!url.startsWith('https://')) throw Error('unavailable');
        const response=await client.request(url,{expectDataType:http.HttpDataType.ARRAY_BUFFER,maxLimit:model.bytes+1,
          maxRedirects:0,usingCache:false,connectTimeout:10000,readTimeout:90000});
        operation.guard();
        if (response.responseCode!==200 || !(response.result instanceof ArrayBuffer) || response.result.byteLength!==model.bytes) throw Error('network');
        const file=await fs.open(tmp,fs.OpenMode.WRITE_ONLY|fs.OpenMode.CREATE|fs.OpenMode.TRUNC);
        try {
          if (await fs.write(file.fd,response.result)!==model.bytes) throw Error('disk');
        } finally { await fs.close(file); }
        if (!await verified(tmp,model)) throw Error('checksum');
        operation.guard();
        await fs.rename(tmp,path);
      } finally {
        operation.cancel=undefined;
        client.destroy();
        await fs.unlink(tmp).catch(()=>{});
      }
    }
    paths.push({role:model.role,path});
  }
  return paths;
}

async function record(context,operation,started) {
  if (await callPermission(context)!=='granted') throw Error('permission');
  operation.guard();
  const mic=await audio.createAudioCapturer({
    streamInfo:{samplingRate:16000,channels:1,sampleFormat:audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE,
      encodingType:audio.AudioEncodingType.ENCODING_TYPE_RAW},
    capturerInfo:{source:audio.SourceType.SOURCE_TYPE_VOICE_RECOGNITION,capturerFlags:0}
  });
  const data=new Uint8Array(30*32000);
  let offset=0, timer;
  try {
    operation.guard();
    let resolve;
    const done=new Promise(finish=>{resolve=finish;});
    operation.cancel=()=>resolve(false);
    operation.finish=()=>resolve(true);
    mic.on('audioInterrupt',event=>{if (event.eventType===audio.InterruptType.INTERRUPT_TYPE_BEGIN) resolve(false);});
    mic.on('readData',buffer=>{
      const n=Math.min(data.length-offset,buffer.byteLength);
      data.set(new Uint8Array(buffer,0,n),offset);
      offset+=n;
      if (offset===data.length) resolve(true);
    });
    await mic.start();
    operation.guard();
    started();
    timer=setTimeout(operation.finish,30000);
    if (!await done) throw Error('interrupted');
    operation.guard();
    return data.slice(0,offset-offset%2).buffer;
  } finally {
    clearTimeout(timer);
    operation.cancel=operation.finish=undefined;
    try { mic.off('readData'); } catch {}
    await mic.stop().catch(()=>{});
    await mic.release().catch(()=>{});
    data.fill(0);
  }
}
const cleanupKey='cn.speaker.cleanup.1';
export const speaker={
  abiList:deviceInfo.abiList,
  read,write,ensureModels,record,open:openSpeakerRunner,
  readCleanup:()=>readSession(cleanupKey),
  saveCleanup:owners=>saveSession(owners.length ? owners : null,cleanupKey)
};
