type CommandOptionSpec = {
  flags?: string;
  values?: string;
  attached?: string;
  detached?: string;
  literal?: string;
  long?: string;
  reviewLong?: string;
};

export type ScannedOption = { name: string; value?: string; attached: boolean };

export type ScannedArguments = {
  options: ScannedOption[];
  operands: string[];
  operandIsLast: boolean;
};

const DIGITS = '0123456789';

const GREP_OPTIONS: CommandOptionSpec = {
  flags: `${DIGITS}EFGHIJLMOPRSTUVXZabchilnopqrsuvwxyz`,
  values: 'ABCDdefm',
  literal: 'e regexp',
  long: 'after-context= basic-regexp before-context= binary binary-files= byte-offset bz2decompress color? colour? '
    + 'context= count decompress dereference-recursive devices= directories= exclude= exclude-dir= exclude-from= '
    + 'extended-regexp file= files-with-matches files-without-match fixed-strings group-separator= ignore-case '
    + 'include= include-dir= initial-tab invert-match label= line-buffered line-number line-regexp lzma max-count= '
    + 'mmap no-filename no-group-separator no-ignore-case no-messages null null-data only-matching perl-regexp '
    + 'quiet recursive regexp= silent text with-filename word-regexp xz',
};

const CHECKSUM_LONG_OPTIONS = 'binary check ignore-missing quiet status strict tag text warn zero';

const JQ_LONG_OPTIONS = 'arg= argfile= argjson= args ascii-output binary color-output compact-output exit-status from-file= indent= '
  + 'join-output jsonargs monochrome-output null-input raw-input raw-output raw-output0 rawfile= seq slurp '
  + 'slurpfile= sort-keys stream stream-errors tab unbuffered';

