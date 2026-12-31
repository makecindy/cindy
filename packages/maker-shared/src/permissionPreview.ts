import { presentationText, type PresentationLocalizer } from './presentationLocalization.js';

export interface PermissionFileChange {
  path: string;
  movePath?: string;
  change?: string;
  diff?: string;
}

export interface PermissionPreviewSource {
  preview: string;
  files?: readonly PermissionFileChange[];
  patch?: string;
}

export interface PermissionPreviewOptions {
  maxLength: number;
  listAllFiles?: boolean;
  localizer?: PresentationLocalizer;
}

export interface PermissionPreview {
  text: string;
  hiddenCharacters: number;
  hiddenFiles: number;
}

const FILE_CHANGE_LABELS = new Map([
  ['add', { key: 'fileAdd', fallback: '新增' }],
  ['update', { key: 'fileUpdate', fallback: '修改' }],
  ['delete', { key: 'fileDelete', fallback: '删除' }],
]);

function permissionText(
  localizer: PresentationLocalizer | undefined,
  key: string,
  fallback: string,
  values?: Record<string, number>,
): string {
  return presentationText(localizer, `interaction.presentation.permission.${key}`, fallback, values);
}

function singleLine(path: string): string {
  return path.replaceAll('\r', '\\r').replaceAll('\n', '\\n');
}

function fileLine(file: PermissionFileChange, localizer?: PresentationLocalizer): string {
  const label = FILE_CHANGE_LABELS.get(file.change ?? '');
  const action = label ? permissionText(localizer, label.key, label.fallback) : file.change;
  const target = [file.path, file.movePath].filter((path): path is string => !!path).map(singleLine).join(' \u2192 ');
  return action ? `${action} ${target}` : target;
}

function clipText(text: string, maxLength: number): { text: string; hiddenCharacters: number } {
  if (text.length <= maxLength) return { text, hiddenCharacters: 0 };
  let end = Math.max(0, maxLength);
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
  return { text: text.slice(0, end), hiddenCharacters: Array.from(text.slice(end)).length };
}

function countFittingLines(lines: readonly string[], maxLength: number): number {
  let length = 0;
  const overflow = lines.findIndex((line, index) => {
    length += line.length + (index ? 1 : 0);
    return length > maxLength;
  });
  return overflow < 0 ? lines.length : overflow;
}

export function formatPermissionPreview(
  source: PermissionPreviewSource,
  { maxLength, listAllFiles = false, localizer }: PermissionPreviewOptions,
): PermissionPreview {
  const files = source.files ?? [];
  if (files.length < 2) {
    const file = files[0];
    const whole = file ? [fileLine(file, localizer), file.diff, source.patch].filter(Boolean).join('\n') : source.preview;
    return { ...clipText(whole, maxLength), hiddenFiles: 0 };
  }
  const fileLines = files.map((file) => fileLine(file, localizer));
  const list = [
    permissionText(localizer, 'fileCount', `共 ${files.length} 个文件：`, { total: files.length }),
    ...fileLines,
  ];
  const changes = [
    ...files.flatMap((file, index) => file.diff ? [`${fileLines[index]}\n${file.diff}`] : []),
    ...(source.patch ? [source.patch] : []),
  ].join('\n\n');
  const shownLines = listAllFiles ? list.length : Math.max(1, countFittingLines(list, maxLength));
  const head = list.slice(0, shownLines).join('\n');
  const hiddenFiles = list.length - shownLines;
  const room = hiddenFiles ? 0 : listAllFiles ? maxLength : maxLength - head.length - 2;
  const body = clipText(changes, room);
  return {
    text: [head, body.text].filter(Boolean).join('\n\n'),
    hiddenCharacters: body.hiddenCharacters,
    hiddenFiles,
  };
}

export function permissionHiddenNotice(
  { hiddenCharacters, hiddenFiles }: Pick<PermissionPreview, 'hiddenCharacters' | 'hiddenFiles'>,
  localizer?: PresentationLocalizer,
): string | null {
  const notices = [
    hiddenFiles ? permissionText(localizer, 'hiddenFiles', `还有 ${hiddenFiles} 个文件没有列出`, { hidden: hiddenFiles }) : '',
    hiddenCharacters ? permissionText(localizer, 'hiddenCharacters', `还有 ${hiddenCharacters} 个字没有显示`, { hidden: hiddenCharacters }) : '',
  ].filter(Boolean);
  return notices.length ? notices.join('\n') : null;
}

export function permissionPreviewText(source: PermissionPreviewSource, options: PermissionPreviewOptions): string {
  const preview = formatPermissionPreview(source, options);
  const notice = permissionHiddenNotice(preview, options.localizer);
  return notice ? `${preview.text}…\n${notice}` : preview.text;
}

const NOTICE_ROOM = 120;

export function permissionPreviewTextWithin(source: PermissionPreviewSource, options: PermissionPreviewOptions): string {
  const { maxLength } = options;
  const text = permissionPreviewText(source, options);
  if (text.length <= maxLength) return text;
  return permissionPreviewText(source, { ...options, maxLength: maxLength - NOTICE_ROOM }).slice(0, maxLength);
}
