let notifier: (sessionId: string) => void = () => {};

export function setRestoredQuestionsNotifier(next: (sessionId: string) => void): () => void {
  notifier = next;
  return () => { if (notifier === next) notifier = () => {}; };
}

export function notifyRestoredQuestionsChanged(sessionId: string): void {
  notifier(sessionId);
}
