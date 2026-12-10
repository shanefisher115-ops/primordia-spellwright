# Grimoire tools

A grimoire tool is a deterministic function a realm can execute
under governance: same input, byte-identical output, no model calls
inside. Tools are how governed work gets done; spells are how it
gets proposed, claimed, and landed.

## The contract

- **Deterministic.** The tool's report depends only on its input.
  Canonical JSON (sorted keys, compact separators) plus SHA-256
  makes the output hash reproducible anywhere.
- **Self-describing.** Each tool declares its name, input schema,
  and the checks it runs. `mcp.manufactor.validate` runs V1–V6:
  schema and identity, material specified, thickness consistent,
  every dimension toleranced, holes inside stock bounds, spans
  matching stated values.
- **Fail-closed.** Bad input produces findings, never a shrug. A
  validator that passes everything is a bug the test suite is
  built to catch (`validator_rejects_bad_inputs`).
- **Hashable core.** The report's core — findings, input hash,
  identity, verdict — excludes stamps and timestamps, so two
  realms executing the same input produce the same hash. Identity
  and audit sequence live in the envelope around the core.

## The worked example

`mcp.manufactor.validate` (`src/loop_a/validate.rs`) validates a
manufacturing job spec: required fields present, material grade
specified, thickness positive and consistent, every dimension
carrying a tolerance, hole geometry inside the stock. It returns
`{ jobId, findings[], verdict }` where PASS means findings is
empty. Loop A proves the governed path lands exactly the direct
run's hash: governance changes who may land and what is recorded,
never what the tool computes.

The tool interface and this example are open. Production rule
corpora behind a tool — for example a manufacturer's full drawing
rulebook — can stay proprietary to their owners; the kernel
governs execution and landing, not the contents of your rulebook.

## Adding a tool

1. Implement the checks as pure functions over the parsed input.
2. Emit findings with stable codes; a finding names the check, the
   evidence, and the values involved.
3. Canonicalize and hash the core report.
4. Write the negative tests first: inputs your tool must reject.
5. Wire it behind a spell, run the Loop A checks against your
   tool, and open a PR with the evidence.

Tools that call models belong in the proposer layer, not inside
validation. Models advise; tools decide.
