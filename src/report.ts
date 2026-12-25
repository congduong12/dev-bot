import type { Change, Reference, Report } from './types.js';

// Bound the summary independently of the JSON artifact, which keeps every result.
const MAX_SYMBOLS = 40;
const MAX_SITES_PER_SYMBOL = 10;
const MAX_WARNINGS = 12;

/** Counts each location once, even when several changed exports share it. */
export function countReferences(
  changes: Change[],
  isCounted: (ref: Reference) => boolean = () => true,
): number {
  const references = changes.flatMap((change) => change.references).filter(isCounted);
  return new Set(references.map((ref) => [ref.sha, ref.file, ref.line, ref.column].join('\0')))
    .size;
}

/** Counts listed locations once. Locations beyond the sample cannot be compared. */
export function countUnverified(changes: Change[]): number {
  const listed = changes.flatMap((change) => change.unverified);
  const hidden = changes.reduce(
    (total, change) => total + change.unverifiedCount - change.unverified.length,
    0,
  );
  return new Set(listed.map((item) => [item.file, item.line].join('\0'))).size + hidden;
}

/** Ranks exports for the summary: uses outside the diff are the easiest to overlook. */
function priorityOf(change: Change): number {
  if (change.references.some((ref) => ref.outsideDiff)) return 2;
  return change.references.length + change.unverifiedCount > 0 ? 1 : 0;
}

function code(value: string): string {
  if (value === '') return '(unknown)';
  const text = value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replaceAll('`', 'ˋ');
  return '`' + (text.length > 300 ? text.slice(0, 299) + '…' : text) + '`';
}

export function renderMarkdown(report: Report): string {
  const changes = [...report.changes].sort((a, b) => priorityOf(b) - priorityOf(a));
  const lines = ['## dev-bot · ' + report.status, ''];
  if (report.status === 'not_applicable') {
    lines.push('No TypeScript changes in this diff.');
  } else if (report.status === 'failed') {
    lines.push('Analysis failed. See diagnostics below.');
  } else {
    if (report.status === 'partial') {
      lines.push('**Incomplete analysis.** Some references may be missing.', '');
    }
    lines.push(
      '**Changed exports: ' +
        report.changes.length +
        '** · ' +
        countReferences(changes) +
        ' references (' +
        countReferences(changes, (ref) => ref.outsideDiff) +
        ' outside the diff) · ' +
        countUnverified(changes) +
        ' unverified candidates',
    );
  }
  lines.push(
    '',
    'Project ' +
      code(report.tsconfig) +
      ' · Project files: ' +
      report.filesAnalyzed +
      ' · Changed files compared: ' +
      report.changedFilesCompared,
    '',
    'Base ' +
      code(report.baseSha) +
      ' · Head ' +
      code(report.headSha) +
      ' · Analyzed ' +
      code(report.analyzedSha),
  );
  if (report.warnings.length) {
    lines.push('', '### Diagnostics');
    for (const warning of report.warnings.slice(0, MAX_WARNINGS)) lines.push('- ' + code(warning));
    if (report.warnings.length > MAX_WARNINGS) lines.push('- More diagnostics in `report.json`.');
  }

  for (const change of changes.slice(0, MAX_SYMBOLS)) {
    const aliases = change.aliases ? ' (also ' + change.aliases.map(code).join(', ') + ')' : '';
    lines.push(
      '',
      '### ' + code(change.name) + aliases + ' · ' + change.change,
      '',
      code(change.file + ':' + change.line) +
        ' at ' +
        code(change.sha.slice(0, 12)) +
        ' · ' +
        change.references.length +
        ' references',
      '',
    );
    const sorted = [...change.references].sort(
      (a, b) => Number(b.outsideDiff) - Number(a.outsideDiff),
    );
    for (const ref of sorted.slice(0, MAX_SITES_PER_SYMBOL)) {
      lines.push(
        '- ' +
          code(ref.file + ':' + ref.line + ':' + ref.column) +
          ' · ' +
          ref.kind +
          (ref.outsideDiff ? ' · outside diff' : '') +
          ' · ' +
          code(ref.sha.slice(0, 12)),
      );
    }
    for (const candidate of change.unverified.slice(0, MAX_SITES_PER_SYMBOL)) {
      lines.push(
        '- Unverified ' +
          code(candidate.file + ':' + candidate.line) +
          ' · ' +
          code(candidate.reason) +
          ' · ' +
          code(candidate.sha.slice(0, 12)),
      );
    }
    if (
      change.references.length > MAX_SITES_PER_SYMBOL ||
      change.unverified.length > MAX_SITES_PER_SYMBOL
    ) {
      lines.push('- Showing a sample. See `report.json` for more locations and counts.');
    }
  }
  if (report.changes.length > MAX_SYMBOLS) lines.push('', 'Additional exports in `report.json`.');
  lines.push(
    '',
    '### Scope',
    '',
    'Direct TypeScript references. Locations use 1-based lines and columns.',
  );
  lines.push('');
  for (const limitation of report.limitations) lines.push('- ' + limitation);
  return lines.join('\n') + '\n';
}
