/** Shared lexical colour scan for inventory and added-line audit. Offsets refer to
 * original source. Computed channels, named colours and concatenation still need
 * review; this scanner is not a CSS evaluator (governance §13). Numeric colour
 * functions additionally require a colour-bearing context (style property, CSS
 * function, arbitrary value or whole source): rgb()/hsl() mentioned inside a
 * plain string is documentation or diagnostics, not a palette value. */
export function maskColorComments(text) {
  return String(text).replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*|<!--[\s\S]*?-->/g,
    (part) => /^(?:\/\*|\/\/|<!--)/.test(part) ? part.replace(/[^\r\n]/g, ' ') : part,
  );
}

function closeParen(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '(') depth++;
    if (source[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'in', 'of', 'yield', 'await', 'else', 'do',
]);

/** A slash begins a RegExp literal only after a token that can start an expression.
 * The caller tracks tokens while scanning, so this stays O(1) per slash instead
 * of copying and rechecking the whole source prefix. */
function startsRegexLiteral(previousToken) {
  return previousToken === null
    || previousToken.kind === 'operator'
    || (previousToken.kind === 'keyword' && REGEX_PREFIX_KEYWORDS.has(previousToken.text));
}

function skipJsxClosingTag(source, start, end = source.length) {
  if (source[start] !== '<' || source[start + 1] !== '/') return -1;
  let cursor = start + 2;
  if (cursor < end && source[cursor] === '>') return cursor + 1; // JSX fragment </>

  if (!/[A-Za-z_$]/.test(source[cursor] ?? '')) return -1;
  cursor++;
  while (cursor < end && /[A-Za-z0-9_$:.-]/.test(source[cursor] ?? '')) cursor++;
  while (cursor < end && /\s/.test(source[cursor] ?? '')) cursor++;
  return cursor < end && source[cursor] === '>' ? cursor + 1 : -1;
}

function isSafeInlineMarkdownFormatTag(tag) {
  return /^<\/?(?:em|strong|b|i|code|s|del|ins|sup|sub|small|mark|span)\s*>$/i.test(tag);
}

function skipJsxOpeningTag(source, start, end, ranges) {
  if (start >= end || source[start] !== '<') return -1;
  let cursor = start + 1;
  if (cursor < end && source[cursor] === '>') return cursor + 1; // JSX fragment <>
  if (!/[A-Za-z_$]/.test(source[cursor] ?? '')) return -1;
  cursor++;
  while (cursor < end && /[A-Za-z0-9_$:.-]/.test(source[cursor] ?? '')) cursor++;
  let quote = null;
  let quoteStart = -1;
  while (cursor < end) {
    const ch = source[cursor];
    if (quote) {
      if (ch === quote) {
        if (!isStylesheetText(source.slice(quoteStart + 1, cursor))) {
          appendRanges(ranges, markdownLinksInText(source, quoteStart + 1, cursor));
        }
        quote = null;
      }
      cursor++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; quoteStart = cursor; cursor++; continue; }
    if (ch === '{') {
      cursor = skipJsxExpression(source, cursor, end, ranges);
      continue;
    }
    // A less-than inside a tag's top-level attribute list is not valid JSX.
    // Stop this probe here so a comparison such as `a < b` cannot consume a
    // later, independent JSX element's closing `>` and hide its text node.
    if (ch === '<') return -1;
    if (ch === ';') return -1;
    // Reject comparison/call syntax early instead of letting a failed `<tag`
    // probe walk through the rest of a nested expression. Real JSX attributes
    // can be names, quoted values, expressions, or the closing delimiter.
    if (!/[\s/>=A-Za-z0-9_$:.-]/.test(ch)) return -1;
    if (ch === '>') return cursor + 1;
    cursor++;
  }
  return -1;
}

/** Return the index of a template's matching closing backtick, skipping nested
 * `${...}` expressions (which may contain nested templates themselves). */
