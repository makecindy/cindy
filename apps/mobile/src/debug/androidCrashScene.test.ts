import tokenCases from '../../modules/cindy-crash-diagnostics/android/src/test/resources/native-token-cases.json';
import { afterEach, expect, it, vi } from 'vitest';
import { createCrashSceneSampler } from './androidCrashScene';
import { crashEvidence, safeCrashScene, safeProcessEvidence } from './androidCrashEvidence';

afterEach(() => { vi.useRealTimers(); });

it('coalesces navigation, retains only bounded categories and stops periodic sampling in the background', () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const sampler = createCrashSceneSampler(write);
  sampler.observe('active', '/');
  sampler.observe('active', '/sessions/[sessionId]');
  sampler.observe('active', '/settings');
  sampler.observe('active', '/private/input');
  sampler.observe('active', '/plugins');
  expect(write).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5000);
  expect(write).toHaveBeenLastCalledWith('active', 'session>settings>other>plugins');
  vi.advanceTimersByTime(30_000);
  expect(write).toHaveBeenCalledTimes(3);
  sampler.observe('background', '/plugins');
  vi.advanceTimersByTime(90_000);
  expect(write).toHaveBeenCalledTimes(4);
  expect(write).toHaveBeenLastCalledWith('active>background', 'session>settings>other>plugins', 0);
  expect(JSON.stringify(write.mock.calls)).not.toContain('private');
  sampler.observe('active', '/');
  sampler.reset();
  expect(write).toHaveBeenLastCalledWith('', '');
  expect(vi.getTimerCount()).toBe(0);
  sampler.observe('active', '/settings');
  expect(write).toHaveBeenLastCalledWith('active', 'settings');
  sampler.reset();
});

it('accepts only code frames or selected tombstone tokens and rejects malformed summaries', () => {
  expect(safeCrashScene('active|private|heap=high|age=4s')).toBeUndefined();
  expect(safeCrashScene('active|home|heap=high|age=4s\nsecret')).toBeUndefined();
  const input = [
    'java.lang.RuntimeException: private conversation',
    'at app.cindy.Main.read(/data/private.kt:12)',
    'at app.cindy.Main.go(UserProvided.kt:42)',
    'at app.cindy.Main.ghp_mockvalue0123456(Main.kt:55)',
    'Caused by: java.lang.OutOfMemoryError',
    'at android.graphics.Bitmap.createBitmap(Native Method)',
    'https://private.example/token',
  ].join('\n');
  expect(crashEvidence('java_crash', input)).toEqual({
    kind: 'java_frames',
    stack: 'at app.cindy.Main.go(SourceFile:42)\nCaused by: java.lang.OutOfMemoryError\nat android.graphics.Bitmap.createBitmap(Native Method)',
  });
  expect(crashEvidence('signaled', input)).toEqual({ kind: 'unavailable', stack: undefined });
  expect(crashEvidence('native_crash', [
    'abort message: private conversation',
    'native-tombstone-signals: SIGSEGV, SEGV_MAPERR',
    'native-tombstone-libs: libhermes.so, personal.so, /data/private.so',
    'native-tombstone-symbols: _ZN6hermes2vm11Interpreter8execImplEv, private',
  ].join('\n'))).toEqual({
    kind: 'native_tokens',
    stack: 'native-tombstone-signals: SIGSEGV, SEGV_MAPERR\nnative-tombstone-libs: libhermes.so\nnative-tombstone-symbols: _ZN6hermes2vm11Interpreter8execImplEv',
  });
});

it('truncates on frame boundaries within the upload budget', () => {
  const frames = Array.from({ length: 90 }, (_, i) => 'at app.cindy.Main.' + 'x'.repeat(90) + i + '(File.kt:42)');
  const result = crashEvidence('anr', frames.join('\n'), 'trace=available|timeout=unknown|wait=unknown|owner=unknown');
  expect(result.kind).toBe('anr_frames_truncated');
  expect(result.stack!.length).toBeLessThanOrEqual(1200);
  expect(result.stack!.split('\n').length).toBeLessThanOrEqual(16);
  expect(result.stack!.endsWith('(SourceFile:42)')).toBe(true);
});

