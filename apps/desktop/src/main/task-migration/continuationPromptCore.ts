import type { IncomingMove } from './journal.js';

export function continuationPrompt(move: IncomingMove, to: string, workingDir: string): string {
  const from = move.sourceDeviceName ? `"${move.sourceDeviceName}"` : 'another computer';
  const moved =
    move.sourceWorkingDir && move.sourceWorkingDir !== workingDir
      ? ` The working directory is now ${workingDir} (it was ${move.sourceWorkingDir}).`
      : ` The working directory is ${workingDir}.`;
  const outside =
    'other folders, running processes or servers, installed tools, environment variables and credentials';
  const changes = move.changesOnly;
  const project = changes
    ? [
        `The conversation came along, and the project came as its Git changes: commits, staged and unstaged edits and new files are all here${changes.branch ? `, on branch ${changes.branch}` : ''}. Ignored files did not come along (dependencies, build output, caches), except those listed in .worktreeinclude; install or rebuild what the work needs. Nothing outside the project folder came either: ${outside}.`,
        ...(changes.push
          ? [
              `On the other computer this branch was pushed to ${changes.push.branch} on ${changes.push.remote}; push there with \`git push ${changes.push.remote} HEAD:${changes.push.branch}\`.`,
            ]
          : []),
      ]
    : [
        `The conversation and the project folder came along. Anything outside the project folder did not: ${outside}.`,
      ];
  return [
    `This task was just moved from ${from} to this computer ("${to}"), and continues here.${moved}`,
    ...project,
    'Continue where the task left off. If the previous work was already done, check that the project is in place here, say so in a sentence or two, and wait for the next message.',
  ].join('\n\n');
}
