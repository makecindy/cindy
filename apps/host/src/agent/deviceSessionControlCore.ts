import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { SESSION_REWIND_INPUT_LOCK_ID } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { readQueueMove } from '../../../desktop/src/main/maker-ipc/inputQueueEditCore.js';
import { readSetGoalInput } from '../../../desktop/src/main/maker-ipc/sessionGoalControlCore.js';
import { requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { startGoal } from '../ipc-bindings/maker-goal.js';
import type { HostGoalRuntime } from './goal-runtime.js';
import { readInputQueueCall } from './wave4/inputQueueCore.js';

export const DEVICE_SESSION_CONTROL_NOTES = Object.freeze({
  scope: 'Only the channels the phone app calls are listed here. Expanding the queue, the drag lock and goal edits stay '
    + 'unregistered because no phone screen uses them.',
  queue: 'Queue edits run through the same writer-bound controls as the desktop window. A message that is already being '
    + 'delivered is left as it is and the caller receives the current queue. A controller that says which clear of the task it '
    + 'last saw is refused when the task has been cleared since, up to the moment the change is saved. While the task is being '
    + 'taken back to an earlier message the queue belongs to that operation: a phone is told to try again and the lock stays.',
  goals: 'A phone that loses access while its goal change is waiting changes nothing and starts nothing.',
  writer: 'Editing content and cancelling a wait need the single profile writer. Without it the channel is reported as '
    + 'unavailable, so a phone keeps falling back to text-only edits exactly as before.',
  guests: 'Shared-task guests keep editing the text of their own queued message only. These channels are not offered to them.',
});

type Projection = Promise<AgentInputProjection>;

export interface DeviceSessionQueue {
  assertRemoteInputControlBoundary(id: string, opts: unknown): Promise<unknown>;
  moveLocal(id: string, clientId: string, index: number, opts: unknown, check: () => void): Projection;
  projection(id: string): Pick<AgentInputProjection, 'queueInteractionLocks'>;
  sessionControls(request: { assertWritable(): void; boundary: unknown }): {
    cancelUsageLimitWait(id: string): Projection;
    updateContent(id: string, clientId: string, item: AgentInputQueuedMessage): Projection;
  };
}

export interface DeviceSessionControlPorts {
  queue: DeviceSessionQueue;
  goal: Pick<HostGoalRuntime, 'controls' | 'getStatus' | 'set'>;
}

export interface DeviceSessionCall {
  owner: HostIpcOwnerStamp;
  signal: AbortSignal;
  assertAllowed(): void;
}

type Handler = (ports: DeviceSessionControlPorts, args: readonly unknown[], call: DeviceSessionCall) => Promise<unknown>;

function queueCheck(ports: DeviceSessionControlPorts, call: DeviceSessionCall, id: string) {
  return () => {
    call.assertAllowed();
    if (ports.queue.projection(id).queueInteractionLocks.includes(SESSION_REWIND_INPUT_LOCK_ID))
      throwIpcError('SESSION_RUNNING', 'The task is going back to an earlier message');
  };
}

async function controls(ports: DeviceSessionControlPorts, call: DeviceSessionCall, id: string, boundary: unknown) {
  await ports.queue.assertRemoteInputControlBoundary(id, boundary);
  return ports.queue.sessionControls({ assertWritable: queueCheck(ports, call, id), boundary });
}

export const DEVICE_SESSION_CONTROLS = {
  'maker:input:update-content': {
    access: 'profile-writer',
    async run(ports, args, call) {
      const [id, clientId, item] = readInputQueueCall('maker:input:update-content', args) as [string, string, AgentInputQueuedMessage];
      return (await controls(ports, call, id, args[3])).updateContent(id, clientId, item);
    },
  },
  'maker:input:move': {
    access: 'write',
    async run(ports, [session, client, index, opts], call) {
      const move = readQueueMove(session, client, index);
      return ports.queue.moveLocal(move.sessionId, move.clientId, move.index, opts, queueCheck(ports, call, move.sessionId));
    },
  },
  'maker:input:cancel-usage-limit-wait': {
    access: 'profile-writer',
    async run(ports, args, call) {
      const [id] = readInputQueueCall('maker:input:cancel-usage-limit-wait', args) as [string];
      return (await controls(ports, call, id, args[1])).cancelUsageLimitWait(id);
    },
  },
  'maker:goal:set': {
    access: 'write',
    async run(ports, [value], call) {
      return startGoal(ports.goal, readSetGoalInput(value), call.owner, call.signal, call.assertAllowed);
    },
  },
  'maker:goal:get-status': {
    access: 'read',
    run: async (ports, [id], call) => ports.goal.getStatus(requireString(id, 'sessionId'), call.owner),
  },
  'maker:goal:clear': { access: 'write', run: async (ports, [id], call) => ports.goal.controls(call.owner, call.assertAllowed).clear(id) },
  'maker:goal:pause': { access: 'write', run: async (ports, [id], call) => ports.goal.controls(call.owner, call.assertAllowed).pause(id) },
  'maker:goal:resume': { access: 'write', run: async (ports, [id], call) => ports.goal.controls(call.owner, call.assertAllowed).resume(id) },
} as const satisfies Record<string, { access: 'read' | 'write' | 'profile-writer'; run: Handler }>;

export type DeviceSessionControlChannel = keyof typeof DEVICE_SESSION_CONTROLS;

export function isDeviceSessionControl(channel: string): channel is DeviceSessionControlChannel {
  return Object.hasOwn(DEVICE_SESSION_CONTROLS, channel);
}
