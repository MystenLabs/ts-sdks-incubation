// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { atom } from 'nanostores';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCctpKit } from '../../src/core/index.js';
import type { AnyDAppKit, CctpKitConfig, TransferRecord } from '../../src/core/types.js';
import { createInMemoryStorage } from '../../src/utils/storage.js';
import { CctpBridge } from '../../src/web/cctp-bridge.js';
import { burnMessage } from './burn-message.js';

vi.mock('@webcomponents/scoped-custom-element-registry', () => ({}));

const SUI_ADDRESS = `0x${'ab'.repeat(32)}`;
const EVM_ADDRESS = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const DIGEST = 'C1v6NwPuxdXmaag9Wjcnq4TX65fh5QQj5nDVaSGeM39M';
const KEY = 'mysten-cctp-kit:transfers:mainnet';

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** The text of a template, with everything rendered into it. */
function rendered(value: unknown): string {
	if (Array.isArray(value)) return value.map(rendered).join('');
	if (typeof value === 'string') return value;
	if (!value || typeof value !== 'object' || !('strings' in value)) return '';
	const { strings, values } = value as { strings: readonly string[]; values: unknown[] };
	return strings.map((text, i) => text + rendered(values[i])).join('');
}

/** What a template binds to an attribute, e.g. `?readonly`, searching nested templates too. */
function bound(value: unknown, attribute: string): unknown {
	if (!value || typeof value !== 'object' || !('strings' in value)) return undefined;
	const { strings, values } = value as { strings: readonly string[]; values: unknown[] };
	for (const [i, inner] of values.entries()) {
		if (strings[i]!.trimEnd().endsWith(`${attribute}=`)) return inner;
		const found = bound(inner, attribute);
		if (found !== undefined) return found;
	}
	return undefined;
}

const unusedWallet = (ecosystem: 'evm' | 'solana') => ({
	ecosystem,
	getAccount: () => null,
	subscribe: () => () => undefined,
	connect: async () => undefined,
	disconnect: async () => undefined,
	getWalletClient: async () => {
		throw new Error('not in tests');
	},
	signAndSendTransaction: async () => {
		throw new Error('not in tests');
	},
});

/** A kit sending from Sui to Avalanche, with a Sui wallet that holds 5 USDC. */
function suiKit(
	storage = createInMemoryStorage(),
	circle?: typeof fetch,
	config: Partial<CctpKitConfig> = {},
) {
	const signAndExecuteTransaction = vi.fn(async () => ({
		$kind: 'Transaction',
		Transaction: { digest: DIGEST },
	}));
	const dAppKit = {
		stores: {
			$connection: atom({ account: { address: SUI_ADDRESS } }),
			$currentNetwork: atom('mainnet'),
		},
		getClient: () => ({
			core: {
				// A real read is network I/O: it settles in a later task, never in the click's own.
				getBalance: async () => {
					await settle(1);
					return { balance: { balance: '5000000' } };
				},
				waitForTransaction: async () => ({}),
			},
		}),
		signAndExecuteTransaction,
	} as unknown as AnyDAppKit;
	const kit = createCctpKit({
		dAppKit,
		network: 'mainnet',
		direction: 'outflow',
		defaults: { to: 'avalanche' },
		storage,
		iris: {
			fetch: vi.fn<typeof fetch>(async (input, init) =>
				String(input).includes('/fees/')
					? json(400, { error: 'Invalid source/destination domain id' })
					: circle
						? circle(input, init)
						: json(404, { error: 'not found' }),
			),
		},
		wallets: {
			evm: unusedWallet('evm') as never,
			solana: unusedWallet('solana') as never,
		},
		...config,
	});
	return { kit, signAndExecuteTransaction, storage };
}

const failedBeforeBurning: TransferRecord = {
	id: 'transfer-1',
	network: 'mainnet',
	from: 'sui',
	to: 'avalanche',
	amount: '1000000',
	maxFee: '0',
	speed: 'standard',
	sender: SUI_ADDRESS,
	recipient: EVM_ADDRESS,
	status: 'failed',
	error: 'User rejected the request',
	createdAt: 1,
	updatedAt: 1,
};

/** Burned and seen on Sui, waiting for Circle: what a page finds and picks up when it loads. */
const waitingForCircle: TransferRecord = {
	...failedBeforeBurning,
	status: 'attesting',
	sourceTxHash: DIGEST,
	sourceConfirmed: true,
	burnedAt: 1,
	error: undefined,
};

describe('a burn from Sui', () => {
	// A Sui wallet that signs in a window it opens itself can only open it while the click is
	// still being handled. Anything awaited first, and the browser blocks the window.
	it('asks the wallet inside the click on Bridge', async () => {
		const { kit, signAndExecuteTransaction } = suiKit();
		const element = new CctpBridge() as unknown as { instance: unknown; submit(): Promise<void> };
		element.instance = kit;
		await settle();
		kit.setRecipient(EVM_ADDRESS);
		kit.setAmount('1');
		await kit.refreshQuote();
		await settle();
		expect(kit.validate()).toBeNull();

		void element.submit();
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		await settle();
		kit.destroy();
	});

	it('asks the wallet inside the click on Retry', async () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([failedBeforeBurning]));
		const { kit, signAndExecuteTransaction } = suiKit(storage);
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			resume(kit: unknown, id: string): Promise<void>;
		};
		element.instance = kit;
		await settle();

		void element.resume(kit, failedBeforeBurning.id);
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		await settle();
		kit.destroy();
	});
});

