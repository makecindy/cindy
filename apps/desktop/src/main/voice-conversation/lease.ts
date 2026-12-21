let owner: string | null = null;
let sleeping = false;
export function hasVoiceConversationLease(): boolean {
  return owner !== null;
}
export function isVoiceConversationSleeping(): boolean {
  return owner !== null && sleeping;
}
export function setVoiceConversationSleeping(callId: string, value: boolean): void {
  if (owner === callId) sleeping = value;
}
export function acquireVoiceConversationLease(callId: string): boolean {
  if (owner !== null) return false;
  owner = callId;
  sleeping = false;
  return true;
}
export function releaseVoiceConversationLease(callId: string): void {
  if (owner === callId) {
    owner = null;
    sleeping = false;
  }
}
