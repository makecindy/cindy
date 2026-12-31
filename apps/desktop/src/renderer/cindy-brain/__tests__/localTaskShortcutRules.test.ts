// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
vi.mock('../../../main/cindy-brain/cardStoreDb.js', () => ({ getGhostCard: vi.fn(), upsertGhostCard: vi.fn() }));
vi.mock('../../../main/device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: vi.fn(), isDataOwnerBroadcastScopeCurrent: vi.fn(), tapWindowBroadcast: vi.fn(), getSafeDataOwnerPushStamp: vi.fn(),
}));
import { markGhostCardSuperseded } from '@cindy/maker-shared/ghost-card-form';
import { projectGhostCardActions } from '../../../main/cindy-brain/cardRemoteResource';
import { sanitizeGhostCardHtml } from '../../../main/cindy-brain/cardSanitizer';
import { taskShortcutLabel } from '../taskShortcuts';
import { readCardTaskShortcut } from '../useLocalTaskShortcuts';

const play = '<button data-ghost-action="play" data-ghost-task-shortcut="gamepad" data-ghost-task-shortcut-title="A &amp; B">Play</button>';
const form = JSON.stringify([{ name: 'body', label: 'Message', value: 'Saved' }]).replace(/"/g, '&quot;');

it.each([
  ['a plain button', play, 'Play · A & B'],
  ['an accessible name', play.replace('<button', '<button aria-label="Start"'), 'Start · A & B'],
  ['nested text', play.replace('>Play<', '><b>Play</b> now<'), 'Play now · A & B'],
  ['a title matching the label', play.replace('A &amp; B', 'Play'), 'Play'],
  ['the first of two shortcuts', play + play.replace('"play"', '"wall"').replace('>Play<', '>Review<'), 'Play · A & B'],
  ['an unknown icon', play.replace('gamepad', 'custom'), null],
  ['a repeated action', play + '<button data-ghost-action="play">Again</button>', null],
  ['a form card', `<div data-ghost-form="${form}">Message</div>${play}`, null],
  ...['disabled', 'data-ghost-prompt=""', 'data-ghost-submit="true"', 'data-ghost-model-select=""',
    'data-ghost-link="https://example.com"', 'data-ghost-toggle="on"', 'data-ghost-disclosure="open"']
    .map(attr => [attr, play.replace('<button', `<button ${attr}`), null] as const),
] as const)('reads the same shortcut on this computer as from another one: %s', (_name, html, label) => {
  const card = sanitizeGhostCardHtml(html);
  if (!card.ok) throw new Error(card.reason);
  const remote = projectGhostCardActions(card.html, false).find(item => item.taskShortcut);
  const local = readCardTaskShortcut(card.html);
  expect(local?.label ?? null).toBe(label);
  expect(local).toEqual(remote ? {
    actionId: remote.id, icon: remote.taskShortcut!.icon, label: taskShortcutLabel(remote.label, remote.taskShortcut!),
  } : null);
});

it('drops the shortcut once a newer card replaces this one', () => {
  const html = markGhostCardSuperseded(play, 'newer');
  expect(readCardTaskShortcut(html)).toBeNull();
  expect(projectGhostCardActions(html, false).some(item => item.taskShortcut)).toBe(false);
});
