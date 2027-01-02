import type { AgentPowerNotice, AgentPowerNoticeApi } from '../../shared/agentPowerNotice';

export const POWER_SAVING_ATTR = 'data-power-saving';

export function isPowerSavingMotion(): boolean {
  return document.documentElement.hasAttribute(POWER_SAVING_ATTR);
}

export function installPowerSavingMotion(api: AgentPowerNoticeApi | undefined): () => void {
  if (!api) return () => {};
  let superseded = false;
  const apply = (notice: AgentPowerNotice | null) => {
    if (notice) document.documentElement.setAttribute(POWER_SAVING_ATTR, 'true');
    else document.documentElement.removeAttribute(POWER_SAVING_ATTR);
  };
  const stop = api.onChanged((notice) => {
    superseded = true;
    apply(notice);
  });
  api.read().then((notice) => { if (!superseded) apply(notice); }, () => {});
  return () => {
    superseded = true;
    stop();
    apply(null);
  };
}
