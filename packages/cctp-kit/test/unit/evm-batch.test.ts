// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
	createWalletClient,
	custom,
	decodeFunctionData,
	encodeAbiParameters,
	encodeEventTopics,
	zeroHash,
} from 'viem';
import type { WalletClient } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { getChainRegistry } from '../../src/chains/index.js';
import type { EvmChainDefinition } from '../../src/chains/types.js';
import {
	ERC20_ABI,
	TOKEN_MESSENGER_V2_ABI,
	evmApproveAndBurn,
	evmBatchBurnHash,
	evmCanBatch,
	evmRequestUnlock,
	isBatchUnavailable,
	isWalletLocked,
} from '../../src/engine/evm.js';

const base = getChainRegistry('mainnet').find((c) => c.key === 'base') as EvmChainDefinition;
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const HASH = `0x${'cd'.repeat(32)}` as const;
const OTHER = `0x${'ef'.repeat(32)}` as const;

const wallet = (methods: Partial<Record<string, unknown>>) =>
	({ account: { address: ACCOUNT, type: 'json-rpc' }, ...methods }) as unknown as WalletClient;

/** A DepositForBurn log as TokenMessengerV2 emits it. */
const burnLog = () => ({
	address: base.tokenMessengerV2,
	topics: encodeEventTopics({
		abi: TOKEN_MESSENGER_V2_ABI,
		eventName: 'DepositForBurn',
		args: { burnToken: base.usdcAddress, depositor: ACCOUNT, minFinalityThreshold: 1000 },
	}),
	data: encodeAbiParameters(
		[
			{ type: 'uint256' },
			{ type: 'bytes32' },
			{ type: 'uint32' },
			{ type: 'bytes32' },
			{ type: 'bytes32' },
			{ type: 'uint256' },
			{ type: 'bytes' },
		],
		[1_000_000n, zeroHash, 8, zeroHash, zeroHash, 100n, '0x'],
	),
});
const receipt = (hash: `0x${string}`, logs: unknown[], status = 'success') => ({
	transactionHash: hash,
	status,
	logs,
});

