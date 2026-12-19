export {
  isSafePosixPath,
  isValidWslDistroName,
  isWithinPosixRoot,
  parseWslUncPath,
  toWslUncPath,
  type ParsedWslPath,
  type WslUncHost,
} from './wslPathCore.js';

export {
  decodeWslOutput,
  getWslDiscoveryService,
  parseWslListVerboseOutput,
  WslDiscoveryError,
  WslDiscoveryService,
  type WslDiscoveryOptions,
  type WslDistroInfo,
  type WslDistroReadiness,
  type WslListExecFn,
  type WslReadinessFailureCode,
} from './wslDiscoveryCore.js';

export {
  buildWslChildEnv,
  buildWslExecArgs,
  createWslExecTransport,
  type WslExecOpts,
  type WslExecResult,
  type WslExecTransport,
  type WslExecTransportDeps,
  type WslKillTreeFn,
  type WslSpawnFn,
} from './wslExecTransportCore.js';

export {
  installWslFileServiceBundle,
  parseWslFileServiceProbeOutput,
  probeWslFileService,
  WSL_NODE_MIN_MAJOR,
  WSL_NODE_UNAVAILABLE_CODE,
  WSL_RESOLVE_NODE_SNIPPET,
  type InstallWslFileServiceOptions,
  type InstallWslFileServiceResult,
} from './wslFileServiceBootstrapCore.js';

export {
  computeWslSkillRelativeTarget,
  createWslSkillSymlink,
  rollbackWslSkillSymlink,
  verifyWslSkillSymlink,
  type CreateWslSkillSymlinkInput,
  type VerifyWslSkillSymlinkInput,
  type WslSkillLinkFailureCode,
  type WslSkillLinkResult,
  type WslSkillRollbackResult,
  type WslSkillRollbackStatus,
} from './wslSkillLinkCore.js';

export {
  isSemanticWslRpcError,
  isWslNativeFsEnabled,
  resetWslFallbackLogThrottle,
  resolveWslFileTarget,
  runWithWslFallback,
  setWslNativeFsEnabledOverride,
  shouldFallbackFromWslError,
  translateOptionalExpectedPathToPosix,
  translatePosixResolvedPathToUnc,
  WSL_MUTATION_OUTCOME_UNCERTAIN_CODE,
  WSL_NATIVE_FS_ENV_KEY,
  WslMutationUncertainError,
  type WslFallbackLogger,
} from './wslFileOpsCore.js';

export {
  WslSearchCoordinator,
  type WslSearchCoordinatorDeps,
  type WslSearchManagerLike,
  type WslSearchSenderLike,
  type WslSearchStartArgs,
  type WslStartSearchResult,
} from './wslSearchCoordinatorCore.js';
