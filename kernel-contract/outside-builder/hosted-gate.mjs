// Hosted registry gate. PENDING tenant secret.
// This script never reads, asks for, or stores a secret. Shane enters the
// tenant secret in the dashboard only, then the verify sequence runs:
//   publish 201, fetch 200, cross-tenant 404, republish 409,
//   rival publish 403, deprecate 200.
// Until then this gate reports PENDING and exits 2. It is not a pass.
console.log("hosted-registry-gate=PENDING tenant secret not entered");
console.log("expected-sequence=201,200,404,409,403,200");
console.log("secret-entry=dashboard-only, never chat, never this script");
process.exit(2);
