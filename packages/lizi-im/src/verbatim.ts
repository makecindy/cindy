import type { InteractiveCardSpec } from './types.js';

export const FENCE = '```';
export const COMPLETE_COMMAND_FILENAME = 'cindy-approval.txt';

export function commandReference(id: string): string {
  return id.slice(-4).toUpperCase();
}

export function referencedCommandFilename(reference: string): string {
  return COMPLETE_COMMAND_FILENAME.replace('.txt', `-${reference}.txt`);
}

export function withCommandReference(title: string | undefined, reference: string): string {
  return [`[${reference}]`, title?.trim()].filter(Boolean).join(' ');
}

export interface VerbatimSplit {
  before: string;
  opener: string;
  text: string;
  after: string;
}

export function splitVerbatim(body: string, text: string | undefined): VerbatimSplit | null {
  if (text === undefined) return null;
  const block = `\n${text}\n${FENCE}`;
  const start = body.lastIndexOf(block);
  if (start < 0) return null;
  const head = body.slice(0, start);
  const opener = /(?:^|\n)(```[^`\n]*)$/.exec(head)?.[1] ?? '';
  return {
    before: head.slice(0, head.length - opener.length),
    opener: opener || FENCE,
    text,
    after: body.slice(start + block.length),
  };
}

export function completeCommandSpec(spec: InteractiveCardSpec, full: string): InteractiveCardSpec {
  const split = splitVerbatim(spec.body, spec.verbatim?.text);
  return {
    ...(spec.title ? { title: spec.title } : {}),
    body: `${split?.before ?? ''}${split?.opener ?? FENCE}\n${full}\n${FENCE}`,
    buttons: [],
    verbatim: { text: full, full },
  };
}
