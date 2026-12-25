import { collectGeneratedFiles, type GeneratedFileRef } from '@/lib/generatedFiles';
import { createMessageProjectionCache } from './messageProjectionCache';

type Messages = Parameters<typeof collectGeneratedFiles>[0];
const project = createMessageProjectionCache<Messages[number], GeneratedFileRef[]>();

export function collectCachedGeneratedFiles(messages: Messages, workingDir: string) {
  if (messages.length === 0) return [];
  return project(messages[0], [workingDir, messages.length, ...messages], () =>
    collectGeneratedFiles(messages, workingDir),
  );
}
