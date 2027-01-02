import type { RepositoryTrustReply } from '../../shared/repositoryTrust';

interface RepositoryTrustPrompt {
  confirm: (repository: string) => Promise<boolean>;
  reportFailure: () => void;
}

const MAX_PROMPTS = 3;
let activePrompt: RepositoryTrustPrompt | null = null;
const trustedListeners = new Set<() => void>();
let trustGeneration = 0;

export function installRepositoryTrustPrompt(prompt: RepositoryTrustPrompt): () => void {
  activePrompt = prompt;
  return () => {
    if (activePrompt === prompt) activePrompt = null;
  };
}

export function onRepositoryTrusted(listener: () => void): () => void {
  trustedListeners.add(listener);
  return () => {
    trustedListeners.delete(listener);
  };
}

export function repositoryTrustGeneration(): number {
  return trustGeneration;
}

type ResolveRepositoryTrust = NonNullable<typeof window.electronAPI.worktreeRepositoryTrust>;

async function promptForTrust(resolve: ResolveRepositoryTrust, cwd: string, beforePrompt?: () => void): Promise<void> {
  let reply: RepositoryTrustReply;
  try {
    reply = await resolve({ cwd });
  } catch {
    return;
  }
  if (reply?.status === 'confirm') beforePrompt?.();
  for (let prompts = 0; reply?.status === 'confirm' && prompts < MAX_PROMPTS; prompts += 1) {
    if (!(await activePrompt?.confirm(reply.repository))) return;
    try {
      reply = await resolve({ cwd, confirmedRepository: reply.repository });
    } catch {
      activePrompt?.reportFailure();
      return;
    }
  }
  if (reply?.status !== 'trusted') return;
  trustGeneration += 1;
  for (const listener of [...trustedListeners]) listener();
}

export function askRepositoryTrust(cwd: string, beforePrompt?: () => void): Promise<void> | undefined {
  const resolve = window.electronAPI?.worktreeRepositoryTrust;
  return resolve && activePrompt ? promptForTrust(resolve, cwd, beforePrompt) : undefined;
}
