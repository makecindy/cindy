import type { AgentBuiltinCommand } from '../../types/palette.js';

export const CLAUDE_CODE_AGENT_COMMANDS: AgentBuiltinCommand[] = [
  {
    kind: 'agent-builtin',
    name: 'compact',
    description:
      'Clear conversation history but keep a summary in context. Optional: /compact [instructions].',
  },
  {
    kind: 'agent-builtin',
    name: 'context',
    description:
      'Visualize current context window usage as a colored grid — see what is taking up tokens (system prompt, tools, messages, free space).',
  },
];
