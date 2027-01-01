import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  buildOpenAiPromptFromHints,
  buildQwenCorpusTextFromHints,
  buildVolcengineCorpusContextFromHints,
  compareCoreEvalReports,
  computeCer,
  evalFeatureGuards,
  evaluateTermHits,
  percentile,
  scoreTextRetention,
} from '../shared/voice-input-core-benchmark.mjs';
import {
  DEFAULT_FIXTURE,
  asrHintsFixturePath,
  buildOpenAiTranscriptionSessionUpdate,
  buildQwenSessionUpdate,
  buildVolcengineFullClientRequestPayload,
  ensureFixture,
  parseArgs,
} from '../voice-input-benchmark.mjs';

const execFile = promisify(execFileCb);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BLOCK_DARWIN_SYNTH_IMPORT =
  "data:text/javascript,Object.defineProperty(process,'platform',{value:'linux'});";

function buildSyntheticWav({
  sampleRate = 16_000,
  channels = 1,
  bitsPerSample = 16,
  audioFormat = 1,
  durationMs = 400,
} = {}) {
  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  const frameCount = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = frameCount * channels * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(audioFormat, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buffer.writeUInt16LE(channels * bytesPerSample, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < dataSize; i += 1) {
    buffer[44 + i] = (i * 31 + 7) & 0xff;
  }
  return buffer;
}

test('parseArgs supports core-eval, asr-hints, and asr hints flags', () => {
  const coreOpts = parseArgs([
    '--',
    'core-eval',
    '--baseline-core',
    'baseline-dir',
    '--candidate-core',
    'candidate-dir',
    '--latency-rounds',
    '12',
    '--json',
  ]);
  assert.equal(coreOpts.command, 'core-eval');
  assert.equal(coreOpts.baselineCore, path.resolve('baseline-dir'));
  assert.equal(coreOpts.candidateCore, path.resolve('candidate-dir'));
  assert.equal(coreOpts.latencyRounds, 12);
  assert.equal(coreOpts.json, true);

  const hintsOpts = parseArgs([
    'asr-hints',
    '--batch-models',
    'gpt-4o-transcribe',
    '--realtime-models',
    'none',
    '--include-history-in-prompt',
  ]);
  assert.equal(hintsOpts.command, 'asr-hints');
  assert.equal(hintsOpts.batchModels, 'gpt-4o-transcribe');
  assert.equal(hintsOpts.realtimeModels, 'none');
  assert.equal(hintsOpts.includeHistoryInPrompt, true);

  const asrOpts = parseArgs([
    'asr',
    '--providers',
    'litellm-volcengine-sauc-asr,litellm-gpt-4o-transcribe',
    '--hotwords',
    'LiteLLM,飞书多维表格',
    '--compare-hints',
  ]);
  assert.equal(asrOpts.command, 'asr');
  assert.equal(asrOpts.hotwords, 'LiteLLM,飞书多维表格');
  assert.equal(asrOpts.compareHints, true);
  assert.equal(asrOpts.explicitAudio, false);
  assert.equal(asrOpts.audio, DEFAULT_FIXTURE);

  const explicitDefaultAudioOpts = parseArgs(['fixture', '--audio', DEFAULT_FIXTURE]);
  assert.equal(explicitDefaultAudioOpts.explicitAudio, true);
  assert.equal(explicitDefaultAudioOpts.audio, path.resolve(DEFAULT_FIXTURE));

  const explicitRelativeAudioOpts = parseArgs(['replay', '--audio', 'custom-sample.wav']);
  assert.equal(explicitRelativeAudioOpts.explicitAudio, true);
  assert.equal(explicitRelativeAudioOpts.audio, path.resolve('custom-sample.wav'));
});

test('CER, term-hit scoring, and percentile metrics handle punctuation and spacing consistently', () => {
  assert.equal(computeCer('我们测一下 LiteLLM 和飞书多维表格。', '我们测一下LiteLLM和飞书多维表格'), 0);
  assert.ok(computeCer('我们测一下 LiteLLM', '我们测一下 Excel') > 0.3);

  const hits = evaluateTermHits('请检查 Sherpa-ONNX 和 ProsMirror。', ['Sherpa', 'ONNX', 'ProseMirror']);
  assert.deepEqual(hits, {
    hits: 2,
    total: 3,
    matched: ['Sherpa', 'ONNX'],
    missed: ['ProseMirror'],
  });

  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile([40, 10, 30, 20], 0.5), 20);
  assert.equal(percentile([40, 10, 30, 20], 0.95), 30);
});

