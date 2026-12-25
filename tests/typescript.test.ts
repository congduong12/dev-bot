import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Analysis, Change, Snapshot } from '../src/types.js';
import { analyze } from '../src/typescript.js';

type ProjectFiles = Record<string, string>;

vi.setConfig({ testTimeout: 30_000 });

const compilerOptions = {
  target: 'ES2022',
  lib: ['ES2022'],
  module: 'ESNext',
  moduleResolution: 'Bundler',
  strict: true,
  types: [],
};
const tsconfig = JSON.stringify({ compilerOptions, include: ['src'] });
const addFunction = 'export function add(a: number, b: number) { return a + b; }\n';
const changedAddFunction = 'export function add(a: number, b: number) { return b + a; }\n';

const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

function analyzeChange(
  before: ProjectFiles,
  after: ProjectFiles,
  options: { tsconfig?: string; siblings?: ProjectFiles } = {},
): Analysis {
  const workspace = mkdtempSync(path.join(tmpdir(), 'dev-bot-typescript-'));
  workspaces.push(workspace);
  writeFiles(workspace, options.siblings ?? {});

  const result = analyze({
    before: createSnapshot(workspace, 'before', before),
    after: createSnapshot(workspace, 'after', after),
    changedFiles: listChangedFiles(before, after),
    tsconfig: options.tsconfig ?? 'tsconfig.json',
  });
  expect(JSON.stringify(result)).not.toContain(workspace);
  return result;
}

function createSnapshot(workspace: string, name: string, files: ProjectFiles): Snapshot {
  const root = path.join(workspace, name);
  mkdirSync(root);
  writeFiles(root, files);
  return { root, sha: `${name}-sha`, paths: new Set(Object.keys(files)) };
}

function writeFiles(root: string, files: ProjectFiles): void {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function listChangedFiles(before: ProjectFiles, after: ProjectFiles): string[] {
  const files = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...files].filter((file) => before[file] !== after[file]);
}

function listReferences(change: Change): string[] {
  return change.references.map(({ file, line, kind }) => `${file}:${line} ${kind}`);
}

function findChange(result: Analysis, name: string): Change {
  const change = result.changes.find((candidate) => candidate.name === name);
  if (!change) throw new Error(`No change was reported for ${name}`);
  return change;
}

