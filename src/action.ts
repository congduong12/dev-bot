import { appendFile, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './cli.js';

async function main(): Promise<number> {
  const { GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_SHA, GITHUB_STEP_SUMMARY, GITHUB_OUTPUT } =
    process.env;
  if (GITHUB_EVENT_NAME !== 'pull_request' || !GITHUB_EVENT_PATH || !GITHUB_SHA) {
    throw new Error('Run dev-bot on a pull_request event with its merge commit checked out.');
  }

  const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8'));
  const head = event.pull_request?.head?.sha;
  if (![head, GITHUB_SHA].every((sha) => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))) {
    throw new Error('Missing or invalid pull request commit IDs.');
  }

  // Keep reports outside the untrusted repository, including symlinked paths.
  const output = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'dev-bot-'));
  // The event can carry an outdated base SHA, so only the head is checked against the merge commit.
  const status = await run([
    'analyze',
    '--merge',
    GITHUB_SHA,
    '--expected-head',
    head,
    '--tsconfig',
    process.env.INPUT_TSCONFIG || 'tsconfig.json',
    '--output-dir',
    output,
  ]);
  if (GITHUB_STEP_SUMMARY) {
    const report = await readFile(join(output, 'report.md'), 'utf8').catch(
      () => '## dev-bot · failed\n',
    );
    await appendFile(GITHUB_STEP_SUMMARY, report);
  }
  if (GITHUB_OUTPUT) await appendFile(GITHUB_OUTPUT, 'report-dir=' + output + '\n');
  return status;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error('dev-bot: ' + String(error).replace(/[\r\n]/g, ' '));
  process.exitCode = 1;
}