function looksLikeGenericArrow(source, afterTag) {
  let cursor = afterTag;
  while (/\s/.test(source[cursor] ?? '')) cursor++;
  if (source[cursor] !== '(') return false;
  let depth = 0;
  let close = -1;
  const scanEnd = Math.min(source.length, cursor + 4096);
  for (let probe = cursor; probe < scanEnd; probe++) {
    if (source[probe] === '<' && source[probe + 1] === '/') return false;
    if (source[probe] === '(') depth++;
    else if (source[probe] === ')' && --depth === 0) { close = probe; break; }
  }
  if (close < 0) return false;
  cursor = close + 1;
  while (/\s/.test(source[cursor] ?? '')) cursor++;
  return source.startsWith('=>', cursor);
}

function skipTemplateLiteral(source, start, end, ranges = []) {
  for (let cursor = start + 1; cursor < end;) {
    if (source[cursor] === '\\') { cursor += 2; continue; }
    if (source[cursor] === '`') return cursor;
    if (source[cursor] === '$' && source[cursor + 1] === '{') {
      const expressionEnd = skipJsxExpression(source, cursor + 1, end, ranges);
      if (expressionEnd <= cursor + 1) return -1;
      cursor = expressionEnd;
      continue;
    }
    cursor++;
  }
  return -1;
}

