import { StringDecoder } from 'node:string_decoder';
import type { ResponseObserver } from '@cindy/anthropic-compat-proxy';
import { readOpenCodeGoSpendReceipt, type OpenCodeGoSpendReceipt } from './opencodeGoSpendReceipt.js';

const maxJsonBytes = 1024 * 1024;
const maxEventBytes = 64 * 1024;

function parseUsage(text: string): OpenCodeGoSpendReceipt | null {
  try {
    const raw = JSON.parse(text);
    return raw && typeof raw === 'object' ? readOpenCodeGoSpendReceipt(raw) : null;
  } catch {
    return null;
  }
}

export function createOpenCodeGoSpendObserver(
  resolveSession: (headers: Readonly<Record<string, string>>) => string | null,
  onReceipt: (sessionId: string, receipt: OpenCodeGoSpendReceipt) => void,
): ResponseObserver {
  return (ctx) => {
    if (ctx.status < 200 || ctx.status >= 300) return null;
    const contentType = ctx.responseHeaders['content-type']?.toLowerCase() ?? '';
    const encoding = ctx.responseHeaders['content-encoding']?.toLowerCase();
    if (encoding && encoding !== 'identity') return null;
    let url: URL;
    try { url = new URL(ctx.upstreamBase); } catch { return null; }
    if (url.origin !== 'https://opencode.ai' || !/^\/inference\/go(?:\/|$)/.test(url.pathname)) return null;
    const sessionId = resolveSession(ctx.requestHeaders);
    if (!sessionId) return null;
    const stream = contentType.startsWith('text/event-stream');
    if (!stream && !contentType.startsWith('application/json')) return null;
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let data: string[] = [];
    let eventSize = 0;
    let stopped = false;
    let done = false;
    let receipt: OpenCodeGoSpendReceipt | null = null;

    function consume(text: string) {
      if (stopped) return;
      buffer += text;
      if (!stream) {
        if (Buffer.byteLength(buffer) > maxJsonBytes) stopped = true;
        return;
      }

      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line === '') {
          const event = data.join('\n');
          data = [];
          eventSize = 0;
          if (event === '[DONE]') {
            done = true;
          } else if (event) {
            if (done) { stopped = true; return; }
            const parsed = parseUsage(event);
            if (parsed) {
              if (receipt) { stopped = true; return; }
              receipt = parsed;
            }
          }
        } else if (line.startsWith('data:')) {
          const piece = line.slice(5).replace(/^ /, '');
          eventSize += Buffer.byteLength(piece) + 1;
          if (eventSize > maxEventBytes) { stopped = true; return; }
          data.push(piece);
        }
      }
      if (Buffer.byteLength(buffer) > maxEventBytes) stopped = true;
    }

    return {
      onData: chunk => consume(decoder.write(chunk)),
      onError: () => { stopped = true; },
      onEnd: () => {
        consume(decoder.end());
        if (stopped) return;
        const final = stream ? (done && !data.length && !buffer.trim() ? receipt : null) : parseUsage(buffer);
        if (final) onReceipt(sessionId, final);
        stopped = true;
      },
    };
  };
}
