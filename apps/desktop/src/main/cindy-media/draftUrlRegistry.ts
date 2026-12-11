import type { WebContents } from 'electron';

const registry = new Map<number, string[]>();
const hooked = new Set<number>();

export function reportDraftUrls(sender: WebContents, urls: string[]): void {
  if (!Array.isArray(urls)) return;
  const id = sender.id;
  registry.set(
    id,
    urls.filter((u): u is string => typeof u === 'string').slice(0, 1000),
  );
  if (!hooked.has(id)) {
    hooked.add(id);
    sender.once('destroyed', () => {
      registry.delete(id);
      hooked.delete(id);
    });
  }
}

export function getAllRegisteredDraftUrls(): string[] {
  const urls: string[] = [];
  for (const list of registry.values()) urls.push(...list);
  return urls;
}

export function resetDraftUrlRegistry(): void {
  registry.clear();
  hooked.clear();
}