describe('confirmed references', () => {
  it('does not infer a direct FIN-14 caller from a shared table string', () => {
    const shared = {
      'tsconfig.json': tsconfig,
      'src/report.ts':
        "export function getMonthlyExpenses(){ return 'select * from ledger_entries'; }",
      'src/transfer.ts':
        "import { insertEntry } from './ledger';\nexport function createTransfer() { return insertEntry(); }",
    };
    const write = (kind: string) =>
      `export function insertEntry(){ return "insert into ledger_entries values ('${kind}')"; }`;
    const result = analyzeChange(
      { ...shared, 'src/ledger.ts': write('expense') },
      { ...shared, 'src/ledger.ts': write('transfer') },
    );
    expect(findChange(result, 'insertEntry').references).toMatchObject([
      { file: 'src/transfer.ts', line: 2, kind: 'call' },
    ]);
  });

  it('keeps all 500 confirmed calls with distinct locations before rendering a summary', () => {
    const shared = {
      'tsconfig.json': tsconfig,
      'src/app.ts': "import { add } from './math';\n" + 'add(1, 2);\n'.repeat(500),
    };
    const result = analyzeChange(
      { ...shared, 'src/math.ts': addFunction },
      { ...shared, 'src/math.ts': changedAddFunction },
    );
    const calls = findChange(result, 'add').references;
    expect(calls).toHaveLength(500);
    expect(calls[499]).toMatchObject({
      file: 'src/app.ts',
      line: 501,
      kind: 'call',
      outsideDiff: true,
    });
  });

  it('follows aliases through a barrel and separates calls from references', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/index.ts': "export { add as sum } from './math';\n",
      'src/app.ts': [
        "import { sum as total } from './index';",
        '',
        'export const value = total(1, 2);',
        'export const handler = total;',
      ].join('\n'),
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    const location = { file: 'src/app.ts', sha: 'after-sha', outsideDiff: true };
    expect(result).toEqual({
      status: 'complete',
      filesAnalyzed: 3,
      changedFilesCompared: 1,
      warnings: [],
      changes: [
        {
          file: 'src/math.ts',
          name: 'add',
          line: 1,
          sha: 'after-sha',
          change: 'modified',
          references: [
            { ...location, line: 3, column: 22, kind: 'call' },
            { ...location, line: 4, column: 24, kind: 'reference' },
            { ...location, file: 'src/index.ts', line: 1, column: 10, kind: 'reference' },
          ],
          unverifiedCount: 0,
          unverified: [],
        },
      ],
    });
  });

  it('ignores unrelated functions with the same name', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/other.ts': 'function add(value: number) { return value; }\nexport const own = add(1);\n',
      'src/app.ts': "import * as math from './math';\nexport const value = math.add(1, 2);\n",
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('complete');
    expect(findChange(result, 'add').references).toEqual([
      {
        file: 'src/app.ts',
        line: 2,
        column: 27,
        sha: 'after-sha',
        kind: 'call',
        outsideDiff: true,
      },
    ]);
  });

  it('supports exported arrows and local export lists', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/app.ts': [
        "import { double, thrice } from './math';",
        'export const total = double(1) + thrice(2);',
      ].join('\n'),
    };
    const createMath = (offset: number): string =>
      [
        `export const double = (value: number) => value * 2 + ${offset};`,
        `const triple = (value: number) => value * 3 + ${offset};`,
        'export { triple as thrice };',
      ].join('\n');
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': createMath(0) },
      { ...consumers, 'src/math.ts': createMath(1) },
    );

    expect(result.status).toBe('complete');
    expect(result.changes.map(({ name, line, change }) => ({ name, line, change }))).toEqual([
      { name: 'double', line: 1, change: 'modified' },
      { name: 'thrice', line: 2, change: 'modified' },
    ]);
    expect(findChange(result, 'double').references).toMatchObject([{ line: 2, column: 22 }]);
    expect(findChange(result, 'thrice').references).toMatchObject([{ line: 2, column: 34 }]);
  });

  it('follows modules stored in objects and require() in JavaScript', () => {
    const consumers = {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...compilerOptions, allowJs: true },
        include: ['src'],
      }),
      'src/services.ts': "import * as math from './math';\nexport const services = { math };\n",
      'src/nested.ts': "import { services } from './services';\nservices.math.add(1, 2);\n",
      'src/spread.ts': [
        "import * as math from './math';",
        'const api = { ...math };',
        'const { add } = api;',
        'add(1, 2);',
      ].join('\n'),
      'src/legacy.js': "const { add } = require('./math');\nadd(1, 2);\n",
      'src/other.ts': 'export const other = { add: () => 0 };\nother.add();\n',
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('complete');
    expect(listReferences(findChange(result, 'add'))).toEqual([
      'src/legacy.js:1 reference',
      'src/legacy.js:2 call',
      'src/nested.ts:2 call',
      'src/spread.ts:3 reference',
      'src/spread.ts:4 call',
    ]);
  });

  it('counts re-exports from other files, which can be entry points without callers', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/route.ts': "export { add as GET } from './math';\n",
      'src/page.ts': "import { add } from './math';\nexport default add;\n",
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(listReferences(findChange(result, 'add'))).toEqual([
      'src/page.ts:2 reference',
      'src/route.ts:1 reference',
    ]);
  });

  it('counts export * from other files, but only when it provides the function', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/index.ts': "export * from './math';\n",
      'src/api.ts': "export {};\nexport * as math from './index';\n",
      'src/other.ts': 'export const other = 1;\n',
      'src/unrelated.ts': "export * from './other';\n",
      'src/shadow.ts': "export * from './math';\nexport const add = 1;\n",
      'src/types.ts': "export type * from './math';\n",
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(listReferences(findChange(result, 'add'))).toEqual([
      'src/api.ts:2 reference',
      'src/index.ts:1 reference',
    ]);
  });

  it('counts a component once per element and leaves out merged declarations', () => {
    const consumers = {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { ...compilerOptions, jsx: 'preserve' },
        include: ['src'],
      }),
      'src/app.tsx': "import * as UI from './add';\nexport const app = <UI.Add>hi</UI.Add>;\n",
    };
    const createAdd = (text: string): string =>
      `export function Add() { return '${text}'; }\nexport namespace Add { export const size = 1; }\n`;
    const result = analyzeChange(
      { ...consumers, 'src/add.tsx': createAdd('a') },
      { ...consumers, 'src/add.tsx': createAdd('b') },
    );

    expect(listReferences(findChange(result, 'Add'))).toEqual(['src/app.tsx:2 reference']);
  });

  it('keeps the public names of one function apart', () => {
    const createFiles = (offset: number, exports: string): ProjectFiles => ({
      'tsconfig.json': tsconfig,
      'src/app.ts': "import { thrice } from './math';\nthrice(1);\nthrice(2);\n",
      'src/math.ts': `const triple = (value: number) => value * 3 + ${offset};\n${exports}\n`,
    });
    const bothNames = 'export { triple as thrice, triple as old };';
    const calls = ['src/app.ts:2 call', 'src/app.ts:3 call'];

    const removal = analyzeChange(
      createFiles(0, bothNames),
      createFiles(0, 'export { triple as thrice };'),
    );
    expect(removal.changes).toMatchObject([{ name: 'old', change: 'deleted', references: [] }]);

    const edit = analyzeChange(createFiles(0, bothNames), createFiles(1, bothNames));
    expect(edit.changes).toMatchObject([{ name: 'thrice', aliases: ['old'], change: 'modified' }]);
    expect(listReferences(findChange(edit, 'thrice'))).toEqual(calls);
  });

  it('leaves out the uses of an alias when the declared name is no longer exported', () => {
    const app = "import { old } from './math';\nold(1);\n";
    const result = analyzeChange(
      {
        'tsconfig.json': tsconfig,
        'src/app.ts': app,
        'src/math.ts':
          'function twice(n: number) { return n * 2; }\nexport { twice, twice as old };\n',
      },
      {
        'tsconfig.json': tsconfig,
        'src/app.ts': app,
        'src/math.ts': 'function twice(n: number) { return n * 2; }\nexport { twice as old };\n',
      },
    );

    expect(result.changes).toMatchObject([{ name: 'twice', change: 'deleted', references: [] }]);
  });

  it('keeps local callers when every public name of a function disappears', () => {
    const app = { 'tsconfig.json': tsconfig };
    const withNames =
      'function twice(n: number) { return n * 2; }\nexport { twice as a, twice as b };\nexport const four = () => twice(2);\n';
    const withoutNames = 'export const four = () => 4;\n';

    for (const [before, after] of [
      [withNames, withoutNames],
      [withoutNames, withNames],
    ] as const) {
      const result = analyzeChange(
        { ...app, 'src/math.ts': before },
        { ...app, 'src/math.ts': after },
      );
      for (const name of ['a', 'b']) {
        expect(listReferences(findChange(result, name))).toEqual(['src/math.ts:3 call']);
      }
    }
  });

  it.each([
    ['function twice() { return 2; }\n', 'export { twice as default };\n'],
    ['function twice() { return 2; }\n', 'export default twice;\n'],
    ['export default function twice() { return 2; }\n', ''],
  ])('leaves out default imports when only the named export disappears: %s%s', (code, rest) => {
    const app = {
      'tsconfig.json': tsconfig,
      'src/app.ts': "import twice from './math';\ntwice();\n",
    };
    const result = analyzeChange(
      { ...app, 'src/math.ts': `${code}export { twice };\n${rest}` },
      { ...app, 'src/math.ts': `${code}${rest}` },
    );

    expect(findChange(result, 'twice')).toMatchObject({ change: 'deleted', references: [] });
  });
});

