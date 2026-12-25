import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Two local commits on sample code only. The real project can have an empty Git history.
const project = mkdtempSync(join(tmpdir(), 'dev-bot-fin14-'));
const reports = resolve('reports/demo');
// This demo may be run from a shell that has Git environment overrides.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
env.GIT_CONFIG_GLOBAL = devNull;
env.GIT_CONFIG_NOSYSTEM = '1';
function git(...args) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=dev-bot demo',
      '-c',
      'user.email=demo@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=' + devNull,
      ...args,
    ],
    { cwd: project, env, encoding: 'utf8' },
  );
}

try {
  git('init', '--quiet');
  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        types: [],
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
      },
      include: ['*.ts'],
    }),
  );
  const ledger = join(project, 'ledger.ts');
  writeFileSync(ledger, 'export function insertEntry(amount: number) { return amount; }\n');
  writeFileSync(
    join(project, 'transfer.ts'),
    "import { insertEntry as record } from './ledger';\nexport function createTransfer() { return record(500_000); }\n",
  );
  writeFileSync(
    join(project, 'fees.ts'),
    "import { insertEntry } from './ledger';\nexport const addFee = () => insertEntry(1000);\n",
  );
  writeFileSync(
    join(project, 'audit.ts'),
    "function insertEntry(text: string) { return text; }\nexport const audit = () => insertEntry('ok');\n",
  );
  git('add', '.');
  git('commit', '-qm', 'Add transfer, fee and audit modules');

  writeFileSync(
    ledger,
    'export function insertEntry(amount: number) { return Math.round(amount); }\n',
  );
  git('commit', '-qam', '[FIN-14] Round ledger amounts');
  console.log(git('diff', 'HEAD^', 'HEAD', '--', 'ledger.ts'));
  execFileSync(
    process.execPath,
    [
      resolve('dist/bin.js'),
      'analyze',
      '--repo',
      project,
      '--base',
      'HEAD^',
      '--head',
      'HEAD',
      '--output-dir',
      reports,
    ],
    { stdio: 'inherit', env },
  );

  console.log(readFileSync(join(reports, 'report.md'), 'utf8'));
} finally {
  rmSync(project, { recursive: true, force: true });
}
