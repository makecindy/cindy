import type { ContextUsageData, AtResourceItem } from '@cindy/maker-core';
import type { ResultFields } from './index.js';

const EXTENDED_AT_CONTEXT_RESULT_FIELDS = {
  'maker:get-context-usage:v2': {
    'result': {
      textEstimate: 'optional', categories: 'required', totalTokens: 'required',
      maxTokens: 'required', rawMaxTokens: 'required', percentage: 'required',
      gridRows: 'required', model: 'required', memoryFiles: 'required',
      mcpTools: 'required', deferredBuiltinTools: 'optional', systemTools: 'optional',
      systemPromptSections: 'optional', agents: 'required', slashCommands: 'optional',
      skills: 'optional', autoCompactThreshold: 'optional', isAutoCompactEnabled: 'required',
      messageBreakdown: 'optional', apiUsage: 'required',
    } satisfies ResultFields<ContextUsageData>,
    'result.textEstimate': {
      method: 'required', items: 'required', scope: 'optional', mcpCatalogTrimmed: 'optional',
    } satisfies ResultFields<NonNullable<ContextUsageData['textEstimate']>>,
    'result.textEstimate.items[]': {
      source: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<NonNullable<ContextUsageData['textEstimate']>['items']>[number]>,
    'result.categories[]': {
      name: 'required', tokens: 'required', color: 'required',
      isDeferred: 'optional',
    } satisfies ResultFields<NonNullable<ContextUsageData['categories']>[number]>,
    'result.gridRows[][]': {
      color: 'required', isFilled: 'required', categoryName: 'required',
      tokens: 'required', percentage: 'required', squareFullness: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['gridRows']>[number][number]>,
    'result.memoryFiles[]': {
      path: 'required', type: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['memoryFiles']>[number]>,
    'result.mcpTools[]': {
      name: 'required', serverName: 'required', tokens: 'required',
      isLoaded: 'optional',
    } satisfies ResultFields<NonNullable<ContextUsageData['mcpTools']>[number]>,
    'result.deferredBuiltinTools[]': {
      name: 'required', tokens: 'required', isLoaded: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['deferredBuiltinTools']>[number]>,
    'result.systemTools[]': {
      name: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['systemTools']>[number]>,
    'result.systemPromptSections[]': {
      name: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['systemPromptSections']>[number]>,
    'result.agents[]': {
      agentType: 'required', source: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['agents']>[number]>,
    'result.slashCommands': {
      totalCommands: 'required', includedCommands: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['slashCommands']>>,
    'result.skills': {
      totalSkills: 'required', includedSkills: 'required', tokens: 'required',
      skillFrontmatter: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['skills']>>,
    'result.skills.skillFrontmatter[]': {
      name: 'required', source: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<NonNullable<ContextUsageData['skills']>['skillFrontmatter']>[number]>,
    'result.messageBreakdown': {
      toolCallTokens: 'required', toolResultTokens: 'required', attachmentTokens: 'required',
      assistantMessageTokens: 'required', userMessageTokens: 'required', redirectedContextTokens: 'optional',
      unattributedTokens: 'optional', toolCallsByType: 'required', attachmentsByType: 'required',
    } satisfies ResultFields<NonNullable<ContextUsageData['messageBreakdown']>>,
    'result.messageBreakdown.toolCallsByType[]': {
      name: 'required', callTokens: 'required', resultTokens: 'required',
    } satisfies ResultFields<NonNullable<NonNullable<ContextUsageData['messageBreakdown']>['toolCallsByType']>[number]>,
    'result.messageBreakdown.attachmentsByType[]': {
      name: 'required', tokens: 'required',
    } satisfies ResultFields<NonNullable<NonNullable<ContextUsageData['messageBreakdown']>['attachmentsByType']>[number]>,
    'result.apiUsage': {
      input_tokens: 'required', output_tokens: 'required', cache_creation_input_tokens: 'required',
      cache_read_input_tokens: 'required', cacheUsageUnavailable: 'optional',
    } satisfies ResultFields<NonNullable<ContextUsageData['apiUsage']>>,
  },
  'maker:scan-at-resources': {
    'result': {
      success: 'required', items: 'required', truncated: 'required',
      error: 'optional',
    },
    'result.items[]': {
      type: 'required', name: 'required', relPath: 'required',
      description: 'optional',
    } satisfies ResultFields<AtResourceItem[][number]>,
  },
} as const;

const extendedUsage = EXTENDED_AT_CONTEXT_RESULT_FIELDS['maker:get-context-usage:v2'];
const { cacheUsageUnavailable: _cacheUsageUnavailable, ...apiUsage } = extendedUsage['result.apiUsage'];

export const AT_CONTEXT_RESULT_FIELDS = {
  ...EXTENDED_AT_CONTEXT_RESULT_FIELDS,
  'maker:get-context-usage': {
    ...extendedUsage,
    'result.textEstimate': { method: 'required', items: 'required' },
    'result.apiUsage': apiUsage,
  },
} as const;
