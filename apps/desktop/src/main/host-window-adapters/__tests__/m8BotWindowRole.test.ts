import { expect, it } from 'vitest';
import { createM8BotWindowRole } from '../m8BotWindowRole';

it('binds a role to the original trusted document and pushes only to trusted full windows', () => {
  const sent: string[] = [];
  let document = 'first';
  let trusted = true;
  const ports = createM8BotWindowRole<string, string, { sender: string }>({
    mainWindow: () => 'main', isSecondary: w => w === 'second' || w === 'untrusted',
    isTrustedWindow: w => w !== 'untrusted', windowFromSender: sender => sender,
    assertTrustedSender() { if (!trusted) throw new Error('expired'); },
    documentOf: () => document, windows: () => ['main', 'tool', 'untrusted', 'second'],
    send: (w, channel, data) => sent.push([w, channel, data.revision].join('/')),
  });
  const main = ports.capture({ sender: 'main' });
  expect(main(document)).toBe('main');
  expect(ports.capture({ sender: 'second' })(document)).toBe('secondary');
  expect(ports.capture({ sender: 'tool' })(document)).toBe('other');
  expect(ports.capture({ sender: 'untrusted' })(document)).toBeNull();
  expect(main('foreign')).toBeNull();
  document = 'next';
  expect(main('first')).toBeNull();
  trusted = false;
  expect(() => ports.capture({ sender: 'main' })).toThrow('expired');
  const payload = { owner: { dataOwnerId: 'A', generation: 1 }, instanceId: 'test', revision: 8 };
  ports.publish(payload, () => {});
  expect(sent).toEqual(['main/maker:bot-read-state:changed/8', 'second/maker:bot-read-state:changed/8']);
  expect(() => ports.publish(payload, () => { throw new Error('retired'); })).toThrow('retired');
  expect(sent).toHaveLength(2);
});
