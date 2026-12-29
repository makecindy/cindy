import { describe, expect, it } from 'vitest';

import type { UserMessage } from '../../types/common.js';
import { formatManagedImageReferences } from './managed-image-reference.js';

describe('formatManagedImageReferences', () => {
  it('numbers references by original image order and emits JSON-safe metadata', () => {
    const firstManagedUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const secondManagedUrl = 'xdt-image://session/second%20image.png';
    const content: UserMessage['content'] = [
      { type: 'image', path: '/tmp/unmanaged.png' },
      { type: 'text', text: 'Edit the last two images' },
      { type: 'image', path: '/tmp/first.png', managedUrl: firstManagedUrl },
      { type: 'image', path: '/tmp/second.png', managedUrl: secondManagedUrl },
    ];

    const formatted = formatManagedImageReferences(content);

    expect(formatted).toContain(JSON.stringify({ image: 2, uri: firstManagedUrl }));
    expect(formatted).toContain(JSON.stringify({ image: 3, uri: secondManagedUrl }));
    expect(formatted).not.toContain(JSON.stringify({ image: 1 }));
  });

  it('does not add metadata when the turn has no Host-managed image identity', () => {
    expect(formatManagedImageReferences('plain text')).toBe('');
    expect(formatManagedImageReferences([
      { type: 'image', path: '/tmp/unmanaged.png' },
      { type: 'text', text: 'Describe it' },
    ])).toBe('');
  });

  it('guides agents to resolve original full-resolution bytes via media resolve_local_path without leaking paths', () => {
    const firstManagedUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const secretHostPath = '/Users/alice/Library/Application Support/Cindy/cindy-media/blobs/bb/original.png';
    const content: UserMessage['content'] = [
      { type: 'image', path: '/tmp/unmanaged-resized.png' },
      { type: 'image', path: secretHostPath, managedUrl: firstManagedUrl },
      { type: 'text', text: 'Embed the original image into HTML' },
    ];

    const formatted = formatManagedImageReferences(content, { resizedImageNumbers: [1, 2, 2] });

    expect(formatted).toContain(JSON.stringify({ image: 2, uri: firstManagedUrl }));
    expect(formatted).toContain('resolve_local_path');
    expect(formatted).toContain('downscaled');
    expect(formatted).toContain('Downscaled vision preview images in this turn');
    expect(formatted).toContain(': 2.');
    expect(formatted).not.toContain(': 1');
    expect(formatted).not.toContain(secretHostPath);
    expect(formatted).not.toContain('/tmp/unmanaged-resized.png');
  });
});