it('never treats arbitrary old thread dumps as main or owner evidence', () => {
  const raw = 'at app.cindy.Worker.run(Worker.kt:1)\nowner: at app.cindy.Lock.hold(Lock.kt:2)';
  expect(crashEvidence('anr', raw).stack).toBeUndefined();
  expect(crashEvidence('anr', raw, 'trace=failed|timeout=unknown|wait=unknown|owner=unknown').stack).toBeUndefined();
  expect(crashEvidence('anr', raw, 'trace=available|timeout=input|wait=unknown|owner=unknown').stack).not.toContain('owner');
  expect(crashEvidence('anr', raw, 'trace=available|timeout=input|wait=monitor|owner=matched|state=blocked')).toEqual({
    kind: 'anr_frames',
    stack: 'at app.cindy.Worker.run(SourceFile:1)\nowner: at app.cindy.Lock.hold(SourceFile:2)',
  });
  expect(crashEvidence('anr', raw, 'trace=available|timeout=input|wait=monitor|owner=matched')).toEqual({
    kind: 'anr_frames',
    stack: 'at app.cindy.Worker.run(SourceFile:1)\nowner: at app.cindy.Lock.hold(SourceFile:2)',
  });
  expect(crashEvidence('anr', raw, 'trace=available|timeout=unknown|wait=unknown|owner=unknown|state=pid_mismatch')).toEqual({
    kind: 'unavailable',
    stack: undefined,
  });
  expect(crashEvidence('anr', raw, 'trace=available|timeout=unknown|wait=unknown|owner=unknown|state=no_main')).toEqual({
    kind: 'unavailable',
    stack: undefined,
  });
});

it('normalizes ART ANR frames and supports allowlisted native ANR frames without mixing', () => {
  const artRaw = [
    'at android.os.BinderProxy.transactNative(Native method)',
    'at app.cindy.-$$Lambda$Foo$1.run(R8$$SyntheticClass:0)',
    'at app.cindy.Bridge.call(unavailable:128)',
    'at app.cindy.Bridge.outer(Bridge.kt:-1)',
    '#0 pc 89abc libc.so (BuildId: aabbccdd)',
  ].join('\n');
  const stage = 'trace=available|timeout=job|wait=binder|owner=unknown|state=native';
  expect(safeProcessEvidence({ reason: 'anr', anr: stage })).toEqual({ anr: stage });
  expect(safeProcessEvidence({ reason: 'anr', anr: 'trace=available|timeout=service|wait=idle|owner=unknown|state=native' }))
    .toEqual({ anr: 'trace=available|timeout=service|wait=idle|owner=unknown|state=native' });
  expect(safeProcessEvidence({ reason: 'anr', anr: 'trace=available|timeout=unknown|wait=unknown|owner=unknown|state=bogus' }))
    .toEqual({});
  expect(crashEvidence('anr', artRaw, stage)).toEqual({
    kind: 'anr_frames',
    stack: [
      'at android.os.BinderProxy.transactNative(Native Method)',
      'at app.cindy.-$$Lambda$Foo$1.run(Unknown Source)',
      'at app.cindy.Bridge.call(Unknown Source)',
      'at app.cindy.Bridge.outer(SourceFile)',
    ].join('\n'),
  });

  const nativeRaw = [
    '#0 pc 89abc libc.so (BuildId: aabbccdd11223344)',
    '#1 pc 45def libhermes.so (BuildId: 11223344aabbccdd)',
    '#2 pc 100 private.so (BuildId: aabbccdd)',
    '#3 pc 101 unknown (BuildId: -)',
    '#4 pc 102 unknown (BuildId: 55667788)',
  ].join('\n');
  const nativeStage = 'trace=available|timeout=unknown|wait=unknown|owner=unknown|state=native_dump';
  expect(crashEvidence('anr', nativeRaw, nativeStage)).toEqual({
    kind: 'anr_native_frames',
    stack: [
      '#0 pc 89abc libc.so (BuildId: aabbccdd11223344)',
      '#1 pc 45def libhermes.so (BuildId: 11223344aabbccdd)',
      '#4 pc 102 unknown (BuildId: 55667788)',
    ].join('\n'),
  });
  const longNative = Array.from({ length: 20 }, (_, i) => `#${i} pc ${(i + 1).toString(16)} libhermes.so (BuildId: ${'aa'.repeat(32)})`).join('\n');
  const truncatedNative = crashEvidence('anr', longNative, nativeStage);
  expect(truncatedNative.kind).toBe('anr_native_frames_truncated');
  expect(truncatedNative.stack!.length).toBeLessThanOrEqual(1200);

  const mixedLengthNative = [
    ...Array.from({ length: 11 }, (_, i) => `#${i} pc ${(i + 1).toString(16)} libhermes.so (BuildId: ${'aa'.repeat(32)})`),
    `#11 pc c libhermes.so (BuildId: ${'bb'.repeat(64)})`,
    '#12 pc d libc.so (BuildId: -)',
  ].join('\n');
  const contiguous = crashEvidence('anr', mixedLengthNative, nativeStage);
  expect(contiguous.kind).toBe('anr_native_frames_truncated');
  expect(contiguous.stack).not.toContain('#11 ');
  expect(contiguous.stack).not.toContain('#12 ');
});

