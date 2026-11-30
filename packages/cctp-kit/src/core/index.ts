// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { PublicKey } from '@solana/web3.js';
import {
	applyChainIcons,
	applyRpcOverrides,
	destinationsFor,
	findChain,
	getChainRegistry,
	resolveRoutes,
} from '../chains/index.js';
import type { ResolvedRoutes } from '../chains/index.js';
import { FINALITY_THRESHOLD } from '../chains/types.js';
import type {
	ChainDefinition,
	ChainKey,
	EvmChainDefinition,
	Network,
	SolanaChainDefinition,
	SuiChainDefinition,
} from '../chains/types.js';
import {
	getEvmCctpActivity,
	getEvmNativeBalance,
	getEvmTransactionTime,
	getEvmUsdcBalance,
	waitForEvmReceipt,
} from '../engine/evm.js';
import type { EvmBurnDetails } from '../engine/evm.js';
import {
	describeSolanaAccount,
	getSolanaClaimedMessage,
	getSolanaNativeBalance,
	getSolanaTokenAccountOwner,
	getSolanaTransactionTime,
	getSolanaConnection,
	getSolanaUsdcBalance,
	waitForSolanaConfirmation,
} from '../engine/solana.js';
import {
	getSuiClaimedMessage,
	getSuiGasBalance,
	getSuiTransactionTime,
	getSuiUsdcBalance,
} from '../engine/sui.js';
import { deriveDepositAddress, normalizeRecoveryAddress } from '../deposit/address.js';
import type { DepositAddress } from '../deposit/address.js';
import { depositBalance, findIncomingDeposit } from '../deposit/chain.js';
import { DEPOSIT_CONTRACTS, minimumDeposit } from '../deposit/contracts.js';
import {
	buildSolanaRecoverTransaction,
	evmRecoverCall,
	requestDepositAssets,
} from '../deposit/recover.js';
import type { DepositAssetsAnswer, RecoveryAsset } from '../deposit/recover.js';
import { requestDepositProcess, watchDepositAddress } from '../deposit/watcher.js';
import type { DepositState } from '../deposit/watcher.js';
import { IrisClient, IrisError } from '../iris/client.js';
import type { IrisMessage } from '../iris/client.js';
import {
	amountServed,
	MIN_SPONSORED_AMOUNT,
	netAmountOf,
	SponsorClient,
	sponsorServes,
} from '../sponsor/client.js';
import type { SponsorFailure } from '../sponsor/client.js';
import { feeFromBps, parseUsdc } from '../utils/amount.js';
import {
	bytesToHex,
	hexToBytes,
	isValidAddress,
	normalizeAddress,
	parseMessageV2,
} from '../utils/bytes.js';
import { CctpKitError, gasCoin } from '../utils/errors.js';
import { sleep, within } from '../utils/sleep.js';
import { DEFAULT_STORAGE_KEY, getDefaultStorage } from '../utils/storage.js';
import type { StateStorage } from '../utils/storage.js';
import type {
	EvmWalletAdapter,
	SolanaWalletAdapter,
	WalletAccount,
	WalletAdapters,
} from '../wallets/types.js';
import {
	buildImportedRecord,
	burnDetailsFromIris,
	classifyTxHash,
	parseTxReference,
} from './import.js';
import type { BurnDetails } from './import.js';
import { createStores } from './store.js';
import type { CctpKitStores } from './store.js';
import { isNonceUsed, runTransfer } from './transfer.js';
import type { CctpKitConfig, CctpKitEvent, Quote, TransferRecord, TransferSpeed } from './types.js';

export interface CctpKit {
	readonly config: CctpKitConfig;
	readonly network: Network;
	readonly chains: ChainDefinition[];
	readonly routes: ResolvedRoutes;
	readonly allowedSpeeds: TransferSpeed[];
	readonly stores: CctpKitStores;
	readonly iris: IrisClient;
	/** Lazily loads the non-Sui wallet layer (AppKit unless the host injected adapters). */
	wallets(): Promise<WalletAdapters>;
	setFromChain(key: ChainKey): void;
	setToChain(key: ChainKey): void;
	/** Pick the non-Sui chain for whichever side it currently occupies. */
	setCounterpartChain(key: ChainKey): void;
	flipDirection(): void;
	setAmount(value: string): void;
	setSpeed(speed: TransferSpeed): void;
	setRecipient(address: string): void;
	connect(ecosystem: 'evm' | 'solana'): Promise<void>;
	disconnect(ecosystem: 'evm' | 'solana'): Promise<void>;
	refreshBalance(): Promise<void>;
	refreshQuote(): Promise<Quote | null>;
	/** Validate the current form; returns a user-facing reason or null when ready. */
	validate(): string | null;
	/**
	 * What someone should know before burning, about the claim that follows on the destination.
	 * These do not stop a transfer: `validate` is what stops one.
	 */
	warnings(): string[];
	/** Who will make the claim on the destination, for the current form. */
	claimer(): 'sponsor' | 'executor' | 'wallet';
	/**
	 * What the card has to say about the sponsor and a transfer, right now. `claiming`: it is being
	 * asked, on a route it serves. `unavailable` or `refused`: the transfer waits at Claim because
	 * of it, and a wallet has to make the claim. Null when there is nothing to say, and at Claim
	 * with `sui.executeTransaction`, where a press needs nothing from the user.
	 */
	sponsorState(transfer: TransferRecord): 'claiming' | SponsorFailure | null;
	/** Start a new transfer from the current form state. */
	transfer(): Promise<TransferRecord>;
	/** Resume a persisted transfer (e.g. after a reload, or to retry a failed step). */
	resume(id: string): Promise<TransferRecord>;
	/** Claim an attested transfer. Rejects, touching no chain, when there is nothing to claim. */
	claim(id: string): Promise<TransferRecord>;
	/**
	 * Track a transfer that was not started here (another device, a dismissed card, a burn made
	 * elsewhere) from its source transaction hash. Sui digests and Solana signatures are
	 * recognised by shape; EVM hashes need `sourceChain`. The record is persisted and driven
	 * up to Claim like any other.
	 */
	importTransfer(input: { txHash: string; sourceChain?: ChainKey }): Promise<TransferRecord>;
	/** Source chains a deposit address can be made on, for this kit's network and routes. Empty when deposits are off. */
	depositChains(): ChainDefinition[];
	/**
	 * Derive the deposit address for a Sui recipient on one source chain, with or without a
	 * recovery address there. Throws on an address that is not valid, or a chain without deposits.
	 */
	depositAddress(input: {
		from: ChainKey;
		recipient: string;
		owner?: string | null;
	}): DepositAddress;
	/**
	 * Watch a deposit address in `stores.$deposit`: when USDC arrives, have the service process it,
	 * and track the burn like any other transfer. One address is watched at a time; watching
	 * another, or calling the returned function, stops it.
	 */
	watchDeposit(input: { from: ChainKey; recipient: string; owner?: string | null }): () => void;
	/**
	 * The recovery address saved for this Sui recipient on this source chain's ecosystem (one for
	 * every EVM chain, one for Solana), or null. Saved in the kit's `storage`.
	 */
	savedRecovery(input: { from: ChainKey; recipient: string }): string | null;
	/** Save, replace or (with `owner: null`) forget it. Throws on an address that is not valid there. */
	saveRecovery(input: { from: ChainKey; recipient: string; owner: string | null }): void;
	/** The Sui addresses this browser saved `owner` as the recovery address for, on `from`'s ecosystem. */
	recoveryRecipients(input: { from: ChainKey; owner: string }): string[];
	/**
	 * Whether the service has recovery mode (it lists what deposit addresses hold, which needs an
	 * Alchemy key there). Asked once; false without a deposit service.
	 */
	recoveryAvailable(): Promise<boolean>;
	/**
	 * The page that recovers from this deposit address elsewhere (`deposit.recoverUrl`), with its
	 * context in the query, or null when recovery addresses are off or the link is turned off.
	 * For a service without recovery mode.
	 */
	recoverLink(input: { from: ChainKey; recipient: string }): string | null;
	/** What a Sui address holds in USDC, in base units. */
	suiUsdcBalance(address: string): Promise<bigint>;
	/** What the deposit address for (owner, Sui recipient) holds, on `from` and, for EVM, other chains. */
	depositAssets(input: {
		from: ChainKey;
		recipient: string;
		owner: string | null;
	}): Promise<DepositAssetsAnswer>;
	/**
	 * Take one asset back from a deposit address to its recovery address, signed by the connected
	 * wallet on `from`, which must be that recovery address. Resolves with the transaction once the
	 * chain confirms it.
	 */
	recoverDepositAsset(input: {
		from: ChainKey;
		recipient: string;
		asset: RecoveryAsset;
	}): Promise<string>;
	/** Whether a transfer is currently being driven (by this kit or another one sharing its storage). */
	isRunning(id: string): boolean;
	/** Archive a transfer: hidden from the pending list, kept in storage and history, still driven if in flight. */
	dismiss(id: string): void;
	/** Bring an archived transfer back into the pending list. */
	restore(id: string): void;
	/** Permanently delete a record. The on-chain transfer is unaffected and can be tracked again by hash. */
	remove(id: string): void;
	/**
	 * Delete a transfer only if it never burned. This is decided from what is stored now, not
	 * from the list a page is showing, which another tab may have left behind. Returns false,
	 * and reloads the list from storage, when the stored record has a burn or is being driven.
	 */
	removeUnburned(id: string): boolean;
	destroy(): void;
}