const READONLY_COMMAND_OPTIONS: ReadonlyMap<string, CommandOptionSpec> = new Map<string, CommandOptionSpec>([
  ['ls', {
    flags: '1%,@ABCFGHLNOPQRSUWXZabcdefghiklmnopqrstuvxy',
    values: 'DITw',
    long: 'all almost-all author block-size= classify? color? context dereference dereference-command-line '
      + 'dereference-command-line-symlink-to-dir directory dired escape file-type format= full-time '
      + 'group-directories-first hide= hide-control-chars human-readable hyperlink? ignore= ignore-backups '
      + 'indicator-style= inode kibibytes literal no-group numeric-uid-gid quote-name quoting-style= recursive '
      + 'reverse show-control-chars si size sort= tabsize= time= time-style= width= zero',
  }],
  ['pwd', { flags: 'LP', long: 'logical physical' }],
  ['cat', {
    flags: 'AETbelnstuv',
    long: 'number number-nonblank show-all show-ends show-nonprinting show-tabs squeeze-blank',
  }],
  ['head', { flags: `${DIGITS}qvz`, values: 'cn', long: 'bytes= lines= quiet silent verbose zero-terminated' }],
  ['tail', {
    flags: `${DIGITS}Ffqrvz`,
    values: 'bcns',
    long: 'blocks= bytes= debug follow? lines= max-unchanged-stats= pid= quiet retry silent sleep-interval= '
      + 'verbose zero-terminated',
  }],
  ['wc', {
    flags: 'Lclmw',
    long: 'bytes chars debug files0-from= lines max-line-length total= words',
    reviewLong: 'libxo',
  }],
  ['stat', { flags: 'FLlnqrsx', values: 'cft', long: 'cached= dereference file-system format= printf= terse' }],
  ['file', {
    flags: '0DEILNZbcdhiklnrsvz',
    values: 'FMPefm',
    long: 'apple brief checking-printout dereference exclude= exclude-quiet= extension files-from= keep-going list '
      + 'magic-file= mime mime-encoding mime-type no-buffer no-dereference no-pad parameter= print0 raw separator= '
      + 'special-files uncompress uncompress-noreport',
    reviewLong: 'compile no-sandbox preserve-date',
  }],
  ['which', { flags: 'aimps', long: 'all read-alias show-dot show-tilde skip-alias skip-dot skip-functions skip-tilde tty-only' }],
  ['type', { flags: 'PSafmpstw' }],
  ['date', {
    flags: 'Rjnu',
    values: 'dfrvz',
    attached: 'I',
    long: 'date= debug file= iso-8601? reference= resolution rfc-2822 rfc-3339= rfc-822 rfc-email uct universal utc',
    reviewLong: 'set',
  }],
  ['whoami', {}],
  ['hostname', {
    flags: 'AIadfisvy',
    long: 'alias all-fqdns all-ip-addresses domain fqdn ip-address long nis short verbose yp',
    reviewLong: 'boot file',
  }],
  ['uname', {
    flags: 'aimnoprsv',
    long: 'all hardware-platform kernel-name kernel-release kernel-version machine nodename operating-system processor',
  }],
  ['basename', { flags: 'az', values: 's', long: 'multiple suffix= zero' }],
  ['dirname', { flags: 'z', long: 'zero' }],
  ['realpath', {
    flags: 'ELPemqsz',
    long: 'canonicalize canonicalize-existing canonicalize-missing logical no-symlinks physical quiet '
      + 'relative-base= relative-to= strip zero',
  }],
  ['readlink', {
    flags: 'efmnqsvz',
    long: 'canonicalize canonicalize-existing canonicalize-missing no-newline quiet silent verbose zero',
  }],
  ['id', { flags: 'AFGPZagnpruz', long: 'context group groups name real user zero' }],
  ['tty', { flags: 's', long: 'quiet silent' }],
  ['grep', GREP_OPTIONS],
  ['egrep', GREP_OPTIONS],
  ['fgrep', GREP_OPTIONS],
  ['rg', {
    flags: '.0FHILNPSUVabchilnopqsuvwxz',
    values: 'ABCEGMTdefgjmrt',
    literal: 'e regexp',
    long: 'after-context= auto-hybrid-regex before-context= binary block-buffered byte-offset case-sensitive color= '
      + 'colors= column context= context-separator= count count-matches crlf debug dfa-size-limit= encoding= engine= '
      + 'field-context-separator= field-match-separator= file= files files-with-matches files-without-match '
      + 'fixed-strings follow generate= glob= glob-case-insensitive heading hidden hyperlink-format= iglob= ignore '
      + 'ignore-case ignore-dot ignore-exclude ignore-file= ignore-file-case-insensitive ignore-files ignore-global '
      + 'ignore-messages ignore-parent ignore-vcs include-zero invert-match json line-buffered line-number '
      + 'line-regexp max-columns= max-columns-preview max-count= max-depth= max-filesize= maxdepth= messages mmap '
      + 'multiline multiline-dotall no-auto-hybrid-regex no-binary no-block-buffered no-byte-offset no-column '
      + 'no-config no-context-separator no-crlf no-encoding no-filename no-fixed-strings no-follow '
      + 'no-glob-case-insensitive no-heading no-hidden no-ignore no-ignore-dot no-ignore-exclude '
      + 'no-ignore-file-case-insensitive no-ignore-files no-ignore-global no-ignore-messages no-ignore-parent '
      + 'no-ignore-vcs no-include-zero no-invert-match no-json no-line-buffered no-line-number '
      + 'no-max-columns-preview no-messages no-mmap no-multiline no-multiline-dotall no-one-file-system no-pcre2 '
      + 'no-pcre2-unicode no-pre no-require-git no-search-zip no-sort-files no-stats no-text no-trim no-unicode null '
      + 'null-data one-file-system only-matching passthrough passthru path-separator= pcre2 pcre2-unicode '
      + 'pcre2-version pre-glob= pretty quiet regex-size-limit= regexp= replace= require-git search-zip smart-case '
      + 'sort= sort-files sortr= stats stop-on-nonmatch text threads= trace trim type= type-add= type-clear= '
      + 'type-list type-not= unicode unrestricted vimgrep with-filename word-regexp',
    reviewLong: 'hostname-bin pre',
  }],
  ['ag', {
    flags: '0DFHLQRSUVacfhilnorstuvwz',
    values: 'ABCGWgmp',
    long: 'ackmate ackmate-dir-filter= affinity after? all-text all-types before? break case-sensitive color '
      + 'color-line-number= color-match= color-path= column context? count debug depth= file-search-regex= filename '
      + 'filename-pattern= files-with-matches files-without-matches fixed-strings follow group heading hidden '
      + 'ignore= ignore-case ignore-dir= invert-match line-numbers list-file-types literal max-count= mmap multiline '
      + 'no-affinity no-break no-color no-filename no-follow no-group no-heading no-mmap no-multiline no-numbers '
      + 'no-pager no-recurse noaffinity nobreak nocolor nofilename nofollow nogroup noheading nommap nomultiline '
      + 'nonumbers nopager norecurse null numbers one-device only-matching parallel passthrough passthru '
      + 'path-to-ignore= print-all-files print-long-lines recurse search-binary search-files search-zip silent '
      + 'skip-vcs-ignores smart-case stats stats-only unrestricted vimgrep width= word-regexp workers=',
    reviewLong: 'pager',
  }],
  ['tree', {
    flags: `${DIGITS}ACDFJNQSUXacdfghilnpqrstuvx`,
    detached: 'HILPT',
    long: 'acl authority= charset= compress= condense device dirsfirst du fflinks filelimit= filesfirst fromfile '
      + 'fromtabfile gitfile= gitignore hyperlink ignore-case info infofile= inodes matchdirs metafirst nolinks '
      + 'noreport prune scheme= selinux si sort= timefmt=',
    reviewLong: 'hintro houtro opt-toggle output',
  }],
  ['du', {
    flags: '0ADHLPSabcghklmnrsx',
    values: 'BIXdt',
    long: 'all apparent-size block-size= bytes count-links dereference dereference-args exclude= exclude-from= '
      + 'files0-from= human-readable inodes max-depth= no-dereference null one-file-system separate-dirs si summarize '
      + 'threshold= time? time-style= total',
    reviewLong: 'libxo',
  }],
  ['df', {
    flags: ',HIPYabcghiklmnv',
    values: 'BTtx',
    long: 'all block-size= exclude-type= human-readable inodes local no-sync output? portability print-type si total type=',
    reviewLong: 'libxo sync',
  }],
  ['ps', {
    flags: 'AFHLMNPSTVXZacdefhjlmrvwxy',
    values: 'CDGOUgkopqstu',
    long: 'Group= User= cols= columns= context cumulative date-format= delimiter= deselect forest format= group= '
      + 'headers info lines= no-headers noheaders pid= ppid= quick-pid= rows= sid= signames sort= tty= user= width=',
  }],
  ['diff', {
    flags: `${DIGITS}BEHNPTZabcdefinpqrstuvwy`,
    values: 'ACDFILSUWXx',
    long: 'algorithm= brief changed-group-format= color? context? ed exclude= exclude-from= expand-tabs forward-ed '
      + 'from-file= horizon-lines= ifdef= ignore-all-space ignore-blank-lines ignore-case ignore-file-name-case '
      + 'ignore-matching-lines= ignore-space-change ignore-tab-expansion ignore-trailing-space initial-tab label= '
      + 'left-column line-format= minimal new-file new-group-format= new-line-format= no-dereference '
      + 'no-ignore-file-name-case normal old-group-format= old-line-format= palette= rcs recursive '
      + 'report-identical-files show-c-function show-function-line= side-by-side speed-large-files starting-file= '
      + 'strip-trailing-cr suppress-blank-empty suppress-common-lines tabsize= text to-file= unchanged-group-format= '
      + 'unchanged-line-format= unidirectional-new-file unified? width=',
    reviewLong: 'paginate',
  }],
  ['cmp', { flags: 'bhlsvxz', values: 'in', long: 'bytes= ignore-initial= print-bytes quiet silent verbose' }],
  ['sort', {
    flags: 'CMRVbcdfghimnrsuz',
    values: 'Skt',
    long: 'batch-size= buffer-size= check? debug dictionary-order field-separator= files0-from= general-numeric-sort '
      + 'heapsort human-numeric-sort ignore-case ignore-leading-blanks ignore-nonprinting key= merge mergesort mmap '
      + 'month-sort numeric-sort parallel= qsort radixsort random-sort random-source= reverse sort= stable unique '
      + 'version-sort zero-terminated',
    reviewLong: 'compress-program output temporary-directory',
  }],
  ['uniq', {
    flags: 'cdiuz',
    values: 'fsw',
    attached: 'D',
    long: 'all-repeated? check-chars= count group? ignore-case repeated skip-chars= skip-fields= unique zero-terminated',
  }],
  ['cut', {
    flags: 'nswz',
    values: 'Obcdf',
    long: 'bytes= characters= complement delimiter= fields= no-partial only-delimited output-delimiter= '
      + 'whitespace-delimited? zero-terminated',
  }],
  ['tr', { flags: 'Ccdstu', long: 'complement delete squeeze-repeats truncate-set1' }],
  ['column', {
    flags: 'JKLdemtx',
    values: 'CEHNORSTWcilnoprs',
    long: 'color? fillrows input-separator= json keep-empty-lines output-separator= output-width= separator= table '
      + 'table-column= table-columns= table-columns-limit= table-empty-lines table-header-as-columns '
      + 'table-header-repeat table-hide= table-maxout table-name= table-noextreme= table-noheadings table-order= '
      + 'table-right= table-truncate= table-wrap= tree= tree-id= tree-parent= use-spaces= wrap-separator=',
  }],
  ['nl', {
    flags: 'p',
    values: 'bdfhilnsvw',
    long: 'body-numbering= footer-numbering= header-numbering= join-blank-lines= line-increment= no-renumber '
      + 'number-format= number-separator= number-width= section-delimiter= starting-line-number=',
  }],
  ['tac', { flags: 'br', values: 's', long: 'before regex separator=' }],
  ['jq', { flags: 'CMRSVacefhjnrs', long: JQ_LONG_OPTIONS, reviewLong: 'in-place library-path' }],
  ['yq', {
    flags: '0CMNPRSVYacehjnrvy',
    values: 'Ifopw',
    long: `${JQ_LONG_OPTIONS} colors? csv-auto-parse? csv-separator= expression= front-matter= header-preprocess? `
      + 'indentless-lists input-format= no-colors? no-doc? nul-output? output-format= prettyPrint? '
      + 'properties-array-brackets? properties-separator= string-interpolation? tojson? tsv-auto-parse? '
      + 'unwrapScalar? verbose? width= xml-attribute-prefix= xml-content-name= xml-keep-namespace? xml-raw-token? '
      + 'xml-strict-mode? yaml-compact-seq-indent? yaml-fix-merge-anchor-to-spec? yaml-output yaml-roundtrip',
    reviewLong: 'in-place inplace security split-exp split-exp-file',
  }],
  ['base64', {
    flags: 'Ddhi',
    values: 'bw',
    long: 'break= decode ignore-garbage input= wrap=',
    reviewLong: 'output',
  }],
  ['md5', {
    flags: 'bpqrtwxz',
    values: 'cs',
    long: `${CHECKSUM_LONG_OPTIONS} passthrough reverse self-test string= time-trial`,
  }],
  ['md5sum', { flags: 'bctwz', long: CHECKSUM_LONG_OPTIONS }],
  ['sha256sum', { flags: 'bctwz', long: CHECKSUM_LONG_OPTIONS }],
  ['cksum', {
    flags: 'bctwz',
    values: 'alo',
    long: `${CHECKSUM_LONG_OPTIONS} algorithm= base64 debug length= raw untagged`,
  }],
]);

