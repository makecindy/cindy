import { stripTrailingPathSeparators } from '@cindy/maker-shared/path-text';
import { i18n } from '@/i18n';
import type { RemoteFileRef, RemoteImageRef, RemoteSerializedAttachment } from '@/session/types';
import { buildLegacyAttachmentOssRef } from '@/session/attachmentOssRef';
import { OSS_ATTACHMENT_MAX_BYTES, parsePeerAttachmentRef } from '@cindy/device-link';

export type MobileAttachmentCategory = RemoteSerializedAttachment['category'];

export const MOBILE_MAX_ATTACHMENTS = 20;

const FALLBACK_UPLOAD_MIME = 'application/octet-stream';

export function effectiveUploadMimeType(mimeType: string | undefined): string {
  const trimmed = mimeType?.trim();
  return trimmed ? trimmed : FALLBACK_UPLOAD_MIME;
}

export function isWithinMobileOssAttachmentLimit(size: number): boolean {
  return size <= OSS_ATTACHMENT_MAX_BYTES;
}

export function assertMobileOssAttachmentSize(size: number): void {
  if (!isWithinMobileOssAttachmentLimit(size)) {
    throw new Error(i18n.t('composer.upload.fileTooLarge', {
      limit: `${Math.round(OSS_ATTACHMENT_MAX_BYTES / 1024 ** 3)} GB`,
    }));
  }
}

const SUPPORTED_IMAGE_EXTS = new Set(['.jpeg', '.jpg', '.png', '.gif', '.webp']);
const SUPPORTED_DOC_EXTS = new Set(['.pdf']);
const SUPPORTED_OFFICE_EXTS = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx']);

const SUPPORTED_TEXT_EXTS = new Set([
  '.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
  '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hh', '.cs', '.rb', '.php',
  '.swift', '.kt', '.kts', '.scala', '.groovy', '.coffee',
  '.sol', '.lua', '.dart', '.r', '.pl', '.pm', '.ex', '.exs', '.elm',
  '.clj', '.cljs', '.cljc', '.fs', '.fsi', '.fsx', '.ml', '.mli',
  '.hs', '.erl', '.hrl', '.zig', '.nim', '.vim', '.applescript',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  '.html', '.htm', '.xhtml', '.css', '.scss', '.sass', '.less', '.styl',
  '.vue', '.svelte', '.astro', '.svg',
  '.json', '.json5', '.jsonc', '.jsonl', '.ndjson', '.geojson',
  '.yaml', '.yml', '.xml', '.toml', '.ini', '.conf', '.cfg', '.properties',
  '.plist', '.tf', '.tfvars', '.hcl', '.gradle', '.cmake', '.mk', '.mak',
  '.lock', '.csv', '.tsv',
  '.md', '.markdown', '.mdx', '.rst', '.tex', '.bib', '.cls', '.sty',
  '.adoc', '.asciidoc', '.org', '.txt', '.text',
  '.log', '.diff', '.patch',
  '.srt', '.vtt',
  '.po', '.pot',
  '.sln', '.csproj', '.vbproj', '.fsproj', '.gemspec', '.podspec', '.cabal',
  '.vbhtml', '.vb', '.csx', '.cake', '.linq', '.props',
  '.targets', '.slnx', '.slnf', '.config', '.resx', '.settings',
  '.manifest', '.nuspec', '.runsettings', '.globalconfig', '.http', '.rest',
  '.xaml', '.axaml', '.resw', '.rdlc', '.rdl', '.pubxml',
  '.ruleset', '.dotsettings', '.testsettings', '.filters', '.gql', '.graphqls',
  '.psd1', '.ps1xml', '.psql', '.bicep', '.fbs', '.thrift',
  '.capnp', '.avsc', '.csproj.user', '.fsproj.user', '.vbproj.user',
  '.razor', '.cshtml',
  '.sql', '.graphql', '.proto', '.dockerfile',
  '.rss', '.atom',
  '.gitignore', '.gitattributes', '.gitconfig', '.gitmodules', '.gitkeep',
  '.dockerignore', '.eslintignore', '.prettierignore', '.npmignore',
  '.editorconfig', '.env', '.env.local', '.env.development', '.env.production', '.env.example',
  '.prettierrc', '.eslintrc', '.babelrc', '.npmrc', '.yarnrc',
  '.stylelintrc', '.huskyrc', '.lintstagedrc', '.browserslistrc',
  '.nvmrc', '.node-version', '.python-version', '.ruby-version', '.tool-versions',
]);

