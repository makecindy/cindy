import { relative, sep } from 'node:path';

type Event = { type: string; data: { file?: string; name?: string; nesting?: number; details?: { duration_ms: number } } };
export default async function* report(events: AsyncIterable<Event>) {
  for await (const { type, data } of events) {
    if (type !== 'test:complete' || !data.file || data.nesting !== 0) continue;
    const file = relative(process.cwd(), data.file).split(sep).join('/');
    const ms = Math.round(data.details?.duration_ms ?? 0);
    if (file === data.name?.replaceAll('\\', '/') && ms >= 1000) yield `${file}\t${ms}\n`;
  }
}
