import { useEffect, useState } from 'react';
import { ChatInput } from '../../../src/renderer/components/new-chat/ChatInput';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { ReviewTabBody } from '../../../src/renderer/features/right-sidebar/plugins/review/ReviewTabBody';
import type { ReviewState } from '../../../src/renderer/features/right-sidebar/plugins/review';
import { useAttachments } from '../../../src/renderer/hooks/useAttachments';
import { plainTextToTiptapDoc, saveDraft } from '../../../src/renderer/lib/composerDraftStore';
import { parseGitDiff } from '../../../src/main/git-review/diffParser';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

if (!crypto.randomUUID) {
  let next = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`;
}

const initialSessionId = 'review-commit-failed';
const nextSessionId = 'review-other-task';
const switched = Promise.withResolvers<void>();
const workdir = '/work/demo-shop';
const file = parseGitDiff('@@ -1 +1 @@\n-export const total = 0;\n+export const total = sum(items);\n', {
  source: 'staged',
  pathHint: 'src/cart.ts',
  unifiedOnly: true,
});
const data = {
  scope: {
    vcs: 'git', repoRoot: workdir, workdir, branch: 'feature/cart-total', source: 'worktree',
    aheadBehind: { ahead: 0, behind: 0, upstream: null }, disabledReason: null,
  },
  status: { files: [], stagedCount: 1, unstagedCount: 0, dirty: true, writeDisabledReasons: [] },
  diffs: { staged: [{ ...file, status: 'modified' }], unstaged: [] },
  summary: { dirty: true, totalFiles: 1 },
};

if (ctx.data.draft) {
  saveDraft(ctx.case === 'switch-task' ? nextSessionId : initialSessionId, {
    text: plainTextToTiptapDoc(String(ctx.data.draft)),
    attachments: [],
  });
}

function Fixture() {
  const [sessionId, setSessionId] = useState(initialSessionId);
  useEffect(() => {
    if (sessionId === nextSessionId) switched.resolve();
  }, [sessionId]);
  const attachments = useAttachments(sessionId);
  const [state, setState] = useState<ReviewState>({
    descriptor: { kind: 'staged' },
    messageSnapshot: null,
    jumpTarget: null,
    diffsExpanded: true,
    diffViewMode: 'unified',
    fileTreeVisible: false,
    wordWrap: true,
    wordDiff: false,
    hideWhitespace: false,
    richMarkdownPreview: true,
    branchBaseRef: null,
  });
  return (
    <main className="flex h-screen bg-content-area text-[var(--text-primary)]">
      {ctx.case === 'switch-task' && <ToastContainer />}
      <div data-testid="composer" className="flex min-w-0 flex-1 flex-col justify-end p-4">
        {ctx.case === 'switch-task' && sessionId === initialSessionId && (
          <button type="button" onClick={() => setSessionId(nextSessionId)}>Switch session</button>
        )}
        <ChatInput
          key={sessionId}
          attachmentState={attachments}
          sessionId={sessionId}
          initialWorkingDir={workdir}
          runtimeAgentKind="claude-code"
          vendorKey="cc"
          initialPermissionMode="ask"
          showFolderPicker={false}
          disableAutofocus
          onSend={async () => {
            document.body.dataset.sent = 'true';
            return true;
          }}
        />
      </div>
      <div
        data-testid="review"
        className="flex shrink-0 flex-col border-l border-[var(--border-default)] bg-[var(--surface)]"
        style={{ width: ctx.case === 'switch-task' ? 620 : 380 }}
      >
        <ReviewTabBody
          state={state}
          ctx={{
            tabId: 'review',
            sessionId,
            workdir,
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: (patch) => setState((current) => ({ ...current, ...(patch as Partial<ReviewState>) })),
            onVisibilityChange: () => {},
            setCloseInterceptor: () => () => {},
          }}
        />
      </div>
    </main>
  );
}

void mountPage({
  route: `/chat/${initialSessionId}`,
  host: {
    gitReview: {
      get: async ({ sessionId }: { sessionId: string }) =>
        sessionId === nextSessionId
          ? { ...data, scope: { ...data.scope, branch: 'feature/inventory' } }
          : data,
      commits: async () => ({ commits: [], branchBaseCandidates: [] }),
      commit: async () => {
        if (ctx.case === 'switch-task') await switched.promise;
        throw new Error(
          `Error invoking remote method 'git-review:commit': Error: [${ctx.data.code}] ${ctx.data.output}`,
        );
      },
    },
    maker: {
      getTurnChangeSets: async () => [],
      listTurnChangeSets: async () => [],
      onTurnChangeSetUpdated: subscription('turn-changes'),
      onDesktopCommandTriggered: subscription('command'),
      onSessionCredentialSwitchApplied: subscription('applied'),
      onSessionCredentialSwitchFailed: subscription('failed'),
      onPiPackagesChanged: subscription('packages'),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      getSessionAgentSwitchIntent: async () => null,
      getPluginWriteAccessRecovery: async () => ({ available: false }),
    },
    voiceInput: {
      getDataSnapshot: () => ({
        settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false },
      }),
      onDataChanged: subscription('voice'),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onGlobalShortcutTrigger: subscription('shortcut'),
    },
    deviceLink: { onRemotePush: subscription('push') },
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts') },
    onSelectionContextMenuAddToChat: subscription('selection-context-menu'),
  },
  render: () => <Fixture />,
});
