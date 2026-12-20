/** Temporal types the codemod understands. */
export type Kind = 'PlainDate' | 'PlainDateTime' | 'ZonedDateTime' | 'Instant' | 'PlainTime';

/** A piece of generated (or original) source text. `primary` = safe to put before `.member` without parens. */
export interface Gen {
  text: string;
  kind?: Kind;
  primary: boolean;
  /** Simple identifier / property chain: safe to repeat without side effects. */
  pure?: boolean;
}

export interface Rule {
  /** Number of required arguments (extra = options argument → not converted). */
  arity: number;
  /** Indices of arguments that must be Temporal values of a supported kind (all must share one kind). */
  dates: number[];
  kinds: Kind[];
  build: (args: Gen[], kind: Kind) => Gen | string;
  /** Equivalent shown in `scan` output. */
  hint: string;
  /** Free-text caveat attached to converted calls. */
  note?: string | ((kind: Kind) => string | undefined);
}

export const p = (g: Gen) => (g.primary ? g.text : `(${g.text})`);
const prim = (text: string, kind?: Kind): Gen => ({ text, kind, primary: true });
const expr = (text: string): Gen => ({ text, primary: false });

const DATE_LIKE: Kind[] = ['PlainDate', 'PlainDateTime', 'ZonedDateTime'];
const TIME_LIKE: Kind[] = ['PlainDateTime', 'ZonedDateTime', 'Instant'];
const WALL_TIME: Kind[] = ['PlainDateTime', 'ZonedDateTime', 'PlainTime'];

export const RULES: Record<string, Rule> = {};

// ---- arithmetic: addDays(d, n) → d.add({ days: n })
const DATE_UNITS: Array<[string, string]> = [['Years', 'years'], ['Months', 'months'], ['Weeks', 'weeks'], ['Days', 'days']];
const TIME_UNITS: Array<[string, string]> = [['Hours', 'hours'], ['Minutes', 'minutes'], ['Seconds', 'seconds'], ['Milliseconds', 'milliseconds']];
for (const [Unit, unit] of [...DATE_UNITS, ...TIME_UNITS]) {
  const kinds = DATE_UNITS.some(([u]) => u === Unit) ? DATE_LIKE : TIME_LIKE;
  for (const [prefix, method] of [['add', 'add'], ['sub', 'subtract']] as const) {
    RULES[`${prefix}${Unit}`] = {
      arity: 2,
      dates: [0],
      kinds,
      build: ([d, n], k) => prim(`${p(d)}.${method}({ ${unit}: ${n.text} })`, k),
      hint: `d.${method}({ ${unit}: n })`,
      note: (k) =>
        k === 'PlainDateTime' && TIME_UNITS.some(([u]) => u === Unit)
          ? 'PlainDateTime has no time zone: adding hours/minutes ignores DST jumps that date-fns applies in local time (use ZonedDateTime if that matters); Temporal also throws on fractional amounts'
          : 'Temporal throws on fractional amounts; date-fns truncates them',
    };
  }
}

// ---- differences: differenceInDays(a, b) → a.since(b, { largestUnit: 'days' }).days
for (const [Unit, unit] of [...DATE_UNITS, ...TIME_UNITS]) {
  const kinds = DATE_UNITS.some(([u]) => u === Unit) ? DATE_LIKE : TIME_LIKE;
  RULES[`differenceIn${Unit}`] = {
    arity: 2,
    dates: [0, 1],
    kinds,
    build: ([a, b]) => prim(`${p(a)}.since(${b.text}, { largestUnit: '${unit}' }).${unit}`),
    hint: `a.since(b, { largestUnit: '${unit}' }).${unit}`,
  };
}
RULES.differenceInCalendarDays = {
  arity: 2,
  dates: [0, 1],
  kinds: DATE_LIKE,
  build: ([a, b], k) => (k === 'PlainDate' ? prim(`${p(a)}.since(${b.text}).days`) : prim(`${p(a)}.toPlainDate().since(${p(b)}.toPlainDate()).days`)),
  hint: 'a.toPlainDate().since(b.toPlainDate()).days',
};
RULES.differenceInCalendarMonths = {
  arity: 2,
  dates: [0, 1],
  kinds: DATE_LIKE,
  build: ([a, b], k) => {
    const ym = (g: Gen) => (k === 'PlainDate' ? `${p(g)}.toPlainYearMonth()` : `${p(g)}.toPlainDate().toPlainYearMonth()`);
    return prim(`${ym(a)}.since(${ym(b)}, { largestUnit: 'months' }).months`);
  },
  hint: "a.toPlainYearMonth().since(b.toPlainYearMonth(), { largestUnit: 'months' }).months",
};
RULES.differenceInCalendarYears = {
  arity: 2,
  dates: [0, 1],
  kinds: DATE_LIKE,
  build: ([a, b]) => expr(`${p(a)}.year - ${p(b)}.year`),
  hint: 'a.year - b.year',
};