/**
 * Transfers being driven right now, shared by every kit on the page so two kits with the same
 * storage never run the same transfer twice. Keyed by storage key + record id.
 */
const RUNNING = new Set<string>();

/**
 * This page, as other tabs see it. A tab that drives a transfer says so in the shared storage,
 * so that a second tab does not offer to retry a burn the first one is in the middle of. The
 * claim lapses on its own if the tab dies without releasing it.
 */
const PAGE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const LEASE_MS = 90_000;
// Short enough that a background tab, whose timers may fire only once a minute, keeps its claim.
const LEASE_RENEW_MS = 20_000;

const QUOTE_PENDING = 'Fetching quote…';
const SETTLE_INTERVAL_MS = 15_000;
const SPONSOR_RETRY_MS = 5 * 60_000;
// Circle's Fast fees into Sui ran from 0 to 13 bps in Oct 2026 (13 on Linea), and the kit allows
// 1 bp more. This stands in until the quote arrives, so it has to be above all of them.
const UNQUOTED_FEE_BPS = 20;

/** Stands in for a wallet the host did not configure: nothing is connected, and asking says why. */
function missingWallet<E extends 'evm' | 'solana'>(ecosystem: E): WalletAdapters[E] {
	const fail = async (): Promise<never> => {
		throw new Error(
			`No ${ecosystem === 'evm' ? 'EVM' : 'Solana'} wallet is configured. Pass \`wallets: { layer: appKitWallets() }\` from '@mysten-incubation/cctp-kit/appkit', or an adapter of your own.`,
		);
	};
	const stub = {
		ecosystem,
		getAccount: () => null,
		subscribe: () => () => undefined,
		connect: fail,
		disconnect: async () => undefined,
		getWalletClient: fail,
		signAndSendTransaction: fail,
	};
	return stub as unknown as WalletAdapters[E];
}