describe('a claim on Sui', () => {
	const SUI_BOUND: TransferRecord = {
		id: 'transfer-2',
		network: 'mainnet',
		from: 'avalanche',
		to: 'sui',
		amount: '1000000',
		maxFee: '0',
		speed: 'standard',
		sender: EVM_ADDRESS,
		recipient: SUI_ADDRESS,
		status: 'readyToMint',
		sourceTxHash: `0x${'ab'.repeat(32)}`,
		sourceConfirmed: true,
		message: `0x${'aa'.repeat(376)}`,
		attestation: `0x${'bb'.repeat(65)}`,
		createdAt: 1,
		updatedAt: 1,
	};

	it('asks the wallet inside the click on Claim', async () => {
		// The same rule as for a burn: Sui is where most transfers end, and a wallet that signs
		// in a window of its own is what many people there use.
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
		const { kit, signAndExecuteTransaction } = suiKit(storage);
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			resume(kit: unknown, id: string): Promise<void>;
		};
		element.instance = kit;
		await settle();

		void element.resume(kit, SUI_BOUND.id);
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		await settle();
		expect(kit.stores.$transfers.get()[0]).toMatchObject({
			status: 'complete',
			destinationTxHash: DIGEST,
		});
		kit.destroy();
	});

	it('claims on a Claim press when the kit leaves claiming to the page', async () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
		const { kit, signAndExecuteTransaction } = suiKit(storage, undefined, { claim: 'manual' });
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			resume(kit: unknown, id: string): Promise<void>;
		};
		element.instance = kit;
		await settle();

		void element.resume(kit, SUI_BOUND.id);
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		await settle();
		expect(kit.stores.$transfers.get()[0]).toMatchObject({
			status: 'complete',
			destinationTxHash: DIGEST,
		});
		kit.destroy();
	});

	it('is shown as done when the page loads, if it was claimed from somewhere else meanwhile', async () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
		const signAndExecuteTransaction = vi.fn();
		const kit = createCctpKit({
			dAppKit: {
				stores: {
					$connection: atom({ account: { address: SUI_ADDRESS } }),
					$currentNetwork: atom('mainnet'),
				},
				getClient: () => ({
					core: {
						getBalance: async () => ({ balance: { balance: '5000000' } }),
						// The transmitter's `is_nonce_used` view says yes.
						simulateTransaction: async () => ({
							commandResults: [{ returnValues: [{ bcs: new Uint8Array([1]) }] }],
						}),
					},
				}),
				signAndExecuteTransaction,
			} as unknown as AnyDAppKit,
			network: 'mainnet',
			storage,
			iris: { fetch: vi.fn<typeof fetch>(async () => json(404, { error: 'not found' })) },
			wallets: { evm: unusedWallet('evm') as never, solana: unusedWallet('solana') as never },
		});
		await settle(50);
		expect(kit.stores.$transfers.get()[0]).toMatchObject({ id: SUI_BOUND.id, status: 'complete' });
		expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		kit.destroy();
	});
});

