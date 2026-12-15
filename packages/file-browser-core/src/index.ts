export {
  setFileBrowserCoreLoggerFactory,
  scopedLogger,
  type CoreLogger,
  type CoreLoggerFactory,
} from './logging.js';

export {
  listDir,
  listRoot,
  readFile,
  readFileChunk,
  FILE_CHUNK_MAX_LENGTH,
  writeFile,
  writeFileBytes,
  createFile,
  createFolder,
  renameEntry,
  deleteEntry,
  statEntry,
  XDT_TMP_SUFFIX,
  type DirEntry,
  type FileReadResult,
  type FileChunkResult,
  type FileMutationOptions,
  type FileStat,
  type ListDirOptions,
} from './scanner.js';

export {
  loadIgnoreMatcher,
  createEventIgnoreMatcher,
  WATCH_ALWAYS_IGNORE,
  __clearCacheForTesting,
  type Matcher,
} from './ignore.js';

export {
  listAllFiles,
  listAllFilesWalk,
  LIST_ALL_FILES_CAP,
  type ListAllFilesArgs,
  type ListAllFilesWalkArgs,
  type ListAllFilesResult,
} from './listAllFiles.js';

export {
  RipgrepSearcher,
  type RipgrepSearcherOptions,
  type SearcherLogger,
} from './search/RipgrepSearcher.js';

export type {
  SearchQuery,
  SearchMatch,
  SearchEnd,
  SearchError,
  SearchEvent,
  SubmatchSpan,
} from './search/types.js';

export {
  SUPPORTED_TEXT_EXTS,
  COMPOUND_EXTS,
  KNOWN_TEXT_FILENAMES,
} from './textFileExts.js';

export {
  buildWin32SystemBlocklist,
  buildSystemPathBlocklist,
  buildSystemPathBlocklistWithRealpaths,
  getSystemPathBlocklistWithRealpaths,
  stripWinNamespace,
  isPathAllowedAgainst,
  buildSensitiveMediaBlocklist,
  getSensitiveMediaBlocklist,
  isDirectoryArchiveAllowed,
  type SystemBlocklistOptions,
  type SystemPathBlocklistRealpathOptions,
  type SensitiveMediaBlocklistOptions,
} from './filePathPolicy.js';
