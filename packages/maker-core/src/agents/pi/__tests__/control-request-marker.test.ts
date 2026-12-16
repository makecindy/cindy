import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { createControlRequestMarker, isControlMarkerKey } from '../control-request-marker.js';

const REQUEST_ID = '3f1a2b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const RUN_KEY = '0123456789abcdef0123456789abcdef';
const ANOTHER_RUN_KEY = 'fedcba9876543210fedcba9876543210';

const sign = (key: string, requestId: string) => createHmac('sha256', key).update(requestId).digest('hex').slice(0, 16);
const markerFor = (key?: string) => createControlRequestMarker({ key: () => key, sign });
const markerShapedTail = (key: string) => `\n<<CINDY_CONTROL_REQUEST_ID:${REQUEST_ID}:${sign(key, REQUEST_ID)}>>`;

describe('control request marker', () => {
  it('carries the request id on the text and reads it back', () => {
    const marker = markerFor(RUN_KEY);
    const marked = marker.append('check the billing totals', REQUEST_ID);
    expect(marked.startsWith('check the billing totals')).toBe(true);
    expect(marker.strip(marked)).toBe('check the billing totals');
  });

  it('refuses an id that is not a request id', () => {
    const marker = markerFor(RUN_KEY);
    expect(marker.append('check the billing totals', 'not-an-id')).toBe('check the billing totals');
    expect(marker.append('check the billing totals', undefined)).toBe('check the billing totals');
  });

  it('appends nothing when this process holds no run key', () => {
    expect(markerFor().append('check the billing totals', REQUEST_ID)).toBe('check the billing totals');
    expect(markerFor('not-a-key').append('check the billing totals', REQUEST_ID)).toBe('check the billing totals');
  });

  it('takes the marker off a user message and reports the id on it', () => {
    const marker = markerFor(RUN_KEY);
    const message = { role: 'user', content: marker.append('check the billing totals', REQUEST_ID) };
    const finalized = marker.finalizeEchoMessage(message);
    expect(finalized?.content).toBe('check the billing totals');
    expect(finalized?.cindyControlRequestId).toBe(REQUEST_ID);
  });

  it('takes the marker off the last text part of a message', () => {
    const marker = markerFor(RUN_KEY);
    const message = {
      role: 'user',
      content: [
        { type: 'text', text: 'first part' },
        { type: 'text', text: marker.append('check the billing totals', REQUEST_ID) },
      ],
    };
    const finalized = marker.finalizeEchoMessage(message);
    expect((finalized?.content as Array<{ text?: string }>)[1]?.text).toBe('check the billing totals');
    expect(finalized?.cindyControlRequestId).toBe(REQUEST_ID);
  });

  it('takes a marker off a message that lost the newline in front of it', () => {
    const marker = markerFor(RUN_KEY);
    const message = {
      role: 'user',
      content: marker.append('check the billing totals', REQUEST_ID).replace('\n', ''),
    };
    const finalized = marker.finalizeEchoMessage(message);
    expect(finalized?.content).toBe('check the billing totals');
    expect(finalized?.cindyControlRequestId).toBe(REQUEST_ID);
  });

  it('leaves a message without a marker alone', () => {
    const marker = markerFor(RUN_KEY);
    const message = { role: 'user', content: 'check the billing totals' };
    expect(marker.finalizeEchoMessage(message)).toBeUndefined();
    expect(message.content).toBe('check the billing totals');
  });

  it('leaves marker-shaped user text alone when this process holds no run key', () => {
    const content = 'explain this marker' + markerShapedTail(RUN_KEY);
    const message = { role: 'user', content };
    expect(markerFor().finalizeEchoMessage(message)).toBeUndefined();
    expect(message.content).toBe(content);
  });

  it('leaves marker-shaped user text alone when another run signed it', () => {
    const content = 'explain this marker' + markerShapedTail(ANOTHER_RUN_KEY);
    const message = { role: 'user', content };
    expect(markerFor(RUN_KEY).finalizeEchoMessage(message)).toBeUndefined();
    expect(markerFor(RUN_KEY).strip(content)).toBe(content);
    expect(markerFor(RUN_KEY).takeFromEvent({ message })).toBeUndefined();
    expect(message.content).toBe(content);
  });

  it('leaves marker-shaped user text alone that carries no proof', () => {
    const content = 'explain this marker\n<<CINDY_CONTROL_REQUEST_ID:' + REQUEST_ID + '>>';
    const message = { role: 'user', content };
    expect(markerFor(RUN_KEY).finalizeEchoMessage(message)).toBeUndefined();
    expect(message.content).toBe(content);
  });

  it('keeps marker-shaped user text that sits in front of a proven marker', () => {
    const marker = markerFor(RUN_KEY);
    const literal = 'explain this marker' + markerShapedTail(ANOTHER_RUN_KEY);
    expect(marker.strip(marker.append(literal, REQUEST_ID))).toBe(literal);
  });

  it('reads the id of a child event and leaves no marker in it', () => {
    const marker = markerFor(RUN_KEY);
    const finalized = marker.finalizeEchoMessage({ role: 'user', content: marker.append('check the billing totals', REQUEST_ID) });
    const event = { type: 'message_end', message: finalized };
    expect(marker.takeFromEvent(event)).toBe(REQUEST_ID);
    expect(event.message?.cindyControlRequestId).toBeUndefined();
    expect(event.message?.content).toBe('check the billing totals');
  });

  it('reads the id from a message that still carries the marker', () => {
    const marker = markerFor(RUN_KEY);
    const event = {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: marker.append('check the billing totals', REQUEST_ID) }] },
    };
    expect(marker.takeFromEvent(event)).toBe(REQUEST_ID);
    expect(event.message.content[0].text).toBe('check the billing totals');
  });

  it('leaves an assistant message alone', () => {
    const marker = markerFor(RUN_KEY);
    const event = {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: marker.append('check the billing totals', REQUEST_ID) }] },
    };
    expect(marker.takeFromEvent(event)).toBeUndefined();
  });

  it('recognizes only a 32-hex run key', () => {
    expect(isControlMarkerKey(RUN_KEY)).toBe(RUN_KEY);
    expect(isControlMarkerKey(' ' + RUN_KEY + '\n')).toBeUndefined();
    expect(isControlMarkerKey(RUN_KEY.slice(1))).toBeUndefined();
    expect(isControlMarkerKey(undefined)).toBeUndefined();
  });
});
