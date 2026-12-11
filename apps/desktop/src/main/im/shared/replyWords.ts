import { imText } from './imText';

export type ReplyWords = {
  allow: string;
  deny: string;
  approve: string;
};

export function localizedReplyWords(): ReplyWords {
  return {
    allow: imText('imBot.text.shared.replyWords.allow'),
    deny: imText('imBot.text.shared.replyWords.deny'),
    approve: imText('imBot.text.shared.replyWords.approve'),
  };
}

export function matchesReplyWord(normalized: string, fixed: readonly string[], localized: string): boolean {
  return fixed.includes(normalized) || normalized === localized.trim().toLowerCase();
}
