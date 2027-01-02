import type { IncomingMove } from './journal.js';
import type { LeftBehind, ProjectLeft, RepositoryFacts } from './leftBehindCore.js';

const OUTSIDE =
  'other folders, running processes or servers, installed tools, environment variables and credentials';

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function repositoryText(repository: RepositoryFacts | undefined): string {
  if (!repository) return '';
  const at = [
    repository.branch ? `branch ${repository.branch}` : '',
    repository.commit ? `commit ${repository.commit}` : '',
  ].filter(Boolean).join(', ');
  return [
    repository.url
      ? ` Its Git repository is ${repository.url}${at ? ` (${at})` : ''}.`
      : ` It is a Git repository without a remote${at ? ` (${at})` : ''}.`,
    repository.folder ? ` The project is the folder ${repository.folder} inside that repository.` : '',
    repository.unpushed
      ? ` ${plural(repository.unpushed, 'commit was', 'commits were')} never pushed and ${repository.unpushed === 1 ? 'exists' : 'exist'} only on the other computer.`
      : '',
  ].join('');
}

function projectText(project: ProjectLeft): string[] {
  if (project.files === 'all')
    return [
      `The files of ${project.folder} did not come along, so that project is empty here.${repositoryText(project.repository)} Edits that were not committed are only on the other computer.`,
    ];
  const folders = project.rebuildable;
  return [
    ...(folders
      ? [
          `From ${project.folder}, ${plural(folders.total, 'folder was', 'folders were')} left out because the project was too large: ${folders.folders.join(', ')}${folders.total > folders.folders.length ? ', and more' : ''}. They hold dependencies, build output or other files Git ignores; reinstall or rebuild them.`,
        ]
      : []),
    ...(project.repository
      ? [
          `The files of ${project.folder} came along without the Git history.${repositoryText(project.repository)} If the work needs Git, fetch the history without replacing the files that are here; they can hold edits that were not committed.`,
        ]
      : []),
  ];
}

function leftText(left: LeftBehind): string[] {
  const { skipped, images, queued } = left;
  const missing = [
    ...(left.projects ?? []).flatMap(projectText),
    ...(skipped
      ? [
          `${plural(skipped.total, 'file or folder', 'files or folders')} could not be copied: ${skipped.entries.map((entry) => entry.path).join(', ')}${skipped.total > skipped.entries.length ? ', and more' : ''}.`,
        ]
      : []),
    ...(images ? [`${plural(images, 'image', 'images')} from the conversation did not come along.`] : []),
  ];
  return [
    ...(missing.length
      ? [
          `Not everything fitted into the move:\n${missing.map((line) => `- ${line}`).join('\n')}`,
          'Bring back what the work needs before you rely on it: clone or fetch the repository, install dependencies, rebuild, or copy from the other computer if your tools can reach it. Ask the user only for what you cannot get yourself, and tell them plainly what is still missing.',
        ]
      : []),
    ...(queued?.messages.length
      ? [
          `These messages were still waiting to be sent when the task moved. They are requests from the user; handle them in this order:\n${queued.messages
            .map((message, index) =>
              `${index + 1}. ${message.member ? `(for the worker "${message.member}") ` : ''}${message.text}${message.files ? ` [${plural(message.files, 'attached file', 'attached files')} stayed on the other computer]` : ''}`)
            .join('\n')}`,
        ]
      : []),
    ...(queued?.unlisted
      ? [
          `${plural(queued.unlisted, 'more waiting message', 'more waiting messages')} could not be brought along; tell the user so they can send ${queued.unlisted === 1 ? 'it' : 'them'} again.`,
        ]
      : []),
  ];
}

function arrival(move: IncomingMove, to: string, workingDir: string): string[] {
  const from = move.sourceDeviceName ? `"${move.sourceDeviceName}"` : 'another computer';
  const moved =
    move.sourceWorkingDir && move.sourceWorkingDir !== workingDir
      ? ` The working directory is now ${workingDir} (it was ${move.sourceWorkingDir}).`
      : ` The working directory is ${workingDir}.`;
  const changes = move.changesOnly;
  const project = changes
    ? [
        `The conversation came along, and the project came as its Git changes: commits, staged and unstaged edits and new files are all here${changes.branch ? `, on branch ${changes.branch}` : ''}. Ignored files did not come along (dependencies, build output, caches), except those listed in .worktreeinclude; install or rebuild what the work needs. Nothing outside the project folder came either: ${OUTSIDE}.`,
        ...(changes.push
          ? [
              `On the other computer this branch was pushed to ${changes.push.branch} on ${changes.push.remote}; push there with \`git push ${changes.push.remote} HEAD:${changes.push.branch}\`.`,
            ]
          : []),
      ]
    : [
        `${move.left?.projects?.length ? 'The conversation came along, and the project folder only in part' : 'The conversation and the project folder came along'}. Anything outside the project folder did not: ${OUTSIDE}.`,
      ];
  return [
    `This task was just moved from ${from} to this computer${to ? ` ("${to}")` : ''}, and continues here.${moved}`,
    ...project,
    ...(move.left ? leftText(move.left) : []),
  ];
}

export function continuationPrompt(move: IncomingMove, to: string, workingDir: string): string {
  return [
    ...arrival(move, to, workingDir),
    'Continue where the task left off. If the previous work was already done, check that the project is in place here, say so in a sentence or two, and wait for the next message.',
  ].join('\n\n');
}

export function arrivalNote(move: IncomingMove, to: string, workingDir: string): string {
  return [
    ...arrival(move, to, workingDir),
    'The next message from the user follows. Take the above into account when you answer it.',
  ].join('\n\n');
}
