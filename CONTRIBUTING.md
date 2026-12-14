# Contributing to mend

mend is maintained by one person. Small, focused contributions are welcome.

## Before you start
- Read `SPEC.md` first. It is the contract: behavior changes must update the spec in the same pull request.
- Open an issue before large changes so we can agree on the approach.

## Development
- Node 22, standard library only. Nothing to install.
- Run the tool: `node main.ts [--format=unified|search-replace|v4a|json|auto] [--check] [--strict] [PATCH]`
- Run the public practice checks: `node check.ts <practice.json>`

## Pull requests
- One change per PR. Say which edit format and which matching tier it touches.
- Include a failing patch as a test case for every bug fix.
- Malformed patches must fail cleanly: report the error, write nothing.
