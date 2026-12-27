export interface SearchQuery {
  workdir: string;
  query: string;
  caseSensitive: boolean;
  maxMatches: number;
  exclude?: readonly string[];
  excludeCaseInsensitive?: boolean;
  accepts?(relPath: string): boolean;
}

export interface SubmatchSpan {
  start: number;
  end: number;
}

export interface SearchMatch {
  searchId: string;
  relPath: string;
  lineNumber: number;
  lineText: string;
  submatches: SubmatchSpan[];
}

export interface SearchEnd {
  searchId: string;
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}

export interface SearchError {
  searchId: string;
  message: string;
}

export type SearchEvent =
  | ({ type: 'match' } & SearchMatch)
  | ({ type: 'end' } & SearchEnd)
  | ({ type: 'error' } & SearchError);
