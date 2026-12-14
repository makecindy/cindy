import { expect, it } from 'vitest';
import { INBOUND_CLOCK_US, wakePlan } from '@cindy/agent-net-core/node';

it.each([
  { name: 'a wake that is already due', delayUs: 0, granularityUs: 16_000, fine: true, sinceInboundUs: 0, plan: 'now' },
  { name: 'a long wait: the timer, one granularity early', delayUs: 50_000, granularityUs: 16_000, fine: true, sinceInboundUs: Infinity, plan: 35 },
  { name: 'a short wait the connection can afford to miss: the timer', delayUs: 300, granularityUs: 16_000, fine: false, sinceInboundUs: Infinity, plan: 1 },
  { name: 'a short wait it cannot miss, no packets arriving (start of a burst)', delayUs: 300, granularityUs: 16_000, fine: true, sinceInboundUs: Infinity, plan: 'poll' },
  { name: 'the same wait while packets keep arriving: their arrival drives the core', delayUs: 300, granularityUs: 16_000, fine: true, sinceInboundUs: 500, plan: 1 },
  { name: 'arrivals stopped for the clock window: back to polling', delayUs: 300, granularityUs: 16_000, fine: true, sinceInboundUs: INBOUND_CLOCK_US, plan: 'poll' },
  { name: 'an accurate timer (macOS, Linux) with packets arriving', delayUs: 300, granularityUs: 1_000, fine: true, sinceInboundUs: 500, plan: 1 },
])('waits for the core\'s next wake: $name', ({ delayUs, granularityUs, fine, sinceInboundUs, plan }) => {
  expect(wakePlan(delayUs, granularityUs, () => fine, sinceInboundUs)).toBe(plan);
});
