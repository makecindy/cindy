import type { MessageSourcePlugin, MessageSourcePluginRelay } from '@cindy/maker-shared/message-source';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { buildPluginMessage } from '../../../desktop/src/shared/pluginMessage.js';
import type { AgentInputQueuedMessage, AgentInputSerializedFile } from '../../../desktop/src/shared/agentInputQueue.js';
import { isSuccessfulAssistantReplyDoneData } from '../../../desktop/src/main/cindy-brain/assistantReplyHook.js';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import {
  controlOwnedSessionExecution, isSameSessionExecution, withdrawOwnedSessionInputs,
  type SessionExecutionIdentity,
} from '../../../desktop/src/main/maker-ipc/sessionExecutionOwnership.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';

const { t } = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);

interface TaskContent {
  context?: string;
  relay?: MessageSourcePluginRelay;
  files: AgentInputSerializedFile[];
  contextFiles: AgentInputSerializedFile[];
  assertPending(): void;
  onQueueAcceptanceStarted(): void;
}

export type PluginTargetQueueDelivery = 'queue' | 'steer';

type TaskInput = Pick<AgentInputQueuedMessage, 'clientId' | 'text' | 'persistedContent' | 'files' | 'contextFiles' | 'chatMessage'>;

function taskInput(clientId: string, original: string, { context, files, contextFiles }: TaskContent): TaskInput {
  const { text, pastedTextRanges } = buildPluginMessage(original, context, t('newChat.pastedText.pluginContextLabel'));
  const images = files.flatMap(file => file.category === 'image' && file.url
    ? [{ url: file.url, mimeType: file.mimeType, originalName: file.originalName ?? file.name }] : []);
  const documents = files.flatMap(file => file.category !== 'image' && file.path
    ? [{ name: file.name, path: file.path, ...(file.url ? { url: file.url } : {}) }] : []);
  if (images.length + documents.length !== files.length) throw new PluginTaskError('INVALID_REQUEST', 'Missing attachment');
  return {
    clientId, text,
    persistedContent: files.length || pastedTextRanges
      ? JSON.stringify({ text, images, files: documents, pastedTextRanges }) : text,
    ...(files.length ? { files } : {}),
    ...(contextFiles.length ? { contextFiles } : {}),
    chatMessage: {
      clientId, role: 'user', content: text, createdAt: new Date().toISOString(),
      ...(images.length ? { images } : {}),
      ...(documents.length ? { files: documents } : {}),
      ...(pastedTextRanges ? { pastedTextRanges } : {}),
    },
  };
}

interface TaskHandoff {
  requireDurable: true;
  ownPluginTask?: true;
  sourcePlugin: MessageSourcePlugin;
  autoReviewUserText?: string | { kind: 'delegated-continuation' };
  channelGuestInput?: true;
  validateTarget(): Promise<{ ok: true } | { ok: false; errorCode: string; message: string }>;
  assertTaskPending(): void;
  onQueueAcceptanceStarted(): void;
  onFirstGroupInputAccepted?(): void;
  handoffFirstInput?: true;
  taskActionDeliveryGuard(): Promise<void>;
  delivery?: 'steer';
  inheritTargetPlanMode?: true;
  revalidatesOnAccept?: true;
  onSteerAccepted?(turn: { session: object; turnGeneration: number } | null): void;
}

export interface PluginAgentInput {
  clientId: string;
  text: string;
  persistedContent: string;
  sourcePlugin: { pluginId: string; name?: string };
  onQueueAcceptanceStarted(): void;
  onAccepted?(): void;
  firstInput?: true;
}

interface PluginQueueOwner {
  coordinator: Pick<AgentInputCoordinator, 'getQueueControlSnapshot' | 'ensureQueueRestored' | 'remove'
    | 'isQueueRestored' | 'getActiveInputClientIds' | 'discardRejectedInput' | 'getAcceptedInputProvenance'
    | 'getActiveInputClientId' | 'getGeneration'>;
  current(): boolean;
  command(id: string, work: () => Promise<void>): Promise<unknown>;
  withSessionLock(id: string, work: () => Promise<void>): Promise<void>;
  readExecution(id: string): SessionExecutionIdentity | null;
  readLiveText?(id: string, inputId?: string): string | null;
  enqueue(id: string, item: TaskInput, handoff: TaskHandoff): Promise<{ ok?: boolean; message?: string; errorCode?: string; wakeKind?: string }>;
  abort(id: string, guard: () => void): Promise<void>;
  flush(id: string): Promise<void>;
  drainHistory(id: string): Promise<void>;
}

export function pluginTaskOutcome(event: { type: string; data?: { status?: unknown } } | undefined, error: unknown) {
  if (!event) return 'interrupted';
  const status = event.data?.status;
  if (event.type === 'done' && (status === 'cancelled' || status === 'interrupted')) return status;
  return !error && event.type === 'done' && isSuccessfulAssistantReplyDoneData(event.data) ? 'completed' : 'failed';
}

