import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';

export interface VirtualStdinSink {
  feed(chunk: string | Buffer): void;
  end(): void;
}

type StdinStub = Readable & {
  _read?: (size: number) => void;
  _readableState?: { ended?: boolean; endEmitted?: boolean };
};

export function installVirtualStdin(proc: Pick<NodeJS.Process, 'stdin'>): VirtualStdinSink {
  const descriptor = Object.getOwnPropertyDescriptor(proc, 'stdin');
  if (!descriptor || descriptor.configurable) {
    const virtual = new PassThrough();
    Object.defineProperty(proc, 'stdin', {
      configurable: true,
      enumerable: true,
      value: virtual,
    });
    return {
      feed(chunk) {
        virtual.write(chunk);
      },
      end() {
        virtual.end();
      },
    };
  }
  const stub = proc.stdin as unknown as StdinStub;
  const state = stub?._readableState;
  if (!state || typeof stub.push !== 'function' || state.endEmitted) {
    throw new Error('process.stdin 不可重定义且流形状不符合预期,虚拟 stdin 装载失败');
  }
  stub._read = () => {};
  state.ended = false;
  if (state.ended !== false) {
    throw new Error('process.stdin 的 EOF 标志清除失败,虚拟 stdin 装载失败');
  }
  return {
    feed(chunk) {
      stub.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    },
    end() {
      stub.push(null);
    },
  };
}