function skipJsxExpression(source, start, end, ranges = []) {
  if (source[start] !== '{') return start;
  let depth = 1;
  let previousToken = null;
  for (let cursor = start + 1; cursor < end; cursor++) {
    const ch = source[cursor];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      const contentStart = cursor + 1;
      let contentEnd = contentStart;
      if (quote === '`') {
        const closing = skipTemplateLiteral(source, cursor, end, ranges);
        contentEnd = closing < 0 ? end : closing;
      } else {
        while (contentEnd < end) {
          if (source[contentEnd] === '\\') { contentEnd += 2; continue; }
          if (source[contentEnd] === quote || /[\r\n]/.test(source[contentEnd])) break;
          contentEnd++;
        }
      }
      const closed = contentEnd < end && source[contentEnd] === quote;
      const interpolated = quote === '`' && source.slice(contentStart, contentEnd).includes('${');
      if (closed && !interpolated && !isStylesheetText(source.slice(contentStart, contentEnd))) {
        appendRanges(ranges, markdownLinksInText(source, contentStart, contentEnd));
      }
      cursor = closed ? contentEnd : Math.max(contentEnd - 1, cursor);
      previousToken = { kind: 'value' };
      continue;
    }
    if (ch === '/' && source[cursor + 1] === '/') {
      while (cursor < end && source[cursor] !== '\n') cursor++;
      continue;
    }
    if (ch === '/' && source[cursor + 1] === '*') {
      cursor += 2;
      while (cursor < end && !(source[cursor] === '*' && source[cursor + 1] === '/')) cursor++;
      cursor++;
      continue;
    }
    // Regex braces and brackets are data, not JSX-expression delimiters.
    if (ch === '/' && startsRegexLiteral(previousToken)) {
      cursor = skipRegexLiteral(source, cursor) - 1;
      previousToken = { kind: 'value' };
      continue;
    }
    // JSX child elements inside an expression have their own text nodes.
    // Scan those nodes for links while keeping their text out of surrounding
    // JavaScript arguments and object literals.
    if (ch === '<' && looksLikeJsxTag(source, cursor)) {
      const mayStartExpression = previousToken === null || startsRegexLiteral(previousToken);
      const elementEnd = mayStartExpression ? scanJsxElement(source, cursor, end, ranges) : cursor;
      if (elementEnd > cursor) {
        cursor = elementEnd - 1;
        previousToken = { kind: 'value' };
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return cursor + 1;

    if (/[A-Za-z_$]/.test(ch)) {
      const tokenStart = cursor;
      while (/[A-Za-z0-9_$]/.test(source[cursor + 1] ?? '')) cursor++;
      const word = source.slice(tokenStart, cursor + 1);
      previousToken = REGEX_PREFIX_KEYWORDS.has(word)
        ? { kind: 'keyword', text: word }
        : { kind: 'value', text: word };
    } else if (/[0-9]/.test(ch)) {
      while (/[A-Za-z0-9_.]/.test(source[cursor + 1] ?? '')) cursor++;
      previousToken = { kind: 'value' };
    } else if (ch === ')' || ch === ']' || ch === '}') {
      previousToken = { kind: 'value' };
    } else if (!/\s/.test(ch)) {
      previousToken = { kind: 'operator', text: ch };
    }
  }
  return end;
}

function looksLikeJsxTag(source, start) {
  if (source[start] !== '<') return false;
  let cursor = start + 1;
  if (source[cursor] === '/') cursor++;
  if (source[cursor] === '>') return true;
  if (!/[A-Za-z_$]/.test(source[cursor] ?? '')) return false;
  cursor++;
  while (/[A-Za-z0-9_$:.-]/.test(source[cursor] ?? '')) cursor++;
  return /[\s/>]/.test(source[cursor] ?? '');
}

/** Find the next real tag outside JSX expressions; a child tag in `{...}` is
 * executable expression syntax, not a boundary between neighboring text nodes. */
function nextJsxTextBoundary(source, start) {
  let cursor = start;
  while (cursor < source.length) {
    if (source[cursor] === '<' && looksLikeJsxTag(source, cursor)) return cursor;
    if (source[cursor] === '{') {
      const expressionEnd = skipJsxExpression(source, cursor, source.length, []);
      if (expressionEnd > cursor) {
        cursor = expressionEnd;
        continue;
      }
    }
    cursor++;
  }
  return source.length;
}

function markdownLinksInText(source, start, end, { jsxExpressions = false } = {}) {
  const ranges = [];
  const opens = [];
  // Failed destination probes must share a single linear budget. In particular,
  // repeated `[x](` prefixes with no closing `)` cannot each rescan the suffix.
  let destinationScanBudget = end - start;
  let cursor = start;
  while (cursor < end) {
    const ch = source[cursor];
    if (ch === '<') {
      const closingTagEnd = skipJsxClosingTag(source, cursor, end);
      if (closingTagEnd >= 0) {
        const tag = source.slice(cursor, closingTagEnd);
        if (!isSafeInlineMarkdownFormatTag(tag)) opens.length = 0;
        cursor = closingTagEnd;
        continue;
      }
      const openingTagEnd = skipJsxOpeningTag(source, cursor, end, ranges);
      if (openingTagEnd >= 0) {
        const tag = source.slice(cursor, openingTagEnd);
        if (!isSafeInlineMarkdownFormatTag(tag)) opens.length = 0;
        cursor = openingTagEnd;
        continue;
      }
    }
    if (ch === '\\') {
      cursor += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      opens.length = 0;
      cursor++;
      continue;
    }
    if (ch === '{' && jsxExpressions) {
      // Text before a JSX expression is not contiguous with text after it for
      // Markdown label purposes. Never let a later `](url)` exempt executable
      // HEX inside the expression.
      opens.length = 0;
      cursor = skipJsxExpression(source, cursor, end, ranges);
      continue;
    }
    if (ch === '[') {
      opens.push(cursor++);
      continue;
    }
    if (ch !== ']') { cursor++; continue; }
    const open = opens.pop();
    const followsDestination = source[cursor + 1] === '(';
    if (open === undefined || !followsDestination || open + 1 === cursor) {
      cursor++;
      continue;
    }

    let depth = 1;
    let titleQuote = null;
    let angleDestination = false;
    const nestedLabelOpens = [];
    const nestedDestinations = [];
    let destinationEnd = cursor + 2;
    while (destinationEnd < end && depth > 0) {
      if (destinationScanBudget <= 0) return ranges;
      destinationScanBudget--;
      const targetChar = source[destinationEnd];
      if (targetChar === '\\') {
        destinationEnd += 2;
        continue;
      }
      if (titleQuote) {
        if (targetChar === titleQuote) titleQuote = null;
        destinationEnd++;
        continue;
      }
      if (angleDestination) {
        if (targetChar === '>') angleDestination = false;
        destinationEnd++;
        continue;
      }
      if (targetChar === '<' && destinationEnd === cursor + 2) {
        angleDestination = true;
        destinationEnd++;
        continue;
      }
      if ((targetChar === '"' || targetChar === "'") && /\s/.test(source[destinationEnd - 1] ?? '')) {
        titleQuote = targetChar;
        destinationEnd++;
        continue;
      }
      if (jsxExpressions && targetChar === '{') {
        const expressionStart = destinationEnd;
        destinationEnd = skipJsxExpression(source, destinationEnd, end, ranges);
        destinationScanBudget -= destinationEnd - expressionStart - 1;
        continue;
      }
      if (targetChar === '[') nestedLabelOpens.push(destinationEnd);
      if (targetChar === ']' && source[destinationEnd + 1] === '(' && nestedLabelOpens.length > 0) {
        nestedDestinations.push({
          labelStart: nestedLabelOpens.pop() + 1,
          labelEnd: destinationEnd,
          targetStart: destinationEnd + 2,
          depth: 1,
          quote: null,
          angle: false,
        });
      }
      const nested = nestedDestinations[nestedDestinations.length - 1];
      if (nested && destinationEnd >= nested.targetStart) {
        if (nested.quote) {
          if (targetChar === nested.quote) nested.quote = null;
          destinationEnd++;
          continue;
        }
        if (nested.angle) {
          if (targetChar === '>') nested.angle = false;
          destinationEnd++;
          continue;
        }
        if (targetChar === '<' && destinationEnd === nested.targetStart) {
          nested.angle = true;
          destinationEnd++;
          continue;
        }
        if ((targetChar === '"' || targetChar === "'") && /\s/.test(source[destinationEnd - 1] ?? '')) {
          nested.quote = targetChar;
          destinationEnd++;
          continue;
        }
        if (targetChar === '(') nested.depth++;
        else if (targetChar === ')' && --nested.depth === 0) {
          ranges.push([nested.labelStart, nested.labelEnd]);
          nestedDestinations.pop();
        }
      }
      if (targetChar === '(') depth++;
      else if (targetChar === ')') depth--;
      destinationEnd++;
    }
    if (depth === 0) {
      ranges.push([open + 1, cursor]);
      cursor = destinationEnd;
    } else {
      if (destinationScanBudget <= 0) return ranges;
      cursor++;
    }
  }
  return ranges;
}

/** Scan a JSX element's text children and embedded expressions. This is also
 * used from inside `{...}` so conditional child elements keep their own text
 * label exclusions without joining them to neighboring JavaScript arguments. */
function scanJsxElement(source, start, end, ranges) {
  const openingEnd = skipJsxOpeningTag(source, start, end, ranges);
  if (openingEnd < 0) return start;
  if (source[openingEnd - 2] === '/') return openingEnd;

  let cursor = openingEnd;
  let textStart = cursor;
  while (cursor < end) {
    if (source[cursor] === '<') {
      const closingEnd = skipJsxClosingTag(source, cursor, end);
      if (closingEnd >= 0) {
        appendRanges(ranges, markdownLinksInText(source, textStart, cursor, { jsxExpressions: true }));
        return closingEnd;
      }
      if (looksLikeJsxTag(source, cursor)) {
        const childEnd = scanJsxElement(source, cursor, end, ranges);
        if (childEnd > cursor) {
          appendRanges(ranges, markdownLinksInText(source, textStart, cursor, { jsxExpressions: true }));
          cursor = childEnd;
          textStart = cursor;
          continue;
        }
      }
    }
    if (source[cursor] === '{') {
      appendRanges(ranges, markdownLinksInText(source, textStart, cursor, { jsxExpressions: true }));
      cursor = skipJsxExpression(source, cursor, end, ranges);
      textStart = cursor;
      continue;
    }
    cursor++;
  }
  appendRanges(ranges, markdownLinksInText(source, textStart, end, { jsxExpressions: true }));
  return end;
}

function appendRanges(target, ranges) {
  for (const range of ranges) target.push(range);
}

/** Stylesheet source is executable style data, even when stored in a JS/JSX
 * string. Do not let prose-style Markdown exclusions bridge CSS declarations. */
function isStylesheetText(text) {
  const brace = text.indexOf('{');
  if (brace < 0) return false;
  const selector = text.slice(0, brace).trim();
  const selectorPart = String.raw`(?:[.#*]?[A-Za-z][\w-]*(?:::{0,2}[\w-]+)?(?:\[[^\]]+\])?)`;
  const selectors = new RegExp(`^(?:@[-\\w]+(?:\\s+[^{}]+)?|${selectorPart}(?:\\s*,\\s*${selectorPart})*)$`);
  if (!selectors.test(selector)) return false;
  return /(?:^|[;{}])\s*[\w-]+\s*:\s*[^;{}]*(?:;|$)/.test(text.slice(brace + 1));
}

/** Skip a JavaScript RegExp literal, including escaped slashes and character classes. */
function skipRegexLiteral(source, start) {
  let inCharacterClass = false;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '\n' || ch === '\r') return i;
    if (ch === '[') inCharacterClass = true;
    else if (ch === ']') inCharacterClass = false;
    else if (ch === '/' && !inCharacterClass) {
      i++;
      while (/[a-z]/i.test(source[i] ?? '')) i++;
      return i;
    }
  }
  return start + 1;
}