it('restarts background duration even when both transitions fit inside a sampling interval', () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const sampler = createCrashSceneSampler(write);
  sampler.observe('background', '/');
  vi.advanceTimersByTime(100);
  sampler.observe('active', '/');
  vi.advanceTimersByTime(400);
  sampler.observe('background', '/');
  vi.advanceTimersByTime(500);
  expect(write).toHaveBeenLastCalledWith('background>active>background', 'home', 0);
  sampler.reset();
});

it('coalesces route changes inside the background instead of sampling each one', () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const sampler = createCrashSceneSampler(write);
  sampler.observe('active', '/');
  sampler.observe('background', '/');
  expect(write).toHaveBeenCalledTimes(2);
  for (const route of ['/settings', '/plugins', '/sessions/new', '/settings', '/plugins']) {
    vi.setSystemTime(Date.now() + 200);
    sampler.observe('background', route);
  }
  expect(write).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(5000);
  expect(write).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenLastCalledWith('active>background', 'plugins>session>settings>plugins', expect.any(Number));
  sampler.observe('inactive', '/plugins');
  expect(write).toHaveBeenCalledTimes(4);
  sampler.reset();
});

it('records background transitions and later background work even when timers never fire', () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const sampler = createCrashSceneSampler(write);
  sampler.observe('active', '/');
  vi.setSystemTime(Date.now() + 200);
  sampler.observe('background', '/');
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith('active>background', 'home', 0);
  sampler.work();
  vi.setSystemTime(Date.now() + 9_000);
  sampler.work();
  expect(write).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 2_000);
  sampler.work();
  expect(write).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenLastCalledWith('active>background', 'home', expect.any(Number));
  sampler.work();
  expect(write).toHaveBeenCalledTimes(3);
  vi.setSystemTime(Date.now() + 500);
  sampler.observe('active', '/');
  expect(write).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(500);
  expect(write).toHaveBeenLastCalledWith('active>background>active', 'home');
  sampler.reset();
});

it('records a stopped link right after backgrounding because background timers may never fire', () => {
  vi.useFakeTimers();
  const write = vi.fn();
  const sampler = createCrashSceneSampler(write);
  sampler.observe('active', '/');
  sampler.work(true);
  expect(write).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 2_000);
  sampler.observe('background', '/');
  vi.setSystemTime(Date.now() + 2_500);
  sampler.work();
  expect(write).toHaveBeenCalledTimes(2);
  sampler.work(true);
  expect(write).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenLastCalledWith('active>background', 'home', expect.any(Number));
  sampler.reset();
});

it('requires a matching signal and validated relative frames without accepting paths or raw dumps', () => {
  const header = 'native-fault: tid=71 signal=11 code=-6';
  const valid = '#0 pc 100 libhermes.so (BuildId: aabbccdd)';
  const raw = [
    header, valid, '#1 pc 101 /private/libc.so (BuildId: aabbccdd)',
    '#2 pc 102 libreact_ghp_private.so (BuildId: aabbccdd)',
    '#3 pc 103 unknown (BuildId: -)', '#4 pc 104 libc.so (BuildId: nothex)',
    '#5 pc 105 private.so (BuildId: aabbccdd)', 'native-tombstone-libs: libart.so',
    'private', 'at app.cindy.Main.read(SourceFile:1)',
  ].join('\n');
  const expected = { kind: 'native_frames', stack: [header, valid].join('\n') };
  expect(crashEvidence('native_crash', raw)).toEqual(expected);
  expect(crashEvidence('signaled', raw, undefined, 11)).toEqual(expected);
  expect(crashEvidence('signaled', raw, undefined, 9).stack).toBeUndefined();
  expect(crashEvidence('signaled', raw.replace('signal=11', 'signal=6'), undefined, 11).stack).toBeUndefined();
  expect(crashEvidence('native_crash', header).stack).toBeUndefined();
  expect(crashEvidence('native_crash', valid).stack).toBeUndefined();
  const long = [header, ...Array.from({ length: 24 }, (_, i) =>
    '#' + i + ' pc 10 unknown (BuildId: ' + 'aa'.repeat(64) + ')')].join('\n');
  const result = crashEvidence('native_crash', long);
  expect(result.kind).toBe('native_frames_truncated');
  expect(result.stack!.length).toBeLessThanOrEqual(1200);
  expect(result.stack!.endsWith(')')).toBe(true);
});

