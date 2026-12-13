import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const requireDesktop = createRequire(new URL('../../apps/desktop/package.json', import.meta.url));
let cachedTs;
function loadTs() {
  if (!cachedTs) cachedTs = requireDesktop('typescript');
  return cachedTs;
}

export const JS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
export const CSS_EXTS = new Set(['.css', '.scss']);
export const NATIVE_SCRIPT_EXTS = new Set(['.swift', '.rs', '.kt', '.py', '.sh']);
export const ALL_CHECKED_EXTS = new Set([...JS_EXTS, ...CSS_EXTS, ...NATIVE_SCRIPT_EXTS]);

const SKIP_PREFIXES = [
  'apps/desktop/drizzle/',
  'apps/desktop/resources/',
  'apps/desktop/public/',
  'apps/desktop/src/renderer/vendor/',
  'apps/android-platform-tools-bin/',
  'apps/pi-bin/',
  'packages/opencli-vendor/',
  'tools/pi/updates/',
  'dependency-patches/',
  'prototypes/',
];

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'coverage',
  '.vite',
  '.expo',
  '.turbo',
  '_generated',
  '_vendor',
  'vendor',
  'target',
]);

export const SCAN_ROOTS = ['apps', 'packages', 'scripts', 'deploy', 'tools'];

export function toPosix(p) {
  return p.replace(/\\/g, '/');
}

export function isCommentCheckedFile(relPath) {
  const rel = toPosix(relPath);
  const lower = rel.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.min.js') || lower.endsWith('.min.css')) return false;
  const ext = path.extname(lower);
  if (!ALL_CHECKED_EXTS.has(ext)) return false;
  for (const prefix of SKIP_PREFIXES) {
    if (rel.startsWith(prefix)) return false;
  }
  const segments = rel.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    if (SKIP_DIR_NAMES.has(segments[i])) return false;
  }
  return true;
}

