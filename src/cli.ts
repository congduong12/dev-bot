import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { parseArgs } from 'node:util';
import {
  findChangedPaths,
  findWorkTreeRoot,
  isSourceFile,
  listTree,
  resolveMerge,
  resolvePair,
  withTemporaryDirectory,
  writeSnapshot,
} from './git.js';
import type { Comparison, TreeFile } from './git.js';
import { countReferences, countUnverified, renderMarkdown } from './report.js';
import type { Analysis, Report } from './types.js';
import { analyze, listConfigurationFiles, summarizeList } from './typescript.js';

type ComparisonTarget =
  | { mode: 'pair'; base: string; head: string }
  | {
      mode: 'merge';
      mergeReference: string;
      expectedBase: string | undefined;
      expectedHead: string | undefined;
    };

interface AnalyzeOptions {
  repository: string;
  tsconfig: string;
  outputDirectory: string;
  target: ComparisonTarget;
}

type Command =
  { kind: 'help' } | { kind: 'version' } | { kind: 'analyze'; options: AnalyzeOptions };

interface TargetValues {
  base?: string | undefined;
  head?: string | undefined;
  merge?: string | undefined;
  'expected-base'?: string | undefined;
  'expected-head'?: string | undefined;
}

const VERSION = '0.1.0';

const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const MAX_MESSAGE_LENGTH = 500;
const MAX_PRINTED_FAILURES = 5;

const USAGE = `Usage:
  dev-bot analyze --base <ref> --head <ref> [options]
  dev-bot analyze --merge <ref> [--expected-base <sha>] [--expected-head <sha>] [options]

Comparison:
  --base <ref>            Commit before the change
  --head <ref>            Commit after the change
  --merge <ref>           Merge commit to compare with its first parent
  --expected-base <sha>   Fail unless this is the first parent of --merge
  --expected-head <sha>   Fail unless this is the second parent of --merge

Options:
  --repo <path>           Git repository (default: .)
  --tsconfig <path>       tsconfig path relative to the repository root (default: tsconfig.json)
  --output-dir <path>     Directory for report.json and report.md (default: ./reports)
  -h, --help              Show this help
  --version               Show the version

Exit codes:
  0  Analysis finished (complete, partial or not applicable)
  1  Analysis failed
  2  Invalid command line
`;

const LIMITATIONS = [
  'Indirect coupling through databases, queues, caches, HTTP APIs, files or environment variables is not detected.',
  'Dynamic dispatch, such as computed property access, reflection, string-based dependency injection or computed imports, can hide references.',
  'Dependencies are not installed in the analyzed snapshots, so types that come from packages can be unresolved.',
  'Confirmed references cover only the selected TypeScript project. Text matches elsewhere are candidates.',
  'Symbolic links, submodules, node_modules, Yarn files and files that Git does not track are excluded.',
  'A renamed file is treated as one deleted file and one added file.',
];

const CONFIGURATION_FILE = /(?:^|\/)(?:[jt]sconfig[^/]*\.jsonc?|package\.json)$/;

const UNRESOLVED_COMPARISON: Comparison = { baseSha: '', headSha: '', analyzedSha: '' };

export async function run(args: string[]): Promise<number> {
  let command: Command;
  try {
    command = parseCommandLine(args);
  } catch (error) {
    printLine(process.stderr, describeError(error));
    printLine(process.stderr, 'Run "dev-bot --help" for usage.');
    return EXIT_USAGE;
  }

  switch (command.kind) {
    case 'help':
      process.stdout.write(USAGE);
      return EXIT_SUCCESS;
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return EXIT_SUCCESS;
    case 'analyze':
      return runAnalysis(command.options);
  }
}

function parseCommandLine(args: string[]): Command {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      merge: { type: 'string' },
      'expected-base': { type: 'string' },
      'expected-head': { type: 'string' },
      repo: { type: 'string' },
      tsconfig: { type: 'string' },
      'output-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });

  if (values.help) {
    return { kind: 'help' };
  }
  if (values.version) {
    return { kind: 'version' };
  }
  if (positionals.length !== 1 || positionals[0] !== 'analyze') {
    throw new Error('Expected exactly one command: analyze.');
  }

  return {
    kind: 'analyze',
    options: {
      repository: resolve(values.repo ?? '.'),
      tsconfig: values.tsconfig ?? 'tsconfig.json',
      outputDirectory: resolve(values['output-dir'] ?? 'reports'),
      target: readTarget(values),
    },
  };
}