// ---- comparison
const cmp = (op: string) => ([a, b]: Gen[], k: Kind) => expr(`Temporal.${k}.compare(${a.text}, ${b.text}) ${op} 0`);
const ALL_COMPARABLE: Kind[] = ['PlainDate', 'PlainDateTime', 'ZonedDateTime', 'Instant', 'PlainTime'];
RULES.isBefore = { arity: 2, dates: [0, 1], kinds: ALL_COMPARABLE, build: cmp('<'), hint: 'Temporal.X.compare(a, b) < 0' };
RULES.isAfter = { arity: 2, dates: [0, 1], kinds: ALL_COMPARABLE, build: cmp('>'), hint: 'Temporal.X.compare(a, b) > 0' };
RULES.isEqual = { arity: 2, dates: [0, 1], kinds: ALL_COMPARABLE, build: ([a, b]) => prim(`${p(a)}.equals(${b.text})`), hint: 'a.equals(b)' };
RULES.compareAsc = { arity: 2, dates: [0, 1], kinds: ALL_COMPARABLE, build: ([a, b], k) => prim(`Temporal.${k}.compare(${a.text}, ${b.text})`), hint: 'Temporal.X.compare(a, b)' };
RULES.compareDesc = { arity: 2, dates: [0, 1], kinds: ALL_COMPARABLE, build: ([a, b], k) => prim(`Temporal.${k}.compare(${b.text}, ${a.text})`), hint: 'Temporal.X.compare(b, a)' };
RULES.isSameDay = {
  arity: 2,
  dates: [0, 1],
  kinds: DATE_LIKE,
  build: ([a, b], k) => (k === 'PlainDate' ? prim(`${p(a)}.equals(${b.text})`) : prim(`${p(a)}.toPlainDate().equals(${p(b)}.toPlainDate())`)),
  hint: 'a.toPlainDate().equals(b.toPlainDate())',
};
RULES.isSameMonth = {
  arity: 2,
  dates: [0, 1],
  kinds: DATE_LIKE,
  build: ([a, b], k) => {
    const ym = (g: Gen) => (k === 'PlainDate' ? `${p(g)}.toPlainYearMonth()` : `${p(g)}.toPlainDate().toPlainYearMonth()`);
    return prim(`${ym(a)}.equals(${ym(b)})`);
  },
  hint: 'a.toPlainYearMonth().equals(b.toPlainYearMonth())',
};
RULES.isSameYear = { arity: 2, dates: [0, 1], kinds: DATE_LIKE, build: ([a, b]) => expr(`${p(a)}.year === ${p(b)}.year`), hint: 'a.year === b.year' };
RULES.isWeekend = { arity: 1, dates: [0], kinds: DATE_LIKE, build: ([d]) => expr(`${p(d)}.dayOfWeek >= 6`), hint: 'd.dayOfWeek >= 6' };

// ---- start / end of period
RULES.startOfDay = {
  arity: 1,
  dates: [0],
  kinds: ['PlainDateTime', 'ZonedDateTime'],
  build: ([d], k) => (k === 'ZonedDateTime' ? prim(`${p(d)}.startOfDay()`, k) : prim(`${p(d)}.toPlainDate().toPlainDateTime()`, k)),
  hint: 'zdt.startOfDay() / pdt.toPlainDate().toPlainDateTime()',
};
const startOf = (fields: string) => ([d]: Gen[], k: Kind) =>
  k === 'PlainDate'
    ? prim(`${p(d)}.with({ ${fields} })`, k)
    : k === 'ZonedDateTime'
      ? prim(`${p(d)}.with({ ${fields} }).startOfDay()`, k)
      : prim(`${p(d)}.toPlainDate().with({ ${fields} }).toPlainDateTime()`, k);
