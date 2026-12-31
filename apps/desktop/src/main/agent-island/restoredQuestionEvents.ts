let notifier: (sessionId: string) => void = () => {};
let acceptedInputSink: (sessionId: string) => void = () => {};

export function setRestoredQuestionsNotifier(next: (sessionId: string) => void): () => void {
  notifier = next;
  return () => { if (notifier === next) notifier = () => {}; };
}

export function notifyRestoredQuestionsChanged(sessionId: string): void {
  notifier(sessionId);
}

export function setRestoredQuestionAcceptedInputSink(next: (sessionId: string) => void): () => void {
  acceptedInputSink = next;
  return () => { if (acceptedInputSink === next) acceptedInputSink = () => {}; };
}

export function emitRestoredQuestionOwnerInputAccepted(sessionId: string): void {
  acceptedInputSink(sessionId);
}
