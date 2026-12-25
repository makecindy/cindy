import { createRequire } from 'node:module';

import { WatcherHostCore, type ParcelLike } from './WatcherHostCore';
import {
  WATCHER_HOST_ENV_PARCEL_MODULE,
  type WatcherHostMessage,
  type WatcherHostRequest,
} from './protocol';

const _require = createRequire(__filename);

function loadParcel(post: (msg: WatcherHostMessage) => void): ParcelLike {
  const t0 = Date.now();
  const override = process.env.XDT_PARCEL_WATCHER_NODE;
  let mod: ParcelLike;
  let detail: string;
  if (override) {
    const binding = _require(override);
    const wrapperMod = _require('@parcel/watcher/wrapper.js') as {
      createWrapper: (b: unknown) => ParcelLike;
    };
    mod = wrapperMod.createWrapper(binding);
    detail = `override=${override}`;
  } else {
    const modulePath = process.env[WATCHER_HOST_ENV_PARCEL_MODULE];
    mod = (modulePath ? _require(modulePath) : _require('@parcel/watcher')) as ParcelLike;
    const subName =
      process.platform === 'linux'
        ? `@parcel/watcher-${process.platform}-${process.arch}-glibc`
        : `@parcel/watcher-${process.platform}-${process.arch}`;
    let subOk = false;
    try {
      _require(subName);
      subOk = true;
    } catch {
      post({
        kind: 'push',
        event: 'log',
        level: 'warn',
        message: `platform subpkg require failed: ${subName}`,
      });
    }
    detail = `modulePath=${modulePath ?? '(bare require)'} subpkg=${subName}(${subOk ? 'ok' : 'MISSING'})`;
  }
  post({
    kind: 'push',
    event: 'log',
    level: 'info',
    message: `@parcel/watcher loaded in watcher host: total=${Date.now() - t0}ms ${detail}`,
  });
  return mod;
}

interface ParentPortLike {
  postMessage(msg: unknown): void;
  on(event: 'message', cb: (e: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

if (parentPort) {
  const post = (msg: WatcherHostMessage): void => parentPort.postMessage(msg);
  let parcel: ParcelLike | null = null;
  const core = new WatcherHostCore({
    loadParcel: () => {
      if (!parcel) parcel = loadParcel(post);
      return parcel;
    },
    post,
  });
  let queue: Promise<void> = Promise.resolve();
  parentPort.on('message', (e) => {
    const req = e.data as WatcherHostRequest;
    queue = queue.then(() => core.handleRequest(req));
  });
}
