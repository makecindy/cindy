import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  COLLAB_ROW_COUNT_VERB_KEY,
  COLLAB_ROW_VERB_KEY,
  FILE_CHANGE_FILES_I18N_KEY,
  INTENT_ROW_VERB_KEY,
  TOOL_ROW_VERB_I18N_KEY,
  UPDATED_VERB_I18N_KEY,
} from '../../shared/agentActionVerbKeys';
import { DEFAULT_AGENT_ISLAND_STRINGS } from '../../shared/agentIsland';

const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;

const VERBS = [
  'edited',
  'created',
  'ran',
  'read',
  'updated',
  'searched',
  'fetched',
  'used',
] as const;

const INTENT_VERBS = [
  'listed',
  'inspect',
  'inspectRepository',
  'inspectEnvironment',
  'modifyRepository',
  'verify',
  'installedDeps',
  'ranTests',
  'built',
  'linted',
  'typechecked',
  'runScript',
  'runNodeScript',
  'runPythonScript',
  'runPerlScript',
  'runSwiftScript',
  'checkSyntax',
  'showVersion',
  'checkFormatting',
  'parseJson',
  'count',
  'showCurrentDirectory',
  'showDateTime',
  'locateCommand',
  'inspectProcesses',
  'inspectPorts',
  'queryDatabase',
  'gitStatus',
  'gitDiff',
  'gitLog',
  'gitShow',
  'gitAdd',
  'gitCommit',
  'gitFetch',
  'gitPull',
  'gitPush',
  'gitRebase',
  'gitMerge',
  'gitCherryPick',
  'gitStash',
  'gitRestore',
  'gitSubmodule',
  'gitRemote',
  'gitRevParse',
  'gitBranch',
  'gitGrep',
  'gitMergeBase',
  'gitLsFiles',
  'gitRevList',
  'gitLsRemote',
  'gitWorktreeList',
  'gitWorktreeAdd',
  'gitWorktreeRemove',
  'gitWorktreeMove',
  'gitWorktreePrune',
  'ghPrList',
  'ghPrView',
  'ghPrChecks',
  'ghPrStatus',
  'ghPrDiff',
  'ghPrCreate',
  'ghPrEdit',
  'ghPrComment',
  'ghPrReview',
  'ghPrMerge',
  'ghPrClose',
  'ghPrReopen',
  'ghPrCheckout',
  'ghIssueList',
  'ghIssueView',
  'ghIssueStatus',
  'ghIssueCreate',
  'ghIssueEdit',
  'ghIssueComment',
  'ghIssueClose',
  'ghIssueReopen',
  'ghAuthStatus',
  'ghAuthLogin',
  'ghAuthLogout',
  'ghAuthRefresh',
  'ghAuthSwitch',
  'ghRunList',
  'ghRunView',
  'ghRunWatch',
  'ghSearch',
  'ghRepoList',
  'ghRepoView',
  'ghApiQuery',
  'ghApiMutation',
  'ghApiCall',
] as const;

const COMMAND_FALLBACK_VERBS = ['ranCommand'] as const;

function readLocale(locale: (typeof locales)[number]) {
  return JSON.parse(
    readFileSync(resolve(__dirname, '..', 'i18n', 'locales', locale, 'common.json'), 'utf8'),
  ) as {
    agentIsland?: { native?: { updatingTasks?: string } };
    chat?: {
      agentActionRow?: {
        fileChange?: Record<string, unknown>;
        verb?: Record<string, unknown>;
        status?: Record<string, unknown>;
      };
      agentActions?: Record<string, unknown> & { part?: Record<string, unknown> };
    };
  };
}

describe('agent actions i18n', () => {
  it('describes todo list updates in English and in the native fallback', () => {
    expect(readLocale('en').agentIsland?.native?.updatingTasks).toBe('Updating to-do list');
    expect(DEFAULT_AGENT_ISLAND_STRINGS.updatingTasks).toBe('Updating to-do list');
  });

  it('keeps row verb labels and status labels translated in every supported locale', () => {
    for (const locale of locales) {
      const row = readLocale(locale).chat?.agentActionRow;
      for (const verb of [...VERBS, ...INTENT_VERBS, ...COMMAND_FALLBACK_VERBS]) {
        expect(row?.verb?.[verb], `${locale} chat.agentActionRow.verb.${verb}`).toEqual(
          expect.any(String),
        );
      }
      expect(row?.status?.running, `${locale} status.running`).toEqual(expect.any(String));
      expect(row?.status?.done, `${locale} status.done`).toEqual(expect.any(String));
      for (const key of ['deleted', 'renamed', 'files', 'rawData']) {
        expect(row?.fileChange?.[key], `${locale} fileChange.${key}`).toEqual(expect.any(String));
      }
    }
  });

  it('resolves every shared verb-key table entry in every supported locale', () => {
    const lookup = (bundle: Record<string, unknown>, key: string): unknown => {
      let cur: unknown = bundle;
      for (const part of key.split('.')) {
        if (typeof cur !== 'object' || cur === null) return undefined;
        cur = (cur as Record<string, unknown>)[part];
      }
      return cur;
    };
    const allKeys = [
      ...Object.values(INTENT_ROW_VERB_KEY),
      ...Object.values(TOOL_ROW_VERB_I18N_KEY),
      ...Object.values(COLLAB_ROW_VERB_KEY),
      ...Object.values(COLLAB_ROW_COUNT_VERB_KEY).flatMap((key) => [`${key}_one`, `${key}_other`]),
      'chat.agentActionRow.status.failed',
      'chat.agentActionRow.collab.targets',
      'chat.agentActionRow.collab.targetCount_one',
      'chat.agentActionRow.collab.targetCount_other',
      'chat.agentActionRow.collab.prompt',
      'chat.agentActionRow.collab.model',
      'chat.agentTask.recentActivity',
      UPDATED_VERB_I18N_KEY,
      FILE_CHANGE_FILES_I18N_KEY,
    ];
    for (const locale of locales) {
      const bundle = readLocale(locale) as Record<string, unknown>;
      for (const key of allKeys) {
        expect(lookup(bundle, key), `${locale} ${key}`).toEqual(expect.any(String));
      }
    }
  });

  it('keeps aggregate summary phrases translated in every supported locale', () => {
    for (const locale of locales) {
      const actions = readLocale(locale).chat?.agentActions;
      for (const verb of VERBS) {
        expect(actions?.part?.[`${verb}_other`], `${locale} part.${verb}_other`).toEqual(
          expect.any(String),
        );
        if (locale === 'en') {
          expect(actions?.part?.[`${verb}_one`], `en part.${verb}_one`).toEqual(expect.any(String));
        }
      }
      expect(actions?.more_other, `${locale} more_other`).toEqual(expect.any(String));
      if (locale === 'en') {
        expect(actions?.more_one, 'en more_one').toEqual(expect.any(String));
      }
      expect(actions?.separator, `${locale} separator`).toEqual(expect.any(String));
      expect(actions?.lastSeparator, `${locale} lastSeparator`).toEqual(expect.any(String));
    }
  });
});
