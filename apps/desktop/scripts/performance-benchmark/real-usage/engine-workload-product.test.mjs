import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assessWorkloadRecovery, assessWorkloadAction } from './workload-evidence.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchEngineTurn,
  engineObservationRefs,
  engineIdentityEvidence,
  nativeRecoveryEvidence,
  matchEngineProductTurn,
  productTerminalBaseline,
  sameProductRecoveryOwner,
  readEngineWindow,
  readEngineQueueCapture,
  waitForEngineProductTurn,
  retainProductCleanupOwner,
} from './engine-workload-evidence.mjs';
import {
  projectEngineQueueCapture,
  engineQueueCaptureDescriptor,
} from './engine-workload-queue.mjs';
import {
  projectEngineStreamCapture,
  engineStreamCaptureDescriptor,
  waitForEngineStreamReceipts,
} from './engine-workload-stream.mjs';
import {
  createProductOwner,
  observeProductOwner,
  selectProductRoute,
  projectStepProof,
} from './engine-workload-product.mjs';

// build07 hang cancellation reached a real SDK terminal after the old180ms read
// budget; a failed join then erased the proven main identity used only for cleanup.
test('SDK terminal deadline keeps exact owner matching and preserves cleanup-only prior proof', async () => {
  const terminal = {
    schemaVersion: 'collection-v1',
    runId: 'run',
    processRole: 'main',
    processInstanceId: 'main',
    operationId: 'runtime:11',
    attemptId: 'runtime:11:send',
    eventName: 'turn.product-terminal',
    attributes: {
      ownerSessionId: 'owner',
      sessionInstanceId: 'runtime',
      turnGeneration: 11,
      eventType: 'done',
      operationWindowId: 'pair',
    },
  };
  const query = { runId: 'run', ownerSessionId: 'owner', windowId: 'pair', baseline: [] };
  let clock = 0;
  const timing = {
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  };
  const delayed = await waitForEngineProductTurn(
    async () => (clock >= 1100 ? [terminal] : []),
    query,
    timing,
  );
  assert.equal(delayed.receipt.status, 'complete');
  assert.equal(delayed.receipt.elapsedMs, 1100);
  assert.equal(delayed.joined.identity.operationId, terminal.operationId);
  const ref = { uri: 'sdk.json', runId: 'run', sha256: 'a'.repeat(64) };
  const proof = retainProductCleanupOwner(null, delayed.joined, query, ref);
  assert.equal(proof.identity.processInstanceId, 'main');
  assert.equal(proof.evidenceRef.locator.pointer, '/events/0');
  for (const rows of [
    [],
    [{ ...terminal, attributes: { ...terminal.attributes, ownerSessionId: 'other' } }],
    [{ ...terminal, attributes: { ...terminal.attributes, turnGeneration: undefined } }],
    [
      terminal,
      {
        ...terminal,
        operationId: 'runtime:12',
        attemptId: 'runtime:12:send',
        attributes: { ...terminal.attributes, turnGeneration: 12 },
      },
    ],
  ]) {
    clock = 0;
    const result = await waitForEngineProductTurn(async () => rows, query, timing);
    assert.equal(result.receipt.status, 'timeout');
    assert.equal(result.receipt.elapsedMs, 3000);
    assert.equal(
      result.joined.identity.operationId,
      null,
      'never borrow previous generation as current identity',
    );
    assert.equal(retainProductCleanupOwner(proof, result.joined, query, ref), proof);
  }
  clock = 0;
  const old = await waitForEngineProductTurn(
    async () => [terminal],
    { ...query, baseline: productTerminalBaseline([terminal], 'run') },
    timing,
  );
  assert.equal(old.joined.identity.operationId, null);
  assert.equal(
    retainProductCleanupOwner(proof, old.joined, { ...query, ownerSessionId: 'other' }, ref),
    null,
  );
  const restarted = matchEngineProductTurn(
    [{ ...terminal, processInstanceId: 'restarted-main' }],
    query,
  );
  assert.equal(
    retainProductCleanupOwner(proof, restarted, query, ref),
    null,
    'prior process proof does not cross app generation',
  );
});

