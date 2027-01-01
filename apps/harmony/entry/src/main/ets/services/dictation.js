import audio from '@ohos.multimedia.audio';
import util from '@ohos.util';
import speechRecognizer from '@hms.ai.speechRecognizer';
import { isAudioInterruption, requestMicrophonePermission } from './audioAccess';

export function dictation(ctx, update, complete) {
  const id = util.generateRandomUUID(true);
  let engine, mic, ended = false, finishing = false, partial = '', finalText = '';
  let remainder = new Uint8Array(0), timer;
  const recognizedText = () => (finalText + partial).trim();
  async function releaseCapturer(captured) {
    if (!captured) return;
    try { captured.off?.('audioInterrupt'); } catch {}
    try { captured.off?.('readData'); } catch {}
    try { await captured.stop(); } catch {}
    try { await captured.release(); } catch {}
  }
  async function releaseMic() {
    const captured = mic;
    mic = null;
    await releaseCapturer(captured);
  }
  function end(text, error) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    releaseMic();
    if (engine) {
      try { engine.cancel(id); } catch {}
      try { engine.shutdown(); } catch {}
    }
    complete(text, error);
  }
  function finish() {
    if (ended || finishing) return;
    if (!engine || (!mic && !recognizedText())) { end('',''); return; }
    finishing = true;
    clearTimeout(timer);
    releaseMic();
    update('正在转写');
    try {
      engine.finish(id);
      if (!ended) timer = setTimeout(() => end(recognizedText(), '语音识别超时，请重试'), 8000);
    } catch { end(recognizedText(), '无法完成语音识别'); }
  }
  async function start() {
    const permission = await requestMicrophonePermission(ctx, () => !ended);
    if (ended) return;
    if (permission !== 'granted') throw new Error('请在系统设置中允许 Cindy 使用麦克风');
    timer = setTimeout(() => end(recognizedText(), '设备未能启动离线语音识别'), 15000);
    const created = await speechRecognizer.createEngine({ language: 'zh-CN', online: 1 });
    if (ended) { created.shutdown(); return; }
    engine = created;
    engine.setListener({
      onStart: () => { if (!ended && !finishing) beginCapture().catch(() => end(recognizedText(), '麦克风无法录音')); },
      onEvent() {},
      onResult: (sid, result) => {
        if (sid !== id || ended) return;
        partial = result.result || '';
        if (result.isFinal) { finalText += partial; partial = ''; }
        update(finishing ? '正在转写' : '录音中', finalText + partial);
      },
      onComplete: sid => { if (sid === id) end(finalText + partial, finalText || partial ? '' : '没有识别到语音'); },
      onError: (sid, code) => { if (sid === id) end(recognizedText(), '语音识别不可用（' + code + '）'); }
    });
    engine.startListening({ sessionId: id, audioInfo: { audioType: 'pcm', sampleRate: 16000, soundChannel: 1, sampleBit: 16 } });
  }
  async function beginCapture() {
    const source = await audio.createAudioCapturer({ streamInfo: { samplingRate: 16000, channels: 1,
      sampleFormat: audio.AudioSampleFormat.SAMPLE_FORMAT_S16LE, encodingType: audio.AudioEncodingType.ENCODING_TYPE_RAW },
      capturerInfo: { source: audio.SourceType.SOURCE_TYPE_VOICE_RECOGNITION, capturerFlags: 0 } });
    if (ended || finishing) { await releaseCapturer(source); return; }
    try {
      source.on('audioInterrupt', event => {
        if (!ended && !finishing && isAudioInterruption(audio, event)) end(recognizedText(), '录音已中断');
      });
      source.on('readData', buffer => {
        if (ended || finishing) return;
        const bytes = new Uint8Array(remainder.length + buffer.byteLength);
        bytes.set(remainder); bytes.set(new Uint8Array(buffer), remainder.length);
        let i = 0;
        try { for (; i + 640 <= bytes.length; i += 640) engine.writeAudio(id, bytes.slice(i,i+640)); }
        catch { end(recognizedText(), '录音已中断'); return; }
        remainder = bytes.slice(i);
      });
      if (ended || finishing) { await releaseCapturer(source); return; }
      await source.start();
    } catch (error) {
      await releaseCapturer(source);
      throw error;
    }
    if (ended || finishing) { await releaseCapturer(source); return; }
    mic = source;
    update('录音中'); clearTimeout(timer); timer = setTimeout(finish, 58000);
  }
  start().catch(error => end(recognizedText(), typeof error?.code === 'number' ? '设备离线语音不可用（' + error.code + '）' : error.message || '设备离线语音不可用'));
  return { cancel: () => end('',''), finish };
}
