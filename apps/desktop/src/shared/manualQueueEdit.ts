export type ManualQueueSection = { end: number; fileCount: number };
type Edit = {
  text: string;
  files?: readonly { id: string }[];
  manualMergeSections?: ManualQueueSection[];
  mentions?: readonly unknown[];
  agentReferences?: readonly unknown[];
  sessionRefs?: readonly unknown[];
};

export function followingQueueSeparator(text: string, end: number): string {
  if (text.startsWith('\n\n', end)) return '\n\n';
  return text[end] === '\n' ? '\n' : '';
}

export function manualQueueEditApproval(before: Edit, after: Edit, proposal: ManualQueueSection[] | null): string {
  return JSON.stringify([before.text, before.manualMergeSections, before.files?.map(f => f.id),
    after.text, after.files?.map(f => f.id), proposal]);
}

function uniqueWordOwners(parts: readonly string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const [index, part] of parts.entries()) {
    for (const word of new Set(part.match(/[\p{L}\p{N}_]+/gu))) {
      result.set(word, result.has(word) ? -1 : index);
    }
  }
  return result;
}

function remapParagraphs(before: Edit, text: string, sections: ManualQueueSection[]): ManualQueueSection[] | null {
  let start = 0;
  const originals = sections.map(section => {
    const part = before.text.slice(start, section.end);
    start = section.end + followingQueueSeparator(before.text, section.end).length;
    return part;
  });
  const ends = [...text.matchAll(/\n\n?/g)].map(separator => separator.index);
  ends.push(text.length);
  start = 0;
  const paragraphs = ends.map(end => {
    const part = text.slice(start, end);
    start = end + followingQueueSeparator(text, end).length;
    return part;
  });
  const oldOwners = uniqueWordOwners(originals);
  const newOwners = uniqueWordOwners(paragraphs);
  const matches = sections.map(() => new Set<number>());
  for (const [word, owner] of oldOwners) {
    const index = newOwners.get(word);
    if (owner >= 0 && index !== undefined && index >= 0) matches[owner]!.add(index);
  }
  const mapped = ends.map(end => ({ end, fileCount: 0 }));
  let last = -1;
  for (const [i, section] of sections.entries()) {
    if (!section.fileCount) continue;
    const candidates = matches[i]!;
    let [index] = candidates;
    if (candidates.size > 1) return null;
    if (index === undefined && paragraphs.length === sections.length) index = i;
    if (index === undefined && sections.length === 2 && paragraphs.length > 1) index = i ? paragraphs.length - 1 : 0;
    if (index === undefined || index <= last) return null;
    mapped[index]!.fileCount = section.fileCount;
    last = index;
  }
  return mapped;
}

export type ManualQueueEditConfirmation = { proposedSections: ManualQueueSection[] | null };
export function resolveManualQueueEdit(before: Edit, after: Edit): ManualQueueSection[] | ManualQueueEditConfirmation | undefined {
  const previous = before.manualMergeSections;
  if (!previous?.length) return undefined;
  if (after.mentions?.length) throw new Error('QUEUE_MERGED_MENTIONS_UNSUPPORTED');
  if (!after.files?.length) return undefined;
  if (after.agentReferences?.length || after.sessionRefs?.length) return { proposedSections: null };
  const owners = new Map<string, number>();
  let fileIndex = 0;
  const files = before.files ?? [];
  for (const [index, section] of previous.entries()) {
    for (const file of files.slice(fileIndex, fileIndex + section.fileCount)) {
      if (owners.has(file.id)) return { proposedSections: null };
      owners.set(file.id, index);
    }
    fileIndex += section.fileCount;
  }
  const sections = previous.map(section => ({ ...section, fileCount: 0 }));
  let lastOwner = -1;
  for (const file of after.files) {
    const owner = owners.get(file.id);
    if (owner === undefined || owner < lastOwner) return { proposedSections: null };
    sections[owner]!.fileCount++;
    lastOwner = owner;
  }
  if (before.text === after.text) return sections;
  const limit = Math.min(before.text.length, after.text.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < limit && before.text[prefix] === after.text[prefix]) prefix++;
  while (suffix < limit - prefix && before.text.at(-1 - suffix) === after.text.at(-1 - suffix)) suffix++;
  const delta = after.text.length - before.text.length;
  const editEnd = before.text.length - suffix;
  let sectionStart = 0;
  const affected = sections.findIndex(section => {
    const containsEdit = prefix >= sectionStart && editEnd <= section.end;
    sectionStart = section.end + followingQueueSeparator(before.text, section.end).length;
    return containsEdit;
  });
  if (affected >= 0 && !after.text.slice(prefix, after.text.length - suffix).includes('\n')) {
    return sections.map((section, i) => i < affected ? section : { ...section, end: section.end + delta });
  }
  return { proposedSections: remapParagraphs(before, after.text, sections) };
}