describe('evmCanBatch', () => {
	it.each([
		['supported', true],
		['ready', true],
		['unsupported', false],
		[undefined, false],
	])('reads an atomic status of %s as %s', async (status, expected) => {
		const getCapabilities = vi.fn(async () => (status ? { atomic: { status } } : {}));
		await expect(evmCanBatch(wallet({ getCapabilities }), base)).resolves.toBe(expected);
		expect(getCapabilities).toHaveBeenCalledWith({
			account: expect.objectContaining({ address: ACCOUNT }),
			chainId: base.chainId,
		});
	});

	it('says no when the wallet fails, throws at once or has no such method', async () => {
		const rejects = wallet({ getCapabilities: async () => Promise.reject(new Error('nope')) });
		const throws = wallet({
			getCapabilities: () => {
				throw new Error('Method not found');
			},
		});
		await expect(evmCanBatch(rejects, base)).resolves.toBe(false);
		await expect(evmCanBatch(throws, base)).resolves.toBe(false);
		await expect(evmCanBatch(wallet({}), base)).resolves.toBe(false);
	});

	it('says no when the wallet does not answer in time', async () => {
		vi.useFakeTimers();
		try {
			const answer = evmCanBatch(wallet({ getCapabilities: () => new Promise(() => {}) }), base);
			await vi.advanceTimersByTimeAsync(3_000);
			await expect(answer).resolves.toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('isBatchUnavailable', () => {
	const coded = (code: number, wrapped = false) => {
		const inner = Object.assign(new Error('wallet'), { code });
		return wrapped ? Object.assign(new Error('outer'), { cause: inner }) : inner;
	};
	it('is true for a rejected upgrade or a wallet that cannot batch, wrapped or not', () => {
		expect(isBatchUnavailable(coded(5750))).toBe(true);
		expect(isBatchUnavailable(coded(5760, true))).toBe(true);
		expect(isBatchUnavailable(coded(5700))).toBe(true);
	});
	it('is true for a wallet that refuses the batch for being locked, wrapped or not', () => {
		const locked = Object.assign(
			new Error(
				'KeyringController - The operation cannot be completed while the controller is locked.',
			),
			{ code: -32603 },
		);
		expect(isBatchUnavailable(locked)).toBe(true);
		expect(isBatchUnavailable(Object.assign(new Error('outer'), { cause: locked }))).toBe(true);
	});
	it('is false for a user refusal and other errors', () => {
		expect(isBatchUnavailable(coded(4001))).toBe(false);
		expect(isBatchUnavailable(new Error('boom'))).toBe(false);
		expect(isBatchUnavailable(undefined)).toBe(false);
	});
});

describe('isWalletLocked', () => {
	const locked = Object.assign(
		new Error(
			'KeyringController - The operation cannot be completed while the controller is locked.',
		),
		{ code: -32603 },
	);
	it('is true for a refusal for being locked, wrapped or not', () => {
		expect(isWalletLocked(locked)).toBe(true);
		expect(isWalletLocked(Object.assign(new Error('outer'), { cause: locked }))).toBe(true);
		expect(isWalletLocked({ details: locked.message })).toBe(true);
	});
	it('is false for a declined upgrade, a user refusal and other errors', () => {
		expect(isWalletLocked(Object.assign(new Error('wallet'), { code: 5750 }))).toBe(false);
		expect(isWalletLocked(Object.assign(new Error('wallet'), { code: 4001 }))).toBe(false);
		expect(isWalletLocked(new Error('boom'))).toBe(false);
		expect(isWalletLocked(undefined)).toBe(false);
	});
});

describe('evmRequestUnlock', () => {
	it('asks for the account permission, which opens a locked MetaMask', async () => {
		const requestPermissions = vi.fn(async () => []);
		await evmRequestUnlock(wallet({ requestPermissions }));
		expect(requestPermissions).toHaveBeenCalledWith({ eth_accounts: {} });
	});
	it('fails when the user closes the unlock or connect screen', async () => {
		const closed = Object.assign(new Error('closed'), { code: 4001 });
		await expect(
			evmRequestUnlock(wallet({ requestPermissions: async () => Promise.reject(closed) })),
		).rejects.toBe(closed);
	});
});

describe('evmApproveAndBurn', () => {
	it('sends the exact approval and the burn, in that order, as one atomic batch', async () => {
		const sendCalls = vi.fn(async () => ({ id: '0xba7c4' }));
		const id = await evmApproveAndBurn(wallet({ sendCalls }), base, {
			amount: 1_000_000n,
			destinationDomain: 8,
			mintRecipient: `0x${'ab'.repeat(32)}`,
			maxFee: 100n,
			minFinalityThreshold: 1000,
		});
		expect(id).toBe('0xba7c4');
		const [{ calls, forceAtomic }] = sendCalls.mock.calls[0] as unknown as [
			{ calls: { to: string; data: `0x${string}` }[]; forceAtomic: boolean },
		];
		expect(forceAtomic).toBe(true);
		expect(calls.map((c) => c.to)).toEqual([base.usdcAddress, base.tokenMessengerV2]);
		expect(decodeFunctionData({ abi: ERC20_ABI, data: calls[0].data })).toEqual({
			functionName: 'approve',
			args: [base.tokenMessengerV2, 1_000_000n],
		});
		expect(decodeFunctionData({ abi: TOKEN_MESSENGER_V2_ABI, data: calls[1].data })).toEqual({
			functionName: 'depositForBurn',
			args: [1_000_000n, 8, `0x${'ab'.repeat(32)}`, base.usdcAddress, zeroHash, 100n, 1000],
		});
	});
});

describe('evmBatchBurnHash', () => {
	const statusOf = (result: unknown) => wallet({ waitForCallsStatus: vi.fn(async () => result) });

	it('is the transaction that holds the burn', async () => {
		const result = {
			status: 'success',
			receipts: [receipt(OTHER, []), receipt(HASH, [burnLog()])],
		};
		await expect(evmBatchBurnHash(statusOf(result), base, '0x1')).resolves.toBe(HASH);
	});

	it('is null when the batch failed, which burned nothing', async () => {
		await expect(
			evmBatchBurnHash(statusOf({ status: 'failure', receipts: [] }), base, '0x1'),
		).resolves.toBeNull();
		await expect(
			evmBatchBurnHash(
				statusOf({ status: 'success', receipts: [receipt(HASH, [], 'reverted')] }),
				base,
				'0x1',
			),
		).resolves.toBeNull();
	});

	it('throws rather than guess when the batch has not landed or shows no burn', async () => {
		await expect(evmBatchBurnHash(statusOf({ status: 'pending' }), base, '0x1')).rejects.toThrow(
			/not landed/,
		);
		await expect(
			evmBatchBurnHash(statusOf({ status: 'success', receipts: [receipt(HASH, [])] }), base, '0x1'),
		).rejects.toThrow(/no burn/);
	});
});

describe('through viem and a wallet that speaks EIP-5792', () => {
	/** A viem wallet client over raw JSON-RPC, answering as a 7702 wallet would on Base. */
	function rpcWallet(callsStatus: number, atomic = 'ready', locked = false) {
		const requests: { method: string; params?: unknown }[] = [];
		const request = vi.fn(async ({ method, params }: { method: string; params?: unknown }) => {
			requests.push({ method, params });
			switch (method) {
				case 'eth_chainId':
					return '0x2105';
				case 'wallet_getCapabilities':
					return { '0x2105': { atomic: { status: atomic } } };
				case 'wallet_requestPermissions':
					return [{ parentCapability: 'eth_accounts' }];
				case 'wallet_sendCalls':
					if (locked) {
						throw Object.assign(
							new Error(
								'KeyringController - The operation cannot be completed while the controller is locked.',
							),
							{ code: -32603 },
						);
					}
					return { id: '0xba7c4' };
				case 'wallet_getCallsStatus':
					return {
						version: '2.0.0',
						id: '0xba7c4',
						chainId: '0x2105',
						atomic: true,
						status: callsStatus,
						receipts:
							callsStatus === 200
								? [
										{
											status: '0x1',
											transactionHash: HASH,
											blockHash: zeroHash,
											blockNumber: '0x1',
											gasUsed: '0x1',
											logs: [burnLog()],
										},
									]
								: [],
					};
				default:
					throw new Error(`unexpected ${method}`);
			}
		});
		const client = createWalletClient({
			account: ACCOUNT,
			chain: base.viemChain,
			transport: custom({ request }),
		});
		return { client, requests };
	}
	const params = {
		amount: 1_000_000n,
		destinationDomain: 8,
		mintRecipient: `0x${'ab'.repeat(32)}` as const,
		maxFee: 100n,
		minFinalityThreshold: 1000,
	};

	it('sees the capability, sends an atomic batch and finds the burn', async () => {
		const { client, requests } = rpcWallet(200);
		await expect(evmCanBatch(client, base)).resolves.toBe(true);
		const id = await evmApproveAndBurn(client, base, params);
		expect(id).toBe('0xba7c4');
		const sent = requests.find((r) => r.method === 'wallet_sendCalls')?.params as [
			{ atomicRequired: boolean; chainId: string; calls: { to: string }[] },
		];
		expect(sent[0]).toMatchObject({ atomicRequired: true, chainId: '0x2105' });
		expect(sent[0].calls.map((c) => c.to.toLowerCase())).toEqual([
			base.usdcAddress.toLowerCase(),
			base.tokenMessengerV2.toLowerCase(),
		]);
		await expect(evmBatchBurnHash(client, base, id)).resolves.toBe(HASH);
	});

	it('reads a locked MetaMask turning the batch down as locked, through viem', async () => {
		const error = await evmApproveAndBurn(rpcWallet(200, 'ready', true).client, base, params).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(Error);
		expect(isWalletLocked(error)).toBe(true);
	});

	it('asks for the account permission to open a locked wallet, through viem', async () => {
		const { client, requests } = rpcWallet(200);
		await evmRequestUnlock(client);
		expect(requests.find((r) => r.method === 'wallet_requestPermissions')?.params).toEqual([
			{ eth_accounts: {} },
		]);
	});

	it('reads a failed batch as nothing burned, and an unsupported wallet as no batching', async () => {
		await expect(evmBatchBurnHash(rpcWallet(500).client, base, '0xba7c4')).resolves.toBeNull();
		await expect(evmCanBatch(rpcWallet(200, 'unsupported').client, base)).resolves.toBe(false);
	});
});