const COMPOUND_EXTS = ['.env.example', '.env.local', '.env.development', '.env.production', '.csproj.user', '.fsproj.user', '.vbproj.user'];
const KNOWN_TEXT_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'gemfile',
  'rakefile',
  'procfile',
  'vagrantfile',
  'jenkinsfile',
  'cmakelists',
]);

export function mergeAttachmentsWithinLimit(
  preferred: readonly (RemoteSerializedAttachment | null)[],
  extra: readonly RemoteSerializedAttachment[],
): { merged: RemoteSerializedAttachment[]; dropped: RemoteSerializedAttachment[] } {
  const merged = preferred.filter((file) => file !== null);
  const reservedSlots = preferred.length - merged.length;
  const dropped: RemoteSerializedAttachment[] = [];
  for (const attachment of extra) {
    if (merged.some((item) => item.id === attachment.id)) continue;
    if (merged.length + reservedSlots >= MOBILE_MAX_ATTACHMENTS) {
      dropped.push(attachment);
      continue;
    }
    merged.push(attachment);
  }
  return { merged, dropped };
}

export function assertMobileDocumentSize(size: number): void {
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(i18n.t('composer.upload.emptyFile'));
  }
}

export function normalizeAttachmentDraftInput(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function basenameRemotePath(remotePath: string): string {
  const normalized = stripTrailingPathSeparators(remotePath);
  const slash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return slash < 0 ? normalized : normalized.slice(slash + 1);
}

export function extractRemoteFileExt(name: string): string {
  const lower = name.toLowerCase();
  for (const compound of COMPOUND_EXTS) {
    if (lower.endsWith(compound)) return compound;
  }
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx < 0) return '';
  if (dotIdx === 0) return lower;
  return lower.slice(dotIdx);
}

export function categorizeMobileAttachment(name: string): MobileAttachmentCategory {
  const ext = extractRemoteFileExt(name);
  if (SUPPORTED_IMAGE_EXTS.has(ext)) return 'image';
  if (SUPPORTED_DOC_EXTS.has(ext)) return 'pdf';
  if (SUPPORTED_OFFICE_EXTS.has(ext)) return 'office';
  if (SUPPORTED_TEXT_EXTS.has(ext)) return 'text';
  if (!ext && KNOWN_TEXT_FILENAMES.has(name.toLowerCase())) return 'text';
  return 'file';
}

