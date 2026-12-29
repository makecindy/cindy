import type { WebContents } from 'electron';
import { LIVE_SCREEN_REPLY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import type { PluginLiveScreenViews } from './pluginViews.js';

type Origin = { id: string; signal: AbortSignal };
type Binding = { sender: WebContents; document: Origin; stream: AbortSignal; identity: string; close(): void };

export function createPluginScreenRelay(
  views: Pick<PluginLiveScreenViews, 'bindHostIdentity' | 'relayHost' | 'handle' | 'invalidate'>,
  document: (sender: WebContents) => Origin | undefined,
  proxy: () => Pick<HostIpcProxy, 'invoke'> | undefined,
) {
  const bindings = new Map<string, Binding>();
  return async (sender: WebContents, payload: unknown, stream?: AbortSignal) => {
    if (!stream || stream.aborted || !payload || typeof payload !== 'object') return;
    const { key, requestId, request, identity, retire } = payload as Record<string, unknown>;
    if (typeof key !== 'string' || !key || key.length > 64) return;
    const instance = 'host-view:' + key;
    const origin = document(sender);
    const client = proxy();
    if (!origin || origin.signal.aborted || !client) return;
    const old = bindings.get(key);
    if (old && (old.sender !== sender || old.document.signal !== origin.signal || old.stream !== stream)) return;
    if (retire === true) return old?.close();
    if (typeof identity !== 'string' || !identity || typeof requestId !== 'string' || !requestId ||
        (old && old.identity !== identity)) return;
    const current = () => !stream.aborted && !origin.signal.aborted && !sender.isDestroyed() &&
      client === proxy() && document(sender)?.signal === origin.signal && sender === views.relayHost();
    const reply = (body: object) => client.invoke(LIVE_SCREEN_REPLY_IPC, [{ key, ...body }], origin);
    if (!current()) {
      await reply({ requestId, result: { ok: false, errorCode: 'HOST_NOT_READY' } });
      return;
    }
    if (!old) {
      const close = () => {
        bindings.delete(key);
        stream.removeEventListener('abort', close);
        origin.signal.removeEventListener('abort', close);
        release();
        views.invalidate(instance);
      };
      const release = views.bindHostIdentity(instance, identity, current, ended => {
        if (current()) void reply({ ended }).catch(close);
      });
      bindings.set(key, { sender, document: origin, stream, identity, close });
      stream.addEventListener('abort', close, { once: true });
      origin.signal.addEventListener('abort', close, { once: true });
    }
    const binding = bindings.get(key)!;
    try {
      const result = await views.handle(instance, request);
      if (bindings.get(key) !== binding) return;
      if (!current() || await reply({ requestId, result }) !== true) binding.close();
    } catch {
      binding.close();
    }
  };
}
