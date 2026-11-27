import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ganache from 'ganache';
import { ethers } from 'ethers';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const loadArt = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', `${name}.json`), 'utf8'));

const RECEIVER_TYPES = {
  ReceiveWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' }
  ]
};

async function run() {
  const gProvider = ganache.provider({
    chain: { chainId: 440050, hardfork: 'shanghai' },
    wallet: { totalAccounts: 6, defaultBalance: 100 },
    logging: { quiet: true }
  });
  const provider = new ethers.BrowserProvider(gProvider, 440050, { cacheTimeout: -1 });
  const accounts = gProvider.getInitialAccounts();
  const keys = Object.values(accounts).map((a) => a.secretKey);

  const wallets = keys.map((k) => new ethers.Wallet(k, provider));
  const [deployer, merchant, payoutWallet, buyer, relayer, attacker] = wallets.map(
    (w) => new ethers.NonceManager(w)
  );
  const buyerRaw = wallets[3];

  const usdArt = loadArt('MockUSD8');
  const vpArt = loadArt('VouchPay');

  const usd = await new ethers.ContractFactory(usdArt.abi, usdArt.bytecode, deployer).deploy();
  await usd.waitForDeployment();
  const vp = await new ethers.ContractFactory(vpArt.abi, vpArt.bytecode, deployer).deploy(await usd.getAddress());
  await vp.waitForDeployment();

  const vpAddr = await vp.getAddress();
  const usdAddr = await usd.getAddress();

  // Mint 1000 tUSD8 (6 decimals) to buyer and 50 tUSD8 to attacker
  await (await usd.mint(await buyer.getAddress(), 1_000_000_000n)).wait();
  await (await usd.mint(await attacker.getAddress(), 50_000_000n)).wait();

  const results = [];
  const pass = (name) => {
    results.push(name);
    console.log(`  ✓ ${name}`);
  };

  console.log('Running VouchPay Shanghai EVM Test Suite (Chain 440050, Hardfork: shanghai)...');

  const mAddr = await merchant.getAddress();
  const pAddr = await payoutWallet.getAddress();
  const bAddr = await buyer.getAddress();
  const aAddr = await attacker.getAddress();
  const dAddr = await deployer.getAddress();

  // 1. Confirmation of Payee (CoP) Registration & Verification
  const handle = 'kestrel-labs.aevum';
  const handleHash = ethers.keccak256(ethers.toUtf8Bytes(handle));
  await (await vp.connect(merchant).registerPayee(handle, 'Kestrel Labs Pte Ltd', 'UEN-2026-9910', pAddr)).wait();

  const [matchedOk, profile] = await vp.confirmPayee(handle, mAddr);
  assert.equal(matchedOk, true);
  assert.equal(profile.payoutWallet, pAddr);
  assert.equal(profile.displayName, 'Kestrel Labs Pte Ltd');

  const [matchedBad] = await vp.confirmPayee(handle, aAddr);
  assert.equal(matchedBad, false);
  pass('1. Confirmation of Payee (CoP) directory verifies authentic merchant & rejects spoofed address');

  // 2. Duplicate handle hijacking blocked
  await assert.rejects(
    async () => {
      await (await vp.connect(attacker).registerPayee(handle, 'Fake Corp', 'FAKE', aAddr)).wait();
    },
    /HandleTaken|revert/
  );
  attacker.reset();
  pass('2. Handle hijacking rejected on-chain (HandleTaken)');

  // 3. Direct Instant Invoice — CoP mismatch & unauthorized payer blocked, exact-amount standard pay succeeds
  const inv1 = ethers.id('INV-2026-0001');
  const amt1 = 125_000_000n; // 125.000000 tUSD8
  await (await vp.connect(merchant).createInvoice(inv1, bAddr, amt1, 0, 0, 'INV-2026-0001 Q4 API License')).wait();

  // Attacker front-run blocked
  await (await usd.connect(attacker).approve(vpAddr, amt1)).wait();
  await assert.rejects(
    async () => {
      await (await vp.connect(attacker).payInvoice(inv1, handleHash)).wait();
    },
    /UnauthorizedPayer|revert/
  );
  attacker.reset();

  // Wrong Confirmation-of-Payee hash blocked
  const wrongHash = ethers.keccak256(ethers.toUtf8Bytes('wrong-vendor.aevum'));
  await (await usd.connect(buyer).approve(vpAddr, amt1)).wait();
  await assert.rejects(
    async () => {
      await (await vp.connect(buyer).payInvoice(inv1, wrongHash)).wait();
    },
    /ConfirmationOfPayeeMismatch|revert/
  );
  buyer.reset();

  // Valid exact-amount standard payment settles directly to payoutWallet
  await (await vp.connect(buyer).payInvoice(inv1, handleHash)).wait();
  assert.equal(await usd.balanceOf(pAddr), amt1);
  assert.equal((await vp.invoiceOf(inv1)).status, 4n); // Settled
  pass('3. Standard exact-amount payInvoice enforces CoP match, blocks payer front-run, settles to payoutWallet');

  // 4. Gasless 1-Signature EIP-3009 ReceiveWithAuthorization payment (relayer pays gas, buyer pays 0 tQDAY)
  const inv2 = ethers.id('INV-2026-0002');
  const amt2 = 250_000_000n; // 250.000000 tUSD8
  await (await vp.connect(merchant).createInvoice(inv2, ethers.ZeroAddress, amt2, 0, 0, 'INV-2026-0002 Gasless Checkout')).wait();

  const nonce2 = await vp.authorizationNonce(inv2, bAddr);
  const nowSec = (await provider.getBlock('latest')).timestamp;
  const domain = { name: 'tUSD8', version: '2', chainId: 440050n, verifyingContract: usdAddr };
  const authMsg = {
    from: bAddr,
    to: vpAddr,
    value: amt2,
    validAfter: 0n,
    validBefore: BigInt(nowSec + 600),
    nonce: nonce2
  };
  const sig2 = ethers.Signature.from(await buyerRaw.signTypedData(domain, RECEIVER_TYPES, authMsg));

  await (await vp.connect(relayer).payInvoiceWithAuthorization(
    inv2, handleHash, bAddr, authMsg.validAfter, authMsg.validBefore, sig2.v, sig2.r, sig2.s
  )).wait();
  assert.equal(await usd.balanceOf(pAddr), amt1 + amt2);
  assert.equal((await vp.invoiceOf(inv2)).status, 4n); // Settled
  pass('4. Gasless EIP-3009 payInvoiceWithAuthorization settles 250 tUSD8 via third-party relayer');

  // 5. EIP-3009 signature replay on a second invoice rejected
  await assert.rejects(
    async () => {
      await (await vp.connect(relayer).payInvoiceWithAuthorization(
        inv2, handleHash, bAddr, authMsg.validAfter, authMsg.validBefore, sig2.v, sig2.r, sig2.s
      )).wait();
    },
    /InvoiceNotOpen|revert/
  );
  relayer.reset();
  pass('5. EIP-3009 signature replay strictly rejected');

  // 6. Milestone Escrow + Buyer Dispute + Merchant Refund
  const inv3 = ethers.id('INV-2026-0003');
  const amt3 = 100_000_000n; // 100 tUSD8, 3600s escrow delay
  await (await vp.connect(merchant).createInvoice(inv3, bAddr, amt3, 0, 3600, 'INV-2026-0003 Milestone Escrow')).wait();
  await (await usd.connect(buyer).approve(vpAddr, amt3)).wait();
  await (await vp.connect(buyer).payInvoice(inv3, handleHash)).wait();
  assert.equal(await vp.escrowedTotal(), amt3);

  // Premature third-party release blocked
  await assert.rejects(
    async () => {
      await (await vp.connect(merchant).releaseEscrow(inv3)).wait();
    },
    /EscrowNotMatured|revert/
  );
  merchant.reset();

  // Buyer disputes -> locks escrow -> merchant refunds buyer cleanly
  await (await vp.connect(buyer).disputeEscrow(inv3, 'Deliverable hash mismatch')).wait();
  assert.equal((await vp.invoiceOf(inv3)).status, 3n); // Disputed

  const buyerBeforeRefund = await usd.balanceOf(bAddr);
  await (await vp.connect(merchant).refundEscrow(inv3)).wait();
  assert.equal(await usd.balanceOf(bAddr), buyerBeforeRefund + amt3);
  assert.equal(await vp.escrowedTotal(), 0n);
  assert.equal((await vp.invoiceOf(inv3)).status, 5n); // Refunded
  pass('6. Milestone escrow locks funds, blocks early release, supports buyer dispute & exact merchant refund');

  // 7. Milestone Escrow Auto-Release after maturity + Zero-Stuck-Token Surplus Rescue
  const inv4 = ethers.id('INV-2026-0004');
  const amt4 = 75_000_000n;
  await (await vp.connect(merchant).createInvoice(inv4, bAddr, amt4, 0, 120, 'INV-2026-0004 Auto-Release')).wait();
  await (await usd.connect(buyer).approve(vpAddr, amt4)).wait();
  await (await vp.connect(buyer).payInvoice(inv4, handleHash)).wait();

  // Stray transfer directly to VouchPay contract (simulating accidental transfer)
  const stray = 12_345_678n;
  await (await usd.connect(attacker).transfer(vpAddr, stray)).wait();
  // Owner rescues ONLY surplus (12.345678 tUSD8), active escrow (75 tUSD8) remains untouched!
  await (await vp.connect(deployer).rescueSurplus(dAddr)).wait();
  assert.equal(await usd.balanceOf(dAddr), stray);
  assert.equal(await usd.balanceOf(vpAddr), amt4);

  // Advance EVM time past 120s and let relayer trigger permissionless auto-release
  await gProvider.request({ method: 'evm_increaseTime', params: [125] });
  await gProvider.request({ method: 'evm_mine', params: [] });
  await (await vp.connect(relayer).releaseEscrow(inv4)).wait();
  assert.equal(await usd.balanceOf(pAddr), amt1 + amt2 + amt4);
  assert.equal(await vp.escrowedTotal(), 0n);
  assert.equal(await vp.totalSettledVolume(), amt1 + amt2 + amt4);
  assert.equal(await vp.totalSettledCount(), 3n);
  pass('7. Surplus rescue isolates stray tokens from active escrows & permissionless auto-release settles after timelock');

  await gProvider.disconnect();
  console.log(`\nALL ${results.length}/${results.length} SHANGHAI EVM TESTS PASSED (Total Settled Volume: ${(Number(amt1 + amt2 + amt4) / 1e6).toFixed(2)} tUSD8).`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
