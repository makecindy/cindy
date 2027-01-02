import { transferableAbortController } from 'node:util';
import { beforeAll, beforeEach } from 'vitest';

type Bridge = { signal: AbortSignal; release: () => void };
type BridgeScope = Map<AbortSignal, Bridge>;

function isObject(value: unknown): value is object {
  return Object(value) === value;
}

function releaseAll(scope: BridgeScope): void {
  for (const { release } of scope.values()) release();
  scope.clear();
}

function installJsdomAbortSignalBridge(): void {
  const JsdomAbortSignal = globalThis.AbortSignal;
  const fileScope: BridgeScope = new Map();
  const testScope: BridgeScope = new Map();
  let runningTests = 0;

  const toNativeSignal = (source: AbortSignal): AbortSignal => {
    const scope = runningTests > 0 ? testScope : fileScope;
    const existing = scope.get(source);
    if (existing) return existing.signal;
    const controller = transferableAbortController();
    const forward = () => controller.abort(source.reason);
    if (source.aborted) forward();
    else source.addEventListener('abort', forward, { once: true });
    scope.set(source, {
      signal: controller.signal,
      release: () => source.removeEventListener('abort', forward),
    });
    return controller.signal;
  };

  const withNativeSignal = (args: unknown[]): unknown[] => {
    const [input, init, ...rest] = args;
    if (!isObject(init)) return args;
    const bridgedInit = new Proxy(Object.create(init), {
      get: (_target, key) => {
        const value: unknown = Reflect.get(init, key);
        return key === 'signal' && value instanceof JsdomAbortSignal ? toNativeSignal(value) : value;
      },
    });
    return [input, bridgedInit, ...rest];
  };

  globalThis.fetch = new Proxy(globalThis.fetch, {
    apply: (target, thisArg, args) => Reflect.apply(target, thisArg, withNativeSignal(args)),
  });

  const nativeRequest = Object.getOwnPropertyDescriptor(globalThis, 'Request');
  const defineRequest = (value: typeof Request) => {
    Object.defineProperty(globalThis, 'Request', {
      configurable: true,
      enumerable: false,
      writable: true,
      value,
    });
  };
  Object.defineProperty(globalThis, 'Request', {
    configurable: true,
    enumerable: false,
    get() {
      const NativeRequest: typeof Request = nativeRequest?.get
        ? nativeRequest.get.call(globalThis)
        : nativeRequest?.value;
      const BridgedRequest = new Proxy(NativeRequest, {
        construct: (target, args, newTarget) =>
          Reflect.construct(target, withNativeSignal(args), newTarget),
      });
      defineRequest(BridgedRequest);
      return BridgedRequest;
    },
    set: defineRequest,
  });

  beforeAll(() => () => releaseAll(fileScope));
  beforeEach(({ onTestFinished }) => {
    runningTests += 1;
    onTestFinished(() => {
      runningTests -= 1;
      if (runningTests === 0) releaseAll(testScope);
    });
  });
}

if (typeof window !== 'undefined' && !(transferableAbortController().signal instanceof AbortSignal)) {
  installJsdomAbortSignalBridge();
}
