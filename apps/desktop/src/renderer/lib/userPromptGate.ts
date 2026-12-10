type Gate = { isReady(): boolean; ready(): Promise<void> };
let gate: Gate = { isReady: () => true, ready: async () => {} };
export function installUserPromptGate(next: Gate): void { gate = next; }
export function isUserPromptReady(): boolean { return gate.isReady(); }
export function ensureUserPromptReady(): Promise<void> { return gate.ready(); }