function readTarget(values: TargetValues): ComparisonTarget {
  const { base, head, merge } = values;
  const expectedBase = values['expected-base'];
  const expectedHead = values['expected-head'];

  if (merge !== undefined) {
    if (base !== undefined || head !== undefined) {
      throw new Error('Use either --merge or --base with --head, not both.');
    }
    return { mode: 'merge', mergeReference: merge, expectedBase, expectedHead };
  }
  if (expectedBase !== undefined || expectedHead !== undefined) {
    throw new Error('--expected-base and --expected-head require --merge.');
  }
  if (base === undefined || head === undefined) {
    throw new Error('analyze requires --base and --head, or --merge.');
  }
  return { mode: 'pair', base, head };
}

function runAnalysis(options: AnalyzeOptions): number {
  const report = createReport(options);

  try {
    writeReports(options, report);
  } catch (error) {
    printLine(process.stderr, `Could not write the reports. ${describeError(error)}`);
    return EXIT_FAILURE;
  }

  printSummary(report);
  printLine(process.stdout, `Reports written to ${options.outputDirectory}`);
  return report.status === 'failed' ? EXIT_FAILURE : EXIT_SUCCESS;
}

/** Turns every failure into a failed report, keeping the commits when they are already known. */
function createReport(options: AnalyzeOptions): Report {
  let tsconfig = options.tsconfig;
  let comparison = UNRESOLVED_COMPARISON;
  let analysis: Analysis;

  try {
    tsconfig = normalizeTsconfigPath(options.tsconfig);
    comparison = resolveComparison(options.repository, options.target);
    analysis = analyzeComparison(options.repository, comparison, tsconfig);
  } catch (error) {
    analysis = {
      status: 'failed',
      filesAnalyzed: 0,
      changedFilesCompared: 0,
      changes: [],
      warnings: [describeError(error)],
    };
  }

  return {
    schemaVersion: 1,
    ...comparison,
    tsconfig,
    ...analysis,
    limitations: [...LIMITATIONS],
  };
}

function normalizeTsconfigPath(tsconfig: string): string {
  const normalized = posix.normalize(tsconfig.replaceAll('\\', '/'));
  const isOutsideRepository =
    normalized === '..' || normalized.startsWith('../') || win32.isAbsolute(normalized);

  if (normalized === '.' || isOutsideRepository) {
    throw new Error('--tsconfig must be a file path relative to the repository root.');
  }
  return normalized;
}

function resolveComparison(repository: string, target: ComparisonTarget): Comparison {
  if (target.mode === 'pair') {
    return resolvePair(repository, target.base, target.head);
  }
  return resolveMerge(repository, target.mergeReference, {
    base: target.expectedBase,
    head: target.expectedHead,
  });
}

function analyzeComparison(repository: string, comparison: Comparison, tsconfig: string): Analysis {
  const beforeTree = listTree(repository, comparison.baseSha, tsconfig);
  const afterTree = listTree(repository, comparison.analyzedSha, tsconfig);
  const changedPaths = findChangedPaths(beforeTree.files, afterTree.files);
  const changedFiles = changedPaths.filter(isSourceFile);

  const listSkippedPaths = (analysis: Analysis): string[] => {
    const before = beforeTree.skipped;
    const after = afterTree.skipped;
    const paths = [...new Set([...before.keys(), ...after.keys()])];
    // Without a comparison, a link only matters when the change touches the link itself.
    if (analysis.status !== 'not_applicable') return paths;
    return paths.filter((path) => before.get(path) !== after.get(path));
  };

  if (changedPaths.length === 0) {
    const analysis: Analysis = {
      status: 'not_applicable',
      filesAnalyzed: 0,
      changedFilesCompared: 0,
      changes: [],
      warnings: [],
    };
    return addInputWarnings(analysis, listSkippedPaths(analysis), false);
  }

  // Without source changes, only the configuration files can matter.
  const selectFiles = (files: TreeFile[]): TreeFile[] =>
    changedFiles.length > 0 ? files : files.filter((file) => !isSourceFile(file.path));

  return withTemporaryDirectory((directory) => {
    const before = writeSnapshot(
      repository,
      comparison.baseSha,
      selectFiles(beforeTree.files),
      join(directory, 'before'),
    );
    const after = writeSnapshot(
      repository,
      comparison.analyzedSha,
      selectFiles(afterTree.files),
      join(directory, 'after'),
    );
    const configurationFiles = new Set(
      [before, after].flatMap((snapshot) => listConfigurationFiles(snapshot, tsconfig)),
    );
    const configurationChanged = changedPaths.some(
      (path) => configurationFiles.has(path) || CONFIGURATION_FILE.test(path),
    );
    const analysis = analyze({ before, after, changedFiles, tsconfig });
    return addInputWarnings(analysis, listSkippedPaths(analysis), configurationChanged);
  });
}

