export type AnsiTone =
  | 'default'
  | 'muted'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan';

export interface TerminalSpan {
  readonly text: string;
  readonly tone: AnsiTone;
  readonly bold: boolean;
  readonly dim: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly inverse: boolean;
}

export interface TerminalLine {
  readonly id: number;
  readonly spans: readonly TerminalSpan[];
}

export interface TerminalBufferSnapshot {
  lines: TerminalLine[];
  truncated: boolean;
  droppedLines: number;
}

export const TERMINAL_SHORTCUT_SEQUENCES = {
  ctrlC: '\x03',
  tab: '\t',
  esc: '\x1b',
  up: '\x1b[A',
  down: '\x1b[B',
  left: '\x1b[D',
  right: '\x1b[C',
  clear: '\x0c',
  backspace: '\x7f',
  enter: '\r',
} as const;

export function encodeCtrlKey(input: string): string | null {
  if (!input || input.length !== 1) return null;
  const upper = input.toUpperCase();
  const code = upper.charCodeAt(0);
  if (code >= 65 && code <= 95) {
    return String.fromCharCode(code - 64);
  }
  if (input === ' ') return '\x00';
  if (input === '?') return '\x7f';
  return null;
}

interface TextStyle {
  tone: AnsiTone;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

const DEFAULT_STYLE: TextStyle = {
  tone: 'default',
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
};

interface Cell {
  ch: string;
  style: TextStyle;
  continuation?: boolean;
}

function isWideCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  );
}

const ZERO_WIDTH_RE = /^[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]$/u;
const MAX_CELL_CHARS = 32;

