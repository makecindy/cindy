import { describe, expect, it } from 'vitest';
import {
  mergeMemoryReadReceipts,
  readMemoryReadReceipts,
  redactMemoryReadReceiptsForSharedGuest,
} from '../memoryReads.js';

describe('memoryReads', () => {
  it('parses valid receipts, strips unknown scopes, and drops malformed entries', () => {
    expect(
      readMemoryReadReceipts([
        { key: 'user_pref.md', title: 'Preferences', scope: 'user' },
        { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
        { key: 'other.md', title: 'Other Project', scope: 'invalid' },
        { key: '', title: 'Missing Key', scope: 'user' },
        { key: 'no-title.md', title: '' },
        null,
      ]),
    ).toEqual([
      { key: 'user_pref.md', title: 'Preferences', scope: 'user' },
      { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
      { key: 'other.md', title: 'Other Project' },
    ]);
    expect(readMemoryReadReceipts(null)).toEqual([]);
  });

  it('deduplicates by scope and key while preserving distinct scopes with the same filename', () => {
    const merged = mergeMemoryReadReceipts(
      [
        { key: 'feedback_style.md', title: 'Old Title', scope: 'user' },
        { key: 'feedback_style.md', title: 'Project Style', scope: 'project' },
      ],
      [
        { key: 'feedback_style.md', title: 'New Title', scope: 'user' },
        { key: 'reference_ops.md', title: 'Ops', scope: 'project' },
      ],
    );
    expect(merged).toEqual([
      { key: 'feedback_style.md', title: 'New Title', scope: 'user' },
      { key: 'feedback_style.md', title: 'Project Style', scope: 'project' },
      { key: 'reference_ops.md', title: 'Ops', scope: 'project' },
    ]);
  });

  it('redacts account-level and cross-project reads for shared-task guests', () => {
    expect(
      redactMemoryReadReceiptsForSharedGuest([
        { key: 'user_secret.md', title: 'Private Account Pref', scope: 'user' },
        { key: 'project_repo.md', title: 'Repo Convention', scope: 'project' },
        { key: 'other_proj.md', title: 'Other Repo Note' },
      ]),
    ).toEqual([{ key: 'project_repo.md', title: 'Repo Convention', scope: 'project' }]);
  });
});