export function mimeTypeForMobileAttachment(
  ext: string,
  category: MobileAttachmentCategory,
): string {
  if (category === 'file') return 'application/octet-stream';
  if (category === 'pdf') return 'application/pdf';
  if (category === 'text') return 'text/plain';
  if (category === 'office') {
    const lower = ext.toLowerCase();
    if (lower === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (lower === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (lower === '.pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (lower === '.doc') return 'application/msword';
    if (lower === '.xls') return 'application/vnd.ms-excel';
    if (lower === '.ppt') return 'application/vnd.ms-powerpoint';
    return 'application/octet-stream';
  }
  const lower = ext.toLowerCase();
  if (lower === '.jpeg' || lower === '.jpg') return 'image/jpeg';
  if (lower === '.png') return 'image/png';
  if (lower === '.gif') return 'image/gif';
  if (lower === '.webp') return 'image/webp';
  return 'application/octet-stream';
}

export function buildMobileRemoteFileAttachment(
  remotePath: string,
  opts: { id?: string; size?: number } = {},
): RemoteSerializedAttachment | null {
  const path = normalizeAttachmentDraftInput(remotePath);
  if (!path) return null;
  const name = basenameRemotePath(path);
  if (!name) return null;
  const category = categorizeMobileAttachment(name);
  const ext = extractRemoteFileExt(name);
  return {
    id: opts.id ?? `mobile-remote-file:${path}`,
    name,
    path,
    ext,
    size: opts.size ?? 0,
    category,
    mimeType: mimeTypeForMobileAttachment(ext, category),
  };
}

export function buildMobileUploadedAttachment(input: {
  ossKey?: string;
  peerRef?: string;
  name: string;
  size: number;
  sha256: string;
  mimeType?: string;
  id?: string;
}): RemoteSerializedAttachment | null {
  if (input.peerRef ? !parsePeerAttachmentRef(input.peerRef) : !input.ossKey?.trim()) return null;
  if (!Number.isSafeInteger(input.size) || input.size <= 0) return null;
  if (!input.peerRef && !isWithinMobileOssAttachmentLimit(input.size)) return null;
  const name = basenameRemotePath(input.name).trim();
  if (!name) return null;
  const category = categorizeMobileAttachment(name);
  const ext = extractRemoteFileExt(name);
  const mimeType = input.mimeType?.trim() || mimeTypeForMobileAttachment(ext, category);
  const ref = input.peerRef ?? buildLegacyAttachmentOssRef({
    ossKey: input.ossKey!,
    mimeType,
    originalName: name,
    size: input.size,
    sha256: input.sha256,
  });
  return {
    id: input.id ?? `mobile-upload:${input.ossKey ?? parsePeerAttachmentRef(input.peerRef!)!.ticket}`,
    name,
    path: ref,
    ext,
    size: input.size,
    sha256: input.sha256,
    category,
    mimeType,
    ...(category === 'image' ? { url: ref } : {}),
    originalName: name,
  };
}

export function buildAttachmentPersistFileRefs(
  attachments: readonly RemoteSerializedAttachment[],
): RemoteFileRef[] {
  return attachments
    .filter((item) => item.category !== 'image')
    .map((item) => ({
      name: item.name,
      path: item.path,
      ...(item.sha256 ? { size: item.size, sha256: item.sha256 } : {}),
    }));
}

export function buildAttachmentPersistImageRefs(
  attachments: readonly RemoteSerializedAttachment[],
): RemoteImageRef[] {
  return attachments
    .filter((item) => item.category === 'image')
    .map((item) => ({
      url: item.url || item.path,
      originalName: item.originalName ?? item.name,
      mimeType: item.mimeType,
      ...(item.sha256 ? { size: item.size, sha256: item.sha256 } : {}),
    }));
}

export function attachmentDisplayLabel(attachment: RemoteSerializedAttachment): string {
  return attachment.size > 0 ? `${attachment.name} · ${formatBytes(attachment.size)}` : attachment.name;
}

export function pendingUploadDisplayLabel(pending: { name: string; size: number }): string {
  return pending.size > 0 ? `${pending.name} · ${formatBytes(pending.size)}` : pending.name;
}

export function pendingUploadProgressPercent(progress: { loaded: number; total: number } | undefined): number | null {
  if (!progress) return null;
  const { loaded, total } = progress;
  if (!Number.isFinite(loaded) || !Number.isFinite(total) || total <= 0 || loaded < 0) return null;
  return Math.floor((Math.min(loaded, total) / total) * 100);
}

export type PendingUploadStage =
  | { kind: 'preparing' }
  | { kind: 'uploading'; percent: number }
  | { kind: 'processing' };

export function pendingUploadStage(pending: {
  progress?: { loaded: number; total: number };
  uploaded?: boolean;
}): PendingUploadStage {
  const percent = pendingUploadProgressPercent(pending.progress);
  if (pending.uploaded || percent === 100) return { kind: 'processing' };
  return percent === null ? { kind: 'preparing' } : { kind: 'uploading', percent };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
