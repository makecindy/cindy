import { Lexer } from 'marked';
import type { Nodes } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { ChatMessage, SessionChatState } from '@/lib/makerChatStore';
import { completeSpeechPrefix, streamingSpeechText } from '@/../shared/speechTextBuffer';
import { speechAfterBareUrl } from '@cindy/maker-shared/speech-text';

export type VoiceReply = { id: string; text: string; complete: boolean; invalidated?: true };
export type VoiceTaskFailure = { clientId: string; reason: 'error' | 'cancelled' };

export function voiceTaskFailure(state: Pick<SessionChatState,
  'messages' | 'agentStatus' | 'isStreaming' | 'error' | 'inputRecovery'
  | 'usageLimitWait' | 'turnStoppedByUser' | 'lastStopWasSideTask'
> & { networkRecoveryWait?: SessionChatState['networkRecoveryWait'] }): VoiceTaskFailure | null {
  if (state.agentStatus.isRunning || state.isStreaming || state.usageLimitWait
    || state.networkRecoveryWait || state.lastStopWasSideTask) return null;
  if (state.error && state.inputRecovery?.kind === 'active-turn')
    return { clientId: state.inputRecovery.item.clientId, reason: 'error' };
  if (state.turnStoppedByUser) {
    const input = state.messages.findLast((message) => message.role === 'user');
    if (input) return { clientId: input.clientId, reason: 'cancelled' };
  }
  return null;
}

export class VoiceReplyTracker {
  private waitingFor: string | null = null;
  private replyId: string | null = null;
  private emitted = '';
  private deferred = false;

  expect(clientId: string): void {
    this.waitingFor = clientId;
    this.replyId = null;
    this.emitted = '';
    this.deferred = false;
  }
  interrupt(): void {
    this.waitingFor = null;
  }
  get hasPendingReply(): boolean {
    return this.waitingFor !== null;
  }

  deferUntilComplete(): void {
    this.replyId = null;
    this.emitted = '';
    this.deferred = true;
  }

  take(messages: readonly ChatMessage[], sentencePlayback = false): VoiceReply | null {
    if (!this.waitingFor) return null;
    const index = messages.findIndex((message) => message.clientId === this.waitingFor);
    if (index < 0) return null;
    if (messages[index].blockedByGhost) {
      this.interrupt();
      return null;
    }
    const following = messages.slice(index + 1);
    if (following.some((message) => message.role === 'user')) {
      this.interrupt();
      return null;
    }
    for (const message of following) {
      if (
        message.role !== 'assistant' ||
        message.parentToolUseId ||
        message.explicitDelivery ||
        message.sourceGroup ||
        message.botPrivateReply ||
        message.assistantPhase === 'commentary' ||
        message.ghostReplyPending
      )
        continue;
      const complete = !message.isStreaming && message.turnCompleted === true;
      if (
        !complete &&
        (!sentencePlayback || this.deferred || message.assistantPhase !== 'final_answer')
      )
        continue;
      const text = sentencePlayback
        ? streamingSpeechText(message.content, complete)
        : speechText(message.content);
      if ((this.replyId && this.replyId !== message.clientId) || !text.startsWith(this.emitted)) {
        this.interrupt();
        return { id: message.clientId, text: '', complete: true, invalidated: true };
      }
      const remaining = text.slice(this.emitted.length);
      const next = complete ? remaining : completeSpeechPrefix(remaining);
      if (!next.trim() && !complete) continue;
      this.replyId = message.clientId;
      this.emitted += next;
      if (complete) this.interrupt();
      return {
        id: message.clientId,
        text: sentencePlayback && /^[\s\p{P}]*$/u.test(next) ? '' : next.trim(),
        complete,
      };
    }
    return null;
  }
}

function stripInlineHtml(text: string): string {
  const { tag, autolink } = Lexer.rules.inline.normal;
  let result = '';
  let start = 0;
  for (let at = text.indexOf('<'); at !== -1; at = text.indexOf('<', at + 1)) {
    const tail = text.slice(at);
    const match = tag.exec(tail) ?? autolink.exec(tail);
    if (!match) continue;
    result += text.slice(start, at);
    start = at + match[0].length;
    at = start - 1;
  }
  return result + text.slice(start);
}

const speechParser = unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).freeze();

function stripSpeechMarkup(text: string): string {
  if (!text.includes('<')) return text;
  if (!text.includes('`') && !text.includes('~~~') && !text.includes('[')) return stripInlineHtml(text);
  let result = '';
  let start = 0;
  function omit(from: number, to: number) {
    result += stripInlineHtml(text.slice(start, from));
    start = to;
  }
  function read(node: Nodes) {
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from === undefined || to === undefined) return;
    if (node.type === 'inlineCode') {
      omit(from, to);
      result += text.slice(from, to);
    } else if (node.type === 'image' || node.type === 'imageReference' || node.type === 'definition') {
      omit(from, to);
    } else if (node.type === 'code' && (text.startsWith('```', from) || text.startsWith('~~~', from))) {
      omit(from, to);
    } else if ((node.type === 'link' || node.type === 'linkReference') && text[from] === '[') {
      omit(from, from + 1);
      node.children.forEach(read);
      omit(node.children.at(-1)?.position?.end.offset ?? from + 1, to);
    } else if ('children' in node) {
      node.children.forEach(read);
    }
  }
  read(speechParser.parse(text));
  return result + stripInlineHtml(text.slice(start));
}

export function speechText(markdown: string): string {
  return stripSpeechMarkup(markdown)
    .replace(/```[^]*?```|~~~[^]*?~~~/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, '')
    .replace(/(\d~(?=\d))|[`*_~]/g, '$1')
    .replace(/https?:\/\/\S+/gi, speechAfterBareUrl)
    .replace(/\s+/g, ' ')
    .trim();
}

export { speechChunks } from '@/../shared/speechTextBuffer';