export function createCctpKit(config: CctpKitConfig): CctpKit {
	const dAppKit = config.dAppKit;
	const network: Network =
		config.network ?? (dAppKit.stores.$currentNetwork.get() === 'mainnet' ? 'mainnet' : 'testnet');
	const chains = applyChainIcons(
		applyRpcOverrides(getChainRegistry(network), config.rpc),
		config.icons,
	);
	const suiChain = chains.find((c): c is SuiChainDefinition => c.ecosystem === 'sui')!;
	const direction = config.direction ?? 'both';
	const routes = resolveRoutes(chains, direction, config.chains);
	if (routes.from.length === 0 || routes.to.length === 0) {
		throw new Error('CCTP kit configuration leaves no valid routes');
	}
	const depositBaseUrl = config.deposit?.baseUrl ?? config.sponsor?.baseUrl;
	// Before anything subscribes or polls: a deposit-only widget with nothing to deposit from is
	// a configuration error, not an empty card.
	if (config.deposit?.only && depositChainsFor(network, routes, depositBaseUrl).length === 0) {
		throw new Error(
			depositBaseUrl
				? `deposit.only is set, but no source chain has deposit contracts on ${network} with this chain filter`
				: 'deposit.only is set, but there is no deposit.baseUrl (or sponsor.baseUrl)',
		);
	}
	const allowedSpeeds = config.transferSpeed?.allow ?? ['fast', 'standard'];
	if (allowedSpeeds.length === 0) throw new Error('transferSpeed.allow must not be empty');
	const claimsByItself = (config.claim ?? 'auto') === 'auto';
	const recipientEditable = config.recipient?.editable ?? true;
	const iris = new IrisClient(network, config.iris);
	const storage: StateStorage | null =
		config.storage === null ? null : (config.storage ?? getDefaultStorage());
	const storageKey = `${config.storageKey ?? DEFAULT_STORAGE_KEY}:${network}`;
	const runKey = (id: string) => `${storageKey}:${id}`;

	const initialFrom = pickInitialFrom(routes, config.defaults?.from, direction);
	const initialTo = pickInitialTo(routes, initialFrom, config.defaults?.to);
	const initialSpeed = pickInitialSpeed(config.transferSpeed?.default, allowedSpeeds);
	const stores = createStores({
		routes,
		from: initialFrom,
		to: initialTo,
		amount: config.defaults?.amount ?? '',
		speed: initialSpeed,
	});
	/** The speed the user asked for; `$speed` is what the current route can honour. */
	let preferredSpeed: TransferSpeed = initialSpeed;
	// With `claim: 'manual'` the host decides when claims happen, so the kit has no sponsor to ask.
	const sponsor =
		claimsByItself && config.sponsor?.baseUrl
			? new SponsorClient({ ...config.sponsor, onStatus: (status) => stores.$sponsor.set(status) })
			: undefined;

	// --- Persistence: read-modify-write so kits sharing a storage key never clobber each other.
	function readStored(): TransferRecord[] {
		if (!storage) return stores.$transfers.get();
		try {
			const raw = storage.getItem(storageKey);
			if (!raw) return [];
			const parsed = JSON.parse(raw) as TransferRecord[];
			return Array.isArray(parsed) ? parsed.filter((t) => t && typeof t.id === 'string') : [];
		} catch {
			return [];
		}
	}

	function writeStored(list: TransferRecord[]) {
		stores.$transfers.set(list);
		if (!storage) return;
		try {
			storage.setItem(storageKey, JSON.stringify(list));
		} catch {
			// Storage full or unavailable; keep going in memory.
		}
	}

	stores.$transfers.set(readStored());

	const emit = (event: CctpKitEvent) => config.onEvent?.(event);
	const cleanups: (() => void)[] = [];
	// Another tab of the same site writes to the same storage. Follow it, so a card here does
	// not go on showing a transfer as it was before that tab moved it on.
	if (storage && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		const onStorage = (event: StorageEvent) => {
			// The records themselves, or another tab starting or finishing a run.
			if (event.key === storageKey || event.key?.startsWith(`${storageKey}:running:`)) {
				stores.$transfers.set(readStored());
			}
		};
		window.addEventListener('storage', onStorage);
		cleanups.push(() => window.removeEventListener('storage', onStorage));
	}
	const controllers = new Map<string, AbortController>();
	/** When each transfer's last run here ended. A reload retries at once, so memory is enough. */
	const lastRun = new Map<string, number>();
	let destroyed = false;

	// --- Which tab is driving a transfer ----------------------------------------------------
	const leaseKey = (id: string) => `${storageKey}:running:${id}`;
	const leases = new Map<string, () => void>();

	/** The page holding a live claim on this transfer, or null. */
	function leaseHolder(id: string): { owner: string; until: number } | null {
		if (!storage) return null;
		try {
			const lease = JSON.parse(storage.getItem(leaseKey(id)) ?? 'null') as {
				owner?: unknown;
				until?: unknown;
			} | null;
			if (typeof lease?.owner !== 'string' || typeof lease.until !== 'number') return null;
			return lease.until > Date.now() ? { owner: lease.owner, until: lease.until } : null;
		} catch {
			return null;
		}
	}

	function runningElsewhere(id: string): boolean {
		const holder = leaseHolder(id);
		return holder !== null && holder.owner !== PAGE_ID;
	}

	/** Claim a transfer for this page until the returned function is called. */
	function takeLease(id: string): () => void {
		if (!storage) return () => undefined;
		const write = () => {
			try {
				storage.setItem(
					leaseKey(id),
					JSON.stringify({ owner: PAGE_ID, until: Date.now() + LEASE_MS }),
				);
			} catch {
				// Storage full or unavailable: this page still knows, other tabs will not.
			}
		};
		write();
		const timer = setInterval(write, LEASE_RENEW_MS);
		(timer as { unref?: () => void }).unref?.();
		const release = () => {
			clearInterval(timer);
			leases.delete(id);
			try {
				if (leaseHolder(id)?.owner === PAGE_ID) storage.removeItem(leaseKey(id));
			} catch {
				// Nothing to do: the claim lapses by itself.
			}
		};
		leases.set(id, release);
		return release;
	}

	// A page that is going away gives its claims up at once, so the page that replaces it (a
	// reload) can carry on without waiting for them to lapse.
	if (storage && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		const putAway = (event: PageTransitionEvent) => {
			// A page kept for the back button is frozen, not gone. Brought back, it would carry
			// on with runs whose claims it gave up here, beside whichever tab took them over. So
			// its runs end with its claims.
			if (event.persisted) {
				for (const controller of controllers.values()) controller.abort();
			}
			for (const release of leases.values()) release();
		};
		// Brought back, it starts again the way a page that has just loaded does.
		const broughtBack = (event: PageTransitionEvent) => {
			if (event.persisted && !destroyed) resumeInterrupted();
		};
		window.addEventListener('pagehide', putAway);
		window.addEventListener('pageshow', broughtBack);
		cleanups.push(() => {
			window.removeEventListener('pagehide', putAway);
			window.removeEventListener('pageshow', broughtBack);
		});
	}

	// --- Sui account comes straight from dapp-kit. -------------------------------------
	cleanups.push(
		dAppKit.stores.$connection.subscribe((connection) => {
			const account = connection.account ? { address: connection.account.address } : null;
			const previous = stores.$wallets.get().sui;
			stores.$wallets.setKey('sui', account);
			if (account && account.address !== previous?.address) {
				emit({ type: 'wallet:connected', ecosystem: 'sui', address: account.address });
				void refreshBalance();
			} else if (!account && previous) {
				emit({ type: 'wallet:disconnected', ecosystem: 'sui' });
				stores.$balance.setKey('source', null);
			}
		}),
	);
	// Balance reads depend on the network dapp-kit is on; re-read when it changes.
	cleanups.push(dAppKit.stores.$currentNetwork.subscribe(() => void refreshBalance()));

	// --- Non-Sui wallets: the host's adapters win, otherwise its wallet layer (lazy). ----
	let walletsPromise: Promise<WalletAdapters> | undefined;
	const wallets = () => {
		walletsPromise ??= (async () => {
			const injectedEvm = config.wallets?.evm;
			const injectedSolana = config.wallets?.solana;
			const layer =
				(!injectedEvm || !injectedSolana) && config.wallets?.layer
					? await config.wallets.layer({ network, chains })
					: null;
			const adapters: WalletAdapters = {
				evm: injectedEvm ?? layer?.evm ?? missingWallet('evm'),
				solana: injectedSolana ?? layer?.solana ?? missingWallet('solana'),
			};
			if (!destroyed) {
				bindWallet('evm', adapters.evm);
				bindWallet('solana', adapters.solana);
				stores.$wallets.setKey('ready', true);
			}
			return adapters;
		})();
		return walletsPromise;
	};

	function bindWallet(
		ecosystem: 'evm' | 'solana',
		adapter: EvmWalletAdapter | SolanaWalletAdapter,
	) {
		const apply = (account: WalletAccount | null) => {
			const previous = stores.$wallets.get()[ecosystem];
			stores.$wallets.setKey(ecosystem, account);
			if (account && account.address !== previous?.address) {
				emit({ type: 'wallet:connected', ecosystem, address: account.address });
				void refreshBalance();
			} else if (!account && previous) {
				emit({ type: 'wallet:disconnected', ecosystem });
				// Clears the balance when this was the source's wallet, so none shows without one.
				void refreshBalance();
			}
		};
		apply(adapter.getAccount());
		cleanups.push(adapter.subscribe(apply));
	}

	const needsNonSui = () =>
		stores.$sourceChain.get().ecosystem !== 'sui' ||
		stores.$destinationChain.get().ecosystem !== 'sui';
	if (needsNonSui()) void wallets().catch(() => undefined);

	// --- Balance + quote ----------------------------------------------------------------
	async function refreshBalance() {
		const chain = stores.$sourceChain.get();
		const account = stores.$sourceAccount.get();
		if (!account) {
			stores.$balance.setKey('source', null);
			return;
		}
		try {
			let balance: bigint;
			switch (chain.ecosystem) {
				case 'sui':
					balance = await getSuiUsdcBalance(
						dAppKit.getClient(chain.suiNetwork),
						chain,
						account.address,
					);
					break;
				case 'evm':
					balance = await getEvmUsdcBalance(chain, account.address as `0x${string}`);
					break;
				case 'solana':
					balance = await getSolanaUsdcBalance(chain, new PublicKey(account.address));
					break;
			}
			if (
				stores.$sourceChain.get() === chain &&
				stores.$sourceAccount.get()?.address === account.address
			) {
				stores.$balance.setKey('source', balance);
			}
		} catch {
			// Unknown balance (RPC trouble) must not block the form; validation skips the check.
			stores.$balance.setKey('source', null);
		}
	}

	// --- What the destination will need -------------------------------------------------
	// A transfer ends with a claim on the destination, paid for there. Both people who lost
	// track of funds in production learned that only after their burn, so it is looked at, and
	// said, while the form is being filled in.
	const DESTINATION_CHECK_MS = 6_000;

	async function gasHeldOn(chain: ChainDefinition, address: string): Promise<bigint> {
		switch (chain.ecosystem) {
			case 'sui':
				return getSuiGasBalance(dAppKit.getClient(chain.suiNetwork), address);
			case 'evm':
				return getEvmNativeBalance(chain, address as `0x${string}`);
			case 'solana':
				return getSolanaNativeBalance(chain, new PublicKey(address));
		}
	}

	/** Why a typed recipient cannot be sent to, or null. Only Solana can be told apart on chain. */
	async function recipientProblemOn(
		chain: ChainDefinition,
		address: string,
	): Promise<string | null> {
		if (chain.ecosystem !== 'solana') return null;
		const account = await describeSolanaAccount(chain, new PublicKey(address));
		switch (account.kind) {
			case 'wallet':
				return null;
			case 'tokenAccount':
				return account.mint === chain.usdcMint
					? `That is a USDC token account, not a wallet. Enter the wallet that owns it: ${account.owner}`
					: 'That is a token account for another token, not a wallet address';
			case 'mint':
			case 'program':
				return 'That address is a token or a program, not a wallet';
		}
	}

	let destinationSeq = 0;
	async function refreshDestination() {
		const seq = ++destinationSeq;
		const to = stores.$destinationChain.get();
		const claimer = stores.$destinationAccount.get();
		const typed = stores.$recipient.get();
		stores.$destination.set({ gas: null, recipientProblem: null });
		if (!claimer && !typed) return;
		const giveUp = new AbortController();
		// Neither answer may hold the form up, and not knowing stops nothing.
		const bounded = <T>(read: Promise<T>) =>
			Promise.race([
				read.catch(() => null),
				sleep(DESTINATION_CHECK_MS, giveUp.signal).then(
					() => null,
					() => null,
				),
			]);
		const [gas, recipientProblem] = await Promise.all([
			claimer ? bounded(gasHeldOn(to, claimer.address)) : null,
			typed && isValidAddress(typed, to) ? bounded(recipientProblemOn(to, typed)) : null,
		]);
		giveUp.abort();
		if (seq === destinationSeq && !destroyed) stores.$destination.set({ gas, recipientProblem });
	}
	for (const store of [stores.$destinationChain, stores.$destinationAccount, stores.$recipient]) {
		cleanups.push(store.listen(() => void refreshDestination()));
	}

	/**
	 * What the form's transfer mints at worst, net of fees: what Circle takes, up to `maxFee`, is
	 * only known from the attested message. Between a keystroke and its quote, a fee far above any
	 * Circle charges stands in, so the warnings do not come and go with every key: they show only
	 * when even that leaves too little. With nothing entered there is no transfer to warn about.
	 */
	function formNetAmount(): bigint | null {
		let amount: bigint;
		try {
			amount = parseUsdc(stores.$amount.get() || '0');
		} catch {
			return null;
		}
		if (amount <= 0n) return MIN_SPONSORED_AMOUNT;
		const quote = currentQuote();
		if (quote) return quote.amount - quote.maxFee;
		return amount - feeFromBps(amount, UNQUOTED_FEE_BPS);
	}

	function claimer(): 'sponsor' | 'executor' | 'wallet' {
		const to = stores.$destinationChain.get();
		const netAmount = formNetAmount();
		if (sponsorServes(stores.$sponsor.get(), stores.$sourceChain.get(), to, netAmount)) {
			return 'sponsor';
		}
		return to.ecosystem === 'sui' && config.sui?.executeTransaction ? 'executor' : 'wallet';
	}

	function warnings(): string[] {
		// The sponsor makes the claim and pays for it. The host's executor submits Sui claims and
		// decides who pays for them. Either way, neither the connected wallet's SUI nor a wallet at
		// the recipient has anything to do with it.
		if (claimer() !== 'wallet') return [];
		const to = stores.$destinationChain.get();
		const coin = gasCoin(to);
		if (!stores.$destinationAccount.get()) {
			// Sending to a typed address with no wallet for that chain connected: an exchange
			// deposit address, or a wallet on another device.
			return stores.$recipient.get()
				? [
						`USDC does not arrive on ${to.name} by itself. After the burn, it has to be claimed on ${to.name} from a wallet that holds ${coin}.`,
					]
				: [];
		}
		return stores.$destination.get().gas === 0n
			? [
					`Your ${to.name} wallet holds no ${coin}. You will need some to claim the USDC on ${to.name}.`,
				]
			: [];
	}

	let quoteSeq = 0;
	async function refreshQuote(): Promise<Quote | null> {
		const seq = ++quoteSeq;
		// The form changed, so what it says about the claim is being read: keep that current.
		void sponsor?.status();
		const from = stores.$sourceChain.get();
		const to = stores.$destinationChain.get();
		stores.$quote.set(null);
		let amount: bigint;
		try {
			amount = parseUsdc(stores.$amount.get() || '0');
		} catch {
			return null;
		}

		let quoted = false;
		let tiers: Awaited<ReturnType<typeof iris.getBurnFees>> = [];
		let fastAvailable = false;
		let fastReason: string | null = from.fastTransferAsSource
			? null
			: `${from.name} only supports standard transfers`;
		try {
			tiers = await iris.getBurnFees(from.domain, to.domain);
			quoted = true;
			const hasFastTier = tiers.some((t) => t.finalityThreshold === FINALITY_THRESHOLD.fast);
			fastAvailable = from.fastTransferAsSource && hasFastTier;
			if (from.fastTransferAsSource && !hasFastTier) {
				fastReason = 'Circle does not offer Fast Transfer on this route';
			}
		} catch (error) {
			// Circle does not quote every route (Sui today, and the sandbox for some testnets).
			// Standard transfers carry no Circle fee, so they stay available without a quote.
			if (from.fastTransferAsSource) {
				fastReason =
					error instanceof IrisError
						? 'Circle has not published Fast Transfer fees for this route yet'
						: "Couldn't fetch Circle's fee quote";
			}
		}
		if (seq !== quoteSeq) return stores.$quote.get();

		stores.$fastAvailable.set(fastAvailable);
		stores.$fastUnavailableReason.set(fastAvailable ? null : fastReason);

		const canStandard = allowedSpeeds.includes('standard');
		const speed: TransferSpeed =
			preferredSpeed === 'fast' && fastAvailable ? 'fast' : canStandard ? 'standard' : 'fast';
		if (speed === 'fast' && !fastAvailable) {
			// Host allows only fast transfers and this route cannot do them.
			stores.$quoteError.set(fastReason ?? 'Fast Transfer is not available for this route');
			return null;
		}
		stores.$quoteError.set(null);
		if (stores.$speed.get() !== speed) stores.$speed.set(speed);

		const feeBps =
			tiers.find((t) => t.finalityThreshold === FINALITY_THRESHOLD[speed])?.minimumFee ?? 0;
		const fee = feeFromBps(amount, feeBps);
		// Give fast transfers a small buffer above the quoted minimum so the attester does not
		// reject the message if the fee moves between quote and burn; maxFee must stay < amount.
		const buffered = speed === 'fast' ? fee + feeFromBps(amount, 1) : fee;
		const maxFee = amount > 0n && buffered >= amount ? amount - 1n : buffered;
		const quote: Quote = {
			from: from.key,
			to: to.key,
			speed,
			amount,
			feeBps,
			fee,
			maxFee,
			minFinalityThreshold: FINALITY_THRESHOLD[speed],
			receiveAmount: amount - fee,
			quoted,
			estimate: estimateFor(from, speed),
		};
		stores.$quote.set(quote);
		return quote;
	}

	/** The quote only counts if it was computed for exactly what the form shows now. */
	function currentQuote(): Quote | null {
		const quote = stores.$quote.get();
		if (!quote) return null;
		let amount: bigint;
		try {
			amount = parseUsdc(stores.$amount.get() || '0');
		} catch {
			return null;
		}
		if (
			quote.amount !== amount ||
			quote.from !== stores.$fromChain.get() ||
			quote.to !== stores.$toChain.get() ||
			quote.speed !== stores.$speed.get()
		) {
			return null;
		}
		return quote;
	}

	// --- Form actions ---------------------------------------------------------------------
	function setFromChain(key: ChainKey) {
		if (!routes.from.some((c) => c.key === key)) throw new Error(`"${key}" is not a valid source`);
		stores.$fromChain.set(key);
		const options = destinationsFor(routes, key);
		if (!options.some((c) => c.key === stores.$toChain.get())) {
			stores.$toChain.set(options[0]!.key);
		}
		onRouteChanged();
	}

	function setToChain(key: ChainKey) {
		const options = destinationsFor(routes, stores.$fromChain.get());
		if (!options.some((c) => c.key === key)) {
			throw new Error(`"${key}" is not a valid destination`);
		}
		stores.$toChain.set(key);
		onRouteChanged();
	}

	function setCounterpartChain(key: ChainKey) {
		if (stores.$fromChain.get() === 'sui') setToChain(key);
		else setFromChain(key);
	}

	function flipDirection() {
		if (direction !== 'both') return;
		const from = stores.$fromChain.get();
		const to = stores.$toChain.get();
		if (
			routes.from.some((c) => c.key === to) &&
			destinationsFor(routes, to).some((c) => c.key === from)
		) {
			stores.$fromChain.set(to);
			stores.$toChain.set(from);
			onRouteChanged();
		}
	}

	function onRouteChanged() {
		// A locked recipient is the host's: an address that does not fit the new route fails
		// `validate`, and nothing is sent to it.
		if (recipientEditable) stores.$recipient.set('');
		stores.$balance.setKey('source', null);
		stores.$quote.set(null);
		if (needsNonSui()) void wallets().catch(() => undefined);
		void refreshBalance();
		void refreshQuote();
	}

	function setAmount(value: string) {
		stores.$amount.set(value);
		stores.$quote.set(null);
		void refreshQuote();
	}

	function setSpeed(speed: TransferSpeed) {
		if (!allowedSpeeds.includes(speed)) return;
		if (speed === 'fast' && stores.$fastAvailable.get() === false) return;
		preferredSpeed = speed;
		stores.$speed.set(speed);
		stores.$quote.set(null);
		void refreshQuote();
	}

	function setRecipient(address: string) {
		stores.$recipient.set(address.trim());
	}

	async function connect(ecosystem: 'evm' | 'solana') {
		const adapters = await wallets();
		await adapters[ecosystem].connect();
	}

	async function disconnect(ecosystem: 'evm' | 'solana') {
		const adapters = await wallets();
		await adapters[ecosystem].disconnect();
	}

	function validate(): string | null {
		const from = stores.$sourceChain.get();
		const to = stores.$destinationChain.get();
		if (dAppKit.stores.$currentNetwork.get() !== suiChain.suiNetwork) {
			return `Switch your Sui wallet to ${suiChain.suiNetwork}`;
		}
		const sourceAccount = stores.$sourceAccount.get();
		if (!sourceAccount) return `Connect your ${from.name} wallet`;
		let amount: bigint;
		try {
			amount = parseUsdc(stores.$amount.get());
		} catch {
			return 'Enter an amount';
		}
		if (amount <= 0n) return 'Enter an amount';
		const balance = stores.$balance.get().source;
		if (balance !== null && amount > balance) return 'Insufficient USDC balance';
		const recipient = stores.$recipient.get() || stores.$destinationAccount.get()?.address;
		if (!recipient) {
			return recipientEditable
				? `Connect your ${to.name} wallet or enter a recipient`
				: `Connect your ${to.name} wallet`;
		}
		if (!isValidAddress(recipient, to)) return `Invalid ${to.name} address`;
		const recipientProblem = stores.$recipient.get() && stores.$destination.get().recipientProblem;
		if (recipientProblem) return recipientProblem;
		const quoteError = stores.$quoteError.get();
		if (quoteError) return quoteError;
		const quote = currentQuote();
		if (!quote) return QUOTE_PENDING;
		if (quote.maxFee >= amount) return 'Amount is too small to cover the fee';
		return null;
	}

	// --- Transfers -------------------------------------------------------------------------
	function upsert(transfer: TransferRecord) {
		const list = readStored();
		const index = list.findIndex((t) => t.id === transfer.id);
		const next =
			index === -1 ? [transfer, ...list] : list.map((t) => (t.id === transfer.id ? transfer : t));
		writeStored(next);
		emit({ type: 'transfer:updated', transfer });
	}

	async function execute(
		record: TransferRecord,
		options: { stopAfterAttestation?: boolean; background?: boolean } = {},
	): Promise<TransferRecord> {
		const key = runKey(record.id);
		if (RUNNING.has(key)) throw new Error('Transfer is already running');
		if (runningElsewhere(record.id)) {
			throw new Error('This transfer is being handled in another tab.');
		}
		RUNNING.add(key);
		const releaseLease = takeLease(record.id);
		const controller = new AbortController();
		controllers.set(record.id, controller);
		// The card puts the active transfer first, and one nobody asked for must not move it.
		if (!options.background) stores.$activeTransferId.set(record.id);
		let burned = !!record.sourceTxHash;
		const stored = () => readStored().find((t) => t.id === record.id);
		try {
			const result = await runTransfer(record, {
				dAppKit,
				executeSuiTransaction: config.sui?.executeTransaction,
				wallets,
				iris,
				chains,
				signal: controller.signal,
				sponsor,
				sponsorSingleAttempt: options.background,
				stopAfterAttestation: options.stopAfterAttestation,
				onUpdate: (transfer) => {
					// The run works on the copy of the record it started with. Whether the user has
					// dismissed the transfer since then is not the run's to say: keep what is stored.
					const now = stored();
					upsert(now ? { ...transfer, hidden: now.hidden } : transfer);
					// The balance changed when the burn confirmed. Show that now: the form is free
					// again from this point, and the rest of the transfer can take minutes.
					if (!burned && transfer.sourceTxHash && transfer.status === 'attesting') {
						burned = true;
						void refreshBalance();
					}
				},
			});
			const latest = stored() ?? result;
			if (latest.status === 'complete') emit({ type: 'transfer:complete', transfer: latest });
			void refreshBalance();
			return latest;
		} catch (error) {
			const latest = stored() ?? record;
			emit({ type: 'transfer:failed', transfer: latest, error });
			void refreshBalance();
			throw error;
		} finally {
			controllers.delete(record.id);
			RUNNING.delete(key);
			releaseLease();
			lastRun.set(record.id, Date.now());
			// That a run has ended is in no store, and the last update of a run reaches the card
			// while it still counts as running. Draw it again, as another tab's ending does.
			stores.$transfers.set([...stores.$transfers.get()]);
		}
	}

	async function transfer(): Promise<TransferRecord> {
		const problem = validate();
		if (problem) throw new Error(problem);
		const quote = currentQuote()!;
		const from = stores.$sourceChain.get();
		const to = stores.$destinationChain.get();
		const recipient = normalizeAddress(
			stores.$recipient.get() || stores.$destinationAccount.get()!.address,
			to,
		);
		const now = Date.now();
		const record: TransferRecord = {
			id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
			network,
			from: from.key,
			to: to.key,
			amount: quote.amount.toString(),
			maxFee: quote.maxFee.toString(),
			speed: quote.speed,
			sender: stores.$sourceAccount.get()!.address,
			recipient,
			status: 'pending',
			createdAt: now,
			updatedAt: now,
		};
		upsert(record);
		return execute(record, { stopAfterAttestation: !claimsByItself });
	}

	async function resume(id: string): Promise<TransferRecord> {
		const record = readStored().find((t) => t.id === id);
		if (!record) throw new Error(`Unknown transfer ${id}`);
		return execute({ ...record, error: undefined }, { stopAfterAttestation: !claimsByItself });
	}

	async function claim(id: string): Promise<TransferRecord> {
		const record = readStored().find((t) => t.id === id);
		if (!record) throw new Error(`Unknown transfer ${id}`);
		if (!record.message || !record.attestation) {
			throw new CctpKitError(
				'Circle has not attested this transfer yet, so there is nothing to claim.',
			);
		}
		return execute({ ...record, error: undefined });
	}

	/** The user asked for this transfer by hash, so list it whichever wallet is connected. */
	function track(id: string) {
		stores.$trackedTransferIds.set(new Set([...stores.$trackedTransferIds.get(), id]));
	}

	/** Circle's record of a burn, or null when it has none for that transaction. */
	async function circleKnows(domain: number, txHash: string): Promise<IrisMessage | null> {
		try {
			return (await iris.getMessagesByTxHash(domain, txHash)).messages[0] ?? null;
		} catch (error) {
			if (error instanceof IrisError && error.status === 404) return null;
			throw error;
		}
	}

	/** The transfer that a claim settled. Circle is asked by the source and nonce of its message. */
	async function transferClaimedWith(sourceDomain: number, nonce: string) {
		const from = chains.find((c) => c.domain === sourceDomain);
		if (!from) return null;
		try {
			const found = await iris.getMessagesByNonce(sourceDomain, nonce);
			const message = found.messages[0];
			return message && found.sourceTxHash
				? { from, sourceTxHash: found.sourceTxHash, message, burn: null }
				: null;
		} catch (error) {
			if (error instanceof IrisError && error.status === 404) return null;
			throw error;
		}
	}

	const LOOKUP_MS = 8_000;

	interface FoundTransfer {
		from: ChainDefinition;
		sourceTxHash: string;
		message: IrisMessage | null;
		/** The burn as its own chain shows it, for one Circle has not caught up with yet. */
		burn: EvmBurnDetails | null;
		/** Set when the transaction that was pasted is the claim, not the burn. */
		claimedIn?: string;
	}

	/**
	 * Find the transfer a transaction belongs to. The transaction may be the burn or the claim,
	 * and for an EVM hash nothing says which chain it is on.
	 */
	async function findTransfer(
		txHash: string,
		kind: 'evm' | 'sui' | 'solana',
		hint?: ChainDefinition,
	): Promise<FoundTransfer | null> {
		if (kind !== 'evm') {
			const chain = chains.find((c) => c.ecosystem === kind);
			if (!chain) throw new Error(`${kind} is not enabled in this kit`);
			const message = await circleKnows(chain.domain, txHash);
			if (message) return { from: chain, sourceTxHash: txHash, message, burn: null };
			// Not a burn Circle knows. It may be the transaction that claimed one.
			const claimed = await within(
				LOOKUP_MS,
				chain.ecosystem === 'sui'
					? getSuiClaimedMessage(dAppKit.getClient(chain.suiNetwork), chain, txHash)
					: getSolanaClaimedMessage(chain as SolanaChainDefinition, txHash),
			);
			if (!claimed) return null;
			const parsed = parseMessageV2(bytesToHex(claimed));
			const transfer = await transferClaimedWith(parsed.sourceDomain, bytesToHex(parsed.nonce));
			return transfer && { ...transfer, claimedIn: txHash };
		}

		const evmChains = chains.filter((c): c is EvmChainDefinition => c.ecosystem === 'evm');
		const named = hint?.ecosystem === 'evm' ? hint : undefined;
		// With its chain named, Circle is asked first: one request, and it knows a burn in seconds.
		if (named) {
			const message = await circleKnows(named.domain, txHash);
			if (message) return { from: named, sourceTxHash: txHash, message, burn: null };
		}
		// Otherwise every chain is asked for the transaction itself, and the one that has it
		// answers. Circle is not asked once per chain: its limit on requests is per visitor, and
		// someone who goes over it gets no attestations either for some minutes.
		const asked = named ? [named, ...evmChains.filter((c) => c !== named)] : evmChains;
		const answers = await Promise.all(
			asked.map((chain) => within(LOOKUP_MS, getEvmCctpActivity(chain, txHash as `0x${string}`))),
		);
		const at = answers.findIndex((answer) => answer?.burn || answer?.claim);
		if (at === -1) return null;
		const chain = asked[at]!;
		const { burn, claim } = answers[at]!;
		if (burn) {
			return {
				from: chain,
				sourceTxHash: txHash,
				message: await circleKnows(chain.domain, txHash),
				burn,
			};
		}
		const transfer = await transferClaimedWith(claim!.sourceDomain, claim!.nonce);
		return transfer && { ...transfer, claimedIn: txHash };
	}

	async function importTransfer(input: { txHash: string; sourceChain?: ChainKey }) {
		// A hash or an explorer's link to it, of the burn or of the claim.
		const pasted = parseTxReference(input.txHash, chains);
		const txHash = pasted.txHash;
		const kind = classifyTxHash(txHash);
		if (kind === 'unknown') {
			throw new CctpKitError('That does not look like a transaction hash, or a link to one');
		}
		const stored = (hash: string) =>
			readStored().find((t) => t.sourceTxHash === hash || t.destinationTxHash === hash);
		const show = (record: TransferRecord) => {
			track(record.id);
			stores.$transfers.set(readStored());
			if (!RUNNING.has(runKey(record.id)) && record.status !== 'complete') {
				void execute({ ...record, error: undefined }, { stopAfterAttestation: true }).catch(
					() => undefined,
				);
			}
			return record;
		};
		const existing = stored(txHash);
		if (existing) return show(existing);

		// A chain the caller names wins over the one a link points at.
		const hintKey = input.sourceChain ?? pasted.chain;
		const hint = hintKey ? chains.find((c) => c.key === hintKey) : undefined;
		if (hintKey && !hint) throw new Error(`Unknown chain "${hintKey}"`);
		if (hint && hint.ecosystem !== kind) {
			throw new CctpKitError(`That hash is a ${kind} transaction, not ${hint.name}`);
		}
		const found = await findTransfer(txHash, kind, hint);
		if (!found) {
			throw new CctpKitError(
				'No USDC transfer was found for that transaction. Paste the transaction that sent the USDC, or the one that claimed it.',
			);
		}
		const { from, sourceTxHash, message } = found;

		// Reached through its claim, the transfer may already be here under its burn.
		const known = found.claimedIn ? stored(sourceTxHash) : undefined;
		if (known) {
			if (!known.destinationTxHash) {
				const now = Date.now();
				upsert({
					...known,
					status: 'complete',
					destinationTxHash: found.claimedIn,
					error: undefined,
					completedAt: known.completedAt ?? now,
					updatedAt: now,
				});
			}
			return show(readStored().find((t) => t.id === known.id) ?? known);
		}

		let details: BurnDetails | null = message ? burnDetailsFromIris(message) : null;
		if (!details && found.burn) {
			details = {
				amount: found.burn.amount,
				destinationDomain: found.burn.destinationDomain,
				mintRecipient: hexToBytes(found.burn.mintRecipient),
				sender: found.burn.depositor,
				maxFee: found.burn.maxFee,
				minFinalityThreshold: found.burn.minFinalityThreshold,
			};
		}
		if (!details) {
			throw new CctpKitError('Circle has not decoded this transfer yet. Try again in a minute.');
		}

		// On Solana the mint recipient is a token account; store the wallet that owns it so a
		// later claim can (re)create the account and the UI shows a wallet address.
		let recipient: string | undefined;
		const to = chains.find((c) => c.domain === details.destinationDomain);
		if (to?.ecosystem === 'solana') {
			const owner = await getSolanaTokenAccountOwner(
				to,
				new PublicKey(details.mintRecipient),
			).catch(() => null);
			recipient = owner?.toBase58();
		}
		const burnedAt = (await lookupBurnTime(from, sourceTxHash).catch(() => null)) ?? undefined;
		let record = buildImportedRecord({
			network,
			chains,
			from,
			txHash: sourceTxHash,
			details,
			message,
			recipient,
			burnedAt,
		});
		if (found.claimedIn) {
			record = {
				...record,
				status: 'complete',
				destinationTxHash: found.claimedIn,
				completedAt: Date.now(),
			};
		}
		upsert(record);
		track(record.id);
		if (record.status === 'readyToMint' && !awaitsSponsor(record)) {
			// It may have been claimed already. Say so now, not after a press on Claim.
			await within(
				LOOKUP_MS,
				settleClaimed((t) => t.id === record.id && waitsAtClaim(t)),
			);
		} else if (record.status !== 'complete') {
			void execute(record, { stopAfterAttestation: true }).catch(() => undefined);
		}
		return readStored().find((t) => t.id === record.id) ?? record;
	}

	/** Source-chain confirmation time of a burn, in ms; null for a transaction that failed. */
	async function lookupBurnTime(from: ChainDefinition, txHash: string): Promise<number | null> {
		switch (from.ecosystem) {
			case 'evm':
				return getEvmTransactionTime(from, txHash as `0x${string}`);
			case 'sui':
				return getSuiTransactionTime(dAppKit.getClient(from.suiNetwork), txHash);
			case 'solana':
				return getSolanaTransactionTime(from, txHash);
		}
	}

	/**
	 * Records written before `burnedAt` existed (or tracked before we looked it up) count their
	 * wait from the wrong moment. Fill it in once from the chain, in the background.
	 */
	async function backfillBurnTimes() {
		for (const record of readStored()) {
			if (!record.sourceTxHash || record.burnedAt) continue;
			const from = chains.find((c) => c.key === record.from);
			if (!from) continue;
			const burnedAt = await lookupBurnTime(from, record.sourceTxHash).catch(() => null);
			if (!burnedAt || destroyed) continue;
			const latest = readStored().find((t) => t.id === record.id);
			if (!latest || latest.burnedAt) continue;
			upsert({
				...latest,
				burnedAt,
				createdAt: Math.min(latest.createdAt, burnedAt),
				attestingSince: Math.min(latest.attestingSince ?? burnedAt, burnedAt),
			});
		}
	}

	function isRunning(id: string) {
		return RUNNING.has(runKey(id)) || runningElsewhere(id);
	}

	function setHidden(id: string, hidden: boolean) {
		const list = readStored();
		if (!list.some((t) => t.id === id)) return;
		writeStored(list.map((t) => (t.id === id ? { ...t, hidden, updatedAt: Date.now() } : t)));
		if (hidden && stores.$activeTransferId.get() === id) stores.$activeTransferId.set(null);
	}

	function dismiss(id: string) {
		setHidden(id, true);
	}

	function restore(id: string) {
		setHidden(id, false);
	}

	function remove(id: string) {
		controllers.get(id)?.abort();
		controllers.delete(id);
		writeStored(readStored().filter((t) => t.id !== id));
		if (stores.$activeTransferId.get() === id) stores.$activeTransferId.set(null);
	}

	function removeUnburned(id: string): boolean {
		const stored = readStored().find((t) => t.id === id);
		const removable =
			!!stored &&
			!stored.sourceTxHash &&
			!stored.sourceBatchId &&
			!stored.droppedSourceTxHash &&
			!stored.attestation &&
			stored.status !== 'complete' &&
			!isRunning(id);
		if (!removable) {
			// This page's copy was out of date. Show what is true instead.
			stores.$transfers.set(readStored());
			return false;
		}
		remove(id);
		return true;
	}

	function destroy() {
		destroyed = true;
		for (const controller of controllers.values()) controller.abort();
		controllers.clear();
		for (const cleanup of cleanups.splice(0)) cleanup();
	}

	// --- Deposit addresses.
	function depositChains(): ChainDefinition[] {
		return depositChainsFor(network, routes, depositBaseUrl);
	}
	function depositSource(from: ChainKey) {
		const chain = depositChains().find((c) => c.key === from);
		const contract = DEPOSIT_CONTRACTS[network][from];
		if (!chain || !contract)
			throw new CctpKitError(`Deposit addresses are not available on ${from}`);
		return { chain, contract };
	}
	function depositAddress(input: { from: ChainKey; recipient: string; owner?: string | null }) {
		const { chain, contract } = depositSource(input.from);
		const recovery = config.deposit?.recovery ?? 'none';
		const owner = recovery === 'none' ? null : input.owner?.trim() || null;
		if (recovery === 'required' && !owner) {
			throw new CctpKitError(`Enter a ${chain.name} recovery address`);
		}
		return deriveDepositAddress({ chain, contract, recipient: input.recipient, owner });
	}

	// Recovery addresses, per Sui recipient and source ecosystem, next to the transfer list.
	const recoveryKey = `${storageKey}:recovery`;
	let recoveriesInMemory: Record<string, string> = {};
	// Without storage, or once a write to it fails, the saved addresses live in memory.
	let recoveriesInStorage = !!storage;
	function readRecoveries(): Record<string, string> {
		if (!storage || !recoveriesInStorage) return recoveriesInMemory;
		try {
			const parsed = JSON.parse(storage.getItem(recoveryKey) ?? '{}');
			return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
		} catch {
			return {};
		}
	}
	function recoverySlot(input: { from: ChainKey; recipient: string }) {
		const { chain } = depositSource(input.from);
		const recipient = input.recipient.trim().toLowerCase();
		if (!/^0x[0-9a-f]{64}$/.test(recipient)) {
			throw new CctpKitError('Enter a full Sui address (0x and 64 hex)');
		}
		return { chain, key: `${recipient}:${chain.ecosystem}` };
	}
	function savedRecovery(input: { from: ChainKey; recipient: string }): string | null {
		try {
			return readRecoveries()[recoverySlot(input).key] ?? null;
		} catch {
			return null;
		}
	}
	function saveRecovery(input: { from: ChainKey; recipient: string; owner: string | null }) {
		const { chain, key } = recoverySlot(input);
		const next = { ...readRecoveries() };
		if (input.owner === null) delete next[key];
		else next[key] = normalizeRecoveryAddress(chain, input.owner);
		recoveriesInMemory = next;
		if (storage && recoveriesInStorage) {
			try {
				storage.setItem(recoveryKey, JSON.stringify(next));
			} catch {
				recoveriesInStorage = false;
			}
		}
	}

	function recoveryRecipients(input: { from: ChainKey; owner: string }): string[] {
		const { chain } = depositSource(input.from);
		let owner: string;
		try {
			owner = normalizeRecoveryAddress(chain, input.owner);
		} catch {
			return [];
		}
		return Object.entries(readRecoveries())
			.filter(([key, value]) => key.endsWith(`:${chain.ecosystem}`) && value === owner)
			.map(([key]) => key.slice(0, key.indexOf(':')));
	}

	let recoveryMode: Promise<boolean> | undefined;
	function recoveryAvailable(): Promise<boolean> {
		if (!depositBaseUrl) return Promise.resolve(false);
		const doFetch = config.deposit?.fetch ?? globalThis.fetch.bind(globalThis);
		// With no query the service answers 501 when recovery is off, and 400 when it is on.
		recoveryMode ??= doFetch(new URL('/api/deposit/assets', depositBaseUrl), {
			signal: AbortSignal.timeout(10_000),
		}).then(
			(response) => response.status !== 501 && response.status < 500,
			() => {
				recoveryMode = undefined; // ask again next time: it may only have been offline
				return false;
			},
		);
		return recoveryMode;
	}

	function recoverLink(input: { from: ChainKey; recipient: string }): string | null {
		const deposit = config.deposit;
		if ((deposit?.recovery ?? 'none') === 'none' || deposit?.recoverUrl === false) return null;
		const { chain } = depositSource(input.from);
		const url = new URL(deposit?.recoverUrl ?? DEFAULT_RECOVER_URL, globalThis.location?.href);
		url.searchParams.set('network', network);
		url.searchParams.set('chain', chain.key);
		const recipient = input.recipient.trim().toLowerCase();
		if (recipient) {
			url.searchParams.set('recipient', recipient);
			const owner = savedRecovery({ from: chain.key, recipient });
			if (owner) url.searchParams.set('recovery', owner);
		}
		return url.toString();
	}

	function suiUsdcBalance(address: string): Promise<bigint> {
		return getSuiUsdcBalance(dAppKit.getClient(suiChain.suiNetwork), suiChain, address);
	}

	function depositAssets(input: { from: ChainKey; recipient: string; owner: string | null }) {
		depositSource(input.from);
		return requestDepositAssets({
			baseUrl: depositBaseUrl!,
			fetch: config.deposit?.fetch,
			chain: input.from,
			recipient: input.recipient.toLowerCase(),
			owner: input.owner,
		});
	}

	async function recoverDepositAsset(input: {
		from: ChainKey;
		recipient: string;
		asset: RecoveryAsset;
	}): Promise<string> {
		const { chain, contract } = depositSource(input.from);
		const adapters = await wallets();
		if (chain.ecosystem === 'evm' && contract.ecosystem === 'evm') {
			const account = adapters.evm.getAccount();
			if (!account) throw new CctpKitError('Connect the recovery wallet');
			const walletClient = await adapters.evm.getWalletClient(chain);
			if (!walletClient.account) throw new CctpKitError('Connect the recovery wallet');
			const hash = await walletClient.writeContract({
				account: walletClient.account,
				chain: chain.viemChain,
				...evmRecoverCall(contract, walletClient.account.address, input.recipient, input.asset),
			});
			return waitForEvmReceipt(chain, hash);
		}
		if (chain.ecosystem === 'solana' && contract.ecosystem === 'solana') {
			const account = adapters.solana.getAccount();
			if (!account) throw new CctpKitError('Connect the recovery wallet');
			const transaction = await buildSolanaRecoverTransaction({
				chain,
				contract,
				owner: account.address,
				recipient: input.recipient,
				asset: input.asset,
			});
			const signature = await adapters.solana.signAndSendTransaction(
				transaction,
				getSolanaConnection(chain),
			);
			// No expiry block from here: the wallet may sign with a blockhash of its own.
			await waitForSolanaConfirmation(chain, signature);
			return signature;
		}
		throw new CctpKitError(`Nothing can be recovered on ${chain.name}`);
	}

	let stopDepositWatch: (() => void) | undefined;
	function watchDeposit(input: { from: ChainKey; recipient: string; owner?: string | null }) {
		stopDepositWatch?.();
		const { chain, contract } = depositSource(input.from);
		const derived = depositAddress(input);
		const controller = new AbortController();
		const initial: DepositState = {
			...derived,
			from: chain.key,
			recipient: input.recipient.toLowerCase(),
			phase: 'waiting',
			balance: null,
			minimum: minimumDeposit(contract),
			keeperFee: contract.keeperFee,
			incoming: null,
			burns: [],
		};
		stores.$deposit.set(initial);
		void watchDepositAddress(
			initial,
			{
				readBalance: () => depositBalance(chain, derived),
				findIncoming: () => findIncomingDeposit(chain, derived),
				process: (incoming) =>
					requestDepositProcess({
						baseUrl: depositBaseUrl!,
						fetch: config.deposit?.fetch,
						chain: chain.key,
						recipient: initial.recipient,
						owner: derived.owner,
						txHash: incoming?.txHash,
					}),
				// Circle, or the chain's node, may not have a fresh burn yet: the watcher asks again.
				track: async (burnTx) => {
					const record = await importTransfer({ txHash: burnTx, sourceChain: chain.key });
					stores.$activeTransferId.set(record.id);
				},
				update: (state) => {
					if (stores.$deposit.get()?.address === state.address) stores.$deposit.set(state);
				},
				sleep: (ms, signal) => sleep(ms, signal),
			},
			controller.signal,
		).catch(() => undefined);
		const stop = () => {
			controller.abort();
			if (stopDepositWatch === stop) stopDepositWatch = undefined;
			if (stores.$deposit.get()?.address === derived.address) stores.$deposit.set(null);
		};
		stopDepositWatch = stop;
		return stop;
	}
	cleanups.push(() => stopDepositWatch?.());

	/** An attested transfer that only needs claiming, and that the sponsor may yet claim. */
	function awaitsSponsor(record: TransferRecord): boolean {
		if (!sponsor || !record.message || !record.attestation || record.destinationTxHash)
			return false;
		if (record.hidden || record.sponsorClaim === 'refused') return false;
		if (!(waitsAtClaim(record) || record.status === 'minting')) return false;
		const from = chains.find((c) => c.key === record.from);
		const to = chains.find((c) => c.key === record.to);
		return (
			!!from &&
			to?.ecosystem === 'sui' &&
			!sponsor.denies(from.domain) &&
			amountServed(netAmountOf(record.message))
		);
	}

	function sponsorState(record: TransferRecord): 'claiming' | SponsorFailure | null {
		if (!sponsor) return null;
		if (isRunning(record.id)) {
			const from = chains.find((c) => c.key === record.from);
			const to = chains.find((c) => c.key === record.to);
			const claiming =
				record.sponsorClaim === 'pending' &&
				!!from &&
				!!to &&
				sponsorServes(stores.$sponsor.get(), from, to, netAmountOf(record.message));
			return claiming ? 'claiming' : null;
		}
		if (!waitsAtClaim(record) || config.sui?.executeTransaction) return null;
		if (record.sponsorClaim === 'refused') return 'refused';
		// Only what will be tried again is said to be: a source denied since then will not be.
		return record.sponsorClaim === 'unavailable' && awaitsSponsor(record) ? 'unavailable' : null;
	}

	// Pick up transfers interrupted by a reload: keep polling for attestations, but stop short
	// of the mint, which needs the user's wallet (the widget shows Claim). With a sponsor, one
	// that only needs claiming is picked up too, unless the sponsor refused it: the service has no
	// watcher, so nothing else will send it there. Skip anything another kit on the page,
	// or another tab, is already driving. A tab that died without releasing its claim holds it a
	// little longer, so look again once the claims seen here have lapsed.
	let resumeTimer: ReturnType<typeof setTimeout> | undefined;
	cleanups.push(() => clearTimeout(resumeTimer));
	function resumeInterrupted() {
		let lookAgainAt = 0;
		for (const record of readStored()) {
			const interrupted =
				record.status === 'attesting' ||
				record.status === 'minting' ||
				(record.status === 'burning' && !!record.sourceTxHash) ||
				// Failed while waiting for the attestation (e.g. an old timeout or a network
				// outage): the burn was sent, so keep watching for it.
				(record.status === 'failed' && !!record.sourceTxHash && !record.attestation);
			if (!(interrupted || awaitsSponsor(record)) || RUNNING.has(runKey(record.id))) continue;
			const holder = leaseHolder(record.id);
			if (holder && holder.owner !== PAGE_ID) {
				lookAgainAt = Math.max(lookAgainAt, holder.until);
				continue;
			}
			void execute({ ...record, error: undefined }, { stopAfterAttestation: true }).catch(
				() => undefined,
			);
		}
		if (lookAgainAt && !destroyed) {
			resumeTimer = setTimeout(resumeInterrupted, lookAgainAt - Date.now() + 1_000);
			(resumeTimer as { unref?: () => void }).unref?.();
		}
	}
	resumeInterrupted();

	function waitsAtClaim(record: TransferRecord) {
		return record.status === 'readyToMint' || record.status === 'failed';
	}

	/**
	 * A transfer that is waiting to be claimed may have been claimed already: from another
	 * device, or by someone who submitted it for the recipient. Look when the page loads, so the
	 * card does not offer a claim that can only fail. A lookup that cannot be made changes nothing.
	 */
	async function settleClaimed(looksAt: (record: TransferRecord, to: ChainDefinition) => boolean) {
		for (const record of readStored()) {
			if (destroyed) return;
			if (!record.message || !record.attestation || record.destinationTxHash) continue;
			const to = chains.find((c) => c.key === record.to);
			if (!to || !looksAt(record, to) || isRunning(record.id)) continue;
			// Bounded, because a pass that hangs would hold up every pass after it.
			const claimed = await within(LOOKUP_MS, isNonceUsed(to, record.message, { dAppKit }));
			const latest = readStored().find((t) => t.id === record.id);
			if (
				!claimed ||
				destroyed ||
				!latest ||
				latest.destinationTxHash ||
				latest.status === 'complete' ||
				isRunning(latest.id)
			) {
				continue;
			}
			const now = Date.now();
			const settled: TransferRecord = {
				...latest,
				status: 'complete',
				error: undefined,
				sponsorClaim: undefined,
				completedAt: now,
				updatedAt: now,
			};
			upsert(settled);
			emit({ type: 'transfer:complete', transfer: settled });
		}
	}

	let settling = false;
	async function settleOnce(looksAt: Parameters<typeof settleClaimed>[0]) {
		if (settling) return;
		settling = true;
		try {
			await settleClaimed(looksAt);
		} finally {
			settling = false;
		}
	}
	void settleOnce(waitsAtClaim);

	/**
	 * A sponsor that could not claim a transfer may be able to now, and with no watcher it will not
	 * find out by itself. A press wins: a transfer that is running is left alone, and the card
	 * offers no Claim during the one attempt this makes. It stops at Claim, so no wallet is asked.
	 */
	function retrySponsor() {
		const now = Date.now();
		for (const record of readStored()) {
			if (record.sponsorClaim !== 'unavailable' || !waitsAtClaim(record)) continue;
			if (!awaitsSponsor(record) || isRunning(record.id)) continue;
			const last = lastRun.get(record.id);
			// Not run here, so another tab has just asked: its wait is not known, so count from now.
			if (last === undefined) lastRun.set(record.id, now);
			if (last === undefined || now - last < SPONSOR_RETRY_MS) continue;
			void execute(
				{ ...record, error: undefined },
				{ stopAfterAttestation: true, background: true },
			).catch(() => undefined);
		}
	}

	// A transfer into Sui can be finished by someone else while this page sits at Claim: the
	// sponsor, another tab or another device. Keep looking for as long as anyone can see the card.
	const settleSuiClaims = () =>
		settleOnce((t, to) => to.ecosystem === 'sui' && t.status !== 'complete' && !t.hidden);
	if (typeof document !== 'undefined') {
		const page = document;
		const whenVisible = () => {
			if (page.visibilityState !== 'visible') return;
			void settleSuiClaims();
			retrySponsor();
		};
		const timer = setInterval(whenVisible, SETTLE_INTERVAL_MS);
		(timer as { unref?: () => void }).unref?.();
		page.addEventListener?.('visibilitychange', whenVisible);
		cleanups.push(() => {
			clearInterval(timer);
			page.removeEventListener?.('visibilitychange', whenVisible);
		});
	}
	if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		const onFocus = () => void settleSuiClaims();
		window.addEventListener('focus', onFocus);
		cleanups.push(() => window.removeEventListener('focus', onFocus));
	}

	void backfillBurnTimes();
	void refreshBalance();
	void refreshQuote();
	void refreshDestination();

	return {
		config,
		network,
		chains,
		routes,
		allowedSpeeds,
		stores,
		iris,
		wallets,
		setFromChain,
		setToChain,
		setCounterpartChain,
		flipDirection,
		setAmount,
		setSpeed,
		setRecipient,
		connect,
		disconnect,
		refreshBalance,
		refreshQuote,
		validate,
		warnings,
		claimer,
		sponsorState,
		transfer,
		resume,
		claim,
		importTransfer,
		depositChains,
		depositAddress,
		watchDeposit,
		savedRecovery,
		saveRecovery,
		recoveryRecipients,
		recoveryAvailable,
		recoverLink,
		suiUsdcBalance,
		depositAssets,
		recoverDepositAsset,
		isRunning,
		dismiss,
		restore,
		remove,
		removeUnburned,
		destroy,
	};
}

