// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	ComputeBudgetProgram,
	Connection,
	Keypair,
	PublicKey,
	VersionedTransaction,
} from '@solana/web3.js';
import type { Transaction } from '@solana/web3.js';
import { atom } from 'nanostores';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChainRegistry } from '../../src/chains/index.js';
import { SOLANA_MAINNET } from '../../src/chains/solana.js';
import { isExpiredOnSui, runTransfer } from '../../src/core/transfer.js';
import type { TransferContext } from '../../src/core/transfer.js';
import type { AnyDAppKit, SuiExecutionRequest, TransferRecord } from '../../src/core/types.js';
import * as evm from '../../src/engine/evm.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddress } from '../../src/engine/solana.js';
import { IrisClient } from '../../src/iris/client.js';
import { SponsorClient } from '../../src/sponsor/client.js';
import { MESSAGE_V2 } from '../../src/utils/bytes.js';
import { TransactionRevertedError } from '../../src/utils/errors.js';
import { sleep } from '../../src/utils/sleep.js';
import type { WalletAdapters } from '../../src/wallets/types.js';
import { burnMessage } from './burn-message.js';
import { solanaHasCctpLookupTable } from './solana-lookup-table.js';

vi.mock('../../src/engine/evm.js', async (original) => ({
	...(await original<typeof evm>()),
	getEvmUsdcAllowance: vi.fn(async () => 10n ** 12n),
	getEvmUsdcBalance: vi.fn(async () => 10n ** 12n),
	getEvmNativeBalance: vi.fn(async () => 10n ** 18n),
	isEvmContract: vi.fn(async () => false),
	approveEvmUsdc: vi.fn(async () => BURN_HASH),
	evmDepositForBurn: vi.fn(async () => BURN_HASH),
	evmRequestUnlock: vi.fn(async () => {}),
	evmCanBatch: vi.fn(async () => false),
	evmApproveAndBurn: vi.fn(async () => BATCH_ID),
	evmBatchBurnHash: vi.fn(async () => BATCHED_HASH),
	waitForEvmReceipt: vi.fn(async (_chain: unknown, hash: string) => hash),
}));

const BURN_HASH = `0x${'ab'.repeat(32)}` as const;
const BATCHED_HASH = `0x${'bc'.repeat(32)}` as const;
const BATCH_ID = '0xba7c4';
const SUI_ADDRESS = `0x${'cd'.repeat(32)}`;
const EVM_ADDRESS = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const chains = getChainRegistry('mainnet');

/** A v2 message with the given expiry (Sui reads it as milliseconds). */
function message(expiry: bigint, marker = 0xaa): `0x${string}` {
	return burnMessage({ expiry, fill: marker });
}

