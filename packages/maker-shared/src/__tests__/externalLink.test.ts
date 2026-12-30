import { describe, expect, it } from 'vitest';
import { describeExternalLink, externalLinkLabel, GITHUB_RESERVED_OWNERS } from '../externalLink';

describe('externalLinkLabel', () => {
  it.each([
    ['https://github.com/makecindy/cindy/pull/13638', 'makecindy/cindy#13638'],
    ['https://www.github.com/makecindy/cindy/pull/13638/files', 'makecindy/cindy#13638'],
    ['https://github.com/makecindy/cindy/issues/7671', 'makecindy/cindy#7671'],
    ['https://github.com/makecindy/cindy/discussions/12', 'makecindy/cindy#12'],
    ['https://github.com/makecindy/cindy/commit/59acc54cbf7d088fa348f39ca8daca745fb65466', 'makecindy/cindy@59acc54'],
    [
      'https://github.com/makecindy/cindy/blob/main/apps/desktop/src/renderer/components/chat/PrLinkHoverPopover.tsx#L50-L60',
      'makecindy/cindy/PrLinkHoverPopover.tsx:50-60',
    ],
    ['https://github.com/makecindy/cindy/tree/main/apps/mobile', 'makecindy/cindy/mobile/'],
    ['https://github.com/makecindy/cindy/releases/tag/v1.2.0', 'makecindy/cindy@v1.2.0'],
    ['https://github.com/makecindy/cindy', 'makecindy/cindy'],
    ['https://github.com/makecindy/cindy.git', 'makecindy/cindy'],
    ['https://github.com/integrations/terraform-provider-github', 'integrations/terraform-provider-github'],
    ['https://github.com/customer-stories/duolingo', 'github.com/customer-stories/duolingo'],
    ['https://github.com/settings/tokens', 'github.com/settings/tokens'],
    ['https://github.com/events/universe', 'github.com/events/universe'],
    ['https://github.com/codespaces/new', 'github.com/codespaces/new'],
    ['https://github.com/user-attachments/assets/abc-123', 'github.com/user-attachments/assets/abc-123'],
    ['https://github.com/copilot/c/chat-123', 'github.com/copilot/c/chat-123'],
    ['https://github.com/makecindy/cindy/pulls?q=is%3Aopen', 'github.com/makecindy/cindy/pulls'],
    ['https://www.example.com/', 'example.com'],
    ['http://localhost:5173/a', 'localhost:5173/a'],
    [
      'https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/about-pull-request-reviews?tool=webui#about-pull-request-reviews',
      'docs.github.com/en/…/about-pull-request-reviews',
    ],
    ['https://zh.wikipedia.org/wiki/%E9%93%BE%E6%8E%A5', 'zh.wikipedia.org/wiki/链接'],
  ])('%s → %s', (url, label) => {
    const info = describeExternalLink(url);
    expect(info).not.toBeNull();
    expect(externalLinkLabel(info!)).toBe(label);
  });

  it('keeps labels short and never describes non-web or credentialed links', () => {
    const long = describeExternalLink(`https://example.com/${'a'.repeat(120)}`);
    expect(Array.from(externalLinkLabel(long!)).length).toBeLessThanOrEqual(48);
    expect(describeExternalLink('cindy://session/abc')).toBeNull();
    expect(describeExternalLink('mailto:a@example.com')).toBeNull();
    expect(describeExternalLink('https://user:pw@github.com/o/r')).toBeNull();
    expect(describeExternalLink('not a url')).toBeNull();
    expect(GITHUB_RESERVED_OWNERS.has('events')).toBe(true);
    expect(GITHUB_RESERVED_OWNERS.has('user-attachments')).toBe(true);
    expect(GITHUB_RESERVED_OWNERS.has('copilot')).toBe(true);
    expect(GITHUB_RESERVED_OWNERS.has('customer-stories')).toBe(true);
    expect(GITHUB_RESERVED_OWNERS.has('actions')).toBe(false);
    expect(GITHUB_RESERVED_OWNERS.has('integrations')).toBe(false);
    expect(GITHUB_RESERVED_OWNERS.has('watching')).toBe(false);
  });
});