test('ASR hints wire payloads include provider-specific corpus/prompt fields and keep Qwen/OpenAI prompts hotword-only by default', () => {
  const hints = {
    hotwords: ['LiteLLM', '飞书多维表格'],
    recentHistory: ['昨天把 LiteLLM 切到了新路由。'],
  };

  const volcWith = buildVolcengineFullClientRequestPayload('zh-CN', 16_000, hints);
  assert.equal(volcWith.request.language, 'zh');
  const volcCorpus = JSON.parse(volcWith.request.corpus.context);
  assert.deepEqual(volcCorpus.hotwords, [{ word: 'LiteLLM' }, { word: '飞书多维表格' }]);
  assert.equal(volcCorpus.context_type, 'dialog_ctx');
  assert.equal(volcCorpus.context_data[0].text, '昨天把 LiteLLM 切到了新路由。');
  assert.equal(buildVolcengineFullClientRequestPayload('zh-CN', 16_000, undefined).request.corpus, undefined);
  assert.equal(buildVolcengineCorpusContextFromHints(undefined), undefined);

  const qwenWith = buildQwenSessionUpdate('zh', 16_000, hints);
  assert.equal(qwenWith.session.input_audio_transcription.corpus.text, 'LiteLLM, 飞书多维表格');
  assert.ok(!qwenWith.session.input_audio_transcription.corpus.text.includes('昨天把'));
  assert.equal(
    buildQwenSessionUpdate('zh', 16_000, { recentHistory: hints.recentHistory }).session.input_audio_transcription.corpus,
    undefined,
  );
  assert.ok(buildQwenCorpusTextFromHints(hints, { includeRecentContext: true }).includes('昨天把'));
  assert.equal(buildQwenSessionUpdate('zh', 16_000, undefined).session.input_audio_transcription.corpus, undefined);

  const openAiDefault = buildOpenAiTranscriptionSessionUpdate('gpt-4o-transcribe', 'zh', 24_000, hints);
  assert.equal(openAiDefault.session.audio.input.transcription.prompt, 'LiteLLM, 飞书多维表格');
  assert.ok(!openAiDefault.session.audio.input.transcription.prompt.includes('昨天把'));

  const openAiWithHistory = buildOpenAiPromptFromHints(hints, { includeRecentContext: true });
  assert.ok(openAiWithHistory.includes('昨天把'));

  const longHints = { hotwords: ['OpenClaw', 'Claude Code', 'TipTap', 'ProseMirror', 'Kubernetes', 'PostgreSQL'], recentHistory: ['上一轮谈到 OpenClaw。'] };
  const longUpdate = buildOpenAiTranscriptionSessionUpdate('gpt-4o-transcribe', 'zh', 24_000, longHints);
  assert.ok(longUpdate.session.audio.input.transcription.prompt.length > 50);
  assert.ok(longUpdate.session.audio.input.transcription.prompt.includes('PostgreSQL'));
  assert.ok(buildOpenAiTranscriptionSessionUpdate('gpt-4o-transcribe', 'zh', 24_000, longHints, { includeRecentContext: true }).session.audio.input.transcription.prompt.includes('上一轮谈到'));
});

test('fixture cache key changes with spoken text or voice', () => {
  const testCase = { id: 'case', spokenText: '第一段', voice: 'Tingting' };
  const first = asrHintsFixturePath(testCase, '/tmp/voice-fixtures');
  assert.notEqual(first, asrHintsFixturePath({ ...testCase, spokenText: '第二段' }, '/tmp/voice-fixtures'));
  assert.notEqual(first, asrHintsFixturePath({ ...testCase, voice: 'Eddy' }, '/tmp/voice-fixtures'));
});

test('retention scoring detects equal-length missing and repeated text', () => {
  assert.deepEqual(scoreTextRetention('甲乙丙丁', '甲乙甲乙'), {
    retainedChars: 2,
    missingChars: 2,
    extraChars: 2,
    charRetention: 0.5,
  });
});

test('failed-audio guard rejects equal-length corrupted replay', async () => {
  class Accumulator {
    constructor() { this.chunks = []; }
    append(chunk) { this.chunks.push(chunk); }
    snapshot() { return { chunks: this.chunks }; }
  }
  const result = await evalFeatureGuards({
    FailedVoiceAudioAccumulator: Accumulator,
    sliceRetainedAudioForReplay: (snapshot) => snapshot.chunks.map((chunk) => ({ pcm: new ArrayBuffer(chunk.byteLength) })),
  });
  assert.equal(result.failedAudioRetention.byteExactRecovery, false);
});

