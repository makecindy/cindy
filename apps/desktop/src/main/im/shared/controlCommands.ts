export function isStopCommand(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  return normalized === '!stop' || normalized === '！stop';
}

export function isCommandAuthorized(event: { speaker?: { isOwner: boolean } }): boolean {
  if (event.speaker === undefined) return true;
  return event.speaker.isOwner === true;
}
