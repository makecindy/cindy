import { isOrcaWorkerVendorOptions, ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT } from '@cindy/maker-shared/session-identity';
import type { Session } from '@cindy/maker-core';
import { z } from 'zod';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

export type AskUserQuestionAsyncCallback = (
  context: LiziMcpSessionContext,
  questions: Parameters<Session['askUserQuestionAsync']>[0],
) => ReturnType<Session['askUserQuestionAsync']>;

export type ManageUserQuestionsCallback = (
  context: LiziMcpSessionContext,
  input: Parameters<Session['manageAsyncUserQuestions']>[0],
) => ReturnType<Session['manageAsyncUserQuestions']>;

export function registerManageUserQuestionsTool(
  registry: XdtHelperToolRegistry,
  getContext: () => LiziMcpSessionContext | undefined,
  manage: ManageUserQuestionsCallback,
  getSurface: () => Promise<ReadonlySet<string> | null>,
): void {
  registry.register({
    name: 'manage_user_questions', category: 'cindy',
    description: 'List or withdraw your current task’s unanswered asynchronous questions, including native Codex questions. '
      + 'Review pending questions before finishing and when the user answers one in ordinary chat. Keep questions whose answers still help. Withdraw a question if the user clearly answered it in chat or if completed work, new evidence or changed scope made it obsolete. '
      + 'Execution ending or elapsed time alone does not make a question obsolete. Use the per-question request_ids from the ask receipt, or list to obtain them (including native Codex questions), then withdraw with a short user-facing reason in the user’s language. '
      + 'Withdrawal leaves history, preserves drafts for optional supplemental sending, and never assumes an answer or starts work. Answers already being submitted take priority. Not for permissions, approvals or synchronous questions.',
    inputShape: {
      action: z.enum(['list', 'withdraw']),
      request_ids: z.array(z.string().trim().min(1)).min(1).optional(),
      reason: z.string().trim().min(1).max(200).optional(),
    },
    handler: async ({ action, request_ids, reason }) => {
      const context = getContext();
      if (!context?.sessionId || !context.sessionInstanceId) return errorPayload('NO_SESSION_CONTEXT', 'No current task instance.');
      if (isOrcaWorkerVendorOptions(context.vendorOptions)) {
        return errorPayload(ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT);
      }
      const surface = await getSurface();
      const current = getContext();
      if (current?.sessionId !== context.sessionId || current?.sessionInstanceId !== context.sessionInstanceId) {
        return errorPayload('NO_SESSION_CONTEXT', 'The current task instance is no longer active.');
      }
      if (isOrcaWorkerVendorOptions(current.vendorOptions)) {
        return errorPayload(ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT);
      }
      if (!['codex', 'claude-code', 'pi'].includes(context.agentKind ?? '') || (surface && !surface.has('cindy'))) {
        return errorPayload('CAPABILITY_NOT_AVAILABLE', 'Question management is unavailable in this task.');
      }
      if (context.mcpCallerKind !== 'root' || context.mcpCallerAttested !== true) return errorPayload('ROOT_REQUIRED', 'Ask the parent agent to manage its questions.');
      if (action === 'withdraw' && (!request_ids?.length || !reason)) return errorPayload('INVALID_ARGS', 'Withdrawal requires request_ids and a user-facing reason.');
      if (action === 'list' && (request_ids || reason)) return errorPayload('INVALID_ARGS', 'List takes no request_ids or reason.');
      try {
        return okPayload(manage(context, action === 'list' ? { action } : { action, request_ids: request_ids!, reason: reason! }));
      } catch {
        return errorPayload('QUESTION_UNAVAILABLE', 'The current task instance is no longer active.');
      }
    },
  });
}

export function supportsAsyncQuestionTool(context: LiziMcpSessionContext): boolean {
  return context.agentKind === 'claude-code' || context.agentKind === 'pi';
}

export function registerAsyncQuestionTool(
  registry: XdtHelperToolRegistry,
  getContext: () => LiziMcpSessionContext | undefined,
  ask: AskUserQuestionAsyncCallback,
  getSurface: () => Promise<ReadonlySet<string> | null>,
): void {
  registry.register({
    name: 'ask_user_question_async',
    category: 'cindy',
    description: 'Ask questions in Cindy cards and immediately continue independent work. '
      + 'This returns per-question request_ids and the task’s pending_count, not an answer. Users can answer or skip each question independently; answers arrive as user input. '
      + 'Unanswered questions remain available after execution ends; a later answer can start a new turn. Never infer a choice. '
      + 'Use manage_user_questions to review pending questions and withdraw obsolete ones before finishing. '
      + 'Use this instead of your synchronous question tool unless clarifying the user’s latest request before starting work. '
      + 'For a go-ahead to push, publish or take another action, finish independent work and end your turn without taking that action; the answer starts a new turn. '
      + 'A pending synchronous question blocks the entire task, including messages from the user’s other tasks. '
      + 'Not for tool-permission prompts or plan approvals, which have their own flows.',
    inputShape: {
      questions: z.array(z.object({
        question: z.string().trim().min(1),
        options: z.array(z.object({
          label: z.string().trim().min(1),
          description: z.string().optional(),
        }).strict()).min(1).optional(),
      }).strict()).min(1),
    },
    handler: async ({ questions }) => {
      const context = getContext();
      if (!context?.sessionId || !context.sessionInstanceId) {
        return errorPayload('NO_SESSION_CONTEXT', 'No current task instance for this question.');
      }
      if (isOrcaWorkerVendorOptions(context.vendorOptions)) {
        return errorPayload(ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT);
      }
      if (!supportsAsyncQuestionTool(context)) {
        return errorPayload('CAPABILITY_NOT_AVAILABLE', 'Use your native question tool.');
      }
      const surface = await getSurface();
      const current = getContext();
      if (current?.sessionId !== context.sessionId || current?.sessionInstanceId !== context.sessionInstanceId) {
        return errorPayload('NO_SESSION_CONTEXT', 'The current task instance is no longer active.');
      }
      if (isOrcaWorkerVendorOptions(current.vendorOptions)) {
        return errorPayload(ORCA_WORKER_USER_QUESTION_NOT_ALLOWED, ORCA_WORKER_USER_QUESTION_HINT);
      }
      if (surface && !surface.has('cindy')) {
        return errorPayload('CAPABILITY_NOT_AVAILABLE', 'Async questions are not available in this task.');
      }
      if (context.mcpCallerKind !== 'root' || context.mcpCallerAttested !== true) {
        return errorPayload('ROOT_REQUIRED', 'Ask the parent agent to relay the question.');
      }
      try {
        const receipt = ask(context, questions);
        return okPayload({ ...receipt, status: 'pending' });
      } catch {
        return errorPayload('QUESTION_UNAVAILABLE', 'No active task with question UI and answer delivery support.');
      }
    },
  });
}