function hex(bytes: Uint8Array): `0x${string}` {
	return `0x${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function evmWallets(): () => Promise<WalletAdapters> {
	return async () =>
		({
			evm: { getWalletClient: async () => ({ account: { address: EVM_ADDRESS } }) },
			solana: {},
		}) as unknown as WalletAdapters;
}

const SUI_DIGEST = 'C1v6NwPuxdXmaag9Wjcnq4TX65fh5QQj5nDVaSGeM39M';

/**
 * A dapp-kit with a connected Sui account. `core` adds to, or replaces, what its client can do;
 * by default it can only wait for a transaction, so the "already claimed" lookup is unanswered.
 */
function suiDAppKit(options: { account?: string | null; core?: Record<string, unknown> } = {}) {
	const signAndExecuteTransaction = vi.fn(async () => ({
		$kind: 'Transaction',
		Transaction: { digest: SUI_DIGEST },
	}));
	const account = options.account === undefined ? SUI_ADDRESS : options.account;
	const core = { waitForTransaction: vi.fn(async () => ({})), ...options.core };
	const dAppKit = {
		stores: {
			$connection: atom({ account: account ? { address: account } : null }),
			$currentNetwork: atom('mainnet'),
		},
		getClient: () => ({ core }),
		signAndExecuteTransaction,
	} as unknown as AnyDAppKit;
	return { dAppKit, signAndExecuteTransaction };
}

const record = (over: Partial<TransferRecord>): TransferRecord => ({
	id: 't',
	network: 'mainnet',
	from: 'ethereum',
	to: 'sui',
	amount: '1000000',
	maxFee: '200',
	speed: 'fast',
	sender: EVM_ADDRESS,
	recipient: SUI_ADDRESS,
	status: 'pending',
	createdAt: 1,
	updatedAt: 1,
	...over,
});

describe('a burn whose outcome could not be read', () => {
	beforeEach(() => vi.mocked(evm.evmDepositForBurn).mockClear());

	it('keeps the burn hash when the receipt wait times out, and never burns twice', async () => {
		vi.mocked(evm.waitForEvmReceipt).mockRejectedValue(
			new Error('Timed out while waiting for transaction to be confirmed'),
		);
		const attested = {
			status: 'complete',
			message: message(0n),
			attestation: `0x${'bb'.repeat(65)}`,
		};
		const iris = new IrisClient('mainnet', {
			fetch: vi.fn<typeof fetch>(async () => json(200, { messages: [attested] })),
		});
		const updates: TransferRecord[] = [];
		const context = {
			dAppKit: suiDAppKit().dAppKit,
			wallets: evmWallets(),
			iris,
			chains,
			stopAfterAttestation: true,
			pollIntervalMs: 1,
			onUpdate: (t: TransferRecord) => updates.push(t),
		};
		const result = await runTransfer(record({}), context);
		expect(result.sourceTxHash).toBe(BURN_HASH);
		expect(result.status).toBe('readyToMint');
		// The hash was never dropped along the way.
		const afterBurn = updates.slice(updates.findIndex((u) => u.sourceTxHash));
		expect(afterBurn.every((u) => u.sourceTxHash === BURN_HASH)).toBe(true);
		// Running the saved record again resumes; it does not send another burn.
		await runTransfer(result, context);
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
	});

	it('drops the hash only when the burn was mined and reverted', async () => {
		vi.mocked(evm.waitForEvmReceipt).mockRejectedValue(
			new TransactionRevertedError('Transaction reverted on Ethereum'),
		);
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(record({}), {
				dAppKit: suiDAppKit().dAppKit,
				wallets: evmWallets(),
				iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
				chains,
				onUpdate: (t) => updates.push(t),
			}),
		).rejects.toThrow('reverted');
		expect(updates.at(-1)!.status).toBe('failed');
		expect(updates.at(-1)!.sourceTxHash).toBeUndefined();
	});
});

describe('an expired Fast Transfer into Sui', () => {
	it('knows when a message has expired', () => {
		const now = 1_800_000_000_000;
		expect(isExpiredOnSui(message(0n), now)).toBe(false); // standard: no expiry
		expect(isExpiredOnSui(message(BigInt(now + 3_600_000)), now)).toBe(false);
		expect(isExpiredOnSui(message(BigInt(now + 30_000)), now)).toBe(true); // inside the margin
		expect(isExpiredOnSui(message(BigInt(now - 1)), now)).toBe(true);
	});

	it('asks Circle to sign again and mints with the new attestation', async () => {
		const expired = message(BigInt(Date.now() - 1_000));
		const renewed = message(BigInt(Date.now() + 86_400_000), 0xcc);
		const oldAttestation = `0x${'11'.repeat(65)}`;
		const newAttestation = `0x${'22'.repeat(65)}`;
		let reattested = false;
		const calls: string[] = [];
		const iris = new IrisClient('mainnet', {
			fetch: vi.fn<typeof fetch>(async (input, init) => {
				const url = String(input);
				calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
				if (init?.method === 'POST' && url.includes('/v2/reattest/')) {
					reattested = true;
					return json(200, { message: 'Re-attestation successfully requested for nonce.' });
				}
				// Circle keeps returning the old attestation until the new one is signed.
				return json(200, {
					messages: [
						reattested
							? { status: 'complete', message: renewed, attestation: newAttestation }
							: { status: 'complete', message: expired, attestation: oldAttestation },
					],
				});
			}),
		});
		const { dAppKit, signAndExecuteTransaction } = suiDAppKit();
		const updates: TransferRecord[] = [];
		const result = await runTransfer(
			record({
				status: 'readyToMint',
				sourceTxHash: BURN_HASH,
				message: expired,
				attestation: oldAttestation,
			}),
			{
				dAppKit,
				wallets: evmWallets(),
				iris,
				chains,
				checkNonce: false,
				pollIntervalMs: 1,
				onUpdate: (t) => updates.push(t),
			},
		);
		expect(calls[0]).toMatch(/^POST \/v2\/reattest\/0x[0-9a-f]{64}$/);
		expect(result.status).toBe('complete');
		expect(result.message).toBe(renewed);
		expect(result.attestation).toBe(newAttestation);
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		// 'minting' twice: once when the claim starts, once when its digest is recorded.
		expect(updates.map((u) => u.status)).toEqual([
			'attesting',
			'attesting',
			'minting',
			'minting',
			'complete',
		]);
	});

	it('leaves a message that is still valid alone', async () => {
		const valid = message(BigInt(Date.now() + 3_600_000));
		const fetchMock = vi.fn<typeof fetch>();
		const result = await runTransfer(
			record({
				status: 'readyToMint',
				sourceTxHash: BURN_HASH,
				message: valid,
				attestation: `0x${'11'.repeat(65)}`,
			}),
			{
				dAppKit: suiDAppKit().dAppKit,
				wallets: evmWallets(),
				iris: new IrisClient('mainnet', { fetch: fetchMock }),
				chains,
				checkNonce: false,
				onUpdate: () => undefined,
			},
		);
		expect(result.status).toBe('complete');
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

type SendSolana = (...args: unknown[]) => Promise<string>;

function solanaWallets(address: string, signAndSendTransaction: SendSolana) {
	return async () =>
		({
			evm: {},
			solana: { getAccount: () => ({ address }), signAndSendTransaction },
		}) as unknown as WalletAdapters;
}

type SolanaStatus = { err: unknown; confirmationStatus: 'confirmed' | 'finalized' } | null;

/** What a lookup of any signature returns. */
function solanaSays(status: SolanaStatus | Error) {
	const spy = vi.spyOn(Connection.prototype, 'getSignatureStatuses');
	if (status instanceof Error) return spy.mockRejectedValue(status);
	return spy.mockResolvedValue({
		context: { slot: 10_000 },
		value: [status && { slot: 1, confirmations: null, ...status, err: status.err as never }],
	});
}

/** The chain is at block 1000 when a transaction is sent; `finalized` is how far it has got since. */
function solanaChainIs(chain: { finalized: number }) {
	vi.spyOn(Connection.prototype, 'getEpochInfo').mockImplementation(async (commitment) => ({
		absoluteSlot: 9_000,
		blockHeight: commitment === 'finalized' ? chain.finalized : 1_000,
		epoch: 1,
		slotIndex: 1,
		slotsInEpoch: 432_000,
	}));
}

function solanaAcceptsEverything() {
	vi.spyOn(Connection.prototype, 'getLatestBlockhash').mockResolvedValue({
		blockhash: '11111111111111111111111111111111',
		lastValidBlockHeight: 1,
	});
	solanaChainIs({ finalized: 1_000 });
	solanaSays({ err: null, confirmationStatus: 'confirmed' });
}

/** The USDC the burning wallet holds; `null` for no token account at all. */
function solanaWalletHolds(amount: bigint | null) {
	const account = Buffer.alloc(165);
	if (amount !== null) account.writeBigUInt64LE(amount, 64);
	vi.spyOn(Connection.prototype, 'getAccountInfo').mockResolvedValue(
		amount === null
			? null
			: { data: account, executable: false, lamports: 1, owner: Keypair.generate().publicKey },
	);
}

describe('a burn on Solana', () => {
	it('gives the wallet an unsigned transaction, and the event keypair to sign after it', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		const owner = Keypair.generate().publicKey.toBase58();
		const signAndSendTransaction = vi.fn<SendSolana>(async () => 'solana-signature');
		const attested = {
			status: 'complete',
			message: message(0n),
			attestation: `0x${'bb'.repeat(65)}`,
		};
		const result = await runTransfer(record({ from: 'solana', sender: owner }), {
			dAppKit: suiDAppKit().dAppKit,
			wallets: solanaWallets(owner, signAndSendTransaction),
			iris: new IrisClient('mainnet', {
				fetch: vi.fn<typeof fetch>(async () => json(200, { messages: [attested] })),
			}),
			chains,
			stopAfterAttestation: true,
			pollIntervalMs: 1,
			onUpdate: () => undefined,
		});
		expect(result.sourceTxHash).toBe('solana-signature');
		const [transaction, , signers] = signAndSendTransaction.mock.calls[0]! as [
			Transaction,
			unknown,
			Keypair[],
		];
		expect(signers).toHaveLength(1);
		expect(transaction.signatures.every((s) => !s.signature)).toBe(true);
	});
});

describe('a burn the wallet cannot pay for', () => {
	it('is stopped before the Solana wallet is asked', async () => {
		// A retried transfer whose USDC was bridged by another one in the meantime: the wallet
		// would only say it is short of SOL.
		solanaAcceptsEverything();
		solanaWalletHolds(0n);
		const owner = Keypair.generate().publicKey.toBase58();
		const signAndSendTransaction = vi.fn<SendSolana>();
		await expect(
			runTransfer(record({ from: 'solana', sender: owner, amount: '500000' }), {
				dAppKit: suiDAppKit().dAppKit,
				wallets: solanaWallets(owner, signAndSendTransaction),
				iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
				chains,
				onUpdate: () => undefined,
			}),
		).rejects.toThrow('Not enough USDC on Solana: the wallet holds 0 and this transfer needs 0.5.');
		expect(signAndSendTransaction).not.toHaveBeenCalled();
	});

	it('is stopped before an EVM wallet is asked to approve or burn', async () => {
		vi.mocked(evm.getEvmUsdcBalance).mockResolvedValueOnce(250_000n);
		vi.mocked(evm.evmDepositForBurn).mockClear();
		await expect(
			runTransfer(record({}), {
				dAppKit: suiDAppKit().dAppKit,
				wallets: evmWallets(),
				iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
				chains,
				onUpdate: () => undefined,
			}),
		).rejects.toThrow(
			'Not enough USDC on Ethereum: the wallet holds 0.25 and this transfer needs 1.',
		);
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
	});

	it('is told it has nothing to pay gas with when an EVM wallet turns the burn down', async () => {
		// The wallet is asked: an account can hold nothing and still pay, if it is a contract or
		// its gas is paid for it. Only when the request fails is the balance looked at.
		const refusal = new Error('transaction underpriced or something the wallet made up');
		vi.mocked(evm.evmDepositForBurn).mockReset().mockRejectedValue(refusal);
		const burnWith = (updates: TransferRecord[] = []) => ({
			dAppKit: suiDAppKit().dAppKit,
			wallets: evmWallets(),
			iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
			chains,
			onUpdate: (t: TransferRecord) => updates.push(t),
		});
		const updates: TransferRecord[] = [];

		vi.mocked(evm.getEvmNativeBalance).mockResolvedValueOnce(0n);
		await expect(runTransfer(record({}), burnWith(updates))).rejects.toThrow(
			'The wallet does not have enough ETH on Ethereum to pay for gas. Add some ETH on Ethereum, then try again.',
		);
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
		expect(updates.at(-1)).toMatchObject({ status: 'failed' });
		expect(updates.at(-1)!.sourceTxHash).toBeUndefined();

		// With something in the wallet, or a balance nobody can read, the wallet's words stand.
		await expect(runTransfer(record({}), burnWith())).rejects.toBe(refusal);
		vi.mocked(evm.getEvmNativeBalance).mockRejectedValueOnce(new Error('HTTP request failed'));
		await expect(runTransfer(record({}), burnWith())).rejects.toBe(refusal);
		// A contract account holding nothing is not told to add gas: it may not be what pays.
		vi.mocked(evm.getEvmNativeBalance).mockResolvedValueOnce(0n);
		vi.mocked(evm.isEvmContract).mockResolvedValueOnce(true);
		await expect(runTransfer(record({}), burnWith())).rejects.toBe(refusal);

		vi.mocked(evm.evmDepositForBurn)
			.mockReset()
			.mockImplementation(async () => BURN_HASH);
	});

	it('goes ahead when the balance cannot be read', async () => {
		solanaAcceptsEverything();
		vi.spyOn(Connection.prototype, 'getAccountInfo').mockRejectedValue(new Error('403 Forbidden'));
		const owner = Keypair.generate().publicKey.toBase58();
		const signAndSendTransaction = vi.fn<SendSolana>(async () => 'solana-signature');
		const attested = {
			status: 'complete',
			message: message(0n),
			attestation: `0x${'bb'.repeat(65)}`,
		};
		const result = await runTransfer(record({ from: 'solana', sender: owner }), {
			dAppKit: suiDAppKit().dAppKit,
			wallets: solanaWallets(owner, signAndSendTransaction),
			iris: new IrisClient('mainnet', {
				fetch: vi.fn<typeof fetch>(async () => json(200, { messages: [attested] })),
			}),
			chains,
			stopAfterAttestation: true,
			pollIntervalMs: 1,
			onUpdate: () => undefined,
		});
		expect(result.sourceTxHash).toBe('solana-signature');
	});
});

describe('a claim on an EVM chain by a wallet with nothing to pay gas with', () => {
	// Someone bridging to a chain for the first time. The wallet's node answered "gas required
	// exceeds allowance (0)", and the card showed that inside forty lines of call data.
	const GAS_ADVICE =
		'The wallet does not have enough ETH on Base to pay for gas. Add some ETH on Base, then try again.';
	const waiting = () =>
		record({
			from: 'sui',
			to: 'base',
			sender: SUI_ADDRESS,
			recipient: EVM_ADDRESS,
			status: 'readyToMint',
			sourceTxHash: SUI_DIGEST,
			sourceConfirmed: true,
			message: message(0n),
			attestation: `0x${'bb'.repeat(65)}`,
		});
	const claimWith = (writeContract: () => Promise<string>, updates: TransferRecord[] = []) => ({
		dAppKit: suiDAppKit().dAppKit,
		wallets: async () =>
			({
				evm: {
					getWalletClient: async () => ({ account: { address: EVM_ADDRESS }, writeContract }),
				},
				solana: {},
			}) as unknown as WalletAdapters,
		iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
		chains,
		checkNonce: false,
		onUpdate: (t: TransferRecord) => updates.push(t),
	});
	const receiptsArrive = () =>
		vi
			.mocked(evm.waitForEvmReceipt)
			.mockReset()
			.mockImplementation(async (_chain, hash) => hash);

	it('says what to add where, whatever the wallet said', async () => {
		// The wallet's words here are a plain refusal that names no cause at all.
		vi.mocked(evm.getEvmNativeBalance).mockResolvedValueOnce(0n);
		const writeContract = vi.fn(async (): Promise<string> => {
			throw new Error('Something went wrong');
		});
		const updates: TransferRecord[] = [];
		await expect(runTransfer(waiting(), claimWith(writeContract, updates))).rejects.toThrow(
			GAS_ADVICE,
		);
		expect(updates.at(-1)).toMatchObject({ status: 'failed', error: GAS_ADVICE });
		// Nothing is lost: the attestation is still there to claim with.
		expect(updates.at(-1)!.attestation).toBeTruthy();
	});

	it('says the same when the wallet has some, and its node says it is too little', async () => {
		const writeContract = vi.fn(async (): Promise<string> => {
			throw Object.assign(
				new Error(
					`The contract function "receiveMessage" reverted with the following reason:\nRPC 0x2105 Infura eth_sendRawTransaction: gas required exceeds allowance (0)\n\nContract Call:\n  args: (0x${'00'.repeat(376)})\n\nVersion: viem@2.57.3`,
				),
				{ name: 'ContractFunctionExecutionError' },
			);
		});
		const updates: TransferRecord[] = [];
		await expect(runTransfer(waiting(), claimWith(writeContract, updates))).rejects.toThrow();
		expect(updates.at(-1)!.error).toBe(GAS_ADVICE);
	});

	it('is never stopped beforehand: an account that holds nothing may still be able to pay', async () => {
		// A Safe whose owner pays, or an account whose gas is paid for it. Stopping it on its
		// balance, after the burn, would strand a claim that works.
		receiptsArrive();
		vi.mocked(evm.getEvmNativeBalance).mockResolvedValue(0n);
		const writeContract = vi.fn(async () => BURN_HASH);
		const result = await runTransfer(waiting(), claimWith(writeContract));
		expect(writeContract).toHaveBeenCalledTimes(1);
		expect(result.status).toBe('complete');
		vi.mocked(evm.getEvmNativeBalance)
			.mockReset()
			.mockImplementation(async () => 10n ** 18n);
	});
});

describe('a Solana burn that was written off as expired', () => {
	const owner = Keypair.generate().publicKey.toBase58();
	const context = (signAndSendTransaction: SendSolana, updates: TransferRecord[] = []) => ({
		dAppKit: suiDAppKit().dAppKit,
		wallets: solanaWallets(owner, signAndSendTransaction),
		iris: new IrisClient('mainnet', {
			fetch: vi.fn<typeof fetch>(async () =>
				json(200, {
					messages: [
						{ status: 'complete', message: message(0n), attestation: `0x${'bb'.repeat(65)}` },
					],
				}),
			),
		}),
		chains,
		stopAfterAttestation: true,
		pollIntervalMs: 1,
		onUpdate: (t: TransferRecord) => updates.push(t),
	});

	it('is remembered when the transfer gives it up', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		// Unknown to every node, and the finalized chain is past any block that could carry it.
		solanaSays(null);
		solanaChainIs({ finalized: 1_000 + 150 + 150 + 1 });
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(record({ from: 'solana', sender: owner }), {
				...context(async () => 'first-signature', updates),
				// Circle has nothing to say about a burn that never landed.
				iris: new IrisClient('mainnet', {
					fetch: vi.fn<typeof fetch>(async () => json(404, { error: 'not found' })),
				}),
			}),
		).rejects.toThrow(/expired before it was included/);
		expect(updates.at(-1)).toMatchObject({
			status: 'failed',
			droppedSourceTxHash: 'first-signature',
		});
		expect(updates.at(-1)!.sourceTxHash).toBeUndefined();
	});

	it('is taken back, with no second burn, if it turns out to have gone through', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		const signAndSendTransaction = vi.fn<SendSolana>();
		const result = await runTransfer(
			record({
				from: 'solana',
				sender: owner,
				status: 'failed',
				droppedSourceTxHash: 'first-signature',
			}),
			context(signAndSendTransaction),
		);
		expect(signAndSendTransaction).not.toHaveBeenCalled();
		expect(result.sourceTxHash).toBe('first-signature');
		expect(result.droppedSourceTxHash).toBeUndefined();
		expect(result.status).toBe('readyToMint');
	});

	it('is not burned again while nobody can say what became of it', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		solanaSays(new Error('node says no'));
		const signAndSendTransaction = vi.fn<SendSolana>();
		await expect(
			runTransfer(
				record({
					from: 'solana',
					sender: owner,
					status: 'failed',
					droppedSourceTxHash: 'first-signature',
				}),
				context(signAndSendTransaction),
			),
		).rejects.toThrow(/Could not check whether the earlier burn went through/);
		expect(signAndSendTransaction).not.toHaveBeenCalled();
	});

	it('is burned again once the chain confirms it never happened', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		// The earlier signature is unknown; the new one confirms.
		vi.spyOn(Connection.prototype, 'getSignatureStatuses').mockImplementation(
			async (signatures) => ({
				context: { slot: 10_000 },
				value: [
					signatures[0] === 'first-signature'
						? null
						: { slot: 1, confirmations: null, err: null, confirmationStatus: 'confirmed' },
				],
			}),
		);
		const signAndSendTransaction = vi.fn<SendSolana>(async () => 'second-signature');
		const result = await runTransfer(
			record({
				from: 'solana',
				sender: owner,
				status: 'failed',
				droppedSourceTxHash: 'first-signature',
			}),
			context(signAndSendTransaction),
		);
		expect(signAndSendTransaction).toHaveBeenCalledTimes(1);
		expect(result.sourceTxHash).toBe('second-signature');
	});
});

describe('claiming on Solana', () => {
	const owner = Keypair.generate().publicKey;
	const tokenAccount = getAssociatedTokenAddress(new PublicKey(SOLANA_MAINNET.usdcMint), owner);

	function claim(): TransferRecord {
		const bytes = new Uint8Array(MESSAGE_V2.body + MESSAGE_V2.bodyFields.hookData);
		new DataView(bytes.buffer).setUint32(MESSAGE_V2.sourceDomain, 8);
		bytes.set(tokenAccount.toBytes(), MESSAGE_V2.body + MESSAGE_V2.bodyFields.mintRecipient);
		return record({
			from: 'sui',
			to: 'solana',
			speed: 'standard',
			maxFee: '0',
			sender: SUI_ADDRESS,
			recipient: owner.toBase58(),
			status: 'readyToMint',
			sourceTxHash: 'C1v6NwPuxdXmaag9Wjcnq4TX65fh5QQj5nDVaSGeM39M',
			message: hex(bytes),
			attestation: `0x${'11'.repeat(65)}`,
		});
	}

	/** A recipient with no USDC account yet, and mainnet's rent minimums on 2026-10-05. */
	function solana(balance: number | Error) {
		solanaAcceptsEverything();
		solanaHasCctpLookupTable();
		const tokenMessenger = Buffer.alloc(8 + 32 + 32 + 32 + 4 + 1 + 32 + 32 + 4);
		vi.spyOn(Connection.prototype, 'getAccountInfo').mockImplementation(async (key) =>
			(key as PublicKey).equals(tokenAccount)
				? null
				: { data: tokenMessenger, executable: false, lamports: 1, owner },
		);
		vi.spyOn(Connection.prototype, 'getMinimumBalanceForRentExemption').mockImplementation(
			async (size) => ({ 0: 650_240, 9: 695_960, 165: 1_488_440 })[size]!,
		);
		const getBalance = vi.spyOn(Connection.prototype, 'getBalance');
		if (balance instanceof Error) getBalance.mockRejectedValue(balance);
		else getBalance.mockResolvedValue(balance);
	}

	const context = (signAndSendTransaction: SendSolana) => ({
		dAppKit: suiDAppKit().dAppKit,
		wallets: solanaWallets(owner.toBase58(), signAndSendTransaction),
		iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
		chains,
		checkNonce: false,
		onUpdate: () => undefined,
	});

	it('says how much SOL is needed before the wallet is asked for anything', async () => {
		// What the first real claim through the widget started with: enough to create the token
		// account, not enough to pay for the claim after it.
		solana(2_611_000);
		const signAndSendTransaction = vi.fn<SendSolana>();
		await expect(runTransfer(claim(), context(signAndSendTransaction))).rejects.toThrow(
			/needs at least 0\.0029 SOL .* it has 0\.0026 SOL/,
		);
		expect(signAndSendTransaction).not.toHaveBeenCalled();
	});

	it('creates the token account and then claims when the wallet can pay for both', async () => {
		solana(2_900_000);
		const signAndSendTransaction = vi
			.fn<SendSolana>()
			.mockResolvedValueOnce('created')
			.mockResolvedValueOnce('claimed');
		const result = await runTransfer(claim(), context(signAndSendTransaction));
		expect(result.status).toBe('complete');
		expect(result.destinationTxHash).toBe('claimed');
		// The token account in a legacy transaction, then the claim as a v0 one, which is what
		// leaves a wallet room to add to it.
		const [[created], [claimed]] = signAndSendTransaction.mock.calls as [
			[Transaction],
			[VersionedTransaction],
		];
		expect(created.instructions.map((i) => i.programId.toBase58())).toEqual([
			ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
		]);
		expect(claimed).toBeInstanceOf(VersionedTransaction);
		const { compiledInstructions, staticAccountKeys } = claimed.message;
		expect(
			compiledInstructions.map((i) => staticAccountKeys[i.programIdIndex]!.toBase58()),
		).toEqual([ComputeBudgetProgram.programId.toBase58(), SOLANA_MAINNET.messageTransmitterV2]);
	});

	it('goes ahead when the balance cannot be read', async () => {
		solana(new Error('403 Forbidden'));
		const signAndSendTransaction = vi.fn<SendSolana>(async () => 'sent');
		const result = await runTransfer(claim(), context(signAndSendTransaction));
		expect(result.status).toBe('complete');
		expect(signAndSendTransaction).toHaveBeenCalledTimes(2);
	});
});

describe('a transfer is burned by the wallet it was started from', () => {
	const noIris = () => new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() });
	const OTHER_EVM = '0x1111111111111111111111111111111111111111';

	it('refuses an EVM burn from another account, before approving or burning', async () => {
		vi.mocked(evm.evmDepositForBurn).mockClear();
		vi.mocked(evm.approveEvmUsdc).mockClear();
		await expect(
			runTransfer(record({ sender: OTHER_EVM }), {
				dAppKit: suiDAppKit().dAppKit,
				wallets: evmWallets(),
				iris: noIris(),
				chains,
				onUpdate: () => undefined,
			}),
		).rejects.toThrow(
			'This transfer was started from 0x1111…1111 on Ethereum. Connect that wallet to continue.',
		);
		expect(evm.approveEvmUsdc).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
	});

	it('accepts the same EVM account whatever the letter case', async () => {
		vi.mocked(evm.evmDepositForBurn).mockClear();
		vi.mocked(evm.waitForEvmReceipt).mockImplementation(async (_chain, hash) => hash);
		const attested = {
			status: 'complete',
			message: message(0n),
			attestation: `0x${'bb'.repeat(65)}`,
		};
		const result = await runTransfer(record({ sender: EVM_ADDRESS.toLowerCase() }), {
			dAppKit: suiDAppKit().dAppKit,
			wallets: evmWallets(),
			iris: new IrisClient('mainnet', {
				fetch: vi.fn<typeof fetch>(async () => json(200, { messages: [attested] })),
			}),
			chains,
			stopAfterAttestation: true,
			pollIntervalMs: 1,
			onUpdate: () => undefined,
		});
		expect(result.sourceTxHash).toBe(BURN_HASH);
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
	});

	it('refuses a Solana burn from another account', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		const started = Keypair.generate().publicKey.toBase58();
		const connected = Keypair.generate().publicKey.toBase58();
		const signAndSendTransaction = vi.fn<SendSolana>();
		await expect(
			runTransfer(record({ from: 'solana', sender: started }), {
				dAppKit: suiDAppKit().dAppKit,
				wallets: solanaWallets(connected, signAndSendTransaction),
				iris: noIris(),
				chains,
				onUpdate: () => undefined,
			}),
		).rejects.toThrow(/This transfer was started from .* on Solana\. Connect that wallet/);
		expect(signAndSendTransaction).not.toHaveBeenCalled();
	});

	it('refuses a Sui burn when another Sui account, or none, is connected', async () => {
		for (const account of [`0x${'ee'.repeat(32)}`, null]) {
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({ account });
			await expect(
				runTransfer(
					record({ from: 'sui', to: 'ethereum', sender: SUI_ADDRESS, recipient: EVM_ADDRESS }),
					{
						dAppKit,
						wallets: evmWallets(),
						iris: noIris(),
						chains,
						onUpdate: () => undefined,
					},
				),
			).rejects.toThrow(/This transfer was started from 0xcdcd…cdcd on Sui\. Connect that wallet/);
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		}
	});
});

describe('an EVM approval and burn sent as one batch (EIP-5792)', () => {
	/** Run until the burn is recorded, then stop the run: what follows is the attestation. */
	async function burnOnce(over: Partial<TransferRecord> = {}) {
		const controller = new AbortController();
		const updates: TransferRecord[] = [];
		const run = runTransfer(record(over), {
			dAppKit: suiDAppKit().dAppKit,
			wallets: evmWallets(),
			iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
			chains,
			signal: controller.signal,
			onUpdate: (t) => {
				updates.push(t);
				if (t.sourceTxHash) controller.abort(new Error('burned'));
			},
		});
		const error = await run.then(
			() => undefined,
			(e: unknown) => e,
		);
		return { updates, error, last: updates.at(-1) };
	}
	afterEach(() => vi.mocked(evm.evmCanBatch).mockReset().mockResolvedValue(false));
	const rpcError = (code: number) => Object.assign(new Error(`wallet error ${code}`), { code });

	beforeEach(() => {
		vi.mocked(evm.evmCanBatch).mockReset().mockResolvedValue(false);
		vi.mocked(evm.evmRequestUnlock).mockReset().mockResolvedValue(undefined);
		for (const fn of [
			evm.approveEvmUsdc,
			evm.evmDepositForBurn,
			evm.evmApproveAndBurn,
			evm.evmBatchBurnHash,
		]) {
			vi.mocked(fn).mockClear();
		}
	});

	it('approves and burns in one prompt when the wallet can batch', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		const { updates, last } = await burnOnce();
		expect(evm.evmApproveAndBurn).toHaveBeenCalledTimes(1);
		expect(evm.approveEvmUsdc).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		// The batch id is kept before its outcome is awaited, and dropped once the burn hash is known.
		expect(updates.some((u) => u.sourceBatchId === BATCH_ID && !u.sourceTxHash)).toBe(true);
		expect(last).toMatchObject({ sourceTxHash: BATCHED_HASH });
		expect(last?.sourceBatchId).toBeUndefined();
		expect(updates.map((u) => u.status)).not.toContain('approving');
	});

	it('does not batch when the allowance already covers the burn', async () => {
		vi.mocked(evm.evmCanBatch).mockResolvedValue(true);
		const { last } = await burnOnce();
		expect(evm.evmApproveAndBurn).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
		expect(last?.sourceTxHash).toBe(BURN_HASH);
	});

	it('goes the two-transaction way when the user keeps the account as it is', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmApproveAndBurn).mockRejectedValueOnce(rpcError(5750));
		const { updates, last } = await burnOnce();
		expect(evm.approveEvmUsdc).toHaveBeenCalledTimes(1);
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
		expect(updates.map((u) => u.status)).toContain('approving');
		expect(last).toMatchObject({ sourceTxHash: BURN_HASH });
		expect(last?.sourceBatchId).toBeUndefined();
	});

	const lockedError = () =>
		Object.assign(new Error('An internal error was received.'), {
			code: -32603,
			cause: Object.assign(
				new Error(
					'KeyringController - The operation cannot be completed while the controller is locked.',
				),
				{ code: -32603 },
			),
		});

	it('opens a locked wallet to be unlocked and sends the batch again, as one transaction', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmApproveAndBurn).mockRejectedValueOnce(lockedError());
		const { updates, last } = await burnOnce();
		expect(evm.evmRequestUnlock).toHaveBeenCalledTimes(1);
		expect(evm.evmApproveAndBurn).toHaveBeenCalledTimes(2);
		expect(vi.mocked(evm.evmRequestUnlock).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(evm.evmApproveAndBurn).mock.invocationCallOrder[1],
		);
		expect(evm.approveEvmUsdc).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		expect(updates.map((u) => u.status)).not.toContain('approving');
		expect(last).toMatchObject({ sourceTxHash: BATCHED_HASH });
	});

	it('stops when the user closes the unlock screen, without sending anything', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmApproveAndBurn).mockRejectedValueOnce(lockedError());
		vi.mocked(evm.evmRequestUnlock).mockRejectedValueOnce(rpcError(4001));
		const { error, last } = await burnOnce();
		expect(error).toBeInstanceOf(Error);
		expect(evm.evmApproveAndBurn).toHaveBeenCalledTimes(1);
		expect(evm.approveEvmUsdc).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		expect(last).toMatchObject({ status: 'failed' });
		expect(last?.sourceBatchId).toBeUndefined();
	});

	it('goes the two-transaction way when the wallet is still locked after the unlock', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmApproveAndBurn)
			.mockRejectedValueOnce(lockedError())
			.mockRejectedValueOnce(lockedError());
		const { updates, last } = await burnOnce();
		expect(evm.evmRequestUnlock).toHaveBeenCalledTimes(1);
		expect(evm.approveEvmUsdc).toHaveBeenCalledTimes(1);
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
		expect(updates.map((u) => u.status)).toContain('approving');
		expect(last).toMatchObject({ sourceTxHash: BURN_HASH });
		expect(last?.sourceBatchId).toBeUndefined();
	});

	it('does not ask to unlock when the batch is turned down for another reason', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmApproveAndBurn).mockRejectedValueOnce(rpcError(5750));
		await burnOnce();
		expect(evm.evmRequestUnlock).not.toHaveBeenCalled();
		expect(evm.approveEvmUsdc).toHaveBeenCalledTimes(1);
	});

	it('stops when the user refuses to sign, without asking again', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmApproveAndBurn).mockRejectedValueOnce(rpcError(4001));
		const { error, last } = await burnOnce();
		expect(error).toBeInstanceOf(Error);
		expect(evm.approveEvmUsdc).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		expect(last).toMatchObject({ status: 'failed' });
		expect(last?.sourceBatchId).toBeUndefined();
	});

	it('fails a batch that did not go through, so it can be tried again', async () => {
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		vi.mocked(evm.evmCanBatch).mockResolvedValueOnce(true);
		vi.mocked(evm.evmBatchBurnHash).mockResolvedValueOnce(null);
		const { error, last } = await burnOnce();
		expect(error).toBeInstanceOf(TransactionRevertedError);
		expect(last).toMatchObject({ status: 'failed' });
		expect(last?.sourceBatchId).toBeUndefined();
		expect(last?.sourceTxHash).toBeUndefined();
	});

	it('takes the burn of a batch sent before, instead of burning again', async () => {
		const { last } = await burnOnce({ status: 'burning', sourceBatchId: BATCH_ID });
		expect(evm.evmBatchBurnHash).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			BATCH_ID,
		);
		expect(evm.evmApproveAndBurn).not.toHaveBeenCalled();
		expect(evm.approveEvmUsdc).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		expect(last).toMatchObject({ sourceTxHash: BATCHED_HASH });
		expect(last?.sourceBatchId).toBeUndefined();
	});

	it('burns again only once the wallet says the earlier batch failed', async () => {
		vi.mocked(evm.evmBatchBurnHash).mockResolvedValueOnce(null);
		const { last } = await burnOnce({ status: 'failed', sourceBatchId: BATCH_ID });
		expect(evm.evmDepositForBurn).toHaveBeenCalledTimes(1);
		expect(last).toMatchObject({ sourceTxHash: BURN_HASH });
		expect(last?.sourceBatchId).toBeUndefined();
	});

	it('keeps the batch and burns nothing while the wallet cannot say what became of it', async () => {
		vi.mocked(evm.evmBatchBurnHash).mockRejectedValueOnce(rpcError(5730));
		const { error, last } = await burnOnce({ status: 'failed', sourceBatchId: BATCH_ID });
		expect(error).toBeInstanceOf(Error);
		expect(evm.evmApproveAndBurn).not.toHaveBeenCalled();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		expect(last).toMatchObject({ status: 'failed', sourceBatchId: BATCH_ID });
	});
});

describe('a kit that is torn down while an approval is pending', () => {
	it('does not go on to ask for the burn', async () => {
		vi.mocked(evm.evmDepositForBurn).mockClear();
		vi.mocked(evm.getEvmUsdcAllowance).mockResolvedValueOnce(0n);
		const controller = new AbortController();
		// The approval is mined after the host has destroyed the kit.
		vi.mocked(evm.approveEvmUsdc).mockImplementationOnce(async () => {
			controller.abort(new Error('destroyed'));
			return BURN_HASH;
		});
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(record({}), {
				dAppKit: suiDAppKit().dAppKit,
				wallets: evmWallets(),
				iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
				chains,
				signal: controller.signal,
				onUpdate: (t) => updates.push(t),
			}),
		).rejects.toThrow('destroyed');
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
		// Aborted, not failed: the record is left as it was for whoever resumes it.
		expect(updates.map((u) => u.status)).toEqual(['approving']);
	});
});

describe('a claim on Sui', () => {
	const claimable = () =>
		record({
			status: 'readyToMint',
			sourceTxHash: BURN_HASH,
			message: message(BigInt(Date.now() + 3_600_000)),
			attestation: `0x${'11'.repeat(65)}`,
		});
	const context = (dAppKit: AnyDAppKit, updates: TransferRecord[] = []) => ({
		dAppKit,
		wallets: evmWallets(),
		iris: new IrisClient('mainnet', { fetch: vi.fn<typeof fetch>() }),
		chains,
		onUpdate: (t: TransferRecord) => updates.push(t),
	});
	/** What the transmitter's `is_nonce_used` view returns, as a simulation result. */
	const nonceIs = (used: boolean) =>
		vi.fn(async () => ({
			commandResults: [{ returnValues: [{ bcs: new Uint8Array([used ? 1 : 0]) }] }],
		}));

	it('keeps its digest when the wait that follows fails', async () => {
		// The message is spent once the claim executes. Losing the digest here left a transfer
		// that could only ever fail: every later claim met a nonce that was already used.
		const { dAppKit } = suiDAppKit({
			core: { waitForTransaction: vi.fn(async () => Promise.reject(new Error('node says no'))) },
		});
		const updates: TransferRecord[] = [];
		const result = await runTransfer(claimable(), context(dAppKit, updates));
		expect(result).toMatchObject({ status: 'complete', destinationTxHash: SUI_DIGEST });
		// Recorded while the claim was still in progress, not only at the end.
		expect(updates.find((u) => u.destinationTxHash)?.status).toBe('minting');
	});

	it('asks the wallet at once on a Claim press, with nothing awaited first', async () => {
		// A Sui wallet that signs in a window of its own can only open it while the press is
		// still being handled. A lookup awaited first, and the browser may refuse the window.
		const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
			core: { simulateTransaction: nonceIs(false) },
		});
		const run = runTransfer(claimable(), context(dAppKit));
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		expect((await run).status).toBe('complete');
	});

	it('is completed, not failed, when it turns out to have been claimed already', async () => {
		// From another device, or by someone who submitted it for the recipient.
		const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
			core: { simulateTransaction: nonceIs(true) },
		});
		signAndExecuteTransaction.mockResolvedValueOnce({
			$kind: 'FailedTransaction',
			FailedTransaction: { status: { error: { message: 'MoveAbort: nonce already used' } } },
		} as never);
		const updates: TransferRecord[] = [];
		const result = await runTransfer(claimable(), context(dAppKit, updates));
		expect(result.status).toBe('complete');
		expect(updates.some((u) => u.status === 'failed')).toBe(false);
	});

	describe('following the attestation by itself, minutes after anyone pressed anything', () => {
		const attested = () => ({
			status: 'complete',
			message: message(BigInt(Date.now() + 3_600_000)),
			attestation: `0x${'11'.repeat(65)}`,
		});
		const waiting = () =>
			record({ status: 'attesting', sourceTxHash: BURN_HASH, sourceConfirmed: true });
		const afterAttestation = (dAppKit: AnyDAppKit, updates: TransferRecord[] = []) => ({
			...context(dAppKit, updates),
			iris: new IrisClient('mainnet', {
				fetch: vi.fn<typeof fetch>(async () => json(200, { messages: [attested()] })),
			}),
			pollIntervalMs: 1,
		});

		it('is not sent when the chain says the message was already claimed', async () => {
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(true) },
			});
			const result = await runTransfer(waiting(), afterAttestation(dAppKit));
			expect(result.status).toBe('complete');
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		it('waits at Claim when the browser will not open the wallet window', async () => {
			// Nobody pressed anything, so a wallet that signs in its own window is refused one.
			// That is not a failure of the transfer: a press on Claim will open it.
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			signAndExecuteTransaction.mockRejectedValueOnce(new Error('Failed to open new window'));
			const updates: TransferRecord[] = [];
			const result = await runTransfer(waiting(), afterAttestation(dAppKit, updates));
			expect(result.status).toBe('readyToMint');
			expect(result.error).toBeUndefined();
			expect(updates.some((u) => u.status === 'failed')).toBe(false);
		});
	});

	it('says to allow pop-ups when the window is refused on a Claim press', async () => {
		const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
			core: { simulateTransaction: nonceIs(false) },
		});
		signAndExecuteTransaction.mockRejectedValueOnce(new Error('Failed to open new window'));
		const updates: TransferRecord[] = [];
		await expect(runTransfer(claimable(), context(dAppKit, updates))).rejects.toThrow();
		expect(updates.at(-1)).toMatchObject({
			status: 'failed',
			error:
				"Your browser blocked the wallet's window. Allow pop-ups for this site, then try again.",
		});
	});

	it('is sent when the message has not been claimed, or the lookup cannot be made', async () => {
		for (const simulateTransaction of [
			nonceIs(false),
			vi.fn(async () => Promise.reject(new Error('no'))),
		]) {
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({ core: { simulateTransaction } });
			const result = await runTransfer(claimable(), context(dAppKit));
			expect(result.status).toBe('complete');
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		}
	});

	describe("through the host's executor", () => {
		const HOST_DIGEST = '8yW3bnTb1bvW9WqZBb8YjVt1g1q7RkFzvVr2nEwqM9Lz';
		const executor = () =>
			vi.fn(async (_request: SuiExecutionRequest) => ({
				$kind: 'Transaction' as const,
				Transaction: { digest: HOST_DIGEST } as never,
			}));
		/** What the SDK returns for a transaction that ran and aborted. */
		const aborted = () =>
			vi.fn(async (_request: SuiExecutionRequest) => ({
				$kind: 'FailedTransaction' as const,
				FailedTransaction: {
					digest: HOST_DIGEST,
					status: { success: false, error: { message: 'MoveAbort in the CCTP package' } },
				} as never,
			}));

		it('is signed and executed by the host instead of the wallet, and keeps its digest', async () => {
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			const executeSuiTransaction = executor();
			const run = runTransfer(claimable(), { ...context(dAppKit), executeSuiTransaction });
			// Called inside the press, like a wallet.
			expect(executeSuiTransaction).toHaveBeenCalledTimes(1);
			expect(await run).toMatchObject({ status: 'complete', destinationTxHash: HOST_DIGEST });
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			const request = executeSuiTransaction.mock.calls[0]![0];
			expect(request).toMatchObject({ kind: 'claim', network: 'mainnet', transfer: { id: 't' } });
			expect(request.transaction.getData().sender).toBe(SUI_ADDRESS);
		});

		it('needs no connected wallet, since anyone may submit the claim', async () => {
			const { dAppKit } = suiDAppKit({ account: null });
			const executeSuiTransaction = executor();
			const result = await runTransfer(claimable(), { ...context(dAppKit), executeSuiTransaction });
			expect(result.status).toBe('complete');
			expect(executeSuiTransaction.mock.calls[0]![0].transaction.getData().sender).toBeNull();
			await expect(runTransfer(claimable(), context(dAppKit))).rejects.toThrow(
				'Connect a Sui wallet to claim.',
			);
		});

		it('fails, and can be claimed again, when the claim ran and aborted', async () => {
			const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
			const updates: TransferRecord[] = [];
			await expect(
				runTransfer(claimable(), {
					...context(dAppKit, updates),
					executeSuiTransaction: aborted(),
				}),
			).rejects.toThrow('MoveAbort in the CCTP package');
			// Not complete, and no digest that would make it look claimed.
			expect(updates.at(-1)).toMatchObject({ status: 'failed' });
			expect(updates.some((t) => t.destinationTxHash || t.status === 'complete')).toBe(false);
			expect(updates.at(-1)!.attestation).toBeTruthy();
		});

		const suiBurn = () =>
			record({ from: 'sui', to: 'ethereum', sender: SUI_ADDRESS, recipient: EVM_ADDRESS });
		const attested = () =>
			new IrisClient('mainnet', {
				fetch: vi.fn<typeof fetch>(async () =>
					json(200, {
						messages: [
							{ status: 'complete', message: message(0n), attestation: `0x${'bb'.repeat(65)}` },
						],
					}),
				),
			});

		it('burns through the host too, from the connected wallet, and keeps its digest', async () => {
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit();
			const executeSuiTransaction = executor();
			const result = await runTransfer(suiBurn(), {
				dAppKit,
				wallets: evmWallets(),
				iris: attested(),
				chains,
				executeSuiTransaction,
				stopAfterAttestation: true,
				pollIntervalMs: 1,
				onUpdate: () => undefined,
			});
			expect(result).toMatchObject({ status: 'readyToMint', sourceTxHash: HOST_DIGEST });
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			const request = executeSuiTransaction.mock.calls[0]![0];
			expect(request).toMatchObject({ kind: 'burn', network: 'mainnet' });
			expect(request.transaction.getData().sender).toBe(SUI_ADDRESS);
		});

		it('keeps no burn hash when the burn ran and aborted, so it can be tried again', async () => {
			const updates: TransferRecord[] = [];
			const iris = attested();
			await expect(
				runTransfer(suiBurn(), {
					dAppKit: suiDAppKit().dAppKit,
					wallets: evmWallets(),
					iris,
					chains,
					executeSuiTransaction: aborted(),
					onUpdate: (t: TransferRecord) => updates.push(t),
				}),
			).rejects.toThrow('MoveAbort in the CCTP package');
			expect(updates.at(-1)).toMatchObject({ status: 'failed' });
			expect(updates.some((t) => t.sourceTxHash)).toBe(false);
		});
	});

	describe('through a sponsor', () => {
		const BASE_URL = 'https://claimer.example';
		const SERVICE_DIGEST = '5sNhJ1QkBXPyZ7pWqtTbvNfmT2pQk4cZkVjRwGnYdE9x';
		const HEALTHY = { ok: true, dryRun: false };
		const DENYLIST = { sourceDomains: [{ domain: 10, name: 'Unichain' }] };
		const claimedByService = () => json(200, { status: 'claimed', digest: SERVICE_DIGEST });
		const refused = () => json(422, { status: 'ineligible', reason: 'below_minimum' });

		/** The first lookup finds nothing, and every read after it finds the claim. */
		const unusedUntilClaimed = () =>
			vi.fn().mockImplementationOnce(nonceIs(false)).mockImplementation(nonceIs(true));

		/** Claims are answered in turn, repeating the last answer; its waits take no time. */
		function sponsorSays(
			claims: (Response | Error)[],
			service: { health?: Response | Error; denylist?: Response | Error } = {},
		) {
			const sponsorFetch = vi.fn<typeof fetch>(async (input) => {
				const url = String(input);
				const answer = url.endsWith('/api/health')
					? (service.health ?? json(200, HEALTHY))
					: url.endsWith('/api/denylist')
						? (service.denylist ?? json(200, DENYLIST))
						: claims.length > 1
							? claims.shift()!
							: claims[0]!;
				if (answer instanceof Error) throw answer;
				return answer.clone();
			});
			const sponsor = new SponsorClient({
				baseUrl: BASE_URL,
				fetch: sponsorFetch,
				sleep: async () => undefined,
			});
			const posts = () =>
				sponsorFetch.mock.calls.filter(([url]) => String(url).endsWith('/api/claim'));
			return { sponsor, sponsorFetch, posts };
		}
		const sponsored = (
			dAppKit: AnyDAppKit,
			sponsor?: SponsorClient,
			updates?: TransferRecord[],
		): TransferContext => ({
			...context(dAppKit, updates),
			sponsor,
			nonceRetryMs: 1,
		});
		const attested = () => ({
			status: 'complete',
			message: message(BigInt(Date.now() + 3_600_000)),
			attestation: `0x${'11'.repeat(65)}`,
		});
		/** The run that follows the attestation: it starts with no attestation in hand. */
		const follow = (ctx: TransferContext, over: Partial<TransferRecord> = {}) =>
			runTransfer(
				record({ status: 'attesting', sourceTxHash: BURN_HASH, sourceConfirmed: true, ...over }),
				{
					...ctx,
					iris: new IrisClient('mainnet', {
						fetch: vi.fn<typeof fetch>(async () => json(200, { messages: [attested()] })),
					}),
					pollIntervalMs: 1,
				},
			);
		const resume = (ctx: TransferContext, over: Partial<TransferRecord> = {}) =>
			runTransfer({ ...claimable(), ...over }, { ...ctx, stopAfterAttestation: true });

		it('sends the message and attestation as the record holds them', async () => {
			const { sponsor, posts } = sponsorSays([claimedByService()]);
			const { dAppKit } = suiDAppKit({ core: { simulateTransaction: unusedUntilClaimed() } });
			const start = claimable();
			await runTransfer(start, { ...sponsored(dAppKit, sponsor), stopAfterAttestation: true });
			expect(posts()).toHaveLength(1);
			const [url, init] = posts()[0]!;
			expect(url).toBe(`${BASE_URL}/api/claim`);
			expect(init!.method).toBe('POST');
			expect(init!.headers).toEqual({ 'content-type': 'text/plain;charset=UTF-8' });
			expect(JSON.parse(init!.body as string)).toEqual({
				message: start.message,
				attestation: start.attestation,
			});
		});

		it('completes with the service digest after 429 twice, and the wallet is never asked', async () => {
			const { sponsor, posts } = sponsorSays([json(429, {}), json(429, {}), claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: unusedUntilClaimed() },
			});
			const updates: TransferRecord[] = [];
			const result = await follow(sponsored(dAppKit, sponsor, updates));
			expect(posts()).toHaveLength(3);
			expect(result).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
			expect(result.completedAt).toBeTypeOf('number');
			expect(result.sponsorClaim).toBeUndefined();
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		it('asks the wallet once after a rejected fetch four times', async () => {
			const { sponsor, posts } = sponsorSays([new TypeError('Failed to fetch')]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			const result = await follow(sponsored(dAppKit, sponsor));
			expect(posts()).toHaveLength(4);
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			expect(result).toMatchObject({
				status: 'complete',
				destinationTxHash: SUI_DIGEST,
				sponsorClaim: 'unavailable',
			});
		});

		it('honours Retry-After on the run: 80 s is waited out, 100 s gives up without waiting', async () => {
			const waits: number[] = [];
			const service = (header: string) => {
				const claims = [
					new Response('{}', { status: 429, headers: { 'retry-after': header } }),
					claimedByService(),
				];
				const sponsorFetch = vi.fn<typeof fetch>(async (input) => {
					const url = String(input);
					if (url.endsWith('/api/health')) return json(200, HEALTHY);
					if (url.endsWith('/api/denylist')) return json(200, DENYLIST);
					return claims.shift()!;
				});
				return new SponsorClient({
					baseUrl: BASE_URL,
					fetch: sponsorFetch,
					sleep: async (ms) => void waits.push(ms),
				});
			};
			const first = suiDAppKit({ core: { simulateTransaction: unusedUntilClaimed() } });
			const waited = await follow(sponsored(first.dAppKit, service('80')));
			expect(waited).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
			expect(first.signAndExecuteTransaction).not.toHaveBeenCalled();
			expect(waits).toEqual([80_000]);

			waits.length = 0;
			const second = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
			const gaveUp = await follow(sponsored(second.dAppKit, service('100')));
			expect(waits).toEqual([]);
			expect(second.signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			expect(gaveUp.sponsorClaim).toBe('unavailable');
		});

		it('rejects the run, and never asks the wallet, when aborted between retries', async () => {
			const controller = new AbortController();
			const sponsorFetch = vi.fn<typeof fetch>(async (input) => {
				const url = String(input);
				if (url.endsWith('/api/health')) return json(200, HEALTHY);
				if (url.endsWith('/api/denylist')) return json(200, DENYLIST);
				return json(429, {});
			});
			const sponsor = new SponsorClient({
				baseUrl: BASE_URL,
				fetch: sponsorFetch,
				sleep: (ms, signal) => {
					const waiting = sleep(ms, signal);
					controller.abort(new Error('destroyed'));
					return waiting;
				},
			});
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			const updates: TransferRecord[] = [];
			await expect(
				follow({ ...sponsored(dAppKit, sponsor, updates), signal: controller.signal }),
			).rejects.toThrow('destroyed');
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			// Aborted, not failed: the record is left as it was for whoever resumes it.
			expect(updates.some((u) => u.status === 'failed')).toBe(false);
			expect(updates.at(-1)).toMatchObject({ status: 'minting', sponsorClaim: 'pending' });
		});

		it('never asks the wallet when aborted while the nonce is read after giving up', async () => {
			const controller = new AbortController();
			const { sponsor } = sponsorSays([refused()]);
			let reads = 0;
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: {
					// The read after the "already claimed?" lookup never answers.
					simulateTransaction: vi.fn(() => {
						reads += 1;
						if (reads === 1) return nonceIs(false)();
						controller.abort(new Error('destroyed'));
						return new Promise(() => undefined);
					}),
				},
			});
			await expect(
				follow({ ...sponsored(dAppKit, sponsor), signal: controller.signal }),
			).rejects.toThrow('destroyed');
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		it('does not complete on the word of the service: the chain has to agree', async () => {
			// The service says it claimed. The nonce says otherwise, so the USDC is not there, and
			// calling this complete would leave someone with a finished card and no funds.
			const { sponsor, posts } = sponsorSays([claimedByService()]);
			const simulateTransaction = nonceIs(false);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({ core: { simulateTransaction } });
			const updates: TransferRecord[] = [];
			const result = await follow(sponsored(dAppKit, sponsor, updates));
			expect(posts()).toHaveLength(1);
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			// It was read more than once: a node can lag behind a claim that just executed.
			expect(simulateTransaction.mock.calls.length).toBeGreaterThan(2);
			// Complete only from the wallet's claim, and the service's digest appears nowhere.
			expect(result).toMatchObject({ status: 'complete', destinationTxHash: SUI_DIGEST });
			expect(updates.some((u) => u.destinationTxHash === SERVICE_DIGEST)).toBe(false);
			expect(updates.filter((u) => u.status === 'complete')).toHaveLength(1);
			expect(updates.at(-1)!.sponsorClaim).toBe('unavailable');
		});

		it('checks the chain even where the "already claimed?" lookup is turned off', async () => {
			const { sponsor } = sponsorSays([claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			const result = await follow({ ...sponsored(dAppKit, sponsor), checkNonce: false });
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			expect(result.destinationTxHash).toBe(SUI_DIGEST);
		});

		it('does not complete when the nonce cannot be read at all', async () => {
			const { sponsor } = sponsorSays([claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: vi.fn(async () => Promise.reject(new Error('no'))) },
			});
			const result = await follow(sponsored(dAppKit, sponsor));
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			expect(result.destinationTxHash).toBe(SUI_DIGEST);
		});

		it('waits for a node that lags behind the claim', async () => {
			const { sponsor } = sponsorSays([claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: {
					simulateTransaction: vi
						.fn()
						.mockImplementationOnce(nonceIs(false)) // the "already claimed?" lookup
						.mockImplementationOnce(nonceIs(false))
						.mockImplementationOnce(async () => Promise.reject(new Error('lagging')))
						.mockImplementation(nonceIs(true)),
				},
			});
			const result = await follow(sponsored(dAppKit, sponsor));
			expect(result).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		it('completes with no digest and no wallet on already_claimed with the nonce used', async () => {
			const { sponsor } = sponsorSays([json(200, { status: 'already_claimed' })]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: unusedUntilClaimed() },
			});
			const result = await follow(sponsored(dAppKit, sponsor));
			expect(result.status).toBe('complete');
			expect(result.destinationTxHash).toBeUndefined();
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		it('completes with no wallet when it gave up but the nonce now reads used', async () => {
			// An attempt that timed out and landed all the same.
			const { sponsor } = sponsorSays([json(503, { status: 'blocked', reason: 'paused' })]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: unusedUntilClaimed() },
			});
			const result = await follow(sponsored(dAppKit, sponsor));
			expect(result.status).toBe('complete');
			expect(result.destinationTxHash).toBeUndefined();
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		describe('when it does not apply to the route', () => {
			it('sends a denied source to the wallet with no request and no "pending"', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				await sponsor.status();
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const updates: TransferRecord[] = [];
				const result = await follow(sponsored(dAppKit, sponsor, updates), { from: 'unichain' });
				expect(posts()).toHaveLength(0);
				expect(updates.some((u) => u.sponsorClaim !== undefined)).toBe(false);
				expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
				expect(result.destinationTxHash).toBe(SUI_DIGEST);
			});

			it('finds a denied source out when the denylist had not been read', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const updates: TransferRecord[] = [];
				const result = await follow(sponsored(dAppKit, sponsor, updates), { from: 'unichain' });
				expect(posts()).toHaveLength(0);
				expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
				// Marked before the status was known, and put right once it was: the sponsor did not
				// fail at anything, so there is nothing to tell the user or to try again.
				expect(updates.some((u) => u.sponsorClaim === 'pending')).toBe(true);
				expect(updates.some((u) => u.sponsorClaim === 'unavailable')).toBe(false);
				expect(result.sponsorClaim).toBeUndefined();
			});

			it('finds a denied source out on a resumed run too, and stops at Claim', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await resume(sponsored(dAppKit, sponsor), { from: 'unichain' });
				expect(posts()).toHaveLength(0);
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
				expect(result.status).toBe('readyToMint');
				expect(result.sponsorClaim).toBeUndefined();
			});

			it.each([
				['answers 503', json(503, { ok: false, error: 'gas' })],
				['is unreachable', new TypeError('Failed to fetch')],
				['is in dry-run mode', json(200, { ok: true, dryRun: true })],
			])('asks the wallet, with no request, when health %s', async (_name, health) => {
				const { sponsor, posts } = sponsorSays([claimedByService()], { health });
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await follow(sponsored(dAppKit, sponsor));
				expect(posts()).toHaveLength(0);
				expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
				expect(result).toMatchObject({ status: 'complete', sponsorClaim: 'unavailable' });
			});

			it('asks the wallet, with no request, when the denylist cannot be read', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()], {
					denylist: new TypeError('Failed to fetch'),
				});
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await follow(sponsored(dAppKit, sponsor));
				expect(posts()).toHaveLength(0);
				expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
				expect(result.sponsorClaim).toBe('unavailable');
			});
		});

		describe('telling a refusal from unavailability on the record', () => {
			const atClaim = async (claims: (Response | Error)[], health?: Response | Error) => {
				const { sponsor } = sponsorSays(claims, { health });
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				return (await resume(sponsored(dAppKit, sponsor))).sponsorClaim;
			};

			it('a 422 is refused', async () => {
				expect(await atClaim([refused()])).toBe('refused');
			});

			it('a health 503 is unavailable', async () => {
				const down = json(503, { ok: false, error: 'gas' });
				expect(await atClaim([claimedByService()], down)).toBe('unavailable');
			});

			it('retries that ran out on 429s are unavailable', async () => {
				expect(await atClaim([json(429, {})])).toBe('unavailable');
			});

			it('a 409 is unavailable', async () => {
				expect(await atClaim([json(409, { status: 'expired' })])).toBe('unavailable');
			});

			it('the recipient on the deny list is refused', async () => {
				const denied = json(503, { status: 'blocked', reason: 'denied' });
				expect(await atClaim([denied])).toBe('refused');
			});

			it('any other block is unavailable', async () => {
				const paused = json(503, { status: 'blocked', reason: 'paused' });
				expect(await atClaim([paused])).toBe('unavailable');
			});

			it('a claim the chain does not show is unavailable: a node may only be lagging', async () => {
				expect(await atClaim([claimedByService()])).toBe('unavailable');
			});
		});

		describe('for a message under the minimum', () => {
			/** What a message is worth, as the attested message has it, not as the record does. */
			const small = (amount: bigint, feeExecuted = 0n) => ({
				message: burnMessage({ amount, feeExecuted, expiry: BigInt(Date.now() + 3_600_000) }),
			});

			it('asks the wallet as if there were no sponsor, with no request and no "pending"', async () => {
				const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const updates: TransferRecord[] = [];
				const ctx = {
					...sponsored(dAppKit, sponsor, updates),
					iris: new IrisClient('mainnet', {
						fetch: vi.fn<typeof fetch>(async () =>
							json(200, {
								messages: [{ ...attested(), ...small(99_999n) }],
							}),
						),
					}),
					pollIntervalMs: 1,
				};
				const result = await runTransfer(
					record({ status: 'attesting', sourceTxHash: BURN_HASH, sourceConfirmed: true }),
					ctx,
				);
				expect(sponsorFetch).not.toHaveBeenCalled();
				expect(updates.some((u) => u.sponsorClaim !== undefined)).toBe(false);
				expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
				expect(result).toMatchObject({ status: 'complete', destinationTxHash: SUI_DIGEST });
			});

			it('stops at Claim on a resumed run, touching nothing', async () => {
				const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
				const simulateTransaction = nonceIs(false);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction },
				});
				const updates: TransferRecord[] = [];
				const result = await resume(sponsored(dAppKit, sponsor, updates), small(99_999n));
				expect(result.status).toBe('readyToMint');
				expect(sponsorFetch).not.toHaveBeenCalled();
				expect(simulateTransaction).not.toHaveBeenCalled();
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
				expect(updates).toEqual([]);
			});

			it('goes by what is left after the fee', async () => {
				const under = sponsorSays([claimedByService()]);
				await resume(
					sponsored(
						suiDAppKit({ core: { simulateTransaction: nonceIs(false) } }).dAppKit,
						under.sponsor,
					),
					small(100_099n, 100n),
				);
				expect(under.posts()).toHaveLength(0);

				const exactly = sponsorSays([claimedByService()]);
				await resume(
					sponsored(
						suiDAppKit({ core: { simulateTransaction: unusedUntilClaimed() } }).dAppKit,
						exactly.sponsor,
					),
					small(100_100n, 100n),
				);
				expect(exactly.posts()).toHaveLength(1);
			});

			it('is noticed when a message signed again comes back under it', async () => {
				// Fast messages expire and are signed again, and the fee is Circle's to set each time.
				const expired = burnMessage({ expiry: BigInt(Date.now() - 1_000) });
				const renewed = burnMessage({
					amount: 99_999n,
					expiry: BigInt(Date.now() + 86_400_000),
					fill: 0xcc,
				});
				const iris = new IrisClient('mainnet', {
					fetch: vi.fn<typeof fetch>(async (_input, init) =>
						init?.method === 'POST'
							? json(200, { message: 'ok' })
							: json(200, {
									messages: [
										{ status: 'complete', message: renewed, attestation: `0x${'22'.repeat(65)}` },
									],
								}),
					),
				});
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await resume(
					{ ...sponsored(dAppKit, sponsor), iris, pollIntervalMs: 1 },
					{ message: expired },
				);
				expect(posts()).toHaveLength(0);
				expect(result).toMatchObject({ status: 'readyToMint', message: renewed });
				expect(result.sponsorClaim).toBeUndefined();
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});
		});

		describe('with an executor as well', () => {
			const HOST_DIGEST = '8yW3bnTb1bvW9WqZBb8YjVt1g1q7RkFzvVr2nEwqM9Lz';
			const executor = () =>
				vi.fn(async (_request: SuiExecutionRequest) => ({
					$kind: 'Transaction' as const,
					Transaction: { digest: HOST_DIGEST } as never,
				}));

			it('goes to the sponsor first, and the executor is not called when it claims', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: unusedUntilClaimed() },
				});
				const executeSuiTransaction = executor();
				const result = await follow({ ...sponsored(dAppKit, sponsor), executeSuiTransaction });
				expect(posts()).toHaveLength(1);
				expect(result).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
				expect(executeSuiTransaction).not.toHaveBeenCalled();
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('calls the executor once, and not the wallet, when the sponsor gives up', async () => {
				const { sponsor, posts } = sponsorSays([refused()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const order: string[] = [];
				const executeSuiTransaction = vi.fn(async (_request: SuiExecutionRequest) => {
					order.push(`executor after ${posts().length} request`);
					return {
						$kind: 'Transaction' as const,
						Transaction: { digest: HOST_DIGEST } as never,
					};
				});
				const result = await follow({ ...sponsored(dAppKit, sponsor), executeSuiTransaction });
				expect(order).toEqual(['executor after 1 request']);
				expect(executeSuiTransaction).toHaveBeenCalledTimes(1);
				expect(executeSuiTransaction.mock.calls[0]![0].kind).toBe('claim');
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
				expect(result).toMatchObject({ status: 'complete', destinationTxHash: HOST_DIGEST });
			});

			it('leaves the executor alone on a resumed run, as it does the wallet', async () => {
				const { sponsor } = sponsorSays([refused()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				const executeSuiTransaction = executor();
				const result = await resume({ ...sponsored(dAppKit, sponsor), executeSuiTransaction });
				expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'refused' });
				expect(executeSuiTransaction).not.toHaveBeenCalled();
			});

			it('goes straight to the executor on a Claim press', async () => {
				const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				const executeSuiTransaction = executor();
				const run = runTransfer(claimable(), {
					...sponsored(dAppKit, sponsor),
					executeSuiTransaction,
				});
				expect(executeSuiTransaction).toHaveBeenCalledTimes(1);
				await run;
				expect(sponsorFetch).not.toHaveBeenCalled();
			});
		});

		describe('showing the card', () => {
			/** A run held at its first chain read, so what it has written so far can be looked at. */
			function heldAtFirstRead() {
				let answer: (value: unknown) => void = () => undefined;
				const simulateTransaction = vi.fn(
					() => new Promise((resolve) => (answer = resolve)) as never,
				);
				return { simulateTransaction, release: () => answer(nonceIs(true)()) };
			}

			it('marks a run that follows the attestation before the lookup is awaited', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { simulateTransaction, release } = heldAtFirstRead();
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction } });
				const updates: TransferRecord[] = [];
				const run = follow(sponsored(dAppKit, sponsor, updates));
				await vi.waitFor(() => expect(simulateTransaction).toHaveBeenCalled());
				expect(updates.at(-1)).toMatchObject({ status: 'minting', sponsorClaim: 'pending' });
				release();
				await run;
			});

			it('marks a resumed run before the lookup is awaited, and in the same tick', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { simulateTransaction, release } = heldAtFirstRead();
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction } });
				const updates: TransferRecord[] = [];
				const run = resume(sponsored(dAppKit, sponsor, updates), { status: 'failed' });
				// Nothing has been awaited yet: this is as far as the call itself goes.
				expect(updates.at(-1)).toMatchObject({ status: 'minting', sponsorClaim: 'pending' });
				await vi.waitFor(() => expect(simulateTransaction).toHaveBeenCalled());
				release();
				await run;
			});

			it('does not leave "pending" on a transfer the lookup found claimed', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(true) } });
				const result = await follow(sponsored(dAppKit, sponsor));
				expect(result.status).toBe('complete');
				expect(result.sponsorClaim).toBeUndefined();
				expect(posts()).toHaveLength(0);
			});

			it('clears a "pending" left by a page that went away when Claim is pressed', async () => {
				// Otherwise the card would say the sponsor is at work while the wallet is open.
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				const updates: TransferRecord[] = [];
				const stale = { ...claimable(), status: 'minting', sponsorClaim: 'pending' } as const;
				const run = runTransfer(stale, sponsored(dAppKit, sponsor, updates));
				expect(updates.at(-1)!.sponsorClaim).toBeUndefined();
				await run;
			});

			it('does not stay "pending" on a run that fails at the reattest', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				const updates: TransferRecord[] = [];
				const iris = new IrisClient('mainnet', {
					fetch: vi.fn<typeof fetch>(async () => json(500, { error: 'no' })),
				});
				await expect(
					runTransfer(
						{ ...claimable(), message: message(BigInt(Date.now() - 1_000)) },
						{ ...sponsored(dAppKit, sponsor, updates), iris },
					),
				).rejects.toThrow();
				expect(updates.at(-1)).toMatchObject({ status: 'failed', sponsorClaim: 'unavailable' });
			});
		});

		it('is not held up by a node that never answers the first lookup', async () => {
			vi.useFakeTimers();
			try {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({
					core: {
						simulateTransaction: vi
							.fn()
							.mockImplementationOnce(() => new Promise(() => undefined))
							.mockImplementation(nonceIs(true)),
					},
				});
				const run = follow(sponsored(dAppKit, sponsor));
				await vi.advanceTimersByTimeAsync(7_999);
				expect(posts()).toHaveLength(0);
				await vi.advanceTimersByTimeAsync(1);
				expect(posts()).toHaveLength(1);
				expect((await run).status).toBe('complete');
			} finally {
				vi.useRealTimers();
			}
		});

		describe('recording the digest', () => {
			const used = () => ({ simulateTransaction: unusedUntilClaimed() });

			it('leaves it out when the wait for it fails, which is not fatal', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({
					core: {
						...used(),
						waitForTransaction: vi.fn(async () => Promise.reject(new Error('no'))),
					},
				});
				const result = await follow(sponsored(dAppKit, sponsor));
				expect(result.status).toBe('complete');
				expect(result.destinationTxHash).toBeUndefined();
			});

			it('leaves it out when the transaction it names failed', async () => {
				// The nonce was spent by something else. This digest did not mint anything.
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({
					core: {
						...used(),
						waitForTransaction: vi.fn(async () => ({
							$kind: 'FailedTransaction',
							FailedTransaction: { digest: SERVICE_DIGEST },
						})),
					},
				});
				const result = await follow(sponsored(dAppKit, sponsor));
				expect(result.status).toBe('complete');
				expect(result.destinationTxHash).toBeUndefined();
			});

			it('gives the wait 15 s, and leaves it out when that runs out', async () => {
				vi.useFakeTimers();
				try {
					const { sponsor } = sponsorSays([claimedByService()]);
					const { dAppKit } = suiDAppKit({
						core: { ...used(), waitForTransaction: vi.fn(() => new Promise(() => undefined)) },
					});
					const outcome = follow(sponsored(dAppKit, sponsor));
					await vi.advanceTimersByTimeAsync(15_000);
					const result = await outcome;
					expect(result.status).toBe('complete');
					expect(result.destinationTxHash).toBeUndefined();
				} finally {
					vi.useRealTimers();
				}
			});

			it('gives the SDK no signal: it would need AbortSignal.any for one', async () => {
				// Older Safari lacks it, so the wait would fail every time and lose the digest.
				const waitForTransaction = vi.fn(async () => ({}));
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { ...used(), waitForTransaction } });
				const stop = new AbortController();
				await follow({ ...sponsored(dAppKit, sponsor), signal: stop.signal });
				expect(waitForTransaction).toHaveBeenCalledWith({
					digest: SERVICE_DIGEST,
					timeout: 15_000,
				});
			});

			it('stops waiting at once when the run is aborted', async () => {
				const controller = new AbortController();
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: {
						...used(),
						waitForTransaction: vi.fn(() => {
							controller.abort(new Error('destroyed'));
							return new Promise(() => undefined);
						}),
					},
				});
				await expect(
					follow({ ...sponsored(dAppKit, sponsor), signal: controller.signal }),
				).rejects.toThrow('destroyed');
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});
		});

		describe('when the wallet is asked after all', () => {
			it('waits at Claim when the browser will not open the wallet window', async () => {
				const { sponsor } = sponsorSays([refused()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				signAndExecuteTransaction.mockRejectedValueOnce(new Error('Failed to open new window'));
				const updates: TransferRecord[] = [];
				const result = await follow(sponsored(dAppKit, sponsor, updates));
				expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'refused' });
				expect(result.error).toBeUndefined();
				expect(updates.some((u) => u.status === 'failed')).toBe(false);
			});

			it('ends at failed, with the Claim button, when the user rejects', async () => {
				const { sponsor } = sponsorSays([refused()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				signAndExecuteTransaction.mockRejectedValueOnce(new Error('User rejected the request'));
				const updates: TransferRecord[] = [];
				await expect(follow(sponsored(dAppKit, sponsor, updates))).rejects.toThrow(/rejected/);
				expect(updates.at(-1)).toMatchObject({
					status: 'failed',
					error: 'The request was rejected in the wallet.',
					sponsorClaim: 'refused',
				});
				expect(updates.at(-1)!.attestation).toBeTruthy();
			});
		});

		it('sends the new message and attestation of a press on an expired one', async () => {
			// A press that has already waited for Circle: the wallet's window is lost either way.
			const expired = message(BigInt(Date.now() - 1_000));
			const renewed = message(BigInt(Date.now() + 86_400_000), 0xcc);
			const oldAttestation = `0x${'11'.repeat(65)}`;
			const newAttestation = `0x${'22'.repeat(65)}`;
			const iris = new IrisClient('mainnet', {
				fetch: vi.fn<typeof fetch>(async (_input, init) =>
					init?.method === 'POST'
						? json(200, { message: 'ok' })
						: json(200, {
								messages: [{ status: 'complete', message: renewed, attestation: newAttestation }],
							}),
				),
			});
			const { sponsor, posts } = sponsorSays([claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: unusedUntilClaimed() },
			});
			const result = await runTransfer(
				record({
					status: 'readyToMint',
					sourceTxHash: BURN_HASH,
					message: expired,
					attestation: oldAttestation,
				}),
				{ ...sponsored(dAppKit, sponsor), iris, pollIntervalMs: 1 },
			);
			expect(JSON.parse(posts()[0]![1]!.body as string)).toEqual({
				message: renewed,
				attestation: newAttestation,
			});
			expect(result).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
			expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		});

		it('is left out of a full claim when none is configured', async () => {
			const globalFetch = vi.spyOn(globalThis, 'fetch');
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			const updates: TransferRecord[] = [];
			const result = await follow(sponsored(dAppKit, undefined, updates));
			expect(result.status).toBe('complete');
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			// Not "no fetch at all": earlier tests can still be retrying their RPC reads through it.
			expect(globalFetch.mock.calls.filter(([url]) => /\/api\//.test(String(url)))).toEqual([]);
			expect(updates.some((u) => u.sponsorClaim !== undefined)).toBe(false);
		});

		it('is never called on a Claim press, and the wallet is asked at once', async () => {
			const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			const run = runTransfer(claimable(), sponsored(dAppKit, sponsor));
			expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
			const result = await run;
			expect(result).toMatchObject({ status: 'complete', destinationTxHash: SUI_DIGEST });
			expect(sponsorFetch).not.toHaveBeenCalled();
		});

		it('is not called when a Claim press fails either', async () => {
			const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
			const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
				core: { simulateTransaction: nonceIs(false) },
			});
			signAndExecuteTransaction.mockRejectedValueOnce(new Error('User rejected the request'));
			await expect(runTransfer(claimable(), sponsored(dAppKit, sponsor))).rejects.toThrow();
			expect(sponsorFetch).not.toHaveBeenCalled();
		});

		describe('on a resumed run', () => {
			it('ends at Claim with no error and no wallet when the sponsor gives up', async () => {
				const { sponsor, posts } = sponsorSays([refused()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const updates: TransferRecord[] = [];
				const result = await resume(sponsored(dAppKit, sponsor, updates));
				expect(posts()).toHaveLength(1);
				expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'refused' });
				expect(result.error).toBeUndefined();
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('asks nothing of a sponsor that has refused this transfer', async () => {
				const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
				const simulateTransaction = nonceIs(false);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction },
				});
				const result = await resume(sponsored(dAppKit, sponsor), {
					status: 'failed',
					sponsorClaim: 'refused',
				});
				expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'refused' });
				expect(sponsorFetch).not.toHaveBeenCalled();
				expect(simulateTransaction).not.toHaveBeenCalled();
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('makes one attempt when told to, however the answer could be retried', async () => {
				const { sponsor, posts } = sponsorSays([json(429, {})]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await resume({
					...sponsored(dAppKit, sponsor),
					sponsorSingleAttempt: true,
				});
				expect(posts()).toHaveLength(1);
				expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'unavailable' });
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('never ends at failed, however the sponsor fails', async () => {
				const { sponsor } = sponsorSays([new TypeError('Failed to fetch')]);
				// The chain cannot be read either.
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit();
				const updates: TransferRecord[] = [];
				const result = await resume(sponsored(dAppKit, sponsor, updates), { status: 'failed' });
				expect(result.status).toBe('readyToMint');
				expect(updates.some((u) => u.status === 'failed')).toBe(false);
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('never ends at failed when the sponsor is not available', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()], {
					health: new TypeError('Failed to fetch'),
				});
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await resume(sponsored(dAppKit, sponsor));
				expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'unavailable' });
				expect(posts()).toHaveLength(0);
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('stays at Claim, with no wallet, when the service says claimed and the chain does not', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: nonceIs(false) },
				});
				const result = await resume(sponsored(dAppKit, sponsor));
				expect(result.status).toBe('readyToMint');
				expect(result.destinationTxHash).toBeUndefined();
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('ends complete when the sponsor succeeds', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
					core: { simulateTransaction: unusedUntilClaimed() },
				});
				const result = await resume(sponsored(dAppKit, sponsor));
				expect(result).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
				expect(signAndExecuteTransaction).not.toHaveBeenCalled();
			});

			it('completes without the sponsor when the nonce is already used', async () => {
				const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(true) } });
				const result = await resume(sponsored(dAppKit, sponsor));
				expect(result.status).toBe('complete');
				expect(result.sponsorClaim).toBeUndefined();
				expect(sponsorFetch).not.toHaveBeenCalled();
			});

			describe('with an expired message', () => {
				const expired = () => message(BigInt(Date.now() - 1_000));
				const renewed = message(BigInt(Date.now() + 86_400_000), 0xcc);
				const newAttestation = `0x${'22'.repeat(65)}`;
				const circle = (reattest: () => Response) =>
					new IrisClient('mainnet', {
						fetch: vi.fn<typeof fetch>(async (_input, init) =>
							init?.method === 'POST'
								? reattest()
								: json(200, {
										messages: [
											{ status: 'complete', message: renewed, attestation: newAttestation },
										],
									}),
						),
					});

				it('is signed again, and the new message goes to the sponsor', async () => {
					const { sponsor, posts } = sponsorSays([claimedByService()]);
					const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
						core: { simulateTransaction: unusedUntilClaimed() },
					});
					const updates: TransferRecord[] = [];
					const result = await resume(
						{
							...sponsored(dAppKit, sponsor, updates),
							iris: circle(() => json(200, { message: 'ok' })),
							pollIntervalMs: 1,
						},
						{ message: expired() },
					);
					expect(JSON.parse(posts()[0]![1]!.body as string)).toEqual({
						message: renewed,
						attestation: newAttestation,
					});
					expect(result).toMatchObject({ status: 'complete', destinationTxHash: SERVICE_DIGEST });
					expect(signAndExecuteTransaction).not.toHaveBeenCalled();
					// The card never had a moment with a Claim button on it.
					expect(updates.slice(0, -1).every((u) => u.sponsorClaim === 'pending')).toBe(true);
					expect(updates.some((u) => u.status === 'readyToMint')).toBe(false);
				});

				it('stops at Claim, not failed, when Circle will not sign it again', async () => {
					const { sponsor, posts } = sponsorSays([claimedByService()]);
					const { dAppKit, signAndExecuteTransaction } = suiDAppKit({
						core: { simulateTransaction: nonceIs(false) },
					});
					const updates: TransferRecord[] = [];
					const result = await resume(
						{
							...sponsored(dAppKit, sponsor, updates),
							iris: circle(() => json(500, { error: 'no' })),
						},
						{ message: expired() },
					);
					expect(result).toMatchObject({ status: 'readyToMint', sponsorClaim: 'unavailable' });
					expect(result.error).toBeUndefined();
					expect(updates.some((u) => u.status === 'failed')).toBe(false);
					expect(posts()).toHaveLength(0);
					expect(signAndExecuteTransaction).not.toHaveBeenCalled();
				});

				it('does not leave the card at "Claiming…" for an attestation that never comes', async () => {
					vi.useFakeTimers();
					try {
						const { sponsor, posts } = sponsorSays([claimedByService()]);
						const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
						const old = `0x${'11'.repeat(65)}`;
						const stale = expired();
						const outcome = resume(
							{
								...sponsored(dAppKit, sponsor),
								iris: new IrisClient('mainnet', {
									fetch: vi.fn<typeof fetch>(async (_input, init) =>
										init?.method === 'POST'
											? json(200, { message: 'ok' })
											: json(200, {
													messages: [{ status: 'complete', message: stale, attestation: old }],
												}),
									),
								}),
							},
							{ message: stale, attestation: old },
						);
						await vi.advanceTimersByTimeAsync(130_000);
						await expect(outcome).resolves.toMatchObject({
							status: 'readyToMint',
							sponsorClaim: 'unavailable',
						});
						expect(posts()).toHaveLength(0);
					} finally {
						vi.useRealTimers();
					}
				});
			});

			it('leaves a stored message it cannot read at Claim', async () => {
				const { sponsor } = sponsorSays([claimedByService()]);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				const result = await resume(sponsored(dAppKit, sponsor), { message: '0x1234' });
				expect(result.status).toBe('readyToMint');
				expect(result.error).toBeUndefined();
			});

			it('stays off the destination chain with no sponsor, as it always has', async () => {
				const simulateTransaction = nonceIs(true);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction } });
				const result = await resume(sponsored(dAppKit));
				expect(result.status).toBe('readyToMint');
				expect(simulateTransaction).not.toHaveBeenCalled();
			});

			it('stays off the destination chain for a denied source', async () => {
				const { sponsor, posts } = sponsorSays([claimedByService()]);
				await sponsor.status();
				const simulateTransaction = nonceIs(true);
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction } });
				const updates: TransferRecord[] = [];
				const result = await resume(sponsored(dAppKit, sponsor, updates), { from: 'unichain' });
				expect(result.status).toBe('readyToMint');
				expect(simulateTransaction).not.toHaveBeenCalled();
				expect(posts()).toHaveLength(0);
				expect(updates).toEqual([]);
			});

			it('rejects, leaving the record for the next page, when aborted', async () => {
				const controller = new AbortController();
				const sponsorFetch = vi.fn<typeof fetch>((input) =>
					String(input).endsWith('/api/claim')
						? new Promise((_resolve, reject) => {
								controller.signal.addEventListener('abort', () => reject(controller.signal.reason));
							})
						: Promise.resolve(
								json(200, String(input).endsWith('/api/health') ? HEALTHY : DENYLIST),
							),
				);
				const sponsor = new SponsorClient({ baseUrl: BASE_URL, fetch: sponsorFetch });
				const { dAppKit } = suiDAppKit({ core: { simulateTransaction: nonceIs(false) } });
				const updates: TransferRecord[] = [];
				const outcome = resume({
					...sponsored(dAppKit, sponsor, updates),
					signal: controller.signal,
				});
				await vi.waitFor(() => expect(sponsorFetch).toHaveBeenCalledTimes(3));
				controller.abort(new Error('destroyed'));
				await expect(outcome).rejects.toThrow('destroyed');
				expect(updates.map((u) => u.status)).toEqual(['minting']);
			});
		});

		describe('on another destination', () => {
			const outbound = (to: 'base' | 'solana', recipient: string) => ({
				from: 'sui' as const,
				to,
				sender: SUI_ADDRESS,
				recipient,
				sourceConfirmed: true,
				sourceTxHash: SUI_DIGEST,
				maxFee: '0',
			});
			const irisAttests = () =>
				new IrisClient('mainnet', {
					fetch: vi.fn<typeof fetch>(async () =>
						json(200, {
							messages: [
								{ status: 'complete', message: message(0n), attestation: `0x${'bb'.repeat(65)}` },
							],
						}),
					),
				});
			const solanaRecipient = Keypair.generate().publicKey.toBase58();
			const destinations = [
				['EVM', outbound('base', EVM_ADDRESS)],
				['Solana', outbound('solana', solanaRecipient)],
			] as const;

			it.each(destinations)('%s: a resumed run stops at Claim as before', async (_name, over) => {
				const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
				const result = await runTransfer(
					record({
						...over,
						status: 'readyToMint',
						message: message(0n),
						attestation: `0x${'bb'.repeat(65)}`,
					}),
					{ ...sponsored(suiDAppKit().dAppKit, sponsor), stopAfterAttestation: true },
				);
				expect(result.status).toBe('readyToMint');
				expect(sponsorFetch).not.toHaveBeenCalled();
			});

			it.each(destinations)(
				'%s: the run after the attestation asks no sponsor',
				async (_name, over) => {
					const { sponsor, sponsorFetch } = sponsorSays([claimedByService()]);
					const updates: TransferRecord[] = [];
					// No wallet on that chain in this test, so the claim stops there, past the sponsor.
					await expect(
						runTransfer(record({ ...over, status: 'attesting' }), {
							...sponsored(suiDAppKit().dAppKit, sponsor, updates),
							checkNonce: false,
							iris: irisAttests(),
							pollIntervalMs: 1,
							wallets: async () =>
								({
									evm: { getWalletClient: () => Promise.reject(new Error('no wallet')) },
									solana: { getAccount: () => null },
								}) as unknown as WalletAdapters,
						}),
					).rejects.toThrow();
					expect(sponsorFetch).not.toHaveBeenCalled();
					expect(updates.some((u) => u.sponsorClaim !== undefined)).toBe(false);
				},
			);
		});
	});
});

describe('a burn that was sent but not yet seen on its chain', () => {
	const circleKnowsNothing = () =>
		new IrisClient('mainnet', {
			fetch: vi.fn<typeof fetch>(async () => json(404, { error: 'not found' })),
		});
	const circleAttests = () =>
		new IrisClient('mainnet', {
			fetch: vi.fn<typeof fetch>(async () =>
				json(200, {
					messages: [
						{ status: 'complete', message: message(0n), attestation: `0x${'bb'.repeat(65)}` },
					],
				}),
			),
		});
	/** As a reload leaves it: the hash is recorded, the chain was never heard from. */
	const sentNotConfirmed = (over: Partial<TransferRecord> = {}) =>
		record({ status: 'burning', sourceTxHash: BURN_HASH, ...over });
	const context = (iris: IrisClient, updates: TransferRecord[] = []) => ({
		dAppKit: suiDAppKit().dAppKit,
		wallets: evmWallets(),
		iris,
		chains,
		// What resuming on load passes: it must not need the user's wallet.
		stopAfterAttestation: true,
		pollIntervalMs: 1,
		confirmRetryMs: 1,
		onUpdate: (t: TransferRecord) => updates.push(t),
	});

	it('is checked again after a reload, and released when it was cancelled or reverted', async () => {
		// Without this the transfer went straight to waiting for Circle, for a hash Circle will
		// never know.
		vi.mocked(evm.evmDepositForBurn).mockClear();
		vi.mocked(evm.waitForEvmReceipt).mockRejectedValue(
			new TransactionRevertedError('Transaction was cancelled in the wallet'),
		);
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(sentNotConfirmed(), context(circleKnowsNothing(), updates)),
		).rejects.toThrow(/cancelled in the wallet/);
		expect(updates.at(-1)!.status).toBe('failed');
		expect(updates.at(-1)!.sourceTxHash).toBeUndefined();
		expect(evm.evmDepositForBurn).not.toHaveBeenCalled();
	});

	it('stays "burning" until the chain shows it, then waits for Circle', async () => {
		vi.mocked(evm.waitForEvmReceipt).mockImplementation(async (_chain, hash) => hash);
		const updates: TransferRecord[] = [];
		const result = await runTransfer(sentNotConfirmed(), context(circleAttests(), updates));
		expect(result.status).toBe('readyToMint');
		expect(result.sourceConfirmed).toBe(true);
		expect(result.burnedAt).toBeTypeOf('number');
		expect(updates.every((u) => u.sourceTxHash === BURN_HASH)).toBe(true);
	});

	it('keeps asking the chain while it cannot say, and is not given up meanwhile', async () => {
		vi.mocked(evm.waitForEvmReceipt)
			.mockReset()
			.mockRejectedValueOnce(new Error('Timed out while waiting for transaction to be confirmed'))
			.mockRejectedValueOnce(new Error('HTTP request failed'))
			.mockRejectedValue(new TransactionRevertedError('Transaction reverted on Ethereum'));
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(sentNotConfirmed(), context(circleKnowsNothing(), updates)),
		).rejects.toThrow(/reverted/);
		expect(evm.waitForEvmReceipt).toHaveBeenCalledTimes(3);
		// The hash was only dropped by the answer that ruled the burn out.
		const dropped = updates.findIndex((u) => !u.sourceTxHash);
		expect(dropped).toBe(updates.length - 2);
		// Meanwhile it was shown as waiting for Circle, not held at "burning": the form is free.
		expect(updates.slice(0, dropped).some((u) => u.status === 'attesting' && !u.burnedAt)).toBe(
			true,
		);
		vi.mocked(evm.waitForEvmReceipt)
			.mockReset()
			.mockImplementation(async (_chain, hash) => hash);
	});

	it('counts as seen once Circle attests it, whatever the chain could say', async () => {
		vi.mocked(evm.waitForEvmReceipt).mockRejectedValue(new Error('HTTP request failed'));
		const result = await runTransfer(sentNotConfirmed(), context(circleAttests()));
		expect(result).toMatchObject({
			status: 'readyToMint',
			sourceTxHash: BURN_HASH,
			sourceConfirmed: true,
		});
		expect(result.burnedAt).toBeTypeOf('number');
		vi.mocked(evm.waitForEvmReceipt)
			.mockReset()
			.mockImplementation(async (_chain, hash) => hash);
	});

	it('is not asked about again once the chain has shown it', async () => {
		vi.mocked(evm.waitForEvmReceipt).mockClear();
		const result = await runTransfer(
			sentNotConfirmed({ status: 'attesting', sourceConfirmed: true, burnedAt: 5 }),
			context(circleAttests()),
		);
		expect(result.status).toBe('readyToMint');
		expect(evm.waitForEvmReceipt).not.toHaveBeenCalled();
	});

	it('is still checked when all that vouches for it is a time an earlier version stamped', async () => {
		// That version stamped `burnedAt` once a burn was sent, whatever became of it. Taking
		// the time as proof left a burn that had reverted waiting for Circle for good.
		vi.mocked(evm.waitForEvmReceipt)
			.mockReset()
			.mockRejectedValue(new TransactionRevertedError('Transaction reverted on Ethereum'));
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(
				sentNotConfirmed({ status: 'attesting', burnedAt: 5, attestingSince: 5 }),
				context(circleKnowsNothing(), updates),
			),
		).rejects.toThrow(/reverted/);
		expect(updates.at(-1)!.status).toBe('failed');
		expect(updates.at(-1)!.sourceTxHash).toBeUndefined();
		// Nothing was burned, so there is no burn time left to count a wait from.
		expect(updates.at(-1)!.burnedAt).toBeUndefined();

		// Such a record whose burn did happen keeps its time and is not asked about again.
		vi.mocked(evm.waitForEvmReceipt)
			.mockReset()
			.mockImplementation(async (_chain, hash) => hash);
		const result = await runTransfer(
			sentNotConfirmed({ status: 'attesting', burnedAt: 5, attestingSince: 5 }),
			context(circleAttests()),
		);
		expect(result).toMatchObject({ status: 'readyToMint', sourceConfirmed: true, burnedAt: 5 });
		expect(evm.waitForEvmReceipt).toHaveBeenCalledTimes(1);
	});

	it('on Solana, is released at once when the chain is already past its last block', async () => {
		// The bound recorded when it was sent lets a later session rule it out without waiting.
		solanaChainIs({ finalized: 5_000 });
		solanaSays(null);
		const owner = Keypair.generate().publicKey.toBase58();
		const updates: TransferRecord[] = [];
		await expect(
			runTransfer(
				sentNotConfirmed({
					from: 'solana',
					sender: owner,
					sourceTxHash: 'sent-signature',
					sourceTxLastBlock: 1_300,
				}),
				{ ...context(circleKnowsNothing(), updates), wallets: solanaWallets(owner, vi.fn()) },
			),
		).rejects.toThrow(/expired before it was included/);
		expect(updates.at(-1)).toMatchObject({
			status: 'failed',
			droppedSourceTxHash: 'sent-signature',
		});
		expect(updates.at(-1)!.sourceTxHash).toBeUndefined();
	});

	it('on Solana, is not written off for being unknown when nothing says when it was sent', async () => {
		// A record from an earlier version: a time, no last block. The chain is far past any
		// bound taken now, and the node does not know the burn. That is what a node that keeps
		// little history says about a burn that went through long ago.
		solanaChainIs({ finalized: 5_000 });
		solanaSays(null);
		const owner = Keypair.generate().publicKey.toBase58();
		const updates: TransferRecord[] = [];
		const stop = new AbortController();
		const outcome = runTransfer(
			sentNotConfirmed({
				from: 'solana',
				sender: owner,
				sourceTxHash: 'sent-signature',
				status: 'attesting',
				burnedAt: 5,
			}),
			{
				...context(circleKnowsNothing(), updates),
				wallets: solanaWallets(owner, vi.fn()),
				signal: stop.signal,
			},
		).catch((error: Error) => error);
		await new Promise((resolve) => setTimeout(resolve, 60));
		stop.abort(new Error('stopped by the test'));
		expect(((await outcome) as Error).message).toBe('stopped by the test');
		expect(updates.every((u) => u.sourceTxHash === 'sent-signature')).toBe(true);
		expect(updates.some((u) => u.status === 'failed')).toBe(false);

		// Found on chain with an error, it is released like any other: that is evidence.
		solanaSays({ err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: 'finalized' });
		const released: TransferRecord[] = [];
		await expect(
			runTransfer(
				sentNotConfirmed({
					from: 'solana',
					sender: owner,
					sourceTxHash: 'sent-signature',
					status: 'attesting',
					burnedAt: 5,
				}),
				{ ...context(circleKnowsNothing(), released), wallets: solanaWallets(owner, vi.fn()) },
			),
		).rejects.toThrow(/failed/);
		expect(released.at(-1)!.sourceTxHash).toBeUndefined();
	});

	it('on Solana, records the last block that can carry it when it is sent', async () => {
		solanaAcceptsEverything();
		solanaWalletHolds(5_000_000n);
		const owner = Keypair.generate().publicKey.toBase58();
		const result = await runTransfer(record({ from: 'solana', sender: owner }), {
			...context(circleAttests()),
			wallets: solanaWallets(owner, async () => 'solana-signature'),
		});
		// The chain was at block 1000: 150 for the blockhash, 150 for not knowing which one.
		expect(result.sourceTxLastBlock).toBe(1_300);
	});
});
