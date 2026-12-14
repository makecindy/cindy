import fs from 'node:fs';
import path from 'node:path';

interface LogicalSegmentSnapshot {
  path: string;
  isLink: boolean;
  dev: bigint;
  ino: bigint;
}

interface PendingSegmentStat {
  dev: bigint;
  ino: bigint;
}

interface ApprovedUserDataRootRecord {
  anchorChain: LogicalSegmentSnapshot[];
  anchorPhysicalPath: string;
  anchorPhysicalDev: bigint;
  anchorPhysicalIno: bigint;
  pendingSuffix: string[];
  latchedPendingStats: Array<PendingSegmentStat | null>;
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
    const anchorChain: LogicalSegmentSnapshot[] = [];
    let firstMissingIndex = chain.length;
    for (let i = 0; i < chain.length; i++) {
      const entryPath = chain[i]!;
      const stat = fs.lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
      if (!stat) {
        firstMissingIndex = i;
        break;
      }
      const isLink = stat.isSymbolicLink();
      if ((!isLink && !stat.isDirectory()) || stat.ino === 0n) return null;
      anchorChain.push({ path: entryPath, isLink, dev: stat.dev, ino: stat.ino });
    }
    if (!anchorChain.length) return null;
    const anchorPath = anchorChain[anchorChain.length - 1]!.path;
    const anchorPhysicalPath = fs.realpathSync.native(anchorPath);
    const hasLinkOrRedirection = anchorChain.some(entry => entry.isLink)
      || !samePath(anchorPhysicalPath, anchorPath);
    if (!hasLinkOrRedirection) return null;
    const anchorPhysicalStat = fs.lstatSync(anchorPhysicalPath, { bigint: true, throwIfNoEntry: false });
    if (!anchorPhysicalStat?.isDirectory() || anchorPhysicalStat.ino === 0n) return null;
    const pendingSuffix = chain.slice(firstMissingIndex).map(p => path.basename(p));
    return {
      anchorChain,
      anchorPhysicalPath,
      anchorPhysicalDev: anchorPhysicalStat.dev,
      anchorPhysicalIno: anchorPhysicalStat.ino,
      pendingSuffix,
      latchedPendingStats: pendingSuffix.map(() => null),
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

    if (approved.pendingSuffix.length > 0) {
      let logicalWalk = anchorPath;
      for (let i = 0; i < approved.pendingSuffix.length; i++) {
        const segment = approved.pendingSuffix[i]!;
        configuredPhysicalPath = path.join(configuredPhysicalPath, segment);
        logicalWalk = path.join(logicalWalk, segment);
        const physicalSeg = fs.lstatSync(configuredPhysicalPath, { bigint: true, throwIfNoEntry: false });
        const logicalSeg = fs.lstatSync(logicalWalk, { bigint: true, throwIfNoEntry: false });
        const latched = approved.latchedPendingStats[i] ?? null;
        if (!physicalSeg || !logicalSeg) {
          if (latched !== null) return { status: 'invalidated' };
          return { status: 'missing' };
        }
        if (!physicalSeg.isDirectory() || physicalSeg.ino === 0n
          || !logicalSeg.isDirectory() || logicalSeg.ino === 0n
          || logicalSeg.dev !== physicalSeg.dev || logicalSeg.ino !== physicalSeg.ino) {
          return { status: 'invalidated' };
        }
        if (latched !== null) {
          if (latched.dev !== physicalSeg.dev || latched.ino !== physicalSeg.ino) {
            return { status: 'invalidated' };
          }
        } else {
          approved.latchedPendingStats[i] = { dev: physicalSeg.dev, ino: physicalSeg.ino };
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