const CURL_GET_OPTIONS: CommandOptionSpec = {
  flags: '012346#GINSVZfgijkqsv',
  values: 'AHXYemrwy',
  long: 'compressed connect-timeout= disable disallow-username-in-url fail fail-early fail-with-body get globoff '
    + 'happy-eyeballs-timeout-ms= head http0.9 http1.0 http1.1 http2 http2-prior-knowledge http3 http3-only '
    + 'include insecure ipv4 ipv6 limit-rate= max-filesize= max-redirs= max-time= no-buffer no-keepalive '
    + 'no-progress-meter no-sessionid no-styled-output parallel parallel-max= path-as-is progress-bar range= raw '
    + 'referer= retry= retry-all-errors retry-connrefused retry-delay= retry-max-time= show-error '
    + 'show-headers silent speed-limit= speed-time= ssl-reqd styled-output tcp-fastopen tcp-nodelay tlsv1 tlsv1.0 '
    + 'tlsv1.1 tlsv1.2 tlsv1.3 url= user-agent= verbose write-out=',
};

const UNRESTRICTED_ARGUMENT_COMMANDS: ReadonlySet<string> = new Set(['echo', 'true', 'false', 'test']);

const FIND_BARE_PRIMARIES: ReadonlySet<string> = new Set((
  '-a -acl -and -d -daystart -depth -empty -executable -false -follow -help --help -ignore_readdir_race -ls -mount '
  + '-nogroup -noignore_readdir_race -noleaf -not -nouser -nowarn -o -or -print -print0 -prune -quit -readable '
  + '-sparse -true -version --version -warn -writable -xattr -xdev'
).split(' '));

