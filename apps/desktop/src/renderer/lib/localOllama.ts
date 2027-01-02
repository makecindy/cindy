import type { LocalModelPullPhase, LocalRuntimeStatus } from '../../shared/localModelRuntime';

type Maker = Window['electronAPI']['maker'];

export async function connectLocalOllama(
  maker: Pick<Maker, 'localModelStatus' | 'localModelStart' | 'localModelEnsure'>,
): Promise<LocalRuntimeStatus> {
  let status = await maker.localModelStatus();
  if (status.kind === 'stopped' && status.appInstalled) status = await maker.localModelStart();
  if (status.kind === 'ready') await maker.localModelEnsure();
  return status;
}

export async function stopOllamaDownload(
  maker: Pick<Maker, 'localModelAbort' | 'localModelDiscardPaused'>,
  reason: 'pause' | 'cancel', name: string, phase: LocalModelPullPhase,
): Promise<void> {
  if (reason === 'cancel' && phase === 'paused') await maker.localModelDiscardPaused(name);
  else await maker.localModelAbort(reason, name);
}
