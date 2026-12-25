import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe("performMessageDeletion", () => {


  it('keeps the deleted-session preview on the visible message projection', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/main/localDb/ipc/messages.ts'), 'utf8');
    const deletionBlock = source.slice(
      source.indexOf('export async function commitMessageDeletion'),
      source.indexOf('export function broadcastMessageDeleted'),
    );

    expect(deletionBlock).toContain('const latest = await latestVisiblePreviewRow(sessionId, dbClient);');
    expect(deletionBlock).toContain(
      'preview = extractMessagePreview(latest?.content, latest?.role);',
    );
    expect(deletionBlock).not.toContain('persistSessionListPreview(');
    expect(deletionBlock).not.toContain('.where(eq(messages.sessionId, sessionId))');
  });


  it('never patches _count.messages from the delete path', () => {
    const messagesSource = readFileSync(
      resolve(process.cwd(), 'src/main/localDb/ipc/messages.ts'),
      'utf8',
    );
    const deletionStart = messagesSource.indexOf('export async function commitMessageDeletion');
    const deletionBlock = messagesSource.slice(
      deletionStart,
      messagesSource.indexOf('export function broadcastMessageDeleted'),
    );
    const bodyStart = messagesSource.indexOf('const now = Date.now()', deletionStart);
    expect(bodyStart).toBeGreaterThan(deletionStart);
    const signatureBlock = messagesSource.slice(deletionStart, bodyStart);
    expect(signatureBlock).not.toContain('messageCount');
    expect(deletionBlock).not.toContain('.select({ messageCount');
    expect(deletionBlock).not.toMatch(/count\(messages\./);

    const registerSource = readFileSync(
      resolve(process.cwd(), 'src/main/maker-ipc/register.ts'),
      'utf8',
    );
    const onCommittedStart = registerSource.indexOf('onCommitted:');
    expect(onCommittedStart).toBeGreaterThan(-1);
    const patchStart = registerSource.indexOf(
      'broadcastSessionPatched(sessionId, {',
      onCommittedStart,
    );
    expect(patchStart).toBeGreaterThan(-1);
    const patchBlock = registerSource.slice(patchStart, registerSource.indexOf('});', patchStart));
    expect(patchBlock).toContain('preview,');
    expect(patchBlock).not.toContain('_count');
  });
});
