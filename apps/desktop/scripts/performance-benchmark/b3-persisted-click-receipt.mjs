// Serialized into the owned renderer. Read only the new session created by this
// driver; never scan a profile or return message bodies across this boundary.
export async function readB3PersistedSnapshot({ attempt, sessionId, prompt, phase }) {
  const limit = 16;
  const startedAt = performance.now();
  const onRoute = () => location.hash === '#/cc-agent/' + sessionId;
  const routeBefore = onRoute();
  let timer;
  const receipt = { source: 'electronAPI.localDb.messages.list', attempt, sessionId, phase,
    limit, startedAt, routeBefore, returned: false, complete: false,
    rowCount: null, ownerMatches: false, candidateCount: 0, clientIds: [], exactNonceMatched: false };
  try {
    const rows = await Promise.race([
      window.electronAPI.localDb.messages.list(sessionId, { limit }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('read-timeout')), 5000); }),
    ]);
    receipt.returned = true;
    if (!Array.isArray(rows)) throw new Error('invalid-shape');
    receipt.rowCount = rows.length;
    receipt.complete = rows.length < limit;
    receipt.ownerMatches = rows.every(r => r?.sessionId === sessionId && typeof r.clientId === 'string' && r.clientId.length > 0)
      && new Set(rows.map(r => r.clientId)).size === rows.length;
    const matches = rows.filter(r => {
      if (r?.sessionId !== sessionId || r.role !== 'user') return false;
      const content = r.content;
      if (typeof content === 'string') return content === prompt;
      return content && typeof content === 'object' && !Array.isArray(content) && content.text === prompt
        && Object.keys(content).every(k => ['text', 'images', 'files', 'slashCommandRanges'].includes(k))
        && ['images', 'files', 'slashCommandRanges'].every(k => content[k] === undefined || (Array.isArray(content[k]) && content[k].length === 0));
    });
    receipt.candidateCount = matches.length;
    receipt.clientIds = matches.slice(0, 2).map(r => r.clientId);
    receipt.exactNonceMatched = matches.length === 1;
  } catch (error) {
    receipt.reason = ['read-timeout', 'invalid-shape'].includes(error?.message) ? error.message : 'read-failed';
  } finally {
    clearTimeout(timer);
    receipt.endedAt = performance.now();
    receipt.routeAfter = onRoute();
  }
  return receipt;
}

export function bindB3PersistedClick(domActivation, before, after) {
  return { ...domActivation, kind: 'driver-click-persisted-user-v1',
    observedAt: after.endedAt, clientIds: after.clientIds, candidateCount: after.candidateCount,
    exactNonceMatched: after.exactNonceMatched,
    baselineExcluded: before.returned === true && before.complete === true && before.rowCount === 0,
    persistence: { before, after } };
}

export function hasB3PersistenceProof(activation) {
  const { before, after } = activation.persistence ?? {};
  const valid = (s, phase) => s?.source === 'electronAPI.localDb.messages.list' && s.phase === phase
    && s.attempt === activation.attempt && s.sessionId === activation.sessionId
    && s.limit === 16 && s.returned === true && s.complete === true && s.ownerMatches === true
    && s.routeBefore === true && s.routeAfter === true && Number.isInteger(s.rowCount)
    && s.rowCount >= 0 && s.rowCount < s.limit
    && Number.isFinite(s.startedAt) && Number.isFinite(s.endedAt) && s.startedAt <= s.endedAt;
  return valid(before, 'before') && valid(after, 'after') && before.rowCount === 0
    && before.candidateCount === 0 && Array.isArray(before.clientIds) && before.clientIds.length === 0
    && after.rowCount > 0 && after.candidateCount === 1 && after.exactNonceMatched === true
    && Array.isArray(after.clientIds) && after.clientIds.length === 1
    && after.clientIds[0] === activation.clientIds?.[0]
    && before.endedAt <= activation.clickedAt && activation.clickedAt <= after.startedAt
    && after.endedAt === activation.observedAt;
}
