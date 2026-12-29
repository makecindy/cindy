import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { FileBodyView } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
import { useFileContent } from '../../../src/renderer/features/cc-agent/workdir-browse/hooks/useFileContent';

function RemotePreview() {
  const { content } = useFileContent('/fixture', 'alias/note.txt', 'fixture-host');
  return <FileBodyView workdir="/fixture" relPath="alias/note.txt" remoteHostId="fixture-host" content={content} />;
}

function ExternalChangePreview() {
  const { content, autosaveReady, setLocal } = useFileContent('/fixture', 'src/app.ts');
  return (
    <FileBodyView
      workdir="/fixture"
      relPath="src/app.ts"
      content={content}
      autosaveReady={autosaveReady}
      onSaved={setLocal}
    />
  );
}

mountPage({
  host: ctx => {
    let reads = 0;
    const lateSave = ctx.case === 'late-save';
    return {
      onSelectionContextMenuAddToChat: subscription('selectionContextMenu'),
      fileBrowser: {
        onEvent: subscription('file-event'),
        readFile: async () => {
          reads += 1;
          if (ctx.case === 'external-change' || lateSave) {
            const content = reads === 1 ? 'const version = 1;\n' : 'const version = 2;\n';
            return {
              ok: true,
              data: { relPath: 'src/app.ts', content, size: content.length, mtimeMs: reads === 1 ? 1 : 3, truncated: false, resolvedPath: 'src/app.ts' },
            };
          }
          return {
            ok: true,
            data: reads === 1
              ? { relPath: 'alias/note.txt', content: 'Original text', size: 13, mtimeMs: 0, truncated: false, resolvedPath: 'a/note.txt' }
              : { relPath: 'alias/note.txt', content: 'Large target', size: 3 * 1024 * 1024, mtimeMs: 1, truncated: true, resolvedPath: 'b/note.txt' },
          };
        },
        cachePut: async () => ({ ok: true }),
        fetchRemote: forbid('fetchRemote while preserving the draft'),
        writeFile: lateSave
          ? async ({ content }: { content: string }) => {
              await new Promise<void>(resolve => {
                const off = subscription('save-receipt')(() => { off(); resolve(); });
              });
              return { ok: true, size: content.length, mtimeMs: 2, resolvedPath: 'src/app.ts' };
            }
          : ctx.case === 'external-change'
          ? forbid('first manual save must be blocked on external change')
          : async () => ({ ok: false, message: 'FILE_TARGET_CHANGED' }),
      },
      appShortcuts: {
        getState: () => ({ platform: ctx.platform, overrides: {}, globalFailures: [] }),
        onChanged: subscription('shortcuts'),
      },
    };
  },
  render: ctx => (
    <div className="flex h-screen min-w-0 flex-col overflow-hidden" data-error-viewport>
      {ctx.case === 'external-change' || ctx.case === 'late-save' ? <ExternalChangePreview /> : ctx.case === 'target-changed' ? <RemotePreview /> : ctx.case === 'not-utf8' ? <FileBodyView
        workdir="/fixture"
        relPath="legacy.txt"
        content={{ kind: 'text', relPath: 'legacy.txt', content: String(ctx.data.content), size: 48, mtimeMs: 0, truncated: false, notUtf8: true }}
      /> : <FileBodyView
        workdir="/fixture"
        relPath="missing.txt"
        content={{ kind: 'error', message: String(ctx.data.message) }}
      />}
    </div>
  ),
});
