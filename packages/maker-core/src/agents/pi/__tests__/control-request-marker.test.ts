import { describe, expect, it } from 'vitest';

import { createControlRequestMarker } from '../control-request-marker.js';

const REQUEST_ID = '3f1a2b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';

describe('control request marker', () => {
  it('carries the request id on the text and reads it back', () => {
    const marker = createControlRequestMarker();
    const marked = marker.append('check the billing totals', REQUEST_ID);
    expect(marked.startsWith('check the billing totals')).toBe(true);
    expect(marker.strip(marked)).toBe('check the billing totals');
  });

  it('refuses an id that is not a request id', () => {
    const marker = createControlRequestMarker();
    expect(marker.append('check the billing totals', 'not-an-id')).toBe('check the billing totals');
    expect(marker.append('check the billing totals', undefined)).toBe('check the billing totals');
  });

  it('takes the marker off a user message and reports the id on it', () => {
    const marker = createControlRequestMarker();
    const message = { role: 'user', content: marker.append('check the billing totals', REQUEST_ID) };
    const finalized = marker.finalizeEchoMessage(message);
    expect(finalized?.content).toBe('check the billing totals');
    expect(finalized?.cindyControlRequestId).toBe(REQUEST_ID);
  });

  it('takes the marker off the last text part of a message', () => {
    const marker = createControlRequestMarker();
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
    const marker = createControlRequestMarker();
    const message = {
      role: 'user',
      content: marker.append('check the billing totals', REQUEST_ID).replace('\n', ''),
    };
    const finalized = marker.finalizeEchoMessage(message);
    expect(finalized?.content).toBe('check the billing totals');
    expect(finalized?.cindyControlRequestId).toBe(REQUEST_ID);
  });

  it('leaves a message without a marker alone', () => {
    const marker = createControlRequestMarker();
    const message = { role: 'user', content: 'check the billing totals' };
    expect(marker.finalizeEchoMessage(message)).toBeUndefined();
    expect(message.content).toBe('check the billing totals');
  });

  it('reads the id of a child event and leaves no marker in it', () => {
    const marker = createControlRequestMarker();
    const finalized = marker.finalizeEchoMessage({ role: 'user', content: marker.append('check the billing totals', REQUEST_ID) });
    const event = { type: 'message_end', message: finalized };
    expect(marker.takeFromEvent(event)).toBe(REQUEST_ID);
    expect(event.message?.cindyControlRequestId).toBeUndefined();
    expect(event.message?.content).toBe('check the billing totals');
  });

  it('reads the id from a message that still carries the marker', () => {
    const marker = createControlRequestMarker();
    const event = {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: marker.append('check the billing totals', REQUEST_ID) }] },
    };
    expect(marker.takeFromEvent(event)).toBe(REQUEST_ID);
    expect(event.message.content[0].text).toBe('check the billing totals');
  });

  it('leaves an assistant message alone', () => {
    const marker = createControlRequestMarker();
    const event = {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: marker.append('check the billing totals', REQUEST_ID) }] },
    };
    expect(marker.takeFromEvent(event)).toBeUndefined();
  });
});