it('preserves app, graphics and WebView modules without allowing arbitrary library suffixes', () => {
  const modules = ['appmodules', 'expo-modules-core', 'GLESv3', 'vulkan', 'gui', 'ui', 'monochrome',
    'monochrome_64', 'monochrome_64_32', 'webviewchromium', 'hermesvm', 'reactnative', 'reanimated', 'worklets'];
  const stack = ['native-fault: tid=10 signal=11 code=1',
    ...modules.map((name, index) => '#' + index + ' pc a lib' + name + '.so (BuildId: -)')].join('\n');
  const extra = '\n#15 pc b libmonochrome_private.so (BuildId: -)\n#16 pc c libexpo-modules-private.so (BuildId: -)';
  expect(crashEvidence('native_crash', stack + extra)).toEqual({ stack, kind: 'native_frames' });
  expect(crashEvidence('signaled', 'native-trace: invalid\n' + stack, undefined, 11)).toEqual({
    stack: undefined, kind: 'native_trace_invalid',
  });
  expect(crashEvidence('native_crash', 'native-trace: private').kind).toBe('unavailable');
});

it('accepts granular native trace sub-reasons, allowlisted SIGSEGV fallback tokens, and reason-gated processClass', () => {
  const tokens = 'native-tombstone-signals: SIGSEGV\nnative-tombstone-libs: libhermes.so, /private/user.so';
  const expectedStack = 'native-tombstone-signals: SIGSEGV\nnative-tombstone-libs: libhermes.so';
  for (const state of ['truncated', 'no_frames', 'invalid_wire', 'invalid_tid']) {
    expect(crashEvidence('signaled', `native-trace: ${state}\n${tokens}`, undefined, 11)).toEqual({
      kind: `native_trace_${state}`,
      stack: expectedStack,
    });
  }
  for (const blocked of ['missing', 'failed', 'mismatch', 'invalid_pid', 'invalid_gzip', 'invalid_text', 'invalid_signal', 'invalid']) {
    expect(crashEvidence('signaled', `native-trace: ${blocked}\n${tokens}`, undefined, 11)).toEqual({
      kind: `native_trace_${blocked}`,
      stack: undefined,
    });
  }
  expect(crashEvidence('signaled', tokens, undefined, 11)).toEqual({
    kind: 'unavailable',
    stack: undefined,
  });
  expect(crashEvidence('signaled', `native-trace: invalid_wire\n${tokens}`, undefined, 9)).toEqual({
    kind: 'unavailable',
    stack: undefined,
  });
  expect(safeProcessEvidence({ reason: 'low_memory', processClass: 'webview' })).toEqual({ processClass: 'webview' });
  expect(safeProcessEvidence({ reason: 'signaled', processClass: 'main' })).toEqual({ processClass: 'main' });
  expect(safeProcessEvidence({ reason: 'native_crash', processClass: 'other' })).toEqual({ processClass: 'other' });
  expect(safeProcessEvidence({ reason: 'anr', processClass: 'main' })).toEqual({});
  expect(safeProcessEvidence({ reason: 'low_memory', processClass: 'sandboxed' })).toEqual({});
});

it('applies the same binary token corpus as the Kotlin reader', () => {
  for (const token of tokenCases.allow) {
    const line = 'native-tombstone: ' + token;
    expect(crashEvidence('signaled', 'native-trace: invalid_wire\n' + line, undefined, 11).stack).toBe(line);
  }
  for (const token of tokenCases.deny) {
    expect(crashEvidence('signaled', 'native-trace: invalid_wire\nnative-tombstone: ' + token, undefined, 11).stack).toBeUndefined();
  }
});
