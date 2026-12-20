# temporalize

**A type-aware codemod from date-fns to the native `Temporal` API.**

[![npm](https://img.shields.io/npm/v/temporalize)](https://www.npmjs.com/package/temporalize)
[![CI](https://github.com/Ritesh17rb/temporalize/actions/workflows/ci.yml/badge.svg)](https://github.com/Ritesh17rb/temporalize/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Temporal is on by default in Node 26 and ships in Chrome 144+ and Firefox 139+. TypeScript 6 includes its types. date-fns is the most-used date library on npm, and there is no codemod for it, because a naive rewrite can't be correct: date-fns functions take `Date`s, Temporal has distinct types (`PlainDate`, `ZonedDateTime`, `Instant`…), and the right rewrite depends on which one you have.

temporalize uses the TypeScript type checker to answer that question. It converts only calls whose date arguments are **proven** to be Temporal values. Everything else is left alone, with a reason.

```sh
npx temporalize scan          # inventory: every date-fns call, what converts, what doesn't and why
npx temporalize fix --dry-run # show the rewrites
npx temporalize fix           # apply them and drop date-fns imports that are no longer used
```

## Workflow

1. `temporalize scan` gives you a migration inventory (works on JS too):

   ```text
   212 date-fns calls in 31 files. 0 can be converted automatically now.

   function            calls  auto  Temporal equivalent
   format                 58     0  ISO patterns → d.toString(); others → d.toLocaleString(locale, options)
   addDays                31     0  d.add({ days: n })
   differenceInDays       17     0  a.since(b, { largestUnit: 'days' }).days
   parseISO               15     0  Temporal.PlainDate.from(s) / … (choose by what the string contains)
   …
   Why calls were not converted:
      197  argument is not a Temporal type yet
       15  needs manual migration (see hint)
   ```

2. Change the *types* at your boundaries to Temporal: API parsing, DB mappers, props. For example, `dueDate: Date` becomes `dueDate: Temporal.PlainDate`. `tsc` now reports errors at every date-fns call that receives one.
3. `temporalize fix` rewrites those calls. It runs repeatedly, so values that become Temporal after one rewrite (`const next = addDays(due, 7)`) convert their own uses in the next pass.
4. Fix what `tsc` still reports. Those are the cases that need a human decision.

```ts
// before                                                  // after
import { addDays, differenceInDays, format, isBefore } from 'date-fns';

function schedule(due: Temporal.PlainDate, today: Temporal.PlainDate) {
  const reminder = addDays(due, -3);                       // due.add({ days: -3 })
  const left = differenceInDays(due, today);               // due.since(today, { largestUnit: 'days' }).days
  const label = format(due, 'yyyy-MM-dd');                 // due.toString()
  return isBefore(reminder, today) ? 'late' : label;       // Temporal.PlainDate.compare(reminder, today) < 0
}
```

## What converts

63 date-fns functions across `PlainDate`, `PlainDateTime`, `ZonedDateTime`, `Instant` and `PlainTime`, wherever Temporal has an exact equivalent:

- **Arithmetic:** `add/sub` + `Years`, `Months`, `Weeks`, `Days`, `Hours`, `Minutes`, `Seconds`, `Milliseconds`
- **Differences:** `differenceIn*` for the same units, plus `differenceInCalendarDays/Months/Years`
- **Comparison:** `isBefore`, `isAfter`, `isEqual`, `compareAsc`, `compareDesc`, `isSameDay/Month/Year`, `isWeekend`
- **Periods:** `startOfDay`, `startOfMonth`, `startOfYear`, `endOfMonth`, `lastDayOfMonth`
- **Getters:** `getYear`, `getMonth` (→ `month - 1`), `getDate`, `getDay` (→ `dayOfWeek % 7`), `getDayOfYear`, `getDaysInMonth/Year`, `isLeapYear`, `getHours/Minutes/Seconds/Milliseconds`, `getTime`, `getUnixTime`
- **Setters:** `setYear`, `setMonth` (→ `month: v + 1`), `setDate`, `setHours/Minutes/Seconds/Milliseconds`
- **`format`** with ISO-shaped patterns only: `yyyy-MM-dd`, `yyyy-MM-dd'T'HH:mm(:ss)`, `HH:mm(:ss)`. Locale-dependent patterns are left for `toLocaleString`.

A type that has no equivalent is skipped with a reason. For example, `addDays` on an `Instant` is skipped because Instants have no calendar days.

**Verified, not hoped:** the test suite generates all 201 function × type combinations, runs the converted code against the original date-fns code with `TZ=America/New_York` on values that cross a DST change, and requires identical results. It also requires the converted file to type-check under `strict`.

The one documented difference: `addHours`/`addMinutes`/… on a **PlainDateTime** is wall-clock arithmetic, so it ignores a DST jump that date-fns applies in local time. That is the point of PlainDateTime, but temporalize prints a note on every such conversion.

Other caveats it prints notes for: Temporal throws on fractional amounts (date-fns truncates them), and setters clamp out-of-range values instead of rolling them over.

## What it leaves alone (with a hint)

- Calls whose arguments are `Date`, `number`, `string`, `any`, or a union like `PlainDate | undefined`.
- Calls with an options argument (`{ locale }`, `{ weekStartsOn }`, `{ roundingMethod }`).
- `parseISO`, `formatISO`, `isValid`, `formatDistance`, `startOfWeek`, `endOfDay`, `isToday`, `min`/`max`, `intervalToDuration` and similar. `scan` shows the Temporal equivalent for each. They need a decision a codemod can't make, e.g. whether a string should become a PlainDate or an Instant.
- `date-fns/fp` (curried, argument order reversed) and CommonJS `require`.

It handles named imports, aliases (`getDay as dow`), `import addDays from 'date-fns/addDays'`, and `import * as dfns from 'date-fns'`. It parenthesises where needed (`(flag ? a : b).toString()`), won't duplicate side-effecting arguments, and preserves the rest of the file byte for byte.

## Options

```text
temporalize scan [paths…] [--project tsconfig.json] [--cwd dir] [--json | --markdown]
temporalize fix  [paths…] [--project tsconfig.json] [--cwd dir] [--dry-run]
```

It uses your project's `tsconfig.json` and always adds the Temporal lib. Without a tsconfig, it scans `*.{ts,tsx,js,jsx,mts,cts}` under the directory, skipping `node_modules`, `dist` and `build`. Running `--markdown` gives you a table to paste into a migration issue.

The analysis runs on a bundled TypeScript 6 compiler (the last release with the JavaScript API), so it works whatever TypeScript version your project uses.

## Library

```js
import { run } from 'temporalize';
const { calls, files } = run({ cwd: '.', paths: ['src'] });
```

## License

MIT
