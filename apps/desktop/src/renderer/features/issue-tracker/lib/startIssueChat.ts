import { useNewTaskDraftPrefill } from '@/features/cc-agent/lib/useNewTaskDraftPrefill';

export const ISSUE_COMMAND_DRAFT_TEXT = '/issue ';

export function useStartIssueChat() {
  return useNewTaskDraftPrefill(ISSUE_COMMAND_DRAFT_TEXT);
}
