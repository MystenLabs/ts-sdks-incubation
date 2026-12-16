// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	AtomicReadyWalletRejectedUpgradeError,
	AtomicityNotSupportedError,
	createPublicClient,
	encodeFunctionData,
	fallback,
	http,
	parseAbi,
	parseEventLogs,
	UnsupportedNonOptionalCapabilityError,
} from 'viem';
import type { Hex, PublicClient, WalletClient } from 'viem';
import type { EvmChainDefinition } from '../chains/types.js';
import { TransactionRevertedError } from '../utils/errors.js';

export const ERC20_ABI = parseAbi([
	'function balanceOf(address owner) view returns (uint256)',
	'function allowance(address owner, address spender) view returns (uint256)',
	'function approve(address spender, uint256 amount) returns (bool)',
]);

/** Minimal CCTP v2 ABI fragments (TokenMessengerV2 / MessageTransmitterV2). */
export const TOKEN_MESSENGER_V2_ABI = parseAbi([
	'function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)',
	'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
	'event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)',
]);

export const MESSAGE_TRANSMITTER_V2_ABI = parseAbi([
	'function receiveMessage(bytes message, bytes attestation) returns (bool)',
	'function usedNonces(bytes32 nonce) view returns (uint256)',
	'event MessageSent(bytes message)',
	'event MessageReceived(address indexed caller, uint32 sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody)',
]);

const publicClients = new Map<string, PublicClient>();

export function getEvmPublicClient(chain: EvmChainDefinition): PublicClient {
	const key = `${chain.chainId}:${chain.rpcUrls.join(',')}`;
	let client = publicClients.get(key);
	if (!client) {
		client = createPublicClient({
			chain: chain.viemChain,
			transport: fallback(
				chain.rpcUrls.map((url) => http(url, { timeout: 10_000, retryCount: 1 })),
			),
		});
		publicClients.set(key, client);
	}
	return client;
}

export async function getEvmUsdcBalance(chain: EvmChainDefinition, owner: Hex): Promise<bigint> {
	return getEvmPublicClient(chain).readContract({
		address: chain.usdcAddress,
		abi: ERC20_ABI,
		functionName: 'balanceOf',
		args: [owner],
	});
}

/** What `owner` holds of the chain's own coin, which is what pays for gas. */
export async function getEvmNativeBalance(chain: EvmChainDefinition, owner: Hex): Promise<bigint> {
	return getEvmPublicClient(chain).getBalance({ address: owner });
}

/** Whether `address` is a contract (a Safe, a smart account), not an account with a key of its own. */
export async function isEvmContract(chain: EvmChainDefinition, address: Hex): Promise<boolean> {
	const code = await getEvmPublicClient(chain).getCode({ address });
	return !!code && code !== '0x';
}

export async function getEvmUsdcAllowance(chain: EvmChainDefinition, owner: Hex): Promise<bigint> {
	return getEvmPublicClient(chain).readContract({
		address: chain.usdcAddress,
		abi: ERC20_ABI,
		functionName: 'allowance',
		args: [owner, chain.tokenMessengerV2],
	});
}

function requireAccount(walletClient: WalletClient) {
	if (!walletClient.account) throw new Error('Wallet client has no account');
	return walletClient.account;
}

export async function approveEvmUsdc(
	walletClient: WalletClient,
	chain: EvmChainDefinition,
	amount: bigint,
): Promise<Hex> {
	const hash = await walletClient.writeContract({
		account: requireAccount(walletClient),
		chain: chain.viemChain,
		address: chain.usdcAddress,
		abi: ERC20_ABI,
		functionName: 'approve',
		args: [chain.tokenMessengerV2, amount],
	});
	return waitForEvmReceipt(chain, hash);
}

export interface EvmDepositForBurnParams {
	amount: bigint;
	destinationDomain: number;
	/** 32-byte recipient, hex encoded. */
	mintRecipient: Hex;
	/** 32-byte destination caller, hex encoded; zero means anyone can mint. */
	destinationCaller?: Hex;
	maxFee: bigint;
	minFinalityThreshold: number;
}