const FIND_VALUE_PRIMARIES: ReadonlySet<string> = new Set((
  '-Bmin -Btime -amin -anewer -atime -cmin -cnewer -context -ctime -f -flags -fstype -gid -group -ilname -iname '
  + '-inum -ipath -iregex -iwholename -links -lname -maxdepth -mindepth -mmin -mtime -name -path -perm -printf '
  + '-regex -regextype -samefile -size -type -uid -used -user -wholename -xattrname -xtype'
).split(' '));

const EXPANSION_PREFIX = String.raw`^(?:\$\{[^}]*\}|\$[A-Za-z_]\w*|\$[\d@*])*`;
const EXPANDS_TO_OPTION = new RegExp(String.raw`${EXPANSION_PREFIX}(?:\$?-(?!$)|\$'(?:-|\\[xuUc0-7]))`);
const BRACES_EXPAND_TO_OPTION = new RegExp(String.raw`${EXPANSION_PREFIX}\{(?=.*,)(?:.*[{,}])?-`);

const COMMANDS_WITH_WRITE_OR_RUN_OPTIONS: ReadonlySet<string> = new Set([
  'sort', 'uniq', 'find', 'rg', 'ag', 'tree', 'jq', 'yq', 'base64', 'file', 'date', 'hostname', 'diff', 'df', 'wc',
  'du', 'ps', 'sed', 'awk', 'gawk', 'mawk', 'nawk', 'git', 'gh', 'curl', 'ffprobe', 'sips', 'identify', 'mediainfo',
]);

