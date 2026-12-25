import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/report.js';
import type { Change, Report } from '../src/types.js';

const common: Report = {
  schemaVersion: 1,
  status: 'complete',
  filesAnalyzed: 2,
  changedFilesCompared: 1,
  tsconfig: 'tsconfig.json',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  analyzedSha: 'c'.repeat(40),
  warnings: [],
  limitations: ['Database access not analyzed'],
  changes: [],
};

describe('Impact summary', () => {
  it('caps long lists while retaining the actual count, prioritizes callers outside diff', () => {
    const report: Report = {
      ...common,
      changes: [
        {
          name: 'price',
          aliases: ['cost'],
          file: 'finance.ts',
          line: 1,
          sha: common.analyzedSha,
          change: 'modified',
          references: Array.from({ length: 500 }, (_, i) => ({
            file: 'use-' + i + '.ts',
            line: 2,
            column: 4,
            sha: common.analyzedSha,
            kind: 'call',
            outsideDiff: i === 499,
          })),
          unverifiedCount: 0,
          unverified: [],
        },
      ],
    };
    const md = renderMarkdown(report);
    expect(md).toContain('### `price` (also `cost`) · modified');
    expect(md).toContain('500 references');
    expect(md).toContain('Project files: 2 · Changed files compared: 1');
    expect(md).toContain('use-499.ts:2:4');
    expect(md).not.toContain('use-400.ts');
    expect(md).toContain('report.json');
    expect(report.changes[0].references).toHaveLength(500);
    expect(md).toContain('Database access');
  });

  it('keeps user-controlled paths and warnings on one line in code spans', () => {
    const md = renderMarkdown({
      ...common,
      status: 'partial',
      tsconfig: 'weird`\n::warning::foo\n## fake',
      warnings: ['\r\n::error::test\n[link](https://example.org)'],
    });
    expect(md).toContain('Incomplete analysis');
    expect(md).not.toMatch(/^(::|## fake|\[link\])/m);
  });

  it('counts shared locations once and shows exports with outside callers first', () => {
    const reference = {
      file: 'app.ts',
      line: 2,
      column: 1,
      sha: common.analyzedSha,
      kind: 'call',
      outsideDiff: true,
    } as const;
    const candidate = { file: 'a.test.ts', line: 3, sha: common.analyzedSha, reason: 'name' };
    const create = (name: string, isUsed: boolean): Change => ({
      name,
      file: `${name}.ts`,
      line: 1,
      sha: common.analyzedSha,
      change: 'modified',
      references: isUsed ? [reference] : [],
      unverifiedCount: isUsed ? 1 : 0,
      unverified: isUsed ? [candidate] : [],
    });
    const unused = Array.from({ length: 41 }, (_, index) => create(`unused${index}`, false));
    const changes = [...unused, create('first', true), create('second', true)];

    const md = renderMarkdown({ ...common, changes });
    expect(md).toContain('1 references (1 outside the diff) · 1 unverified candidates');
    expect(md.indexOf('### `first`')).toBeLessThan(md.indexOf('### `unused0`'));
    expect(md).toContain('### `second`');
  });

  it('marks commits that could not be resolved', () => {
    const md = renderMarkdown({ ...common, status: 'failed', baseSha: '' });
    expect(md).toContain('Base (unknown) · Head `b');
  });

  it('distinguishes failure from an irrelevant diff', () => {
    expect(renderMarkdown({ ...common, status: 'failed' })).toContain('Analysis failed');
    expect(renderMarkdown({ ...common, status: 'not_applicable' })).toContain(
      'No TypeScript changes',
    );
  });
});
