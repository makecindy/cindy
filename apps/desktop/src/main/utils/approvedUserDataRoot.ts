import fs from 'node:fs';
import path from 'node:path';

interface LogicalSegmentSnapshot {
  path: string;
  isLink: boolean;
  dev: bigint;
  ino: bigint;
}

interface ApprovedUserDataRootRecord {
  anchorChain: LogicalSegmentSnapshot[];
  anchorPhysicalPath: string;
  anchorPhysicalDev: bigint;
  anchorPhysicalIno: bigint;
  suffixSegments: string[];
}

interface RecordedUserDataRootDecision {
  configuredPath: string;
  approved: ApprovedUserDataRootRecord | null;
}

export type ApprovedUserDataRootResolution =
  | { status: 'not-approved' }
  | { status: 'missing' }
  | {
    status: 'approved';
    configuredPath: string;
    configuredPhysicalPath: string;
    configuredPhysicalStat: fs.BigIntStats;
    physicalPath: string;
    physicalStat: fs.BigIntStats;
    logicalStat: fs.BigIntStats;
    relativeFromConfigured: string;
  }
  | { status: 'invalidated' };

export type ApprovedUserDataDirectoryResolution =
  | { status: 'not-approved' }
  | { status: 'invalidated' }
  | {
    status: 'approved';
    physicalPath: string;
    physicalIdentity: string;
    existingPhysicalPath: string;
  };

let recordedRootDecision: RecordedUserDataRootDecision | null = null;

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function relativeWithin(base: string, candidate: string): string | null {
  if (samePath(base, candidate)) return '';
  const rel = path.relative(base, candidate);
  if (!rel) return '';
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return rel;
}

function pathChain(absolutePath: string): string[] {
  const root = path.parse(absolutePath).root;
  const segments = path.relative(root, absolutePath).split(path.sep).filter(Boolean);
  const chain = [root];
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    chain.push(current);
  }
  return chain;
}

function captureApprovedUserDataRoot(configuredPath: string): ApprovedUserDataRootRecord | null {
  try {
    const chain = pathChain(configuredPath);
    const existingChain: LogicalSegmentSnapshot[] = [];
    for (let i = 0; i < chain.length; i++) {
      const entryPath = chain[i]!;
      const stat = fs.lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
      if (!stat) break;
      const isLink = stat.isSymbolicLink();
      if ((!isLink && !stat.isDirectory()) || stat.ino === 0n) return null;
      existingChain.push({ path: entryPath, isLink, dev: stat.dev, ino: stat.ino });
    }
    if (!existingChain.length) return null;
    let lastLinkIndex = -1;
    for (let i = existingChain.length - 1; i >= 0; i--) {
      if (existingChain[i]!.isLink) {
        lastLinkIndex = i;
        break;
      }
    }
    if (lastLinkIndex === -1) {
      const deepestExistingPath = existingChain[existingChain.length - 1]!.path;
      const deepestRealPath = fs.realpathSync.native(deepestExistingPath);
      if (samePath(deepestRealPath, deepestExistingPath)) return null;
      for (let i = 0; i < existingChain.length; i++) {
        const entryPath = existingChain[i]!.path;
        if (!samePath(fs.realpathSync.native(entryPath), entryPath)) {
          lastLinkIndex = i;
          break;
        }
      }
      if (lastLinkIndex === -1) return null;
    }
    const anchorChain = existingChain.slice(0, lastLinkIndex + 1);
    const anchorPath = anchorChain[anchorChain.length - 1]!.path;
    const anchorPhysicalPath = fs.realpathSync.native(anchorPath);
    const anchorPhysicalStat = fs.lstatSync(anchorPhysicalPath, { bigint: true, throwIfNoEntry: false });
    if (!anchorPhysicalStat?.isDirectory() || anchorPhysicalStat.ino === 0n) return null;
    const suffixSegments = chain.slice(lastLinkIndex + 1).map(p => path.basename(p));
    return {
      anchorChain,
      anchorPhysicalPath,
      anchorPhysicalDev: anchorPhysicalStat.dev,
      anchorPhysicalIno: anchorPhysicalStat.ino,
      suffixSegments,
    };
  } catch {
    return null;
  }
}

