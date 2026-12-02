const PUNCTUATION = /[\s,.!?;:'"`~()[\]{}<>《》「」『』【】、。，！？；：—…·\-_/]+/g;

const COMMAND_PHRASES = new Set([
  '结束语音',
  '结束通话',
  '退出语音',
  '退出语音模式',
  '关闭语音',
  '关闭语音模式',
  '关闭语音对话',
  '挂断',
  '挂断通话',
  '挂断语音',
  '挂断电话',
  '挂电话',
  '停止语音',
  '停止通话',
  'endvoice',
  'endcall',
  'endvoicecall',
  'stopvoice',
  'stopvoicecall',
  'exitvoicemode',
  'hangup',
]);

const FAREWELL_PHRASES = new Set([
  '拜拜',
  '好的拜拜',
  '好拜拜',
  '行拜拜',
  '再见',
  '好的再见',
  '回头见',
  '明天见',
  '晚安',
  '先这样',
  '先这样吧',
  '好了先这样',
  '没事了',
  '没别的了',
  '行先这样',
  'bye',
  'byebye',
  'goodbye',
  'seeyou',
  'goodnight',
  'thatsall',
]);

/** Match the entire recognized utterance against the mobile call controls. */
export function remoteVoiceExitIntent(raw: string): 'command' | 'farewell' | null {
  const normalized = raw.trim().toLowerCase().replace(PUNCTUATION, '');
  if (!normalized || normalized.length > 24) return null;
  if (COMMAND_PHRASES.has(normalized)) return 'command';
  if (FAREWELL_PHRASES.has(normalized)) return 'farewell';
  return null;
}
