// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { DAppKit } from '@mysten/dapp-kit-core';
import type { SuiClientTypes } from '@mysten/sui/client';
import type { Transaction } from '@mysten/sui/transactions';
import type { ChainFilter, ChainIconOverrides, Direction, RpcOverrides } from '../chains/index.js';
import type { ChainDefinition, ChainKey, Network, SuiChainDefinition } from '../chains/types.js';
import type { IrisClientOptions } from '../iris/client.js';
import type { SponsorConfig } from '../sponsor/client.js';
import type { StateStorage } from '../utils/storage.js';
import type { EvmWalletAdapter, SolanaWalletAdapter, WalletAdapters } from '../wallets/types.js';

export type TransferSpeed = 'fast' | 'standard';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyDAppKit = DAppKit<any, any>;

/**
 * Supplies the EVM and Solana wallets, loaded the first time one is needed. The ready-made one is
 * `appKitWallets()` from `@mysten-incubation/cctp-kit/appkit`.
 */
export type WalletLayer = (context: {
	network: Network;
	chains: ChainDefinition[];
}) => Promise<WalletAdapters>;

export interface CctpKitWalletConfig {
	/** The host's existing EVM connection (e.g. `createEvmWalletFromWagmiConfig(config)`). */
	evm?: EvmWalletAdapter;
	/** The host's existing Solana connection. */
	solana?: SolanaWalletAdapter;
	/**
	 * Supplies whichever of the two is not given above. It lives behind its own entry point so
	 * that a host which brings its own wallets does not have to install, or bundle, the packages
	 * the ready-made one is built on. Without it, and without an adapter, that ecosystem's
	 * chains are listed but cannot be connected.
	 */
	layer?: WalletLayer;
}

export interface SuiExecutionRequest {
	kind: 'burn' | 'claim';
	/** A claim made with no wallet connected has no sender yet: set the account that pays. */
	transaction: Transaction;
	/** The kit's Sui network, which need not be dapp-kit's current one. */
	network: SuiChainDefinition['suiNetwork'];
	transfer: TransferRecord;
}

/**
 * Sign and execute, and resolve with the result as the SDK returns it (`signAndExecuteTransaction`,
 * `core.executeTransaction`, the transaction executors). A `FailedTransaction` fails the step.
 */
export type SuiTransactionExecutor = (
	request: SuiExecutionRequest,
) => Promise<SuiClientTypes.TransactionResult>;

export interface CctpKitSuiConfig {
	/**
	 * Replaces dapp-kit's `signAndExecuteTransaction` for the kit's Sui burns and claims. Anyone
	 * may submit a claim, so with an executor a claim needs no connected wallet.
	 */
	executeTransaction?: SuiTransactionExecutor;
}

export interface CctpKitDepositConfig {
	/** The claimer deployment that processes deposits. Defaults to `sponsor.baseUrl`. */
	baseUrl?: string;
	/**
	 * A recovery address lets its owner take back, on the source chain, anything sent to the deposit
	 * address that was not bridged yet. `none` (default): Sui-only addresses, which nobody can
	 * recover from. `optional`: the user may add one. `required`: the user must.
	 */
	recovery?: 'none' | 'optional' | 'required';
	/** Show the deposit address first, instead of the wallet form. Defaults to false. */
	defaultOpen?: boolean;
	/**
	 * Deposit addresses only: no wallet form and no tab to switch to it. No EVM or Solana wallet is
	 * needed. `createCctpKit` throws when no source chain has deposit contracts for the kit's
	 * network and chain filter, rather than show an empty widget. Defaults to false.
	 */
	only?: boolean;
	/**
	 * Where to send users to recover funds when the service has no recovery mode (no Alchemy key
	 * there): a "Recover funds" link opens this page with the deposit's context in the query
	 * (`network`, `chain`, `recipient`, and `recovery` when one is saved). Defaults to the Sui
	 * bridge app, `https://bridge.sui.io/usdc/recover`; `false` shows no link. Unused when the
	 * service has recovery mode: the widget's own Recover page shows instead.
	 */
	recoverUrl?: string | false;
	fetch?: typeof fetch;
}

