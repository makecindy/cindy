import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { compilationPlan, kotlinCompiler, kotlinCompilerUrl, verifyKotlinCompiler } from '../../codeql/build-jvm.mjs';

const sources = [
  'apps/mobile/tests/native/reanimated-exit/SubtreeRemovalTest.java',
  'apps/mobile/modules/example/android/src/main/java/app/First.kt',
  'apps/mobile/modules/example/android/src/main/kotlin/app/Second.kt',
  'apps/mobile/modules/example/android/src/test/java/app/UnitTest.kt',
  'apps/mobile/modules/another/android/src/androidTest/java/app/DeviceTest.kt',
  'apps/mobile/plugins/selfhost-ota/android/CindyOtaJournal.kt',
  'apps/mobile/scripts/fixtures/agent-activity-android/AgentActivityFixture.kt',
  'apps/mobile/scripts/fixtures/task-badge-android/Context.kt',
  'apps/mobile/scripts/fixtures/selfhost-ota-android/Context.kt',
];

test('CodeQL compiles each Android source set once and separates fixture classpaths', () => {
  const { tasks, fixtures, java } = compilationPlan(sources);
  assert.deepEqual(tasks, [
    ':example:compileDebugKotlin',
    ':example:compileDebugUnitTestKotlin',
    ':another:compileDebugAndroidTestKotlin',
  ]);
  assert.deepEqual(java, [sources[0]]);
  assert.deepEqual(fixtures.get('selfhost-ota-android'), [sources[5], sources[8]]);
  assert.deepEqual(fixtures.get('task-badge-android').slice(1), [sources[7]]);
});

test('CodeQL rejects unmapped sources and incomplete checkouts', () => {
  assert.throws(() => compilationPlan([...sources, 'new/Unmapped.kt']), /Unmapped\.kt/);
  assert.throws(() => compilationPlan(sources.slice(1)), /Incomplete JVM/);
  assert.throws(() => compilationPlan(sources.slice(0, -1)), /Incomplete JVM/);
});

test('CodeQL compiles Kotlin fixtures with the pinned compiler release', () => {
  assert.match(kotlinCompiler.sha256, /^[0-9a-f]{64}$/);
  assert.equal(
    kotlinCompilerUrl(),
    `https://github.com/JetBrains/kotlin/releases/download/v${kotlinCompiler.version}/kotlin-compiler-${kotlinCompiler.version}.zip`,
  );
  const archive = Buffer.from('kotlin');
  const sha256 = createHash('sha256').update(archive).digest('hex');
  assert.doesNotThrow(() => verifyKotlinCompiler(archive, { sha256 }));
  assert.throws(() => verifyKotlinCompiler(Buffer.from('tampered'), { sha256 }), /checksum mismatch/);
});
