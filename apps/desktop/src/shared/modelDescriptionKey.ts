import { BUNDLED_CATALOG, classifyModel } from '@cindy/model-providers';
import { stripFlattenedVendor } from '@cindy/model-providers/model-identity';

const bareKimiCodeId = /^k3(?:\.\d+)?(?:-|$)/;

const families: ReadonlyArray<readonly [RegExp, string]> = [
  [/^gpt-.*\[1m\]$/, 'longContext'],
  [/^gpt-.*-cyber(?:-|$)/, 'security'],
  [/^gpt-.*-astra(?:-|$)/, 'research'],
  [/^gpt-.*(?:-luna|-mini|-nano|-spark)(?:-|$)/, 'quickCoding'],
  [/^(?:gpt-.*-pro(?:-|$)|o[134](?:-|$))/, 'reasoning'],
  [/^gpt-/, 'coding'],
  [/^claude-fable-/, 'sustainedWork'],
  [/^claude-opus-/, 'complexWork'],
  [/^claude-sonnet-/, 'everydayWork'],
  [/^claude-haiku-/, 'quickAnswers'],
  [/^claude-/, 'everydayWork'],
  [/^gemini-.*flash-lite/, 'shortTasks'],
  [/^gemini-.*flash/, 'everydayWork'],
  [/^gemini-/, 'research'],
  [/^deepseek-.*(?:-vision|-vl)/, 'everydayWork'],
  [/^deepseek-.*-flash(?:-|$)/, 'everydayWork'],
  [/^deepseek-/, 'reasoning'],
  [/^qwen(?:\d|[-/])/, 'writingAndCoding'],
  [/^kimi-.*-code(?:-|$)/, 'coding'],
  [bareKimiCodeId, 'coding'],
  [/^kimi-/, 'readingAndWriting'],
  [/^glm-/, 'writingAndCoding'],
  [/^(?:doubao-)?seed-\d/, 'everydayWork'],
  [/^(?:hy\d|hunyuan(?:-|\d))/, 'readingAndWriting'],
  [/^minimax-/, 'coding'],
  [/^mimo-.*-flash(?:-|$)/, 'everydayWork'],
  [/^mimo-/, 'reasoning'],
  [/^(?:spark-x|xing|seed-oss-)\d/, 'everydayWork'],
  [/^ling-.*flash(?:-|$)/, 'quickAnswers'],
  [/^longcat-/, 'reasoning'],
  [/^paddleocr-vl(?:-|$)/, 'readingAndWriting'],
  [/^gui-plus(?:-|$)/, 'reasoning'],
  [/^step-.*-flash(?:-|$)/, 'quickAnswers'],
  [/^step-\d/, 'reasoning'],
  [/^stepaudio-\d+(?:\.\d+)*-realtime$/, 'realtime'],
  [/^(?:stepaudio-\d+(?:\.\d+)*-chat|step-audio-(?:\d|r\d))/, 'everydayWork'],
  [/^macaron-.*-coding(?:-|$)/, 'coding'],
  [/^(?:macaron-v\d|gemma[-:]?\d|ling-\d|xsparkx\d)/, 'everydayWork'],
  [/^xopkimi.*code$/, 'coding'],
  [/^xopkimi/, 'readingAndWriting'],
  [/^(?:xopglm|x(?:op\d*|s)?qwen)/, 'writingAndCoding'],
  [/^(?:xophunyuan|xoppaddleocr|xopdeepseekocr)/, 'readingAndWriting'],
  [/^xopdeepseek.*flash/, 'everydayWork'],
  [/^(?:xopdeepseek|xdeepseekr|nemotron-\d|mistral-large-\d)/, 'reasoning'],
  [/^x(?:op)?minimaxm\d/, 'coding'],
  [/^(?:beam|ergo|inkling-2-small)$/, 'everydayWork'],
  [/^tongyi-(?:intent-detect|xiaomi-analysis)(?:-|$)/, 'reasoning'],
  [/^unisound-u\d/, 'everydayWork'],
  [/^muse-spark-/, 'everydayWork'],
  [/^muse-wonder-/, 'complexWork'],
  [/^grok-(?:build|code)-/, 'coding'],
  [/^grok-/, 'reasoning'],
  [/^agnes-video-\d/, 'video'],
  [/^agnes-.*-flash(?:-|$)/, 'everydayWork'],
  [/^agnes-/, 'reasoning'],
];

const categoryKeys: Readonly<Record<string, string>> = {
  image: 'image', video: 'video', tts: 'speech', stt: 'transcription',
  realtime: 'realtime', embedding: 'embedding', compression: 'compression',
};

const xdRouteIds = new Set(
  BUNDLED_CATALOG.modelRegistry?.models
    .filter(({ id }) => id.startsWith('xd/'))
    .flatMap(({ routes }) => routes.map(({ modelId }) => modelId.toLowerCase())),
);

function familyDescriptionKey(id: string): string | undefined {
  return families.find(([pattern]) => pattern.test(id))?.[1];
}

export function modelDescriptionKey(model: { id: string; group?: string; mode?: string }): string | undefined {
  if ((model.id === 'auto' || model.id === 'xd/auto') &&
      (model.mode === undefined || model.mode === 'chat' || model.mode === 'responses')) {
    return 'automaticRouting';
  }
  const inferredCategory = classifyModel({ id: model.id, mode: model.mode });
  const category = model.mode !== undefined || Object.hasOwn(categoryKeys, inferredCategory)
    ? inferredCategory : classifyModel(model);
  if (Object.hasOwn(categoryKeys, category)) return categoryKeys[category];
  if (category === 'other' || category === 'audio' || category === 'decision') return undefined;
  const id = model.id.toLowerCase().split('/').at(-1) ?? '';
  const exact = familyDescriptionKey(id);
  if (exact || !model.id.startsWith('xd/')) return exact;
  const routed = stripFlattenedVendor(id, (candidate, vendor) =>
    xdRouteIds.has(`${vendor}/${candidate}`) && familyDescriptionKey(candidate) !== undefined);
  if (routed !== id) return familyDescriptionKey(routed);
  const unflattened = stripFlattenedVendor(id, (candidate) => familyDescriptionKey(candidate) !== undefined);
  if (bareKimiCodeId.test(unflattened)) {
    const fullKimiId = stripFlattenedVendor(id, (candidate) => candidate === `kimi-${unflattened}`);
    if (fullKimiId !== id) return familyDescriptionKey(fullKimiId);
  }
  return familyDescriptionKey(unflattened);
}
