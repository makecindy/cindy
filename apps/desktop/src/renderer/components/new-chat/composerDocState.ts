/**
 * composerDocState — 输入框 ProseMirror 文档级状态判定的小工具。
 *
 * atom content(mentionChip / pastedTextChip / composerQuote)在模型层没有文本投影,
 * `doc.textContent` 对「只含 chip 的文档」返回空串——任何用 textContent
 * 判空的调用点都会把带 chip 的输入框误当空(review P2:↑ 历史回填把
 * 只含折叠粘贴 chip 的草稿整段 replaceWith 覆盖,payload 静默丢失)。
 * 判空必须同时确认无 chip,这里收敛成单一实现供调用点共享。
 */
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

/** 输入框里有文本投影缺失的 atom chip 的节点类型名。 */
const ATOM_CHIP_TYPES = new Set(['mentionChip', 'pastedTextChip', 'composerQuote']);

/** 文档是否含任意 atom chip(mentionChip / pastedTextChip)。 */
export function docContainsAtomChip(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (ATOM_CHIP_TYPES.has(node.type.name)) found = true;
    return !found;
  });
  return found;
}

/** Structured list nodes carry a visible marker even when their paragraph is empty. */
export function docContainsStructuredList(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === 'bulletList' || node.type.name === 'orderedList') {
      found = true;
      return false;
    }
    return !found;
  });
  return found;
}

/** 输入框文档是否"真空"(无文本且无 chip)——textContent 判空的 chip-aware 版。 */
export function composerDocIsEmpty(doc: ProseMirrorNode): boolean {
  return (
    !docContainsAtomChip(doc) &&
    !docContainsStructuredList(doc) &&
    doc.textContent.trim().length === 0
  );
}

function startsUnclosedCodeFence(text: string): boolean {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  return Boolean(match && !(match[1][0] === '`' && match[2].includes('`')));
}

/** 判断纯文本输入框内容是否处于多行/代码围栏编辑状态（供智能发送模式判定）。 */
export function isMultilineComposerText(text: string): boolean {
  return text.includes('\n') || startsUnclosedCodeFence(text);
}

/**
 * 判断输入框 ProseMirror 文档是否处于多行/结构化编辑状态（供智能发送模式区分单行与多行）。
 *
 * 命中任一条件即视为多行：
 * - 多于一个顶层块（例如多个段落、列表或代码块）；
 * - 包含结构化列表或代码块或硬换行（`hardBreak`）；
 * - 文本内包含换行符，或首行是以 ``` / ~~~ 开头的代码围栏起始行。
 */
export function composerDocIsMultiline(doc: ProseMirrorNode): boolean {
  if (doc.childCount > 1) return true;
  let multiline = false;
  doc.descendants((node) => {
    if (multiline) return false;
    const name = node.type.name;
    if (
      name === 'hardBreak' ||
      name === 'codeBlock' ||
      name === 'bulletList' ||
      name === 'orderedList'
    ) {
      multiline = true;
      return false;
    }
    if (node.isText && node.text?.includes('\n')) {
      multiline = true;
      return false;
    }
    return true;
  });
  if (multiline) return true;
  const firstChild = doc.firstChild;
  if (firstChild && firstChild.type.name === 'paragraph') {
    // Use U+FFFC for inline atom chips so mention/pasted chips never synthesize
    // a fake newline or mimic a leading code fence.
    const text = firstChild.textBetween(0, firstChild.content.size, '\n', '\uFFFC');
    if (isMultilineComposerText(text)) return true;
  }
  return false;
}

/**
 * 统一判定当前输入框草稿是否处于多行/结构化编辑状态（供智能发送模式在编辑器按键、
 * 窗口捕获监听、渲染门与发送按钮提示四处共用，避免编辑器文档与语音草稿口径分裂）。
 */
export function isSmartComposerDraftMultiline(input: {
  doc?: ProseMirrorNode | null;
  voiceBusyOnCurrentComposer: boolean;
  voiceDraftText: string;
}): boolean {
  if (input.doc && composerDocIsMultiline(input.doc)) return true;
  return input.voiceBusyOnCurrentComposer && isMultilineComposerText(input.voiceDraftText);
}
