import type { ReactNode } from 'react';
import type { HoldToTalkAction, HoldToTalkNotice } from './composerHoldToTalk';

export interface ComposerHoldToTalkOptions {
  enabled: boolean;
  onAction(action: Exclude<HoldToTalkAction, { type: 'notice' } | { type: 'none' }>): void;
  onHoldStart?(): void;
  onHoldActiveChange?(active: boolean): void;
  testID?: string;
}

export interface ComposerHoldToTalk {
  available: boolean;
  element: ReactNode;
  notice: HoldToTalkNotice | null;
  noticeText: string | null;
  clearNotice(): void;
}

const inert: ComposerHoldToTalk = {
  available: false,
  element: null,
  notice: null,
  noticeText: null,
  clearNotice: () => undefined,
};

export function useComposerHoldToTalk(_options: ComposerHoldToTalkOptions): ComposerHoldToTalk {
  return inert;
}
