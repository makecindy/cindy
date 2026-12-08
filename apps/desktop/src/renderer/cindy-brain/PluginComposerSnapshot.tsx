import { useLayoutEffect, useRef } from 'react';
import type { Editor } from '@tiptap/core';
import type { Transaction } from '@tiptap/pm/state';
import type { GhostComposerAttachmentMetadata, GhostComposerRuntimeConfig } from '@cindy/plugin-protocol';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AttachedFile } from '@/lib/fileTypes';
import { pluginComposerAttachmentMimeType, pluginComposerAttachmentName } from '../../shared/pluginComposerState';

const DEBOUNCE_MS = 250;
let nextDraftRevision = 0;

export function PluginComposerSnapshot({ editor, sessionId, owner, subscribers, attachments, contextTokens, runtimeConfig }: {
  editor: Editor;
  sessionId: string;
  owner: DataOwnerGeneration;
  subscribers: string;
  attachments: readonly AttachedFile[];
  contextTokens: number;
  runtimeConfig: GhostComposerRuntimeConfig;
}) {
  const { agentKind, model, effort, fastMode, permissionMode } = runtimeConfig;
  const current = useRef({ attachments, contextTokens, runtimeConfig });
  const schedule = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!subscribers || editor.isDestroyed || !isDataOwnerGenerationCurrent(owner)) return;
    const subscriptionId = crypto.randomUUID();
    const ownerStamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let observedDocument: Editor['state']['doc'] | undefined;
    let draftText = '';
    let publishedText: string | undefined;
    let publishedMetadata: string | undefined;
    let draftRevision = 0;

    const send = (snapshot: unknown) => {
      void window.electronAPI.maker.mcpApps(sessionId, {
        op: 'composer-snapshot', subscriptionId, ownerStamp, snapshot,
      }).catch(() => {});
    };
    const publish = () => {
      if (editor.isDestroyed || !isDataOwnerGenerationCurrent(owner)) return;
      const doc = editor.state.doc;
      if (observedDocument !== doc) {
        observedDocument = doc;
        draftText = doc.textBetween(0, doc.content.size, '\n', node => {
          if (node.type.name === 'hardBreak') return '\n';
          if (node.type.name === 'pastedTextChip' && typeof node.attrs.text === 'string') return node.attrs.text;
          return '';
        });
      }
      const latest = current.current;
      const files: GhostComposerAttachmentMetadata[] = latest.attachments.map(file => ({
        kind: file.category, sizeBytes: file.size,
        name: pluginComposerAttachmentName(file.originalName ?? file.name),
        mimeType: pluginComposerAttachmentMimeType(file.mimeType),
      }));
      const metadata = { attachments: files, contextTokens: latest.contextTokens, runtimeConfig: latest.runtimeConfig };
      const serialized = JSON.stringify(metadata);
      if (draftText === publishedText && serialized === publishedMetadata) return;
      if (draftText !== publishedText) draftRevision = ++nextDraftRevision;
      publishedText = draftText;
      publishedMetadata = serialized;
      send({ draftText, draftRevision, ...metadata });
    };
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(publish, DEBOUNCE_MS);
    };
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged) refresh();
    };
    schedule.current = refresh;
    editor.on('transaction', onTransaction);
    refresh();
    return () => {
      schedule.current = undefined;
      editor.off('transaction', onTransaction);
      clearTimeout(timer);
      if (publishedText !== undefined) send(null);
    };
  }, [editor, sessionId, owner, subscribers]);

  useLayoutEffect(() => {
    current.current = { attachments, contextTokens, runtimeConfig: { agentKind, model, effort, fastMode, permissionMode } };
    schedule.current?.();
  }, [attachments, contextTokens, agentKind, model, effort, fastMode, permissionMode]);
  return null;
}