describe('deleted exports', () => {
  it('uses the old snapshot for references and reports remnants in the new one', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/app.ts': [
        "import { subtract } from './math';",
        '',
        'export const result = subtract(3, 1);',
      ].join('\n'),
    };
    const result = analyzeChange(
      {
        ...consumers,
        'src/math.ts': `${addFunction}export function subtract(a: number, b: number) { return a - b; }\n`,
      },
      { ...consumers, 'src/math.ts': addFunction },
    );

    expect(result.status).toBe('partial');
    expect(result.changes).toHaveLength(1);
    const change = findChange(result, 'subtract');
    expect(change).toMatchObject({ change: 'deleted', line: 2, sha: 'before-sha' });
    expect(change.references).toEqual([
      {
        file: 'src/app.ts',
        line: 3,
        column: 23,
        sha: 'before-sha',
        kind: 'call',
        outsideDiff: true,
      },
    ]);
    expect(change.unverified).toMatchObject([
      { file: 'src/app.ts', line: 1, sha: 'after-sha' },
      { file: 'src/app.ts', line: 3, sha: 'after-sha' },
    ]);
  });

  it('reports a rename as a deletion and an addition', () => {
    const createFiles = (name: string): ProjectFiles => ({
      'tsconfig.json': tsconfig,
      'src/greet.ts': `export function ${name}() { return 'hello'; }\n`,
      'src/app.ts': `import { ${name} } from './greet';\nexport const text = ${name}();\n`,
    });
    const result = analyzeChange(createFiles('greet'), createFiles('welcome'));

    const oldName = findChange(result, 'greet');
    expect(oldName.change).toBe('deleted');
    expect(oldName.references).toMatchObject([{ sha: 'before-sha', outsideDiff: false }]);
    expect(oldName.unverified).toEqual([]);

    const newName = findChange(result, 'welcome');
    expect(newName.change).toBe('added');
    expect(newName.references).toMatchObject([{ sha: 'after-sha', outsideDiff: false }]);
  });

  it.each([
    ['a wrapped constant', 'export const add = memoize((a: number, b: number) => a + b);'],
    ['a variable', 'export let add = (a: number, b: number) => a + b;'],
    ['a destructured value', 'export const { add } = memoize<any>({});'],
    ['a class', 'export class add {}'],
    ['a re-export', "export { add } from './moved';"],
  ])('reports a function replaced by %s as modified, with its new callers', (_name, source) => {
    const math = `const memoize = <T,>(value: T): T => value;\n`;
    const shared = {
      'tsconfig.json': tsconfig,
      'src/moved.ts': addFunction,
      'src/app.ts': "import { add } from './math';\nadd(1, 2);\n",
    };
    const result = analyzeChange(
      { ...shared, 'src/math.ts': math + addFunction },
      {
        ...shared,
        'src/math.ts': `${math}${source}\n`,
        'src/new.ts': "import { add } from './math';\nadd(3, 4);\n",
      },
    );

    expect(result.changes).toMatchObject([
      { name: 'add', change: 'modified', line: 2, sha: 'after-sha' },
    ]);
    expect(listReferences(findChange(result, 'add'))).toEqual([
      'src/app.ts:2 call',
      'src/new.ts:2 call',
    ]);
  });

  it('reports a function that moved behind export * as modified', () => {
    const app = {
      'tsconfig.json': tsconfig,
      'src/app.ts': "import { add } from './math';\nadd(1, 2);\n",
    };
    const result = analyzeChange(
      { ...app, 'src/math.ts': addFunction },
      { ...app, 'src/math.ts': "\nexport * from './moved';\n", 'src/moved.ts': addFunction },
    );

    const change = result.changes.find(({ file }) => file === 'src/math.ts');
    expect(change).toMatchObject({ name: 'add', change: 'modified', line: 2, sha: 'after-sha' });
    expect(change?.references).toMatchObject([{ file: 'src/app.ts', line: 2, kind: 'call' }]);
  });

  it.each(["export * as other from './other';", "export type * from './other';"])(
    'does not take %s for the new home of a deleted function',
    (statement) => {
      const app = {
        'tsconfig.json': tsconfig,
        'src/app.ts': "import { add } from './math';\nadd(1, 2);\n",
        'src/other.ts': addFunction,
      };
      const result = analyzeChange(
        { ...app, 'src/math.ts': `${statement}\n${addFunction}` },
        { ...app, 'src/math.ts': `${statement}\n` },
      );

      const change = findChange(result, 'add');
      expect(change.change).toBe('deleted');
      expect(listReferences(change)).toEqual(['src/app.ts:2 call']);
    },
  );

  it('reports the exports of a project that the change deletes', () => {
    const shared = { 'app/bill.ts': "import { add } from '../legacy/math';\nadd(1, 2);\n" };
    const config = JSON.stringify({ compilerOptions, include: ['.'] });
    const result = analyzeChange(
      { ...shared, 'legacy/tsconfig.json': config, 'legacy/math.ts': addFunction },
      shared,
      { tsconfig: 'legacy/tsconfig.json' },
    );

    expect(result.status).toBe('partial');
    expect(result.warnings.join('\n')).toContain('legacy/tsconfig.json was not found');
    expect(findChange(result, 'add')).toMatchObject({
      change: 'deleted',
      unverified: [
        { file: 'app/bill.ts', line: 1 },
        { file: 'app/bill.ts', line: 2 },
      ],
    });
  });

  it('fails when only the configuration of the project disappears', () => {
    const result = analyzeChange(
      { 'tsconfig.json': tsconfig, 'src/math.ts': addFunction },
      { 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('failed');
  });

  it('reports a function that is only exported as a type as deleted', () => {
    const app = "import { add } from './math';\nadd(1, 2);\n";
    const math = 'function add(a: number, b: number) { return a + b; }\n';
    const result = analyzeChange(
      { 'tsconfig.json': tsconfig, 'src/app.ts': app, 'src/math.ts': `${math}export { add };\n` },
      {
        'tsconfig.json': tsconfig,
        'src/app.ts': app,
        'src/math.ts': `${math}export type { add };\n`,
      },
    );

    expect(findChange(result, 'add').change).toBe('deleted');
    expect(listReferences(findChange(result, 'add'))).toEqual(['src/app.ts:2 call']);
  });
});

