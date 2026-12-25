import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve, sep } from 'node:path';
import type { Snapshot } from './types.js';

/** The commits of one comparison. The "before" side is always `baseSha`, the "after" side `analyzedSha`. */
export interface Comparison {
  baseSha: string;
  headSha: string;
  analyzedSha: string;
}

export interface ExpectedParents {
  base: string | undefined;
  head: string | undefined;
}

export interface TreeFile {
  path: string;
  objectId: string;
  size: number;
}

export interface TreeListing {
  files: TreeFile[];
  /** Relevant paths left out, such as symbolic links, with the Git entry that identifies them. */
  skipped: Map<string, string>;
}

interface GitOptions {
  input?: Buffer;
  maxBuffer?: number;
}

export class GitError extends Error {
  override name = 'GitError';
}

export const SOURCE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.astro',
];
const CONFIGURATION_EXTENSIONS = new Set(['.json', '.jsonc']);
/** Dependencies and package manager files, which Yarn can store in the repository. */
const EXCLUDED_SEGMENTS = new Set(['.git', 'node_modules', '.yarn', '.pnp.cjs', '.pnp.loader.mjs']);

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Matches regular files only: symbolic links use mode 120000 and submodules 160000. */
const REGULAR_FILE_ENTRY = /^100\d{3} blob ([0-9a-f]+) +(\S+)$/;
/** Characters, endings and device names that Windows does not treat as an ordinary file name. */
const WINDOWS_UNSAFE_SEGMENT =
  /[<>:"|?*\p{Cc}]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/iu;

const NUL = 0x00;
const TAB = 0x09;
const LINE_FEED = 0x0a;

const MEBIBYTE = 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * MEBIBYTE;
const MAX_BATCH_BYTES = 32 * MEBIBYTE;
const MAX_BATCH_HEADER_BYTES = 128;

export function resolvePair(repository: string, base: string, head: string): Comparison {
  const baseSha = resolveCommit(repository, base, '--base');
  const headSha = resolveCommit(repository, head, '--head');
  return { baseSha, headSha, analyzedSha: headSha };
}

/** Compares a merge commit with its first parent, which is the state of the target branch. */
export function resolveMerge(
  repository: string,
  mergeReference: string,
  expected: ExpectedParents,
): Comparison {
  const mergeSha = resolveCommit(repository, mergeReference, '--merge');
  const output = runGit(repository, ['rev-list', '--parents', '--max-count=1', mergeSha]);
  const [, ...parents] = output.toString('utf8').trim().split(' ');
  const [baseSha, headSha] = parents;

  if (parents.length !== 2 || baseSha === undefined || headSha === undefined) {
    throw new GitError(
      `--merge must be a merge commit with exactly 2 parents, but ${parents.length} are available. ` +
        'A shallow clone needs a fetch depth of at least 2.',
    );
  }

  assertExpectedParent('--expected-base', expected.base, baseSha);
  assertExpectedParent('--expected-head', expected.head, headSha);
  return { baseSha, headSha, analyzedSha: mergeSha };
}

/** Lists the tracked source and configuration files of a commit without writing anything. */
export function listTree(repository: string, commitSha: string, tsconfig: string): TreeListing {
  const output = runGit(repository, ['ls-tree', '-r', '-z', '-l', '--full-tree', commitSha]);
  const files: TreeFile[] = [];
  const skipped = new Map<string, string>();

  for (const record of splitByNul(output)) {
    const pathStart = record.indexOf(TAB) + 1;
    const entryText = record.toString('latin1', 0, pathStart - 1);
    const entry = REGULAR_FILE_ENTRY.exec(entryText);
    const objectId = entry?.[1];
    const size = Number(entry?.[2]);
    const pathBytes = record.subarray(pathStart);
    const path = pathBytes.toString('utf8');

    if (!belongsInSnapshot(path, tsconfig)) {
      continue;
    }
    if (objectId === undefined || !isUtf8(pathBytes) || !path.split('/').every(isSafeSegment)) {
      skipped.set(path, entryText);
      continue;
    }
    // Git prints "BAD" instead of a size when a partial clone lacks the object.
    if (!Number.isSafeInteger(size)) {
      throw missingObjectError();
    }
    files.push({ path, objectId, size });
  }

  return { files, skipped };
}

/** Returns added, modified and deleted paths. A rename yields both its old and its new path. */
export function findChangedPaths(before: TreeFile[], after: TreeFile[]): string[] {
  const remainingBefore = new Map(
    before.map((file): [string, string] => [file.path, file.objectId]),
  );
  const addedOrModified: string[] = [];

  for (const file of after) {
    if (remainingBefore.get(file.path) !== file.objectId) {
      addedOrModified.push(file.path);
    }
    remainingBefore.delete(file.path);
  }

  const deleted = remainingBefore.keys();
  return [...addedOrModified, ...deleted].sort();
}

export function isSourceFile(path: string): boolean {
  return SOURCE_EXTENSIONS.includes(posix.extname(path));
}

/** Writes raw Git blobs below `root`, so no checkout, filter or hook can run. */
export function writeSnapshot(
  repository: string,
  commitSha: string,
  files: TreeFile[],
  root: string,
): Snapshot {
  mkdirSync(root);

  for (const batch of groupIntoBatches(files)) {
    for (const { path, content } of readBlobs(repository, batch)) {
      writeSnapshotFile(root, path, content);
    }
  }

  return { root, sha: commitSha, paths: new Set(files.map((file) => file.path)) };
}

/** Provides a private temporary directory and removes it even when the callback throws. */
export function withTemporaryDirectory<Result>(
  useDirectory: (directory: string) => Result,
): Result {
  // The real path keeps file names comparable with those TypeScript reports (macOS links /var).
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'dev-bot-')));
  try {
    return useDirectory(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Returns the repository itself when it has no work tree or cannot be read. */
export function findWorkTreeRoot(repository: string): string {
  try {
    const output = runGit(repository, ['rev-parse', '--show-cdup']).toString('utf8');
    const pathToRoot = output.replace(/\r?\n$/, '');
    const root = resolve(repository, pathToRoot);
    // When `repository` links to a subdirectory, its own parents are not in the work tree.
    const realRoot = realpathSync(resolve(realpathSync(repository), pathToRoot));
    return realpathSync(root) === realRoot ? root : realRoot;
  } catch {
    return repository;
  }
}

function resolveCommit(repository: string, reference: string, optionName: string): string {
  let output: Buffer;
  try {
    output = runGit(repository, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${reference}^{commit}`,
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    throw new GitError(`Could not resolve ${optionName} to a commit. ${reason}`, { cause: error });
  }

  const sha = output.toString('utf8').trim();
  if (!OBJECT_ID.test(sha)) {
    throw new GitError(`${optionName} must identify exactly one commit.`);
  }
  return sha;
}

function assertExpectedParent(
  optionName: string,
  expected: string | undefined,
  actual: string,
): void {
  if (expected === undefined) {
    return;
  }
  const expectedSha = expected.toLowerCase();
  if (!OBJECT_ID.test(expectedSha)) {
    throw new GitError(`${optionName} must be a full commit hash.`);
  }
  if (expectedSha !== actual) {
    throw new GitError(
      `${optionName} is ${expectedSha}, but the merge commit has parent ${actual}. ` +
        'The merge reference may be outdated.',
    );
  }
}

function belongsInSnapshot(path: string, tsconfig: string): boolean {
  const isExcluded = path
    .split('/')
    .some((segment) => EXCLUDED_SEGMENTS.has(segment.toLowerCase()));
  if (isExcluded) {
    return false;
  }
  return (
    path === tsconfig || isSourceFile(path) || CONFIGURATION_EXTENSIONS.has(posix.extname(path))
  );
}

function isSafeSegment(segment: string): boolean {
  // TypeScript treats a backslash as a separator on every platform, so "a\..\b" could traverse.
  if (segment === '' || segment === '.' || segment === '..' || segment.includes('\\')) {
    return false;
  }
  return process.platform !== 'win32' || !WINDOWS_UNSAFE_SEGMENT.test(segment);
}

function splitByNul(output: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(NUL, start);
    if (end === -1) {
      throw new GitError('git ls-tree returned incomplete output.');
    }
    records.push(output.subarray(start, end));
    start = end + 1;
  }
  return records;
}

/** Limits how much file content is held in memory at once. */
function groupIntoBatches(files: TreeFile[]): TreeFile[][] {
  const batches: TreeFile[][] = [];
  let currentBatch: TreeFile[] = [];
  let currentBytes = 0;

  for (const file of files) {
    if (currentBatch.length > 0 && currentBytes + file.size > MAX_BATCH_BYTES) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBytes = 0;
    }
    currentBatch.push(file);
    currentBytes += file.size;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }
  return batches;
}

function readBlobs(repository: string, files: TreeFile[]): { path: string; content: Buffer }[] {
  const contentBytes = files.reduce((total, file) => total + file.size, 0);
  const output = runGit(repository, ['cat-file', '--batch'], {
    input: Buffer.from(files.map((file) => `${file.objectId}\n`).join('')),
    maxBuffer: contentBytes + files.length * MAX_BATCH_HEADER_BYTES,
  });

  // Each response is "<object id> blob <size>\n<content>\n", in the order of the requests.
  let offset = 0;
  return files.map((file) => {
    const expectedHeader = Buffer.from(`${file.objectId} blob ${file.size}\n`);
    const contentStart = offset + expectedHeader.length;
    const contentEnd = contentStart + file.size;
    const hasExpectedHeader = output.subarray(offset, contentStart).equals(expectedHeader);

    if (!hasExpectedHeader || output[contentEnd] !== LINE_FEED) {
      throw missingObjectError();
    }
    offset = contentEnd + 1;
    return { path: file.path, content: output.subarray(contentStart, contentEnd) };
  });
}

function writeSnapshotFile(root: string, path: string, content: Buffer): void {
  const target = join(root, ...path.split('/'));
  if (!target.startsWith(root + sep)) {
    throw new GitError('A tracked path resolves outside the snapshot directory.');
  }

  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR') {
      throw new GitError(
        'Two tracked paths collide on this file system, for example because they differ only ' +
          'in case. Run dev-bot on a case-sensitive file system.',
        { cause: error },
      );
    }
    throw error;
  }
}

function missingObjectError(): GitError {
  return new GitError(
    'A Git object could not be read from the local repository. ' +
      'Partial clones (git clone --filter) are not supported.',
  );
}

function runGit(repository: string, args: string[], options: GitOptions = {}): Buffer {
  const commandName = `git ${args[0] ?? ''}`;
  const result = spawnSync('git', ['-C', repository, ...args], {
    // Windows looks for executables in the working directory first, so never use the repository.
    cwd: dirname(process.execPath),
    env: createGitEnvironment(),
    input: options.input,
    maxBuffer: options.maxBuffer ?? DEFAULT_MAX_OUTPUT_BYTES,
    windowsHide: true,
  });

  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new GitError(`Could not run ${commandName} (${code}).`, { cause: result.error });
  }
  if (result.status !== 0) {
    const messages = result.stderr.toString('utf8').trim().split('\n');
    if (messages.some((message) => message.includes('promisor remote'))) {
      throw missingObjectError();
    }
    const reason = messages.find((message) => message.startsWith('fatal:')) ?? messages[0];
    throw new GitError(`${commandName} failed: ${reason || 'no error message'}`);
  }
  return result.stdout;
}

function createGitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Git sets these inside hooks, where they would silently override --repo.
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    // Read exactly the requested commits, without network access or prompts.
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    // Older Git versions ignore the previous variable, so allow no transport either.
    GIT_ALLOW_PROTOCOL: 'none',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}
