import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { run, RULES } from '../dist/index.js';

// Fixture projects live inside the package so `date-fns` and `temporal-polyfill` resolve.
const TMP = join(process.cwd(), 'test', '.tmp');
mkdirSync(TMP, { recursive: true });
const cli = (args, cwd) => spawnSync(process.execPath, [join(process.cwd(), 'dist/cli.js'), ...args], { encoding: 'utf8', cwd, timeout: 60000 });

function project(files, tsconfig = { compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, lib: ['ES2022', 'DOM'], skipLibCheck: true, noEmit: true }, include: ['src'] }) {
  const dir = mkdtempSync(join(TMP, 'p-'));
  if (tsconfig) writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify(tsconfig));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

function typeErrors(dir, file) {
  const program = ts.createProgram([join(dir, file)], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.esnext.temporal.d.ts'], skipLibCheck: true, ignoreDeprecations: '6.0' });
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

// ------------------------------------------------------------------ equivalence

const VALUES = {
  PlainDate: ["Temporal.PlainDate.from('2024-01-31')", "Temporal.PlainDate.from('2023-11-15')", 'new Date(2024, 0, 31)', 'new Date(2023, 10, 15)'],
  PlainDateTime: ["Temporal.PlainDateTime.from('2024-03-10T01:30:15.250')", "Temporal.PlainDateTime.from('2024-02-28T23:10:05')", 'new Date(2024, 2, 10, 1, 30, 15, 250)', 'new Date(2024, 1, 28, 23, 10, 5)'],
  ZonedDateTime: ["Temporal.ZonedDateTime.from('2024-03-09T12:00:00.500[America/New_York]')", "Temporal.ZonedDateTime.from('2024-01-15T08:20:00[America/New_York]')", "new Date('2024-03-09T17:00:00.500Z')", "new Date('2024-01-15T13:20:00Z')"],
  Instant: ["Temporal.Instant.from('2024-03-10T06:30:00Z')", "Temporal.Instant.from('2024-03-08T01:15:30Z')", "new Date('2024-03-10T06:30:00Z')", "new Date('2024-03-08T01:15:30Z')"],
  PlainTime: ["Temporal.PlainTime.from('13:45:30.125')", "Temporal.PlainTime.from('09:05:00')", 'new Date(2000, 0, 1, 13, 45, 30, 125)', 'new Date(2000, 0, 1, 9, 5, 0)'],
};
const EXTRA = { setYear: '2020', setMonth: '1', setDate: '15', setHours: '5', setMinutes: '7', setSeconds: '9', setMilliseconds: '11' };
const PATTERNS = { PlainDate: ['yyyy-MM-dd'], PlainDateTime: ['yyyy-MM-dd', "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", 'HH:mm', 'HH:mm:ss'], ZonedDateTime: ['yyyy-MM-dd', "yyyy-MM-dd'T'HH:mm:ss", 'HH:mm', 'HH:mm:ss'], PlainTime: ['HH:mm', 'HH:mm:ss'] };

function cases() {
  const out = [];
  for (const [fn, rule] of Object.entries(RULES)) {
    for (const kind of rule.kinds) {
      const patterns = fn === 'format' ? PATTERNS[kind] : [undefined];
      for (const pattern of patterns) {
        const args = [];
        for (let i = 0; i < rule.arity; i++) {
          if (rule.dates.includes(i)) args.push(i === 0 ? 'A' : 'B');
          else if (fn === 'format') args.push(JSON.stringify(pattern));
          else args.push(EXTRA[fn] ?? '3');
        }
        out.push({ id: `${fn}_${kind}_${out.length}`, fn, kind, args });
      }
    }
  }
  return out;
}

function normalizer(kindVar) {
  // Turn either a Temporal value or a Date (or primitive) into a comparable string.
  return `(v: any): string => {
    if (v instanceof Date) {
      const k: string = ${JSON.stringify(kindVar)};
      const pad = (n: number, w = 2) => String(n).padStart(w, '0');
      const date = v.getFullYear() + '-' + pad(v.getMonth() + 1) + '-' + pad(v.getDate());
      const time = pad(v.getHours()) + ':' + pad(v.getMinutes()) + ':' + pad(v.getSeconds()) + '.' + pad(v.getMilliseconds(), 3);
      if (k === 'PlainDate') return date;
      if (k === 'PlainDateTime') return date + 'T' + time;
      if (k === 'PlainTime') return time;
      return 'ms:' + v.getTime();
    }
    if (v && typeof v === 'object') {
      if ('epochMilliseconds' in v) return 'ms:' + v.epochMilliseconds;
      if (v.constructor.name.includes('PlainDateTime') || (v[Symbol.toStringTag] || '').includes('PlainDateTime')) return v.toString({ fractionalSecondDigits: 3 });
      if ((v[Symbol.toStringTag] || '').includes('PlainTime')) return v.toString({ fractionalSecondDigits: 3 });
      return v.toString();
    }
    return JSON.stringify(v);
  }`;
}

test('every mapping produces the same result as date-fns (America/New_York, across a DST change)', () => {
  const all = cases();
  const fns = [...new Set(all.map((c) => c.fn))];
  const header = (temporal) => `${temporal ? "import 'temporal-polyfill/global';\n" : ''}import { ${fns.join(', ')} } from 'date-fns';\n`;
  const body = (temporal) =>
    all
      .map((c) => {
        const [a, b, da, db] = VALUES[c.kind];
        return `{ const A = ${temporal ? a : da}; const B = ${temporal ? b : db}; out[${JSON.stringify(c.id)}] = norm${c.kind}(${c.fn}(${c.args.join(', ')})); }`;
      })
      .join('\n');
  const norms = Object.keys(VALUES).map((k) => `const norm${k} = ${normalizer(k)};`).join('\n');
  const src = (temporal) => `${header(temporal)}${norms}\nexport const out: Record<string, string> = {};\n${body(temporal)}\nconsole.log(JSON.stringify(out));\n`;

  const dir = project({ 'src/temporal.ts': src(true), 'src/reference.ts': src(false) });
  const result = run({ cwd: dir, paths: ['src/temporal.ts'] });
  const skipped = result.calls.filter((c) => c.status === 'skipped');
  assert.deepEqual(skipped.map((c) => `${c.fn}: ${c.reason}`), [], 'every generated case should convert');
  const converted = result.files[0].after;
  assert.doesNotMatch(converted, /from 'date-fns'/, 'unused date-fns import removed');
  writeFileSync(join(dir, 'src/temporal.ts'), converted);
  assert.deepEqual(typeErrors(dir, 'src/temporal.ts'), [], 'converted code type-checks');

  const exec = (file) => {
    const js = ts.transpileModule(readFileSync(join(dir, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
    const out = join(dir, file.replace(/\.ts$/, '.mjs'));
    writeFileSync(out, js);
    const r = spawnSync(process.execPath, [out], { encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York' } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const expected = exec('src/reference.ts');
  const actual = exec('src/temporal.ts');
  // Known, documented semantic difference: PlainDateTime is wall-clock time, so +3h across the
  // 2024-03-10 DST gap lands an hour earlier than date-fns (which works on real local instants).
  const KNOWN = new Set(['addHours_PlainDateTime']);
  const known = all.filter((c) => KNOWN.has(`${c.fn}_${c.kind}`));
  for (const c of known) assert.notEqual(expected[c.id], actual[c.id], 'known difference still reproduces');
  assert.match(result.calls.find((c) => c.fn === 'addHours' && c.after.startsWith('A.add')).note ?? '', /./);
  assert.ok(result.calls.some((c) => c.fn === 'addHours' && /ignores DST/.test(c.note ?? '')), 'PlainDateTime DST caveat reported');
  const mismatches = all.filter((c) => !KNOWN.has(`${c.fn}_${c.kind}`) && expected[c.id] !== actual[c.id]).map((c) => `${c.fn}(${c.kind}${c.fn === 'format' ? ' ' + c.args[1] : ''}): date-fns ${expected[c.id]} vs Temporal ${actual[c.id]}`);
  assert.deepEqual(mismatches, []);
  assert.ok(all.length > 150, `exercised ${all.length} cases`);
});

// ------------------------------------------------------------------ rewriting behaviour

const SAMPLE = `import { addDays, format, differenceInDays, isBefore } from 'date-fns';
import * as dfns from 'date-fns';

export function due(start: Temporal.PlainDate, legacy: Date, flag: boolean, other: Temporal.PlainDate) {
  const a = addDays(start, 7);
  const b = addDays(addDays(start, 1), differenceInDays(start, other));
  const c = format(flag ? start : other, 'yyyy-MM-dd');
  const d = addDays(legacy, 1);
  const e = dfns.isAfter(start, other);
  const f = format(start, 'MMM d');
  const g = differenceInDays(start, other, { roundingMethod: 'ceil' } as any);
  return isBefore(a, b) ? [a, b, c, d, e, f, g] : [];
}
`;

test('fix rewrites Temporal-typed calls, keeps Date ones, handles nesting, parens and namespaces', () => {
  const dir = project({ 'src/due.ts': SAMPLE });
  const r = cli(['fix'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = readFileSync(join(dir, 'src/due.ts'), 'utf8');
  assert.match(out, /const a = start\.add\(\{ days: 7 \}\);/);
  assert.match(out, /const b = start\.add\(\{ days: 1 \}\)\.add\(\{ days: start\.since\(other, \{ largestUnit: 'days' \}\)\.days \}\);/);
  assert.match(out, /const c = \(flag \? start : other\)\.toString\(\);/);
  assert.match(out, /const d = addDays\(legacy, 1\);/, 'Date argument left alone');
  assert.match(out, /const e = Temporal\.PlainDate\.compare\(start, other\) > 0;/);
  assert.match(out, /const f = format\(start, 'MMM d'\);/, 'non-ISO pattern left alone');
  assert.match(out, /differenceInDays\(start, other, \{ roundingMethod/, 'options argument left alone');
  assert.match(out, /return Temporal\.PlainDate\.compare\(a, b\) < 0 \?/);
  // Imports: addDays, format, differenceInDays still used; isBefore gone; namespace gone.
  assert.match(out, /^import \{ addDays, format, differenceInDays \} from 'date-fns';$/m);
  assert.doesNotMatch(out, /import \* as dfns/);
  assert.match(r.stdout, /Left as is \(3\)/);
  assert.match(r.stdout, /argument is Date, not a Temporal type/);
  assert.match(r.stdout, /pattern "MMM d" has no exact Temporal equivalent/);
});

test('dry run does not write; scan reports inventory and reasons', () => {
  const dir = project({ 'src/due.ts': SAMPLE });
  const r = cli(['fix', '--dry-run'], dir);
  assert.match(r.stdout, /Would convert 7 of 10 calls in 1 file/);
  assert.equal(readFileSync(join(dir, 'src/due.ts'), 'utf8'), SAMPLE);
  const scan = cli(['scan'], dir);
  assert.equal(scan.status, 0);
  assert.match(scan.stdout, /10 date-fns calls in 1 files\. 7 can be converted automatically now\./);
  assert.match(scan.stdout, /addDays\s+4\s+3\s+d\.add\(\{ days: n \}\)/);
  const json = JSON.parse(cli(['scan', '--json'], dir).stdout);
  assert.equal(json.calls.length, 10);
  assert.match(cli(['scan', '--markdown'], dir).stdout, /\| `addDays` \| 4 \| 3 \|/);
});

test('default imports from date-fns/<fn>, aliases, JS projects without tsconfig, and leading comments', () => {
  const dir = project(
    {
      'src/a.ts': `#!/usr/bin/env node\n// header\nimport addMonths from 'date-fns/addMonths';\nimport { getDay as dow, parseISO } from 'date-fns';\ndeclare const x: Temporal.ZonedDateTime;\nexport const m = addMonths(x, 2);\nexport const d = dow(x);\nexport const p = parseISO('2024-01-01');\n`,
      'src/b.js': `import { addDays } from 'date-fns';\nexport const y = addDays(new Date(), 1);\n`,
    },
    null,
  );
  const result = run({ cwd: dir });
  const a = result.files.find((f) => f.file === 'src/a.ts').after;
  assert.ok(a.startsWith('#!/usr/bin/env node\n// header\n'));
  assert.doesNotMatch(a, /date-fns\/addMonths/);
  assert.match(a, /^import \{ parseISO \} from 'date-fns';$/m);
  assert.match(a, /export const m = x\.add\(\{ months: 2 \}\);/);
  assert.match(a, /export const d = x\.dayOfWeek % 7;/);
  const parse = result.calls.find((c) => c.fn === 'parseISO');
  assert.match(parse.reason, /^manual: Temporal\.PlainDate\.from/);
  assert.equal(result.files.some((f) => f.file === 'src/b.js'), false, 'JS with Date untouched');
  assert.equal(result.calls.find((c) => c.file === 'src/b.js').status, 'skipped');
});

test('endOfMonth requires a repeatable argument; unsupported kinds give a reason', () => {
  const dir = project({ 'src/e.ts': `import { endOfMonth, addDays, startOfDay } from 'date-fns';\ndeclare const d: Temporal.PlainDate; declare const i: Temporal.Instant; declare function f(): Temporal.PlainDate;\nexport const a = endOfMonth(d);\nexport const b = endOfMonth(f());\nexport const c = addDays(i, 1);\nexport const e = startOfDay(d);\n` });
  const r = run({ cwd: dir });
  const by = (fn, n = 0) => r.calls.filter((c) => c.fn === fn)[n];
  assert.equal(by('endOfMonth').after, 'd.with({ day: d.daysInMonth })');
  assert.match(by('endOfMonth', 1).reason, /used twice/);
  assert.match(by('addDays').reason, /no Instant equivalent/);
  assert.match(by('startOfDay').reason, /no PlainDate equivalent/);
});

test('usage errors exit 2', () => {
  assert.equal(cli(['wat'], TMP).status, 2);
  assert.equal(cli(['scan', '--nope'], TMP).status, 2);
  assert.equal(cli([], TMP).status, 0);
  assert.match(cli(['--version'], TMP).stdout, /^0\.1\.0/);
});

test.after(() => rmSync(TMP, { recursive: true, force: true }));
