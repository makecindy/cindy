let read = () => '';
export function setProfileHandoverEpoch(epoch: () => string): void { read = epoch; }
export const profileHandoverEpoch = (): string => read();