function charDisplayWidth(ch: string): 0 | 1 | 2 {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 1;
  if (cp >= 0x300 && ZERO_WIDTH_RE.test(ch)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

interface MutableLine {
  id: number;
  cells: Cell[];
  wrapped?: boolean;
  snapshotLine?: TerminalLine;
}

type MutableSpan = { -readonly [K in keyof TerminalSpan]: TerminalSpan[K] };

function sameStyle(a: TextStyle, b: TextStyle): boolean {
  return (
    a.tone === b.tone &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse
  );
}

function projectLineSpans(line: MutableLine): MutableSpan[] {
  const spans: MutableSpan[] = [];
  for (const cell of line.cells) {
    if (cell.continuation) continue;
    const last = spans[spans.length - 1];
    if (last && sameStyle(last, cell.style)) {
      last.text += cell.ch;
    } else {
      spans.push({
        text: cell.ch,
        tone: cell.style.tone,
        bold: cell.style.bold,
        dim: cell.style.dim,
        italic: cell.style.italic,
        underline: cell.style.underline,
        inverse: cell.style.inverse,
      });
    }
  }
  return spans;
}

function snapshotLineOf(line: MutableLine): TerminalLine {
  const spans = projectLineSpans(line).map((span) => Object.freeze(span));
  return Object.freeze({ id: line.id, spans: Object.freeze(spans) });
}

function ansiColorToTone(code: number): AnsiTone {
  switch (code) {
    case 30:
    case 90:
      return 'muted';
    case 31:
    case 91:
      return 'red';
    case 32:
    case 92:
      return 'green';
    case 33:
    case 93:
      return 'yellow';
    case 34:
    case 94:
      return 'blue';
    case 35:
    case 95:
      return 'magenta';
    case 36:
    case 96:
      return 'cyan';
    case 37:
    case 97:
    case 39:
    default:
      return 'default';
  }
}

export class AnsiTerminalBuffer {
  private readonly maxLines: number;
  private readonly maxChars: number;
  private readonly maxLineCells: number;
  private cols: number | null;
  private lines: MutableLine[] = [];
  private nextLineId = 1;
  private cursorRow = 0;
  private cursorCol = 0;
  private style: TextStyle = { ...DEFAULT_STYLE };
  private totalChars = 0;
  private truncated = false;
  private droppedLines = 0;
  private pasteEnabled = false;
  private pendingEscape = '';
  private controlString: 'osc' | 'other' | null = null;

  constructor(options: { maxLines?: number; maxChars?: number; maxLineCells?: number; cols?: number } = {}) {
    this.maxLines = Math.max(20, options.maxLines ?? 500);
    this.maxChars = Math.max(4096, options.maxChars ?? 128 * 1024);
    this.maxLineCells = Math.max(
      256,
      Math.min(this.maxChars, options.maxLineCells ?? 4096),
    );
    this.cols = typeof options.cols === 'number' && Number.isFinite(options.cols) && options.cols >= 1
      ? Math.floor(options.cols)
      : null;
    this.lines.push({ id: this.nextLineId++, cells: [] });
  }

  setCols(cols: number | null): void {
    const nextCols = typeof cols === 'number' && Number.isFinite(cols) && cols >= 1 ? Math.floor(cols) : null;
    if (nextCols === this.cols) return;
    this.cols = nextCols;
    if (nextCols === null || this.lines.length === 0) return;

    const newLines: MutableLine[] = [];
    let mappedRow = 0;
    let mappedCol = 0;
    let cursorMapped = false;

    let start = 0;
    while (start < this.lines.length) {
      let end = start;
      while (end + 1 < this.lines.length && this.lines[end]!.wrapped) {
        end += 1;
      }

      const flatCells: Cell[] = [];
      let cursorOffset: number | null = null;
      for (let r = start; r <= end; r += 1) {
        const line = this.lines[r]!;
        if (r === this.cursorRow) {
          cursorOffset = flatCells.length + this.cursorCol;
        }
        for (const cell of line.cells) flatCells.push(cell);
      }

      const firstId = this.lines[start]!.id;
      let row: MutableLine = { id: firstId, cells: [], wrapped: false };
      let consumed = 0;
      let idx = 0;
      let paraCursorMapped = false;
      let rowsEmitted = 0;

      while (idx < flatCells.length) {
        const cell = flatCells[idx]!;
        const hasCont = idx + 1 < flatCells.length && flatCells[idx + 1]?.continuation === true;
        const step = hasCont ? 2 : 1;
        if (row.cells.length > 0 && row.cells.length + step > nextCols) {
          row.wrapped = true;
          newLines.push(row);
          rowsEmitted += 1;
          row = { id: this.nextLineId++, cells: [], wrapped: false };
        }
        if (cursorOffset !== null && !paraCursorMapped && cursorOffset < consumed + step) {
          mappedRow = newLines.length;
          mappedCol = row.cells.length + (cursorOffset - consumed);
          paraCursorMapped = true;
          cursorMapped = true;
        }
        row.cells.push(cell);
        if (hasCont) row.cells.push(flatCells[idx + 1]!);
        consumed += step;
        idx += step;
      }

      newLines.push(row);
      rowsEmitted += 1;
      if (end === start && rowsEmitted === 1) row.snapshotLine = this.lines[start]!.snapshotLine;
      if (cursorOffset !== null && !paraCursorMapped) {
        const extra = Math.max(0, cursorOffset - consumed);
        mappedRow = newLines.length - 1;
        mappedCol = Math.min(nextCols, row.cells.length + extra);
        cursorMapped = true;
      }

      start = end + 1;
    }

    this.lines = newLines.length > 0 ? newLines : [{ id: this.nextLineId++, cells: [], wrapped: false }];
    if (cursorMapped) {
      this.cursorRow = Math.max(0, Math.min(this.lines.length - 1, mappedRow));
      this.cursorCol = Math.max(0, mappedCol);
    } else {
      this.cursorRow = Math.max(0, Math.min(this.lines.length - 1, this.cursorRow));
      this.cursorCol = Math.max(0, Math.min(nextCols, this.cursorCol));
    }
    this.enforceLimits();
  }

  clear(): void {
    this.lines = [{ id: this.nextLineId++, cells: [] }];
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.totalChars = 0;
  }

  get bracketedPaste(): boolean {
    return this.pasteEnabled;
  }

  hasContent(): boolean {
    return this.lines.length > 1 || (this.lines[0]?.cells.length ?? 0) > 0;
  }

  resetInputMode(): void {
    this.pasteEnabled = false;
  }

  resetSessionState(): void {
    this.resetInputMode();
    this.pendingEscape = '';
    this.controlString = null;
    this.style = { ...DEFAULT_STYLE };
    if (this.lines.length === 0) {
      this.lines.push({ id: this.nextLineId++, cells: [] });
    }
    this.cursorRow = this.lines.length - 1;
    this.cursorCol = 0;
  }

  resetAll(): void {
    this.resetSessionState();
    this.clear();
    this.truncated = false;
    this.droppedLines = 0;
  }

  append(chunk: string): void {
    if (!chunk) return;
    const text = this.pendingEscape + chunk;
    this.pendingEscape = '';

    let i = 0;
    while (i < text.length) {
      const code = text.charCodeAt(i);

      if (this.controlString !== null) {
        const cancelled = code === 0x18 || code === 0x1a;
        if (code === 0x1b || cancelled || (code === 0x07 && this.controlString === 'osc')) {
          this.controlString = null;
        }
        if (code !== 0x1b) i += 1;
        continue;
      }

      if (code === 0x1b) {
        if (i + 1 >= text.length) {
          this.pendingEscape = text.slice(i);
          break;
        }
        const next = text[i + 1];
        if (next === 'c') this.resetAll();
        if (next === '[') {
          let j = i + 2;
          while (j < text.length) {
            const c = text.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) break;
            j += 1;
          }
          if (j >= text.length) {
            if (text.length - i <= 64) {
              this.pendingEscape = text.slice(i);
              break;
            }
            i += 2;
            continue;
          }
          const params = text.slice(i + 2, j);
          const cmd = text[j]!;
          this.handleCsi(params, cmd);
          i = j + 1;
          continue;
        }
        if (next === ']' || next === 'P' || next === 'X' || next === '^' || next === '_') {
          this.controlString = next === ']' ? 'osc' : 'other';
          i += 2;
          continue;
        }
        if (next === '(' || next === ')' || next === '*' || next === '+') {
          if (i + 2 >= text.length) {
            this.pendingEscape = text.slice(i);
            break;
          }
          i += 3;
          continue;
        }
        i += 2;
        continue;
      }

      if (code === 0x0d) {
        this.cursorCol = 0;
        i += 1;
        continue;
      }
      if (code === 0x0a) {
        this.newLine();
        i += 1;
        continue;
      }
      if (code === 0x08) {
        if (this.cursorCol > 0) this.cursorCol -= 1;
        i += 1;
        continue;
      }
      if (code === 0x09) {
        const spaces = 8 - (this.cursorCol % 8);
        for (let s = 0; s < spaces; s += 1) this.writeChar(' ');
        i += 1;
        continue;
      }
      if (code < 0x20 || code === 0x7f) {
        i += 1;
        continue;
      }

      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          this.writeChar(text.slice(i, i + 2));
          i += 2;
          continue;
        }
      }
      this.writeChar(text[i]!);
      i += 1;
    }

    this.enforceLimits();
  }

  snapshot(): TerminalBufferSnapshot {
    return {
      lines: this.lines.map((line) => (line.snapshotLine ??= snapshotLineOf(line))),
      truncated: this.truncated,
      droppedLines: this.droppedLines,
    };
  }

  plainText(): string {
    return this.lines
      .map((line) => line.cells.map((cell) => cell.ch).join(''))
      .join('\n');
  }

  private currentLine(): MutableLine {
    if (this.lines.length === 0) {
      this.lines.push({ id: this.nextLineId++, cells: [] });
      this.cursorRow = 0;
    }
    if (this.cursorRow < 0) this.cursorRow = 0;
    if (this.cursorRow >= this.lines.length) this.cursorRow = this.lines.length - 1;
    return this.lines[this.cursorRow]!;
  }

  private editCurrentLine(): MutableLine {
    const line = this.currentLine();
    if (line.snapshotLine) line.snapshotLine = undefined;
    return line;
  }

  private newLine(): void {
    this.currentLine().wrapped = false;
    this.cursorRow += 1;
    if (this.cursorRow >= this.lines.length) {
      this.lines.push({ id: this.nextLineId++, cells: [], wrapped: false });
      this.cursorRow = this.lines.length - 1;
    }
    this.cursorCol = 0;
  }

  private clearOverlappedWideCell(line: MutableLine, col: number): void {
    const existing = line.cells[col];
    if (!existing) return;
    if (existing.continuation && col > 0) {
      const lead = line.cells[col - 1]!;
      this.totalChars += 1 - lead.ch.length;
      line.cells[col - 1] = { ch: ' ', style: { ...lead.style } };
      this.totalChars += 1 - existing.ch.length;
      line.cells[col] = { ch: ' ', style: { ...existing.style } };
    } else if (col + 1 < line.cells.length && line.cells[col + 1]?.continuation) {
      line.cells[col + 1] = { ch: ' ', style: { ...existing.style } };
      this.totalChars += 1;
    }
  }

  private appendZeroWidth(ch: string): void {
    const cells = this.currentLine().cells;
    const col = cells[this.cursorCol - 1]?.continuation ? this.cursorCol - 2 : this.cursorCol - 1;
    const base = cells[col];
    if (!base || base.ch.length + ch.length > MAX_CELL_CHARS) return;
    this.editCurrentLine().cells[col] = { ...base, ch: base.ch + ch };
    this.totalChars += ch.length;
    if (this.totalChars > this.maxChars + 512) this.enforceLimits();
  }

  private writeChar(ch: string): void {
    const width = charDisplayWidth(ch);
    if (width === 0) {
      this.appendZeroWidth(ch);
      return;
    }
    if (this.cols !== null && this.cursorCol + width > this.cols) {
      this.currentLine().wrapped = true;
      this.cursorRow += 1;
      if (this.cursorRow >= this.lines.length) {
        this.lines.push({ id: this.nextLineId++, cells: [], wrapped: false });
        this.cursorRow = this.lines.length - 1;
      }
      this.cursorCol = 0;
    }
    const line = this.editCurrentLine();
    if (this.cursorCol > line.cells.length && this.cursorCol > this.maxLineCells) {
      this.cursorCol = Math.max(line.cells.length, this.maxLineCells);
    }
    while (line.cells.length < this.cursorCol) {
      line.cells.push({ ch: ' ', style: { ...DEFAULT_STYLE } });
      this.totalChars += 1;
    }
    this.clearOverlappedWideCell(line, this.cursorCol);
    if (width === 2 && this.cursorCol + 1 < line.cells.length) {
      this.clearOverlappedWideCell(line, this.cursorCol + 1);
    }
    if (this.cursorCol < line.cells.length) {
      const prevLen = line.cells[this.cursorCol]!.ch.length;
      line.cells[this.cursorCol] = { ch, style: { ...this.style } };
      this.totalChars += ch.length - prevLen;
    } else {
      line.cells.push({ ch, style: { ...this.style } });
      this.totalChars += ch.length;
    }
    if (width === 2) {
      const nextCol = this.cursorCol + 1;
      if (nextCol < line.cells.length) {
        const prevLen = line.cells[nextCol]!.ch.length;
        line.cells[nextCol] = { ch: '', style: { ...this.style }, continuation: true };
        this.totalChars -= prevLen;
      } else {
        line.cells.push({ ch: '', style: { ...this.style }, continuation: true });
      }
    }
    this.cursorCol += width;
    if (line.cells.length > this.maxLineCells + 256 || this.totalChars > this.maxChars + 512) {
      this.enforceLimits();
    }
  }

  private handleCsi(params: string, cmd: string): void {
    if (cmd === 'p' && params === '!') {
      this.resetInputMode();
      return;
    }
    if (cmd === 'h' || cmd === 'l') {
      if (/^\?[\d;]+$/.test(params) && params.slice(1).split(';').some((mode) => Number(mode) === 2004)) {
        this.pasteEnabled = cmd === 'h';
      }
      return;
    }
    if (cmd === 'm') {
      if (/^[\d;:]*$/.test(params)) this.applySgr(params);
      return;
    }
    if (cmd === 'J') {
      const mode = params === '' ? 0 : Number.parseInt(params, 10);
      if (mode === 0) {
        const line = this.editCurrentLine();
        if (this.cursorCol < line.cells.length && line.cells[this.cursorCol]?.continuation) {
          this.clearOverlappedWideCell(line, this.cursorCol);
        }
        const removed = line.cells.splice(this.cursorCol);
        for (const c of removed) this.totalChars -= c.ch.length;
        line.wrapped = false;
        const removedLines = this.lines.splice(this.cursorRow + 1);
        for (const rl of removedLines) {
          for (const c of rl.cells) this.totalChars -= c.ch.length;
        }
      } else if (mode === 2 || mode === 3) {
        this.clear();
      }
      return;
    }
    if (cmd === 'K') {
      const line = this.editCurrentLine();
      const mode = params === '' ? 0 : Number.parseInt(params, 10);
      if (mode === 0) {
        if (this.cursorCol < line.cells.length && line.cells[this.cursorCol]?.continuation) {
          this.clearOverlappedWideCell(line, this.cursorCol);
        }
        const removed = line.cells.splice(this.cursorCol);
        for (const c of removed) this.totalChars -= c.ch.length;
        line.wrapped = false;
      } else if (mode === 1) {
        const end = Math.min(this.cursorCol, line.cells.length - 1);
        if (end >= 0 && end + 1 < line.cells.length && line.cells[end + 1]?.continuation) {
          this.clearOverlappedWideCell(line, end + 1);
        }
        for (let idx = 0; idx <= end; idx += 1) {
          const prev = line.cells[idx]!;
          this.totalChars += 1 - prev.ch.length;
          line.cells[idx] = { ch: ' ', style: { ...DEFAULT_STYLE } };
        }
      } else if (mode === 2) {
        for (const c of line.cells) this.totalChars -= c.ch.length;
        line.cells.length = 0;
        line.wrapped = false;
      }
      return;
    }
    if (cmd === '@') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      const line = this.editCurrentLine();
      const colCap = this.cols !== null ? this.cols : this.maxLineCells;
      if (this.cursorCol < colCap && this.cursorCol < line.cells.length) {
        const insertCount = Math.min(n, colCap - this.cursorCol);
        if (line.cells[this.cursorCol]?.continuation) {
          this.clearOverlappedWideCell(line, this.cursorCol);
        }
        const blanks: Cell[] = Array.from({ length: insertCount }, () => ({
          ch: ' ',
          style: { ...DEFAULT_STYLE },
        }));
        line.cells.splice(this.cursorCol, 0, ...blanks);
        this.totalChars += insertCount;
        if (line.cells.length > colCap) {
          if (line.cells[colCap]?.continuation) {
            this.clearOverlappedWideCell(line, colCap);
          }
          const overflow = line.cells.splice(colCap);
          for (const c of overflow) this.totalChars -= c.ch.length;
        }
      }
      return;
    }
    if (cmd === 'P') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      const line = this.editCurrentLine();
      if (this.cursorCol < line.cells.length) {
        const deleteCount = Math.min(n, line.cells.length - this.cursorCol);
        if (line.cells[this.cursorCol]?.continuation) {
          this.clearOverlappedWideCell(line, this.cursorCol);
        }
        const afterEnd = this.cursorCol + deleteCount;
        if (afterEnd < line.cells.length && line.cells[afterEnd]?.continuation) {
          this.clearOverlappedWideCell(line, afterEnd);
        }
        const removed = line.cells.splice(this.cursorCol, deleteCount);
        for (const c of removed) this.totalChars -= c.ch.length;
        if (line.wrapped && this.cols !== null) {
          while (line.cells.length < this.cols) {
            line.cells.push({ ch: ' ', style: { ...DEFAULT_STYLE } });
            this.totalChars += 1;
          }
        }
      }
      return;
    }
    if (cmd === 'X') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      const line = this.editCurrentLine();
      const colCap = this.cols !== null ? this.cols : this.maxLineCells;
      const end = Math.min(colCap, line.cells.length, this.cursorCol + n);
      for (let idx = this.cursorCol; idx < end; idx += 1) {
        this.clearOverlappedWideCell(line, idx);
        const prev = line.cells[idx]!;
        this.totalChars += 1 - prev.ch.length;
        line.cells[idx] = { ch: ' ', style: { ...DEFAULT_STYLE } };
      }
      return;
    }
    if (cmd === 'A') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      this.cursorRow = Math.max(0, this.cursorRow - n);
      return;
    }
    if (cmd === 'B') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      this.cursorRow = Math.min(this.lines.length - 1, this.cursorRow + n);
      return;
    }
    if (cmd === 'E') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      this.cursorRow = Math.min(this.lines.length - 1, this.cursorRow + n);
      this.cursorCol = 0;
      return;
    }
    if (cmd === 'F') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      this.cursorRow = Math.max(0, this.cursorRow - n);
      this.cursorCol = 0;
      return;
    }
    if (cmd === 'G') {
      const col = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      const colCap = this.cols !== null ? this.cols - 1 : this.maxLineCells;
      this.cursorCol = Math.min(colCap, col - 1);
      return;
    }
    if (cmd === 'D') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      this.cursorCol = Math.max(0, this.cursorCol - n);
      return;
    }
    if (cmd === 'C') {
      const n = Math.max(1, Number.parseInt(params || '1', 10) || 1);
      const colCap = this.cols !== null ? this.cols - 1 : this.maxLineCells;
      this.cursorCol = Math.min(colCap, this.cursorCol + n);
      return;
    }
  }

  private applySgr(params: string): void {
    const parts = params === '' ? [0] : params.split(';').map((p) => Number.parseInt(p || '0', 10));
    let idx = 0;
    while (idx < parts.length) {
      const code = parts[idx]!;
      if (Number.isNaN(code)) {
        idx += 1;
        continue;
      }
      if (code === 0) {
        this.style = { ...DEFAULT_STYLE };
      } else if (code === 1) {
        this.style.bold = true;
      } else if (code === 2) {
        this.style.dim = true;
      } else if (code === 3) {
        this.style.italic = true;
      } else if (code === 4) {
        this.style.underline = true;
      } else if (code === 7) {
        this.style.inverse = true;
      } else if (code === 22) {
        this.style.bold = false;
        this.style.dim = false;
      } else if (code === 23) {
        this.style.italic = false;
      } else if (code === 24) {
        this.style.underline = false;
      } else if (code === 27) {
        this.style.inverse = false;
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97) || code === 39) {
        this.style.tone = ansiColorToTone(code);
      } else if (code === 38 || code === 48) {
        const mode = parts[idx + 1];
        if (mode === 5 && idx + 2 < parts.length) {
          if (code === 38) {
            const n = parts[idx + 2]!;
            if (n >= 0 && n <= 7) this.style.tone = ansiColorToTone(30 + n);
            else if (n >= 8 && n <= 15) this.style.tone = ansiColorToTone(90 + (n - 8));
            else this.style.tone = 'default';
          }
          idx += 3;
          continue;
        }
        if (mode === 2 && idx + 4 < parts.length) {
          idx += 5;
          continue;
        }
      }
      idx += 1;
    }
  }

  private trimCurrentLine(): void {
    const line = this.currentLine();
    if (line.cells.length === 0) return;
    if (line.cells.length <= this.maxLineCells && this.totalChars <= this.maxChars) return;

    const excessCells = Math.max(0, line.cells.length - this.maxLineCells);
    const excessChars = Math.max(0, this.totalChars - this.maxChars);
    let dropCount = 0;
    let removedChars = 0;
    while (
      dropCount < line.cells.length &&
      (dropCount < excessCells || removedChars < excessChars)
    ) {
      removedChars += line.cells[dropCount]!.ch.length;
      dropCount += 1;
    }
    if (dropCount < line.cells.length && line.cells[dropCount]?.continuation) {
      dropCount += 1;
    }
    if (dropCount > 0) {
      line.snapshotLine = undefined;
      line.cells.splice(0, dropCount);
      this.totalChars = Math.max(0, this.totalChars - removedChars);
      this.cursorCol = Math.max(0, this.cursorCol - dropCount);
      this.truncated = true;
    }
  }

  private enforceLimits(): void {
    while (
      this.lines.length > 1 &&
      (this.lines.length > this.maxLines || this.totalChars > this.maxChars)
    ) {
      const removed = this.lines.shift()!;
      for (const c of removed.cells) this.totalChars -= c.ch.length;
      this.cursorRow = Math.max(0, this.cursorRow - 1);
      this.droppedLines += 1;
      this.truncated = true;
    }
    if (this.totalChars < 0) this.totalChars = 0;
    this.trimCurrentLine();
  }
}