/** Source chains with deposit contracts that can reach Sui on these routes; none without a service. */
/** The Sui bridge app's recover page, which always has recovery mode. */
const DEFAULT_RECOVER_URL = 'https://bridge.sui.io/usdc/recover';

function depositChainsFor(
	network: Network,
	routes: ResolvedRoutes,
	baseUrl: string | undefined,
): ChainDefinition[] {
	if (!baseUrl) return [];
	const contracts = DEPOSIT_CONTRACTS[network];
	return routes.from.filter(
		(c) =>
			!!contracts[c.key] &&
			contracts[c.key]!.ecosystem === c.ecosystem &&
			destinationsFor(routes, c.key).some((d) => d.ecosystem === 'sui'),
	);
}

/** Attestation wait for a source chain and speed, from Circle's published finality table. */
export function estimateFor(
	chain: ChainDefinition,
	speed: TransferSpeed,
): { minSeconds: number; maxSeconds: number } {
	const range = (speed === 'fast' && chain.finality.fast) || chain.finality.standard;
	return { minSeconds: range[0], maxSeconds: range[1] };
}

function pickInitialFrom(
	routes: ResolvedRoutes,
	preferred: ChainKey | undefined,
	direction: string,
): ChainKey {
	if (preferred && routes.from.some((c) => c.key === preferred)) return preferred;
	if (direction === 'both') {
		// Default to bridging *into* Sui from Ethereum when available, since that is the common
		// onboarding path for a Sui dapp.
		const ethereum = routes.from.find((c) => c.key === 'ethereum');
		if (ethereum && destinationsFor(routes, 'ethereum').length) return 'ethereum';
	}
	return routes.from[0]!.key;
}

function pickInitialTo(
	routes: ResolvedRoutes,
	from: ChainKey,
	preferred: ChainKey | undefined,
): ChainKey {
	const options = destinationsFor(routes, from);
	if (preferred && options.some((c) => c.key === preferred)) return preferred;
	if (!options.length) throw new Error(`No destinations available from "${from}"`);
	return options[0]!.key;
}

function pickInitialSpeed(
	preferred: TransferSpeed | undefined,
	allowed: TransferSpeed[],
): TransferSpeed {
	if (preferred && allowed.includes(preferred)) return preferred;
	return allowed.includes('fast') ? 'fast' : 'standard';
}

export { findChain };