describe('change detection', () => {
  const analyzeSource = (before: string, after: string, file = 'src/value.ts'): Analysis =>
    analyzeChange(
      { 'tsconfig.json': tsconfig, [file]: before },
      { 'tsconfig.json': tsconfig, [file]: after },
    );

  it('ignores comments, whitespace, quotes and optional punctuation', () => {
    const result = analyzeSource(
      'export function label(value: string) { return "v:" + value; }\n',
      [
        '/** Creates a label. */',
        'export function label(',
        '  value: string,',
        ') {',
        '  // Explain the prefix.',
        "  return 'v:' + value",
        '}',
      ].join('\n'),
    );

    expect(result).toEqual({
      status: 'complete',
      filesAnalyzed: 1,
      changedFilesCompared: 1,
      changes: [],
      warnings: [],
    });
  });

  it.each([
    ['redundant parentheses', 'return (value * 2) + 1;', 'return value * 2 + 1;'],
    ['parentheses around a type', 'return value as (number);', 'return value as number;'],
    ['quotes around a property name', "return { 'a': value };", 'return { a: value };'],
    [
      'line breaks in JSX text',
      'return <p>Hello big world <b>{value}</b> end</p>;',
      "return (\n    <p>\n      Hello big\n      world{' '}\n      <b>{value}</b> end\n    </p>\n  );",
    ],
    ['a comment in JSX', 'return <p>a</p>;', 'return <p>{/* note */}a</p>;'],
  ])('ignores %s', (_description, before, after) => {
    const wrap = (body: string): string => `export function read(value: number) {\n  ${body}\n}\n`;
    expect(analyzeSource(wrap(before), wrap(after), 'src/value.tsx').changes).toEqual([]);
  });

  it.each([
    ['parentheses that change precedence', 'return (value + 1) * 2;', 'return value + 1 * 2;'],
    ['the end of an optional chain', 'return (value?.a).b;', 'return value?.a.b;'],
    ['the end of an asserted optional chain', 'return (value?.a!).b;', 'return value?.a!.b;'],
    ['JSX text', 'return <p>a b</p>;', 'return <p>ab</p>;'],
    ['a space next to a JSX element', 'return <p>a <b /></p>;', 'return <p>a<b /></p>;'],
    ['an entity turned into literal text', 'return <p>&lt;</p>;', "return <p>{'&lt;'}</p>;"],
  ])('detects %s', (_description, before, after) => {
    const wrap = (body: string): string => `export function read(value: any) {\n  ${body}\n}\n`;
    const result = analyzeSource(wrap(before), wrap(after), 'src/value.tsx');

    expect(result.changes).toMatchObject([{ name: 'read', change: 'modified' }]);
  });

  it.each([
    ['a line break after return', 'return value;', 'return\n  value;'],
    ['whitespace inside a literal', "return 'a b' + value;", "return 'a  b' + value;"],
    ['a prefix operator', 'return -value;', 'return +value;'],
  ])('detects %s', (_description, before, after) => {
    const wrap = (body: string): string => `export function read(value: number) {\n  ${body}\n}\n`;
    const result = analyzeSource(wrap(before), wrap(after));

    expect(result.changes).toMatchObject([{ name: 'read', change: 'modified' }]);
  });

  it.each([
    ['a class', 'export class Box { size = 1; }', 'export class Box { size = 2; }', "class 'Box'"],
    ['a default export', 'export default () => 1;', 'export default () => 2;', 'default export'],
    [
      'a private helper',
      'const rate = 1;\nexport function tax() { return rate; }',
      'const rate = 2;\nexport function tax() { return rate; }',
      "const 'rate'",
    ],
    [
      'a removed import that unchanged code still names',
      "import fetch from './fetch';\nexport function load() { return fetch(1); }",
      'export function load() { return fetch(1); }',
      "source of import 'fetch'",
    ],
    [
      'the lifetime of a constant',
      'const file = open();\nexport function read() { return file; }',
      'await using file = open();\nexport function read() { return file; }',
      "await using 'file'",
    ],
    [
      'a variable that another script used to provide',
      'declare let mode: string;\nexport function read() { return mode; }',
      'let mode: string;\nexport function read() { return mode; }',
      "declare let 'mode'",
    ],
    ['a side-effect import', "import './setup';\nexport {};", 'export {};', 'side-effect imports'],
    [
      'a namespace that extends an exported function',
      'export function fee() { return fee.RATE; }\nexport namespace fee { export const RATE = 1; }',
      'export function fee() { return fee.RATE; }\nexport namespace fee { export const RATE = 2; }',
      "namespace 'fee'",
    ],
    [
      'a type with the name of an exported function',
      'export function fee() { return 1; }\nexport type fee = string;',
      'export function fee() { return 1; }\nexport type fee = number;',
      "type 'fee'",
    ],
    [
      'the order of top-level statements',
      'const log: string[] = [];\nlog.push("a");\nlog.push("b");\nexport {};',
      'const log: string[] = [];\nlog.push("b");\nlog.push("a");\nexport {};',
      'top-level code',
    ],
    [
      'a repeated top-level statement',
      'const log: string[] = [];\nlog.push("a");\nlog.push("a");\nexport {};',
      'const log: string[] = [];\nlog.push("a");\nexport {};',
      'top-level code',
    ],
  ])('is partial when %s changes', (_description, before, after, expectedWarning) => {
    const result = analyzeSource(before, after);

    expect(result.status).toBe('partial');
    expect(result.changes).toEqual([]);
    expect(result.warnings.join('\n')).toContain(expectedWarning);
  });

  it('compares expressions that are thousands of operators long', () => {
    const createSource = (value: string): string =>
      `export const text = () => ${`'${value}' + `.repeat(6000)}'';\n`;

    expect(analyzeSource(createSource('a'), createSource('b'))).toMatchObject({
      status: 'complete',
      changes: [{ name: 'text', change: 'modified' }],
    });
    expect(analyzeSource(createSource('a'), `${createSource('a')}\n`).changes).toEqual([]);
  });

  it('accepts new imports that only new code or styles need', () => {
    const result = analyzeChange(
      {
        'tsconfig.json': tsconfig,
        'src/rate.ts': 'export const rate = 1;\n',
        'src/value.ts': 'export function size() { return 1; }\n',
      },
      {
        'tsconfig.json': tsconfig,
        'src/rate.ts': 'export const rate = 1;\n',
        'src/value.ts':
          "import './value.css';\nimport { rate } from './rate';\nexport function size() { return rate; }\n",
      },
    );

    expect(result).toMatchObject({ status: 'complete', warnings: [] });
    expect(findChange(result, 'size').change).toBe('modified');
  });

  it('is partial when a changed file has syntax errors', () => {
    const result = analyzeSource(addFunction, 'export function add( {\n');

    expect(result).toMatchObject({ status: 'partial', changedFilesCompared: 0, changes: [] });
    expect(result.warnings.join('\n')).toContain('src/value.ts has syntax errors');
  });
});