function addInputWarnings(
  analysis: Analysis,
  skippedPaths: string[],
  configurationChanged: boolean,
): Analysis {
  const warnings = [...analysis.warnings];
  const status =
    (configurationChanged || skippedPaths.length > 0) && analysis.status !== 'failed'
      ? 'partial'
      : analysis.status;

  if (configurationChanged) {
    warnings.push(
      'A tsconfig, jsconfig or package.json file, or a file that the tsconfig extends, changed. ' +
        'Its effect on module and type resolution is not listed as a change.',
    );
  }
  if (skippedPaths.length > 0) {
    warnings.push(
      `Source or configuration paths were skipped because they are links, submodules or unsafe names: ${summarizeList(skippedPaths)}.`,
    );
  }

  return { ...analysis, status, warnings };
}

function writeReports(options: AnalyzeOptions, report: Report): void {
  const { outputDirectory, repository } = options;
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const markdown = renderMarkdown(report);

  // A checked out change could contain a link that redirects the reports to another location.
  for (const parent of [process.cwd(), repository, findWorkTreeRoot(repository)]) {
    assertNoSymbolicLinks(parent, outputDirectory);
  }

  mkdirSync(outputDirectory, { recursive: true });
  for (const name of ['report.json', 'report.md']) {
    if (lstatSync(join(outputDirectory, name), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`${name} is a directory. Choose a different --output-dir.`);
    }
  }
  replaceFile(join(outputDirectory, 'report.json'), json);
  replaceFile(join(outputDirectory, 'report.md'), markdown);
}

/** Checks the path components below `parent`. Directories outside of it were chosen explicitly. */
function assertNoSymbolicLinks(parent: string, directory: string): void {
  const relativePath = relative(parent, directory);
  const isOutsideParent =
    relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
  if (relativePath === '' || isOutsideParent) {
    return;
  }

  let currentPath = parent;
  for (const segment of relativePath.split(sep)) {
    currentPath = join(currentPath, segment);
    if (lstatSync(currentPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('--output-dir must not pass through a symbolic link.');
    }
  }
}

/** Renaming replaces an existing symbolic link instead of writing to its target. */
function replaceFile(path: string, content: string): void {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, content, { flag: 'wx' });
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function printSummary(report: Report): void {
  printLine(process.stdout, `Status: ${report.status}`);
  printLine(
    process.stdout,
    `Project files: ${report.filesAnalyzed}, changed files compared: ${report.changedFilesCompared}, ` +
      `changed exports: ${report.changes.length}, ` +
      `references: ${countReferences(report.changes)}, ` +
      `unverified: ${countUnverified(report.changes)}, ` +
      `warnings: ${report.warnings.length}`,
  );

  if (report.status === 'failed') {
    for (const warning of report.warnings.slice(0, MAX_PRINTED_FAILURES)) {
      printLine(process.stderr, warning);
    }
  }
}

function printLine(stream: NodeJS.WritableStream, message: string): void {
  stream.write(`dev-bot: ${toSafeText(message)}\n`);
}

function describeError(error: unknown): string {
  return toSafeText(error instanceof Error ? error.message : 'Unknown error');
}

/**
 * Messages can contain text from the analyzed repository. An allowlist keeps them on one line
 * and prevents GitHub runner commands ("::name::" and "##[name]"), escape codes and markup.
 */
function toSafeText(text: string): string {
  return text
    .slice(0, MAX_MESSAGE_LENGTH)
    .replace(/[^\p{L}\p{M}\p{N} .,:;'"()[\]=@%/\\_^~+-]+/gu, '?')
    .replace(/:{2,}/g, ':');
}
