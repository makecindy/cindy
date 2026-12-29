import type { Root } from 'mdast';
import type { Plugin } from 'unified';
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

const RIGHT_SQUARE_BRACKET = 93;

interface BracketToken extends Token {
  _balanced?: boolean;
}

interface BracketScanState {
  scannedTo: number;
  anchorEvent: Event | undefined;
  openLabels: number[];
  lastImageLabel: number;
}

const FOOTNOTE_BLOCKERS = new Set([
  'gfmFootnoteCall',
  'labelLink',
  'label',
  'image',
  'link',
]);

const scanStateByEvents = new WeakMap<Event[], BracketScanState>();

function syncBracketState(events: Event[]): BracketScanState {
  let state = scanStateByEvents.get(events);
  if (
    !state ||
    state.scannedTo > events.length ||
    (state.scannedTo > 0 && events[state.scannedTo - 1] !== state.anchorEvent)
  ) {
    state = { scannedTo: 0, anchorEvent: undefined, openLabels: [], lastImageLabel: -1 };
    scanStateByEvents.set(events, state);
  }

  const { openLabels } = state;
  for (let i = state.scannedTo; i < events.length; i += 1) {
    const [kind, token] = events[i];
    if (kind !== 'enter') continue;
    const type = token.type;
    if (type === 'labelImage') {
      openLabels.push(i);
      state.lastImageLabel = i;
    } else if (type === 'labelLink') {
      openLabels.push(i);
      state.lastImageLabel = -1;
    } else if (FOOTNOTE_BLOCKERS.has(type)) {
      state.lastImageLabel = -1;
    }
  }

  state.scannedTo = events.length;
  state.anchorEvent = events.length > 0 ? events[events.length - 1] : undefined;

  while (openLabels.length > 0) {
    const idx = openLabels[openLabels.length - 1];
    const event = events[idx];
    const token = event?.[1] as BracketToken | undefined;
    if (
      !event ||
      event[0] !== 'enter' ||
      (token?.type !== 'labelLink' && token?.type !== 'labelImage') ||
      token._balanced
    ) {
      openLabels.pop();
    } else {
      break;
    }
  }

  if (state.lastImageLabel >= 0) {
    const event = events[state.lastImageLabel];
    if (!event || event[0] !== 'enter' || event[1].type !== 'labelImage') {
      state.lastImageLabel = -1;
    }
  }

  return state;
}

function rewindStateBefore(state: BracketScanState, events: Event[], targetIndex: number): void {
  const clamped = Math.max(0, Math.min(targetIndex, events.length));
  state.scannedTo = clamped;
  state.anchorEvent = clamped > 0 ? events[clamped - 1] : undefined;
  while (state.openLabels.length > 0 && state.openLabels[state.openLabels.length - 1] >= clamped) {
    state.openLabels.pop();
  }
  if (state.lastImageLabel >= clamped) {
    state.lastImageLabel = -1;
  }
}

function tokenizeFastLabelEnd(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const events = this.events;
  const state = syncBracketState(events);

  if (state.openLabels.length > 0) {
    const openIndex = state.openLabels[state.openLabels.length - 1];
    rewindStateBefore(state, events, openIndex);
    return nok;
  }

  if (state.lastImageLabel >= 0) {
    const parser = this.parser as { gfmFootnotes?: string[] };
    const token = events[state.lastImageLabel]?.[1] as BracketToken | undefined;
    if (token?._balanced && Array.isArray(parser.gfmFootnotes) && parser.gfmFootnotes.length > 0) {
      rewindStateBefore(state, events, state.lastImageLabel);
      return nok;
    }
  }

  return start;

  function start(code: Code): State | undefined {
    if (code !== RIGHT_SQUARE_BRACKET) return nok(code);
    effects.enter('data');
    effects.consume(code);
    return more;
  }

  function more(code: Code): State | undefined {
    if (code === RIGHT_SQUARE_BRACKET) {
      effects.consume(code);
      return more;
    }
    effects.exit('data');
    return ok(code);
  }
}

const FAST_LABEL_END_CONSTRUCT: Construct = {
  name: 'fastLabelEnd',
  add: 'before',
  tokenize: tokenizeFastLabelEnd,
};

const FAST_LABEL_END_EXTENSION: Extension = {
  text: {
    [RIGHT_SQUARE_BRACKET]: FAST_LABEL_END_CONSTRUCT,
  },
};

const remarkFastLabelEnd: Plugin<[], Root> = function remarkFastLabelEnd() {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  if (!Array.isArray(data.micromarkExtensions)) {
    data.micromarkExtensions = [];
  }
  data.micromarkExtensions.push(FAST_LABEL_END_EXTENSION);
};

export default remarkFastLabelEnd;