export interface CctpKitConfig {
	/** The host app's dapp-kit instance; the widget never mounts its own Sui wallet connection. */
	dAppKit: AnyDAppKit;
	/**
	 * Which Circle environment to use. Defaults to `mainnet` when dapp-kit's current network is
	 * `mainnet`, otherwise `testnet`.
	 */
	network?: Network;
	/** `both` (default), `inflow` (everything lands on Sui) or `outflow` (everything leaves Sui). */
	direction?: Direction;
	/** Restrict selectable chains globally or per side. */
	chains?: ChainFilter;
	transferSpeed?: {
		default?: TransferSpeed;
		/** Speeds the user may pick. Defaults to both. */
		allow?: TransferSpeed[];
	};
	/** Override or extend the built-in public RPC endpoints for non-Sui chains. */
	rpc?: RpcOverrides;
	/** Override chain icons (URL or data URI); `null` renders a text monogram instead. */
	icons?: ChainIconOverrides;
	wallets?: CctpKitWalletConfig;
	sui?: CctpKitSuiConfig;
	/** `manual` stops transfers at `readyToMint` until `kit.claim(id)`. Defaults to `auto`. */
	claim?: 'auto' | 'manual';
	iris?: IrisClientOptions;
	/**
	 * A service that claims transfers into Sui with a key of its own and pays the gas, so that the
	 * user's wallet, or `sui.executeTransaction`, is only asked when it cannot. Off unless `baseUrl`
	 * is set, and with `claim: 'manual'`, where the host decides when claims happen. One deployment
	 * serves one Sui network, so pass the one for the kit's network.
	 */
	sponsor?: SponsorConfig;
	/**
	 * Deposit addresses: the user sends USDC to an address on the source chain, from any wallet or
	 * exchange, and it arrives on Sui. The widget derives the address itself and watches it; the
	 * claimer service processes the deposit, and the transfer then runs like any other. Off unless
	 * a `baseUrl` is set here or for `sponsor`, and only on chains with deposit contracts.
	 */
	deposit?: CctpKitDepositConfig;
	defaults?: {
		from?: ChainKey;
		to?: ChainKey;
		/** Human-readable USDC amount, e.g. "25". */
		amount?: string;
	};
	recipient?: {
		/**
		 * `false` takes the recipient out of the user's hands: the widget offers no address to
		 * type, and transfers go to the connected destination wallet, or to the address the host
		 * set with `kit.setRecipient()`, which then stays put when the route changes. Defaults
		 * to `true`.
		 */
		editable?: boolean;
	};
	/** Persist in-flight transfers so they can be resumed after a reload. `null` disables. */
	storage?: StateStorage | null;
	storageKey?: string;
	onEvent?: (event: CctpKitEvent) => void;
	ui?: {
		/** Heading shown at the top of the widget. Defaults to "Bridge USDC"; `false` shows none. */
		title?: string | false;
		/**
		 * The page the widget opens on. `recover` needs recovery addresses on (`deposit.recovery`)
		 * and a service with recovery mode; until the service has said so, the bridge shows.
		 */
		initialView?: 'bridge' | 'history' | 'recover';
		/**
		 * What the Recover page starts with: the source chain, the Sui address the deposit address
		 * was made for, and the recovery address to connect. A page that a `deposit.recoverUrl`
		 * link opens passes its query here.
		 */
		recover?: { chain?: ChainKey; recipient?: string; recovery?: string };
	};
}

export type TransferStatus =
	| 'pending'
	| 'approving'
	| 'burning'
	| 'attesting'
	| 'readyToMint'
	| 'minting'
	| 'complete'
	| 'failed';

export interface TransferRecord {
	id: string;
	network: Network;
	from: ChainKey;
	to: ChainKey;
	/** Base units (6 decimals). */
	amount: string;
	/** Base units. */
	maxFee: string;
	speed: TransferSpeed;
	/** Source address that burned. */
	sender: string;
	/** Destination address in the destination chain's native format. */
	recipient: string;
	status: TransferStatus;
	sourceTxHash?: string;
	/**
	 * An EVM approval and burn sent as one batch (EIP-5792) whose transaction is not known yet. It is
	 * asked about before the transfer burns again, so a batch that landed is never burned twice.
	 */
	sourceBatchId?: string;
	/**
	 * A Solana burn that the chain has ruled out: it failed, or it can no longer be included.
	 * It is looked up once more before the transfer burns again.
	 */
	droppedSourceTxHash?: string;
	/**
	 * For a Solana burn: the last block that could include `sourceTxHash`. Kept so that a
	 * transfer resumed later can tell a burn that is still on its way from one that is gone.
	 */
	sourceTxLastBlock?: number;
	message?: string;
	attestation?: string;
	destinationTxHash?: string;
	error?: string;
	createdAt: number;
	updatedAt: number;
	/**
	 * The burn is known to have happened: its chain showed it succeeding, or Circle has it. Until
	 * this is set the burn has only been sent, and the transfer keeps checking its chain for it.
	 */
	sourceConfirmed?: boolean;
	/**
	 * When the burn happened, as near as is known. It is where the wait is counted from on
	 * screen and proves nothing: earlier versions stamped it when a burn was sent.
	 */
	burnedAt?: number;
	/** When the attestation wait started (first time the status became `attesting`). */
	attestingSince?: number;
	/** When the transfer completed. */
	completedAt?: number;
	/** Archived by the user (Dismiss). Kept in storage and visible in history; not in the pending list. */
	hidden?: boolean;
	/**
	 * Where the sponsor stands on this transfer's claim. `pending`: it is being, or is about to be,
	 * asked. `unavailable`: it could not claim this now, and is asked again later. `refused`: it
	 * answered that it will not claim this message, and is not asked again. Set only on a transfer
	 * into Sui that the sponsor could take, so never on one under its minimum or from a source it
	 * denies, and left out once the sponsor has claimed.
	 */
	sponsorClaim?: 'pending' | 'unavailable' | 'refused';
}

export type CctpKitEvent =
	| { type: 'transfer:updated'; transfer: TransferRecord }
	| { type: 'transfer:complete'; transfer: TransferRecord }
	| { type: 'transfer:failed'; transfer: TransferRecord; error: unknown }
	| { type: 'wallet:connected'; ecosystem: 'evm' | 'solana' | 'sui'; address: string }
	| { type: 'wallet:disconnected'; ecosystem: 'evm' | 'solana' | 'sui' };

export interface Quote {
	/** Route the quote was computed for; a quote for a different route or amount is stale. */
	from: ChainKey;
	to: ChainKey;
	speed: TransferSpeed;
	amount: bigint;
	/** Circle's fee in basis points for the chosen finality tier (0 when not quoted). */
	feeBps: number;
	/** Fee in base units, rounded up. */
	fee: bigint;
	/** `maxFee` to pass to `depositForBurn`. */
	maxFee: bigint;
	minFinalityThreshold: number;
	/** Amount the recipient should receive. */
	receiveAmount: bigint;
	/** Whether Circle returned a quote for this route or we fell back to standard, zero-fee. */
	quoted: boolean;
	/** Expected wait for Circle's attestation, in seconds, before the destination mint. */
	estimate: { minSeconds: number; maxSeconds: number };
}
