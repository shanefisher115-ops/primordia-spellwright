# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub's security
advisory flow for this repository ("Report a vulnerability" under
the Security tab), not as a public issue.

Include: what you found, how to reproduce it (a failing test or a
replayable sequence is ideal), and which proven property it breaks
(claim atomicity, audit-before-visibility, idempotency, routing
fail-closed, or other).

## What to expect

This is a solo-maintained, proof-stage kernel. Reports are read and
acknowledged on a best-effort basis, typically within a week.
Fixes land as governed mutations: a failing test first, then the
fix, then the evidence pack re-verified. Confirmed issues are
credited in the release notes unless you ask otherwise.

## Scope notes

- The Loop A kernel in `src/loop_a/` is in-memory only; it makes no
  persistence or crash-recovery claims yet. Reports that assume
  durability it never claimed are welcome as roadmap input but are
  not vulnerabilities against a stated property.
- The GPU glyph path (`shaders/`, the MCP stdio server) processes
  local input. Treat network-exposed deployments (the daemon binds
  127.0.0.1 by default) as your responsibility to isolate until a
  hardening release says otherwise.
- Production use is at the adopter's risk until the scale and
  persistence loops land. The README states what is proven and
  what is not; hold us to exactly that.