describe('a claim the sponsor is making', () => {
	const SERVICE = 'https://claimer.example';
	const HEALTHY = { ok: true, dryRun: false };
	const DENYLIST = { sourceDomains: [{ domain: 10, name: 'Unichain' }] };
	const SUI_BOUND: TransferRecord = {
		id: 'transfer-3',
		network: 'mainnet',
		from: 'ethereum',
		to: 'sui',
		amount: '1000000',
		maxFee: '0',
		speed: 'standard',
		sender: EVM_ADDRESS,
		recipient: SUI_ADDRESS,
		status: 'readyToMint',
		sourceTxHash: `0x${'ab'.repeat(32)}`,
		sourceConfirmed: true,
		burnedAt: 1,
		message: burnMessage(),
		attestation: `0x${'bb'.repeat(65)}`,
		createdAt: 1,
		updatedAt: 1,
	};
	/** The sponsor, answering claims with `claim`, on a chain where nothing has been claimed. */
	function sponsoredKit(
		storage = createInMemoryStorage(),
		options: {
			claim?: () => Promise<Response>;
			health?: () => Promise<Response>;
			network?: 'mainnet' | 'testnet';
			config?: Partial<CctpKitConfig>;
		} = {},
	) {
		const signAndExecuteTransaction = vi.fn(() => new Promise(() => undefined));
		const network = options.network ?? 'mainnet';
		const kit = createCctpKit({
			dAppKit: {
				stores: {
					$connection: atom({ account: { address: SUI_ADDRESS } }),
					$currentNetwork: atom(network),
				},
				getClient: () => ({
					core: {
						getBalance: async () => ({ balance: { balance: '5000000' } }),
						simulateTransaction: async () => ({
							commandResults: [{ returnValues: [{ bcs: new Uint8Array([0]) }] }],
						}),
						waitForTransaction: async () => ({}),
					},
				}),
				signAndExecuteTransaction,
			} as unknown as AnyDAppKit,
			network,
			direction: 'inflow',
			storage,
			iris: { fetch: vi.fn<typeof fetch>(async () => json(404, { error: 'not found' })) },
			wallets: { evm: unusedWallet('evm') as never, solana: unusedWallet('solana') as never },
			sponsor: {
				baseUrl: SERVICE,
				fetch: vi.fn<typeof fetch>(async (input) => {
					const url = String(input);
					if (url.endsWith('/api/health')) return options.health?.() ?? json(200, HEALTHY);
					if (url.endsWith('/api/denylist')) return json(200, DENYLIST);
					return options.claim ? options.claim() : new Promise(() => undefined);
				}),
			},
			...options.config,
		});
		return { kit, signAndExecuteTransaction };
	}
	const statusKnown = (kit: { stores: { $sponsor: { get(): unknown } } }) =>
		vi.waitFor(() => expect(kit.stores.$sponsor.get()).not.toBeNull());
	const card = (kit: unknown, transfer: TransferRecord) => {
		const element = new CctpBridge() as unknown as {
			renderTransfer(transfer: TransferRecord, kit: unknown): unknown;
		};
		return rendered(element.renderTransfer(transfer, kit));
	};
	const row = (kit: unknown, transfer: TransferRecord) => {
		const element = new CctpBridge() as unknown as {
			renderHistoryRow(transfer: TransferRecord, kit: unknown): unknown;
		};
		return rendered(element.renderHistoryRow(transfer, kit));
	};
	const CLAIM = /\bClaim\b/;
	const BUTTON = 'internal-button';

	it('offers no Claim from the moment the page has loaded, and says so once it knows', async () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
		const { kit } = sponsoredKit(storage);
		// Nothing has been awaited since the kit was created: this is what the first render draws.
		const first = card(kit, kit.stores.$transfers.get()[0]!);
		expect(first).toContain('Minting');
		expect(first).not.toContain('Claiming on');
		expect(first).not.toContain(BUTTON);
		await statusKnown(kit);
		const known = card(kit, kit.stores.$transfers.get()[0]!);
		expect(known).toContain('Claiming on Sui for you…');
		expect(known).not.toContain(BUTTON);
		kit.destroy();
	});

	it('does not say so for a denied source before the denylist has arrived', async () => {
		const storage = createInMemoryStorage();
		const denied = { ...SUI_BOUND, id: 'denied-source', from: 'unichain' } as const;
		storage.setItem(KEY, JSON.stringify([denied]));
		let answer: (response: Response) => void = () => undefined;
		const { kit, signAndExecuteTransaction } = sponsoredKit(storage, {
			health: () => new Promise((resolve) => (answer = resolve)),
		});
		const running = kit.stores.$transfers.get()[0]!;
		expect(running).toMatchObject({ status: 'minting', sponsorClaim: 'pending' });
		expect(kit.isRunning(denied.id)).toBe(true);
		const text = card(kit, running);
		expect(text).not.toContain('Claiming on');
		expect(text).toContain('Minting');
		expect(text).not.toContain(BUTTON);

		// Once it has, nothing was asked of the sponsor, and it has nothing to say for itself.
		await vi.waitFor(() => expect(answer).not.toBe(undefined));
		await settle();
		answer(json(200, HEALTHY));
		await vi.waitFor(() => expect(kit.isRunning(denied.id)).toBe(false));
		const atClaim = kit.stores.$transfers.get()[0]!;
		expect(atClaim.status).toBe('readyToMint');
		expect(atClaim.sponsorClaim).toBeUndefined();
		const after = card(kit, atClaim);
		expect(after).toMatch(CLAIM);
		expect(after).not.toContain('class="notice"');
		expect(signAndExecuteTransaction).not.toHaveBeenCalled();
		kit.destroy();
	});

	it('does not say so while health says the sponsor cannot', async () => {
		const storage = createInMemoryStorage();
		const running = { ...SUI_BOUND, status: 'minting', sponsorClaim: 'pending' } as const;
		storage.setItem(
			`${KEY}:running:${running.id}`,
			JSON.stringify({ owner: 'another-tab', until: Date.now() + 60_000 }),
		);
		const { kit } = sponsoredKit(storage, {
			health: async () => json(503, { ok: false, error: 'gas' }),
		});
		await statusKnown(kit);
		const text = card(kit, running);
		expect(text).not.toContain('Claiming on');
		expect(text).toContain('Minting');
		expect(text).not.toContain(BUTTON);
		kit.destroy();
	});

	it('does not say so for a message under the minimum, on a route it serves', async () => {
		const storage = createInMemoryStorage();
		const running = {
			...SUI_BOUND,
			status: 'minting',
			sponsorClaim: 'pending',
			message: burnMessage({ amount: 99_999n }),
		} as const;
		storage.setItem(
			`${KEY}:running:${running.id}`,
			JSON.stringify({ owner: 'another-tab', until: Date.now() + 60_000 }),
		);
		const { kit } = sponsoredKit(storage);
		await statusKnown(kit);
		expect(card(kit, running)).not.toContain('Claiming on');
		expect(card(kit, { ...running, message: burnMessage({ amount: 100_000n }) })).toContain(
			'Claiming on Sui for you…',
		);
		kit.destroy();
	});

	it('is drawn again when the status changes, through the store controller', () => {
		const { kit } = sponsoredKit();
		const element = new CctpBridge();
		const addController = vi.spyOn(element, 'addController');
		(element as unknown as { instance: unknown }).instance = kit;
		const controller = addController.mock.calls[0]![0];
		controller.hostConnected?.();
		const update = vi.spyOn(element, 'requestUpdate');
		kit.stores.$sponsor.set({ health: null, deniedDomains: [], checkedAt: 1 });
		expect(update).toHaveBeenCalled();
		controller.hostDisconnected?.();
		kit.destroy();
	});

	it('uses the name of the destination chain', async () => {
		const storage = createInMemoryStorage();
		const key = 'mysten-cctp-kit:transfers:testnet';
		storage.setItem(key, JSON.stringify([{ ...SUI_BOUND, network: 'testnet' }]));
		const { kit } = sponsoredKit(storage, { network: 'testnet' });
		await statusKnown(kit);
		expect(card(kit, kit.stores.$transfers.get()[0]!)).toContain(
			'Claiming on Sui Testnet for you…',
		);
		kit.destroy();
	});

	it('offers Claim once it has given up', async () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
		const { kit } = sponsoredKit(storage, {
			claim: async () => json(422, { status: 'ineligible', reason: 'below_minimum' }),
		});
		await vi.waitFor(() => expect(kit.isRunning(SUI_BOUND.id)).toBe(false));
		const text = card(kit, kit.stores.$transfers.get()[0]!);
		expect(text).not.toContain('Claiming on');
		expect(text).toMatch(CLAIM);
		expect(text).toContain('Ready to claim');
		kit.destroy();
	});

	it('never mentions it on a route it does not serve', async () => {
		const { kit, signAndExecuteTransaction } = sponsoredKit();
		await vi.waitFor(() => expect(kit.stores.$sponsor.get()).not.toBeNull());
		// An id of its own: the wallet here never answers, so this run never ends.
		const denied = { ...SUI_BOUND, id: 'denied', from: 'unichain', status: 'failed' } as const;
		const storage = kit.config.storage!;
		storage.setItem(KEY, JSON.stringify([denied]));
		expect(card(kit, denied)).not.toContain('Claiming on');
		expect(card(kit, denied)).toMatch(CLAIM);
		// A press there goes to the wallet at once, and the card says what it always said.
		void kit.resume(denied.id).catch(() => undefined);
		expect(signAndExecuteTransaction).toHaveBeenCalledTimes(1);
		expect(card(kit, kit.stores.$transfers.get()[0]!)).not.toContain('Claiming on');
		kit.destroy();
	});

	it('shows what it always did for a "pending" nothing is driving', async () => {
		// Left by a page that went away. Without this it would be stuck with no way forward.
		const { kit } = sponsoredKit();
		const left = { ...SUI_BOUND, status: 'minting', sponsorClaim: 'pending' } as const;
		const text = card(kit, left);
		expect(text).not.toContain('Claiming on');
		expect(text).toContain('Minting');
		expect(text).toContain('Resume');
		kit.destroy();
	});

	it('is shown for a claim another tab is making', async () => {
		const storage = createInMemoryStorage();
		const pending = { ...SUI_BOUND, status: 'minting', sponsorClaim: 'pending' } as const;
		storage.setItem(KEY, JSON.stringify([pending]));
		storage.setItem(
			`${KEY}:running:${pending.id}`,
			JSON.stringify({ owner: 'another-tab', until: Date.now() + 60_000 }),
		);
		const { kit } = sponsoredKit(storage);
		await statusKnown(kit);
		const text = card(kit, kit.stores.$transfers.get()[0]!);
		expect(text).toContain('Claiming on Sui for you…');
		expect(text).not.toMatch(CLAIM);
		kit.destroy();
	});

	it('offers no Claim at any status while it is at work', () => {
		const storage = createInMemoryStorage();
		for (const status of ['readyToMint', 'failed'] as const) {
			const pending = { ...SUI_BOUND, status, sponsorClaim: 'pending' } as const;
			storage.setItem(KEY, JSON.stringify([pending]));
			storage.setItem(
				`${KEY}:running:${pending.id}`,
				JSON.stringify({ owner: 'another-tab', until: Date.now() + 60_000 }),
			);
			const { kit } = sponsoredKit(storage);
			expect(card(kit, pending)).not.toMatch(CLAIM);
			kit.destroy();
		}
	});

	it('stays "In progress" in the history', () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
		const { kit } = sponsoredKit(storage);
		const text = row(kit, kit.stores.$transfers.get()[0]!);
		expect(text).toContain('In progress');
		expect(text).not.toMatch(CLAIM);
		kit.destroy();
	});

	describe('when it could not claim', () => {
		const COULD_NOT = 'This could not be claimed for you.';
		const WALLET = 'Claim it from a Sui wallet that holds SUI for gas';
		const AGAIN = ', or wait and it will be tried again';
		const unavailable = { ...SUI_BOUND, sponsorClaim: 'unavailable' } as const;
		const refused = { ...SUI_BOUND, sponsorClaim: 'refused' } as const;

		it.each(['readyToMint', 'failed'] as const)(
			'says so, and that it will try again, at Claim (%s)',
			async (status) => {
				const { kit } = sponsoredKit();
				await statusKnown(kit);
				const text = card(kit, { ...unavailable, status, error: undefined });
				expect(text).toContain(`${COULD_NOT} ${WALLET}${AGAIN}.`);
				expect(text).toMatch(CLAIM);
				kit.destroy();
			},
		);

		it.each(['readyToMint', 'failed'] as const)(
			'says so, with nothing about trying again, for a refusal (%s)',
			async (status) => {
				const { kit } = sponsoredKit();
				await statusKnown(kit);
				const text = card(kit, { ...refused, status, error: undefined });
				expect(text).toContain(`${COULD_NOT} ${WALLET}.`);
				expect(text).not.toContain('tried again');
				kit.destroy();
			},
		);

		it('puts it above the actions, styled as the form does', async () => {
			const { kit } = sponsoredKit();
			await statusKnown(kit);
			const text = card(kit, unavailable);
			expect(text).toContain('<p class="notice" part="notice">');
			expect(text.indexOf('class="notice"')).toBeLessThan(text.indexOf('class="actions"'));
			kit.destroy();
		});

		it('says nothing while it is running', async () => {
			const storage = createInMemoryStorage();
			for (const record of [unavailable, refused]) {
				storage.setItem(
					`${KEY}:running:${record.id}`,
					JSON.stringify({ owner: 'another-tab', until: Date.now() + 60_000 }),
				);
			}
			const { kit } = sponsoredKit(storage);
			await statusKnown(kit);
			expect(card(kit, unavailable)).not.toContain(COULD_NOT);
			expect(card(kit, refused)).not.toContain(COULD_NOT);
			kit.destroy();
		});

		it('says nothing away from Claim', async () => {
			const { kit } = sponsoredKit();
			await statusKnown(kit);
			expect(card(kit, { ...unavailable, status: 'minting' })).not.toContain(COULD_NOT);
			expect(card(kit, { ...refused, status: 'attesting' })).not.toContain(COULD_NOT);
			kit.destroy();
		});

		it('says nothing with no sponsor, whatever the record holds', () => {
			const { kit } = sponsoredKit(undefined, { config: { sponsor: undefined } });
			expect(card(kit, unavailable)).not.toContain(COULD_NOT);
			expect(card(kit, refused)).not.toContain(COULD_NOT);
			kit.destroy();
		});

		it("says nothing with claim: 'manual'", async () => {
			const { kit } = sponsoredKit(undefined, { config: { claim: 'manual' } });
			await settle();
			expect(card(kit, unavailable)).not.toContain(COULD_NOT);
			kit.destroy();
		});

		it('does not send to a wallet someone whose host makes the claim', async () => {
			const { kit } = sponsoredKit(undefined, {
				config: { sui: { executeTransaction: async () => new Promise(() => undefined) } },
			});
			await statusKnown(kit);
			expect(card(kit, unavailable)).not.toContain(COULD_NOT);
			expect(card(kit, refused)).not.toContain(COULD_NOT);
			expect(card(kit, unavailable)).toMatch(CLAIM);
			kit.destroy();
		});

		it('says nothing of a source it never served', async () => {
			const { kit } = sponsoredKit();
			await statusKnown(kit);
			expect(card(kit, { ...SUI_BOUND, from: 'unichain' })).not.toContain(COULD_NOT);
			kit.destroy();
		});

		it('appears once a run gives up, on the card as the last update left it', async () => {
			const storage = createInMemoryStorage();
			storage.setItem(KEY, JSON.stringify([SUI_BOUND]));
			const { kit } = sponsoredKit(storage, {
				claim: async () => json(422, { status: 'ineligible', reason: 'invalid_burn' }),
			});
			// What the widget draws after the last change it is told about.
			let last = '';
			const stop = kit.stores.$transfers.subscribe((list) => {
				last = card(kit, list[0]!);
			});
			await vi.waitFor(() => expect(kit.isRunning(SUI_BOUND.id)).toBe(false));
			await settle();
			expect(last).toContain(`${COULD_NOT} ${WALLET}.`);
			stop();
			kit.destroy();
		});
	});

	describe('in the quote', () => {
		const quote = (kit: unknown) => {
			const element = new CctpBridge() as unknown as { renderQuote(kit: unknown): unknown };
			return rendered(element.renderQuote(kit));
		};
		const form = (from: string, amount: string, config: Partial<CctpKitConfig> = {}) =>
			sponsoredKit(undefined, {
				config: { defaults: { from: from as 'ethereum', amount }, ...config },
			}).kit;
		const quoted = async (kit: ReturnType<typeof form>) => {
			await vi.waitFor(() => expect(kit.stores.$quote.get()).not.toBeNull());
		};
		const executor = { executeTransaction: async () => new Promise<never>(() => undefined) };

		it('says the claim is made for you when the sponsor serves the route and amount', async () => {
			const kit = form('ethereum', '1');
			await statusKnown(kit);
			await quoted(kit);
			expect(quote(kit)).toContain('Claimed on Sui for you');
			expect(quote(kit)).not.toContain('signed by you');
			kit.destroy();
		});

		it('says it is yours to sign for an amount under the minimum', async () => {
			const kit = form('ethereum', '0.099999');
			await statusKnown(kit);
			await quoted(kit);
			expect(quote(kit)).toContain('Mint on Sui, signed by you');
			kit.destroy();
		});

		it('says it is yours to sign from a denied source', async () => {
			const kit = form('unichain', '1');
			await statusKnown(kit);
			await quoted(kit);
			expect(quote(kit)).toContain('Mint on Sui, signed by you');
			kit.destroy();
		});

		it('leaves out who signs when a host executor handles the claim', async () => {
			const kit = form('ethereum', '1', { sponsor: undefined, sui: executor });
			await quoted(kit);
			expect(quote(kit)).toContain('Mint on Sui');
			expect(quote(kit)).not.toContain('signed by you');
			expect(quote(kit)).not.toContain('for you');
			kit.destroy();
		});

		it('names the sponsor before the executor, and the executor where it does not serve', async () => {
			const served = form('ethereum', '1', { sui: executor });
			await statusKnown(served);
			await quoted(served);
			expect(quote(served)).toContain('Claimed on Sui for you');
			served.destroy();
			const denied = form('unichain', '1', { sui: executor });
			await statusKnown(denied);
			await quoted(denied);
			expect(quote(denied)).toContain('Mint on Sui');
			expect(quote(denied)).not.toContain('signed by you');
			denied.destroy();
		});

		it('is as it always was with neither', async () => {
			const kit = form('ethereum', '1', { sponsor: undefined });
			await quoted(kit);
			expect(quote(kit)).toContain('Mint on Sui, signed by you');
			kit.destroy();
		});

		it("is as it always was with a sponsor and claim: 'manual'", async () => {
			const kit = form('ethereum', '1', { claim: 'manual' });
			await quoted(kit);
			await settle();
			expect(kit.stores.$sponsor.get()).toBeNull();
			expect(quote(kit)).toContain('Mint on Sui, signed by you');
			kit.destroy();
		});

		it('leaves the executor out of a destination that is not Sui', async () => {
			const { kit } = suiKit(undefined, undefined, { sui: executor });
			kit.setRecipient(EVM_ADDRESS);
			kit.setAmount('1');
			await vi.waitFor(() => expect(kit.stores.$quote.get()).not.toBeNull());
			expect(quote(kit)).toContain('Mint on Avalanche, signed by you');
			kit.destroy();
		});
	});
});

