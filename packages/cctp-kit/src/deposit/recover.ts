// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import type { AccountMeta } from '@solana/web3.js';
import { Buffer } from 'buffer';
import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import type { Hex } from 'viem';
import type { SolanaChainDefinition } from '../chains/types.js';
import { withSolanaConnection } from '../engine/solana.js';
import type { DepositContract } from './contracts.js';

/** One chain of what the claimer's `GET /api/deposit/assets` found at a deposit address. */
export interface DepositAssetsChain {
	chain: string;
	name: string;
	/** The deposit contracts exist here, so what is here can be recovered. */
	deployed: boolean;
	/** The service bridges deposits from this chain. */
	processed: boolean;
	native: { symbol: string; decimals: number; amount: string };
	tokens: DepositAssetToken[];
	error?: string;
}

export interface DepositAssetToken {
	/** EVM: the token contract. Solana: the mint. */
	address: string;
	symbol: string | null;
	name: string | null;
	decimals: number;
	/** Base units. */
	amount: string;
	usdc: boolean;
	/** USDC the service will bridge on its own: not stuck, though it can still be recovered. */
	bridgeable: boolean;
	/** Solana: the token account at the deposit address, and its token program. */
	account?: string;
	program?: string;
}

export type DepositAssetsAnswer =
	| { status: 'ok'; depositAddress: string; owner: string | null; chains: DepositAssetsChain[] }
	/** The service has no recovery mode (no Alchemy key): show no recovery page. */
	| { status: 'recovery_off' }
	| { status: 'error'; reason: string };

/** Something to take back from a deposit address: its native coin, or one token. */
export type RecoveryAsset =
	| { kind: 'native'; amount: bigint }
	| {
			kind: 'token';
			/** EVM: the token contract. Solana: the mint. */
			address: string;
			amount: bigint;
			decimals: number;
			/** Solana: the deposit's token account and its program. */
			account?: string;
			program?: string;
	  };

export async function requestDepositAssets(args: {
	baseUrl: string;
	fetch?: typeof fetch;
	chain: string;
	recipient: string;
	owner: string | null;
	signal?: AbortSignal;
}): Promise<DepositAssetsAnswer> {
	const doFetch = args.fetch ?? globalThis.fetch.bind(globalThis);
	const url = new URL('/api/deposit/assets', args.baseUrl);
	url.searchParams.set('chain', args.chain);
	url.searchParams.set('sui', args.recipient);
	if (args.owner) url.searchParams.set('owner', args.owner);
	try {
		const response = await doFetch(url, { signal: args.signal ?? AbortSignal.timeout(20_000) });
		const body = (await response.json().catch(() => null)) as
			(DepositAssetsAnswer & { error?: string }) | null;
		if (response.status === 501 || body?.status === 'recovery_off')
			return { status: 'recovery_off' };
		if (response.ok && body?.status === 'ok') return body;
		return { status: 'error', reason: body?.error ?? `HTTP ${response.status}` };
	} catch (error) {
		if (args.signal?.aborted) throw error;
		return { status: 'error', reason: 'The deposit service did not answer' };
	}
}

export const DEPOSIT_FACTORY_ABI = parseAbi([
	'function recover(bytes32 suiRecipient, address target, uint256 value, bytes data) returns (bytes)',
]);
const ERC20_TRANSFER_ABI = parseAbi([
	'function transfer(address to, uint256 amount) returns (bool)',
]);

/**
 * The factory call that moves one asset from the deposit address to the recovery address. Only
 * the recovery address can make it: the factory finds the deposit address from the caller.
 */
export function evmRecoverCall(
	contract: Extract<DepositContract, { ecosystem: 'evm' }>,
	owner: string,
	recipient: string,
	asset: RecoveryAsset,
) {
	const to = getAddress(owner);
	const sui = recipient.toLowerCase() as Hex;
	const args =
		asset.kind === 'native'
			? ([sui, to, asset.amount, '0x'] as const)
			: ([
					sui,
					getAddress(asset.address),
					0n,
					encodeFunctionData({
						abi: ERC20_TRANSFER_ABI,
						functionName: 'transfer',
						args: [to, asset.amount],
					}),
				] as const);
	return {
		address: contract.factory,
		abi: DEPOSIT_FACTORY_ABI,
		functionName: 'recover' as const,
		args,
	};
}

