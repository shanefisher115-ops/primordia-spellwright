import { readFileSync } from 'node:fs';
import { verifyReceipt } from '../../../kernel-contract/core.mjs';
import assert from 'node:assert/strict';

const file = readFileSync(process.argv[2], 'utf8');
assert(file.endsWith('\n'), 'incomplete receipt');
let head = '0'.repeat(64);
let count = 0;
for (const line of file.trimEnd().split('\n')) {
  const receipt = JSON.parse(line);
  assert.equal(receipt.prevHash, head);
  assert(verifyReceipt(receipt));
  head = receipt.hash;
  ++count;
}
console.log({count, head});