describe('tracking a transfer that is already finished', () => {
	// A finished transfer has no card. The tracker used to close on it without a word, and
	// someone who pasted a claim transaction saw nothing happen at all.
	const tracker = (kit: unknown) => {
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			_importOpen: boolean;
			_importHash: string;
			_importFound: TransferRecord | null;
			importTransfer(kit: unknown): Promise<void>;
		};
		element.instance = kit;
		element._importOpen = true;
		element._importHash = DIGEST;
		return element;
	};

	it('stays open and shows it', async () => {
		const { kit } = suiKit();
		const finished = {
			...waitingForCircle,
			status: 'complete',
			destinationTxHash: '0xabc',
		} as const;
		vi.spyOn(kit, 'importTransfer').mockResolvedValue(finished);
		const element = tracker(kit);
		await element.importTransfer(kit);
		expect(element._importOpen).toBe(true);
		expect(element._importFound).toBe(finished);
		expect(element._importHash).toBe('');
		kit.destroy();
	});

	it('closes for one that is still on its way, which has a card of its own', async () => {
		const { kit } = suiKit();
		vi.spyOn(kit, 'importTransfer').mockResolvedValue(waitingForCircle);
		const element = tracker(kit);
		await element.importTransfer(kit);
		expect(element._importOpen).toBe(false);
		expect(element._importFound).toBeNull();
		kit.destroy();
	});
});

