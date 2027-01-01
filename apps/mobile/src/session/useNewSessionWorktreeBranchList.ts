import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { MobileWorktreeListBranchesResult } from '@/device-link/mobileMakerTransport';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  shouldAcceptWorktreeBranchListResult,
  type NewSessionWorktreeEligibility,
} from './newSessionWorktree';
import {
  captureWorktreeRepoCacheScope,
  getCachedWorktreeBranches,
  putCachedWorktreeBranches,
} from './worktreeRepoCache';

export interface WorktreeBranchListSnapshot {
  target: { deviceId: string; workingDir: string };
  branches: string[];
  remoteDefaultBranch?: string;
  remoteBranches?: string[];
  loading: boolean;
  failed: boolean;
}

export interface NewSessionWorktreeBranchListInput {
  selectedDeviceId: string;
  workingDir: string;
  worktreeEligibility: NewSessionWorktreeEligibility;
  maker: {
    worktree: {
      listBranches(baseRepo: string): Promise<MobileWorktreeListBranchesResult>;
    };
  };
  openLink: (deviceId: string) => Promise<unknown>;
  worktreeBranchList: WorktreeBranchListSnapshot | null;
  setWorktreeBranchList: Dispatch<SetStateAction<WorktreeBranchListSnapshot | null>>;
  worktreeBranchListSeqRef: { current: number };
  worktreeBranchTargetRef: { current: { deviceId: string; workingDir: string } };
}

export function useNewSessionWorktreeBranchList({
  selectedDeviceId,
  workingDir,
  worktreeEligibility,
  maker,
  openLink,
  worktreeBranchList,
  setWorktreeBranchList,
  worktreeBranchListSeqRef,
  worktreeBranchTargetRef,
}: NewSessionWorktreeBranchListInput): (force?: boolean) => void {
  return useCallback((force = false) => {
    if (!selectedDeviceId || worktreeEligibility.status !== 'eligible') return;
    const baseRepo = worktreeEligibility.baseRepo;
    const target = {
      deviceId: selectedDeviceId,
      workingDir: workingDir.trim(),
    };
    const currentMatches = worktreeBranchList != null
      && worktreeBranchList.target.deviceId === target.deviceId
      && worktreeBranchList.target.workingDir.trim() === target.workingDir;
    if (
      !force
      && currentMatches
      && !worktreeBranchList.loading
      && !worktreeBranchList.failed
    ) return;

    const seq = ++worktreeBranchListSeqRef.current;
    const cachedBranches = getCachedWorktreeBranches(selectedDeviceId, baseRepo);
    const preserved = currentMatches && worktreeBranchList.branches.length > 0
      ? {
          branches: worktreeBranchList.branches,
          remoteDefaultBranch: worktreeBranchList.remoteDefaultBranch,
          remoteBranches: worktreeBranchList.remoteBranches,
        }
      : cachedBranches
        ? {
            branches: cachedBranches.branches,
            remoteDefaultBranch: cachedBranches.remoteDefaultBranch,
            remoteBranches: cachedBranches.remoteBranches,
          }
        : null;
    setWorktreeBranchList({
      target,
      branches: preserved?.branches ?? [],
      remoteDefaultBranch: preserved?.remoteDefaultBranch,
      remoteBranches: preserved?.remoteBranches,
      loading: true,
      failed: false,
    });
    const cacheScope = captureWorktreeRepoCacheScope();
    void withTransientRemoteRetry(async () => {
      await openLink(selectedDeviceId);
      return maker.worktree.listBranches(baseRepo);
    }, { maxAttempts: 2 })
      .then((result) => {
        const latestTarget = worktreeBranchTargetRef.current;
        if (!shouldAcceptWorktreeBranchListResult({
          requestSeq: seq,
          latestSeq: worktreeBranchListSeqRef.current,
          requestTarget: target,
          latestTarget,
        })) return;
        const branches = Array.from(new Set(
          (result.branches ?? [])
            .filter((branch): branch is string => typeof branch === 'string')
            .map((branch) => branch.trim())
            .filter(Boolean),
        ));
        const remoteDefaultBranch =
          typeof result.remoteDefaultBranch === 'string' && result.remoteDefaultBranch.trim()
            ? result.remoteDefaultBranch.trim()
            : undefined;
        putCachedWorktreeBranches(cacheScope, selectedDeviceId, baseRepo, {
          branches,
          remoteDefaultBranch,
          remoteBranches: result.remoteBranches,
        });
        setWorktreeBranchList({
          target,
          branches,
          remoteDefaultBranch,
          remoteBranches: result.remoteBranches,
          loading: false,
          failed: false,
        });
      })
      .catch(() => {
        const latestTarget = worktreeBranchTargetRef.current;
        if (!shouldAcceptWorktreeBranchListResult({
          requestSeq: seq,
          latestSeq: worktreeBranchListSeqRef.current,
          requestTarget: target,
          latestTarget,
        })) return;
        setWorktreeBranchList({
          target,
          branches: preserved?.branches ?? [],
          remoteDefaultBranch: preserved?.remoteDefaultBranch,
          remoteBranches: preserved?.remoteBranches,
          loading: false,
          failed: true,
        });
      });
  }, [
    workingDir,
    maker,
    openLink,
    selectedDeviceId,
    setWorktreeBranchList,
    worktreeBranchList,
    worktreeBranchListSeqRef,
    worktreeBranchTargetRef,
    worktreeEligibility,
  ]);
}