// Normal1000ms renderer tail exceeded old180ms retry window. Production poller,
// injected monotonic clock only; no real sleeps, client, model or filesystem load.
test('stream receipt deadline covers delayed tails and preserves timeout and cancellation', async () => {
  let clock = 0;
  const timing = {
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  };
  const ready = { links: [{ terminal: 1 }], status: 'collected' },
    missing = { links: [], status: 'missing' };
  const delayed = await waitForEngineStreamReceipts(
    async () => [ready, clock >= 1200 ? ready : missing],
    {},
    timing,
  );
  assert.equal(delayed.receipt.status, 'complete');
  assert.equal(delayed.receipt.elapsedMs, 1200);
  clock = 0;
  const timedOut = await waitForEngineStreamReceipts(
    async () => {
      clock += 50;
      return [ready, missing];
    },
    {},
    timing,
  );
  assert.equal(timedOut.receipt.status, 'timeout');
  assert.equal(timedOut.receipt.elapsedMs, 3000);
  assert.equal(timedOut.projections[1], missing);
  assert(timedOut.receipt.polls < 31, 'read time counts against deadline');
  const controller = new AbortController(),
    reason = new Error('fixture cancellation');
  let reads = 0;
  await assert.rejects(
    waitForEngineStreamReceipts(
      async () => {
        reads++;
        return [ready, missing];
      },
      { signal: controller.signal },
      {
        now: () => 0,
        wait: async () => {
          controller.abort(reason);
        },
      },
    ),
    (error) => error === reason,
  );
  assert.equal(reads, 1);
  await assert.rejects(
    waitForEngineStreamReceipts(
      async () => {
        reads++;
        return [ready];
      },
      { signal: controller.signal },
    ),
    (error) => error === reason,
  );
  assert.equal(reads, 1, 'pre-cancelled poll never reads');
});

