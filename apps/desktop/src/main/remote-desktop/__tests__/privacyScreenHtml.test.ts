import { describe, expect, it } from 'vitest';

import { privacyScreenHtml } from '../privacyScreenHtml';

const cover = `cindy-media://client-wallpaper/${'a'.repeat(64)}.webp`;

describe('privacy screen artwork', () => {
  it('keeps the bundled cover free of app media', () => {
    const html = privacyScreenHtml('status', 'hint');
    expect(html).toContain('class="hero"');
    expect(html).not.toContain('class="photo"');
    expect(html).not.toContain(cover);
  });

  it('shows the selected wallpaper behind the status line', () => {
    const html = privacyScreenHtml('status', 'hint', cover);
    expect(html).toContain('<body class="photo">');
    expect(html).toContain(`background-image:url('${cover}')`);
    expect(html).toContain('class="scrim"');
    expect(html).toContain('class="wordmark"');
    expect(html).toContain("img-src data: cindy-media:");
  });

  it('ignores anything that is not a published client-wallpaper webp', () => {
    for (const value of ['file:///etc/passwd', 'https://example.com/a.webp', 'cindy-media://blobs/x.webp']) {
      const html = privacyScreenHtml('status', 'hint', value);
      expect(html).not.toContain('class="photo"');
      expect(html).not.toContain(value);
    }
  });
});
