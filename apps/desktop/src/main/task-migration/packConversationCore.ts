import type { SessionShareExportOutcome } from '../session-share/sessionShareExportCore.js';
import type { MoveLoad } from './moveLoadCore.js';
import { packingMayRecover } from './moveRetryCore.js';
import { transferredFidelity } from './moveRouteCore.js';
import type { SourceSession } from './sourceInspectionCore.js';

type Exported = Extract<SessionShareExportOutcome, { status: 'ok' }>;
type Oversize = Extract<SessionShareExportOutcome, { status: 'oversize' }>;

export interface ConversationScope {
  textOnly: ReadonlySet<string>;
  noImages: boolean;
}

export async function packConversation(
  input: {
    members: readonly SourceSession[];
    load: Pick<MoveLoad, 'textOnly' | 'noImages' | 'leaveChanging'>;
    partial: boolean;
    maxTranscripts: number;
  },
  ports: {
    export(scope: ConversationScope): Promise<SessionShareExportOutcome>;
    oversize(result: Oversize): Error;
    assertCurrent(): void;
    packingLess(step: string, error?: unknown): void;
  },
): Promise<{ result: Exported; textOnly: ReadonlySet<string>; images: number }> {
  const { members, load, partial } = input;
  const withTranscript = members
    .filter((member) => member.agentKind !== 'acp' && !member.agentDeviceId)
    .map((member) => member.id);
  const textOnly = new Set(partial && load.textOnly ? withTranscript : []);
  let noImages = partial && load.noImages === true;
  const shorten = (ids: readonly string[], step: string, error?: unknown): boolean => {
    const more = partial ? ids.filter((id) => !textOnly.has(id)) : [];
    if (!more.length) return false;
    for (const id of more) textOnly.add(id);
    ports.packingLess(step, error);
    return true;
  };
  for (;;) {
    let result: SessionShareExportOutcome;
    try {
      result = await ports.export({ textOnly, noImages });
    } catch (error) {
      ports.assertCurrent();
      if ((!load.leaveChanging && packingMayRecover(error)) || !shorten(withTranscript, 'history', error))
        throw error;
      continue;
    }
    ports.assertCurrent();
    if (result.status === 'oversize') {
      const images = partial && !noImages && result.mediaBytes > 0;
      if (images && result.totalBytes - result.mediaBytes <= result.limitBytes) {
        noImages = true;
        ports.packingLess('images');
        continue;
      }
      if (shorten(withTranscript, 'history size')) continue;
      if (!images) throw ports.oversize(result);
      noImages = true;
      ports.packingLess('images');
      continue;
    }
    if (shorten(result.membersWithoutTranscript ?? [], 'missing history')) continue;
    if ((result.externalTranscripts?.length ?? 0) > input.maxTranscripts) {
      if (shorten(withTranscript, 'history parts')) continue;
      throw new Error('MIGRATION_NO_MEMORY');
    }
    const sent = members.map((member) => ({
      ...member,
      ...(textOnly.has(member.id) ? { textOnly: true as const } : {}),
    }));
    if (
      result.fidelity !== transferredFidelity(sent) ||
      result.missingTranscripts?.length ||
      (result.mediaDropped && !partial)
    ) {
      if (shorten(withTranscript, 'incomplete history')) continue;
      throw new Error('MIGRATION_INCOMPLETE_CONTEXT');
    }
    return { result, textOnly, images: result.mediaDropped };
  }
}
