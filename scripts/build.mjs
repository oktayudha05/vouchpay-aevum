import fs from 'node:fs';
import path from 'node:path';
import solc from 'solc';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CONTRACTS_DIR = path.join(ROOT, 'contracts');
const OUT_DIR = path.join(ROOT, 'artifacts');

fs.mkdirSync(OUT_DIR, { recursive: true });

const sources = {};
for (const file of fs.readdirSync(CONTRACTS_DIR)) {
  if (!file.endsWith('.sol')) continue;
  sources[file] = { content: fs.readFileSync(path.join(CONTRACTS_DIR, file), 'utf8') };
}

const input = {
  language: 'Solidity',
  sources,
  settings: {
    evmVersion: 'shanghai', // CRITICAL: QDay Aevum Testnet runs Shanghai EVM (no Cancun opcodes)
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    outputSelection: {
      '*': {
        '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'metadata']
      }
    }
  }
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));
if (output.errors?.length) {
  let fatal = false;
  for (const err of output.errors) {
    console[err.severity === 'error' ? 'error' : 'warn'](err.formattedMessage);
    if (err.severity === 'error') fatal = true;
  }
  if (fatal) process.exit(1);
}

let count = 0;
for (const [fileName, contracts] of Object.entries(output.contracts)) {
  for (const [contractName, artifact] of Object.entries(contracts)) {
    const outPath = path.join(OUT_DIR, `${contractName}.json`);
    fs.writeFileSync(outPath, JSON.stringify({
      contractName,
      sourceName: fileName,
      evmVersion: 'shanghai',
      abi: artifact.abi,
      bytecode: '0x' + artifact.evm.bytecode.object,
      deployedBytecode: '0x' + artifact.evm.deployedBytecode.object
    }, null, 2));
    count++;
    console.log(`Compiled ${fileName}:${contractName} (Shanghai EVM) -> artifacts/${contractName}.json`);
  }
}
console.log(`✓ Built ${count} contracts for QDay Aevum (Shanghai EVM).`);
