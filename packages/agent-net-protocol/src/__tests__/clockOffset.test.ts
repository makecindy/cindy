import { afterEach, expect, it, vi } from 'vitest';
import {
  AGENT_NET_CLOCK_OFFSET_CLEAR_MS,
  AGENT_NET_CLOCK_OFFSET_ENABLE_MS,
  AgentNetClockOffsetStore,
  extractDateHeader,
  normalizeAgentNetClockOffsetKey,
} from '../clockOffset.js';

afterEach(() => vi.useRealTimers());

it('applies 30s enable / 15s clear hysteresis and escapes the 15s-30s dead zone after clock jumps', () => {
  let localNow = new Date('2026-12-23T00:00:00.000Z').getTime();
  const store = new AgentNetClockOffsetStore(() => localNow);
  const relay = 'https://relay.example.test';

  expect(store.syncFromDateHeader(relay, new Date(localNow - AGENT_NET_CLOCK_OFFSET_ENABLE_MS).toUTCString(), 0)).toBe(false);
  expect(store.offsetMs(relay)).toBe(0);

  expect(store.syncFromDateHeader(relay, new Date(localNow - 135_000).toUTCString(), 0)).toBe(true);
  expect(store.offsetMs(relay)).toBe(-135_000);
  expect(store.proofNow(relay)).toBe(localNow - 135_000);

  expect(store.syncFromDateHeader(relay, new Date(localNow - 130_000).toUTCString(), -135_000)).toBe(false);
  expect(store.offsetMs(relay)).toBe(-130_000);

  expect(store.syncFromDateHeader(relay, new Date(localNow - 20_000).toUTCString(), -130_000)).toBe(true);
  expect(store.offsetMs(relay)).toBe(0);

  store.seed(relay, -25_000);
  expect(store.syncFromDateHeader(relay, new Date(localNow - 20_000).toUTCString(), -25_000)).toBe(false);
  expect(store.offsetMs(relay)).toBe(-25_000);

  expect(store.syncFromDateHeader(relay, new Date(localNow - AGENT_NET_CLOCK_OFFSET_CLEAR_MS).toUTCString(), -25_000)).toBe(true);
  expect(store.offsetMs(relay)).toBe(0);
  expect(store.size()).toBe(0);

  localNow += 10_000;
  expect(store.syncFromDateHeader(relay, new Date(localNow + 120_000).toUTCString(), 0)).toBe(true);
  expect(store.offsetMs(relay)).toBe(120_000);
  expect(store.proofNow(relay)).toBe(localNow + 120_000);
});

it('detects concurrent cold-start divergence relative to signedOffsetMs', () => {
  const localNow = new Date('2026-12-23T01:00:00.000Z').getTime();
  const store = new AgentNetClockOffsetStore(() => localNow);
  const relay = 'https://concurrent.example.test';
  const serverDate = new Date(localNow - 135_000).toUTCString();

  expect(store.syncFromDateHeader(relay, serverDate, 0)).toBe(true);
  expect(store.hasDiverged(relay, 0)).toBe(true);
  expect(store.syncFromDateHeader(relay, serverDate, 0)).toBe(true);
  expect(store.syncFromDateHeader(relay, serverDate, -135_000)).toBe(false);
});

it('normalizes relay keys, isolates origins/paths, caps LRU at 64 entries, and ignores invalid Date headers', () => {
  const localNow = new Date('2026-12-23T02:00:00.000Z').getTime();
  const store = new AgentNetClockOffsetStore(() => localNow);

  expect(normalizeAgentNetClockOffsetKey('HTTPS://Relay.Example.Test:443/prefix///')).toBe('https://relay.example.test/prefix');
  expect(normalizeAgentNetClockOffsetKey('https://relay.example.test:8443/prefix')).toBe('https://relay.example.test:8443/prefix');

  const skewedDate = new Date(localNow - 90_000).toUTCString();
  expect(store.syncFromDateHeader('HTTPS://Relay.Example.Test:443///', skewedDate)).toBe(true);
  expect(store.offsetMs('https://relay.example.test')).toBe(-90_000);
  expect(store.offsetMs('https://relay.example.test:8443')).toBe(0);
  expect(store.offsetMs('https://relay.example.test/other')).toBe(0);

  expect(store.syncFromDateHeader('https://invalid.example.test', null)).toBe(false);
  expect(store.syncFromDateHeader('https://invalid.example.test', 'not-a-date')).toBe(false);
  expect(store.syncFromDateHeader('https://invalid.example.test', new Date(0).toUTCString())).toBe(false);
  expect(store.offsetMs('https://invalid.example.test')).toBe(0);

  store.clear();
  for (let i = 0; i < 64; i++) {
    store.seed(`https://relay-${i}.example.test`, -60_000);
  }
  expect(store.size()).toBe(64);
  expect(store.offsetMs('https://relay-0.example.test')).toBe(-60_000);
  store.seed('https://relay-64.example.test', -60_000);
  expect(store.size()).toBe(64);
  expect(store.offsetMs('https://relay-0.example.test')).toBe(-60_000);
  expect(store.offsetMs('https://relay-1.example.test')).toBe(0);
  expect(store.offsetMs('https://relay-64.example.test')).toBe(-60_000);
});

it('extracts Date header from Headers instances and plain header records', () => {
  const sample = 'Wed, 23 Dec 2026 02:00:00 GMT';
  expect(extractDateHeader(new Headers({ Date: sample }))).toBe(sample);
  expect(extractDateHeader({ Date: sample })).toBe(sample);
  expect(extractDateHeader({ date: [sample, 'ignored'] })).toBe(sample);
  expect(extractDateHeader({ 'x-other': '1' })).toBeNull();
  expect(extractDateHeader(undefined)).toBeNull();
});