describe('removing a transfer that never burned', () => {
	const stored = (storage: ReturnType<typeof createInMemoryStorage>) =>
		JSON.parse(storage.getItem(KEY) ?? '[]') as TransferRecord[];

	it('deletes it', () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([failedBeforeBurning]));
		const { kit } = suiKit(storage);
		expect(kit.removeUnburned(failedBeforeBurning.id)).toBe(true);
		expect(stored(storage)).toEqual([]);
		expect(kit.stores.$transfers.get()).toEqual([]);
		kit.destroy();
	});

	it('refuses when another tab has burned it since this page last looked', () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([failedBeforeBurning]));
		const { kit } = suiKit(storage);
		// The other tab: Retry, and the burn went through. This page still shows the failed card.
		const burned = {
			...failedBeforeBurning,
			status: 'attesting',
			sourceTxHash: DIGEST,
			error: undefined,
		};
		storage.setItem(KEY, JSON.stringify([burned]));
		expect(kit.stores.$transfers.get()[0]!.sourceTxHash).toBeUndefined();

		expect(kit.removeUnburned(failedBeforeBurning.id)).toBe(false);
		// The only record of the burn is still there, and the page now shows it as it is.
		expect(stored(storage)[0]!.sourceTxHash).toBe(DIGEST);
		expect(kit.stores.$transfers.get()[0]).toMatchObject({
			status: 'attesting',
			sourceTxHash: DIGEST,
		});
		kit.destroy();
	});

	it('refuses for a transfer whose burn was written off, or that has an attestation', () => {
		for (const patch of [{ droppedSourceTxHash: 'signature' }, { attestation: '0xbb' }]) {
			const storage = createInMemoryStorage();
			storage.setItem(KEY, JSON.stringify([{ ...failedBeforeBurning, ...patch }]));
			const { kit } = suiKit(storage);
			expect(kit.removeUnburned(failedBeforeBurning.id)).toBe(false);
			expect(stored(storage)).toHaveLength(1);
			kit.destroy();
		}
	});
});

