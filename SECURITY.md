# Security Policy

mend applies patches to files on disk, so patch parsing is the security surface.

## Reporting a vulnerability
Please do not open a public issue for security problems. Email the maintainer at lovettvb@gmail.com with a minimal patch that reproduces the issue.

## Scope
- Path traversal: a patch must never write outside the working tree it was invoked in.
- Atomicity: if any edit in a patch fails, no file is written.
- Malformed input must produce an error, never a partial write or a crash that leaves files modified.