type TargetQueueOutcome = { ok?: boolean; errorCode?: string; wakeKind?: string; steerFallbackReason?: string } | undefined;

function targetDeliveryError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

export function createPluginTaskQueue(owner: PluginQueueOwner) {
  const { coordinator } = owner;
  const check = () => {
    if (!owner.current()) throw new PluginTaskError('PERMISSION_DENIED', 'Plugin queue owner changed');
  };
  return {
    async enqueueInput(id: string, clientId: string, text: string, pluginId: string,
      validate: () => Promise<void>, content: TaskContent & { fromGuest: boolean }) {
      const guard = async () => {
        check();
        await validate();
        check();
      };
      await guard();
      const outcome = await owner.enqueue(id, taskInput(clientId, text, content), {
        assertTaskPending: content.assertPending,
        onQueueAcceptanceStarted: content.onQueueAcceptanceStarted,
        requireDurable: true,
        ownPluginTask: true,
        inheritTargetPlanMode: true,
        sourcePlugin: { pluginId, ...(content.relay ? { relay: content.relay } : {}) },
        ...(content.fromGuest ? { channelGuestInput: true as const } : { autoReviewUserText: text }),
        async validateTarget() {
          await guard();
          return { ok: true };
        },
        taskActionDeliveryGuard: guard,
      });
      check();
      if (outcome?.ok === false) return { ok: false, message: outcome.message };
      if (outcome?.ok !== true) throw new PluginTaskError('HOST_NOT_READY', 'Missing queue receipt');
      return { ok: true };
    },
    async enqueueAgentInput(id: string, input: PluginAgentInput, validate: () => Promise<void>) {
      const guard = async () => {
        check();
        await validate();
        check();
      };
      await guard();
      const outcome = await owner.enqueue(id, {
        clientId: input.clientId,
        text: input.text,
        persistedContent: input.persistedContent,
        chatMessage: { clientId: input.clientId, role: 'user', content: input.persistedContent, createdAt: new Date().toISOString() },
      }, {
        assertTaskPending: check,
        onQueueAcceptanceStarted: input.onQueueAcceptanceStarted,
        ...(input.onAccepted ? { onFirstGroupInputAccepted: input.onAccepted } : {}),
        ...(input.firstInput ? { handoffFirstInput: true as const } : {}),
        requireDurable: true,
        inheritTargetPlanMode: true,
        sourcePlugin: input.sourcePlugin,
        async validateTarget() {
          await guard();
          return { ok: true };
        },
        taskActionDeliveryGuard: guard,
      });
      check();
      if (outcome?.ok === false) {
        return { ok: false as const, errorCode: outcome.errorCode ?? 'INTERNAL', message: outcome.message ?? 'Input was not accepted' };
      }
      if (outcome?.ok !== true) throw new PluginTaskError('HOST_NOT_READY', 'Missing queue receipt');
      return { ok: true as const, ...(typeof outcome.wakeKind === 'string' ? { wakeKind: outcome.wakeKind } : {}) };
    },
    observe(id: string) {
      if (!owner.current() || !coordinator.isQueueRestored(id)) return null;
      const execution = owner.readExecution(id);
      const pending = coordinator.getQueueControlSnapshot(id).pendingQueue;
      const active = execution ? coordinator.getActiveInputClientIds(id, execution.generation) : [];
      return { execution, pending, active };
    },
    ...(owner.readLiveText ? {
      readLivePreview(id: string, inputId?: string): { execution: SessionExecutionIdentity | null; text: string | null } | null {
        if (!owner.current()) return null;
        const execution = owner.readExecution(id);
        if (!execution) return null;
        const text = owner.readLiveText!(id, inputId);
        if (!owner.current()) return null;
        return { execution, text: text || null };
      },
    } : {}),
    async inspect(id: string) {
      check();
      await owner.command(id, async () => { check(); });
      check();
      if (!coordinator.isQueueRestored(id)) throw new PluginTaskError('HOST_NOT_READY', 'Queue is restoring');
      return { pending: coordinator.getQueueControlSnapshot(id).pendingQueue, execution: owner.readExecution(id) };
    },
    async cancel(id: string, ids: readonly string[], execution: SessionExecutionIdentity | undefined,
      failed: boolean, validate: () => Promise<void>, assertCurrent: () => void): Promise<'cancelled' | 'stopping' | 'stale'> {
      const guard = () => { check(); assertCurrent(); };
      guard();
      await owner.command(id, async () => {
        guard();
        await coordinator.ensureQueueRestored(id);
        await validate();
        guard();
        if (!coordinator.isQueueRestored(id)) throw new PluginTaskError('HOST_NOT_READY', 'Queue is restoring');
        if (failed) {
          const input = ids[0];
          if (!input) return;
          const snapshot = coordinator.getQueueControlSnapshot(id);
          const prior = snapshot.pendingQueue.find(entry => entry.clientId === input);
          if (coordinator.getActiveInputClientIds(id).includes(input) || snapshot.steeringQueueClientIds.includes(input)
            || (prior && !coordinator.discardRejectedInput(id, prior))) {
            throw new PluginTaskError('TASK_BUSY', 'Input is no longer pending');
          }
          await owner.flush(id);
          return;
        }
        await withdrawOwnedSessionInputs({
          sessionId: id,
          owns: value => { guard(); return ids.includes(value); },
          queue: coordinator,
          flush: owner.flush,
        });
      });
      guard();
      if (!execution) return 'cancelled';
      const matches = () => {
        guard();
        const active = coordinator.getActiveInputClientIds(id);
        return isSameSessionExecution(owner.readExecution(id), execution) &&
          active.length > 0 && active.every(value => ids.includes(value));
      };
      let stopping = false;
      await controlOwnedSessionExecution({
        sessionId: id,
        withSessionLock: owner.withSessionLock,
        matches,
        async operation() {
          await validate();
          if (!matches()) return;
          await owner.abort(id, () => {
            if (!matches()) throw new PluginTaskError('TASK_BUSY', 'Task execution changed');
          });
          stopping = true;
        },
      });
      return stopping ? 'stopping' : 'stale';
    },
    async enqueueTarget(id: string, clientId: string, text: string, sourcePlugin: { pluginId: string; name?: string },
      delivery: PluginTargetQueueDelivery, validate: () => Promise<void>,
      content: Omit<TaskContent, 'contextFiles'> & { delegated?: true; onSteerAccepted(execution: SessionExecutionIdentity | null): void }): Promise<PluginTargetQueueDelivery> {
      const guard = async () => {
        check();
        await validate();
        check();
      };
      await guard();
      const outcome: TargetQueueOutcome = await owner.enqueue(id, taskInput(clientId, text, { ...content, contextFiles: [] }), {
        assertTaskPending: content.assertPending,
        onQueueAcceptanceStarted: content.onQueueAcceptanceStarted,
        requireDurable: true,
        sourcePlugin,
        autoReviewUserText: content.delegated ? { kind: 'delegated-continuation' } : text,
        inheritTargetPlanMode: true,
        revalidatesOnAccept: true,
        ...(delivery === 'steer' ? { delivery } : {}),
        async validateTarget() {
          await guard();
          return { ok: true };
        },
        taskActionDeliveryGuard: guard,
        onSteerAccepted(turn) {
          const instanceId = (turn?.session as { instanceId?: unknown } | undefined)?.instanceId;
          content.onSteerAccepted(turn && typeof instanceId === 'string' ? { instanceId, generation: turn.turnGeneration } : null);
        },
      });
      check();
      if (outcome?.ok === false) {
        throw targetDeliveryError(delivery === 'steer' && outcome.errorCode === 'PERMISSION_DENIED' ? 'DELIVERY_REJECTED'
          : outcome.errorCode === 'NOT_FOUND' ? 'TARGET_UNAVAILABLE' : outcome.errorCode ?? 'HOST_NOT_READY');
      }
      if (outcome?.ok !== true) throw targetDeliveryError('HOST_NOT_READY');
      if (outcome.wakeKind === 'steered') return 'steer';
      if (outcome.steerFallbackReason === 'STEER_UNCERTAIN') throw targetDeliveryError('DELIVERY_UNCERTAIN');
      return 'queue';
    },
    async targetSettled(id: string, clientId: string, assertCurrent: () => void): Promise<boolean> {
      const guard = () => { check(); assertCurrent(); };
      guard();
      await owner.command(id, async () => {
        guard();
        await coordinator.ensureQueueRestored(id);
        guard();
      });
      guard();
      if (!coordinator.isQueueRestored(id)) return false;
      const queue = coordinator.getQueueControlSnapshot(id);
      return !owner.readExecution(id) && !coordinator.getAcceptedInputProvenance(id)
        && !queue.pendingQueue.some(item => item.clientId === clientId)
        && !queue.steeringQueueClientIds.includes(clientId);
    },
    targetReviewInput(id: string) {
      check();
      const input = coordinator.getAcceptedInputProvenance(id);
      const execution = owner.readExecution(id);
      const ids = coordinator.getActiveInputClientIds(id);
      if (!input || !execution || input.autoResume || input.retrySourceClientId ||
          input.authoredText !== undefined || input.delegatedRequest ||
          coordinator.getActiveInputClientId(id) !== input.clientId ||
          ids.length !== 1 || ids[0] !== input.clientId) return null;
      return { clientId: input.clientId, generation: coordinator.getGeneration(id),
        instanceId: execution.instanceId, turnGeneration: execution.generation };
    },
    async drainHistory(id: string) {
      check();
      await owner.drainHistory(id);
      check();
    },
  };
}

export type PluginTaskQueue = ReturnType<typeof createPluginTaskQueue>;
