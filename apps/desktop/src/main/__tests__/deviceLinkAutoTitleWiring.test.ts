import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const registerSource = readFileSync(
  resolve(__dirname, '..', 'maker-ipc', 'register.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const sessionsSource = readFileSync(
  resolve(__dirname, '..', 'localDb', 'ipc', 'sessions.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const sessionRecordsCoreSource = readFileSync(
  resolve(__dirname, '..', 'localDb', 'ipc', 'sessionRecordsExecutionCore.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

function handlerBody(channel: string, nextChannel: string): string {
  const start = registerSource.search(
    new RegExp(`ipcMain\\.handle\\(\\s*MAKER_INVOKE\\.${channel}`),
  );
  const nextPattern = new RegExp(`ipcMain\\.handle\\(\\s*MAKER_INVOKE\\.${nextChannel}`);
  const nextMatch = nextPattern.exec(registerSource.slice(start + 1));
  const end = nextMatch ? start + 1 + nextMatch.index : -1;
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return registerSource.slice(start, end);
}

describe('device-link auto-title wiring', () => {
  it('入队与插话两条路径都调用起名准备', () => {
    expect(handlerBody('INPUT_ENQUEUE', 'INPUT_COMPACT')).toMatch(
      /await prepareDeviceLinkAutoTitle\(\s*sid\s*,\s*queued\s*\)/,
    );
    expect(handlerBody('INPUT_STEER', 'INPUT_STOP')).toMatch(
      /await prepareDeviceLinkAutoTitle\(\s*sid\s*,\s*queued\s*\)/,
    );
  });

  it('入队:调度发生在 coordinator 接受之后', () => {
    const body = handlerBody('INPUT_ENQUEUE', 'INPUT_COMPACT');
    const acceptAt = body.indexOf('inputCoordinator.enqueue');
    const commitAt = body.indexOf('commitAutoTitle()');
    expect(acceptAt).toBeGreaterThan(-1);
    expect(commitAt).toBeGreaterThan(acceptAt);
  });

  it('插话:等 steer 落定且受理了才调度', () => {
    const body = handlerBody('INPUT_STEER', 'INPUT_STOP');
    expect(body).toMatch(/const runSteer = \(\) => inputCoordinator\.steer\(/);
    expect(body).toMatch(/if \(accepted\)\s*\{[\s\S]*?commitAutoTitle\(\);/);
    const acceptAt = body.indexOf('inputCoordinator.steer(');
    expect(body.indexOf('commitAutoTitle()')).toBeGreaterThan(acceptAt);
  });

  it('每个异步阶段都受 clear generation 与终态 session 行双重保护', () => {
    for (const [channel, nextChannel, acceptToken, generationGuardToken] of [
      [
        'INPUT_ENQUEUE',
        'INPUT_COMPACT',
        'inputCoordinator.enqueue',
        'assertCurrentInputGeneration();',
      ],
      [
        'INPUT_STEER',
        'INPUT_STOP',
        'inputCoordinator.steer(',
        'assertCurrentInputGeneration();',
      ],
    ] as const) {
      const body = handlerBody(channel, nextChannel);
      const deviceLinkAt = body.indexOf('const deviceLinkInvoke = isDeviceLinkInvoke();');
      const sessionRowMatches = [...body.matchAll(/await getInputSessionRow\(sid\)/g)].map(
        (match) => match.index ?? -1,
      );
      const earlySessionGuardAt = sessionRowMatches[0] ?? -1;
      const generationAt = body.indexOf(
        'const inputGeneration = inputCoordinator.getGeneration(sid);',
      );
      const stages = [
        /(?:await\s+)?inputCoordinator\.ensureQueueRestored\(sid\)/,
        /await materializeQueuedOssAttachmentsDeferred/,
        /await hydrateQueuedAgentReferences/,
        /await prepareDeviceLinkAutoTitle\(sid, queued\)/,
      ];
      const acceptAt = body.indexOf(acceptToken);

      expect(deviceLinkAt).toBeGreaterThan(-1);
      expect(generationAt).toBeGreaterThan(deviceLinkAt);
      expect(earlySessionGuardAt).toBeGreaterThan(deviceLinkAt);
      expect(earlySessionGuardAt).toBeGreaterThan(generationAt);
      const earlyGenerationGuardAt = body.indexOf(generationGuardToken, earlySessionGuardAt);
      expect(earlyGenerationGuardAt).toBeGreaterThan(earlySessionGuardAt);
      let cursor = earlyGenerationGuardAt;
      let finalGuardAt = -1;
      for (const stage of stages) {
        const stageMatch = stage.exec(body.slice(cursor));
        const awaitAt = stageMatch?.index === undefined ? -1 : cursor + stageMatch.index;
        const guardAt = body.indexOf(generationGuardToken, awaitAt);
        expect(awaitAt, `missing ${stage}`).toBeGreaterThan(cursor);
        expect(guardAt, `missing generation guard after ${stage}`).toBeGreaterThan(awaitAt);
        cursor = guardAt;
        finalGuardAt = guardAt;
      }
      const finalSessionGuardAt = sessionRowMatches.find((index) => index > cursor) ?? -1;
      expect(finalSessionGuardAt).toBeGreaterThan(cursor);
      finalGuardAt = body.indexOf(generationGuardToken, finalSessionGuardAt);
      expect(finalGuardAt).toBeGreaterThan(finalSessionGuardAt);
      expect(acceptAt).toBeGreaterThan(finalGuardAt);
      expect(sessionRowMatches.length).toBeGreaterThanOrEqual(2);

      if (channel === 'INPUT_ENQUEUE' || channel === 'INPUT_STEER') {
        expect(body).toContain('REMOTE_OPTIMISTIC_INPUT_SUPERSEDED');
        expect(body).not.toContain(
          'if (!isCurrentInputGeneration()) return inputCoordinator.getProjection(sid);',
        );
      }

      if (channel === 'INPUT_STEER') {
        expect(body).toContain(
          'allowMissingTrustedContexts: deviceLinkInvoke && steerOpts?.removeFromQueue === true',
        );
        const steerAt = body.indexOf('inputCoordinator.steer(', finalGuardAt);
        const postSteerGuard = body.indexOf('assertCurrentInputGeneration();', steerAt);
        const commitAt = body.indexOf('commitAutoTitle();', postSteerGuard);
        expect(steerAt).toBeGreaterThan(finalGuardAt);
        expect(postSteerGuard).toBeGreaterThan(steerAt);
        expect(commitAt).toBeGreaterThan(postSteerGuard);
        expect(body.slice(postSteerGuard, commitAt)).toMatch(/if \(accepted\)\s*\{/);
      }
    }
    expect(registerSource).toContain("if (!row || row.status === 'deleted')");
    expect(registerSource).not.toContain("currentSessionRow.status === 'archived'");
  });

  it('排队编辑的异步物化不会跨 clear 边界提交旧内容', () => {
    const body = handlerBody('INPUT_UPDATE_CONTENT', 'INPUT_MOVE');
    expect(body).toContain('const remote = isDeviceLinkInvoke();');
    expect(body).toContain('if (parsed.clientId !== cid)');

    const generationAt = body.indexOf(
      'const inputGeneration = inputCoordinator.getGeneration(sid);',
    );
    const sessionRowMatches = [...body.matchAll(/await getInputSessionRow\(sid\)/g)].map(
      (match) => match.index ?? -1,
    );
    const earlySessionGuardAt = sessionRowMatches[0] ?? -1;
    const earlyGenerationGuardAt = body.indexOf(
      'if (!isCurrentInputGeneration())',
      earlySessionGuardAt,
    );
    const materializeAt = body.indexOf('await materializeQueuedOssAttachmentsDeferred');
    const materializeGuardAt = body.indexOf('assertCurrentInputGeneration();', materializeAt);
    const hydrateAt = body.indexOf('await hydrateQueuedAgentReferences', materializeAt);
    const hydrateGuardAt = body.indexOf('assertCurrentInputGeneration();', hydrateAt);
    const finalSessionGuardAt = sessionRowMatches.find((index) => index > hydrateAt) ?? -1;
    const finalGenerationGuardAt = body.indexOf(
      'assertCurrentInputGeneration();',
      finalSessionGuardAt,
    );
    const updateAt = body.indexOf('inputCoordinator.updateContent', finalSessionGuardAt);

    expect(generationAt).toBeGreaterThan(-1);
    expect(earlySessionGuardAt).toBeGreaterThan(generationAt);
    expect(earlyGenerationGuardAt).toBeGreaterThan(earlySessionGuardAt);
    expect(materializeAt).toBeGreaterThan(earlyGenerationGuardAt);
    expect(materializeGuardAt).toBeGreaterThan(materializeAt);
    expect(hydrateAt).toBeGreaterThan(materializeGuardAt);
    expect(hydrateGuardAt).toBeGreaterThan(hydrateAt);
    expect(finalSessionGuardAt).toBeGreaterThan(hydrateGuardAt);
    expect(finalGenerationGuardAt).toBeGreaterThan(finalSessionGuardAt);
    expect(updateAt).toBeGreaterThan(finalGenerationGuardAt);
    expect(body).toContain('queued.clientId must match clientId');
    expect(body).toContain('await materialized.cleanupBeforeAcceptance?.()');
  });

  it('本机插话与排队编辑物化附件时透传 reportMissingSource，远控保持 peerDeviceId', () => {
    const steerBody = handlerBody('INPUT_STEER', 'INPUT_STOP');
    expect(steerBody).toMatch(
      /await materializeQueuedOssAttachmentsDeferred\(\s*sid,\s*parsed,\s*deviceLinkInvoke\s*\?\s*\{\s*peerDeviceId:\s*getDeviceLinkInvokeContext\(\)\?\.controllerDeviceId\s*\}\s*:\s*\{\s*reportMissingSource:\s*true\s*\},?\s*\)/,
    );
    const updateBody = handlerBody('INPUT_UPDATE_CONTENT', 'INPUT_MOVE');
    expect(updateBody).toMatch(
      /await materializeQueuedOssAttachmentsDeferred\(\s*sid,\s*parsed,\s*remote\s*\?\s*\{\s*peerDeviceId:\s*attachmentPeer\(uploaders,\s*getDeviceLinkInvokeContext\(\)\?\.controllerDeviceId\)\s*\}\s*:\s*\{\s*peerDeviceId:\s*attachmentPeer\(uploaders,\s*undefined\),\s*reportMissingSource:\s*true\s*\},?\s*\)/,
    );
  });

  it('只对远控调用生效:本机 renderer 走 maker:auto-title,不在这里重复起名', () => {
    const start = registerSource.indexOf('const prepareDeviceLinkAutoTitle =');
    expect(start).toBeGreaterThan(-1);
    const body = registerSource.slice(start, registerSource.indexOf('\n  };', start));
    expect(body).toMatch(/if \(!isDeviceLinkInvoke\(\)\) return noop;/);
    expect(body).toMatch(/createAsyncAutoTitleCommitter\(/);
    expect(body).toMatch(/isSessionAutoTitleEligible\(sid\)/);
  });
});

describe('user rename notification ordering', () => {
  it('三条改名出口都在写库**之前**记号', () => {
    for (const [source, note, write] of [
      [
        sessionsSource,
        "if (typeof p.title === 'string') noteUserTitleWritten(sid, titleOwner);",
        'await withStatusWriteLock(',
      ],
      [
        sessionRecordsCoreSource,
        'if (patch.title !== undefined) effects.titleWritten(sessionId);',
        'withStatusWriteLock(db, sessionId, patch.status, async () => {',
      ],
      [
        sessionsSource,
        'for (const change of changes) noteUserTitleWritten(change.sessionId, titleOwner);',
        "dbClient.tx('sessions.renameTitles'",
      ],
    ] as const) {
      const noteAt = source.indexOf(note);
      expect(noteAt).toBeGreaterThan(-1);
      const writeAt = source.indexOf(write, noteAt);
      expect(writeAt).toBeGreaterThan(noteAt);
    }
    const patcherStart = sessionsSource.indexOf('export const patchSessionMetaInDb = createSessionPatcher');
    expect(patcherStart).toBeGreaterThan(-1);
    const patcherEnd = sessionsSource.indexOf('\n});', patcherStart);
    expect(patcherEnd).toBeGreaterThan(patcherStart);
    expect(sessionsSource.slice(patcherStart, patcherEnd)).toContain(
      'titleWritten: id => noteUserTitleWritten(id, readCurrentDbClientSnapshot()),',
    );
    expect(sessionsSource).toMatch(new RegExp([
      String.raw`if \(!preSend\) markTitles\(\);`,
      String.raw`const applied = await \(preSend\s*\? dbClient\.tx\(`,
      String.raw`'sessions\.renameTitles', \{ changes \}, undefined, \(\) => \{`,
      String.raw`preSend\(\);\s*assertTitleOwner\(\);\s*markTitles\(\);\s*\}\)`,
      String.raw`: dbClient\.tx\('sessions\.renameTitles', \{ changes \}\)\)`,
    ].join(String.raw`\s*`)));
  });

  it('自动起名自己的写入不发改名记号(否则一起名就自我禁用)', () => {
    const start = sessionsSource.indexOf('export async function persistSessionTitleIfStillDraft');
    const end = sessionsSource.indexOf('export async function clearSessionContextInDb', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(sessionsSource.slice(start, end)).not.toContain('noteUserTitleWritten');
  });
});
