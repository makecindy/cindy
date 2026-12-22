export interface MobileVoicePreviewTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface MobileVoicePreviewResult {
  text: string;
  hasSpeech: boolean;
}

function collapseSingleLine(raw: string | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

function speakerSeparator(locale: string | undefined): string {
  return locale && /^(?:zh|ja)(?:[-_]|$)/i.test(locale) ? '：' : ': ';
}

export function resolveMobileVoicePreviewLine(input: {
  transcript: string;
  callRecord: { turns?: readonly MobileVoicePreviewTurn[] } | null | undefined;
  youLabel: string;
  assistantLabel: string;
  fallbackHint: string;
  locale?: string;
}): MobileVoicePreviewResult {
  const sep = speakerSeparator(input.locale);
  const live = collapseSingleLine(input.transcript);
  if (live) {
    return { text: `${input.youLabel}${sep}${live}`, hasSpeech: true };
  }
  const turns = input.callRecord?.turns;
  if (turns && turns.length > 0) {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      const text = collapseSingleLine(turn?.text);
      if (turn && text) {
        const speaker = turn.role === 'assistant' ? input.assistantLabel : input.youLabel;
        return { text: `${speaker}${sep}${text}`, hasSpeech: true };
      }
    }
  }
  return { text: input.fallbackHint, hasSpeech: false };
}
