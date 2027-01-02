import { groupMessageEditFamily } from '../group-message-edit.js';
import { makerAtContextAssembly } from '../maker-at-context.js';
import { makerBackgroundTaskControlAssembly } from '../maker-background-task-control.js';
import { makerChatEmbeddingAssembly } from '../maker-chat-embedding.js';
import { makerCollaborationSettingsFamily } from '../maker-collaboration-settings.js';
import { makerGoalAssembly } from '../maker-goal.js';
import { makerInputEditAssembly } from '../maker-input-edit.js';
import { makerMessageTurnAssembly } from '../maker-message-turn.js';
import { makerSessionLifecycleFamily } from '../maker-session-lifecycle.js';
import { makerSessionStopAssembly } from '../maker-session-stop.js';
import { makerTitlePromptAssembly } from '../maker-title-prompt.js';
import { orcaMembersAssembly } from '../orca-members.js';
import { orcaPeerCollabAssembly } from '../orca-peer-collab.js';
import { orcaSavedTeamsAssembly } from '../orca-saved-teams.js';
import { orcaWorkerIndexAssembly } from '../orca-worker-index.js';
import { peerInboxFamily } from '../peer-inbox.js';
import { sessionActionsFamily } from '../session-actions.js';
import { sessionModelPreferenceAssembly } from '../session-model-preference.js';
import { sessionReadsAssembly } from '../session-reads.js';
import { sessionTaskSummaryFamily } from '../session-task-summary.js';
import { sessionsMount } from '../sessions-mount.js';

export const families = [
  groupMessageEditFamily,
  makerAtContextAssembly,
  makerBackgroundTaskControlAssembly,
  makerChatEmbeddingAssembly,
  makerCollaborationSettingsFamily,
  makerGoalAssembly,
  makerInputEditAssembly,
  makerMessageTurnAssembly,
  makerSessionLifecycleFamily,
  makerSessionStopAssembly,
  makerTitlePromptAssembly,
  orcaMembersAssembly,
  orcaPeerCollabAssembly,
  orcaSavedTeamsAssembly,
  orcaWorkerIndexAssembly,
  peerInboxFamily,
  sessionActionsFamily,
  sessionModelPreferenceAssembly,
  sessionReadsAssembly,
  sessionTaskSummaryFamily,
  sessionsMount,
] as const;
