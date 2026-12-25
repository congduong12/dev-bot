import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/cli.js';
import type { Report } from '../src/types.js';
import {
  GitError,
  findChangedPaths,
  listTree,
  resolveMerge,
  resolvePair,
  withTemporaryDirectory,
  writeSnapshot,
} from '../src/git.js';

interface TreeEntry {
  path: string;
  content: string;
  mode?: string;
}

const TSCONFIG = 'tsconfig.json';
const NO_EXPECTED_PARENTS = { base: undefined, head: undefined };
const isWindows = process.platform === 'win32';

let repository: string;

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'dev-bot-test-'));
  git(['init', '--quiet']);
});

afterEach(() => {
  rmSync(repository, { recursive: true, force: true });
});

function git(args: string[], input?: string): string {
  const output = execFileSync('git', args, {
    cwd: repository,
    encoding: 'utf8',
    input,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return output.trim();
}

/** Builds commits directly from the index, so paths do not depend on the local file system. */
function commit(entries: TreeEntry[], parents: string[] = []): string {
  const indexEntries = entries.map(({ path, content, mode = '100644' }) => {
    const objectId = git(['hash-object', '-w', '--stdin'], content);
    return `${mode} ${objectId}\t${path}\0`;
  });

  git(['read-tree', '--empty']);
  git(['update-index', '-z', '--index-info'], indexEntries.join(''));
  const tree = git(['write-tree']);
  const parentArguments = parents.flatMap((parent) => ['-p', parent]);
  return git(['commit-tree', tree, ...parentArguments, '-m', 'test commit']);
}

function listPaths(commitSha: string): string[] {
  return listTree(repository, commitSha, TSCONFIG).files.map((file) => file.path);
}

describe('Git to CLI integration', () => {
  async function check(expectedExit: number, ...options: string[]): Promise<Report> {
    const dir = join(repository, 'reports');
    expect(await run(['analyze', '--repo', repository, '--output-dir', dir, ...options])).toBe(
      expectedExit,
    );
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as Report;
    expect(readFileSync(join(dir, 'report.md'), 'utf8')).toContain('dev-bot · ' + report.status);
    return report;
  }

  it('includes a caller merged into main since branching, independent of edits on disk', async () => {
    const config = {
      path: TSCONFIG,
      content:
        '{"compilerOptions":{"types":[],"lib":["ES2022"],"module":"esnext","moduleResolution":"bundler"}}',
    };
    const initial = { path: 'ledger.ts', content: 'export const fee = () => 1;' };
    const updated = { ...initial, content: 'export const fee = () => 2;' };
    const caller = { path: 'report.ts', content: "import {fee} from './ledger';\nfee();" };
    const root = commit([config, initial]);
    const head = commit([config, updated], [root]);
    const base = commit([config, initial, caller], [root]);
    const merge = commit([config, updated, caller], [base, head]);
    const dirty = join(repository, caller.path);
    writeFileSync(dirty, 'uncommitted');
    const result = await check(
      0,
      '--merge',
      merge,
      '--expected-base',
      base,
      '--expected-head',
      head,
    );
    expect(result).toMatchObject({
      status: 'complete',
      baseSha: base,
      headSha: head,
      analyzedSha: merge,
      filesAnalyzed: 2,
      changedFilesCompared: 1,
      changes: [
        {
          name: 'fee',
          references: [{ file: caller.path, line: 2, sha: merge, kind: 'call', outsideDiff: true }],
        },
      ],
    });
    expect(readFileSync(dirty, 'utf8')).toBe('uncommitted');
  });

  it('distinguishes a change to project configuration from a docs-only change', async () => {
    const base = commit([{ path: TSCONFIG, content: '{}' }]);
    const head = commit([{ path: TSCONFIG, content: '{"include":["src"]}' }], [base]);
    const docs = commit(
      [
        { path: TSCONFIG, content: '{"include":["src"]}' },
        { path: 'README.md', content: 'Demo' },
      ],
      [head],
    );
    expect((await check(0, '--base', base, '--head', head)).status).toBe('partial');
    expect((await check(0, '--base', head, '--head', docs)).status).toBe('not_applicable');
  });

  it('treats files that the tsconfig extends as configuration in both commits', async () => {
    const source = { path: 'src/app.ts', content: 'export {};' };
    const extending = { path: TSCONFIG, content: '{"extends":"./config/base.json"}' };
    const chain = { path: 'config/base.json', content: '{"extends":"./paths.json"}' };
    const createPaths = (target: string): TreeEntry => ({
      path: 'config/paths.json',
      content: JSON.stringify({ compilerOptions: { paths: { '@money': [target] } } }),
    });
    const fixture = { path: 'data/sample.json', content: '{}' };

    const base = commit([source, extending, chain, createPaths('./v1.ts'), fixture]);
    const head = commit([source, extending, chain, createPaths('./v2.ts'), fixture], [base]);
    const removed = commit([source, extending, chain, fixture], [head]);
    const data = commit([source, extending, chain, { ...fixture, content: '[]' }], [removed]);

    const result = await check(0, '--base', base, '--head', head);
    expect(result.status).toBe('partial');
    expect(result.warnings.join(' ')).toContain('a file that the tsconfig extends');
    expect((await check(0, '--base', head, '--head', removed)).status).toBe('partial');
    expect((await check(0, '--base', removed, '--head', data)).status).toBe('not_applicable');
  });

  it('accepts a data change in a repository without a tsconfig', async () => {
    const base = commit([{ path: 'data.json', content: '{}' }]);
    const head = commit([{ path: 'data.json', content: '[]' }], [base]);
    expect((await check(0, '--base', base, '--head', head)).status).toBe('not_applicable');
  });

  it.each(['App.svelte', 'App.astro'])('scans %s for callers', async (path) => {
    const config = {
      path: TSCONFIG,
      content: '{"include":["core"],"compilerOptions":{"types":[]}}',
    };
    const page = { path: `web/${path}`, content: '<p>{price(1)}</p>' };
    const createPrice = (rate: number): TreeEntry => ({
      path: 'core/price.ts',
      content: `export const price = (n: number) => n * ${rate};`,
    });
    const base = commit([config, page, createPrice(1)]);
    const head = commit([config, page, createPrice(2)], [base]);

    const result = await check(0, '--base', base, '--head', head);
    expect(result.status).toBe('partial');
    expect(result.changes).toMatchObject([{ name: 'price', unverified: [{ file: page.path }] }]);
  });

  it('mentions a symbolic link only when it matters for the change', async () => {
    const config = {
      path: TSCONFIG,
      content: '{"include":["src"],"compilerOptions":{"types":[]}}',
    };
    const source = { path: 'src/a.ts', content: 'export const a = () => 1;' };
    const link = { path: 'src/link.ts', content: 'a.ts', mode: '120000' };
    const base = commit([config, source, link]);
    const docs = commit([config, source, link, { path: 'README.md', content: 'Demo' }], [base]);
    const relinked = commit([config, source, { ...link, content: 'b.ts' }], [base]);
    const edited = commit(
      [config, { ...source, content: 'export const a = () => 2;' }, link],
      [base],
    );

    expect((await check(0, '--base', base, '--head', docs)).status).toBe('not_applicable');
    for (const head of [relinked, edited]) {
      const result = await check(0, '--base', base, '--head', head);
      expect(result.status).toBe('partial');
      expect(result.warnings.join(' ')).toContain('unsafe names: src/link.ts.');
    }
  });

  it('reports a rename that only changes the case as a deletion and an addition', async () => {
    const config = {
      path: TSCONFIG,
      content: '{"include":["src"],"compilerOptions":{"types":[]}}',
    };
    const base = commit([config, { path: 'src/Math.ts', content: 'export const f = () => 1;' }]);
    const head = commit(
      [config, { path: 'src/math.ts', content: 'export const f = () => 2;' }],
      [base],
    );

    const { changes } = await check(0, '--base', base, '--head', head);
    expect(changes.map(({ file, change }) => [file, change])).toEqual([
      ['src/Math.ts', 'deleted'],
      ['src/math.ts', 'added'],
    ]);
  });

  it('compares files in directories whose names differ only in case', async () => {
    const config = {
      path: TSCONFIG,
      content: '{"include":["src"],"compilerOptions":{"types":[]}}',
    };
    const upper = { path: 'src/Foo/a.ts', content: 'export const a = () => 1;' };
    const createLower = (value: number): TreeEntry => ({
      path: 'src/foo/b.ts',
      content: `export const b = () => ${value};`,
    });
    const base = commit([config, upper, createLower(1)]);
    const head = commit([config, upper, createLower(2)], [base]);

    const result = await check(0, '--base', base, '--head', head);
    expect(result.warnings).toEqual([]);
    expect(result.changes).toMatchObject([{ file: 'src/foo/b.ts', name: 'b', change: 'modified' }]);
  });

  it.skipIf(isWindows)(
    'rejects a link in the output path when started in a subdirectory',
    async () => {
      const outside = join(repository, 'outside');
      const subdirectory = join(repository, 'packages/app');
      mkdirSync(outside);
      mkdirSync(subdirectory, { recursive: true });
      symlinkSync(outside, join(repository, 'reports'));
      const sha = commit([{ path: 'a.ts', content: 'export {};' }]);

      const originalDirectory = process.cwd();
      process.chdir(subdirectory);
      try {
        const args = ['analyze', '--base', sha, '--head', sha, '--output-dir', '../../reports'];
        expect(await run(args)).toBe(1);
      } finally {
        process.chdir(originalDirectory);
      }
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it.skipIf(isWindows)('accepts a repository path that links to a subdirectory', async () => {
    const subdirectory = join(repository, 'packages/apps/web');
    mkdirSync(subdirectory, { recursive: true });
    const sha = commit([{ path: 'a.ts', content: 'export {};' }]);

    // The parents of the link are unrelated to the repository and can contain links themselves.
    const directory = mkdtempSync(join(tmpdir(), 'dev-bot-link-'));
    const originalDirectory = process.cwd();
    // The working directory is protected too, so it must not contain the link.
    process.chdir(repository);
    try {
      mkdirSync(join(directory, 'real/links'), { recursive: true });
      symlinkSync(join(directory, 'real'), join(directory, 'alias'));
      const link = join(directory, 'alias/links/web');
      symlinkSync(subdirectory, link);
      const output = join(directory, 'alias/reports');
      const args = ['--repo', link, '--base', sha, '--head', sha, '--output-dir', output];
      expect(await run(['analyze', ...args])).toBe(0);
      expect(existsSync(join(output, 'report.json'))).toBe(true);
    } finally {
      process.chdir(originalDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('prints paths with accents and keeps workflow commands out of the log', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await run(['analyze', '--Đường/dẫn/[id]\n::error::x##[group]']);
      const output = write.mock.calls.map(([text]) => String(text)).join('');
      expect(output).toContain('Đường/dẫn/[id]');
      expect(output).not.toMatch(/::|##|^error/m);
    } finally {
      write.mockRestore();
    }
  });

  it('stops at a partial clone without downloading objects', async () => {
    const files = [{ path: TSCONFIG, content: '{}' }];
    const base = commit([...files, { path: 'a.ts', content: 'export const a = 1;' }]);
    const head = commit([...files, { path: 'a.ts', content: 'export const a = 2;' }], [base]);
    git(['update-ref', 'refs/heads/main', head]);
    git(['config', 'uploadpack.allowFilter', 'true']);
    git(['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    const clone = join(repository, 'clone');
    git(['clone', '--quiet', '--bare', '--filter=blob:none', `file://${repository}`, clone]);
    const countMissing = (): number =>
      git(['-C', clone, 'rev-list', '--objects', '--all', '--missing=print'])
        .split('\n')
        .filter((line) => line.startsWith('?')).length;
    const missing = countMissing();
    expect(missing).toBeGreaterThan(0);

    const result = await check(1, '--repo', clone, '--base', base, '--head', head);
    expect(result.warnings.join(' ')).toContain('Partial clones');
    expect(countMissing()).toBe(missing);
  });

  it('writes a failed report for a missing commit', async () => {
    const base = commit([{ path: 'README.md', content: 'Hello' }]);
    const result = await check(1, '--base', base, '--head', 'unknown');
    expect(result.status).toBe('failed');
    expect(result.warnings.join(' ')).toContain('Could not resolve --head');
  });

  it('rejects ambiguous comparison arguments before writing anything', async () => {
    expect(
      await run([
        'analyze',
        '--merge',
        'HEAD',
        '--base',
        'main',
        '--repo',
        repository,
        '--output-dir',
        join(repository, 'reports'),
      ]),
    ).toBe(2);
    expect(existsSync(join(repository, 'reports'))).toBe(false);
  });
});

describe('GitHub Action', () => {
  const originalDirectory = process.cwd();

  afterEach(() => {
    process.chdir(originalDirectory);
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function runAction(mergeSha: string, base: string, head: string): Promise<string> {
    const event = join(repository, 'event.json');
    const summary = join(repository, 'summary.md');
    writeFileSync(
      event,
      JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
    );
    vi.stubEnv('GITHUB_EVENT_NAME', 'pull_request');
    vi.stubEnv('GITHUB_EVENT_PATH', event);
    vi.stubEnv('GITHUB_SHA', mergeSha);
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    vi.stubEnv('GITHUB_OUTPUT', '');
    vi.stubEnv('RUNNER_TEMP', repository);
    process.chdir(repository);
    await import('../src/action.js');
    return readFileSync(summary, 'utf8');
  }

  it('accepts an outdated base SHA but not an outdated head SHA', async () => {
    const config = { path: TSCONFIG, content: '{"compilerOptions":{"types":[]}}' };
    const root = commit([config, { path: 'a.ts', content: 'export const f = () => 1;' }]);
    const base = commit([config, { path: 'a.ts', content: 'export const f = () => 1;' }], [root]);
    const head = commit([config, { path: 'a.ts', content: 'export const f = () => 2;' }], [root]);
    const merge = commit(
      [config, { path: 'a.ts', content: 'export const f = () => 2;' }],
      [base, head],
    );

    expect(await runAction(merge, root, head)).toContain('dev-bot · complete');
    expect(process.exitCode).toBe(0);

    vi.resetModules();
    expect(await runAction(merge, base, root)).toContain('dev-bot · failed');
    expect(process.exitCode).toBe(1);
  });
});

describe('resolvePair', () => {
  it('resolves references and analyzes the head commit', () => {
    const base = commit([{ path: 'a.ts', content: 'export const a = 1;' }]);
    const head = commit([{ path: 'a.ts', content: 'export const a = 2;' }], [base]);
    git(['update-ref', 'refs/heads/feature', head]);

    expect(resolvePair(repository, base, 'feature')).toEqual({
      baseSha: base,
      headSha: head,
      analyzedSha: head,
    });
  });

  it.each(['missing-branch', '--all', '', '^HEAD', 'HEAD..HEAD'])(
    'rejects %j as a commit reference',
    (reference) => {
      const head = commit([{ path: 'a.ts', content: 'export {};' }]);
      git(['update-ref', 'HEAD', head]);

      expect(() => resolvePair(repository, reference, head)).toThrow(GitError);
    },
  );
});

describe('resolveMerge', () => {
  let base: string;
  let head: string;
  let merge: string;

  beforeEach(() => {
    const root = commit([{ path: 'a.ts', content: 'root' }]);
    base = commit([{ path: 'a.ts', content: 'base' }], [root]);
    head = commit([{ path: 'a.ts', content: 'head' }], [root]);
    merge = commit([{ path: 'a.ts', content: 'merge' }], [base, head]);
  });

  it('uses the first parent as base and the merge commit as analyzed commit', () => {
    expect(resolveMerge(repository, merge, { base, head })).toEqual({
      baseSha: base,
      headSha: head,
      analyzedSha: merge,
    });
  });

  it('rejects a commit that does not have two parents', () => {
    expect(() => resolveMerge(repository, head, NO_EXPECTED_PARENTS)).toThrow(/exactly 2 parents/);
  });

  it('rejects unexpected parents', () => {
    expect(() => resolveMerge(repository, merge, { base: head, head })).toThrow(/--expected-base/);
    expect(() => resolveMerge(repository, merge, { base, head: base })).toThrow(/--expected-head/);
    expect(() => resolveMerge(repository, merge, { base: '', head })).toThrow(/full commit hash/);
  });
});

describe('listTree', () => {
  it('keeps only regular source and configuration files', () => {
    const sha = commit([
      { path: 'package.json', content: '{}' },
      { path: 'src/App.vue', content: '<template />' },
      { path: 'src/Card.svelte', content: '<p />' },
      { path: 'src/Page.astro', content: '<p />' },
      { path: 'src/index.ts', content: 'export {};' },
      { path: 'README.md', content: '# Readme' },
      { path: 'node_modules/library/index.js', content: 'module.exports = {};' },
      { path: '.yarn/releases/yarn.cjs', content: 'module.exports = {};' },
      { path: '.pnp.cjs', content: 'module.exports = {};' },
      { path: 'src/link.ts', content: '/etc/passwd', mode: '120000' },
      { path: 'src/submodule.ts', content: 'submodule', mode: '160000' },
    ]);

    expect(listPaths(sha)).toEqual([
      'package.json',
      'src/App.vue',
      'src/Card.svelte',
      'src/Page.astro',
      'src/index.ts',
    ]);
  });

  it.skipIf(isWindows)('skips paths that TypeScript could read as a traversal', () => {
    const sha = commit([
      { path: 'safe.ts', content: 'export {};' },
      { path: '..\\..\\outside.ts', content: 'export {};' },
    ]);

    const listing = listTree(repository, sha, TSCONFIG);

    expect(listing.files.map((file) => file.path)).toEqual(['safe.ts']);
    expect([...listing.skipped.keys()]).toEqual(['..\\..\\outside.ts']);
  });
});

describe('findChangedPaths', () => {
  it('reports additions, modifications, deletions and both sides of a rename', () => {
    const before = commit([
      { path: 'deleted.ts', content: 'deleted' },
      { path: 'modified.ts', content: 'before' },
      { path: 'old-name.ts', content: 'renamed' },
      { path: 'unchanged.ts', content: 'unchanged' },
    ]);
    const after = commit([
      { path: 'added.ts', content: 'added' },
      { path: 'modified.ts', content: 'after' },
      { path: 'new-name.ts', content: 'renamed' },
      { path: 'unchanged.ts', content: 'unchanged' },
    ]);

    const changedPaths = findChangedPaths(
      listTree(repository, before, TSCONFIG).files,
      listTree(repository, after, TSCONFIG).files,
    );

    expect(changedPaths).toEqual([
      'added.ts',
      'deleted.ts',
      'modified.ts',
      'new-name.ts',
      'old-name.ts',
    ]);
  });
});

describe('writeSnapshot', () => {
  it('writes the exact blob content', () => {
    const content = 'export const text = "größe";\r\n\nexport {};';
    const sha = commit([
      { path: 'empty.ts', content: '' },
      { path: 'src/nested/index.ts', content },
    ]);
    const { files } = listTree(repository, sha, TSCONFIG);

    withTemporaryDirectory((directory) => {
      const snapshot = writeSnapshot(repository, sha, files, join(directory, 'after'));

      const paths = new Set(['empty.ts', 'src/nested/index.ts']);
      expect(snapshot).toEqual({ root: join(directory, 'after'), sha, paths });
      expect(readFileSync(join(snapshot.root, 'empty.ts'), 'utf8')).toBe('');
      expect(readFileSync(join(snapshot.root, 'src/nested/index.ts'), 'utf8')).toBe(content);
    });
  });

  it.skipIf(isWindows)('supports special characters in paths', () => {
    const path = 'src/with space/"quoted"\n$(name) [id].ts';
    const sha = commit([{ path, content: 'export {};' }]);
    const { files } = listTree(repository, sha, TSCONFIG);

    withTemporaryDirectory((directory) => {
      const { root } = writeSnapshot(repository, sha, files, join(directory, 'after'));
      expect(readFileSync(join(root, path), 'utf8')).toBe('export {};');
    });
  });

  it('fails instead of overwriting a colliding path', () => {
    const sha = commit([{ path: 'a.ts', content: 'export {};' }]);
    const { files } = listTree(repository, sha, TSCONFIG);

    withTemporaryDirectory((directory) => {
      expect(() =>
        writeSnapshot(repository, sha, [...files, ...files], join(directory, 'after')),
      ).toThrow(/collide/);
    });
  });
});

describe('withTemporaryDirectory', () => {
  it('removes the directory when the callback fails', () => {
    let usedDirectory = '';

    expect(() =>
      withTemporaryDirectory((directory) => {
        usedDirectory = directory;
        throw new Error('analysis failed');
      }),
    ).toThrow('analysis failed');

    expect(usedDirectory).not.toBe('');
    expect(existsSync(usedDirectory)).toBe(false);
  });
});
