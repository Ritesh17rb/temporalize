# Changelog

## 0.1.0

- `scan` (text, JSON, Markdown) and `fix` (with `--dry-run`).
- 63 date-fns functions mapped across PlainDate, PlainDateTime, ZonedDateTime, Instant and PlainTime; only calls with proven Temporal arguments are rewritten.
- Multi-pass rewriting, unused-import removal, notes for semantic caveats.
- Equivalence suite: 201 function x type cases checked against date-fns at runtime.