describe('a typed recipient', () => {
	it('stays on screen when a wallet is connected afterwards', async () => {
		// Typing an address and then connecting a wallet used to hide the field while the
		// transfer still went to the typed address: the screen showed the wallet, not the truth.
		let announce: (account: { address: string } | null) => void = () => undefined;
		const evmWallet = {
			...unusedWallet('evm'),
			subscribe: (listener: typeof announce) => {
				announce = listener;
				return () => undefined;
			},
		};
		const dAppKit = {
			stores: {
				$connection: atom({ account: { address: SUI_ADDRESS } }),
				$currentNetwork: atom('mainnet'),
			},
			getClient: () => ({ core: {} }),
		} as unknown as AnyDAppKit;
		const kit = createCctpKit({
			dAppKit,
			network: 'mainnet',
			direction: 'outflow',
			defaults: { to: 'avalanche' },
			storage: createInMemoryStorage(),
			iris: { fetch: vi.fn<typeof fetch>(async () => json(404, { error: 'not found' })) },
			wallets: { evm: evmWallet as never, solana: unusedWallet('solana') as never },
		});
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			showRecipientField(kit: unknown, chain: unknown, account: unknown): boolean;
		};
		element.instance = kit;
		await settle();
		const destination = kit.stores.$destinationChain.get();

		const typed = '0x2222222222222222222222222222222222222222';
		kit.setRecipient(typed);
		announce({ address: EVM_ADDRESS });
		await settle();

		const connected = kit.stores.$destinationAccount.get();
		expect(connected?.address).toBe(EVM_ADDRESS);
		expect(kit.stores.$recipient.get()).toBe(typed);
		expect(element.showRecipientField(kit, destination, connected)).toBe(true);
		// With nothing typed, a connected wallet needs no field.
		kit.setRecipient('');
		expect(element.showRecipientField(kit, destination, connected)).toBe(false);
		kit.destroy();
	});
});

describe('a locked recipient', () => {
	// Sui to Avalanche with no Avalanche wallet: where an editable form asks for an address.
	const toPanel = async (locked: boolean) => {
		const { kit } = suiKit(undefined, undefined, { recipient: { editable: !locked } });
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			renderPanel(kit: unknown, side: 'from' | 'to'): unknown;
		};
		element.instance = kit;
		await settle();
		return { kit, panel: () => element.renderPanel(kit, 'to') };
	};

	it('offers no toggle and no address field', async () => {
		const locked = await toPanel(true);
		const text = rendered(locked.panel());
		expect(text).not.toContain('Send to a different address');
		expect(text).not.toContain('Sending to a custom address');
		expect(text).not.toContain('class="field"');
		expect(text).toContain('Connect wallet');

		const editable = await toPanel(false);
		expect(rendered(editable.panel())).toContain('class="field"');
		locked.kit.destroy();
		editable.kit.destroy();
	});

	it("shows the host's address, read-only", async () => {
		const locked = await toPanel(true);
		const editable = await toPanel(false);
		for (const { kit } of [locked, editable]) kit.setRecipient(EVM_ADDRESS);

		expect(rendered(locked.panel())).toContain('class="field"');
		expect(rendered(locked.panel())).not.toContain('Use connected wallet');
		expect(bound(locked.panel(), '?readonly')).toBe(true);
		expect(bound(editable.panel(), '?readonly')).toBe(false);
		locked.kit.destroy();
		editable.kit.destroy();
	});
});