test('compareCoreEvalReports computes signed before/after deltas cleanly', () => {
  const base = {
    dictionaryGate: { validMultiEditFalseBlockRate: 0.625 },
    dictionaryMatching: { recall: 0.0625, trapFalsePositiveRate: 0 },
    acousticAndSpeaker: { silenceAccuracy: 0.5556, fanVoicedFalseChunkRate: 1 },
    longSpeech: {
      scenarios: [
        { scenario: '90s-paused-dictation', refineTotalInputChars: 2000 },
        { scenario: '150s-continuous-1050ch', refineTruncations: 1 },
        { scenario: '210s-paused-long-dictation', survived: false },
      ],
    },
  };
  const cand = {
    dictionaryGate: { validMultiEditFalseBlockRate: 0 },
    dictionaryMatching: { recall: 1, trapFalsePositiveRate: 0 },
    acousticAndSpeaker: { silenceAccuracy: 1, fanVoicedFalseChunkRate: 0.04 },
    longSpeech: {
      scenarios: [
        { scenario: '90s-paused-dictation', refineTotalInputChars: 370 },
        { scenario: '150s-continuous-1050ch', refineTruncations: 0 },
        { scenario: '210s-paused-long-dictation', survived: true },
      ],
    },
  };
  assert.deepEqual(compareCoreEvalReports(base, cand), {
    dictionaryGateFalseBlockRateDeltaPp: -62.5,
    dictionaryMatchingRecallDeltaPp: 93.8,
    dictionaryMatchingTrapFprDeltaPp: 0,
    silenceAccuracyDeltaPp: 44.4,
    fanVoicedFalseRateDeltaPp: -96,
    longSpeech90sRefineCharsDeltaPct: -81.5,
    longSpeech150sTruncationEliminated: true,
    longSpeech210sSurvivalGained: true,
  });
});

