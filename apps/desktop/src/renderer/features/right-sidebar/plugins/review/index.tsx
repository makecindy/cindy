import { lazy } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { FileDiff } from 'lucide-react';
import type { TFunction } from 'i18next';

import {
  migrateLegacyTurnTarget,
  parseReviewJumpTarget,
  parseReviewSourceDescriptor,
  type ReviewJumpTarget,
  type ReviewSourceDescriptor,
} from '../../../../../shared/reviewSource';
import { isSafeBranchBaseRef } from '../../../../../shared/reviewBranchRef';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin, TabKindBodyProps } from '../../types';
import type { DiffViewMode } from './DiffViewer/PlainUnifiedDiff';
import { seedReviewDiffsExpanded } from './diffExpansionPreference';
import { isValidReviewRepoRelativePath } from './ReviewRepoSelector';

const WorkspaceReview = lazy(() =>
  import('./ReviewTabBody').then((module) => ({ default: module.ReviewTabBody })),
);

const GuestTaskReview = lazy(() => import('./GuestTaskReview'));

function ReviewTabBody(props: TabKindBodyProps<ReviewState>) {
  const { sessionId, deviceLinkDeviceId } = props.ctx;
  if (deviceLinkDeviceId === undefined) return null;
  if (deviceLinkDeviceId && isSharedTaskPeer(deviceLinkDeviceId)) {
    if (props.active === false || props.shellVisible === false) return null;
    return <GuestTaskReview key={JSON.stringify([deviceLinkDeviceId, sessionId])}
      peer={deviceLinkDeviceId} sessionId={sessionId} />;
  }
  return <WorkspaceReview {...props} />;
}

export interface ReviewState {
  descriptor: ReviewSourceDescriptor;
  messageSnapshot: Extract<ReviewSourceDescriptor, { kind: 'turn-set' }> | null;
  jumpTarget: ReviewJumpTarget | null;
  diffsExpanded: boolean;
  diffViewMode: DiffViewMode;
  fileTreeVisible: boolean;
  wordWrap: boolean;
  wordDiff: boolean;
  hideWhitespace: boolean;
  richMarkdownPreview: boolean;
  branchBaseRef: string | null;
  selectedRepoPath?: string | null;
}

const DEFAULT_STATE: ReviewState = {
  descriptor: { kind: 'unstaged' },
  messageSnapshot: null,
  jumpTarget: null,
  diffsExpanded: true,
  diffViewMode: 'unified',
  fileTreeVisible: false,
  wordWrap: false,
  wordDiff: false,
  hideWhitespace: false,
  richMarkdownPreview: true,
  branchBaseRef: null,
  selectedRepoPath: null,
};

function ReviewTabPillTitle({ t }: { state: ReviewState; t: TFunction }) {
  return <>{t('rightSidebar.tabs.kinds.review')}</>;
}

function ReviewTabPillIcon() {
  return <FileDiff size={13} />;
}

const plugin: TabKindPlugin<ReviewState> = {
  kind: 'review',
  menu: {
    kind: 'review',
    labelKey: 'rightSidebar.tabs.kinds.review',
    descriptionKey: 'rightSidebar.tabs.descriptions.review',
    icon: FileDiff,
    order: 15,
    enabled: true,
    singleton: true,
  },
  TabPillTitle: ReviewTabPillTitle,
  TabPillIcon: ReviewTabPillIcon,
  TabBody: ReviewTabBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  hydrateState: (raw): ReviewState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    const diffsExpanded =
      typeof obj.diffsExpanded === 'boolean' ? obj.diffsExpanded : DEFAULT_STATE.diffsExpanded;
    const diffViewMode = obj.diffViewMode === 'split' ? 'split' : 'unified';
    const fileTreeVisible =
      typeof obj.fileTreeVisible === 'boolean'
        ? obj.fileTreeVisible
        : DEFAULT_STATE.fileTreeVisible;
    const wordWrap = typeof obj.wordWrap === 'boolean' ? obj.wordWrap : DEFAULT_STATE.wordWrap;
    const wordDiff = typeof obj.wordDiff === 'boolean' ? obj.wordDiff : DEFAULT_STATE.wordDiff;
    const hideWhitespace =
      typeof obj.hideWhitespace === 'boolean' ? obj.hideWhitespace : DEFAULT_STATE.hideWhitespace;
    const richMarkdownPreview =
      typeof obj.richMarkdownPreview === 'boolean'
        ? obj.richMarkdownPreview
        : DEFAULT_STATE.richMarkdownPreview;
    const legacyTurnTarget = migrateLegacyTurnTarget(obj.turnTarget);
    const persistedDescriptor = parseReviewSourceDescriptor(obj.descriptor);
    const descriptor = persistedDescriptor ?? legacyTurnTarget?.descriptor ?? { kind: 'unstaged' };
    const rawBranchBaseRef =
      typeof obj.branchBaseRef === 'string' ? obj.branchBaseRef.trim() : null;
    const branchBaseRef =
      rawBranchBaseRef && isSafeBranchBaseRef(rawBranchBaseRef)
        ? rawBranchBaseRef
        : descriptor.kind === 'branch'
          ? descriptor.baseRef
          : null;
    const persistedMessageSnapshot = parseReviewSourceDescriptor(obj.messageSnapshot);
    const messageSnapshot =
      persistedMessageSnapshot?.kind === 'turn-set'
        ? persistedMessageSnapshot
        : descriptor.kind === 'turn-set'
          ? descriptor
          : null;
    const jumpTarget =
      parseReviewJumpTarget(obj.jumpTarget) ??
      (!persistedDescriptor && descriptor.kind === 'turn-set'
        ? (legacyTurnTarget?.jumpTarget ?? null)
        : null);
    const selectedRepoPath = isValidReviewRepoRelativePath(obj.selectedRepoPath)
      ? obj.selectedRepoPath
      : null;
    return {
      descriptor,
      messageSnapshot,
      jumpTarget,
      diffsExpanded,
      diffViewMode,
      fileTreeVisible,
      wordWrap,
      wordDiff,
      hideWhitespace,
      richMarkdownPreview,
      branchBaseRef,
      selectedRepoPath,
    };
  },
  onBeforeClose: (state, { sessionId }) => {
    seedReviewDiffsExpanded(sessionId, state?.diffsExpanded ?? DEFAULT_STATE.diffsExpanded);
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
