import fs from 'node:fs';
import path from 'node:path';

// Mirror of qday-io/aevum-starter-kit/tools/check-shanghai.mjs (MIT, PQA Labs)
// Verifies compiled creation & runtime bytecodes contain ZERO Cancun-only opcodes.
const CANCUN_ONLY = {
  0x49: 'BLOBHASH',
  0x4a: 'BLOBBASEFEE',
  0x5c: 'TLOAD',
  0x5d: 'TSTORE',
  0x5e: 'MCOPY'
};

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT_DIR = path.join(ROOT, 'artifacts');

function findCancunOpcodes(hex) {
  const code = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  if (code.length === 0) return [];
  const metaLen = code.length >= 2 ? code.readUInt16BE(code.length - 2) + 2 : 0;
  const end = metaLen < code.length ? code.length - metaLen : code.length;
  const bad = [];
  for (let i = 0; i < end; i++) {
    const op = code[i];
    if (CANCUN_ONLY[op]) bad.push(`${CANCUN_ONLY[op]}@byte:${i}`);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return bad;
}

let checked = 0;
let failed = 0;
for (const file of fs.readdirSync(OUT_DIR)) {
  if (!file.endsWith('.json')) continue;
  const art = JSON.parse(fs.readFileSync(path.join(OUT_DIR, file), 'utf8'));
  for (const [kind, hex] of [['creation', art.bytecode], ['runtime', art.deployedBytecode]]) {
    if (!hex || hex === '0x') continue;
    checked++;
    const bad = findCancunOpcodes(hex);
    if (bad.length) {
      failed++;
      console.error(`✗ ${art.contractName} (${kind}): ${bad.join(', ')}`);
    }
  }
}

if (checked === 0 || failed > 0) {
  console.error(`Shanghai EVM verification FAILED (${failed} bad blobs).`);
  process.exit(1);
}
console.log(`✓ ${checked} bytecode blobs verified 100% Shanghai-safe (0 Cancun opcodes).`);