describe('project coverage', () => {
  it('keeps dynamic matches on any out of the confirmed call list and reports the total', () => {
    const shared = {
      'tsconfig.json': tsconfig,
      'src/app.ts':
        "import {add} from './math';\nadd(1,2);\ndeclare const api: any;\n" +
        'api.add(1, 2);\n'.repeat(55),
    };
    const result = analyzeChange(
      { ...shared, 'src/math.ts': addFunction },
      { ...shared, 'src/math.ts': changedAddFunction },
    );
    const change = findChange(result, 'add');
    expect(result.status).toBe('partial');
    expect(change.references).toMatchObject([{ kind: 'call', line: 2 }]);
    expect(change.unverifiedCount).toBe(55);
    expect(change.unverified).toHaveLength(50);
    expect(change.unverified[0]).toMatchObject({ file: 'src/app.ts', line: 4, sha: 'after-sha' });
  });

  it('lists names destructured from any as unverified', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/app.ts': [
        'declare const require: any;',
        "const { add } = require('./math');",
        'export const total = add(1, 2);',
      ].join('\n'),
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('partial');
    expect(findChange(result, 'add').unverified).toMatchObject([
      { file: 'src/app.ts', line: 2 },
      { file: 'src/app.ts', line: 3 },
    ]);
  });

  it('separates destructured values from functions that an index signature can hold', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/default.ts': 'export function show({ add = 1 } = {}) { return add; }\n',
      'src/label.ts': 'export const label = ({ add }: Record<string, string>) => add;\n',
      'src/run.ts': 'export const run = ({ add }: Record<string, () => void>) => add();\n',
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(findChange(result, 'add').unverified).toMatchObject([{ file: 'src/run.ts', line: 1 }]);
  });

  it.each(['vendor', 'coverage', 'generated', 'dist'])(
    'includes code in a %s directory that belongs to the project',
    (directory) => {
      const consumers = {
        'tsconfig.json': tsconfig,
        'src/app.ts': `import { add } from './${directory}/math';\nadd(1, 2);\n`,
        [`src/${directory}/use.ts`]: "import { add } from './math';\nadd(3, 4);\n",
      };
      const file = `src/${directory}/math.ts`;
      const result = analyzeChange(
        { ...consumers, [file]: addFunction },
        { ...consumers, [file]: changedAddFunction },
      );

      expect(result).toMatchObject({ status: 'complete', filesAnalyzed: 3 });
      expect(listReferences(findChange(result, 'add'))).toEqual([
        'src/app.ts:2 call',
        `src/${directory}/use.ts:2 call`,
      ]);
    },
  );

  it('still compares a deleted file from a vendor directory of the project', () => {
    const app = { 'tsconfig.json': tsconfig, 'src/app.ts': 'export {};\n' };
    const result = analyzeChange({ ...app, 'src/vendor/math.ts': addFunction }, app);

    expect(findChange(result, 'add').change).toBe('deleted');
  });

  it('warns about skipped files on ignored paths outside the project', () => {
    const shared = { 'tsconfig.json': tsconfig, 'dist/unrelated.js': 'const address = 1;\n' };
    const result = analyzeChange(
      { ...shared, 'src/math.ts': addFunction, 'vendor/price.ts': addFunction },
      {
        ...shared,
        'dist/bundle.js': 'add(1, 2);\n',
        'src/math.ts': changedAddFunction,
        'vendor/price.ts': changedAddFunction,
      },
    );

    expect(result.status).toBe('partial');
    expect(result.changes).toMatchObject([{ file: 'src/math.ts', unverified: [] }]);
    const warnings = result.warnings.join('\n');
    expect(warnings).toContain('were not compared: vendor/price.ts.');
    expect(warnings).toContain('were not searched: dist/bundle.js, vendor/price.ts.');
  });

  it('lists name matches outside the project without confirming them', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'tests/math.test.ts': "import { add } from '../src/math';\nadd(1, 2);\n",
      'scripts/legacy.js': '// add is only mentioned in this comment\nconst address = 1;\n',
      'src/Total.vue': '<template>\n  <p>{{ add(1, 2) }}</p>\n</template>\n',
      'dist/math.js': 'export function add() {}\n',
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('partial');
    const change = findChange(result, 'add');
    expect(change.references).toEqual([]);
    const locations = change.unverified.map(({ file, line }) => `${file}:${line}`).sort();
    expect(locations).toEqual(['src/Total.vue:2', 'tests/math.test.ts:1', 'tests/math.test.ts:2']);
  });

  it('is partial when a changed file is outside the project', () => {
    const result = analyzeChange(
      { 'tsconfig.json': tsconfig, 'src/app.ts': 'export {};\n', 'tools/math.ts': addFunction },
      {
        'tsconfig.json': tsconfig,
        'src/app.ts': 'export {};\n',
        'tools/math.ts': changedAddFunction,
      },
    );

    expect(result.status).toBe('partial');
    expect(findChange(result, 'add')).toMatchObject({ references: [], unverified: [] });
    expect(result.warnings.join('\n')).toContain('tools/math.ts is not part of tsconfig.json');
  });

  it('is partial when dependencies cannot be resolved', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/app.ts': "import { run } from 'missing-package';\nrun();\n",
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('partial');
    expect(result.warnings.join('\n')).toContain('missing-package');
  });

  it('does not report styles and images as unresolved imports', () => {
    const consumers = {
      'tsconfig.json': tsconfig,
      'src/app.ts': [
        "import styles from './app.module.css';",
        "import logo from '@/logo.svg?url';",
        "import broken from './missing';",
        'export const app = [styles, logo, broken];',
      ].join('\n'),
    };
    const result = analyzeChange(
      { ...consumers, 'src/math.ts': addFunction },
      { ...consumers, 'src/math.ts': changedAddFunction },
    );

    expect(result.warnings).toEqual([
      'Unresolved imports or missing dependencies: ./missing (from src/app.ts).',
    ]);
  });

  it('searches for export names that contain special characters', () => {
    const files = { 'tsconfig.json': tsconfig, 'src/App.vue': '<p>{{ a(b }}</p>\n' };
    const createMath = (body: string): string =>
      `function add() { return ${body}; }\nexport { add as 'a(b' };\n`;
    const result = analyzeChange(
      { ...files, 'src/math.ts': createMath('1') },
      { ...files, 'src/math.ts': createMath('2') },
    );

    expect(findChange(result, 'a(b').unverified).toMatchObject([{ file: 'src/App.vue', line: 1 }]);
  });

  it('suggests the nested configuration of a Vite project', () => {
    const consumers = {
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }],
      }),
      'tsconfig.app.json': tsconfig,
      'tsconfig.node.json': JSON.stringify({ compilerOptions, include: ['vite.config.ts'] }),
      'vite.config.ts': 'export default {};\n',
    };
    const before = { ...consumers, 'src/math.ts': addFunction };
    const after = { ...consumers, 'src/math.ts': changedAddFunction };

    const rootResult = analyzeChange(before, after);
    expect(rootResult.status).toBe('failed');
    expect(rootResult.warnings.join('\n')).toContain('tsconfig.app.json');
    expect(rootResult.warnings.join('\n')).not.toContain('tsconfig.node.json');

    const appResult = analyzeChange(before, after, { tsconfig: 'tsconfig.app.json' });
    expect(appResult.status).toBe('complete');
  });

  it('does not read configuration outside the snapshot', () => {
    const extendingConfig = JSON.stringify({
      extends: '../shared.json',
      compilerOptions,
      include: ['src'],
    });
    const result = analyzeChange(
      { 'tsconfig.json': extendingConfig, 'src/math.ts': addFunction },
      { 'tsconfig.json': extendingConfig, 'src/math.ts': changedAddFunction },
      { siblings: { 'shared.json': '{}' } },
    );

    expect(result.status).toBe('partial');
    expect(result.warnings).not.toEqual([]);
  });

  it('is not applicable without TypeScript changes, even without a configuration', () => {
    const result = analyzeChange({ 'README.md': 'old' }, { 'README.md': 'new' });

    expect(result).toEqual({
      status: 'not_applicable',
      filesAnalyzed: 0,
      changedFilesCompared: 0,
      changes: [],
      warnings: [],
    });
  });

  it('fails when the configuration does not exist', () => {
    const result = analyzeChange(
      { 'src/math.ts': addFunction },
      { 'src/math.ts': changedAddFunction },
    );

    expect(result.status).toBe('failed');
    expect(result.warnings.join('\n')).toContain('tsconfig.json was not found');
  });
});
