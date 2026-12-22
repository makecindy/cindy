import type { Plugin } from 'unified';
import type { Root } from 'mdast';
import type {
  Code,
  Construct,
  Effects,
  Event,
  Extension,
  State,
  Token,
  TokenizeContext,
} from 'micromark-util-types';

const DOLLAR_SIGN = 36;
const SPACE = 32;
const BACKTICK = 96;

const TOKEN_MATH_TEXT = 'mathText' as Token['type'];
const TOKEN_MATH_TEXT_SEQUENCE = 'mathTextSequence' as Token['type'];
const TOKEN_MATH_TEXT_DATA = 'mathTextData' as Token['type'];
const TOKEN_MATH_TEXT_PADDING = 'mathTextPadding' as Token['type'];

function isLineEnding(code: Code): boolean {
  return code !== null && code < -2;
}

function isWhitespace(code: Code): boolean {
  if (code === null) return false;
  if (code < 0 || code === SPACE) return true;
  return code > 127 && /\s/.test(String.fromCharCode(code));
}

function isAsciiDigit(code: Code): boolean {
  return code !== null && code >= 48 && code <= 57;
}

function previous(this: TokenizeContext, code: Code): boolean {
  return (
    code !== DOLLAR_SIGN ||
    this.events[this.events.length - 1]?.[1].type === 'characterEscape'
  );
}

function tokenizeStrictMathText(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  let sizeOpen = 0;
  let size = 0;
  let hasContent = false;
  let hasNonSpace = false;
  let lastWasWhitespace = false;

  return start;

  function start(code: Code): State | undefined {
    effects.enter(TOKEN_MATH_TEXT);
    effects.enter(TOKEN_MATH_TEXT_SEQUENCE);
    return sequenceOpen(code);
  }

  function sequenceOpen(code: Code): State | undefined {
    if (code === DOLLAR_SIGN) {
      effects.consume(code);
      sizeOpen += 1;
      return sequenceOpen;
    }

    if (
      code === null ||
      isLineEnding(code) ||
      code === BACKTICK ||
      (sizeOpen === 1 && isWhitespace(code))
    ) {
      return nok(code);
    }

    effects.exit(TOKEN_MATH_TEXT_SEQUENCE);
    return between(code);
  }

  function between(code: Code): State | undefined {
    if (code === null || isLineEnding(code) || code === BACKTICK) {
      return nok(code);
    }

    if (code === DOLLAR_SIGN) {
      effects.enter(TOKEN_MATH_TEXT_SEQUENCE);
      size = 0;
      return sequenceClose(code);
    }

    if (code === SPACE) {
      effects.enter('space');
      effects.consume(code);
      effects.exit('space');
      hasContent = true;
      lastWasWhitespace = true;
      return between;
    }

    effects.enter(TOKEN_MATH_TEXT_DATA);
    return data(code);
  }

  function data(code: Code): State | undefined {
    if (
      code === null ||
      code === SPACE ||
      code === DOLLAR_SIGN ||
      code === BACKTICK ||
      isLineEnding(code)
    ) {
      effects.exit(TOKEN_MATH_TEXT_DATA);
      return between(code);
    }

    effects.consume(code);
    hasContent = true;
    const ws = isWhitespace(code);
    if (!ws) hasNonSpace = true;
    lastWasWhitespace = ws;
    return data;
  }

  function sequenceClose(code: Code): State | undefined {
    if (code === DOLLAR_SIGN) {
      effects.consume(code);
      size += 1;
      return sequenceClose;
    }

    if (size !== sizeOpen) {
      return nok(code);
    }

    if (
      !hasContent ||
      !hasNonSpace ||
      (sizeOpen === 1 && (lastWasWhitespace || isAsciiDigit(code)))
    ) {
      return nok(code);
    }

    effects.exit(TOKEN_MATH_TEXT_SEQUENCE);
    effects.exit(TOKEN_MATH_TEXT);
    return ok(code);
  }
}

function resolveStrictMathText(events: Event[]): Event[] {
  let tailExitIndex = events.length - 4;
  let headEnterIndex = 3;

  if (
    headEnterIndex < tailExitIndex &&
    events[headEnterIndex][1].type === 'space' &&
    events[tailExitIndex][1].type === 'space'
  ) {
    let probe = headEnterIndex;
    while (++probe < tailExitIndex) {
      if (events[probe][1].type === TOKEN_MATH_TEXT_DATA) {
        events[tailExitIndex][1].type = TOKEN_MATH_TEXT_PADDING;
        events[headEnterIndex][1].type = TOKEN_MATH_TEXT_PADDING;
        headEnterIndex += 2;
        tailExitIndex -= 2;
        break;
      }
    }
  }

  let index = headEnterIndex - 1;
  tailExitIndex += 1;
  let enter: number | undefined;
  while (++index <= tailExitIndex) {
    if (enter === undefined) {
      if (index !== tailExitIndex) enter = index;
    } else if (index === tailExitIndex) {
      events[enter][1].type = TOKEN_MATH_TEXT_DATA;
      if (index !== enter + 2) {
        events[enter][1].end = events[index - 1][1].end;
        events.splice(enter + 2, index - enter - 2);
        tailExitIndex -= index - enter - 2;
        index = enter + 2;
      }
      enter = undefined;
    }
  }

  return events;
}

const STRICT_MATH_TEXT_CONSTRUCT: Construct = {
  name: 'mathText',
  tokenize: tokenizeStrictMathText,
  resolve: resolveStrictMathText,
  previous,
};

const remarkStrictInlineMath: Plugin<[], Root> = function remarkStrictInlineMath() {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  const extensions = data.micromarkExtensions;
  if (!Array.isArray(extensions)) return;
  for (let i = 0; i < extensions.length; i += 1) {
    const ext = extensions[i];
    if (ext?.text && DOLLAR_SIGN in ext.text) {
      extensions[i] = {
        ...ext,
        text: {
          ...ext.text,
          [DOLLAR_SIGN]: STRICT_MATH_TEXT_CONSTRUCT,
        },
      };
    }
  }
};

export default remarkStrictInlineMath;
