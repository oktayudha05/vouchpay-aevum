# VouchPay — Confirmation-of-Payee & EIP-3009 Gasless Invoice Escrow on QDay Aevum

<p align="center">
  <img src="logo.jpg" alt="VouchPay Logo" width="128" />
</p>

> **Stop settling B2B stablecoin invoices into blind `0x` hex strings where one spoofed address or 1-wei front-run breaks the entire checkout.**
> **VouchPay** upgrades raw `tUSD8` transfers on **QDay Aevum (Chain `44005`)** with an on-chain **Confirmation-of-Payee (CoP) Directory**, **payer-scoped exact-amount EIP-3009 gasless settlement** (`0 tQDAY` required from buyers), **time-locked milestone escrow with dispute & refund controls**, and **zero-stuck-token surplus isolation** — compiled cleanly for **Shanghai EVM (`0` Cancun opcodes across 4 verified bytecode blobs)** with **7/7 end-to-end tests passing (`450.00 tUSD8` settled, `100.00 tUSD8` disputed & refunded cleanly, `12.345678 tUSD8` stray transfer rescued without touching active escrow)**.

Built for **Aevum Builder Challenge #1** (*Tracks: Confirmation of Payee · Invoice Payments · Safety, Trust & Controls*).

- **Live Interactive Web App (Direct QDay Aevum `44005` RPC):** https://oktayudha05.github.io/vouchpay-aevum/
- **Demo Walkthrough Video (`.mp4`):** https://raw.githubusercontent.com/oktayudha05/vouchpay-aevum/main/vouchpay-demo.mp4
- **Smart Contract Source:** [`contracts/VouchPay.sol`](./contracts/VouchPay.sol)
- **Shanghai EVM Opcode Gatekeeper:** [`scripts/check-shanghai.mjs`](./scripts/check-shanghai.mjs)
- **Full E2E Test Suite (`shanghai` hardfork):** [`scripts/test.mjs`](./scripts/test.mjs)
- **QDay Aevum Deploy Script (Legacy Type-0 TX):** [`scripts/deploy.mjs`](./scripts/deploy.mjs)

![VouchPay Live on QDay Aevum 44005](preview-aevum.png)

---

## Why VouchPay? Fixing Every Production Vulnerability of Bare Stablecoin Checkouts

A minimal stablecoin checkout leaves four well-documented production hazards wide open:
1. **Address Poisoning / Wrong Payee:** Buyers copy-paste raw `0x` addresses with no on-chain identity check.
2. **`1-wei` Front-Running:** Anyone can call `pay(orderId, 1)` ahead of the real buyer and lock out the invoice with `AlreadyPaid`.
3. **Zero Delivery Protection:** Instant irreversible pushes leave buyers exposed when B2B deliverables fail.
4. **Permanently Stuck Stray Tokens:** Direct ERC-20 transfers sent to the contract by mistake are trapped forever.

| Security / UX Dimension | Bare Stablecoin Checkout | **VouchPay (QDay Aevum)** |
| :--- | :--- | :--- |
| **Confirmation of Payee (CoP)** | None (raw `0x` hex) | Mandatory on-chain `confirmedPayeeHandleHash` check (`ConfirmationOfPayeeMismatch` revert) |
| **Front-Run / Underpayment** | Vulnerable (`pay(id, 1)`) | Exact `amount` + optional `expectedPayer` enforced on-chain before any token moves |
| **Gasless Buyer UX (`tUSD8`)** | Static order nonce | Domain-separated EIP-3009 nonce: `keccak256(contract, chainId, invoiceId, payer, exactAmount)` |
| **Milestone Protection** | Push-only (irreversible) | Configurable `escrowDelaySeconds` + buyer `disputeEscrow` freeze + merchant `refundEscrow` + permissionless post-maturity `releaseEscrow` |
| **Stray Token Recovery** | Stuck forever | Tracks `escrowedTotal` strictly; `rescueSurplus()` recovers accidental transfers without touching 1 unit of active escrow |
| **QDay Aevum Compatibility** | Risk of Cancun `invalid opcode` | Compiled with `evmVersion: "shanghai"`, verified `0` Cancun opcodes, legacy Type-0 deploy tx, `<= 1,000`-block chunked log reader |

---

## System Architecture

