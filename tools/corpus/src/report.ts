import type { CorpusReport, CorpusStatus } from './types.js';

const ICON: Record<CorpusStatus, string> = {
  ok: 'PASS',
  no_output: 'NO_OUTPUT',
  refused: 'REFUSED',
  wrong: 'WRONG',
  crash: 'CRASH',
  timeout: 'TIMEOUT',
  icarus_error: 'ICARUS_ERR',
};

export function renderMarkdownReport(report: CorpusReport): string {
  const lines: string[] = [];
  lines.push(`# Nightly MIT Verilog Corpus Integration Report`);
  lines.push('');
  lines.push(
    `- **Generated:** ${report.generatedAt} | **Oracle:** Icarus Verilog ${report.icarusVersion}`,
  );
  lines.push(
    `- **Summary (${report.total} targets):** ` +
      `**${report.counts.ok}** ok, ` +
      `**${report.counts.no_output}** no_output, ` +
      `**${report.counts.refused}** refused, ` +
      `**${report.counts.wrong}** wrong, ` +
      `**${report.counts.crash}** crash, ` +
      `**${report.counts.timeout}** timeout, ` +
      `**${report.counts.icarus_error}** icarus_error`,
  );
  lines.push(
    `- **Regressions:** ${report.regressions.length} | **Improvements:** ${report.improvements.length} | **Untracked:** ${report.untracked.length}`,
  );
  lines.push('');

  if (report.regressions.length > 0) {
    lines.push('## Regressions');
    lines.push('');
    for (const r of report.regressions) {
      lines.push(
        `- \`${r.key}\`: expected \`${r.expected}\`, got \`${r.actual}\`${r.detail ? ` — ${r.detail}` : ''}`,
      );
    }
    lines.push('');
  }

  if (report.improvements.length > 0) {
    lines.push('## Improvements (ready to promote in baseline.json)');
    lines.push('');
    for (const imp of report.improvements) {
      lines.push(`- \`${imp.key}\`: \`${imp.expected}\` -> \`${imp.actual}\``);
    }
    lines.push('');
  }

  lines.push('## Results');
  lines.push('');
  lines.push('| Target | Category | Repo | Status | Synth | Signals | Time | Detail |');
  lines.push('| --- | --- | --- | --- | --- | ---: | ---: | --- |');
  for (const r of report.results) {
    const detail = (r.detail ?? '').replace(/\|/g, '\\|').slice(0, 120);
    lines.push(
      `| \`${r.key}\` | ${r.category} | [${r.repo}](https://github.com/${r.repo}) | **${ICON[r.status]}** | ${r.synthStatus} | ${r.comparedSignals} | ${r.durationMs}ms | ${detail} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