// Renderer stream identity is not an engine attempt. Minimal new bound-message
// fixture proves producer projection and missing/wrong bridge rejection.
test('stream projection requires exact engine message bridge and keeps renderer identities', async () => {
  const identity = {
    runId: 'run',
    operationId: 'op',
    attemptId: 'send',
    processInstanceId: 'main',
  };
  const common = {
    schemaVersion: 'collection-v1',
    runId: 'run',
    buildId: 'build',
    scenarioId: 'scene',
    source: 'desktop',
    capability: 'D11',
    quality: { status: 'collected', tier: 'fixture' },
    sequence: 1,
    measurements: [],
    wallClockAnchor: { unixMs: 1, monotonicMs: 0, uncertaintyMs: null },
  };
  const attrs = { operationWindowId: 'pair', captureWindowId: 'pair', sequenceScope: 'producer' };
  const anchor = {
    ...common,
    ...identity,
    eventName: 'turn.product-terminal',
    source: 'session.terminal',
    capability: 'D07',
    processRole: 'main',
    clockDomain: 'monotonic:main',
    monotonicMs: 100,
    attributes: {
      ...attrs,
      producerId: 'engine:main',
      ownerSessionId: 'owner',
      sessionInstanceId: 'runtime',
      turnGeneration: 2,
      eventType: 'done',
    },
  };
  const hashes = {
    sessionFingerprint: 'a'.repeat(64),
    messageFingerprint: 'b'.repeat(64),
    fingerprintDomain: 'main',
  };
  const bridge = {
    ...anchor,
    eventName: 'stream.owner-binding',
    source: 'desktop',
    capability: 'D11',
    monotonicMs: 90,
    attributes: {
      ...attrs,
      ...hashes,
      producerId: 'desktop-main:main',
      bindingStatus: 'bound',
      missingReason: null,
      sessionInstanceId: 'runtime',
      turnGeneration: 2,
      turnAttemptToken: null,
    },
  };
  const recv = {
    ...common,
    eventName: 'stream.recv',
    processRole: 'renderer',
    processInstanceId: 'renderer:1:1000000000000',
    clockDomain: 'renderer:1:1000000000000',
    operationId: 'stream:1000000000000:1',
    monotonicMs: 1,
    attributes: { ...attrs, ...hashes, producerId: 'renderer:1:1000000000000', terminal: false },
  };
  const terminal = {
    ...recv,
    eventName: 'stream.terminal',
    monotonicMs: 2,
    attributes: { ...recv.attributes, terminal: true },
  };
  const options = {
    identity,
    ownerSessionId: 'owner',
    buildId: 'build',
    captureWindowId: 'pair',
    scenarioId: 'scene',
  };
  const rows = [anchor, bridge, recv, terminal],
    snapshot = JSON.stringify(rows);
  const projected = projectEngineStreamCapture(rows, options);
  assert.equal(projected.status, 'collected');
  const descriptor = engineStreamCaptureDescriptor(projected, {
    uri: 'stream.json',
    runId: 'run',
    sha256: 'c'.repeat(64),
  });
  assert.equal(descriptor.evidenceRefs[0].operationId, terminal.operationId);
  assert.equal(descriptor.evidenceRefs[0].attemptId, null);
  assert.equal(projected.events[projected.links[0].bridge], bridge);
  assert.equal(JSON.stringify(rows), snapshot);
  assert.equal(projectEngineStreamCapture([anchor, recv, terminal], options).status, 'missing');
  for (const changed of [
    { bindingStatus: 'unknown' },
    { messageFingerprint: 'd'.repeat(64) },
    { sessionFingerprint: 'd'.repeat(64) },
    { fingerprintDomain: 'other' },
    { turnGeneration: 1 },
    { sessionInstanceId: 'other' },
  ])
    assert.equal(
      projectEngineStreamCapture(
        [anchor, { ...bridge, attributes: { ...bridge.attributes, ...changed } }, recv, terminal],
        options,
      ).status,
      'missing',
    );
  for (const changed of [
    { operationId: 'wrong' },
    { clockDomain: 'wrong' },
    { attributes: { ...terminal.attributes, captureWindowId: 'other' } },
    { attributes: { ...terminal.attributes, messageFingerprint: null } },
    { monotonicMs: 0 },
  ])
    assert.equal(
      projectEngineStreamCapture([anchor, bridge, recv, { ...terminal, ...changed }], options)
        .status,
      'missing',
    );
  assert.equal(
    projectEngineStreamCapture(rows, { ...options, ownerSessionId: 'wrong' }).status,
    'missing',
  );
  const anotherRecv = { ...recv, operationId: 'stream:1000000000000:2' };
  const anotherTerminal = { ...terminal, operationId: anotherRecv.operationId };
  assert.equal(
    projectEngineStreamCapture([...rows, anotherRecv, anotherTerminal], options).links.length,
    2,
  );
  const base = await realpath(tmpdir()),
    root = await mkdtemp(path.join(base, 'cindy-stream-bridge-'));
  try {
    const expectedSdk = [
      {
        pointId: 'desktop-stream.terminal',
        fields: ['terminal', 'sessionFingerprint', 'messageFingerprint', 'fingerprintDomain'],
        roles: ['renderer'],
        clockPrefixes: ['renderer:'],
        associationScope: 'engine-message-stream',
      },
    ];
    const associationContext = {
      buildId: 'build',
      authorizedWindows: [
        {
          identity: { runId: 'run', buildId: 'build', scenarioId: 'scene' },
          captureWindowId: 'pair',
          status: 'frozen',
          eventScopes: [{ scenarioId: 'scene', operationWindowId: 'pair' }],
        },
      ],
    };
    for (const variation of [
      'valid',
      'owner',
      'capture',
      'bridge-message',
      'no-bridge',
      'renderer-clock',
    ]) {
      const document = structuredClone(projected),
        link = document.links[0];
      if (variation === 'bridge-message')
        document.events[link.bridge].attributes.messageFingerprint = 'e'.repeat(64);
      if (variation === 'no-bridge')
        document.events[link.bridge].attributes.bindingStatus = 'unknown';
      if (variation === 'renderer-clock')
        document.events[link.terminal].clockDomain = 'renderer:2:1000000000000';
      const bytes = Buffer.from(JSON.stringify(document)),
        uri = variation + '.json';
      await writeFile(path.join(root, uri), bytes);
      const d = engineStreamCaptureDescriptor(document, {
        uri,
        runId: 'run',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      if (variation === 'owner') d.association.ownerSessionId = 'wrong';
      if (variation === 'capture') d.association.captureWindowId = 'wrong';
      const assessed = await assessWorkloadAction({
        root,
        runId: 'run',
        associationContext,
        journey: { defaultStep: { terminalRequired: false, activityRequired: false }, expectedSdk },
        action: {
          kind: 'fixture',
          identity,
          productOutcome: 'success',
          activityCount: 0,
          triggerObserved: false,
          identityEvidence: engineIdentityEvidence(
            document.events,
            { uri, runId: 'run', sha256: createHash('sha256').update(bytes).digest('hex') },
            identity,
          ),
          observations: [d],
          tier: 'fixture',
        },
      });
      assert.equal(
        assessed.analyzability.gaps.some((g) => g.kind === 'sdk-owner-or-window-mismatch'),
        variation !== 'valid',
        JSON.stringify(assessed.analyzability),
      );
      if (variation === 'valid') assert.equal(assessed.collection[0].status, 'collected');
    }
  } finally {
    assert.equal(path.dirname(await realpath(root)), base);
    await rm(root, { recursive: true });
  }
});

// six01 queues have no turn IDs; runtime queues keep birth-window ownership.
// Unit fixture drives the production reader/projection; no client/model load.
test('queue capture projection preserves birth scope and rejects wrong owner, clock and capture', async () => {
  const identity = {
    runId: 'run',
    operationId: 'op',
    attemptId: 'send',
    processInstanceId: 'main',
  };
  const common = {
    ...identity,
    schemaVersion: 'collection-v1',
    buildId: 'build',
    scenarioId: 'scene',
    processRole: 'main',
    clockDomain: 'monotonic:main',
    source: 'fixture',
    sequence: 1,
    wallClockAnchor: { unixMs: 1, monotonicMs: 0, uncertaintyMs: null },
    quality: { status: 'collected', tier: 'fixture' },
    measurements: [],
    attributes: {
      producerId: 'engine:main',
      operationWindowId: 'pair',
      captureWindowId: 'pair',
      ownerSessionId: 'owner',
      sessionInstanceId: 'runtime',
      turnGeneration: 1,
      sequenceScope: 'producer',
    },
  };
  const prepare = {
    ...common,
    eventName: 'turn.prepare',
    capability: 'D12',
    monotonicMs: 10,
    attributes: { ...common.attributes, stage: 'input_acceptance', outcome: 'start' },
  };
  const terminal = {
    ...common,
    eventName: 'turn.product-terminal',
    capability: 'D07',
    monotonicMs: 20,
    attributes: { ...common.attributes, eventType: 'done' },
  };
  const queue = {
    ...common,
    scenarioId: 'setup-scene',
    operationId: undefined,
    attemptId: undefined,
    eventName: 'queue.batch',
    capability: 'D07',
    monotonicMs: 15,
    measurements: ['depth', 'enqueue', 'dequeue'].map((name) => ({
      name,
      value: 1,
      unit: 'count',
      status: 'collected',
    })),
    attributes: {
      producerId: 'engine:main',
      operationWindowId: 'setup',
      captureWindowId: 'pair',
      lateFromWindow: true,
      queueId: 'queue',
      sequenceScope: 'producer',
    },
  };
  const rows = [
    prepare,
    terminal,
    queue,
    { ...queue, monotonicMs: 9 },
    { ...queue, monotonicMs: 21 },
  ];
  const options = {
    identity,
    ownerSessionId: 'owner',
    buildId: 'build',
    captureWindowId: 'pair',
    scenarioId: 'scene',
  };
  const snapshot = JSON.stringify(rows);
  const projected = projectEngineQueueCapture(rows, options);
  assert.equal(projected.status, 'collected');
  assert.equal(projected.events[2], queue);
  assert.equal(projected.counts.outsideBounds, 2);
  const ref = {
    uri: 'queue.json',
    sha256: 'a'.repeat(64),
    runId: 'run',
    operationId: 'must-not-copy',
    attemptId: 'must-not-copy',
  };
  const descriptor = engineQueueCaptureDescriptor(projected, ref);
  assert.equal(descriptor.evidenceRefs[0].operationId, null);
  assert.equal(descriptor.evidenceRefs[0].attemptId, null);
  assert.equal(descriptor.association.evidenceRefs[1].attemptId, 'send');
  for (const changed of [
    { ownerSessionId: 'wrong' },
    { captureWindowId: 'wrong' },
    { buildId: 'wrong' },
    { scenarioId: 'wrong' },
    { identity: { ...identity, operationId: 'wrong' } },
  ])
    assert.equal(projectEngineQueueCapture(rows, { ...options, ...changed }).status, 'missing');
  for (const changed of [
    { clockDomain: 'other' },
    { processInstanceId: 'other' },
    { attributes: { ...queue.attributes, producerId: 'other' } },
    { attributes: { ...queue.attributes, captureWindowId: 'other' } },
  ])
    assert.equal(
      projectEngineQueueCapture([prepare, terminal, { ...queue, ...changed }], options).status,
      'missing',
    );
  assert.equal(
    projectEngineQueueCapture([prepare, { ...terminal, monotonicMs: 5 }, queue], options).status,
    'missing',
  );
  assert.equal(JSON.stringify(rows), snapshot);
  const base = await realpath(tmpdir()),
    root = await mkdtemp(path.join(base, 'cindy-queue-capture-'));
  try {
    await writeFile(
      path.join(root, 'window-0.jsonl'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
    assert.equal(
      (await readEngineWindow(root, { runId: 'run', windowId: 'pair' })).some(
        (row) => row.eventName === 'queue.batch',
      ),
      false,
    );
    const captured = await readEngineQueueCapture(root, { runId: 'run', windowId: 'pair' });
    assert.equal(projectEngineQueueCapture(captured, options).status, 'collected');
    const expectedSdk = [
      {
        pointId: 'engine-queue-batch',
        fields: ['depth', 'enqueue', 'dequeue', 'queueId'],
        roles: ['main'],
        clockPrefixes: ['monotonic:'],
        associationScope: 'process-capture-window',
      },
    ];
    const associationContext = {
      buildId: 'build',
      authorizedWindows: [
        {
          identity: { runId: 'run', buildId: 'build', scenarioId: 'scene' },
          captureWindowId: 'pair',
          status: 'frozen',
          eventScopes: [{ scenarioId: 'setup-scene', operationWindowId: 'setup' }],
        },
      ],
    };
    for (const variation of ['valid', 'capture', 'owner', 'clock']) {
      const document = structuredClone(projected);
      if (variation === 'clock') document.events[2].clockDomain = 'monotonic:wrong';
      const bytes = Buffer.from(JSON.stringify(document)),
        uri = variation + '.json';
      await writeFile(path.join(root, uri), bytes);
      const d = engineQueueCaptureDescriptor(document, {
        uri,
        runId: 'run',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      if (variation === 'capture') d.association.captureWindowId = 'wrong';
      if (variation === 'owner') d.association.ownerSessionId = 'wrong';
      const assessed = await assessWorkloadAction({
        root,
        runId: 'run',
        associationContext,
        journey: { defaultStep: { terminalRequired: false, activityRequired: false }, expectedSdk },
        action: {
          kind: 'fixture',
          identity,
          productOutcome: 'success',
          activityCount: 0,
          triggerObserved: false,
          identityEvidence: [d.association.evidenceRefs[1]],
          observations: [d],
          tier: 'fixture',
        },
      });
      const mismatched = assessed.analyzability.gaps.some(
        (g) => g.kind === 'sdk-owner-or-window-mismatch',
      );
      assert.equal(mismatched, variation !== 'valid', JSON.stringify(assessed.analyzability));
      if (variation === 'valid') assert.equal(assessed.collection[0].status, 'collected');
    }
  } finally {
    assert.equal(path.dirname(await realpath(root)), base);
    await rm(root, { recursive: true });
  }
});
test('product join requires a new explicit same-window owner terminal; historical absence remains missing', () => {
  const terminal = {
    schemaVersion: 'collection-v1',
    runId: 'run',
    processRole: 'main',
    processInstanceId: 'process',
    eventName: 'turn.product-terminal',
    operationId: 'runtime:1',
    attemptId: 'runtime:1:send',
    attributes: {
      ownerSessionId: 'business-session',
      sessionInstanceId: 'runtime',
      turnGeneration: 1,
      eventType: 'done',
      operationWindowId: 'window',
    },
  };
  const query = { runId: 'run', windowId: 'window', ownerSessionId: 'business-session' };
  const request = {
    ...terminal,
    eventName: 'pi.request.payload',
    attemptId: 'request-retry-2',
    parentSpanId: terminal.attemptId,
    attributes: { operationWindowId: 'window', parentRetryAttemptId: 'request-1' },
  };
  const joined = matchEngineProductTurn([terminal, request], query);
  assert.equal(joined.identity.operationId, terminal.operationId);
  assert.equal(joined.identity.attemptId, terminal.attemptId);
  assert.equal(joined.sdkOwner.sessionInstanceId, 'runtime');
  assert.equal(joined.sdkOwnerIndex, 0);
  assert.equal(joined.events[1].attemptId, 'request-retry-2');
  assert.equal(joined.events[1].attributes.parentRetryAttemptId, 'request-1');
  const absent = { ...terminal, attributes: { ...terminal.attributes, ownerSessionId: undefined } };
  for (const rows of [
    [],
    [absent],
    [{ ...terminal, runId: 'other' }],
    [{ ...terminal, attributes: { ...terminal.attributes, ownerSessionId: 'other' } }],
    [{ ...terminal, attributes: { ...terminal.attributes, operationWindowId: 'other' } }],
    [terminal, { ...terminal, processInstanceId: 'restarted-process' }],
  ]) {
    assert.equal(matchEngineProductTurn(rows, query).identity.operationId, null);
  }
  assert.equal(
    matchEngineProductTurn([terminal], {
      ...query,
      baseline: productTerminalBaseline([terminal], 'run'),
    }).identity.operationId,
    null,
  );
  assert.equal(
    matchEngineProductTurn([terminal, terminal], query).identity.operationId,
    terminal.operationId,
  );
});
test('recovery uses explicit SDK owner and same-clock restoration, never renderer identity', () => {
  const prior = {
    runId: 'run',
    ownerId: 'business-session',
    processInstanceId: 'main',
    clockDomain: 'driver',
    operationId: 'op-before',
    sdkOwner: {
      ownerSessionId: 'business-session',
      sessionInstanceId: 'runtime',
      turnGeneration: 5,
    },
    restoration: {
      runId: 'run',
      ownerId: 'business-session',
      processInstanceId: 'main',
      clockDomain: 'driver',
      monotonicMs: 10,
      confirmed: true,
    },
    terminal: { nativeOwner: null },
  };
  const current = {
    ...prior,
    operationId: 'op-after',
    confirmed: true,
    outcome: 'success',
    monotonicMs: 11,
    sdkOwner: { ...prior.sdkOwner, turnGeneration: 6 },
  };
  assert.equal(sameProductRecoveryOwner(prior, current), true);
  for (const patch of [
    { sdkOwner: null },
    { processInstanceId: 'restarted' },
    { ownerId: 'other' },
    { clockDomain: 'other' },
    { runId: 'other' },
    { monotonicMs: 9 },
    { outcome: 'failure' },
    { sdkOwner: { ...current.sdkOwner, sessionInstanceId: 'other-runtime' } },
    { sdkOwner: { ...current.sdkOwner, turnGeneration: 5 } },
  ])
    assert.equal(sameProductRecoveryOwner(prior, { ...current, ...patch }), false);
  assert.equal(
    sameProductRecoveryOwner(
      { ...prior, restoration: { ...prior.restoration, confirmed: false } },
      current,
    ),
    false,
  );
});
// Fixture contract tier: real adapter callbacks against explicit fake preload, not client proof.
// Missing coverage: owner acquisition failure and exact SDK generation association, not ports alone.
test('SDK owner join refuses another session/generation and ambiguous attempts', () => {
  const row = {
    schemaVersion: 'collection-v1',
    runId: 'run',
    operationId: 'actual-operation',
    attemptId: 'actual-attempt',
    processInstanceId: 'actual-process',
    attributes: { sessionInstanceId: 'session-runtime', turnGeneration: 2 },
  };
  assert.equal(
    matchEngineTurn([row], {
      runId: 'run',
      sessionInstanceId: 'session-runtime',
      turnGeneration: 2,
    }).identity.operationId,
    'actual-operation',
  );
  for (const owner of [
    { sessionInstanceId: 'other', turnGeneration: 2 },
    { sessionInstanceId: 'session-runtime', turnGeneration: 1 },
    { sessionInstanceId: null, turnGeneration: 2 },
  ])
    assert.equal(matchEngineTurn([row], { runId: 'run', ...owner }).identity.operationId, null);
  assert.equal(
    matchEngineTurn([row, { ...row, attemptId: 'ambiguous' }], {
      runId: 'run',
      sessionInstanceId: 'session-runtime',
      turnGeneration: 2,
    }).identity.operationId,
    null,
  );
});
test('production owner adapter records partial acquisitions and uses buddy canonical workdir', async () => {
  const prior = globalThis.window,
    loc = globalThis.location;
  const page = { evaluate: (fn, arg) => fn(arg) };
  globalThis.location = { hash: '' };
  globalThis.window = {
    electronAPI: {
      localDb: {
        bots: {
          create: async () => ({ currentVersion: 3 }),
          createCanonicalSession: async () => ({
            session: { id: 'buddy-session', workingDir: 'canonical-workdir' },
          }),
        },
        sessions: {
          create: async (body) => {
            assert.equal(body.permissionMode, 'bypassPermissions');
            assert.equal(body.providerId, 'provider');
            assert.equal(body.workspaceKind, 'project');
            return { id: 'lead' };
          },
        },
      },
      maker: {
        enableOrca: async () => {
          throw Error('controlled worker creation failure');
        },
      },
    },
  };
  const route = {
    harness: 'codex',
    model: 'model',
    providerId: 'provider',
    permissionMode: 'bypassPermissions',
  };
  try {
    const buddy = await createProductOwner(page, {
      mode: 'buddy',
      route,
      botId: 'bot',
      workingDir: 'fixture-project',
      title: 'fixture',
      key: 'buddy',
    });
    assert.equal(buddy.workingDir, 'canonical-workdir');
    assert.equal(buddy.sessionId, 'buddy-session');
    await assert.rejects(
      createProductOwner(page, {
        mode: 'worker',
        route,
        workingDir: 'fixture-project',
        title: 'fixture',
        key: 'worker',
      }),
    );
    assert.equal(window.worker.owner.leadSessionId, 'lead');
    assert.equal(window.worker.owner.sessionId, 'lead');
    let listener;
    window.electronAPI.maker.onEvent = (fn) => {
      listener = fn;
      return () => {};
    };
    window.buddy.armed = true;
    window.buddy.minGeneration = 2;
    await observeProductOwner(page, { key: 'buddy', sid: 'buddy-session', engine: 'codex' });
    listener({
      sessionId: 'buddy-session',
      event: {
        source: 'codex',
        type: 'done',
        sessionInstanceId: 'runtime',
        sessionTurnGeneration: 2,
        data: {},
      },
    });
    assert.equal(window.buddy.terminal, null);
    listener({
      sessionId: 'buddy-session',
      event: {
        source: 'codex',
        type: 'done',
        sessionInstanceId: 'runtime',
        sessionTurnGeneration: 3,
        data: { cancelled: true },
      },
    });
    assert.equal(window.buddy.terminal.cancelled, true);
    assert.equal(window.buddy.nativeOwner.turnGeneration, 3);
  } finally {
    globalThis.window = prior;
    globalThis.location = loc;
  }
});

// Route mismatch used to silently default Pi/direct/ordinary in early adapter drafts.
test('product route matrix consumes exact nondefault engine route and role without fallback', () => {
  const routes = [
    { harness: 'pi', route: 'direct', model: 'pi-model', providerId: 'local' },
    { harness: 'codex', route: 'proxy', mode: 'worker', model: 'codex-model', providerId: 'proxy' },
  ];
  const workload = {
    window: { variant: { engine: 'codex', route: 'proxy', mode: 'worker' } },
    config: { dataset: { productRoutes: routes } },
  };
  assert.equal(selectProductRoute(workload).model, 'codex-model');
  assert.equal(
    selectProductRoute({
      ...workload,
      window: { variant: { engine: 'codex', route: 'direct', mode: 'worker' } },
    }),
    null,
  );
  assert.equal(
    selectProductRoute({
      ...workload,
      config: { dataset: { productRoutes: [...routes, routes[1]] } },
    }),
    null,
  );
});

// Required step coverage must not turn one unrelated tool result into read/search/edit proof.
test('project steps require their actual completed tool or exact edited bytes', () => {
  const events = [
    { type: 'tool_use', callId: 'read-call', toolKind: 'read' },
    { type: 'tool_result', callId: 'read-call', isError: false },
  ];
  assert.equal(projectStepProof('project-read', events).confirmed, true);
  assert.equal(projectStepProof('project-search', events).confirmed, false);
  assert.equal(projectStepProof('project-read', [events[1]]).confirmed, false);
  assert.equal(projectStepProof('project-edit', events, { confirmed: false }).confirmed, false);
  assert.equal(
    projectStepProof('structured-output', [], null, {
      code: true,
      table: true,
      mermaid: false,
      paragraphs: true,
    }).confirmed,
    false,
  );
});

// Smoke-02: 60 real SDK records expanded to 213076 bytes / 585 duplicate refs,
// rejecting the first action against the unchanged 64KiB contract. Fixture regression
// exercises the same production compactor; immutable full SDK archive remains authoritative.
test('SDK witnesses retain exact ancestors once and missing points have no unrelated lineage', () => {
  const root = {
    runId: 'run',
    operationId: 'operation',
    processInstanceId: 'process',
    attemptId: 'root',
    eventName: 'tool.result',
    attributes: {},
  };
  const events = [
    root,
    ...Array.from({ length: 60 }, (_, i) => ({
      ...root,
      eventName: 'pi.request.payload',
      attemptId: 'child-' + (i % 3),
      parentSpanId: 'root',
      measurements: [{ name: 'bodyBytes', unit: 'bytes', status: 'collected', value: i }],
    })),
  ];
  const before = JSON.stringify(events),
    ref = {
      uri: 'sdk.json',
      sha256: 'a'.repeat(64),
      runId: 'run',
      locator: { kind: 'json', pointer: '' },
    };
  const expected = [
    { pointId: 'engine-pi-request-payload', fields: ['bodyBytes'] },
    { pointId: 'engine-turn-product-terminal' },
  ];
  const compact = engineObservationRefs(events, ref, expected);
  assert.equal(compact[0].evidenceRefs.length, 3);
  assert.equal(compact[0].association.evidenceRefs.length, 1);
  assert.equal(compact[0].association.evidenceRefs[0].locator.pointer, '/events/0');
  assert.equal(compact[1].status, 'missing');
  assert.equal(compact[1].association, undefined);
  assert(Buffer.byteLength(JSON.stringify(compact)) < 16384);
  assert.equal(JSON.stringify(events), before);
  const many = Array.from({ length: 500 }, (_, i) => ({ ...events[1], attemptId: 'unique-' + i }));
  const bounded = engineObservationRefs([root, ...many], ref, expected);
  assert.equal(bounded[0].status, 'partial');
  assert.equal(bounded[0].matchedRecords, 500);
  assert.equal(bounded[0].evidenceRefs.length, 8);
});

// Pi failed belongs to a catalog family with successful headers. Only the
// explicitly requested event is a failure witness, never its family sibling.
test('SDK family descriptors honor exact requested event names', () => {
  const header = {
    runId: 'run',
    operationId: 'op',
    attemptId: 'request',
    processInstanceId: 'main',
    eventName: 'pi.request.headers',
    attributes: { outcome: 'unknown' },
  };
  const failed = {
    ...header,
    eventName: 'pi.request.failed',
    attributes: { outcome: 'cancelled' },
  };
  const expected = [
    {
      pointId: 'engine-pi-request-control',
      eventNames: ['pi.request.failed'],
      fields: ['outcome'],
    },
  ];
  const ref = { uri: 'sdk.json', runId: 'run', sha256: 'a'.repeat(64) };
  const [descriptor] = engineObservationRefs([header, failed], ref, expected);
  assert.equal(descriptor.matchedRecords, 1);
  assert.equal(descriptor.evidenceRefs[0].locator.pointer, '/events/1');
  assert.equal(engineObservationRefs([header], ref, expected)[0].status, 'missing');
});

// six01 cancel row zero was a request attempt, and tool results omitted the
// same-attempt edge witness. Exercise real descriptor production, not inferred IDs.
test('SDK descriptors select exact send anchors and retain tool-result ancestry', () => {
  const identity = {
    runId: 'run',
    operationId: 'op',
    attemptId: 'send',
    processInstanceId: 'main',
  };
  const ref = { uri: 'sdk.json', sha256: 'a'.repeat(64), runId: 'run' };
  const events = [
    { ...identity, attemptId: 'translator', eventName: 'tool.result' },
    { ...identity, attemptId: 'translator', parentSpanId: 'send', eventName: 'pi.response.start' },
    { ...identity, eventName: 'turn.product-terminal' },
  ];
  assert.equal(engineIdentityEvidence(events, ref, identity)[0].locator.pointer, '/events/2');
  assert.deepEqual(engineIdentityEvidence(events, ref, { ...identity, attemptId: 'absent' }), []);
  const [result] = engineObservationRefs(events, ref, [{ pointId: 'engine-tool-result' }]);
  assert.equal(result.evidenceRefs[0].locator.pointer, '/events/0');
  assert.deepEqual(
    result.association.evidenceRefs.map((r) => r.locator.pointer),
    ['/events/1', '/events/2'],
  );
  for (const r of [...result.evidenceRefs, ...result.association.evidenceRefs]) {
    const row = events[Number(r.locator.pointer.split('/').at(-1))];
    assert.equal(r.attemptId, row.attemptId);
    assert.equal(r.operationId, row.operationId);
  }
  const orphaned = events.map(({ parentSpanId, ...row }) => row);
  assert.equal(
    engineObservationRefs(orphaned, ref, [{ pointId: 'engine-tool-result' }])[0].association,
    undefined,
  );
});

// Fixture interface regression: old plain refs lacked confirmation pointers and clock.
// Calls the unchanged C production evaluator, including wrong-owner/order/clock negatives.
// This proves reference wiring only; it is not a fresh native fault/recovery load.
test('native recovery refs prove restore then same-owner same-clock success only', async () => {
  const parent = await realpath(tmpdir()),
    root = await mkdtemp(path.join(parent, 'cindy-recovery-contract-'));
  const identity = {
    runId: 'fixture-run',
    ownerId: 'fixture-owner',
    processInstanceId: 'fixture-runtime',
  };
  const rawRef = async (name, raw) => {
    const bytes = Buffer.from(JSON.stringify(raw));
    await writeFile(path.join(root, name), bytes, { flag: 'wx' });
    return {
      uri: name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      runId: identity.runId,
      operationId: null,
      attemptId: null,
      locator: { kind: 'json', pointer: '' },
    };
  };
  try {
    const cases = [
      {},
      { success: { ownerId: 'other' } },
      { success: { clockDomain: 'other-clock' } },
      { success: { monotonicMs: 9 } },
      { restore: { confirmed: false } },
      { restore: { requestOnly: true } },
      { success: { monotonicMs: null } },
    ];
    for (const [i, change] of cases.entries()) {
      const restoration = {
        ...identity,
        clockDomain: 'fixture-driver-clock',
        monotonicMs: 10,
        restored: true,
        confirmed: true,
        requestOnly: false,
        ...change.restore,
      };
      const fault = await rawRef(`fault-${i}.json`, { ...identity, restoration });
      const success = await rawRef(`success-${i}.json`, {
        ...identity,
        clockDomain: 'fixture-driver-clock',
        monotonicMs: 20,
        terminal: true,
        outcome: 'success',
        ...change.success,
      });
      const receipt = {
        confirmed: true,
        ownerId: identity.ownerId,
        processInstanceId: identity.processInstanceId,
        evidenceRefs: [
          nativeRecoveryEvidence(fault).restorationEvidence,
          nativeRecoveryEvidence(success).terminalEvidence,
        ],
      };
      const judged = await assessWorkloadRecovery(root, receipt, identity.runId);
      assert.equal(judged.complete, i === 0, JSON.stringify(judged));
    }
  } finally {
    assert.equal(path.dirname(await realpath(root)), parent);
    assert(path.basename(root).startsWith('cindy-recovery-contract-'));
    await rm(root, { recursive: true });
  }
});