```text
  Merchant (e.g. "kestrel-labs.aevum")
    │
    ├─ 1. registerPayee(handle, displayName, businessId, payoutWallet)
    └─ 2. createInvoice(invoiceId, expectedPayer, exactAmount, dueAt, escrowDelay, memo)
                                     │
                                     ▼
                      ┌─────────────────────────────┐
                      │   VouchPay.sol (Shanghai)   │
                      │   QDay Aevum · Chain 44005  │
                      │   Token: tUSD8 (6 decimals) │
                      └──────────────┬──────────────┘
                                     │
           ┌─────────────────────────┴──────────────────────────┐
           ▼                                                    ▼
  Standard Flow (approve + pay)               Gasless EIP-3009 Flow (0 tQDAY buyer)
  buyer -> payInvoice(id, handleHash)         buyer signs ReceiveWithAuthorization off-chain
                                              relayer -> payInvoiceWithAuthorization(...)
           │                                                    │
           └─────────────────────────┬──────────────────────────┘
                                     ▼
                 CoP HandleHash Match + Exact Amount + Payer Guard
                                     │
                 ┌───────────────────┴───────────────────┐
                 ▼ (escrowDelay == 0)                    ▼ (escrowDelay > 0)
        Instant Settlement                       Milestone Escrow (escrowedTotal += amt)
        tUSD8 -> merchant payoutWallet            ├─ Buyer happy / delay elapsed -> releaseEscrow()
                                                  ├─ Delivery issue -> disputeEscrow() -> Disputed
                                                  └─ Merchant refund -> refundEscrow() -> buyer
```

---

## Verified Test & Shanghai Bytecode Results

Running `npm test` compiles all contracts strictly for **Shanghai EVM**, scans every creation and runtime bytecode blob for banned Cancun opcodes (`BLOBHASH`, `BLOBBASEFEE`, `TLOAD`, `TSTORE`, `MCOPY`), and executes 7 end-to-end integration tests against a local Shanghai hardfork running `MockUSD8` (`name: "tUSD8"`, `version: "2"`, 6 decimals, EIP-3009 `receiveWithAuthorization`):

1. **CoP Directory Verification:** Verifies registered merchant handle/payout wallet and rejects spoofed addresses.
2. **Anti-Hijack Guard:** Reverts duplicate handle registration (`HandleTaken`).
3. **Standard Exact-Amount Settlement (`125.00 tUSD8`):** Blocks unauthorized payer front-running (`UnauthorizedPayer`) and wrong handle hash (`ConfirmationOfPayeeMismatch`), then settles directly to `payoutWallet`.
4. **Gasless EIP-3009 Settlement (`250.00 tUSD8`):** Buyer signs off-chain with `0 tQDAY` gas; third-party relayer settles via `payInvoiceWithAuthorization`.
5. **Replay Attack Rejection:** Re-submitting a used EIP-3009 signature reverts cleanly.
6. **Milestone Escrow + Dispute + Refund (`100.00 tUSD8`):** Locks funds in `escrowedTotal`, blocks premature release (`EscrowNotMatured`), freezes on buyer `disputeEscrow`, and returns exact `100.00 tUSD8` on merchant `refundEscrow`.
7. **Surplus Rescue + Permissionless Auto-Release (`75.00 tUSD8` + `12.345678 tUSD8` stray):** Rescues exact `12.345678 tUSD8` accidental transfer while leaving `75.00 tUSD8` active escrow untouched, then settles via permissionless `releaseEscrow` after timelock expiry.

---

## QDay Aevum Testnet Configuration

| Parameter | Official Value |
| :--- | :--- |
| **Network** | QDay Aevum Testnet |
| **Chain ID** | `44005` (`0xabe5`) |
| **RPC URL** | `https://rpc-test.qday.info` |
| **Explorer** | https://explorer-test.qday.info |
| **Official `tUSD8` Contract** | `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals, EIP-3009 v2) |
| **EVM Target** | `shanghai` (legacy Type-0 transactions, `<= 1,000`-block log queries) |

---

## Quick Start

```bash
npm install
npm test        # Compile (Shanghai EVM) + verify 0 Cancun opcodes + run 7/7 E2E tests

# Deploy to QDay Aevum Testnet (44005) using a funded test wallet (faucet.qday.info / Discord /faucet)
DEPLOYER_PRIVATE_KEY=0x... npm run deploy
```

---

## Attribution & License

MIT License (see [`LICENSE`](./LICENSE)). Network parameters, EIP-3009 `tUSD8` domain conventions, and the Shanghai opcode check pattern are based on [`qday-io/aevum-starter-kit`](https://github.com/qday-io/aevum-starter-kit) (MIT, © 2026 PQA Labs).
