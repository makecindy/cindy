import type { Row } from './workspace';

export const CONNECTION_NOTICE_DELAY_MS: number;

export interface AvatarNoticeState {
  active: boolean;
  immediate: boolean;
}

export interface HomeNoticeInput {
  relay?: string;
  networkUnavailable?: boolean;
  connectionIssue?: string;
  devices?: Row[];
  homeIndex?: Row[];
  scope?: string;
  manualUnsyncedHosts?: string[];
  hostName?: (id: string) => string;
}

export interface HomeNoticeView {
  visible: boolean;
  tone: string;
  title: string;
  hint: string;
  showRefresh: boolean;
  errorTone: boolean;
}

export function homeAvatarNotice(
  connection?: string,
  networkUnavailable?: boolean,
  issueKind?: string,
  backgrounded?: boolean,
): AvatarNoticeState;

export function homeConnectionNotice(
  input: HomeNoticeInput,
  locale?: string,
): HomeNoticeView;