/** Colour-word segments of the HEX declaration vocabulary. Compared per segment
 * (camelCase / dash / SCREAMING_SNAKE delimited) so `borderColor` and
 * `chat-input-border-focus` match while `fulfillment` or `label` do not. */
const COLOUR_WORDS = new Set(['color', 'background', 'border', 'fill', 'stroke', 'shadow', 'outline']);

// Generated preview bundles can contain millions of characters on one line.
// The context checks below only inspect the nearby declaration/function, so a
// bounded window keeps matching linear instead of copying the whole prefix for
// every candidate. The window is deliberately larger than the longest normal
// style declaration seen in the client.
const CONTEXT_WINDOW = 1024;

/** Markdown link labels (`[label](target)`) as `[start, end)` ranges. A label
 * can be longer than CONTEXT_WINDOW (a full PR title), so links are located in
 * one pass over the whole source instead of peeking at a fixed window after
 * each candidate. Labels never span lines, matching the inline syntax. Computed
 * property calls are excluded, nested label ranges are merged, and unmatched
 * brackets are discarded as they are seen instead of rescanning the tail. */
function hasCallExpression(source) {
  for (let i = 0; i < source.length;) {
    if (!/[A-Za-z_$]/.test(source[i])) { i++; continue; }
    i++;
    while (/[A-Za-z0-9_$]/.test(source[i] ?? '')) i++;
    while (source[i] === '.') {
      if (!/[A-Za-z_$]/.test(source[i + 1] ?? '')) break;
      i += 2;
      while (/[A-Za-z0-9_$]/.test(source[i] ?? '')) i++;
    }
    while (/\s/.test(source[i] ?? '')) i++;
    if (source[i] === '(') return true;
  }
  return false;
}

