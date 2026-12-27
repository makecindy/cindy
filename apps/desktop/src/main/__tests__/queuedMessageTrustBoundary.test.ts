import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { sanitizeSessionRefDevices } from '../../shared/agentInputQueue.js';
import { runDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { stampAttachmentMarks } from '../maker-ipc/queuedAttachmentEdits.js';

const source = readFileSync(new URL('../maker-ipc/register.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('register.ts', source, ts.ScriptTarget.Latest, true);
let validator = '';
function visit(node: ts.Node): void {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'requireQueuedMessage') {
    validator = node.initializer!.getText(ast);
  }
  ts.forEachChild(node, visit);
}
visit(ast);
if (!validator) throw new Error('Queued IPC validator not found');
const compile = (expression: string) => ts.transpileModule(`(${expression})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const compiled = compile(validator);
const releasedCompiled = compile(readFileSync(
  new URL('./fixtures/released-v0.1.160-requireQueuedMessage.ts.txt', import.meta.url),
  'utf8',
));

function validatorFor(code: string, remote: boolean) {
  return runInNewContext(code, {
    isDeviceLinkInvoke: () => remote,
    requireSessionRefs: () => undefined,
    sanitizeSessionRefDevices,
    stampAttachmentMarks,
    requireTrustedReferenceContexts: () => undefined,
    throwIpcError: (_code: string, message: string) => { throw new Error(message); },
  }) as (input: unknown) => Record<string, unknown>;
}

const ordinary = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  clientId: 'ordinary', text: 'Hello', persistedContent: 'Hello',
  chatMessage: { clientId: 'ordinary', role: 'user', content: 'Hello' },
  createOpts: { agentKind: 'pi' }, ...extra,
});

describe('queued IPC host policy boundary', () => {
  it.each([false, true])('strips caller tool policy with device-link=%s', (remote) => {
    const validate = validatorFor(compiled, remote);
    for (const toolsDisabled of [true, false, 'true']) {
      const input = ordinary({ toolsDisabled });
      const result = validate(input);
      expect(result).not.toHaveProperty('toolsDisabled');
      expect(result.text).toBe(input.text);
      expect(result.createOpts).toEqual(input.createOpts);
      expect(input.toolsDisabled).toBe(toolsDisabled);
    }
  });

  it.each([false, true])('drops a caller-supplied delivery mark on attachments with device-link=%s', (remote) => {
    const file = { id: 'a', name: 'a.png', path: '/work/a.png', ext: '.png', size: 1, category: 'image', mimeType: 'image/png' };
    const claimed = [{ ...file, requiredImage: true }, null];
    const input = ordinary({ files: claimed, chatMessage: { clientId: 'ordinary', role: 'user', content: 'Hello', retryFiles: claimed } });
    const result = validatorFor(compiled, remote)(input);
    expect(result.files).toEqual([file, null]);
    expect(result.chatMessage).toMatchObject({ retryFiles: [file, null] });
    expect(input.files).toBe(claimed);
  });

  it('drops the file origin and retry batch claimed by a shared task guest', () => {
    const file = { id: 'a', name: 'a.png', path: '', ext: '.png', size: 1, category: 'image', mimeType: 'image/png' };
    const claimed = [{ ...file, pathOrigin: 'desktop-host', requiredImage: true }];
    const input = ordinary({ files: claimed, autoResumeBatchId: 'batch', chatMessage: { clientId: 'ordinary', role: 'user', content: 'Hello', retryFiles: claimed } });
    const validate = () => validatorFor(compiled, true)(input);
    const guest = { controllerDeviceId: 'guest', channel: 'maker:input:enqueue', sharedTask: {} as never };
    const result = runDeviceLinkInvokeContext(guest, validate);
    expect(result).toMatchObject({ files: [file], chatMessage: { retryFiles: [file] } });
    expect(JSON.stringify(result)).not.toMatch(/pathOrigin|requiredImage|autoResumeBatchId/);
    const own = runDeviceLinkInvokeContext({ controllerDeviceId: 'own', channel: 'maker:input:enqueue' }, validate);
    expect(own.files).toEqual([{ ...file, pathOrigin: 'desktop-host' }]);
  });

  it.each([false, true])('keeps only a literal true voice dictation marker with device-link=%s', (remote) => {
    const validate = validatorFor(compiled, remote);
    expect(validate(ordinary({ voiceDictation: true }))).toMatchObject({ voiceDictation: true });
    for (const voiceDictation of [false, 'true', 1, { on: true }]) {
      expect(validate(ordinary({ voiceDictation }))).not.toHaveProperty('voiceDictation');
    }
    expect(validate(ordinary())).toEqual(ordinary());
  });

  it('lets a released host accept a dictated item from a newer controller unchanged', () => {
    const validate = validatorFor(releasedCompiled, true);
    const typed = validate(ordinary());
    const dictated = validate(ordinary({ voiceDictation: true }));
    const { voiceDictation, ...rest } = dictated;
    expect(voiceDictation).toBe(true);
    expect(rest).toEqual(typed);
  });
});
