type RecordedImportAction = () => void;

let recordingKey: string | null = null;
let recordingDepth = 0;
let replaying = false;
let storageEventDepth = 0;
let recorded: RecordedImportAction[] = [];

export function beginHostDefaultsImportRecording(key: string): void {
  if (recordingKey === key) return;
  recordingKey = key;
  recorded = [];
}

export function isHostDefaultsImportRecording(): boolean {
  return recordingKey !== null && !replaying;
}

export function isApplyingCrossWindowStorageEvent(): boolean {
  return storageEventDepth > 0;
}

export function runAsStorageEventSync(body: () => void): void {
  storageEventDepth += 1;
  try {
    body();
  } finally {
    storageEventDepth -= 1;
  }
}

export function recordHostDefaultsImportAction(action: RecordedImportAction): void {
  if (recordingKey === null || replaying || recordingDepth > 0) return;
  recorded.push(action);
}

export function runWithHostDefaultsImportRecord<T>(
  replay: RecordedImportAction,
  body: () => T,
  shouldRecord: (result: T) => boolean = () => true,
): T {
  if (recordingKey === null || replaying || recordingDepth > 0) return body();
  recordingDepth += 1;
  try {
    const result = body();
    if (shouldRecord(result)) recorded.push(replay);
    return result;
  } finally {
    recordingDepth -= 1;
  }
}

export function consumeHostDefaultsImportActions(key: string): RecordedImportAction[] {
  if (recordingKey !== key) return [];
  const actions = recorded;
  recordingKey = null;
  recorded = [];
  return actions;
}

export function cancelHostDefaultsImportRecording(key?: string): void {
  if (key !== undefined && recordingKey !== key) return;
  recordingKey = null;
  recorded = [];
}

export function runHostDefaultsImportReplay(actions: readonly RecordedImportAction[]): void {
  replaying = true;
  try {
    for (const action of actions) {
      action();
    }
  } finally {
    replaying = false;
  }
}