const ZERO_BYTES32: Hex = `0x${'00'.repeat(32)}`;

export async function evmDepositForBurn(
	walletClient: WalletClient,
	chain: EvmChainDefinition,
	params: EvmDepositForBurnParams,
): Promise<Hex> {
	return walletClient.writeContract({
		account: requireAccount(walletClient),
		chain: chain.viemChain,
		address: chain.tokenMessengerV2,
		abi: TOKEN_MESSENGER_V2_ABI,
		functionName: 'depositForBurn',
		args: depositForBurnArgs(chain, params),
	});
}

function depositForBurnArgs(chain: EvmChainDefinition, params: EvmDepositForBurnParams) {
	return [
		params.amount,
		params.destinationDomain,
		params.mintRecipient,
		chain.usdcAddress,
		params.destinationCaller ?? ZERO_BYTES32,
		params.maxFee,
		params.minFinalityThreshold,
	] as const;
}

function depositForBurnData(chain: EvmChainDefinition, params: EvmDepositForBurnParams): Hex {
	return encodeFunctionData({
		abi: TOKEN_MESSENGER_V2_ABI,
		functionName: 'depositForBurn',
		args: depositForBurnArgs(chain, params),
	});
}

/** How long to wait for a wallet to say what it can do before going the two-transaction way. */
const CAPABILITIES_LIMIT_MS = 3_000;

/**
 * Whether the wallet can run several calls as one transaction on `chain` (EIP-5792 `atomic`):
 * `supported` already, or `ready` to once the user lets it upgrade the account (EIP-7702). Any
 * other answer, an error or no answer in time means no.
 */
