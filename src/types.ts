export type Status = 'complete' | 'partial' | 'failed' | 'not_applicable';

export interface Reference {
  file: string;
  line: number;
  column: number;
  sha: string;
  kind: 'call' | 'reference';
  outsideDiff: boolean;
}

export interface Unverified {
  file: string;
  line: number;
  sha: string;
  reason: string;
}

export interface Change {
  file: string;
  name: string;
  /** Other public names of the same function, when it has any. */
  aliases?: string[];
  line: number;
  sha: string;
  change: 'added' | 'modified' | 'deleted';
  references: Reference[];
  /** Total before truncating the sample of possible matches. */
  unverifiedCount: number;
  unverified: Unverified[];
}

export interface Analysis {
  status: Status;
  /** Repository files loaded in the selected project at analyzedSha. */
  filesAnalyzed: number;
  /** Changed TypeScript files whose syntax trees could be compared. */
  changedFilesCompared: number;
  changes: Change[];
  warnings: string[];
}

export interface Snapshot {
  root: string;
  sha: string;
  /** Tracked paths below `root`, because a file system can treat `a.ts` and `A.ts` as one file. */
  paths: ReadonlySet<string>;
}

export interface AnalysisInput {
  before: Snapshot;
  after: Snapshot;
  changedFiles: string[];
  tsconfig: string;
}

export interface Report extends Analysis {
  schemaVersion: 1;
  baseSha: string;
  headSha: string;
  analyzedSha: string;
  tsconfig: string;
  limitations: string[];
}
