export default async function* reporter(source) {
  for await (const event of source) {
    if ((event.type !== 'test:pass' && event.type !== 'test:fail') || event.data.nesting !== 0) continue;
    yield JSON.stringify({ name: event.data.name, ms: event.data.details?.duration_ms ?? 0, fail: event.type === 'test:fail' }) + '\n';
  }
}