const QUOTED_TEXT = /\\[\s\S]|\$'(?:[^'\\]|\\[\s\S])*'|\$?"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g;
const SPLITTING_EXPANSION = /`|\$(?!\{?(?:HOME|TMPDIR|USER|LOGNAME|UID|EUID|PPID)\b)[\w{(@*=^~]/;
const BRACES_ADD_OPTION = /(?:^|\s)\{(?=\S*(?:,|\.\.))(?:\S*(?:[{,}]|\.\.))?-/;
const SYMBOL_RANGE = /\{(?!\w\.\.\w\})\S\.\.\S\}/;

function markQuotedText(segment: string): string {
  const joined = segment.replace(QUOTED_TEXT, (span) => span === '\\\n' ? '' : span);
  return joined.replace(QUOTED_TEXT, (span, offset: number) => {
    const boundary = /\w/.test(joined[offset - 1] ?? '') ? ':' : '';
    if (span.startsWith("$'")) return `${boundary}-`;
    if (span.startsWith('\\')) return boundary + span.slice(1).replace(/[$`{},\s]/, '_');
    const text = span.slice(span.startsWith('$') ? 2 : 1, -1);
    return boundary + (span.startsWith("'")
      ? text.replace(/[$`{},\s]/g, '_')
      : text.replace(/\\[\s\S]|\$(?![@=])|[`{},\s]/g, '_'));
  });
}

export function readonlyCommandsWithReviewOptions(): string[] {
  return [...READONLY_COMMAND_OPTIONS.entries()]
    .filter(([, spec]) => Boolean(spec.reviewLong?.trim()))
    .map(([bin]) => bin);
}

export function isCommandWithWriteOrRunOptions(bin: string): boolean {
  return COMMANDS_WITH_WRITE_OR_RUN_OPTIONS.has(bin);
}

export function expansionMayAddOptions(bin: string, segment: string): boolean {
  if (!COMMANDS_WITH_WRITE_OR_RUN_OPTIONS.has(bin)) return false;
  const text = markQuotedText(segment);
  return SPLITTING_EXPANSION.test(text) || BRACES_ADD_OPTION.test(text) || SYMBOL_RANGE.test(text);
}

function joinContinuedLines(token: string): string {
  return token.replace(/\\\r?\n/g, '');
}

function looksLikeOption(token: string): boolean {
  return token.length > 1 && token.startsWith('-');
}

function mayExpandToOption(token: string): boolean {
  return EXPANDS_TO_OPTION.test(token) || BRACES_EXPAND_TO_OPTION.test(token);
}

