import { Lexer, walkTokens } from 'marked';
import type { ChatMessage, SessionChatState } from '@/lib/makerChatStore';
import { completeSpeechPrefix, streamingSpeechText } from '@/../shared/speechTextBuffer';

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

function isInlineCodeSpan(text: string, at: number, raw: string): boolean {
  if (!/[\r\n]/.test(raw)) return true;
  const lineStart = Math.max(text.lastIndexOf('\n', at - 1), text.lastIndexOf('\r', at - 1)) + 1;
  const fragment = text.slice(lineStart, at + raw.length);
  const normalized = raw.replace(/\r\n?/g, '\n');
  let found = false;
  walkTokens(Lexer.lex(fragment), (token) => {
    if (token.type === 'codespan' && token.raw === normalized) found = true;
  });
  return found;
}

function stripInlineHtml(text: string): string {
  if (!text.includes('<')) return text;
  const { tag, autolink, code } = Lexer.rules.inline.normal;
  const marker = /\\[\\`]|`+|</g;
  let result = '';
  let start = 0;
  for (let token = marker.exec(text); token; token = marker.exec(text)) {
    if (token[0].startsWith('\\')) continue;
    const at = token.index;
    const tail = text.slice(at);
    if (token[0] !== '<') {
      const span = code.exec(tail);
      if (span && isInlineCodeSpan(text, at, span[0])) marker.lastIndex = at + span[0].length;
      continue;
    }
    const match = tag.exec(tail) ?? autolink.exec(tail);
    if (!match) continue;
    result += text.slice(start, at);
    start = at + match[0].length;
    marker.lastIndex = start;
  }
  return result + text.slice(start);
}

export function speechText(markdown: string): string {
  const prose = markdown
    .replace(/```[^]*?```|~~~[^]*?~~~/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  return stripInlineHtml(prose)
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/gm, '')
    .replace(/(\d~(?=\d))|[`*_~]/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export { speechChunks } from '@/../shared/speechTextBuffer';
