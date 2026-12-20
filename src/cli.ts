#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MANUAL_HINTS, RULES } from './mappings.js';
import { run, type CallReport } from './transform.js';
import { VERSION } from './version.js';

const HELP = `temporalize ${VERSION}
Type-aware codemod from date-fns to the native Temporal API.

Usage
  temporalize scan [paths…] [--project tsconfig.json] [--json | --markdown]
      Inventory every date-fns call: what converts automatically, what needs work and why.
  temporalize fix  [paths…] [--project tsconfig.json] [--dry-run]
      Rewrite calls whose date arguments TypeScript can prove are Temporal values,
      and drop date-fns imports that are no longer used.
  temporalize --help | --version

Options
  --cwd <dir>   project root (default: current directory)

A call converts only when its date arguments are typed as Temporal.PlainDate,
PlainDateTime, ZonedDateTime, Instant or PlainTime. Typical workflow: change your
types to Temporal, run \`temporalize fix\`, then fix what \`tsc\` still reports.`;

function parse(argv: string[]) {
  const o = { cmd: '', paths: [] as string[], project: undefined as string | undefined, cwd: '.', json: false, markdown: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project' || a === '-p') o.project = argv[++i] ?? usage('--project needs a path');
    else if (a === '--cwd') o.cwd = argv[++i] ?? usage('--cwd needs a directory');
    else if (a === '--json') o.json = true;
    else if (a === '--markdown') o.markdown = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a.startsWith('-')) usage(`Unknown option: ${a}`);
    else if (!o.cmd) o.cmd = a;
    else o.paths.push(a);
  }
  if (!['scan', 'fix'].includes(o.cmd)) usage(o.cmd ? `Unknown command: ${o.cmd}` : 'Missing command');
  return o;
}

class UsageError extends Error {}
function usage(msg: string): never {
  throw new UsageError(msg);
}

function summarize(calls: CallReport[]) {
  const byFn = new Map<string, { total: number; converted: number; reasons: Map<string, number> }>();
  for (const c of calls) {
    const e = byFn.get(c.fn) ?? { total: 0, converted: 0, reasons: new Map() };
    e.total++;
    if (c.status === 'converted') e.converted++;
    else e.reasons.set(c.reason!, (e.reasons.get(c.reason!) ?? 0) + 1);
    byFn.set(c.fn, e);
  }
  return [...byFn.entries()].sort((a, b) => b[1].total - a[1].total);
}

const hintFor = (fn: string) => RULES[fn]?.hint ?? MANUAL_HINTS[fn] ?? '—';

function main(argv: string[]): number {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    console.log(VERSION);
    return 0;
  }
  const o = parse(argv);
  const root = resolve(o.cwd);
  const result = run({ cwd: root, project: o.project, paths: o.paths });
  const converted = result.calls.filter((c) => c.status === 'converted');
  const skipped = result.calls.filter((c) => c.status === 'skipped');

  if (o.cmd === 'scan') {
    if (o.json) {
      console.log(JSON.stringify({ filesWithDateFns: result.filesWithDateFns, calls: result.calls }, null, 2));
      return 0;
    }
    const rows = summarize(result.calls);
    if (o.markdown) {
      console.log(`## date-fns → Temporal\n\n${result.calls.length} calls in ${result.filesWithDateFns} files; ${converted.length} convertible now.\n`);
      console.log('| Function | Calls | Auto | Temporal equivalent |\n|---|---:|---:|---|');
      for (const [fn, e] of rows) console.log(`| \`${fn}\` | ${e.total} | ${e.converted} | \`${hintFor(fn).replace(/\|/g, '\\|')}\` |`);
      return 0;
    }
    if (result.calls.length === 0) {
      console.log('No date-fns calls found.');
      return 0;
    }
    console.log(`${result.calls.length} date-fns calls in ${result.filesWithDateFns} files. ${converted.length} can be converted automatically now.\n`);
    const w = Math.max(...rows.map(([fn]) => fn.length), 8);
    console.log(`${'function'.padEnd(w)}  calls  auto  Temporal equivalent`);
    for (const [fn, e] of rows) console.log(`${fn.padEnd(w)}  ${String(e.total).padStart(5)}  ${String(e.converted).padStart(4)}  ${hintFor(fn)}`);
    const reasons = new Map<string, number>();
    for (const c of skipped) {
      const key = c.reason!.startsWith('argument is') ? 'argument is not a Temporal type yet' : c.reason!.startsWith('manual:') ? 'needs manual migration (see hint)' : c.reason!;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    if (reasons.size) {
      console.log('\nWhy calls were not converted:');
      for (const [r, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${r}`);
    }
    return 0;
  }

  // fix
  for (const c of converted) console.log(`${c.file}:${c.line}  ${c.before}  →  ${c.after}${c.note ? `   (note: ${c.note})` : ''}`);
  if (skipped.length) {
    console.log(`\nLeft as is (${skipped.length}):`);
    for (const c of skipped) console.log(`${c.file}:${c.line}  ${c.fn}: ${c.reason}`);
  }
  if (!o.dryRun) for (const f of result.files) writeFileSync(join(root, f.file), f.after);
  console.log(`\n${o.dryRun ? 'Would convert' : 'Converted'} ${converted.length} of ${result.calls.length} calls in ${result.files.length} file${result.files.length === 1 ? '' : 's'}.`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`temporalize: ${error.message}\nRun temporalize --help for usage.`);
    process.exitCode = 2;
  } else {
    console.error(`temporalize: ${(error as Error).message}`);
    process.exitCode = 2;
  }
}
