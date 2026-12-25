const TYPING_ACTIVITY_WINDOW_MS = 800;

let typingActivityUntil = 0;

export function markComposerTypingActivity(): void {
  typingActivityUntil = Date.now() + TYPING_ACTIVITY_WINDOW_MS;
}

export function isComposerTypingRecently(): boolean {
  return Date.now() < typingActivityUntil;
}

export function clearComposerTypingActivity(): void {
  typingActivityUntil = 0;
}

export function __resetComposerTypingActivityForTest(): void {
  typingActivityUntil = 0;
}
