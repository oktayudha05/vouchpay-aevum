import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';

// QDay Aevum Testnet Official Parameters (https://qday.io/official-links)
const AEVUM_RPC = process.env.AEVUM_RPC || 'https://rpc-test.qday.info';
const AEVUM_CHAIN_ID = 44005;
const TUSD8_ADDRESS = '0x456569838f1d43009A91ebA4263147Afd7233483';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

async function main() {
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) {
    console.error('Missing DEPLOYER_PRIVATE_KEY env var. Fund a test wallet via https://faucet.qday.info or QDay Discord `/faucet <addr>`.');
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(AEVUM_RPC, AEVUM_CHAIN_ID);
  const wallet = new ethers.Wallet(pk, provider);
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== AEVUM_CHAIN_ID) {
    throw new Error(`Expected Aevum chainId ${AEVUM_CHAIN_ID}, got ${net.chainId}`);
  }

  const bal = await provider.getBalance(wallet.address);
  console.log(`Deployer: ${wallet.address} | tQDAY balance: ${ethers.formatEther(bal)}`);
  if (bal === 0n) {
    throw new Error('Zero tQDAY balance. Claim test gas from https://faucet.qday.info or QDay Discord `/faucet`.');
  }

  const vpArt = JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', 'VouchPay.json'), 'utf8'));
  const factory = new ethers.ContractFactory(vpArt.abi, vpArt.bytecode, wallet);

  // QDay Aevum uses legacy (type 0) transactions
  const gasPrice = (await provider.getFeeData()).gasPrice ?? ethers.parseUnits('1', 'gwei');
  const vp = await factory.deploy(TUSD8_ADDRESS, { type: 0, gasPrice });
  const deployTx = vp.deploymentTransaction();
  await vp.waitForDeployment();
  const vpAddr = await vp.getAddress();
  const receipt = await provider.getTransactionReceipt(deployTx.hash);

  console.log(`Deployed VouchPay on QDay Aevum (44005): ${vpAddr}`);
  console.log(`Deploy TX: https://explorer-test.qday.info/tx/${deployTx.hash} (Block ${receipt.blockNumber})`);

  // Register demo CoP profile + create sample invoice on-chain
  const regTx = await vp.registerPayee(
    'vouchpay-demo.aevum',
    'VouchPay Demo Merchant',
    'AEVUM-REG-001',
    wallet.address,
    { type: 0, gasPrice }
  );
  await regTx.wait();
  console.log(`Registered CoP Payee TX: https://explorer-test.qday.info/tx/${regTx.hash}`);

  const out = {
    network: 'QDay Aevum Testnet',
    chainId: AEVUM_CHAIN_ID,
    rpc: AEVUM_RPC,
    tUSD8: TUSD8_ADDRESS,
    vouchPay: vpAddr,
    deployBlock: receipt.blockNumber,
    deployTx: deployTx.hash,
    registerPayeeTx: regTx.hash,
    deployer: wallet.address,
    deployedAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(ROOT, 'deployment.json'), JSON.stringify(out, null, 2));
  console.log('Saved deployment.json');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
