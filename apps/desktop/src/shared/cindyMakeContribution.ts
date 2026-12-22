export type CindyMakeContributionState = 'open' | 'merged' | 'closed';

export interface CindyMakeContributionView {
  runId: string;
  number: number;
  url: string;
  state?: CindyMakeContributionState;
  submittedAt: number;
}

export interface CindyMakeContributionDraft {
  runId: string;
  snapshotId: string;
  title: string;
  body: string;
  name: string;
  email: string;
  files: string[];
  touchesUi: boolean;
  repository: string;
  existing?: CindyMakeContributionView;
}

export type CindyMakeContributionRequest =
  | { action: 'status' }
  | { action: 'draft'; runId: string }
  | {
      action: 'submit';
      runId: string;
      snapshotId: string;
      title: string;
      body: string;
      name: string;
      email: string;
    };

export const CINDY_MAKE_CONTRIBUTION_ERRORS = [
  'notBound',
  'github',
  'account',
  'unavailable',
  'changed',
  'conflict',
  'empty',
  'invalid',
  'network',
  'workflowScope',
  'failed',
] as const;
export type CindyMakeContributionError = (typeof CINDY_MAKE_CONTRIBUTION_ERRORS)[number];

export const CONTRIBUTION_LIMITS = { title: 200, body: 60_000, name: 100, email: 254 } as const;

const UI_PATH_PREFIXES = [
  'apps/desktop/src/renderer/',
  'apps/mobile/app/',
  'apps/mobile/src/auth/',
  'apps/mobile/src/components/',
  'apps/mobile/src/i18n/',
  'apps/mobile/src/notifications/',
  'apps/mobile/src/session/',
  'apps/mobile/src/settings/',
  'apps/mobile/src/theme/',
];
const UI_FILE_SUFFIXES = ['.css', '.scss', '.less'];

export function touchesUiPath(path: string): boolean {
  return (
    UI_PATH_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
    UI_FILE_SUFFIXES.some((suffix) => path.endsWith(suffix))
  );
}

export function isContributionEmail(value: string): boolean {
  return (
    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) && value.length <= CONTRIBUTION_LIMITS.email
  );
}