RULES.startOfMonth = { arity: 1, dates: [0], kinds: DATE_LIKE, build: startOf('day: 1'), hint: 'd.with({ day: 1 })' };
RULES.startOfYear = { arity: 1, dates: [0], kinds: DATE_LIKE, build: startOf('month: 1, day: 1'), hint: 'd.with({ month: 1, day: 1 })' };
const endOfMonth: Rule = {
  arity: 1,
  dates: [0],
  kinds: ['PlainDate'],
  build: ([d], k) => (d.pure ? prim(`${d.text}.with({ day: ${d.text}.daysInMonth })`, k) : 'argument must be a plain variable (it is used twice)'),
  hint: 'd.with({ day: d.daysInMonth })',
};
RULES.endOfMonth = endOfMonth;
RULES.lastDayOfMonth = endOfMonth;

// ---- getters
const getter = (field: string, kinds: Kind[], hint = `d.${field}`): Rule => ({ arity: 1, dates: [0], kinds, build: ([d]) => prim(`${p(d)}.${field}`), hint });
const DATEISH: Kind[] = ['PlainDate', 'PlainDateTime', 'ZonedDateTime'];
RULES.getYear = getter('year', DATEISH);
RULES.getMonth = { arity: 1, dates: [0], kinds: DATEISH, build: ([d]) => expr(`${p(d)}.month - 1`), hint: 'd.month - 1 (Temporal months are 1-based)' };
RULES.getDate = getter('day', DATEISH);
RULES.getDay = { arity: 1, dates: [0], kinds: DATEISH, build: ([d]) => expr(`${p(d)}.dayOfWeek % 7`), hint: 'd.dayOfWeek % 7 (Temporal: Monday=1 … Sunday=7)' };
RULES.getDayOfYear = getter('dayOfYear', DATEISH);
RULES.getDaysInMonth = getter('daysInMonth', DATEISH);
RULES.getDaysInYear = getter('daysInYear', DATEISH);
RULES.isLeapYear = getter('inLeapYear', DATEISH);
RULES.getHours = getter('hour', WALL_TIME);
RULES.getMinutes = getter('minute', WALL_TIME);
RULES.getSeconds = getter('second', WALL_TIME);
RULES.getMilliseconds = getter('millisecond', WALL_TIME);
RULES.getTime = getter('epochMilliseconds', ['Instant', 'ZonedDateTime']);
RULES.getUnixTime = { arity: 1, dates: [0], kinds: ['Instant', 'ZonedDateTime'], build: ([d]) => prim(`Math.floor(${p(d)}.epochMilliseconds / 1000)`), hint: 'Math.floor(d.epochMilliseconds / 1000)' };

// ---- setters
const setter = (field: string, kinds: Kind[], adjust = ''): Rule => ({
  arity: 2,
  dates: [0],
  kinds,
  build: ([d, v], k) => prim(`${p(d)}.with({ ${field}: ${adjust ? `${p(v)}${adjust}` : v.text} })`, k),
  hint: `d.with({ ${field}: v${adjust} })`,
  note: 'Temporal clamps out-of-range values (constrain); date-fns rolls them over into the next unit',
});
RULES.setYear = setter('year', DATEISH);
RULES.setMonth = setter('month', DATEISH, ' + 1');
RULES.setDate = setter('day', DATEISH);
RULES.setHours = setter('hour', WALL_TIME);
RULES.setMinutes = setter('minute', WALL_TIME);
RULES.setSeconds = setter('second', WALL_TIME);
RULES.setMilliseconds = setter('millisecond', WALL_TIME);

