const INTRO = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.';
const OPEN = INTRO + '\n\n<SYSTEM_MESSAGE>\n[Message]\n';
const STARTS = [OPEN, 'user\n' + OPEN];
const CLOSE = '</SYSTEM_MESSAGE>';
const MAX_HEADER = 1024;
const TASK = /^timestamp=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\nsender=([\da-f-]{36}\/task-\d+)\npriority=MESSAGE_PRIORITY_HIGH\ncontent=Task id "\1" (?:finished|failed|was cancelled|was canceled)(?=[\s:.])/i;

function classifyHeader(raw: string) {
  const text = raw.slice(0, MAX_HEADER).replaceAll('\r\n', '\n').replace(/\r$/, '');
  for (const start of STARTS) {
    if (start.startsWith(text)) return 'pending';
    if (!text.startsWith(start)) continue;
    const fields = text.slice(start.length);
    if (TASK.test(fields)) return 'task';
    if (raw.length < MAX_HEADER && fields.split('\n').length <= 4) return 'pending';
  }
  return 'text';
}

export class AntigravityTaskNoticeFilter {
  private pending = '';
  private midLine = false;
  private hiding = false;
  private fence = '';

  push(chunk: string): string {
    let visible = '';
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf('\n', offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      visible += this.consume(chunk.slice(offset, end), newline >= 0);
      offset = end;
    }
    return visible;
  }

  private consume(part: string, complete: boolean): string {
    if (this.midLine) {
      this.midLine = !complete;
      return part;
    }

    const lineStart = this.pending.lastIndexOf('\n') + 1;
    const raw = this.pending + part;
    this.pending = '';
    if (this.hiding) return this.skipResult(raw, complete);

    if (!complete && raw.length < MAX_HEADER && /^ {0,3}(`+|~+)?[ \t]*\r?$/.test(raw)) {
      this.pending = raw;
      return '';
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(raw);
    if (this.fence) {
      if (marker && marker[1]!.startsWith(this.fence) && !marker[2]!.trim()) this.fence = '';
    } else if (marker) {
      this.fence = marker[1]!;
    } else {
      const kind = classifyHeader(raw);
      if (kind === 'pending') {
        this.pending = raw;
        return '';
      }
      if (kind === 'task') {
        this.hiding = true;
        return this.skipResult(raw, complete);
      }
      if (lineStart) return raw.slice(0, lineStart) + this.consume(raw.slice(lineStart), complete);
    }
    this.midLine = !complete;
    return raw;
  }

  private skipResult(raw: string, complete: boolean): string {
    const end = raw.indexOf(CLOSE);
    if (end < 0) {
      const start = raw.lastIndexOf('<');
      if (start >= 0 && CLOSE.startsWith(raw.slice(start))) this.pending = CLOSE.slice(0, raw.length - start);
      return '';
    }
    const rest = raw.slice(end + CLOSE.length);
    if (!complete && (rest === '' || rest === '\r')) {
      this.pending = CLOSE + rest;
      return '';
    }
    this.hiding = false;
    return /^\r?\n$/.test(rest) ? '' : this.consume(rest, complete);
  }

  get unconfirmedText(): string {
    return this.hiding ? '' : this.pending;
  }

  finish(): string {
    const text = this.unconfirmedText;
    this.pending = '';
    this.midLine = false;
    this.hiding = false;
    this.fence = '';
    return text;
  }
}
