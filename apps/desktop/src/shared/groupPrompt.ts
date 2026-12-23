/** Local desktop only. No task transcript, draft, attachment or working directory. */
export interface GroupPromptRequest {
  groupContext: Array<{ role: 'user' | 'assistant'; content: string }>;
  completedTask?: { id: string; revision: number };
}