// ---- formatting (exact ISO-shaped patterns only)
const FORMATS: Partial<Record<Kind, Record<string, string>>> = {
  PlainDate: { 'yyyy-MM-dd': '.toString()' },
  PlainDateTime: {
    'yyyy-MM-dd': '.toPlainDate().toString()',
    "yyyy-MM-dd'T'HH:mm:ss": ".toString({ smallestUnit: 'second' })",
    "yyyy-MM-dd'T'HH:mm": ".toString({ smallestUnit: 'minute' })",
    'HH:mm': ".toPlainTime().toString({ smallestUnit: 'minute' })",
    'HH:mm:ss': ".toPlainTime().toString({ smallestUnit: 'second' })",
  },
  ZonedDateTime: {
    'yyyy-MM-dd': '.toPlainDate().toString()',
    "yyyy-MM-dd'T'HH:mm:ss": ".toPlainDateTime().toString({ smallestUnit: 'second' })",
    'HH:mm': ".toPlainTime().toString({ smallestUnit: 'minute' })",
    'HH:mm:ss': ".toPlainTime().toString({ smallestUnit: 'second' })",
  },
  PlainTime: { 'HH:mm': ".toString({ smallestUnit: 'minute' })", 'HH:mm:ss': ".toString({ smallestUnit: 'second' })" },
};
RULES.format = {
  arity: 2,
  dates: [0],
  kinds: ['PlainDate', 'PlainDateTime', 'ZonedDateTime', 'PlainTime'],
  build: ([d, pattern], k) => {
    const lit = /^(['"])(.*)\1$/.exec(pattern.text);
    if (!lit) return 'pattern is not a string literal';
    const raw = lit[1] === "'" ? lit[2].replace(/\\'/g, "'") : lit[2];
    const suffix = FORMATS[k]?.[raw];
    return suffix ? prim(`${p(d)}${suffix}`) : `pattern "${raw}" has no exact Temporal equivalent; use d.toLocaleString(locale, { …Intl options })`;
  },
  hint: "ISO patterns → d.toString(); others → d.toLocaleString(locale, options)",
};

/** Functions recognised in scans but never auto-converted, with migration hints. */
export const MANUAL_HINTS: Record<string, string> = {
  parseISO: 'Temporal.PlainDate.from(s) / Temporal.PlainDateTime.from(s) / Temporal.Instant.from(s) (choose by what the string contains)',
  formatISO: 'zdt.toString({ timeZoneName: "never" }) or instant.toString() (date-fns uses "Z" for UTC)',
  isValid: 'Temporal objects cannot be invalid; validate at parse time (from() throws RangeError)',
  formatDistance: 'a.since(b).round({ largestUnit, smallestUnit, relativeTo }) + Intl.RelativeTimeFormat / Intl.DurationFormat',
  formatDistanceToNow: 'Temporal.Now.zonedDateTimeISO().since(d) + Intl.RelativeTimeFormat',
  formatRelative: 'Intl.RelativeTimeFormat',
  endOfDay: 'd.toPlainDate().toPlainDateTime({ hour: 23, minute: 59, second: 59, millisecond: 999 }) (or use startOfDay of the next day as an exclusive bound)',
  isToday: 'd.toPlainDate().equals(Temporal.Now.plainDateISO())',
  isFuture: 'Temporal.Instant.compare(d, Temporal.Now.instant()) > 0',
  isPast: 'Temporal.Instant.compare(d, Temporal.Now.instant()) < 0',
  min: 'array.sort(Temporal.X.compare)[0]',
  max: 'array.sort(Temporal.X.compare).at(-1)',
  getISOWeek: 'd.weekOfYear (number | undefined for non-ISO calendars)',
  intervalToDuration: 'end.since(start, { largestUnit: "years" })',
  eachDayOfInterval: 'loop with d = d.add({ days: 1 }) while Temporal.PlainDate.compare(d, end) <= 0',
  fromUnixTime: 'Temporal.Instant.fromEpochMilliseconds(s * 1000)',
  addBusinessDays: 'no built-in; loop with add({ days: 1 }) skipping dayOfWeek >= 6',
  startOfWeek: 'd.subtract({ days: d.dayOfWeek - 1 }) (ISO weeks start Monday; date-fns default is Sunday)',
  endOfWeek: 'd.add({ days: 7 - d.dayOfWeek })',
};
