import { describe, expect, it } from 'vitest';
import { buildRelayJoinLink, parseRelayJoinLink } from '../selfHostedRelay';

const CODE = 'A'.repeat(43);
const OWNER = 'Q'.repeat(43);
const SECRET = 'C'.repeat(43);
const keys = { ownerPublicKey: OWNER, pairSecret: SECRET };
const keyQuery = `&o=${OWNER}&s=${SECRET}`;

describe('relay join links', () => {
  it('round-trips the optional V2 code without changing the original V1 code or allowing malformed V2 data', () => {
    const link = buildRelayJoinLink({ baseUrl: 'http://192.168.1.20:47820', code: CODE, ...keys, app: 'cindy', agentNetCode: 'a'.repeat(32) });
    expect(parseRelayJoinLink(link)).toEqual({ baseUrl: 'http://192.168.1.20:47820', code: CODE, ...keys, agentNetCode: 'a'.repeat(32) });
    expect(parseRelayJoinLink(link.replace('a'.repeat(32), 'invalid'))).toBeNull();
  });
  it('round-trips through every app scheme and the router path form', () => {
    for (const app of ['cindy', 'cindycn', 'cindydev'] as const) {
      const link = buildRelayJoinLink({ baseUrl: 'http://192.168.1.20:47820/', code: CODE, ...keys, app });
      expect(link.startsWith(`${app}://relay/join?`)).toBe(true);
      expect(parseRelayJoinLink(link)).toEqual({ baseUrl: 'http://192.168.1.20:47820', code: CODE, ...keys });
      expect(parseRelayJoinLink(link.slice(link.indexOf('/relay/join')))).toEqual({
        baseUrl: 'http://192.168.1.20:47820',
        code: CODE,
        ...keys,
      });
    }
    expect(parseRelayJoinLink(buildRelayJoinLink({ baseUrl: 'https://relay.example.com/cindy', code: CODE, ...keys, app: 'cindy' })))
      .toEqual({ baseUrl: 'https://relay.example.com/cindy', code: CODE, ...keys });
  });

  it.each([
    ['non-http relay address', `cindy://relay/join?u=${encodeURIComponent('file:///etc/passwd')}&c=${CODE}${keyQuery}`],
    ['credentials embedded in the address', `cindy://relay/join?u=${encodeURIComponent('http://user:pw@10.0.0.2')}&c=${CODE}${keyQuery}`],
    ['address pointing inside the API', `cindy://relay/join?u=${encodeURIComponent('http://10.0.0.2/api/device-link')}&c=${CODE}${keyQuery}`],
    ['unknown app scheme', `evil://relay/join?u=${encodeURIComponent('http://10.0.0.2')}&c=${CODE}${keyQuery}`],
    ['join code too short', `cindy://relay/join?u=${encodeURIComponent('http://10.0.0.2')}&c=short${keyQuery}`],
    ['missing join code', `cindy://relay/join?u=${encodeURIComponent('http://10.0.0.2')}${keyQuery}`],
    ['missing owner key and pairing secret', `cindy://relay/join?u=${encodeURIComponent('http://10.0.0.2')}&c=${CODE}`],
    ['other deep link', `cindy://provider-share/join?u=${encodeURIComponent('http://10.0.0.2')}&c=${CODE}${keyQuery}`],
  ])('rejects %s', (_label, link) => {
    expect(parseRelayJoinLink(link)).toBeNull();
  });
});