export function recordApprovedUserDataRoot(dir: string): void {
  const configuredPath = path.resolve(dir);
  if (recordedRootDecision && samePath(configuredPath, recordedRootDecision.configuredPath)) {
    return;
  }
  recordedRootDecision = {
    configuredPath,
    approved: captureApprovedUserDataRoot(configuredPath),
  };
}

export function resolveApprovedUserDataDirectory(dir: string): ApprovedUserDataDirectoryResolution {
  if (!recordedRootDecision?.approved) return { status: 'not-approved' };
  const configuredPath = recordedRootDecision.configuredPath;
  const logicalPath = path.resolve(dir);
  if (relativeWithin(configuredPath, logicalPath) === null) return { status: 'not-approved' };
  let current = logicalPath;
  let tail: string[] = [];
  for (;;) {
    const resolution = resolveApprovedUserDataRoot(current);
    if (resolution.status === 'approved') {
      return {
        status: 'approved',
        physicalPath: tail.length ? path.join(resolution.physicalPath, ...tail) : resolution.physicalPath,
        physicalIdentity: resolution.physicalStat.dev + ':' + resolution.physicalStat.ino,
        existingPhysicalPath: resolution.physicalPath,
      };
    }
    if (resolution.status !== 'missing') return { status: resolution.status };
    const parent = path.dirname(current);
    if (parent === current || relativeWithin(configuredPath, parent) === null) return { status: 'not-approved' };
    tail = [path.basename(current), ...tail];
    current = parent;
  }
}

