import { isMcpAppOpenRejectedBeforeAllocation } from './mcpAppViewSlots.js';
import type { McpAppDocument } from './mcpApps.js';

type Sdk = NonNullable<McpAppDocument['sdk']>;
export function mcpAppSdkCacheText(sdk: Sdk): string {
  const addon = sdk.addons?.['cindy/view-state'];
  const composer = sdk.addons?.['cindy/composer-attachment'];
  return composer
    ? JSON.stringify([sdk.source, addon?.source ?? null, addon?.reactSource ?? null, composer.source])
    : JSON.stringify([sdk.source, addon?.source ?? null, addon?.reactSource ?? null]);
}

export const MCP_APP_HTML_CACHE_MIN_CHARS = 16 * 1024;
const MAX_ENTRIES = 8;
const MAX_CHARS = 4 * 1024 * 1024;

class PeerCache<T> {
  private readonly entries = new Map<string, { peer: string; hash: string; value: T; chars: number }>();
  private chars = 0;
  clear(): void { this.entries.clear(); this.chars = 0; }
  offered(peer: string): Map<string, T> {
    return new Map([...this.entries.values()].filter(entry => entry.peer === peer).map(entry => [entry.hash, entry.value]));
  }
  touch(peer: string, hash: string): void {
    const key = JSON.stringify([peer, hash]);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
  }
  set(peer: string, hash: string, value: T, chars: number): void {
    const key = JSON.stringify([peer, hash]);
    this.chars -= this.entries.get(key)?.chars ?? 0;
    this.entries.delete(key);
    this.entries.set(key, { peer, hash, value, chars });
    this.chars += chars;
    while (this.entries.size > MAX_ENTRIES || this.chars > MAX_CHARS) {
      const oldest = this.entries.keys().next().value!;
      this.chars -= this.entries.get(oldest)!.chars;
      this.entries.delete(oldest);
    }
  }
}

export class McpAppSdkCache {
  private owner: unknown = Symbol();
  private readonly sdks = new PeerCache<Sdk>();
  private readonly pages = new PeerCache<string>();
  constructor(private readonly digest: (text: string) => string | Promise<string>) {}

  private async hash(text: string): Promise<string | undefined> {
    if (text.length > MAX_CHARS) return;
    try {
      const hash = await this.digest(text);
      return /^[a-f0-9]{64}$/.test(hash) ? hash : undefined;
    } catch { return; }
  }

  async open(
    owner: unknown, peer: string, request: Record<string, unknown>,
    send: (input: Record<string, unknown>) => Promise<unknown>, assertCurrent: () => void,
    unusedFallbackSlot?: () => void,
  ): Promise<McpAppDocument> {
    assertCurrent();
    const { htmlCacheHashes: _untrusted, ...input } = request;
    if (this.owner !== owner) { this.sdks.clear(); this.pages.clear(); this.owner = owner; }
    const offeredSdks = this.sdks.offered(peer);
    const offeredPages = input.op === 'open' ? this.pages.offered(peer) : new Map<string, string>();
    let document = await send({ ...input, sdkCacheHashes: [...offeredSdks.keys()],
      ...(offeredPages.size ? { htmlCacheHashes: [...offeredPages.keys()] } : {}) }) as McpAppDocument;
    assertCurrent();
    const cachedSdk = document.sdkRef !== undefined ? offeredSdks.get(document.sdkRef) : undefined;
    const cachedHtml = document.htmlRef !== undefined ? offeredPages.get(document.htmlRef) : undefined;
    if ((!document.sdk && document.sdkRef !== undefined && !cachedSdk) ||
        (document.htmlRef !== undefined && cachedHtml === undefined)) {
      await send({ op: 'teardown', viewId: document.viewId });
      try {
        assertCurrent();
        document = await send({ ...input, sdkCacheHashes: [] }) as McpAppDocument;
      } catch (error) {
        if (isMcpAppOpenRejectedBeforeAllocation(error)) unusedFallbackSlot?.();
        throw error;
      }
      assertCurrent();
      if ((!document.sdk && document.sdkRef !== undefined) || document.htmlRef !== undefined) {
        await send({ op: 'teardown', viewId: document.viewId });
        unusedFallbackSlot?.();
        throw new Error('MCP_APP_INVALID_DOCUMENT');
      }
    } else {
      if (!document.sdk && cachedSdk) document = { ...document, sdk: cachedSdk };
      if (cachedHtml !== undefined) {
        this.pages.touch(peer, document.htmlRef!);
        document = { ...document, html: cachedHtml };
      }
    }
    if (document.sdk && document.sdk !== cachedSdk && typeof document.sdk.source === 'string') {
      const addon = document.sdk.addons?.['cindy/view-state'];
      const composer = document.sdk.addons?.['cindy/composer-attachment'];
      const sdk: Sdk = Object.freeze({ source: document.sdk.source, ...(addon &&
        typeof addon.source === 'string' && typeof addon.reactSource === 'string' ? {
          addons: Object.freeze({
            'cindy/view-state': Object.freeze({ source: addon.source, reactSource: addon.reactSource }),
            ...(composer && typeof composer.source === 'string' ? { 'cindy/composer-attachment': Object.freeze({ source: composer.source }) } : {}),
          }),
        } : {}) });
      const text = mcpAppSdkCacheText(sdk);
      const hash = await this.hash(text);
      assertCurrent();
      if (hash && this.owner === owner) this.sdks.set(peer, hash, sdk, text.length);
    }
    const html = document.html;
    if (input.op === 'open' && cachedHtml === undefined && typeof html === 'string' && html.length >= MCP_APP_HTML_CACHE_MIN_CHARS) {
      const hash = await this.hash(html);
      assertCurrent();
      if (hash && this.owner === owner) this.pages.set(peer, hash, html, html.length);
    }
    const { sdkRef: _sdkRef, htmlRef: _htmlRef, ...rest } = document;
    return rest;
  }
}