function markdownLinkLabels(source, { plainMarkdown = false } = {}) {
  const ranges = [];
  if (plainMarkdown) {
    let inFence = false;
    let fence = '';
    let lineStart = 0;
    while (lineStart < source.length) {
      let lineEnd = source.indexOf('\n', lineStart);
      if (lineEnd < 0) lineEnd = source.length;
      const line = source.slice(lineStart, lineEnd);
      const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!inFence) { inFence = true; fence = marker[0].repeat(marker.length); }
        else if (marker[0] === fence[0] && marker.length >= fence.length) inFence = false;
      } else if (!inFence) {
        appendRanges(ranges, markdownLinksInText(source, lineStart, lineEnd));
      }
      lineStart = lineEnd + 1;
    }
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const range of ranges) {
      const previous = merged[merged.length - 1];
      if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
      else merged.push([...range]);
    }
    return merged;
  }
  // Bare Markdown input is also passed directly to this matcher. Avoid running
  // the prose parser over obvious program text; source strings are handled by
  // the lexical loop below and JSX text by the markup branch. The call check
  // consumes each identifier chain once to keep adversarial dotted input linear.
  const rawText = plainMarkdown || (!/[;={}]/.test(source)
    && !/\b(?:const|let|var|function|class|import|export|return|interface|type)\b/.test(source)
    && !hasCallExpression(source));
  if (rawText) appendRanges(ranges, markdownLinksInText(source, 0, source.length));
  else {
    // Preserve bare PR/issue links in unquoted prose and JSX expressions while
    // keeping JavaScript string contents on the lexical scanning path below.
    const masked = source.replace(/(["'`])(?:\\.|(?!\1)[^\\])*?\1/g, part => ' '.repeat(part.length));
    const rawRanges = markdownLinksInText(masked, 0, masked.length);
    for (const range of rawRanges) {
      if (/#\d+/.test(masked.slice(range[0], range[1]))) ranges.push(range);
    }
  }
  let i = 0;
  let previousToken = null;
  let jsxDepth = 0;
  let inScriptElement = false;
  const controlParenStack = [];

  const setToken = (kind, text) => {
    previousToken = { kind, text };
  };

  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (inScriptElement && ch === '<') {
      const scriptClose = skipJsxClosingTag(source, i, source.length);
      if (scriptClose >= 0 && /^<\/script\s*>$/i.test(source.slice(i, scriptClose))) {
        inScriptElement = false;
        i = scriptClose;
        setToken('value');
        continue;
      }
    }

    // JSX/HTML tags delimit raw text nodes. Link labels in those nodes are
    // prose even though they are not wrapped in a JavaScript string literal.
    if (ch === '<' && !inScriptElement) {
      const tagEnd = skipJsxClosingTag(source, i, source.length);
      if (tagEnd >= 0) {
        if (jsxDepth > 0) jsxDepth--;
        i = tagEnd;
        setToken('value');
        if (jsxDepth > 0) {
          const textEnd = nextJsxTextBoundary(source, i);
          appendRanges(ranges, markdownLinksInText(source, i, textEnd, { jsxExpressions: true }));
          i = textEnd;
        }
        continue;
      }
      const openingTagEnd = skipJsxOpeningTag(source, i, source.length, ranges);
      if (openingTagEnd >= 0) {
        const openingTag = source.slice(i, openingTagEnd);
        if (/^<script(?:\s[^>]*)?>$/i.test(openingTag)) {
          inScriptElement = true;
          i = openingTagEnd;
          setToken('operator');
          continue;
        }
        // `Array.of<string>(...)` resembles a JSX opening tag lexically, but
        // the parenthesized call immediately after `>` proves it is a type
        // argument list. Keep scanning as JavaScript so strings stay isolated.
        const looksLikeGenericCall = jsxDepth === 0
          && (looksLikeGenericArrow(source, openingTagEnd)
            || (previousToken?.kind === 'value' && /^\s*\(/.test(source.slice(openingTagEnd))));
        if (looksLikeGenericCall) {
          i++;
          setToken('operator');
          continue;
        }
        const selfClosing = source[openingTagEnd - 2] === '/';
        i = openingTagEnd;
        if (!selfClosing) jsxDepth++;
        if (jsxDepth > 0) {
          const textEnd = nextJsxTextBoundary(source, i);
          appendRanges(ranges, markdownLinksInText(source, i, textEnd, { jsxExpressions: true }));
          i = textEnd;
        }
        setToken('value');
        continue;
      }
    }

    if (ch === '/' && startsRegexLiteral(previousToken)) {
      i = skipRegexLiteral(source, i);
      setToken('value');
      continue;
    }

    const quote = ch;
    // JSX text may contain contractions such as "Don't". A single quote
    // between word characters is an apostrophe, not a source-string opener.
    if (quote === "'" && /[\w$]/.test(source[i - 1] ?? '') && /[\w$]/.test(source[i + 1] ?? '')) {
      i++;
      continue;
    }
    if (quote === '"' || quote === "'" || quote === '`') {
      // Parse each source literal independently. A quote of another kind inside
      // the literal is ordinary text, and neither labels nor destinations can
      // cross its closing quote.
      const contentStart = i + 1;
      let contentEnd = contentStart;
      if (quote === '`') {
        const closing = skipTemplateLiteral(source, i, source.length, ranges);
        contentEnd = closing < 0 ? source.length : closing;
      } else {
        while (contentEnd < source.length) {
          const contentChar = source[contentEnd];
          if (contentChar === '\\') {
            contentEnd += 2;
            continue;
          }
          if (contentChar === quote || contentChar === '\n' || contentChar === '\r') break;
          contentEnd++;
        }
      }

      // Interpolated template literals mix user-facing prose with executable
      // JavaScript. Without parsing interpolation syntax, treating the whole
      // literal as a Markdown label could exempt style code such as "{ color:
      // '#fff' }". Fail closed for label exemptions in that template.
      const literalText = source.slice(contentStart, contentEnd);
      const interpolatedTemplate = quote === '`' && literalText.includes('${');
      if (!interpolatedTemplate && !isStylesheetText(literalText)) {
        appendRanges(ranges, markdownLinksInText(source, contentStart, contentEnd));
      }

      // A template's interpolation code is deliberately not scanned as a link
      // label, but the entire literal is one expression token for slash parsing.
      i = contentEnd < source.length && source[contentEnd] === quote
        ? contentEnd + 1
        : source.length;
      setToken('value');
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const tokenStart = i++;
      while (/[A-Za-z0-9_$]/.test(source[i] ?? '')) i++;
      const word = source.slice(tokenStart, i);
      const isMemberName = previousToken?.kind === 'member-access';
      setToken(REGEX_PREFIX_KEYWORDS.has(word) && !isMemberName ? 'keyword' : 'value', word);
      continue;
    }

    if (/[0-9]/.test(ch)) {
      i++;
      while (/[A-Za-z0-9_.]/.test(source[i] ?? '')) i++;
      setToken('value');
      continue;
    }

    if (ch === '/') {
      // A non-prefix slash is division (or a similar operator), not a RegExp.
      i++;
      setToken('operator');
      continue;
    }

    if (ch === '(') {
      controlParenStack.push(['if', 'while', 'for', 'with', 'switch', 'catch'].includes(previousToken?.text));
      setToken('operator');
      i++;
      continue;
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      const closesControl = ch === ')' ? controlParenStack.pop() === true : false;
      setToken(closesControl ? 'operator' : 'value');
      i++;
      continue;
    }
    if (ch === '.') {
      setToken('member-access');
      i++;
      continue;
    }

    if ((ch === '+' || ch === '-') && source[i + 1] === ch) {
      setToken('value');
      i += 2;
      continue;
    }

    // TypeScript's postfix non-null assertion keeps the preceding value
    // context, so a following slash is division rather than a RegExp opener.
    if (ch === '!' && previousToken?.kind === 'value') {
      setToken('value');
      i++;
      continue;
    }

    // Punctuation that can precede a new expression permits a RegExp literal.
    setToken('operator');
    i++;
  }

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

/** Source text from the start of the enclosing statement (after the last
 * `;`, `{` or `}`) up to `index`, so property names and wrapping functions
 * survive even inside a very long declaration. Statement boundaries only —
 * declarations legitimately span lines (`'--panel-shadow':\n  'inset …'`),
 * and the context regexes stop at `;{}=:` themselves. */
function declarationContext(source, index) {
  let start = index;
  while (start > 0) {
    const ch = source[start - 1];
    if (ch === ';' || ch === '{' || ch === '}') break;
    start--;
  }
  return source.slice(start, index);
}

/** Index just past the last non-whitespace character, found by scanning
 * backwards once. The previous `search(/\s*$/)` restarted the regex at
 * every position of a long (comment-masked) whitespace run, which made
 * large trailing whitespace quadratic. */
function lastContentIndex(source) {
  let end = source.length;
  while (end > 0 && /\s/.test(source[end - 1])) end--;
  return end;
}

/** A numeric colour function sits in a colour-bearing context when a style
 * property, CSS custom property or colour-ish assignment precedes it. Unlike
 * HEX, a bare quoted literal is not enough: prose and diagnostics routinely
 * mention rgb()/hsl() as text, so `const label = 'RGB(1, 2, 3)'` is not a
 * colour while `backgroundColor: 'rgb(1, 2, 3)'`, `style.boxShadow = '0 0 0
 * rgba(0,0,0,0)'` and `'--panel-shadow': 'inset 0 1px 0 rgb(1 2 3)'` are. */
function stylePropContext(before) {
  const prop = /["']?(--[\w-]+|[A-Za-z_$][\w$-]*)["']?\s*[:=]\s*[^;{}=:]*$/.exec(before);
  if (!prop) return false;
  if (prop[1].startsWith('--')) return true;
  const segments = prop[1].replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[-_\s]+/);
  return segments.some(segment => COLOUR_WORDS.has(segment.toLowerCase()));
}

/** Traverse semantic wrappers too: var() must never hide a literal fallback. */
export function findBareColors(text, options = {}) {
  const source = maskColorComments(text);
  const hits = [];
  const firstContent = source.search(/\S|$/);
  const lastContent = lastContentIndex(source);
  const isWholeSource = (start, end) => start === firstContent && end === lastContent;
  const beforeContext = (index) => declarationContext(source, index);
  const afterContext = (index) => source.slice(index, Math.min(source.length, index + CONTEXT_WINDOW));
  const followsCssSelectorBlock = (index) => {
    let cursor = index;
    while (/\s/.test(source[cursor] ?? '')) cursor++;
    return source[cursor] === '{';
  };
  const add = (value, index, end = index + value.length) => hits.push({ value, index, end });
  const linkLabels = markdownLinkLabels(options.plainMarkdown ? String(text) : source, options);
  let labelCursor = 0;
  const inMarkdownLinkLabel = (index) => {
    while (labelCursor < linkLabels.length && linkLabels[labelCursor][1] <= index) labelCursor++;
    return labelCursor < linkLabels.length && linkLabels[labelCursor][0] <= index;
  };
  for (const match of source.matchAll(/#[\da-f]+\b/gi)) {
    const value = match[0];
    if (![4, 5, 7, 9].includes(value.length)) continue;
    const before = beforeContext(match.index);
    const after = afterContext(match.index + value.length);
    // CSS/hash literals, quoted colour values and Tailwind arbitrary values.
    // Prose PR numbers, URLs, HTML entities and CSS ID selectors are not colours.
    if (/(?:\bPR|\bissue|\bpull)\s*$/i.test(before)) continue;
    if (inMarkdownLinkLabel(match.index)) continue;
    if (followsCssSelectorBlock(match.index + value.length) || /(?:href|url)\s*[=(]\s*["']?$/i.test(before)) continue;
    const literalStart = /["'`:=\[]\s*$/.test(before);
    const declaration = /\b(?:[\w-]*color|background(?:-[\w-]+)?|border(?:-[\w-]+)?|fill|stroke|(?:box|text)-shadow|boxShadow|textShadow|outline)\s*:\s*[^;{}\n]*$/i.test(before);
    const cssFunction = /\b(?:var|(?:repeating-)?(?:linear|radial|conic)-gradient|color-mix|(?:rgb|hsl)a?|drop-shadow)\([^;{}\n]*$/i.test(before);
    const arbitrary = /[\w-]+-\[[^\]\n]*$/.test(before);
    if (!literalStart && !declaration && !cssFunction && !arbitrary && !isWholeSource(match.index, match.index + value.length)) continue;
    add(value, match.index);
  }
  for (const match of source.matchAll(/\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\s*\(/gi)) {
    const open = match.index + match[0].length - 1;
    const close = closeParen(source, open);
    if (close < 0) continue; // e.g. a documented function prefix, not a colour value
    const body = source.slice(open + 1, close);
    // Fully literal channels are bare colour. Nested literal functions and hex
    // remain independently visible even when the outer function uses variables.
    const channels = body.replace(/_/g, ' ').trim();
    const numeric = '(?:[+-]?(?:\\d*\\.)?\\d+(?:e[+-]?\\d+)?(?:%|deg|rad|grad|turn)?|none)';
    const channelList = new RegExp(`^${numeric}(?:[\\s,/]+${numeric}){2,3}$`, 'i');
    const literal = /^color\s*\(/i.test(match[0])
      ? /^(?:srgb(?:-linear)?|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?)\s+/i.test(channels)
        && channelList.test(channels.replace(/^\S+\s+/, ''))
      : channelList.test(channels);
    if (!literal) continue;
    // Same context discipline as the HEX branch, minus bare quoted literals:
    // require a style property, colour-bearing CSS function, arbitrary value or
    // whole-source position. Plain strings are prose, not palettes.
    const before = beforeContext(match.index);
    const cssFunction = /\b(?:var|(?:repeating-)?(?:linear|radial|conic)-gradient|color-mix|(?:rgb|hsl)a?|drop-shadow)\([^;{}=:]*$/i.test(before);
    const arbitrary = /[\w-]+-\[[^\]\n]*$/.test(before);
    if (!stylePropContext(before) && !cssFunction && !arbitrary && !isWholeSource(match.index, close + 1)) continue;
    add(source.slice(match.index, close + 1), match.index, close + 1);
  }
  return hits.sort((a, b) => a.index - b.index);
}

export function matchBareColors(text) {
  return findBareColors(text).map((hit) => hit.value);
}