export function resolveApprovedUserDataRoot(dir: string): ApprovedUserDataRootResolution {
  if (!recordedRootDecision) return { status: 'not-approved' };
  const candidate = path.resolve(dir);
  const relFromConfigured = relativeWithin(recordedRootDecision.configuredPath, candidate);
  if (relFromConfigured === null) return { status: 'not-approved' };

  const approved = recordedRootDecision.approved;
  if (!approved) {
    try {
      for (const entryPath of pathChain(recordedRootDecision.configuredPath)) {
        const stat = fs.lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
        if (!stat) return { status: 'missing' };
        if (stat.isSymbolicLink() || !stat.isDirectory() || stat.ino === 0n) return { status: 'invalidated' };
      }
      if (!samePath(fs.realpathSync.native(recordedRootDecision.configuredPath), recordedRootDecision.configuredPath)) {
        return { status: 'invalidated' };
      }
      if (relFromConfigured) {
        let current = recordedRootDecision.configuredPath;
        for (const segment of relFromConfigured.split(path.sep).filter(Boolean)) {
          current = path.join(current, segment);
          const stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
          if (!stat) return { status: 'missing' };
          if (!stat.isDirectory() || stat.ino === 0n) return { status: 'invalidated' };
        }
      }
    } catch {
      return { status: 'invalidated' };
    }
    return { status: 'not-approved' };
  }

  try {
    let lastAnchorStat: fs.BigIntStats | undefined;
    for (const expected of approved.anchorChain) {
      const live = fs.lstatSync(expected.path, { bigint: true, throwIfNoEntry: false });
      if (!live || live.ino === 0n || live.isSymbolicLink() !== expected.isLink
        || (!expected.isLink && !live.isDirectory())
        || live.dev !== expected.dev || live.ino !== expected.ino) {
        return { status: 'invalidated' };
      }
      lastAnchorStat = live;
    }
    if (!lastAnchorStat) return { status: 'invalidated' };

    const anchorPath = approved.anchorChain[approved.anchorChain.length - 1]!.path;
    const liveAnchorPhysical = fs.realpathSync.native(anchorPath);
    if (liveAnchorPhysical !== approved.anchorPhysicalPath) return { status: 'invalidated' };
    const liveAnchorPhysicalStat = fs.lstatSync(liveAnchorPhysical, { bigint: true, throwIfNoEntry: false });
    if (!liveAnchorPhysicalStat?.isDirectory() || liveAnchorPhysicalStat.ino === 0n
      || liveAnchorPhysicalStat.dev !== approved.anchorPhysicalDev
      || liveAnchorPhysicalStat.ino !== approved.anchorPhysicalIno) {
      return { status: 'invalidated' };
    }

    let configuredPhysicalPath = liveAnchorPhysical;
    let configuredPhysicalStat = liveAnchorPhysicalStat;
    let configuredLogicalStat = lastAnchorStat;

    if (approved.suffixSegments.length > 0) {
      let logicalWalk = anchorPath;
      for (const segment of approved.suffixSegments) {
        configuredPhysicalPath = path.join(configuredPhysicalPath, segment);
        logicalWalk = path.join(logicalWalk, segment);
        const physicalSeg = fs.lstatSync(configuredPhysicalPath, { bigint: true, throwIfNoEntry: false });
        const logicalSeg = fs.lstatSync(logicalWalk, { bigint: true, throwIfNoEntry: false });
        if (!physicalSeg || !logicalSeg) return { status: 'missing' };
        if (!physicalSeg.isDirectory() || physicalSeg.ino === 0n
          || !logicalSeg.isDirectory() || logicalSeg.ino === 0n
          || logicalSeg.dev !== physicalSeg.dev || logicalSeg.ino !== physicalSeg.ino) {
          return { status: 'invalidated' };
        }
        configuredPhysicalStat = physicalSeg;
        configuredLogicalStat = logicalSeg;
      }
    }

    const liveConfiguredPhysical = fs.realpathSync.native(recordedRootDecision.configuredPath);
    if (!samePath(liveConfiguredPhysical, configuredPhysicalPath)) {
      return { status: 'invalidated' };
    }
    const liveConfiguredPhysicalStat = fs.lstatSync(liveConfiguredPhysical, { bigint: true, throwIfNoEntry: false });
    if (!liveConfiguredPhysicalStat?.isDirectory() || liveConfiguredPhysicalStat.ino === 0n
      || liveConfiguredPhysicalStat.dev !== configuredPhysicalStat.dev
      || liveConfiguredPhysicalStat.ino !== configuredPhysicalStat.ino) {
      return { status: 'invalidated' };
    }
    configuredPhysicalPath = liveConfiguredPhysical;
    configuredPhysicalStat = liveConfiguredPhysicalStat;

    if (!relFromConfigured) {
      return {
        status: 'approved',
        configuredPath: recordedRootDecision.configuredPath,
        configuredPhysicalPath,
        configuredPhysicalStat,
        physicalPath: configuredPhysicalPath,
        physicalStat: configuredPhysicalStat,
        logicalStat: configuredLogicalStat,
        relativeFromConfigured: '',
      };
    }

    let physicalTarget = configuredPhysicalPath;
    let physicalTargetStat = configuredPhysicalStat;
    let logicalWalk = recordedRootDecision.configuredPath;
    let logicalTargetStat = configuredLogicalStat;
    for (const segment of relFromConfigured.split(path.sep).filter(Boolean)) {
      physicalTarget = path.join(physicalTarget, segment);
      logicalWalk = path.join(logicalWalk, segment);
      const physicalSeg = fs.lstatSync(physicalTarget, { bigint: true, throwIfNoEntry: false });
      const logicalSeg = fs.lstatSync(logicalWalk, { bigint: true, throwIfNoEntry: false });
      if (!physicalSeg || !logicalSeg) return { status: 'missing' };
      if (!physicalSeg.isDirectory() || physicalSeg.ino === 0n
        || !logicalSeg.isDirectory() || logicalSeg.ino === 0n
        || logicalSeg.dev !== physicalSeg.dev || logicalSeg.ino !== physicalSeg.ino) {
        return { status: 'invalidated' };
      }
      physicalTargetStat = physicalSeg;
      logicalTargetStat = logicalSeg;
    }

    return {
      status: 'approved',
      configuredPath: recordedRootDecision.configuredPath,
      configuredPhysicalPath,
      configuredPhysicalStat,
      physicalPath: physicalTarget,
      physicalStat: physicalTargetStat,
      logicalStat: logicalTargetStat,
      relativeFromConfigured: relFromConfigured,
    };
  } catch {
    return { status: 'invalidated' };
  }
}
