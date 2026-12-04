import { describe, expect, it, vi } from 'vitest';
import {
  legacyChangeCheckSource,
  legacyGmailTool,
  probeExistingGoogleTools,
} from '../changeCheckToolAdapters';
import type { InstalledGhost } from '../../../shared/ghost';

// Unit: existing plugins have no change-check declaration. Exercise their exact
// read contracts, incomplete pages and account changes without real accounts.
const window = {
  providerId: 'source',
  source: 'mail',
  from: '2026-11-08T00:00:00Z',
  to: '2026-11-09T00:00:00Z',
};
const ok = (result: unknown) => ({ ok: true, result });
const accounts = ok({
  accounts: [
    { id: 'a', status: 'connected' },
    { id: 'b', status: 'connected' },
  ],
});

describe('existing Google plugin read adapters', () => {
  it('recognizes only approved root installations with both existing or REST Gmail tools', () => {
    const legacyGhost = {
      enabled: true,
      namespace: null,
      approval: { state: 'approved' },
      manifest: {
        id: 'google-gmail',
        tools: [{ name: 'gmail_accounts' }, { name: 'gmail_run' }],
      },
    } as InstalledGhost;
    const restGhost = {
      ...legacyGhost,
      manifest: {
        id: 'google-gmail',
        tools: [{ name: 'gmail_accounts' }, { name: 'gmail' }],
      },
    } as InstalledGhost;
    expect(legacyChangeCheckSource(legacyGhost)).toBe('mail');
    expect(legacyGmailTool(legacyGhost)).toBe('gmail_run');
    expect(legacyChangeCheckSource(restGhost)).toBe('mail');
    expect(legacyGmailTool(restGhost)).toBe('gmail');
    expect(legacyChangeCheckSource({ ...restGhost, namespace: 'other' })).toBeNull();
    expect(legacyChangeCheckSource({ ...restGhost, enabled: false })).toBeNull();
    expect(
      legacyChangeCheckSource({ ...restGhost, manifest: { ...restGhost.manifest, tools: [] } }),
    ).toBeNull();
  });

  it.each(['empty', 'changed', 'next-page', 'denied', 'truncated', 'bad-shape', 'account-added'] as const)(
    'checks each mailbox via declarative REST gmail tool without bodies: %s',
    async (mode) => {
      let accountReads = 0;
      const read = vi.fn(async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'gmail_accounts')
          return mode === 'account-added' && ++accountReads > 1
            ? ok({ accounts: [{ id: 'new', status: 'connected' }] })
            : accounts;
        expect(tool).toBe('gmail');
        expect(args).toMatchObject({
          action: 'search',
          query: `after:${Date.parse(window.from) / 1000 - 1} before:${Date.parse(window.to) / 1000}`,
          max_results: 1,
          session_context: {
            session_id: null,
            workdir: null,
            workdir_is_local: false,
            workdir_is_read_only: true,
          },
        });
        expect(args).not.toHaveProperty('include_body');
        if (args.account === 'b' && mode === 'denied') return { ok: false };
        if (mode === 'bad-shape') return ok({ messages: [] });
        return ok({
          messages: args.account === 'b' && mode === 'changed' ? [{ id: 'new' }] : [],
          next_page_token: args.account === 'b' && mode === 'next-page' ? 'tok' : '',
          ...(mode === 'truncated' ? { truncated: true } : {}),
        });
      });
      expect(await probeExistingGoogleTools('mail', window, read, 'gmail')).toBe(
        mode === 'empty'
          ? 'unchanged'
          : mode === 'changed' || mode === 'next-page'
            ? 'changed'
            : 'unknown',
      );
    },
  );

  it.each(['empty', 'changed', 'denied', 'truncated', 'account-added'] as const)(
    'checks each mailbox without bodies: %s',
    async (mode) => {
      let accountReads = 0;
      const read = vi.fn(async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'gmail_accounts')
          return mode === 'account-added' && ++accountReads > 1
            ? ok({ accounts: [{ id: 'new', status: 'connected' }] })
            : accounts;
        expect(tool).toBe('gmail_run');
        expect(args).toMatchObject({
          command: ['messages', 'search'],
          options: { max: 1 },
          session_context: {
            session_id: null,
            workdir: null,
            workdir_is_local: false,
            workdir_is_read_only: true,
          },
        });
        if (args.account === 'b' && mode === 'denied') return { ok: false };
        return ok({
          messages: args.account === 'b' && mode === 'changed' ? [{ id: 'new' }] : [],
          nextPageToken: '',
          ...(mode === 'truncated' ? { truncated: true } : {}),
        });
      });
      expect(await probeExistingGoogleTools('mail', window, read)).toBe(
        mode === 'empty' ? 'unchanged' : mode === 'changed' ? 'changed' : 'unknown',
      );
      for (const [, args] of read.mock.calls)
        expect(args).not.toHaveProperty('options.include-body');
    },
  );

  it.each(['drafts', 'promotions', 'social'])(
    'does not report an empty mailbox when only %s has an indexed message',
    async (category) => {
      const read = vi.fn(async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'gmail_accounts') return accounts;
        const [query] = args.arguments as string[];
        const excluded = query.includes(category === 'drafts' ? '-in:drafts' : `-category:${category}`);
        return ok({ messages: excluded ? [] : [{ id: 'new' }], nextPageToken: '' });
      });
      await expect(probeExistingGoogleTools('mail', window, read)).resolves.toBe('changed');
      expect(read).toHaveBeenCalledWith('gmail_run', expect.objectContaining({
        arguments: [`after:${Date.parse(window.from) / 1000 - 1} before:${Date.parse(window.to) / 1000}`],
        options: { max: 1 },
      }));
    },
  );

  it.each(['empty', 'changed', 'unlisted-calendar', 'denied', 'bad-shape'] as const)(
    'does not hide incomplete calendar coverage: %s',
    async (mode) => {
      const read = vi.fn(async (tool: string, args: Record<string, unknown>) => {
        if (tool === 'google_calendar_accounts') return accounts;
        if ((args.command as string[])[0] === 'calendars')
          return ok({
            calendars: [{ id: 'primary' }, { id: 'team' }],
            nextPageToken: mode === 'unlisted-calendar' ? 'more' : '',
          });
        expect(args).toMatchObject({
          command: ['events'],
          options: { max: 1, fields: 'items(id),nextPageToken' },
        });
        if (mode === 'denied') return { ok: false };
        return ok(
          mode === 'bad-shape'
            ? {}
            : {
                events:
                  (args.arguments as string[])[0] === 'team' && mode === 'changed'
                    ? [{ id: 'event' }]
                    : [],
                nextPageToken: '',
              },
        );
      });
      expect(await probeExistingGoogleTools('calendar', window, read)).toBe(
        mode === 'empty' ? 'unchanged' : mode === 'changed' ? 'changed' : 'unknown',
      );
    },
  );
});