test('core-eval CLI executes real offline voice-input-core suites end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-voice-bench-test-'));
  const outFile = path.join(tmpDir, 'report.json');
  try {
    const { stdout } = await execFile(
      process.execPath,
      [
        '--import',
        'tsx',
        path.join(REPO_ROOT, 'scripts', 'voice-input-benchmark.mjs'),
        'core-eval',
        '--latency-rounds',
        '5',
        '--out',
        outFile,
        '--json',
      ],
      { cwd: REPO_ROOT, maxBuffer: 4 * 1024 * 1024 },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.kind, 'voice-input-core-eval-benchmark');
    assert.ok(report.candidate.dictionaryGate.officialCasesTotal >= 100);
    assert.equal(report.candidate.dictionaryMatching.dictionaryEntries, 202);
    assert.equal(report.candidate.longSpeech.scenarios.length, 4);
    const persisted = JSON.parse(await fs.readFile(outFile, 'utf8'));
    assert.equal(persisted.kind, 'voice-input-core-eval-benchmark');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('fixture CLI preserves explicit --audio files on unsupported format, short duration, or missing path', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-voice-bench-audio-'));
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'voice-input-benchmark.mjs');
  const outFile = path.join(tmpDir, 'report.json');
  const mp3Path = path.join(tmpDir, 'sample.mp3');
  const mp3Bytes = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x10synthetic-mp3-payload');
  const shortWavPath = path.join(tmpDir, 'too-short.wav');
  const shortWavBytes = buildSyntheticWav({ durationMs: 100 });
  const wav24Path = path.join(tmpDir, 'sample-24bit.wav');
  const wav24Bytes = buildSyntheticWav({ bitsPerSample: 24, durationMs: 400 });
  const missingPath = path.join(tmpDir, 'missing.wav');
  const validWavPath = path.join(tmpDir, 'valid.wav');
  const validWavBytes = buildSyntheticWav({ durationMs: 400 });

  await fs.writeFile(mp3Path, mp3Bytes);
  await fs.writeFile(shortWavPath, shortWavBytes);
  await fs.writeFile(wav24Path, wav24Bytes);
  await fs.writeFile(validWavPath, validWavBytes);

  const runCli = (args) =>
    execFile(
      process.execPath,
      ['--import', BLOCK_DARWIN_SYNTH_IMPORT, '--import', 'tsx', scriptPath, ...args],
      { cwd: REPO_ROOT, maxBuffer: 4 * 1024 * 1024 },
    );

  try {
    await assert.rejects(
      runCli(['fixture', '--audio', mp3Path, '--out', outFile]),
      (error) => error.code !== 0 && /RIFF\/WAVE/.test(error.stderr),
    );
    assert.deepEqual(await fs.readFile(mp3Path), mp3Bytes);

    await assert.rejects(
      runCli(['fixture', '--audio', shortWavPath, '--out', outFile]),
      (error) => error.code !== 0 && /too short|250\s*ms/i.test(error.stderr),
    );
    assert.deepEqual(await fs.readFile(shortWavPath), shortWavBytes);

    await assert.rejects(
      runCli(['fixture', '--audio', wav24Path, '--out', outFile]),
      (error) => error.code !== 0 && /PCM16/.test(error.stderr),
    );
    assert.deepEqual(await fs.readFile(wav24Path), wav24Bytes);

    await assert.rejects(
      runCli(['fixture', '--audio', missingPath, '--out', outFile]),
      (error) => error.code !== 0 && /does not exist/i.test(error.stderr),
    );
    await assert.rejects(fs.access(missingPath));

    const { stdout } = await runCli(['fixture', '--audio', validWavPath, '--out', outFile, '--json']);
    const report = JSON.parse(stdout);
    assert.equal(report.kind, 'voice-input-fixture');
    assert.equal(report.audioPath, validWavPath);
    assert.equal(report.sampleRate, 16_000);
    assert.equal(report.durationMs, 400);
    assert.deepEqual(await fs.readFile(validWavPath), validWavBytes);

    await assert.rejects(
      runCli(['replay', '--audio', mp3Path, '--out', outFile]),
      (error) => error.code !== 0 && /RIFF\/WAVE/.test(error.stderr),
    );
    assert.deepEqual(await fs.readFile(mp3Path), mp3Bytes);

    await assert.rejects(
      runCli(['asr', '--audio', shortWavPath, '--base-url', 'https://127.0.0.1.invalid', '--out', outFile]),
      (error) => error.code !== 0 && /too short|250\s*ms/i.test(error.stderr),
    );
    assert.deepEqual(await fs.readFile(shortWavPath), shortWavBytes);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ensureFixture never deletes or replaces explicit or non-default audio paths', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-voice-bench-unit-'));
  const defaultFixturePath = path.join(tmpDir, 'managed-default', 'fixture.wav');
  const recordingPath = path.join(tmpDir, 'synthetic-recording.wav');
  const recordingBytes = buildSyntheticWav({ durationMs: 500 });
  const mp3Path = path.join(tmpDir, 'sample.mp3');
  const mp3Bytes = Buffer.from('ID3\x04\x00fake-mp3-data');
  const shortWavPath = path.join(tmpDir, 'too-short.wav');
  const shortWavBytes = buildSyntheticWav({ durationMs: 120 });
  const zeroWavPath = path.join(tmpDir, 'empty.wav');
  const zeroWavBytes = buildSyntheticWav({ durationMs: 0 });
  const wav24Path = path.join(tmpDir, 'sample-24bit.wav');
  const wav24Bytes = buildSyntheticWav({ bitsPerSample: 24, durationMs: 400 });
  const missingPath = path.join(tmpDir, 'missing.wav');
  const dirPath = path.join(tmpDir, 'not-a-file');
  const validPath = path.join(tmpDir, 'valid.wav');
  const validBytes = buildSyntheticWav({ durationMs: 350 });

  await fs.mkdir(path.dirname(defaultFixturePath), { recursive: true });
  await fs.mkdir(dirPath, { recursive: true });
  await fs.writeFile(recordingPath, recordingBytes);
  await fs.writeFile(mp3Path, mp3Bytes);
  await fs.writeFile(shortWavPath, shortWavBytes);
  await fs.writeFile(zeroWavPath, zeroWavBytes);
  await fs.writeFile(wav24Path, wav24Bytes);
  await fs.writeFile(validPath, validBytes);
  await fs.writeFile(defaultFixturePath, mp3Bytes);

  let recordingLookups = 0;
  let synthCalls = 0;
  const hooks = {
    defaultFixturePath,
    findLatestRecording: () => {
      recordingLookups += 1;
      return recordingPath;
    },
    synthesizeFixture: async () => {
      synthCalls += 1;
    },
  };

  try {
    await assert.rejects(
      ensureFixture(mp3Path, 'phrase', { ...hooks, explicitAudio: true }),
      /Only RIFF\/WAVE fixtures are supported/,
    );
    assert.deepEqual(await fs.readFile(mp3Path), mp3Bytes);

    await assert.rejects(
      ensureFixture(shortWavPath, 'phrase', { ...hooks, explicitAudio: true }),
      /Audio file is too short/,
    );
    assert.deepEqual(await fs.readFile(shortWavPath), shortWavBytes);

    await assert.rejects(
      ensureFixture(zeroWavPath, 'phrase', { ...hooks, explicitAudio: true }),
      /Audio file is too short \(0ms < 250ms\)/,
    );
    assert.deepEqual(await fs.readFile(zeroWavPath), zeroWavBytes);

    await assert.rejects(
      ensureFixture(wav24Path, 'phrase', { ...hooks, explicitAudio: true }),
      /Only PCM16 WAV fixtures are supported/,
    );
    assert.deepEqual(await fs.readFile(wav24Path), wav24Bytes);

    await assert.rejects(
      ensureFixture(missingPath, 'phrase', { ...hooks, explicitAudio: true }),
      /Audio file does not exist/,
    );
    await assert.rejects(fs.access(missingPath));

    await assert.rejects(
      ensureFixture(dirPath, 'phrase', { ...hooks, explicitAudio: true }),
      /Could not read audio file/,
    );
    assert.equal((await fs.stat(dirPath)).isDirectory(), true);

    await assert.rejects(
      ensureFixture(defaultFixturePath, 'phrase', { ...hooks, explicitAudio: true }),
      /Only RIFF\/WAVE fixtures are supported/,
    );
    assert.deepEqual(await fs.readFile(defaultFixturePath), mp3Bytes);

    await assert.rejects(
      ensureFixture(mp3Path, 'phrase', hooks),
      /Only RIFF\/WAVE fixtures are supported/,
    );
    assert.deepEqual(await fs.readFile(mp3Path), mp3Bytes);

    const parsedValid = await ensureFixture(validPath, 'phrase', { ...hooks, explicitAudio: true });
    assert.equal(Math.round(parsedValid.durationMs), 350);
    assert.deepEqual(await fs.readFile(validPath), validBytes);

    assert.equal(recordingLookups, 0);
    assert.equal(synthCalls, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ensureFixture still manages and rebuilds the default fixture when --audio is omitted', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-voice-bench-default-'));
  const defaultFixturePath = path.join(tmpDir, 'managed-default', 'fixture.wav');
  const recordingPath = path.join(tmpDir, 'synthetic-recording.wav');
  const recordingBytes = buildSyntheticWav({ durationMs: 500 });
  const synthBytes = buildSyntheticWav({ durationMs: 600 });
  const shortSynthBytes = buildSyntheticWav({ durationMs: 100 });

  await fs.mkdir(path.dirname(defaultFixturePath), { recursive: true });
  await fs.writeFile(recordingPath, recordingBytes);

  try {
    await fs.writeFile(defaultFixturePath, Buffer.from('corrupted-default-fixture'));
    let synthCalls = 0;
    const rebuiltFromRecording = await ensureFixture(defaultFixturePath, 'phrase', {
      explicitAudio: false,
      defaultFixturePath,
      findLatestRecording: () => recordingPath,
      synthesizeFixture: async () => {
        synthCalls += 1;
      },
    });
    assert.equal(Math.round(rebuiltFromRecording.durationMs), 500);
    assert.deepEqual(await fs.readFile(defaultFixturePath), recordingBytes);
    assert.equal(synthCalls, 0);

    let recordingLookups = 0;
    const reused = await ensureFixture(defaultFixturePath, 'phrase', {
      explicitAudio: false,
      defaultFixturePath,
      findLatestRecording: () => {
        recordingLookups += 1;
        return recordingPath;
      },
      synthesizeFixture: async () => {
        synthCalls += 1;
      },
    });
    assert.equal(Math.round(reused.durationMs), 500);
    assert.equal(recordingLookups, 0);
    assert.equal(synthCalls, 0);

    await fs.rm(defaultFixturePath, { force: true });
    const synthesized = await ensureFixture(defaultFixturePath, 'phrase', {
      explicitAudio: false,
      defaultFixturePath,
      findLatestRecording: () => null,
      synthesizeFixture: async (targetPath) => {
        synthCalls += 1;
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, synthBytes);
      },
    });
    assert.equal(Math.round(synthesized.durationMs), 600);
    assert.deepEqual(await fs.readFile(defaultFixturePath), synthBytes);
    assert.equal(synthCalls, 1);

    await fs.writeFile(defaultFixturePath, shortSynthBytes);
    await assert.rejects(
      ensureFixture(defaultFixturePath, 'phrase', {
        explicitAudio: false,
        defaultFixturePath,
        findLatestRecording: () => null,
        synthesizeFixture: async (targetPath) => {
          await fs.mkdir(path.dirname(targetPath), { recursive: true });
          await fs.writeFile(targetPath, shortSynthBytes);
        },
      }),
      /Could not generate a usable speech fixture/,
    );
    await assert.rejects(fs.access(defaultFixturePath));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