const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ASSOCIATED_TOKEN_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

const meta = (pubkey: PublicKey, isWritable = false, isSigner = false): AccountMeta => ({
	pubkey,
	isWritable,
	isSigner,
});

function associatedTokenAddress(owner: PublicKey, mint: PublicKey, program: PublicKey) {
	return PublicKey.findProgramAddressSync(
		[owner.toBuffer(), program.toBuffer(), mint.toBuffer()],
		ASSOCIATED_TOKEN_PROGRAM,
	)[0];
}

/**
 * A transaction the recovery wallet signs: the deposit program's `recover`, which signs as the
 * deposit account for one inner call. Tokens go to the recovery wallet's own token account
 * (created first if missing, which the wallet pays for); SOL goes to the wallet.
 */
export async function buildSolanaRecoverTransaction(args: {
	chain: SolanaChainDefinition;
	contract: Extract<DepositContract, { ecosystem: 'solana' }>;
	owner: string;
	recipient: string;
	asset: RecoveryAsset;
}): Promise<Transaction> {
	const owner = new PublicKey(args.owner);
	const sui = Buffer.from(args.recipient.toLowerCase().slice(2), 'hex');
	const program = new PublicKey(args.contract.program);
	const [deposit] = PublicKey.findProgramAddressSync(
		[Buffer.from('deposit'), owner.toBuffer(), sui],
		program,
	);
	const instructions: TransactionInstruction[] = [];
	let target: PublicKey;
	let cpiKeys: AccountMeta[];
	let cpiData: Buffer;
	if (args.asset.kind === 'native') {
		target = SystemProgram.programId;
		cpiKeys = [meta(deposit, true), meta(owner, true)];
		cpiData = Buffer.alloc(12);
		cpiData.writeUInt32LE(2, 0); // SystemInstruction::Transfer
		cpiData.writeBigUInt64LE(args.asset.amount, 4);
	} else {
		const mint = new PublicKey(args.asset.address);
		target = args.asset.program ? new PublicKey(args.asset.program) : TOKEN_PROGRAM;
		const source = args.asset.account
			? new PublicKey(args.asset.account)
			: associatedTokenAddress(deposit, mint, target);
		const destination = associatedTokenAddress(owner, mint, target);
		instructions.push(
			new TransactionInstruction({
				programId: ASSOCIATED_TOKEN_PROGRAM,
				data: Buffer.from([1]), // CreateIdempotent
				keys: [
					meta(owner, true, true),
					meta(destination, true),
					meta(owner),
					meta(mint),
					meta(SystemProgram.programId),
					meta(target),
				],
			}),
		);
		cpiKeys = [meta(source, true), meta(mint), meta(destination, true), meta(deposit)];
		cpiData = Buffer.alloc(10);
		cpiData.writeUInt8(12, 0); // TransferChecked
		cpiData.writeBigUInt64LE(args.asset.amount, 1);
		cpiData.writeUInt8(args.asset.decimals, 9);
	}
	instructions.push(
		new TransactionInstruction({
			programId: program,
			data: Buffer.concat([Buffer.from([1]), sui, cpiData]),
			keys: [meta(owner, true, true), meta(deposit, true), meta(target), ...cpiKeys],
		}),
	);
	const transaction = new Transaction().add(...instructions);
	transaction.feePayer = owner;
	const { blockhash, lastValidBlockHeight } = await withSolanaConnection(args.chain, (c) =>
		c.getLatestBlockhash(),
	);
	transaction.recentBlockhash = blockhash;
	transaction.lastValidBlockHeight = lastValidBlockHeight;
	return transaction;
}
