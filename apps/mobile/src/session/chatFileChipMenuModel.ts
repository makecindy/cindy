import { i18n } from '@/i18n';
import type { ChatFilePathTarget } from '@/session/chatFilePathContext';
import { composerDocumentProjectedText, mentionComposerNode, normalizeComposerDocument, type ComposerDocument } from '@/session/composerDocument';
import { pathDisplayName } from '@/session/chatPathCandidate';
import { lacksInlinePreview } from '@/session/pdfSystemOpen';

export type ChatFileChipMenuActionKey =
  | 'open'
  | 'revealInBrowser'
  | 'sendToSession'
  | 'copyPath'
  | 'share';

export interface ChatFileChipMenuRow {
  key: ChatFileChipMenuActionKey;
  label: string;
}

export function chatFileChipInsertion(target: ChatFilePathTarget, edit: ComposerDocument | null) {
  const relPath = (target.scope ? null : target.relPath) ?? target.absPath;
  const type = target.kind === 'directory' ? 'dir' : 'file';
  if (!edit) return { kind: 'draft', relPath, type } as const;

  const mention = mentionComposerNode({ type, relPath });
  if (edit.nodes.some(node => node.type === 'mention' && node.raw === mention.raw)) return null;
  const nodes = [...edit.nodes];
  if (/\S$/.test(composerDocumentProjectedText(edit))) nodes.push({ type: 'text', text: ' ' });
  nodes.push(mention, { type: 'text', text: ' ' });
  return { kind: 'edit', document: normalizeComposerDocument({ version: 1, nodes }) } as const;
}

export function chatFileChipMenuTitle(target: ChatFilePathTarget): string {
  const source = target.relPath ?? target.absPath;
  return pathDisplayName(source) || source;
}

export function chatFileChipMenuRows(target: ChatFilePathTarget, platformOs: string): ChatFileChipMenuRow[] {
  if (target.kind === 'directory') {
    return [
      { key: 'open', label: i18n.t('composer.attachments.fileMenu.openBrowser') },
      { key: 'sendToSession', label: i18n.t('composer.attachments.fileMenu.sendToSession') },
      { key: 'copyPath', label: i18n.t('composer.attachments.fileMenu.copyPath') },
    ];
  }
  return [
    ...(lacksInlinePreview(target.absPath, platformOs)
      ? []
      : [{ key: 'open', label: i18n.t('composer.attachments.fileMenu.quickPreview') } as const]),
    ...(target.relPath !== null
      ? [{ key: 'revealInBrowser', label: i18n.t('composer.attachments.fileMenu.revealInBrowser') } as const]
      : []),
    { key: 'sendToSession', label: i18n.t('composer.attachments.fileMenu.sendToSession') },
    { key: 'copyPath', label: i18n.t('composer.attachments.fileMenu.copyPath') },
    { key: 'share', label: i18n.t('composer.attachments.fileMenu.share') },
  ];
}