const COMMON_DIRECTIVE_RE =
  /(?:SPDX-License-Identifier\s*:|\bCopyright\s+(?:\(c\)|©|\d{4})|\bLicensed\s+under\s+the\b|^\s*(?:\/\/|\/\*|#)\s*(?:@generated\b|AUTO-GENERATED\b|GENERATED\s+by\b)|(?:BEGIN|END)\s+GENERATED\s+DS-8:)/i;

const JS_DIRECTIVE_RE =
  /(?:@vitest-environment\b|\beslint-(?:disable|enable)(?:-next-line|-line)?\b|^\/\*\s*(?:global|eslint)\b|@ts-(?:expect-error|ignore|nocheck|check)\b|^\s*\/\/\/\s*<reference\b|@vite-ignore\b|\bwebpackIgnore\b|\bwebpackChunkName\b|@__PURE__\b|@__NO_SIDE_EFFECTS__\b|@jsx(?:ImportSource|Runtime|Frag)?\b|@preserve\b|@license\b|\b(?:c8|v8|istanbul)\s+ignore\b|\bprettier-ignore\b|\bmemo-ignore-prop\s*:|\breset-modules\s*:|\breal-wait\s*:|\bsymlink-platform-skip\s*:|\bdesign:\s*intrinsic-geometry\s*(?:[—–:-]+)\s*[^\s*/>-]|^\/\*\s*(?:BEGIN|END)\s+(?:RTC|TRANSFORM|NETWORK_STATS)\s*\*\/$)/;

const JS_JSDOC_TYPE_RE =
  /^\/\*\*[\s\S]*@(?:type\s*\{|typedef\b|template\b|satisfies\s*\{|param\s*\{|returns?\s*\{|callback\b|import\b|overload\b|enum\s*\{|augments\s*\{|extends\s*\{|implements\s*\{)/;
const CSS_DIRECTIVE_RE = /(?:\bstylelint-(?:disable|enable)\b|\bprettier-ignore\b|\bdesign:\s*intrinsic-geometry\s*(?:[—–:-]+)\s*[^\s*/>-])/;
const SWIFT_DIRECTIVE_RE =
  /(?:^\s*\/\/\s*swift-tools-version\s*:|\bswiftlint:(?:disable|enable)\b|\bswift-format-ignore\b|^\/\*\s*LOCALIZED_STRINGS\s*\*\/$)/;
const RUST_DIRECTIVE_RE = /\brustfmt::skip\b/;
const KOTLIN_DIRECTIVE_RE = /(?:\bktlint\b|\bnoinspection\b)/;
const PYTHON_DIRECTIVE_RE =
  /(?:coding[:=]\s*[-\w.]+|\btype:\s*ignore\b|\bnoqa\b|\bpragma:\s*no\s*cover\b|\bfmt:\s*(?:off|on|skip)\b|\bruff:\s*noqa\b|\bpylint:|\bmypy:|\bnosec\b|\bbandit:)/i;
const SHELL_DIRECTIVE_RE = /(?:\bshellcheck\b|\bcindy-dco-signoff-hook:|\bcindy-managed:)/;

export function isAllowedDirectiveComment(text, { ext, startLine }) {
  if (startLine === 1 && text.startsWith('#!')) return true;
  if (COMMON_DIRECTIVE_RE.test(text)) return true;
  if (JS_EXTS.has(ext)) {
    if (JS_DIRECTIVE_RE.test(text)) return true;
    if ((ext === '.js' || ext === '.mjs' || ext === '.cjs') && JS_JSDOC_TYPE_RE.test(text)) return true;
    return false;
  }
  if (CSS_EXTS.has(ext)) return CSS_DIRECTIVE_RE.test(text);
  if (ext === '.swift') return SWIFT_DIRECTIVE_RE.test(text);
  if (ext === '.rs') return RUST_DIRECTIVE_RE.test(text);
  if (ext === '.kt') return KOTLIN_DIRECTIVE_RE.test(text);
  if (ext === '.py') {
    if (startLine <= 2 && /coding[:=]\s*[-\w.]+/.test(text)) return true;
    return PYTHON_DIRECTIVE_RE.test(text);
  }
  if (ext === '.sh') return SHELL_DIRECTIVE_RE.test(text);
  return false;
}

function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function parseTsSource(ts, relPath, source) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.tsx') return ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if (ext === '.jsx') return ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  if (ext === '.ts') return ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const plain = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (plain.parseDiagnostics.length === 0) return plain;
  const jsx = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  return jsx.parseDiagnostics.length < plain.parseDiagnostics.length ? jsx : plain;
}

function extractJsCommentAnalysis(relPath, source) {
  const ts = loadTs();
  const sf = parseTsSource(ts, relPath, source);
  const ext = path.extname(relPath).toLowerCase();
  const lineStarts = buildLineStarts(source);
  const byKey = new Map();
  const emptyJsxExprs = [];
  const checkedPos = new Set();

  function addRanges(ranges) {
    if (!ranges) return;
    for (const r of ranges) {
      const key = `${r.pos}:${r.end}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          pos: r.pos,
          end: r.end,
          text: source.slice(r.pos, r.end),
          startLine: offsetToLine(lineStarts, r.pos),
          kind: r.kind === ts.SyntaxKind.MultiLineCommentTrivia ? 'block' : 'line',
        });
      }
    }
  }

  function visit(node) {
    if (ts.isJsxExpression(node) && !node.expression) {
      emptyJsxExprs.push({ pos: node.getStart(sf), end: node.getEnd() });
    }
    if (!checkedPos.has(node.pos)) {
      checkedPos.add(node.pos);
      addRanges(ts.getLeadingCommentRanges(source, node.pos));
      addRanges(ts.getTrailingCommentRanges(source, node.pos));
    }
    if (!checkedPos.has(node.end)) {
      addRanges(ts.getTrailingCommentRanges(source, node.end));
    }
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  }

  visit(sf);

  const comments = [...byKey.values()].sort((a, b) => a.pos - b.pos);
  const disallowed = [];
  const removals = [];
  const handledInsideJsx = new Set();

  for (const expr of emptyJsxExprs) {
    const inside = comments.filter((c) => c.pos >= expr.pos && c.end <= expr.end);
    if (inside.length === 0) continue;
    const insideDisallowed = inside.filter((c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }));
    if (insideDisallowed.length === inside.length) {
      for (const c of inside) {
        handledInsideJsx.add(`${c.pos}:${c.end}`);
        disallowed.push(c);
      }
      removals.push({ pos: expr.pos, end: expr.end, kind: 'jsx-comment' });
    }
  }

  for (const c of comments) {
    const key = `${c.pos}:${c.end}`;
    if (handledInsideJsx.has(key)) continue;
    if (!isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine })) {
      disallowed.push(c);
      removals.push({ pos: c.pos, end: c.end, kind: c.kind });
    }
  }

  removals.sort((a, b) => a.pos - b.pos);
  disallowed.sort((a, b) => a.pos - b.pos);
  return { comments, disallowed, removals, parseDiagnosticCount: sf.parseDiagnostics.length };
}

function extractCssComments(relPath, source) {
  const ext = path.extname(relPath).toLowerCase();
  const isScss = ext === '.scss';
  const lineStarts = buildLineStarts(source);
  const comments = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if ((ch === 'u' || ch === 'U') && source.slice(i, i + 4).toLowerCase() === 'url(') {
      const prev = i > 0 ? source[i - 1] : '';
      if (!/[A-Za-z0-9_-]/.test(prev)) {
        i += 4;
        while (i < n && /[ \t\r\n]/.test(source[i])) i++;
        if (i < n && source[i] !== "'" && source[i] !== '"') {
          while (i < n && source[i] !== ')') {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            i++;
          }
          if (i < n) i++;
        }
        continue;
      }
    }

    if (ch === '/' && next === '*') {
      const pos = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < n) i += 2;
      comments.push({
        pos,
        end: i,
        text: source.slice(pos, i),
        startLine: offsetToLine(lineStarts, pos),
        kind: 'block',
      });
      continue;
    }

    if (isScss && ch === '/' && next === '/') {
      const pos = i;
      i += 2;
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i++;
      comments.push({
        pos,
        end: i,
        text: source.slice(pos, i),
        startLine: offsetToLine(lineStarts, pos),
        kind: 'line',
      });
      continue;
    }

    i++;
  }

  return comments;
}

function scanNestedBlockComment(source, start) {
  let i = start + 2;
  let depth = 1;
  const n = source.length;
  while (i < n && depth > 0) {
    if (source[i] === '/' && source[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (source[i] === '*' && source[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

function extractSwiftComments(source) {
  const lineStarts = buildLineStarts(source);
  const comments = [];
  const n = source.length;
  let i = 0;

  function scanString(hashes, multiline) {
    while (i < n) {
      if (source[i] === '\\') {
        let h = 0;
        while (h < hashes && source[i + 1 + h] === '#') h++;
        if (h === hashes && source[i + 1 + h] === '(') {
          i += 2 + hashes;
          scanCode(true);
          continue;
        }
        if (hashes === 0) {
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (multiline) {
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          let h = 0;
          while (h < hashes && source[i + 3 + h] === '#') h++;
          if (h === hashes) {
            i += 3 + hashes;
            return;
          }
        }
        i++;
      } else {
        if (source[i] === '"') {
          let h = 0;
          while (h < hashes && source[i + 1 + h] === '#') h++;
          if (h === hashes) {
            i += 1 + hashes;
            return;
          }
        }
        if (source[i] === '\n') return;
        i++;
      }
    }
  }

  function scanCode(stopAtParen) {
    let parenDepth = stopAtParen ? 1 : 0;
    while (i < n) {
      const ch = source[i];
      const next = source[i + 1];

      if (stopAtParen) {
        if (ch === '(') {
          parenDepth++;
          i++;
          continue;
        }
        if (ch === ')') {
          parenDepth--;
          i++;
          if (parenDepth === 0) return;
          continue;
        }
      }

      if (ch === '/' && next === '/') {
        const pos = i;
        i += 2;
        while (i < n && source[i] !== '\n' && source[i] !== '\r') i++;
        comments.push({
          pos,
          end: i,
          text: source.slice(pos, i),
          startLine: offsetToLine(lineStarts, pos),
          kind: 'line',
        });
        continue;
      }

      if (ch === '/' && next === '*') {
        const pos = i;
        i = scanNestedBlockComment(source, pos);
        comments.push({
          pos,
          end: i,
          text: source.slice(pos, i),
          startLine: offsetToLine(lineStarts, pos),
          kind: 'block',
        });
        continue;
      }

      if (ch === '#') {
        let j = i;
        while (j < n && source[j] === '#') j++;
        if (source[j] === '"') {
          const hashes = j - i;
          if (source[j + 1] === '"' && source[j + 2] === '"') {
            i = j + 3;
            scanString(hashes, true);
          } else {
            i = j + 1;
            scanString(hashes, false);
          }
          continue;
        }
        i++;
        continue;
      }

      if (ch === '"') {
        if (source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          scanString(0, true);
        } else {
          i += 1;
          scanString(0, false);
        }
        continue;
      }

      i++;
    }
  }

  scanCode(false);
  return comments;
}

function extractRustComments(source) {
  const lineStarts = buildLineStarts(source);
  const comments = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const pos = i;
      i += 2;
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i++;
      comments.push({
        pos,
        end: i,
        text: source.slice(pos, i),
        startLine: offsetToLine(lineStarts, pos),
        kind: 'line',
      });
      continue;
    }

    if (ch === '/' && next === '*') {
      const pos = i;
      i = scanNestedBlockComment(source, pos);
      comments.push({
        pos,
        end: i,
        text: source.slice(pos, i),
        startLine: offsetToLine(lineStarts, pos),
        kind: 'block',
      });
      continue;
    }

    const prev = i > 0 ? source[i - 1] : '';
    const isIdentBefore = /[A-Za-z0-9_]/.test(prev);

    if (!isIdentBefore) {
      let rStart = -1;
      if (ch === 'r') rStart = i + 1;
      else if ((ch === 'b' || ch === 'c') && next === 'r') rStart = i + 2;
      if (rStart !== -1) {
        let j = rStart;
        while (j < n && source[j] === '#') j++;
        if (source[j] === '"') {
          const hashes = j - rStart;
          i = j + 1;
          while (i < n) {
            if (source[i] === '"') {
              let h = 0;
              while (h < hashes && source[i + 1 + h] === '#') h++;
              if (h === hashes) {
                i += 1 + hashes;
                break;
              }
            }
            i++;
          }
          continue;
        }
      }
    }

    if (ch === '"') {
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "'") {
      if (source[i + 1] === '\\') {
        let j = i + 2;
        while (j < n && source[j] !== "'" && source[j] !== '\n' && j - i < 16) j++;
        if (source[j] === "'") {
          i = j + 1;
          continue;
        }
      } else if (i + 2 < n && source[i + 1] !== "'" && source[i + 1] !== '\n' && source[i + 2] === "'") {
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    i++;
  }

  return comments;
}

function extractKotlinComments(source) {
  const lineStarts = buildLineStarts(source);
  const comments = [];
  const n = source.length;
  let i = 0;

  function scanRawString() {
    while (i < n) {
      if (source[i] === '$' && source[i + 1] === '{') {
        i += 2;
        scanCode(true);
        continue;
      }
      if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
        i += 3;
        while (i < n && source[i] === '"') i++;
        return;
      }
      i++;
    }
  }

  function scanNormalString() {
    while (i < n) {
      if (source[i] === '\\') {
        i += 2;
        continue;
      }
      if (source[i] === '$' && source[i + 1] === '{') {
        i += 2;
        scanCode(true);
        continue;
      }
      if (source[i] === '"') {
        i++;
        return;
      }
      if (source[i] === '\n') return;
      i++;
    }
  }

  function scanCode(stopAtBrace) {
    let braceDepth = stopAtBrace ? 1 : 0;
    while (i < n) {
      const ch = source[i];
      const next = source[i + 1];

      if (stopAtBrace) {
        if (ch === '{') {
          braceDepth++;
          i++;
          continue;
        }
        if (ch === '}') {
          braceDepth--;
          i++;
          if (braceDepth === 0) return;
          continue;
        }
      }

      if (ch === '/' && next === '/') {
        const pos = i;
        i += 2;
        while (i < n && source[i] !== '\n' && source[i] !== '\r') i++;
        comments.push({
          pos,
          end: i,
          text: source.slice(pos, i),
          startLine: offsetToLine(lineStarts, pos),
          kind: 'line',
        });
        continue;
      }

      if (ch === '/' && next === '*') {
        const pos = i;
        i = scanNestedBlockComment(source, pos);
        comments.push({
          pos,
          end: i,
          text: source.slice(pos, i),
          startLine: offsetToLine(lineStarts, pos),
          kind: 'block',
        });
        continue;
      }

      if (ch === '"') {
        if (source[i + 1] === '"' && source[i + 2] === '"') {
          i += 3;
          scanRawString();
        } else {
          i += 1;
          scanNormalString();
        }
        continue;
      }

      if (ch === "'") {
        i++;
        while (i < n && source[i] !== "'" && source[i] !== '\n') {
          if (source[i] === '\\') i += 2;
          else i++;
        }
        if (i < n && source[i] === "'") i++;
        continue;
      }

      i++;
    }
  }

  scanCode(false);
  return comments;
}

function extractPythonComments(source) {
  const lineStarts = buildLineStarts(source);
  const comments = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];

    if (ch === '#') {
      const pos = i;
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i++;
      comments.push({
        pos,
        end: i,
        text: source.slice(pos, i),
        startLine: offsetToLine(lineStarts, pos),
        kind: 'line',
      });
      continue;
    }

    if (ch === "'" || ch === '"') {
      const q = ch;
      const isTriple = source[i + 1] === q && source[i + 2] === q;
      if (isTriple) {
        i += 3;
        while (i < n) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
            i += 3;
            break;
          }
          i++;
        }
      } else {
        i += 1;
        while (i < n) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === q) {
            i++;
            break;
          }
          if (source[i] === '\n') break;
          i++;
        }
      }
      continue;
    }

    i++;
  }

  return comments;
}

function extractShellComments(source) {
  const lineStarts = buildLineStarts(source);
  const comments = [];
  const lines = source.split(/\n/);
  let offset = 0;
  const heredocs = [];
  let inSingle = false;
  let inDouble = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const lineNum = idx + 1;
    const lineStart = offset;
    offset += rawLine.length + (idx < lines.length - 1 ? 1 : 0);

    if (heredocs.length > 0) {
      const active = heredocs[0];
      const check = active.stripTabs ? line.replace(/^\t+/, '') : line;
      if (check === active.delim) heredocs.shift();
      continue;
    }

    if (!inSingle && !inDouble) {
      const fullMatch = /^([ \t]*)(#.*)$/.exec(line);
      if (fullMatch) {
        const pos = lineStart + fullMatch[1].length;
        const end = lineStart + line.length;
        comments.push({
          pos,
          end,
          text: fullMatch[2],
          startLine: lineNum,
          kind: 'line',
        });
        continue;
      }
    }

    let paramDepth = 0;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === '\\') {
          j++;
          continue;
        }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === '\\') {
        j++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === '$' && line[j + 1] === '{') {
        paramDepth++;
        j++;
        continue;
      }
      if (ch === '}' && paramDepth > 0) {
        paramDepth--;
        continue;
      }
      if (ch === '<' && line[j + 1] === '<' && line[j + 2] !== '<') {
        const rest = line.slice(j + 2);
        const hm = /^(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(rest);
        if (hm) {
          heredocs.push({
            stripTabs: hm[1] === '-',
            delim: hm[2] || hm[3] || hm[4],
          });
          j += 1 + hm[0].length;
          continue;
        }
      }
      if (ch === '#' && paramDepth === 0 && j > 0 && /[ \t;)]/.test(line[j - 1])) {
        const pos = lineStart + j;
        const end = lineStart + line.length;
        comments.push({
          pos,
          end,
          text: line.slice(j),
          startLine: lineNum,
          kind: 'line',
        });
        break;
      }
    }
  }

  return comments;
}

export function findDisallowedComments(relPath, source) {
  const rel = toPosix(relPath);
  if (!isCommentCheckedFile(rel)) return [];
  const ext = path.extname(rel).toLowerCase();

  if (JS_EXTS.has(ext)) {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractJsCommentAnalysis(rel, source).disallowed;
  }

  if (CSS_EXTS.has(ext)) {
    if (!source.includes('/*') && !(ext === '.scss' && source.includes('//'))) return [];
    return extractCssComments(rel, source).filter(
      (c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }),
    );
  }

  if (ext === '.swift') {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractSwiftComments(source).filter(
      (c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }),
    );
  }

  if (ext === '.rs') {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractRustComments(source).filter(
      (c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }),
    );
  }

  if (ext === '.kt') {
    if (!source.includes('//') && !source.includes('/*')) return [];
    return extractKotlinComments(source).filter(
      (c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }),
    );
  }

  if (ext === '.py') {
    if (!source.includes('#')) return [];
    return extractPythonComments(source).filter(
      (c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }),
    );
  }

  if (ext === '.sh') {
    if (!source.includes('#')) return [];
    return extractShellComments(source).filter(
      (c) => !isAllowedDirectiveComment(c.text, { ext, startLine: c.startLine }),
    );
  }

  return [];
}

function couldFuseTokens(prev, next) {
  if (!prev || !next) return false;
  if (/[A-Za-z0-9_$]/.test(prev) && /[A-Za-z0-9_$]/.test(next)) return true;
  const pair = prev + next;
  return (
    pair === '++' ||
    pair === '--' ||
    pair === '//' ||
    pair === '/*' ||
    pair === '*/' ||
    pair === '==' ||
    pair === '!=' ||
    pair === '<=' ||
    pair === '>=' ||
    pair === '<<' ||
    pair === '>>' ||
    pair === '&&' ||
    pair === '||' ||
    pair === '??' ||
    pair === '..' ||
    pair === '::' ||
    pair === '->' ||
    pair === '=>' ||
    pair === '**'
  );
}

function countTrailingEols(text) {
  let count = 0;
  let i = text.length;
  while (i > 0) {
    if (text[i - 1] === '\n') {
      count++;
      i--;
      if (i > 0 && text[i - 1] === '\r') i--;
    } else {
      break;
    }
  }
  return count;
}

function trimTrailingEolsTo(text, maxEols) {
  let trailing = countTrailingEols(text);
  let end = text.length;
  while (trailing > maxEols && end > 0) {
    if (text[end - 1] === '\n') {
      end--;
      if (end > 0 && text[end - 1] === '\r') end--;
      trailing--;
    } else {
      break;
    }
  }
  return text.slice(0, end);
}

function scanBlankLines(source, pos, keepCount) {
  let cur = pos;
  let kept = 0;
  while (cur < source.length) {
    let lineEnd = cur;
    while (lineEnd < source.length && (source[lineEnd] === ' ' || source[lineEnd] === '\t')) lineEnd++;
    if (lineEnd < source.length && (source[lineEnd] === '\n' || (source[lineEnd] === '\r' && source[lineEnd + 1] === '\n'))) {
      const next = source[lineEnd] === '\r' ? lineEnd + 2 : lineEnd + 1;
      if (kept < keepCount) {
        kept++;
        cur = next;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  let skip = cur;
  while (skip < source.length) {
    let lineEnd = skip;
    while (lineEnd < source.length && (source[lineEnd] === ' ' || source[lineEnd] === '\t')) lineEnd++;
    if (lineEnd < source.length && (source[lineEnd] === '\n' || (source[lineEnd] === '\r' && source[lineEnd + 1] === '\n'))) {
      skip = source[lineEnd] === '\r' ? lineEnd + 2 : lineEnd + 1;
    } else {
      break;
    }
  }
  return { keepEnd: cur, skipEnd: skip };
}

function applyRemovals(source, rawRemovals) {
  if (rawRemovals.length === 0) return source;
  const eol = source.includes('\r\n') ? '\r\n' : '\n';

  const merged = [];
  for (const r of rawRemovals) {
    if (merged.length > 0) {
      const prev = merged[merged.length - 1];
      const between = source.slice(prev.end, r.pos);
      if (/^[ \t]*$/.test(between)) {
        prev.end = r.end;
        if (r.kind === 'block' || prev.kind === 'block') prev.kind = 'block';
        continue;
      }
    }
    merged.push({ ...r });
  }

  let out = '';
  let cursor = 0;

  for (let idx = 0; idx < merged.length; idx++) {
    const { pos, end, kind } = merged[idx];
    if (pos < cursor) continue;

    let lineStart = pos;
    while (lineStart > cursor && source[lineStart - 1] !== '\n') lineStart--;
    const beforeOnLine = source.slice(lineStart, pos);
    const onlyWsBefore = /^[ \t]*$/.test(beforeOnLine);

    let lineEnd = end;
    while (lineEnd < source.length && source[lineEnd] !== '\n' && source[lineEnd] !== '\r') lineEnd++;
    const afterOnLine = source.slice(end, lineEnd);
    const onlyWsAfter = /^[ \t]*$/.test(afterOnLine);

    const hasNewlineAfter = lineEnd < source.length;
    let nextLineStart = lineEnd;
    if (source[nextLineStart] === '\r' && source[nextLineStart + 1] === '\n') nextLineStart += 2;
    else if (source[nextLineStart] === '\n') nextLineStart += 1;

    if (onlyWsBefore && onlyWsAfter && (lineStart === 0 || source[lineStart - 1] === '\n')) {
      out += source.slice(cursor, lineStart);
      cursor = hasNewlineAfter ? nextLineStart : lineEnd;
      if (out.length === 0) {
        const { skipEnd } = scanBlankLines(source, cursor, 0);
        cursor = skipEnd;
      } else if (/^#![^\n]*\r?\n$/.test(out)) {
        const { keepEnd, skipEnd } = scanBlankLines(source, cursor, 1);
        if (skipEnd < source.length) out += source.slice(cursor, keepEnd);
        cursor = skipEnd;
      } else {
        const trailingEols = countTrailingEols(out);
        const keepCount = Math.max(0, 2 - trailingEols);
        const { keepEnd, skipEnd } = scanBlankLines(source, cursor, keepCount);
        if (skipEnd < source.length) out += source.slice(cursor, keepEnd);
        cursor = skipEnd;
        if (cursor === source.length && countTrailingEols(out) > 1) {
          out = trimTrailingEolsTo(out, 1);
        }
      }
      continue;
    }

    if (!onlyWsBefore && onlyWsAfter) {
      let trimStart = pos;
      while (trimStart > cursor && (source[trimStart - 1] === ' ' || source[trimStart - 1] === '\t')) {
        trimStart--;
      }
      out += source.slice(cursor, trimStart);
      cursor = lineEnd;
      continue;
    }

    if (onlyWsBefore && !onlyWsAfter) {
      out += source.slice(cursor, pos);
      let skipEnd = end;
      while (skipEnd < lineEnd && (source[skipEnd] === ' ' || source[skipEnd] === '\t')) skipEnd++;
      cursor = skipEnd;
      continue;
    }

    const removedText = source.slice(pos, end);
    const prevChar = pos > 0 ? source[pos - 1] : '';
    const nextChar = end < source.length ? source[end] : '';
    let replacement = '';
    if (kind === 'jsx-comment') {
      replacement = '';
    } else if (removedText.includes('\n')) {
      let trimStart = pos;
      while (trimStart > cursor && (source[trimStart - 1] === ' ' || source[trimStart - 1] === '\t')) {
        trimStart--;
      }
      out += source.slice(cursor, trimStart) + eol;
      cursor = end;
      continue;
    } else if (couldFuseTokens(prevChar, nextChar)) {
      replacement = ' ';
    } else if (prevChar === ' ' && nextChar === ' ') {
      out += source.slice(cursor, pos);
      cursor = end + 1;
      continue;
    }
    out += source.slice(cursor, pos) + replacement;
    cursor = end;
  }

  out += source.slice(cursor);

  if (out.length > 0 && !out.endsWith('\n') && source.endsWith('\n')) {
    out += eol;
  }
  return out;
}

export function stripOrdinaryComments(relPath, source) {
  const rel = toPosix(relPath);
  if (!isCommentCheckedFile(rel)) {
    return { changed: false, output: source, removedCount: 0 };
  }
  const ext = path.extname(rel).toLowerCase();

  if (JS_EXTS.has(ext)) {
    if (!source.includes('//') && !source.includes('/*')) {
      return { changed: false, output: source, removedCount: 0 };
    }
    const analysis = extractJsCommentAnalysis(rel, source);
    if (analysis.removals.length === 0) {
      return { changed: false, output: source, removedCount: 0 };
    }
    const output = applyRemovals(source, analysis.removals);
    const ts = loadTs();
    const afterSf = parseTsSource(ts, rel, output);
    if (afterSf.parseDiagnostics.length > analysis.parseDiagnosticCount) {
      throw new Error(
        `AST parse diagnostics increased for ${rel}: before=${analysis.parseDiagnosticCount}, after=${afterSf.parseDiagnostics.length}`,
      );
    }
    return { changed: output !== source, output, removedCount: analysis.disallowed.length };
  }

  const disallowed = findDisallowedComments(rel, source);
  if (disallowed.length === 0) {
    return { changed: false, output: source, removedCount: 0 };
  }
  const output = applyRemovals(
    source,
    disallowed.map((c) => ({ pos: c.pos, end: c.end, kind: c.kind })),
  );
  return { changed: output !== source, output, removedCount: disallowed.length };
}

export function walkCommentCheckedFiles(rootDir) {
  const files = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(rootDir, full));
      if (entry.isDirectory()) {
        const relWithSlash = `${rel}/`;
        if (SKIP_PREFIXES.some((p) => relWithSlash.startsWith(p))) continue;
        walk(full);
      } else if (isCommentCheckedFile(rel)) {
        files.push(rel);
      }
    }
  }
  for (const root of SCAN_ROOTS) walk(path.join(rootDir, root));
  return files.sort();
}

export function scanRepositoryComments(rootDir, files = walkCommentCheckedFiles(rootDir)) {
  const hits = [];
  for (const rel of files) {
    if (!isCommentCheckedFile(rel)) continue;
    const full = path.join(rootDir, rel);
    const stat = fs.statSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 2 * 1024 * 1024) continue;
    const code = fs.readFileSync(full, 'utf8');
    const bad = findDisallowedComments(rel, code);
    for (const c of bad) {
      hits.push({
        rule: 'noOrdinaryComments',
        file: rel,
        line: c.startLine,
        detail: `ordinary comment disallowed (keep only whitelisted machine/CI directives): ${c.text.split(/\r?\n/)[0].slice(0, 80)}`,
      });
    }
  }
  return hits;
}
