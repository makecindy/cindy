export async function completeSnapshot(observed, call) {
  if (!observed.snapshotPreview && !observed.fullResult) return observed;
  const { id, chars } = observed.fullResult ?? {};
  if (!id || !Number.isSafeInteger(chars) || chars <= 0 || chars > 2_000_000) throw new Error('快照原文句柄无效');
  const chunks = [];
  for (let offset = 0; offset < chars;) {
    const page = await call({ action: 'readResult', resultId: id, offset, maxChars: 12_000 });
    const end = offset + (typeof page.text === 'string' ? page.text.length : 0);
    if (!page.ok || page.resultId !== id || page.offset !== offset || page.chars !== chars || end <= offset || end > chars ||
        page.nextOffset !== (end === chars ? null : end)) throw new Error('快照原文分段不完整');
    chunks.push(page.text);
    offset = end;
  }
  const original = JSON.parse(chunks.join(''));
  if (original.ok !== true || original.action !== 'snapshot' || typeof original.data?.snapshot !== 'string') throw new Error('快照原文格式错误');
  return original;
}

export function navigationRef(observed, step) {
  const lines = (observed.data?.snapshot ?? '').split('\n');
  const matches = Object.entries(observed.data?.refs ?? {}).filter(([id, ref]) => {
    if (ref.role !== step.role || ref.name !== step.name) return false;
    if (!step.href) return true;
    const line = lines.findIndex((t) => t.includes(`[ref=${id}]`));
    return line >= 0 && lines[line + 1]?.trim() === `- /url: ${step.href}`;
  });
  if (matches.length !== 1) throw new Error(`导航控件不唯一或缺失：${step.name}`);
  return matches[0][0];
}
