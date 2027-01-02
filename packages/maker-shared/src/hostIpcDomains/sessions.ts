import { GROUP_MESSAGE_EDIT_IPC } from '../hostIpcEntries/groupMessageEdit.js';
import { MAKER_AT_CONTEXT_IPC } from '../hostIpcEntries/makerAtContext.js';
import { MAKER_BACKGROUND_TASK_CONTROL_IPC } from '../hostIpcEntries/makerBackgroundTaskControl.js';
import { MAKER_CHAT_EMBEDDING_IPC } from '../hostIpcEntries/makerChatEmbedding.js';
import { MAKER_COLLABORATION_SETTINGS_IPC } from '../hostIpcEntries/makerCollaborationSettings.js';
import { MAKER_COMPACTION_IPC } from '../hostIpcEntries/makerCompaction.js';
import { MAKER_CONTEXT_WINDOW_IPC } from '../hostIpcEntries/makerContextWindow.js';
import { MAKER_GOAL_IPC } from '../hostIpcEntries/makerGoal.js';
import { MAKER_INPUT_EDIT_IPC } from '../hostIpcEntries/makerInputEdit.js';
import { MAKER_MESSAGE_TURN_IPC } from '../hostIpcEntries/makerMessageTurn.js';
import { MAKER_SESSION_BACKGROUND_ACTIVITY_IPC } from '../hostIpcEntries/makerSessionBackgroundActivity.js';
import { MAKER_SESSION_BACKGROUND_TASKS_IPC } from '../hostIpcEntries/makerSessionBackgroundTasks.js';
import { MAKER_SESSION_LIFECYCLE_IPC } from '../hostIpcEntries/makerSessionLifecycle.js';
import { MAKER_SESSION_STOP_IPC } from '../hostIpcEntries/makerSessionStop.js';
import { MAKER_SIDE_CHAT_IPC } from '../hostIpcEntries/makerSideChat.js';
import { MAKER_TASK_PROJECTIONS_IPC } from '../hostIpcEntries/makerTaskProjections.js';
import { MAKER_TITLE_PROMPT_IPC } from '../hostIpcEntries/makerTitlePrompt.js';
import { MAKER_WORKER_PERMISSION_IPC } from '../hostIpcEntries/makerWorkerPermission.js';
import { ORCA_MEMBERS_IPC } from '../hostIpcEntries/orcaMembers.js';
import { ORCA_PEER_COLLAB_IPC } from '../hostIpcEntries/orcaPeerCollab.js';
import { ORCA_SAVED_TEAMS_IPC } from '../hostIpcEntries/orcaSavedTeams.js';
import { ORCA_WORKER_INDEX_IPC } from '../hostIpcEntries/orcaWorkerIndex.js';
import { PEER_INBOX_IPC } from '../hostIpcEntries/peerInbox.js';
import { SESSION_ACTIONS_IPC } from '../hostIpcEntries/sessionActions.js';
import { SESSION_MODEL_PREFERENCE_IPC } from '../hostIpcEntries/sessionModelPreference.js';
import { SESSION_READS_IPC } from '../hostIpcEntries/sessionReads.js';
import { SESSION_TASK_SUMMARY_IPC } from '../hostIpcEntries/sessionTaskSummary.js';
import { SESSIONS_MOUNT_IPC } from '../hostIpcEntries/sessionsMount.js';

export const families = {
  'group-message-edit': GROUP_MESSAGE_EDIT_IPC,
  'maker-at-context': MAKER_AT_CONTEXT_IPC,
  'maker-background-task-control': MAKER_BACKGROUND_TASK_CONTROL_IPC,
  'maker-chat-embedding': MAKER_CHAT_EMBEDDING_IPC,
  'maker-collaboration-settings': MAKER_COLLABORATION_SETTINGS_IPC,
  'maker-compaction': MAKER_COMPACTION_IPC,
  'maker-context-window': MAKER_CONTEXT_WINDOW_IPC,
  'maker-goal': MAKER_GOAL_IPC,
  'maker-input-edit': MAKER_INPUT_EDIT_IPC,
  'maker-message-turn': MAKER_MESSAGE_TURN_IPC,
  'maker-session-background-activity': MAKER_SESSION_BACKGROUND_ACTIVITY_IPC,
  'maker-session-background-tasks': MAKER_SESSION_BACKGROUND_TASKS_IPC,
  'maker-session-lifecycle': MAKER_SESSION_LIFECYCLE_IPC,
  'maker-session-stop': MAKER_SESSION_STOP_IPC,
  'maker-side-chat': MAKER_SIDE_CHAT_IPC,
  'maker-task-projections': MAKER_TASK_PROJECTIONS_IPC,
  'maker-title-prompt': MAKER_TITLE_PROMPT_IPC,
  'maker-worker-permission': MAKER_WORKER_PERMISSION_IPC,
  'orca-members': ORCA_MEMBERS_IPC,
  'orca-peer-collab': ORCA_PEER_COLLAB_IPC,
  'orca-saved-teams': ORCA_SAVED_TEAMS_IPC,
  'orca-worker-index': ORCA_WORKER_INDEX_IPC,
  'peer-inbox': PEER_INBOX_IPC,
  'session-actions': SESSION_ACTIONS_IPC,
  'session-model-preference': SESSION_MODEL_PREFERENCE_IPC,
  'session-reads': SESSION_READS_IPC,
  'session-task-summary': SESSION_TASK_SUMMARY_IPC,
  'sessions-mount': SESSIONS_MOUNT_IPC,
};
