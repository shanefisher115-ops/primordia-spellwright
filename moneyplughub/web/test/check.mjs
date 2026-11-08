// Minimal assertion helper shared by the test files. No test framework needed.
let pass = 0, fail = 0;
const verbose = process.env.VERBOSE === "1";

export function check(name, cond, detail = "") {
  if (cond) pass++; else fail++;
  if (!cond || verbose) console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`);
}

export function done(suite) {
  console.log(`${suite}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
