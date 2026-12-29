import { schedulePrTriggers } from './pr-trigger.js';
import type { CreateScheduleInput, Schedule, UpdateScheduleInput } from './types.js';

export type ResolveScheduleSessionWorkDir = (sessionId: string) => Promise<string | undefined>;

export type StabilizeScheduleHookCommand = (input: {
  command: string;
  workingDir?: string;
  decoupledPrWatch?: boolean;
}) => Promise<string>;

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasPrWatchTrigger(
  schedule: Pick<CreateScheduleInput, 'prTrigger' | 'preRunHook' | 'recurring' | 'manual' | 'webhookTrigger'>,
): boolean {
  return schedulePrTriggers({
    prTrigger: schedule.prTrigger ?? undefined,
    preRunHook: schedule.preRunHook ?? undefined,
    recurring: schedule.recurring,
    manual: schedule.manual ?? false,
    webhookTrigger: (schedule.webhookTrigger ?? undefined) as Schedule['webhookTrigger'],
  }).length > 0;
}

async function resolveEffectiveWorkingDir(
  targetSessionId: string | undefined,
  workingDir: string | undefined,
  resolveSessionWorkDir: ResolveScheduleSessionWorkDir,
): Promise<string | undefined> {
  if (targetSessionId?.trim()) {
    const sessionDir = await resolveSessionWorkDir(targetSessionId).catch(() => undefined);
    if (sessionDir?.trim()) return sessionDir;
  }
  return workingDir?.trim() || undefined;
}

export async function stabilizePreRunHookForCreate(
  input: CreateScheduleInput,
  deps: {
    resolveSessionWorkDir: ResolveScheduleSessionWorkDir;
    stabilizeCommand: StabilizeScheduleHookCommand;
  },
): Promise<CreateScheduleInput> {
  if (!input.preRunHook?.command?.trim()) return input;
  const workingDir = await resolveEffectiveWorkingDir(
    input.executionMode === 'script' ? undefined : input.targetSessionId,
    input.workingDir,
    deps.resolveSessionWorkDir,
  );
  const decoupledPrWatch = !input.workingDir?.trim() && hasPrWatchTrigger(input);
  const command = await deps.stabilizeCommand({
    command: input.preRunHook.command,
    workingDir,
    ...(decoupledPrWatch ? { decoupledPrWatch: true } : {}),
  });
  if (command === input.preRunHook.command) return input;
  return { ...input, preRunHook: { ...input.preRunHook, command } };
}

export async function stabilizePreRunHookForUpdate(
  existing: Schedule,
  patch: UpdateScheduleInput,
  deps: {
    resolveSessionWorkDir: ResolveScheduleSessionWorkDir;
    stabilizeCommand: StabilizeScheduleHookCommand;
  },
): Promise<UpdateScheduleInput> {
  const patchHasHook = hasOwn(patch, 'preRunHook');
  if (patchHasHook && patch.preRunHook == null) return patch;

  const nextHook = patchHasHook ? patch.preRunHook : existing.preRunHook;
  if (!nextHook?.command?.trim()) return patch;

  const nextTargetSessionId = hasOwn(patch, 'targetSessionId')
    ? patch.targetSessionId
    : existing.targetSessionId;
  const nextWorkingDir = hasOwn(patch, 'workingDir') ? patch.workingDir : existing.workingDir;
  const commandChanged = patchHasHook && nextHook.command !== existing.preRunHook?.command;
  const switchingToScript = existing.executionMode !== 'script' && patch.executionMode === 'script';
  const workingDir = commandChanged || switchingToScript
    ? await resolveEffectiveWorkingDir(
        (patch.executionMode ?? existing.executionMode) === 'script' ? undefined : nextTargetSessionId,
        nextWorkingDir,
        deps.resolveSessionWorkDir,
      )
    : await resolveEffectiveWorkingDir(
        existing.executionMode === 'script' ? undefined : existing.targetSessionId,
        existing.workingDir,
        deps.resolveSessionWorkDir,
      );
  const nextPrTrigger = hasOwn(patch, 'prTrigger') ? patch.prTrigger : existing.prTrigger;
  const nextRecurring = hasOwn(patch, 'recurring') ? patch.recurring ?? existing.recurring : existing.recurring;
  const nextManual = hasOwn(patch, 'manual') ? patch.manual : existing.manual;
  const nextWebhookTrigger = hasOwn(patch, 'webhookTrigger') ? patch.webhookTrigger : existing.webhookTrigger;
  const decoupledPrWatch = !nextWorkingDir?.trim() && hasPrWatchTrigger({
    prTrigger: nextPrTrigger ?? undefined,
    preRunHook: nextHook ?? undefined,
    recurring: nextRecurring,
    manual: nextManual,
    webhookTrigger: (nextWebhookTrigger ?? undefined) as Schedule['webhookTrigger'],
  });
  const command = await deps.stabilizeCommand({
    command: nextHook.command,
    workingDir,
    ...(decoupledPrWatch ? { decoupledPrWatch: true } : {}),
  });
  if (command === nextHook.command) return patch;
  return { ...patch, preRunHook: { ...nextHook, command } };
}