describe('the heading', () => {
	const bridgeView = async (config: Partial<CctpKitConfig>) => {
		const { kit } = suiKit(undefined, undefined, config);
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			renderBridgeView(kit: unknown): unknown;
		};
		element.instance = kit;
		await settle();
		const text = rendered(element.renderBridgeView(kit));
		kit.destroy();
		return text;
	};

	it('is "Bridge USDC" unless the host names it', async () => {
		expect(await bridgeView({})).toContain('<h2 class="title">Bridge USDC</h2>');
		expect(await bridgeView({ ui: { title: 'Deposit' } })).toContain(
			'<h2 class="title">Deposit</h2>',
		);
	});

	it('is left out with ui.title false, and the speed toggle stays', async () => {
		const text = await bridgeView({ ui: { title: false } });
		expect(text).not.toContain('<h2');
		expect(text).toContain('class="header"');
		expect(text).toContain('aria-label="Transfer speed"');
	});

	it('takes the header row with it when there is no speed to pick', async () => {
		const text = await bridgeView({
			ui: { title: false },
			transferSpeed: { allow: ['standard'] },
		});
		expect(text).not.toContain('class="header"');
	});
});

describe('dismissing a transfer', () => {
	it('takes its card out of the pending list and keeps the record', () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([failedBeforeBurning]));
		const { kit } = suiKit(storage);
		const element = new CctpBridge() as unknown as {
			instance: unknown;
			pendingTransfers(kit: unknown): TransferRecord[];
		};
		element.instance = kit;
		expect(element.pendingTransfers(kit).map((t) => t.id)).toEqual([failedBeforeBurning.id]);
		kit.dismiss(failedBeforeBurning.id);
		expect(element.pendingTransfers(kit)).toEqual([]);
		expect(kit.stores.$transfers.get()[0]).toMatchObject({
			id: failedBeforeBurning.id,
			hidden: true,
		});
		kit.restore(failedBeforeBurning.id);
		expect(element.pendingTransfers(kit)).toHaveLength(1);
		kit.destroy();
	});

	it('stays dismissed when the transfer moves on afterwards', async () => {
		// The run that is waiting for Circle holds the record as it was before the dismissal.
		// Writing that copy back with its next step brought the card back.
		vi.useFakeTimers();
		try {
			const storage = createInMemoryStorage();
			storage.setItem(KEY, JSON.stringify([waitingForCircle]));
			let attested = false;
			const { kit } = suiKit(storage, async () =>
				attested
					? json(200, {
							messages: [
								{
									status: 'complete',
									message: `0x${'aa'.repeat(376)}`,
									attestation: `0x${'bb'.repeat(65)}`,
								},
							],
						})
					: json(404, { error: 'not found' }),
			);
			const element = new CctpBridge() as unknown as {
				instance: unknown;
				pendingTransfers(kit: unknown): TransferRecord[];
			};
			element.instance = kit;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(kit.isRunning(waitingForCircle.id)).toBe(true);
			kit.dismiss(waitingForCircle.id);
			expect(element.pendingTransfers(kit)).toEqual([]);

			attested = true;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(kit.stores.$transfers.get()[0]).toMatchObject({
				status: 'readyToMint',
				hidden: true,
			});
			expect(element.pendingTransfers(kit)).toEqual([]);
			kit.destroy();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('a transfer that another tab is driving', () => {
	afterEach(() => vi.useRealTimers());

	/** A second tab: its own copy of the kit module, the same storage. */
	async function otherTab(storage: ReturnType<typeof createInMemoryStorage>) {
		vi.resetModules();
		const fresh = await import('../../src/core/index.js');
		const signAndExecuteTransaction = vi.fn(async () => ({
			$kind: 'Transaction',
			Transaction: { digest: DIGEST },
		}));
		const circle = vi.fn<typeof fetch>(async () => json(404, { error: 'not found' }));
		const kit = fresh.createCctpKit({
			dAppKit: {
				stores: {
					$connection: atom({ account: { address: SUI_ADDRESS } }),
					$currentNetwork: atom('mainnet'),
				},
				getClient: () => ({ core: { waitForTransaction: async () => ({}) } }),
				signAndExecuteTransaction,
			} as unknown as AnyDAppKit,
			network: 'mainnet',
			direction: 'outflow',
			defaults: { to: 'avalanche' },
			storage,
			iris: { fetch: circle },
			wallets: { evm: unusedWallet('evm') as never, solana: unusedWallet('solana') as never },
		});
		return { kit, signAndExecuteTransaction, circle };
	}

	it('cannot be retried or removed from a second tab while the first is at the wallet', async () => {
		const storage = createInMemoryStorage();
		storage.setItem(KEY, JSON.stringify([failedBeforeBurning]));
		const first = suiKit(storage);
		// The first tab's wallet prompt is open and unanswered.
		let answer: (value: unknown) => void = () => undefined;
		first.signAndExecuteTransaction.mockImplementationOnce(
			() => new Promise((resolve) => (answer = resolve)) as never,
		);
		const running = first.kit.resume(failedBeforeBurning.id).catch(() => undefined);

		const second = await otherTab(storage);
		expect(second.kit.isRunning(failedBeforeBurning.id)).toBe(true);
		await expect(second.kit.resume(failedBeforeBurning.id)).rejects.toThrow(
			'This transfer is being handled in another tab.',
		);
		expect(second.signAndExecuteTransaction).not.toHaveBeenCalled();
		expect(second.kit.removeUnburned(failedBeforeBurning.id)).toBe(false);

		// The first tab's wallet answers and its run moves on: the second tab is free again.
		answer({
			$kind: 'FailedTransaction',
			FailedTransaction: { status: { error: { message: 'rejected' } } },
		});
		await running;
		expect(second.kit.isRunning(failedBeforeBurning.id)).toBe(false);
		first.kit.destroy();
		second.kit.destroy();
	});

	it('is given up by a page that is put away for the back button, and picked up when it returns', async () => {
		// Such a page is frozen with its runs still pending. If it only gave up its claims, it
		// would carry on with those runs when it came back, beside the tab that took them over.
		vi.useFakeTimers();
		vi.stubGlobal('window', new EventTarget());
		const pageEvent = (type: string, persisted: boolean) =>
			window.dispatchEvent(Object.assign(new Event(type), { persisted }));
		try {
			const storage = createInMemoryStorage();
			storage.setItem(KEY, JSON.stringify([waitingForCircle]));
			const claim = () => storage.getItem(`${KEY}:running:${waitingForCircle.id}`);
			const { kit, circle } = await otherTab(storage);
			const polls = () =>
				circle.mock.calls.filter(([url]) => String(url).includes('/v2/messages/')).length;
			await vi.advanceTimersByTimeAsync(6_000);
			expect(polls()).toBeGreaterThan(0);
			expect(claim()).not.toBeNull();

			pageEvent('pagehide', true);
			await vi.advanceTimersByTimeAsync(0);
			expect(claim()).toBeNull();
			expect(kit.isRunning(waitingForCircle.id)).toBe(false);
			// Its run has ended: it asks Circle nothing more while it is away.
			const before = polls();
			await vi.advanceTimersByTimeAsync(30_000);
			expect(polls()).toBe(before);
			// Stopping is not failing: the record is as the run left it.
			expect(kit.stores.$transfers.get()[0]).toMatchObject({ status: 'attesting' });
			expect(kit.stores.$transfers.get()[0]!.error).toBeUndefined();

			pageEvent('pageshow', true);
			await vi.advanceTimersByTimeAsync(6_000);
			expect(claim()).not.toBeNull();
			expect(polls()).toBeGreaterThan(before);
			kit.destroy();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('is left running by a page that is simply shown again', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('window', new EventTarget());
		try {
			const storage = createInMemoryStorage();
			storage.setItem(KEY, JSON.stringify([waitingForCircle]));
			const { kit, circle } = await otherTab(storage);
			await vi.advanceTimersByTimeAsync(6_000);
			// The first load of a page also fires `pageshow`, with nothing to bring back.
			window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
			const before = circle.mock.calls.length;
			await vi.advanceTimersByTimeAsync(6_000);
			expect(kit.isRunning(waitingForCircle.id)).toBe(true);
			expect(circle.mock.calls.length).toBeGreaterThan(before);
			kit.destroy();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("is picked up once a dead tab's claim has lapsed", async () => {
		vi.useFakeTimers();
		const storage = createInMemoryStorage();
		const waiting = waitingForCircle;
		storage.setItem(KEY, JSON.stringify([waiting]));
		// A tab that crashed left its claim behind; it has 30 seconds to run.
		storage.setItem(
			`${KEY}:running:${waiting.id}`,
			JSON.stringify({ owner: 'a-dead-tab', until: Date.now() + 30_000 }),
		);
		const { kit, circle } = await otherTab(storage);
		// Polls for this transfer's attestation, not the fee quote the form asks for at start.
		const polls = () =>
			circle.mock.calls.filter(([url]) => String(url).includes('/v2/messages/')).length;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(polls()).toBe(0);
		expect(kit.isRunning(waiting.id)).toBe(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(polls()).toBeGreaterThan(0);
		kit.destroy();
	});
});

describe('picking a recovery wallet', () => {
	const WALLET = '0x1111111111111111111111111111111111111111';
	const setup = () => {
		let wallets: { evm: { address: string } | null } = { evm: null };
		const element = new CctpBridge() as unknown as {
			_depositFrom: string | null;
			_recoveryError: string | null;
			pickRecoveryWallet(
				kit: unknown,
				from: unknown,
				save: (value: string | null) => void,
			): Promise<void>;
		};
		const connect = vi.fn(async () => {
			// The picker stays open a while; the wallet connects before it closes.
			await settle();
			wallets = { evm: { address: WALLET } };
		});
		const kit = { connect, stores: { $wallets: { get: () => wallets } } };
		const from = { key: 'base', ecosystem: 'evm' };
		return {
			element,
			kit,
			from,
			connect,
			setConnected: (address: string) => (wallets = { evm: { address } }),
		};
	};

	it('saves the wallet connected when the picker closes, not the one connected before', async () => {
		const { element, kit, from, connect, setConnected } = setup();
		setConnected('0x2222222222222222222222222222222222222222');
		const save = vi.fn();
		await element.pickRecoveryWallet(kit, from, save);
		expect(connect).toHaveBeenCalledWith('evm');
		expect(save).toHaveBeenCalledExactlyOnceWith(WALLET);
	});

	it('saves nothing when another chain was chosen meanwhile', async () => {
		const { element, kit, from } = setup();
		const save = vi.fn();
		const picking = element.pickRecoveryWallet(kit, from, save);
		element._depositFrom = 'solana';
		await picking;
		expect(save).not.toHaveBeenCalled();
	});

	it('shows why the picker failed', async () => {
		const { element, kit, from, connect } = setup();
		connect.mockRejectedValueOnce(new Error('No picker'));
		const save = vi.fn();
		await element.pickRecoveryWallet(kit, from, save);
		expect(save).not.toHaveBeenCalled();
		expect(element._recoveryError).toContain('No picker');
	});
});
