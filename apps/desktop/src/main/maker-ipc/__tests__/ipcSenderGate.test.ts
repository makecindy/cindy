import { readFileSync } from 'node:fs';
import { createSourceFile, forEachChild, isCallExpression, ScriptTarget, transpileModule, type Node } from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const source = createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'), ScriptTarget.Latest, true);

type Handler = (...args: unknown[]) => unknown;

function ipcHandler(method: 'handle' | 'on', channel: string, deps: Record<string, unknown>): Handler {
  let found: Node | undefined;
  function visit(node: Node): void {
    if (found) return;
    found = isCallExpression(node) && node.expression.getText(source) === `ipcMain.${method}`
      && node.arguments[0]?.getText(source) === channel ? node.arguments[1] : undefined;
    if (!found) forEachChild(node, visit);
  }
  visit(source);
  if (!found) throw new Error(`IPC wiring not found: ${channel}`);
  const compiled = transpileModule(`return (${found.getText(source)});`, {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(deps), compiled)(...Object.values(deps)) as Handler;
}

function throwIpcError(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

const trusted = { sender: { id: 7 } };
const untrusted = { sender: { id: 8 } };

describe('EXECUTE_DESKTOP_COMMAND sender gate', () => {
  function register() {
    const execute = vi.fn(async () => 'executed');
    const assertTrusted = vi.fn((event: unknown) => {
      if (event !== trusted) throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
    });
    const assertCindyMakeEnabled = vi.fn();
    const handler = ipcHandler('handle', 'MAKER_INVOKE.EXECUTE_DESKTOP_COMMAND', {
      assertTrustedAppRendererEvent: assertTrusted,
      assertCindyMakeEnabled,
      throwIpcError,
      getDesktopCommandRegistry: () => ({ execute }),
    });
    return { handler, execute, assertTrusted, assertCindyMakeEnabled };
  }

  it('refuses a non-Make desktop command from an untrusted window before executing it', async () => {
    const { handler, execute } = register();
    await expect(handler(untrusted, 'cmd', { args: 'echo hi', workingDir: '/tmp' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps refusing Make commands from an untrusted window before the feature gate', async () => {
    const { handler, execute, assertCindyMakeEnabled } = register();
    for (const name of ['cindy-make', 'cindy-make-doctor']) {
      await expect(handler(untrusted, name, {})).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    }
    expect(assertCindyMakeEnabled).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('still executes for a trusted window with the sender id taken from the event', async () => {
    const { handler, execute, assertTrusted } = register();
    await expect(handler(trusted, 'clear', { sessionId: 'task', senderWebContentsId: 8 })).resolves.toBe('executed');
    expect(assertTrusted).toHaveBeenCalledExactlyOnceWith(trusted);
    expect(execute).toHaveBeenCalledExactlyOnceWith('clear', { sessionId: 'task', senderWebContentsId: 7 });
  });
});

describe('SYNC_PROVIDER_MODEL_MEMORY sender gate', () => {
  function register() {
    const setProviderModelMemoryCache = vi.fn();
    const broadcastNewMakerDraftChanged = vi.fn();
    const guard = vi.fn((event: unknown) => event === trusted);
    const handler = ipcHandler('on', 'MAKER_SEND.SYNC_PROVIDER_MODEL_MEMORY', {
      guardTrustedAppRendererIpcOnEvent: guard,
      MAKER_SEND: { SYNC_PROVIDER_MODEL_MEMORY: 'maker:sync-provider-model-memory' },
      setProviderModelMemoryCache,
      broadcastNewMakerDraftChanged,
    });
    return { handler, setProviderModelMemoryCache, broadcastNewMakerDraftChanged, guard };
  }

  const snapshot = { 'claude-code': { 'provider-a': { 'model-a': { effort: 'high' } } } };

  it('drops the sync from an untrusted window without touching the mirror', () => {
    const { handler, setProviderModelMemoryCache, broadcastNewMakerDraftChanged } = register();
    handler(untrusted, snapshot);
    expect(setProviderModelMemoryCache).not.toHaveBeenCalled();
    expect(broadcastNewMakerDraftChanged).not.toHaveBeenCalled();
  });

  it('mirrors the sync from a trusted window and notifies controllers', () => {
    const { handler, setProviderModelMemoryCache, broadcastNewMakerDraftChanged, guard } = register();
    handler(trusted, snapshot);
    expect(guard).toHaveBeenCalledExactlyOnceWith(trusted, 'maker:sync-provider-model-memory');
    expect(setProviderModelMemoryCache).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(broadcastNewMakerDraftChanged).toHaveBeenCalledTimes(1);
  });

  it('ignores non-object payloads from a trusted window', () => {
    const { handler, setProviderModelMemoryCache, broadcastNewMakerDraftChanged } = register();
    for (const payload of [undefined, null, 'claude-code']) handler(trusted, payload);
    expect(setProviderModelMemoryCache).not.toHaveBeenCalled();
    expect(broadcastNewMakerDraftChanged).not.toHaveBeenCalled();
  });
});
