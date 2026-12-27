// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IssueConfirmBridge } from '../../../../main/github-issue/issueConfirmBridge';
import { submitGithubIssueWithConfirm } from '../../../../main/github-issue/githubIssueSubmitService';
import { mergeIssues } from '../../../../main/github-issue/myIssuesService';
import type { IssueReceipt, SubmittedIssueRecord } from '../../../../shared/myIssues';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { IssueConfirmCard } from '../../cc-agent/IssueConfirmCard';
import { IssueReceiptHost } from '../IssueReceiptHost';
import { MyIssueList } from '../MyIssueList';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setDataOwnerGeneration(null, 0);
});

describe.each(['platform', 'github-user'] as const)(
  'shows %s results independently of tool lifetime',
  (kind) => {
    it.each([
      'normal',
      'late',
      'cancel',
      'expired',
      'failed',
      'unknown',
      'invalid',
      'switch',
      'before',
      'stale',
    ])('%s', async (scenario) => {
      vi.useFakeTimers();
      setDataOwnerGeneration('a', 1);
      const records: SubmittedIssueRecord[] = [];
      const openExternal = vi.fn();
      const stamp = { dataOwnerId: 'a', ownerGeneration: 1 };
      let receive: (receipt: IssueReceipt, stamp: unknown) => void;
      vi.stubGlobal('electronAPI', {
        openExternal,
        maker: {
          onIssueReceipt(cb: typeof receive) {
            receive = cb;
            return () => {};
          },
        },
      });
      const bridge = new IssueConfirmBridge({
        broadcast: vi.fn(),
        onReceipt: (r) => receive(r, stamp),
      });
      let current = true;
      const postIssue = vi.fn(async () => {
        if (scenario === 'failed') throw Object.assign(new Error('rejected'), { statusCode: 422 });
        if (scenario === 'unknown') throw Object.assign(new Error('offline'), { statusCode: 0 });
        if (scenario === 'switch') current = false;
        if (scenario === 'stale') setDataOwnerGeneration('b', 2);
        return {
          githubIssue: { number: scenario === 'invalid' ? 0 : 123, url: 'https://example.org' },
        };
      });
      const result = submitGithubIssueWithConfirm(
        {
          confirm: bridge.request.bind(bridge),
          resolveSubmissionChoices: async () => ({
            platform: { kind: 'platform', login: 'bot' },
            githubUser: { kind: 'github-user', login: 'tester' },
          }),
          postIssue,
          getAppVersion: () => '1',
          getOsInfo: () => ({ platform: 'darwin', arch: 'arm64', osVersion: '1' }),
          getTurnModelId: async () => 'model',
          getRegion: () => 'cn',
          getFallbackLocale: () => 'en',
          getSubmitterName: () => 'Carol',
          isCurrentOwner: () => current,
          onSubmitted: (record) => records.push(record),
          onReceipt: (receipt) => bridge.showReceipt(receipt),
        },
        {
          sessionId: 'receipt',
          agentKind: 'codex',
          workingDir: '/repo',
          title: 'Issue receipt validation',
          body: 'A controlled local response for the receipt test.',
          type: 'bug',
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      const { request } = bridge.pendingSnapshots()[0]!;
      function History() {
        return <MyIssueList items={mergeIssues(records, [])} />;
      }
      render(
        <MemoryRouter>
          <IssueReceiptHost />
          <Routes>
            <Route
              path="/"
              element={
                <IssueConfirmCard
                  sessionId="receipt"
                  pending={request}
                  onRespond={(decision) => {
                    expect(bridge.resolve(request.requestId, decision)).toBe(true);
                    expect(bridge.resolve(request.requestId, decision)).toBe(false);
                  }}
                />
              }
            />
            <Route path="/issues" element={<History />} />
          </Routes>
        </MemoryRouter>,
      );
      if (kind === 'github-user') {
        fireEvent.click(screen.getByText('issueAgent.confirm.identitySettings'));
        fireEvent.click(screen.getByText('issueAgent.confirm.identityGithubUser'));
      }
      if (scenario === 'late') {
        const tool = Promise.race([
          result,
          new Promise((resolve) => setTimeout(() => resolve('timeout'), 480000)),
        ]);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(480000);
        });
        expect(await tool).toBe('timeout');
      }
      if (scenario === 'before') current = false;
      await act(async () => {
        if (scenario === 'expired') await vi.advanceTimersByTimeAsync(540000);
        else
          fireEvent.click(
            screen.getByText(
              scenario === 'cancel'
                ? 'issueAgent.confirm.cancel'
                : 'issueAgent.confirm.publicSubmit',
            ),
          );
        await result;
      });
      expect(postIssue).toHaveBeenCalledTimes(
        ['cancel', 'expired', 'before'].includes(scenario) ? 0 : 1,
      );
      const success = ['normal', 'late', 'stale'].includes(scenario);
      expect(records).toHaveLength(success ? 1 : 0);
      if (['switch', 'before', 'stale'].includes(scenario)) {
        expect(screen.queryByText('issueTracker.receipt.created')).toBeNull();
      } else if (success) {
        expect(records[0]?.identity).toBe(kind);
        expect(!!screen.queryByText('issueTracker.receipt.subscribe')).toBe(kind === 'platform');
        fireEvent.click(screen.getByText('makecindy/cindy#123'));
        fireEvent.click(screen.getByText('issueTracker.receipt.history'));
        fireEvent.click(screen.getByText(records[0]!.title));
        expect(openExternal.mock.calls).toEqual(
          Array(2).fill(['https://github.com/makecindy/cindy/issues/123']),
        );
      } else {
        const status =
          scenario === 'cancel' ? 'cancelled' : scenario === 'invalid' ? 'unknown' : scenario;
        expect(screen.getByText('issueTracker.receipt.' + status)).toBeTruthy();
        expect(screen.queryByText('makecindy/cindy#123')).toBeNull();
        act(() => setDataOwnerGeneration('b', 2));
        expect(screen.queryByText('issueTracker.receipt.history')).toBeNull();
      }
    });
  },
);
