// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IERC3009
/// @notice Minimal EIP-3009 interface matching QDay Aevum's tUSD8 (0x456569838f1d43009A91ebA4263147Afd7233483).
interface IERC3009 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title VouchPay
/// @notice Confirmation-of-Payee (CoP) directory + exact-amount, payer-scoped, EIP-3009 gasless
///         invoice settlement and milestone escrow built for tUSD8 on QDay Aevum (Shanghai EVM).
/// @dev Solves all three documented production gaps of a bare checkout:
///      1. Confirmation of Payee: payers verify payeeHandleHash + payeeAddress on-chain before funds move.
///      2. Front-run & amount-spoof immunity: every invoice binds exact amount, merchant, optional payer,
///         and domain-separated EIP-3009 authorization nonce (chainId + contract + invoiceId + payer + amount).
///      3. Zero-stuck-token accounting + bounded escrow: escrowedTotal isolates buyer escrow funds from
///         stray direct transfers so surplus tokens can be rescued without ever touching active escrows.
contract VouchPay {
    enum InvoiceStatus {
        None,
        Open,
        Escrowed,
        Disputed,
        Settled,
        Refunded,
        Cancelled
    }

    struct PayeeProfile {
        address payoutWallet;
        bytes32 handleHash;
        string displayName;
        string businessId;
        uint64 registeredAt;
        bool active;
    }

    struct Invoice {
        address merchant;
        address expectedPayer; // address(0) allows any payer; non-zero binds a specific payer
        address actualPayer;
        bytes32 payeeHandleHash;
        uint256 amount;
        uint64 dueAt;
        uint64 autoReleaseAt; // 0 = direct instant settlement; >0 = escrow release timestamp after payment
        uint32 escrowDelaySeconds;
        InvoiceStatus status;
        string memo;
    }

    IERC3009 public immutable token;
    address public immutable owner;

    /// @notice Total tUSD8 currently locked in active Escrowed/Disputed invoices.
    uint256 public escrowedTotal;

    /// @notice Running statistics for transparent on-chain telemetry.
    uint256 public totalInvoicesCreated;
    uint256 public totalSettledVolume;
    uint256 public totalSettledCount;

    uint256 private _locked = 1;

    mapping(address => PayeeProfile) private _payees;
    mapping(bytes32 => address) public handleOwner;
    mapping(bytes32 => Invoice) private _invoices;

    event PayeeRegistered(
        address indexed merchant,
        bytes32 indexed handleHash,
        address indexed payoutWallet,
        string displayName,
        string businessId
    );
    event PayeeStatusUpdated(address indexed merchant, bool active);
    event InvoiceCreated(
        bytes32 indexed invoiceId,
        address indexed merchant,
        bytes32 indexed payeeHandleHash,
        address expectedPayer,
        uint256 amount,
        uint64 dueAt,
        uint32 escrowDelaySeconds,
        string memo
    );
    event InvoicePaid(
        bytes32 indexed invoiceId,
        address indexed payer,
        address indexed merchant,
        uint256 amount,
        bool gasless,
        bool escrowed,
        uint64 autoReleaseAt
    );
    event InvoiceSettled(bytes32 indexed invoiceId, address indexed recipient, uint256 amount, address triggeredBy);
    event InvoiceDisputed(bytes32 indexed invoiceId, address indexed payer, string reason);
    event InvoiceRefunded(bytes32 indexed invoiceId, address indexed payer, uint256 amount, address triggeredBy);
    event InvoiceCancelled(bytes32 indexed invoiceId, address indexed merchant);
    event SurplusRescued(address indexed to, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error OnlyOwner();
    error OnlyMerchant();
    error OnlyPayer();
    error PayeeNotActive();
    error HandleTaken();
    error EmptyField();
    error InvoiceAlreadyExists(bytes32 invoiceId);
    error InvoiceNotOpen(bytes32 invoiceId);
    error InvoiceExpired(bytes32 invoiceId);
    error ConfirmationOfPayeeMismatch(bytes32 expected, bytes32 provided);
    error UnauthorizedPayer(address expected, address actual);
    error InvalidStatus(InvoiceStatus current);
    error EscrowNotMatured(uint64 autoReleaseAt, uint256 nowTs);
    error TokenTransferFailed();
    error NothingToRescue();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(IERC3009 token_) {
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
        owner = msg.sender;
    }

    // -------------------------------------------------------------------------
    // 1. Confirmation of Payee (CoP) Directory
    // -------------------------------------------------------------------------

    /// @notice Register or update caller's verified payee profile (e.g. "acme-corp.aevum").
    function registerPayee(
        string calldata handle,
        string calldata displayName,
        string calldata businessId,
        address payoutWallet
    ) external returns (bytes32 handleHash) {
        if (payoutWallet == address(0)) revert ZeroAddress();
        if (bytes(handle).length == 0 || bytes(displayName).length == 0) revert EmptyField();

        handleHash = keccak256(bytes(handle));
        address existing = handleOwner[handleHash];
        if (existing != address(0) && existing != msg.sender) revert HandleTaken();

        // Release old handle if merchant is renaming
        bytes32 prevHash = _payees[msg.sender].handleHash;
        if (prevHash != bytes32(0) && prevHash != handleHash) {
            delete handleOwner[prevHash];
        }

        handleOwner[handleHash] = msg.sender;
        _payees[msg.sender] = PayeeProfile({
            payoutWallet: payoutWallet,
            handleHash: handleHash,
            displayName: displayName,
            businessId: businessId,
            registeredAt: uint64(block.timestamp),
            active: true
        });

        emit PayeeRegistered(msg.sender, handleHash, payoutWallet, displayName, businessId);
    }

    function setPayeeActive(bool active) external {
        if (_payees[msg.sender].payoutWallet == address(0)) revert PayeeNotActive();
        _payees[msg.sender].active = active;
        emit PayeeStatusUpdated(msg.sender, active);
    }

    /// @notice Verify a payee handle against a claimed wallet before paying.
    function confirmPayee(string calldata handle, address claimedMerchant)
        external
        view
        returns (bool matched, PayeeProfile memory profile)
    {
        bytes32 h = keccak256(bytes(handle));
        address merchant = handleOwner[h];
        if (merchant == address(0)) return (false, profile);
        profile = _payees[merchant];
        matched = profile.active && (merchant == claimedMerchant || profile.payoutWallet == claimedMerchant);
    }

    function payeeOf(address merchant) external view returns (PayeeProfile memory) {
        return _payees[merchant];
    }

    // -------------------------------------------------------------------------
    // 2. Invoice Creation & Cancellation
    // -------------------------------------------------------------------------

    /// @notice Issue an exact-amount tUSD8 invoice bound to the merchant's CoP profile.
    /// @param invoiceId Unique unguessable bytes32 identifier.
    /// @param expectedPayer Optional payer restriction (address(0) = open invoice).
    /// @param amount Exact tUSD8 amount in 6-decimal base units.
    /// @param dueAt Unix timestamp after which the invoice expires (0 = no expiry).
    /// @param escrowDelaySeconds 0 = instant settlement to payoutWallet; >0 = escrow lock duration.
    /// @param memo Short human-readable invoice reference (e.g. "INV-2026-0042").
    function createInvoice(
        bytes32 invoiceId,
        address expectedPayer,
        uint256 amount,
        uint64 dueAt,
        uint32 escrowDelaySeconds,
        string calldata memo
    ) external {
        PayeeProfile memory profile = _payees[msg.sender];
        if (!profile.active) revert PayeeNotActive();
        if (amount == 0) revert ZeroAmount();
        if (_invoices[invoiceId].status != InvoiceStatus.None) revert InvoiceAlreadyExists(invoiceId);
        if (dueAt != 0 && dueAt <= block.timestamp) revert InvoiceExpired(invoiceId);

        _invoices[invoiceId] = Invoice({
            merchant: msg.sender,
            expectedPayer: expectedPayer,
            actualPayer: address(0),
            payeeHandleHash: profile.handleHash,
            amount: amount,
            dueAt: dueAt,
            autoReleaseAt: 0,
            escrowDelaySeconds: escrowDelaySeconds,
            status: InvoiceStatus.Open,
            memo: memo
        });

        unchecked {
            totalInvoicesCreated++;
        }

        emit InvoiceCreated(
            invoiceId,
            msg.sender,
            profile.handleHash,
            expectedPayer,
            amount,
            dueAt,
            escrowDelaySeconds,
            memo
        );
    }

    function cancelInvoice(bytes32 invoiceId) external {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.merchant != msg.sender) revert OnlyMerchant();
        if (inv.status != InvoiceStatus.Open) revert InvoiceNotOpen(invoiceId);
        inv.status = InvoiceStatus.Cancelled;
        emit InvoiceCancelled(invoiceId, msg.sender);
    }

    // -------------------------------------------------------------------------
    // 3. Standard & EIP-3009 Gasless Invoice Settlement (with CoP Check)
    // -------------------------------------------------------------------------

    /// @notice Standard ERC-20 approve + pay flow. Enforces CoP handleHash match on-chain.
    function payInvoice(bytes32 invoiceId, bytes32 confirmedPayeeHandleHash) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        (address payoutWallet, uint256 amount, bool isEscrow, uint64 releaseAt) =
            _preparePayment(inv, invoiceId, msg.sender, confirmedPayeeHandleHash);

        if (isEscrow) {
            if (!token.transferFrom(msg.sender, address(this), amount)) revert TokenTransferFailed();
        } else {
            if (!token.transferFrom(msg.sender, payoutWallet, amount)) revert TokenTransferFailed();
        }

        emit InvoicePaid(invoiceId, msg.sender, inv.merchant, amount, false, isEscrow, releaseAt);
        if (!isEscrow) {
            emit InvoiceSettled(invoiceId, payoutWallet, amount, msg.sender);
        }
    }

    /// @notice Gasless 1-signature EIP-3009 payment flow. Any relayer can submit; payer needs 0 tQDAY.
    /// @dev Nonce MUST equal authorizationNonce(invoiceId, from) so signatures cannot be replayed
    ///      across invoices, amounts, chains, or payers.
    function payInvoiceWithAuthorization(
        bytes32 invoiceId,
        bytes32 confirmedPayeeHandleHash,
        address from,
        uint256 validAfter,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        (address payoutWallet, uint256 amount, bool isEscrow, uint64 releaseAt) =
            _preparePayment(inv, invoiceId, from, confirmedPayeeHandleHash);

        bytes32 nonce = authorizationNonce(invoiceId, from);
        token.receiveWithAuthorization(from, address(this), amount, validAfter, validBefore, nonce, v, r, s);

        if (!isEscrow) {
            if (!token.transfer(payoutWallet, amount)) revert TokenTransferFailed();
        }

        emit InvoicePaid(invoiceId, from, inv.merchant, amount, true, isEscrow, releaseAt);
        if (!isEscrow) {
            emit InvoiceSettled(invoiceId, payoutWallet, amount, msg.sender);
        }
    }

    /// @notice Deterministic EIP-3009 nonce binding contract, chainId, invoiceId, payer, and exact amount.
    function authorizationNonce(bytes32 invoiceId, address payer) public view returns (bytes32) {
        return keccak256(abi.encode(address(this), block.chainid, invoiceId, payer, _invoices[invoiceId].amount));
    }

    // -------------------------------------------------------------------------
    // 4. Milestone Escrow Release, Dispute & Refund Controls
    // -------------------------------------------------------------------------

    /// @notice Buyer approves delivery early OR anyone triggers settlement once escrowDelaySeconds elapses.
    function releaseEscrow(bytes32 invoiceId) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != InvoiceStatus.Escrowed) revert InvalidStatus(inv.status);
        if (msg.sender != inv.actualPayer && block.timestamp < inv.autoReleaseAt) {
            revert EscrowNotMatured(inv.autoReleaseAt, block.timestamp);
        }

        uint256 amount = inv.amount;
        address payoutWallet = _payees[inv.merchant].payoutWallet;

        // Checks-Effects-Interactions
        inv.status = InvoiceStatus.Settled;
        escrowedTotal -= amount;
        totalSettledVolume += amount;
        totalSettledCount++;

        if (!token.transfer(payoutWallet, amount)) revert TokenTransferFailed();
        emit InvoiceSettled(invoiceId, payoutWallet, amount, msg.sender);
    }

    /// @notice Payer freezes an active escrow before autoReleaseAt if delivery failed.
    function disputeEscrow(bytes32 invoiceId, string calldata reason) external {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != InvoiceStatus.Escrowed) revert InvalidStatus(inv.status);
        if (msg.sender != inv.actualPayer) revert OnlyPayer();
        if (bytes(reason).length == 0) revert EmptyField();

        inv.status = InvoiceStatus.Disputed;
        emit InvoiceDisputed(invoiceId, msg.sender, reason);
    }

    /// @notice Merchant can unilaterally refund an Escrowed or Disputed invoice back to the payer.
    function refundEscrow(bytes32 invoiceId) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != InvoiceStatus.Escrowed && inv.status != InvoiceStatus.Disputed) {
            revert InvalidStatus(inv.status);
        }
        if (msg.sender != inv.merchant) revert OnlyMerchant();

        uint256 amount = inv.amount;
        address payer = inv.actualPayer;

        inv.status = InvoiceStatus.Refunded;
        escrowedTotal -= amount;

        if (!token.transfer(payer, amount)) revert TokenTransferFailed();
        emit InvoiceRefunded(invoiceId, payer, amount, msg.sender);
    }

    /// @notice Payer can resolve their own dispute in favor of the merchant once resolved off-chain.
    function resolveDisputeToMerchant(bytes32 invoiceId) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.status != InvoiceStatus.Disputed) revert InvalidStatus(inv.status);
        if (msg.sender != inv.actualPayer) revert OnlyPayer();

        uint256 amount = inv.amount;
        address payoutWallet = _payees[inv.merchant].payoutWallet;

        inv.status = InvoiceStatus.Settled;
        escrowedTotal -= amount;
        totalSettledVolume += amount;
        totalSettledCount++;

        if (!token.transfer(payoutWallet, amount)) revert TokenTransferFailed();
        emit InvoiceSettled(invoiceId, payoutWallet, amount, msg.sender);
    }

    /// @notice Rescue stray tUSD8 sent directly to this contract without ever touching escrowed funds.
    function rescueSurplus(address to) external nonReentrant {
        if (msg.sender != owner) revert OnlyOwner();
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = token.balanceOf(address(this));
        if (bal <= escrowedTotal) revert NothingToRescue();
        uint256 surplus = bal - escrowedTotal;
        if (!token.transfer(to, surplus)) revert TokenTransferFailed();
        emit SurplusRescued(to, surplus);
    }

    function invoiceOf(bytes32 invoiceId) external view returns (Invoice memory) {
        return _invoices[invoiceId];
    }

    function _preparePayment(
        Invoice storage inv,
        bytes32 invoiceId,
        address payer,
        bytes32 confirmedPayeeHandleHash
    ) private returns (address payoutWallet, uint256 amount, bool isEscrow, uint64 releaseAt) {
        if (inv.status != InvoiceStatus.Open) revert InvoiceNotOpen(invoiceId);
        if (inv.dueAt != 0 && block.timestamp > inv.dueAt) revert InvoiceExpired(invoiceId);
        if (inv.expectedPayer != address(0) && inv.expectedPayer != payer) {
            revert UnauthorizedPayer(inv.expectedPayer, payer);
        }
        if (confirmedPayeeHandleHash != inv.payeeHandleHash) {
            revert ConfirmationOfPayeeMismatch(inv.payeeHandleHash, confirmedPayeeHandleHash);
        }
        PayeeProfile memory profile = _payees[inv.merchant];
        if (!profile.active) revert PayeeNotActive();

        payoutWallet = profile.payoutWallet;
        amount = inv.amount;
        inv.actualPayer = payer;

        if (inv.escrowDelaySeconds > 0) {
            isEscrow = true;
            releaseAt = uint64(block.timestamp) + uint64(inv.escrowDelaySeconds);
            inv.autoReleaseAt = releaseAt;
            inv.status = InvoiceStatus.Escrowed;
            escrowedTotal += amount;
        } else {
            isEscrow = false;
            inv.status = InvoiceStatus.Settled;
            totalSettledVolume += amount;
            totalSettledCount++;
        }
    }
}
