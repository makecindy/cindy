// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

const pagePath = resolve(process.cwd(), 'app/sessions/[sessionId].tsx');
const pageSource = ts.createSourceFile(pagePath, readFileSync(pagePath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const sessionContent = pageSource.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'SessionScreenContent');
if (!sessionContent?.body) throw new Error('missing SessionScreenContent');

const requiredBindings = new Set([
  'remoteMediaQueueRef',
  'createRemoteMediaQueue',
  'resolveRemoteMedia',
  'releaseRemoteMediaQueue',
]);
const mountedRefNames = ['remoteMediaMountedRef'];

function declaredNames(statement: ts.Statement): string[] {
  if (!ts.isVariableStatement(statement)) return [];
  return statement.declarationList.declarations.flatMap((declaration) =>
    ts.isIdentifier(declaration.name) ? [declaration.name.text] : []);
}

const queueStatements = sessionContent.body.statements.filter((statement) => {
  const names = declaredNames(statement);
  if (names.some((name) => requiredBindings.has(name) || mountedRefNames.includes(name))) return true;
  const text = statement.getText(pageSource);
  if (text.includes('remoteMediaQueueRef.current ??= createRemoteMediaQueue()')) return true;
  if (mountedRefNames.some((name) => text.includes(name))) return true;
  if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)
    && statement.expression.expression.getText(pageSource) === 'useEffect') {
    return text.includes('releaseRemoteMediaQueue');
  }
  return false;
});

const compiled = ts.transpileModule(
  `function useSessionRemoteMediaQueue(sessionId) {\n${queueStatements.map((statement) => statement.getText(pageSource)).join('\n')}\nreturn { resolveRemoteMedia };\n}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
).outputText;

interface FakeQueue {
  request: ReturnType<typeof vi.fn>;
  releaseAll: ReturnType<typeof vi.fn>;
  evict: ReturnType<typeof vi.fn>;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function createHarness() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const queues: FakeQueue[] = [];
  const createQueue = vi.fn(() => {
    const queue: FakeQueue = {
      request: vi.fn(() => Promise.resolve({ url: 'resolved://media', ossKey: '' })),
      releaseAll: vi.fn(),
      evict: vi.fn(),
    };
    queues.push(queue);
    return { queue, releaseAll: queue.releaseAll };
  });
  const i18n = { t: vi.fn((key: string) => `translated:${key}`) };
  const useProduction = new Function(
    'React', 'useRef', 'useCallback', 'useEffect', 'createCachedRemoteMediaQueue',
    'remoteMediaDepsRef', 'diskCacheSourceOf', 'i18n',
    `${compiled}; return useSessionRemoteMediaQueue;`,
  )(
    React,
    React.useRef,
    React.useCallback,
    React.useEffect,
    createQueue,
    { current: { auth: { apiFetch: vi.fn() }, maker: { fetchRemoteMedia: vi.fn() } } },
    (url: string) => url,
    i18n,
  ) as (sessionId: string) => { resolveRemoteMedia: (media: unknown, opts?: unknown) => Promise<unknown> };
  const latest: { resolveRemoteMedia?: (media: unknown, opts?: unknown) => Promise<unknown> } = {};
  function Harness({ sessionId }: { sessionId: string }) {
    const value = useProduction(sessionId);
    latest.resolveRemoteMedia = value.resolveRemoteMedia;
    return null;
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (sessionId: string) => act(() => root.render(<Harness sessionId={sessionId} />));
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    act(() => root.unmount());
  };
  cleanups.push(() => {
    unmount();
    host.remove();
  });
  return { queues, createQueue, i18n, latest, render, unmount };
}

describe('session screen remote media queue lifecycle', () => {
  it('rejects resolutions from an unmounted screen closure without creating another queue', async () => {
    const h = createHarness();
    h.render('task-a');
    expect(h.createQueue).toHaveBeenCalledTimes(1);
    const oldResolve = h.latest.resolveRemoteMedia!;
    const mountedMedia = { kind: 'image', url: 'https://example.test/a.png' };
    await act(async () => {
      await expect(oldResolve(mountedMedia)).resolves.toMatchObject({ url: 'resolved://media' });
    });
    expect(h.queues[0].request).toHaveBeenCalledWith(mountedMedia, undefined);

    h.unmount();
    expect(h.queues[0].releaseAll).toHaveBeenCalledTimes(1);

    const lateMedia = { kind: 'image', url: 'https://example.test/b.png', thumbnail: true };
    const lateOpts = { front: true };
    await expect(oldResolve(lateMedia, lateOpts)).rejects.toThrow('translated:composer.attachments.mediaFetchCancelled');
    expect(h.i18n.t).toHaveBeenCalledWith('composer.attachments.mediaFetchCancelled');
    expect(h.createQueue).toHaveBeenCalledTimes(1);
    expect(h.queues[0].request).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the queue on demand after switching sessions while still mounted', async () => {
    const h = createHarness();
    h.render('task-a');
    expect(h.createQueue).toHaveBeenCalledTimes(1);
    h.render('task-b');
    expect(h.queues[0].releaseAll).toHaveBeenCalledTimes(1);
    expect(h.createQueue).toHaveBeenCalledTimes(1);

    const media = { kind: 'image', url: 'https://example.test/c.png' };
    const opts = { front: true };
    await act(async () => {
      await expect(h.latest.resolveRemoteMedia!(media, opts)).resolves.toMatchObject({ url: 'resolved://media' });
    });
    expect(h.createQueue).toHaveBeenCalledTimes(2);
    expect(h.queues[1].request).toHaveBeenCalledWith(media, opts);
    expect(h.queues[0].request).not.toHaveBeenCalled();
  });
});