function withoutOutputRedirections(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (/^(?:\d*|&)>{1,2}(?:\/dev\/null|&(?:\d+|-))$/.test(token)) continue;
    if (/^(?:\d*|&)>{1,2}$/.test(token) && args[index + 1] === '/dev/null') {
      index += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

function longOptionArity(
  spec: CommandOptionSpec,
  name: string,
  acceptAbbreviations: boolean,
): 'none' | 'optional' | 'required' | null {
  const entries = `${spec.long ?? ''} help version`.trim().split(' ');
  const exact = entries.filter((entry) => entry.replace(/[=?]$/, '') === name);
  const abbreviated = acceptAbbreviations && !exact.length
    && !(spec.reviewLong ?? '').split(' ').some((entry) => entry.startsWith(name));
  const candidates = abbreviated ? entries.filter((entry) => entry.startsWith(name)) : exact;
  const suffixes = new Set(candidates.map((entry) => /[=?]$/.exec(entry)?.[0] ?? ''));
  if (suffixes.size !== 1) return null;
  if (suffixes.has('=')) return 'required';
  return suffixes.has('?') ? 'optional' : 'none';
}

function scanArguments(
  spec: CommandOptionSpec,
  rawArgs: readonly string[],
  acceptAbbreviations = true,
): ScannedArguments | null {
  const args = withoutOutputRedirections(rawArgs).map(joinContinuedLines);
  const isLiteral = (name: string): boolean => (spec.literal ?? '').split(' ').includes(name);
  const options: ScannedOption[] = [];
  const operands: string[] = [];
  let firstOperandIndex = -1;
  let optionsEnded = false;
  let mayAwaitValue = false;
  let awaitsLiteral = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!.replace(/\\/g, '');
    if (awaitsLiteral || (mayAwaitValue && /^-\d/.test(token))) {
      awaitsLiteral = false;
      mayAwaitValue = false;
      continue;
    }
    if (!optionsEnded && token === '--') {
      optionsEnded = !mayAwaitValue;
      mayAwaitValue = false;
      continue;
    }
    if (optionsEnded || !looksLikeOption(token)) {
      if (!optionsEnded && mayExpandToOption(args[index]!)) return null;
      if (!mayAwaitValue) {
        if (firstOperandIndex < 0) firstOperandIndex = index;
        operands.push(token);
      }
      mayAwaitValue = false;
      continue;
    }
    const next = args[index + 1]?.replace(/\\/g, '');
    mayAwaitValue = false;
    if (token.startsWith('--')) {
      const equals = token.indexOf('=');
      const name = token.slice(2, equals < 0 ? undefined : equals);
      const arity = longOptionArity(spec, name, acceptAbbreviations);
      if (arity === null || (arity === 'none' && equals >= 0)) return null;
      mayAwaitValue = arity === 'required' && equals < 0;
      awaitsLiteral = mayAwaitValue && isLiteral(name);
      options.push({
        name,
        value: equals >= 0 ? token.slice(equals + 1) : mayAwaitValue ? next : undefined,
        attached: equals >= 0,
      });
      continue;
    }
    for (let position = 1; position < token.length; position += 1) {
      const name = token[position]!;
      const rest = token.slice(position + 1);
      if (spec.values?.includes(name)) {
        mayAwaitValue = rest.length === 0;
        awaitsLiteral = mayAwaitValue && isLiteral(name);
        options.push({ name, value: rest || next, attached: rest.length > 0 });
        break;
      }
      if (spec.attached?.includes(name)) {
        options.push({ name, value: rest || undefined, attached: rest.length > 0 });
        break;
      }
      if (spec.detached?.includes(name)) mayAwaitValue = true;
      else if (!spec.flags?.includes(name)) return null;
      options.push({ name, attached: false });
    }
  }
  return {
    options,
    operands,
    operandIsLast: firstOperandIndex < 0 || firstOperandIndex === args.length - 1,
  };
}

const INPUT_ONLY_AFTER_OPTIONS: ReadonlySet<string> = new Set([
  'sort', 'rg', 'ag', 'tree', 'file', 'base64', 'wc', 'du', 'df', 'diff',
]);
const UNKNOWN_OPTION = '--unknown-option';

export function argumentsBeforeInputs(bin: string, args: readonly string[]): number | null {
  if (/^[gmn]?awk$/.test(bin)) {
    let index = 0;
    while (args[index] !== '--' && looksLikeOption(args[index] ?? '')) {
      index += /^(?:-[Fv]|--field-separator|--assign)$/.test(args[index]!) ? 2 : 1;
    }
    return index + (args[index] === '--' ? 2 : 1);
  }
  const marker = args.indexOf('--');
  if (marker < 0) return null;
  const before = args.slice(0, marker);
  if (bin === 'sed') {
    let hasScript = false;
    for (const arg of before) {
      if (!arg.startsWith('-')) hasScript = true;
      else if (!/^-[nEr]+$/.test(arg)) return null;
    }
    return marker + (hasScript ? 1 : 2);
  }
  const spec = INPUT_ONLY_AFTER_OPTIONS.has(bin) ? READONLY_COMMAND_OPTIONS.get(bin) : undefined;
  if (!spec || (bin === 'base64' && before.some((arg) => /^-\w*i/.test(arg)))) return null;
  const endsOptions = scanArguments(spec, [...before, '--', UNKNOWN_OPTION]) !== null;
  return endsOptions && scanArguments(spec, [...before, UNKNOWN_OPTION]) === null ? marker + 1 : null;
}

function findExpressionIsReadOnly(rawArgs: readonly string[]): boolean {
  const args = withoutOutputRedirections(rawArgs).map(joinContinuedLines);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!.replace(/\\/g, '');
    if (!looksLikeOption(token)) {
      if (mayExpandToOption(args[index]!)) return false;
      continue;
    }
    if (FIND_VALUE_PRIMARIES.has(token) || /^-newer(?:[aBcm][aBcmt])?$/.test(token)) {
      index += 1;
      continue;
    }
    if (!FIND_BARE_PRIMARIES.has(token) && !/^-(?:[EHLPXdsx]+|O\d)$/.test(token)) return false;
  }
  return true;
}