export async function evmCanBatch(
	walletClient: WalletClient,
	chain: EvmChainDefinition,
): Promise<boolean> {
	const ask = (async () => {
		const capabilities = await walletClient.getCapabilities({
			account: requireAccount(walletClient),
			chainId: chain.chainId,
		});
		const status = (capabilities as { atomic?: { status?: string } }).atomic?.status;
		return status === 'supported' || status === 'ready';
	})();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), CAPABILITIES_LIMIT_MS);
	});
	try {
		return await Promise.race([ask.catch(() => false), late]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Whether the wallet turned an atomic batch down for what it is, not because the user refused to
 * sign: it cannot batch after all, the user would not let it upgrade the account, or it is still
 * locked after being asked to unlock. All mean the approval and the burn can still go as two
 * transactions, which a locked wallet opens to be unlocked for.
 */
export function isBatchUnavailable(error: unknown): boolean {
	return (
		isWalletLocked(error) ||
		causes(error).some(
			(e) =>
				e.code === AtomicReadyWalletRejectedUpgradeError.code ||
				e.code === AtomicityNotSupportedError.code ||
				e.code === UnsupportedNonOptionalCapabilityError.code,
		)
	);
}

/**
 * Whether the wallet refused for being locked. A locked MetaMask turns a batch of more than one
 * call down at once, with "KeyringController - The operation cannot be completed while the
 * controller is locked.", where for a single call it opens and asks to be unlocked.
 */
export function isWalletLocked(error: unknown): boolean {
	return causes(error).some(
		(e) =>
			WALLET_LOCKED.test(String(e.message ?? '')) || WALLET_LOCKED.test(String(e.details ?? '')),
	);
}

const WALLET_LOCKED = /\bis locked\b/i;

function causes(error: unknown): { code?: unknown; message?: unknown; details?: unknown }[] {
	const chain = [];
	for (
		let e = error as { cause?: unknown } | undefined;
		e && chain.length < 10;
		e = e.cause as never
	) {
		chain.push(e as { code?: unknown; message?: unknown; details?: unknown });
	}
	return chain;
}

/**
 * Open a locked wallet to be unlocked. MetaMask opens for a request for the account permission,
 * and shows its connect screen once unlocked; asking for the accounts alone, or switching to the
 * chain it is on, answers at once without opening it, locked or not. Rejects when the user closes
 * either screen.
 */
export async function evmRequestUnlock(walletClient: WalletClient): Promise<void> {
	await walletClient.requestPermissions({ eth_accounts: {} });
}

/**
 * Approve exactly `amount` and burn it in one atomic batch (EIP-5792 `wallet_sendCalls`): one
 * prompt and one transaction. Resolves with the batch id once the wallet has accepted it; the burn
 * hash comes from `evmBatchBurnHash`.
 */
export async function evmApproveAndBurn(
	walletClient: WalletClient,
	chain: EvmChainDefinition,
	params: EvmDepositForBurnParams,
): Promise<string> {
	const { id } = await walletClient.sendCalls({
		account: requireAccount(walletClient),
		chain: chain.viemChain,
		forceAtomic: true,
		calls: [
			{
				to: chain.usdcAddress,
				data: encodeFunctionData({
					abi: ERC20_ABI,
					functionName: 'approve',
					args: [chain.tokenMessengerV2, params.amount],
				}),
			},
			{ to: chain.tokenMessengerV2, data: depositForBurnData(chain, params) },
		],
	});
	return id;
}

/** How long one look at a batch waits for it to land. A retry looks again. */
const BATCH_WAIT_MS = 180_000;

/**
 * The hash of the transaction that burned in batch `id`, once it has landed; null when it failed,
 * which, the batch being atomic, burned nothing. Throws when the wallet cannot tell yet.
 */
export async function evmBatchBurnHash(
	walletClient: WalletClient,
	chain: EvmChainDefinition,
	id: string,
): Promise<Hex | null> {
	const result = await walletClient.waitForCallsStatus({ id, timeout: BATCH_WAIT_MS });
	if (result.status === 'failure') return null;
	if (result.status !== 'success') {
		throw new Error(`The approval and burn on ${chain.name} have not landed yet.`);
	}
	const receipts = result.receipts ?? [];
	// The receipt whose logs hold the burn; a wallet that splits the batch still has exactly one.
	const burned = receipts.find(
		(receipt) =>
			receipt.status === 'success' &&
			parseEventLogs({
				abi: TOKEN_MESSENGER_V2_ABI,
				eventName: 'DepositForBurn',
				logs: receipt.logs as never,
			}).length > 0,
	);
	if (burned) return burned.transactionHash;
	if (receipts.some((receipt) => receipt.status !== 'success')) return null;
	throw new Error(`The wallet reported the batch on ${chain.name} but no burn in it.`);
}

export async function evmReceiveMessage(
	walletClient: WalletClient,
	chain: EvmChainDefinition,
	message: Hex,
	attestation: Hex,
): Promise<Hex> {
	return walletClient.writeContract({
		account: requireAccount(walletClient),
		chain: chain.viemChain,
		address: chain.messageTransmitterV2,
		abi: MESSAGE_TRANSMITTER_V2_ABI,
		functionName: 'receiveMessage',
		args: [message, attestation],
	});
}

export async function evmIsNonceUsed(chain: EvmChainDefinition, nonce: Hex): Promise<boolean> {
	const used = await getEvmPublicClient(chain).readContract({
		address: chain.messageTransmitterV2,
		abi: MESSAGE_TRANSMITTER_V2_ABI,
		functionName: 'usedNonces',
		args: [nonce],
	});
	return used !== 0n;
}

/**
 * Wait for a transaction to be mined and return the hash it was mined under. That is another
 * hash when the user sped it up in the wallet: the same call, resubmitted at a higher fee.
 *
 * Throws `TransactionRevertedError` only when the transaction can no longer take effect: it
 * was mined and reverted, or it was cancelled or replaced by something else in the wallet. Any
 * other rejection (viem gives up after three minutes, or the RPC fails) means the outcome is
 * unknown and the transaction may still be mined.
 */
export async function waitForEvmReceipt(chain: EvmChainDefinition, hash: Hex): Promise<Hex> {
	const seen: { replacement: 'cancelled' | 'replaced' | 'repriced' | null } = { replacement: null };
	const receipt = await getEvmPublicClient(chain).waitForTransactionReceipt({
		hash,
		onReplaced: ({ reason }) => {
			seen.replacement = reason;
		},
	});
	if (seen.replacement === 'cancelled' || seen.replacement === 'replaced') {
		throw new TransactionRevertedError(
			`Transaction ${hash} was ${seen.replacement} in the wallet before it was mined on ${chain.name}`,
		);
	}
	if (receipt.status !== 'success') {
		throw new TransactionRevertedError(
			`Transaction ${receipt.transactionHash} reverted on ${chain.name}`,
		);
	}
	return receipt.transactionHash;
}

export interface EvmBurnDetails {
	amount: bigint;
	destinationDomain: number;
	mintRecipient: Hex;
	depositor: Hex;
	maxFee: bigint;
	minFinalityThreshold: number;
}

/** Read a `DepositForBurn` event back from a mined transaction, or null if it is not a CCTP v2 burn. */
export async function getEvmBurnDetails(
	chain: EvmChainDefinition,
	txHash: Hex,
): Promise<EvmBurnDetails | null> {
	const receipt = await getEvmPublicClient(chain).getTransactionReceipt({ hash: txHash });
	if (receipt.status !== 'success') return null;
	const [log] = parseEventLogs({
		abi: TOKEN_MESSENGER_V2_ABI,
		eventName: 'DepositForBurn',
		logs: receipt.logs.filter(
			(l) => l.address.toLowerCase() === chain.tokenMessengerV2.toLowerCase(),
		),
	});
	if (!log) return null;
	return {
		amount: log.args.amount,
		destinationDomain: log.args.destinationDomain,
		mintRecipient: log.args.mintRecipient,
		depositor: log.args.depositor,
		maxFee: log.args.maxFee,
		minFinalityThreshold: log.args.minFinalityThreshold,
	};
}

/** What a transaction did with CCTP v2: a burn, a claim, or neither. */
export interface EvmCctpActivity {
	burn: EvmBurnDetails | null;
	/** The message a claim spent, as its source domain and nonce. */
	claim: { sourceDomain: number; nonce: Hex } | null;
}

/**
 * Read what a mined transaction did with CCTP v2 on `chain`. Null when this chain has no such
 * transaction, or it failed. That is also how the chain of a bare EVM hash is found: every EVM
 * chain shares the format, and only one of them knows the hash.
 */
export async function getEvmCctpActivity(
	chain: EvmChainDefinition,
	txHash: Hex,
): Promise<EvmCctpActivity | null> {
	const receipt = await getEvmPublicClient(chain)
		.getTransactionReceipt({ hash: txHash })
		.catch(() => null);
	if (!receipt || receipt.status !== 'success') return null;
	const from = (address: string) =>
		receipt.logs.filter((l) => l.address.toLowerCase() === address.toLowerCase());
	const [burned] = parseEventLogs({
		abi: TOKEN_MESSENGER_V2_ABI,
		eventName: 'DepositForBurn',
		logs: from(chain.tokenMessengerV2),
	});
	const [received] = parseEventLogs({
		abi: MESSAGE_TRANSMITTER_V2_ABI,
		eventName: 'MessageReceived',
		logs: from(chain.messageTransmitterV2),
	});
	return {
		burn: burned
			? {
					amount: burned.args.amount,
					destinationDomain: burned.args.destinationDomain,
					mintRecipient: burned.args.mintRecipient,
					depositor: burned.args.depositor,
					maxFee: burned.args.maxFee,
					minFinalityThreshold: burned.args.minFinalityThreshold,
				}
			: null,
		claim: received
			? { sourceDomain: received.args.sourceDomain, nonce: received.args.nonce }
			: null,
	};
}

/** Block timestamp (ms) of a mined transaction that succeeded, or null. */
export async function getEvmTransactionTime(
	chain: EvmChainDefinition,
	txHash: Hex,
): Promise<number | null> {
	const client = getEvmPublicClient(chain);
	const receipt = await client.getTransactionReceipt({ hash: txHash }).catch(() => null);
	// A transaction that reverted burned nothing, so it has no burn time.
	if (!receipt || receipt.status !== 'success') return null;
	const block = await client.getBlock({ blockNumber: receipt.blockNumber });
	return Number(block.timestamp) * 1000;
}
