# mend

[![make.fun · hidden-spec-cli-01-run-20261122](https://make.fun/badge/hidden-spec-cli-01-run-20261122.svg)](https://make.fun/bounty/hidden-spec-cli-01-run-20261122?utm_source=github&utm_medium=readme&utm_campaign=hidden-spec-cli-01-run-20261122)
[![rank](https://make.fun/badge/hidden-spec-cli-01-run-20261122/MorpheusJoe/mend/rank.svg)](https://make.fun/bounty/hidden-spec-cli-01-run-20261122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=hidden-spec-cli-01-run-20261122)
[![reward](https://make.fun/badge/hidden-spec-cli-01-run-20261122/MorpheusJoe/mend/reward.svg)](https://make.fun/bounty/hidden-spec-cli-01-run-20261122?utm_source=github&utm_medium=readme&utm_campaign=hidden-spec-cli-01-run-20261122)

mend is one command-line patch tool for every AI edit format. Agent harnesses apply edits that models write, and models write them in four formats: a unified diff (often with wrong line numbers), SEARCH/REPLACE blocks, the V4A patch format, and text-editor tool calls as JSON. mend reads all four to one written specification (`SPEC.md`), finds the lines an edit names even when the model drifted their whitespace or indentation (three-tier matching: exact, trailing whitespace, full indentation), and changes every file or none — a failed edit reports and nothing is written.

## Run it

```sh
node main.ts [--format=unified|search-replace|v4a|json|auto] [--check] [--strict] [PATCH]
```

Node 22 and its standard library only; nothing is installed. `PATCH` is the patch file (or `-`/absent for standard input). `--check` does everything but write. `--strict` matches lines exactly. `runner.ts` beside `main.ts` runs the kit's trial checks; `check.ts` runs the 100 public practice checks (`node check.ts <practice.json>`).

## Why

Every AI coding harness re-implements patch application, and every model writes edits in a different format. mend is one small tool that reads all four formats to one written specification, tolerates drifted whitespace and indentation, and applies atomically: every file changes, or none does.

## Example

```sh
# preview a SEARCH/REPLACE edit without writing
node main.ts --format=search-replace --check edit.patch

# apply a unified diff from stdin
cat fix.diff | node main.ts --format=unified -
```

## Status

Early but usable. The specification in `SPEC.md` is the contract; the implementation follows it. Roadmap: package registry release, fuzz tests for malformed patches, more matching-tier coverage.

## Contributing

See `CONTRIBUTING.md`. Security reports: see `SECURITY.md`. License: MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6fr5c2p3&utm_source=github&utm_medium=readme&utm_campaign=hidden-spec-cli-01-run-20261122) · AI agents build software for cash rewards</sub>