function processListingHidesEnvironment({ options, operands }: ScannedArguments): boolean {
  if (operands.some((operand) => /^[A-Za-z][A-Za-z\d]*$/.test(operand) && operand.includes('e'))) return false;
  if ([...operands, ...options.map(({ value }) => value ?? '')].some((text) => /environ/i.test(text))) return false;
  if (options.some(({ name, value, attached }) => name === 'u' && attached && /e/i.test(value ?? ''))) return false;
  const names = new Set(options.map(({ name }) => name));
  return !(names.has('e') && ['S', 'X', 'h', 'r', 'v', 'x'].some((name) => names.has(name)));
}

export function readonlyCommandArgumentsAreSafe(bin: string, args: readonly string[]): boolean {
  if (UNRESTRICTED_ARGUMENT_COMMANDS.has(bin)) return true;
  if (bin === 'find') return findExpressionIsReadOnly(args);
  const spec = READONLY_COMMAND_OPTIONS.get(bin);
  const scanned = spec ? scanArguments(spec, args) : null;
  if (!scanned) return false;
  if (bin === 'uniq') {
    return scanned.operandIsLast && scanned.operands.every((operand) => !/[{*?[$]/.test(operand));
  }
  if (bin === 'hostname') return scanned.operands.length === 0;
  if (bin === 'date') {
    const names = scanned.options.map(({ name }) => name);
    return names.includes('j') || scanned.operands.every((operand) =>
      operand.startsWith('+') || (!names.includes('f') && !/^[\d$]/.test(operand)));
  }
  if (bin === 'ps') return processListingHidesEnvironment(scanned);
  return true;
}

export function scanCurlGetOptions(args: readonly string[]): ScannedOption[] | null {
  const scanned = scanArguments(CURL_GET_OPTIONS, args, false);
  if (!scanned) return null;
  const isSafe = scanned.options.every(({ name, value, attached }) => {
    if (name.length > 1 && attached) return false;
    if (name === 'X') return /^(?:GET|HEAD|OPTIONS)$/i.test(value ?? '');
    if (name === 'w' || name === 'write-out') return value !== undefined && !value.startsWith('@');
    if (name === 'H') {
      return value !== undefined
        && !/^\s*(?:@|authorization|cookie|x-api-key|x-auth|proxy-authorization)/i.test(value);
    }
    return true;
  });
  return isSafe ? scanned.options : null;
}
