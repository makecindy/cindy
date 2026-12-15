// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PartnerTaskDoneVisit } from '../PartnerTaskDoneVisit';
import { getPartnerTaskDoneAckMap, resetPartnerTaskDoneAckForTests } from '../partnerTaskDoneAckStore';
import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';

const h = vi.hoisted(() => ({
  ready: false, completions: [] as string[], cindyIds: new Set<string>(),
}));
vi.mock('../useCompanionNestedTasks', () => ({ useCompanionNestedTasks: () => ({ nestedTasksByPartner: new Map([
  ['visit', { initialSnapshotReady: h.ready, unreadDoneKeys: h.completions }],
]) }) }));
vi.mock('../botGroupStore', () => ({ useBotGroupList: () => ({ groups: [] }) }));
vi.mock('../useRemoteBots', () => ({ useRemoteCindyIds: () => h.cindyIds }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({ enabled: false, actors: [] }) }));

beforeEach(() => {
  window.localStorage.clear();
  resetPartnerTaskDoneAckForTests();
  setDataOwnerGeneration('visit-owner');
  h.ready = false;
  h.completions = [];
  h.cindyIds = new Set();
});
afterEach(cleanup);
const bot = { id: 'partner', name: 'Partner', sessionId: 'main-chat' };
const acknowledged = (completion: string, key = JSON.stringify([null, 'partner'])) =>
  Boolean(getPartnerTaskDoneAckMap(getDataOwnerGeneration().dataOwnerId)[partnerTaskDoneAckKey(key, completion)]);

it('waits for hydration once and leaves later results unread across sidebar mount changes', () => {
  function Scene({ sidebar }: { sidebar: boolean }) {
    return <><PartnerTaskDoneVisit bot={bot} />{sidebar && <aside>Sidebar</aside>}</>;
  }
  const view = render(<Scene sidebar={false} />);
  h.completions = ['initial'];
  view.rerender(<Scene sidebar={false} />);
  expect(acknowledged('initial')).toBe(false);
  h.ready = true;
  view.rerender(<Scene sidebar={false} />);
  expect(acknowledged('initial')).toBe(true);
  h.completions = ['initial', 'later'];
  view.rerender(<Scene sidebar={true} />);
  view.rerender(<Scene sidebar={false} />);
  view.rerender(<Scene sidebar={true} />);
  expect(acknowledged('later')).toBe(false);
});

it('consumes a ready empty visit and only confirms again on an actual conversation revisit', () => {
  h.ready = true;
  const view = render(<PartnerTaskDoneVisit bot={bot} />);
  h.completions = ['later'];
  view.rerender(<PartnerTaskDoneVisit bot={bot} />);
  expect(acknowledged('later')).toBe(false);
  view.unmount();
  render(<PartnerTaskDoneVisit bot={bot} />);
  expect(acknowledged('later')).toBe(true);
});

it('resets the visit for a different conversation or owner generation', () => {
  h.ready = true;
  h.completions = ['initial'];
  const view = render(<PartnerTaskDoneVisit bot={bot} />);
  h.completions = ['other-chat'];
  view.rerender(<PartnerTaskDoneVisit bot={{ ...bot, sessionId: 'other-main-chat' }} />);
  expect(acknowledged('other-chat')).toBe(true);
  h.completions = ['new-owner'];
  act(() => setDataOwnerGeneration('other-visit-owner'));
  expect(acknowledged('new-owner')).toBe(true);
  expect(getPartnerTaskDoneAckMap('visit-owner')[partnerTaskDoneAckKey(JSON.stringify([null, 'partner']), 'new-owner')]).toBeUndefined();
});

it('does not restart an already consumed visit when Cindy identity is normalized later', () => {
  h.ready = true;
  const view = render(<PartnerTaskDoneVisit bot={bot} />);
  h.cindyIds = new Set(['partner']);
  h.completions = ['later'];
  view.rerender(<PartnerTaskDoneVisit bot={bot} />);
  expect(Object.keys(getPartnerTaskDoneAckMap('visit-owner'))).toEqual([]);
});
