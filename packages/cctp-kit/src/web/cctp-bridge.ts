// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ScopedRegistryHost } from '@lit-labs/scoped-registry-mixin';
import { html, LitElement, nothing, svg } from 'lit';
import { customElement, query, state } from 'lit/decorators.js';
import { formatUnits } from 'viem';
import { classMap } from 'lit/directives/class-map.js';
import { encode as encodeQr } from 'uqr';
import type { ChainDefinition, ChainKey } from '../chains/types.js';
import type { CctpKit } from '../core/index.js';
import type { TransferRecord, TransferStatus } from '../core/types.js';
import type { DepositAssetsAnswer, RecoveryAsset } from '../deposit/recover.js';
import type { DepositState } from '../deposit/watcher.js';
import { netAmountOf } from '../sponsor/client.js';
import { formatUsdc } from '../utils/amount.js';
import { formatDuration, formatElapsed, waitProgress } from '../utils/duration.js';
import { describeError } from '../utils/errors.js';
import { storeProperty } from '../utils/lit.js';
import { sleep } from '../utils/sleep.js';
import { styles } from './cctp-bridge.styles.js';
import { Button } from './internal/button.js';
import { renderChainIcon } from './internal/chain-icon.js';
import { ChainSelect } from './internal/chain-select.js';

const STEP_LABELS: Record<Exclude<TransferStatus, 'complete' | 'failed'>, string> = {
	pending: 'Preparing',
	approving: 'Approving USDC',
	burning: 'Burning',
	attesting: 'Attesting',
	readyToMint: 'Ready to claim',
	minting: 'Minting',
};

const STEPS: { key: string; label: string; statuses: TransferStatus[] }[] = [
	{ key: 'burn', label: 'Burn', statuses: ['pending', 'approving', 'burning'] },
	{ key: 'attest', label: 'Attest', statuses: ['attesting'] },
	{ key: 'mint', label: 'Mint', statuses: ['readyToMint', 'minting'] },
];

const SPONSOR_NOTICES = {
	unavailable:
		'This could not be claimed for you. Claim it from a Sui wallet that holds SUI for gas, or wait and it will be tried again.',
	refused: 'This could not be claimed for you. Claim it from a Sui wallet that holds SUI for gas.',
};

/**
 * The USDC bridge widget. Sui is always on one side of the form and is fixed to the
 * network of the host's dapp-kit instance; the other side is a chain picker.
 *
 * @element mysten-cctp-bridge
 * @prop {CctpKit} instance - The kit created with `createCctpKit`.
 * @cssprop --background
 * @cssprop --foreground
 * @cssprop --primary
 * @cssprop --primary-foreground
 * @cssprop --secondary
 * @cssprop --secondary-foreground
 * @cssprop --border
 * @cssprop --accent
 * @cssprop --accent-foreground
 * @cssprop --muted
 * @cssprop --muted-foreground
 * @cssprop --popover
 * @cssprop --popover-foreground
 * @cssprop --destructive
 * @cssprop --positive
 * @cssprop --ring
 * @cssprop --input
 * @cssprop --radius
 * @cssprop --font-sans
 */
@customElement('mysten-cctp-bridge')
export class CctpBridge extends ScopedRegistryHost(LitElement) {
	static elementDefinitions = {
		'internal-button': Button,
		'internal-chain-select': ChainSelect,
	};

	static override styles = styles;

	@storeProperty()
	instance?: CctpKit;

	@state()
	private _busy = false;

	@state()
	private _formError: string | null = null;

	@state()
	private _customRecipient = false;

	@state()
	private _now = Date.now();

	@state()
	private _view: 'bridge' | 'history' | 'recover' = 'bridge';

	/** Whether the service has recovery mode; null until it has said. */
	@state()
	private _recoveryOn: boolean | null = null;
	#recoveryAsked = false;

	@state()
	private _recoverFrom: ChainKey | null = null;

	/** The Sui address typed on the recover page; empty means a saved or connected one. */
	@state()
	private _recoverSui = '';

	/** The recovery address a `ui.recover` prefill names: the wallet to connect on the recover page. */
	private _recoverHint: { chain?: ChainKey; recovery: string } | null = null;

	/**
	 * The deposit recipient's USDC on Sui, and what the last deposit added to it, shown for a
	 * moment after it lands.
	 */
	@state()
	private _suiBalance: { address: string; amount: bigint | null; gained: bigint | null } | null =
		null;
	/** The burn whose arrival the balance was last read after. */
	#balanceAfter = '';
	#gainTimer: ReturnType<typeof setTimeout> | undefined;

	@state()
	private _recoverAssets: { key: string; answer: DepositAssetsAnswer } | null = null;

	@state()
	private _recoverLoading = false;

	/** The asset being recovered, by row key, while its transaction is out. */
	@state()
	private _recoverBusy: string | null = null;

	@state()
	private _recoverDone: { label: string; tx: string } | null = null;

	@state()
	private _recoverError: string | null = null;

	@state()
	private _transferIndex = 0;

	#viewsStartHeight?: number;

	@query('.views')
	private _views?: HTMLElement;

	@query('[part="history-toggle"]')
	private _historyToggle?: HTMLButtonElement;

	@state()
	private _importOpen = false;

	@state()
	private _importHash = '';

	@state()
	private _importError: string | null = null;

	/** Which form shows: the wallet one, or a deposit address to send USDC to from anywhere. */
	@state()
	private _mode: 'wallet' | 'address' = 'wallet';

	@state()
	private _depositFrom: ChainKey | null = null;

	/** A Sui recipient typed for the deposit address; empty means the connected Sui wallet. */
	@state()
	private _depositRecipient = '';

	/**
	 * The recovery address form is open: to add one, or to change the one saved for this Sui
	 * address. Saved, it closes; the deposit address only ever uses the saved one.
	 */
	@state()
	private _recoveryEditing = false;

	@state()
	private _recoveryDraft = '';

	@state()
	private _recoveryError: string | null = null;

	@state()
	private _copied = false;

	@state()
	private _suiConnectError: string | null = null;

	/** What the deposit watcher was started for, so it restarts only when that changes. */
	#depositKey = '';
	#stopDeposit: (() => void) | undefined;

	/** A finished transfer the tracker just found. It has no card, so the tracker shows it. */
	@state()
	private _importFound: TransferRecord | null = null;

	#clock: ReturnType<typeof setInterval> | undefined;

	override connectedCallback() {
		super.connectedCallback();
		this.#clock = setInterval(() => {
			const transfers = this.instance?.stores.$transfers.get() ?? [];
			const run = this.instance?.stores.$deposit.get()?.latest;
			const depositRecord = run?.burnTx
				? transfers.find((t) => t.sourceTxHash === run.burnTx)
				: undefined;
			const depositActive =
				!!run &&
				(!depositRecord ||
					depositRecord.status !== 'complete' ||
					Date.now() - (depositRecord.completedAt ?? 0) < DEPOSIT_SUCCESS_MS + 1_000);
			if (transfers.some((t) => t.status === 'attesting') || depositActive) this._now = Date.now();
		}, 1000);
	}

	override disconnectedCallback() {
		super.disconnectedCallback();
		if (this.#clock) clearInterval(this.#clock);
		clearTimeout(this.#gainTimer);
		this.#stopDeposit?.();
		this.#stopDeposit = undefined;
		this.#depositKey = '';
	}

	#modeChosen = false;

	override willUpdate() {
		const kit = this.instance;
		if (
			kit &&
			!this.#recoveryAsked &&
			(kit.config.deposit?.recovery ?? 'none') !== 'none' &&
			kit.depositChains().length > 0
		) {
			this.#recoveryAsked = true;
			void kit.recoveryAvailable().then((on) => {
				this._recoveryOn = on;
				if (on && kit.config.ui?.initialView === 'recover' && this._view === 'bridge') {
					this._view = 'recover';
				}
			});
		}
		// The host may open on the deposit address; after that the mode is the user's.
		if (!this.#modeChosen && this.instance) {
			this.#modeChosen = true;
			if (this.instance.config.ui?.initialView === 'history') this._view = 'history';
			const prefill = this.instance.config.ui?.recover;
			if (prefill?.chain) this._recoverFrom = prefill.chain;
			if (prefill?.recipient) this._recoverSui = prefill.recipient.trim();
			if (prefill?.recovery) {
				this._recoverHint = { chain: prefill.chain, recovery: prefill.recovery.trim() };
			}
			const deposit = this.instance.config.deposit;
			if ((deposit?.defaultOpen || deposit?.only) && this.instance.depositChains().length > 0) {
				this._mode = 'address';
			}
		}
		if (kit && this.#depositMode(kit)) this.#syncSuiBalance(kit);
		// Remember the card's height before every render so any content change can be eased.
		if (this.hasUpdated && this._views) {
			this.#viewsStartHeight = this._views.getBoundingClientRect().height;
		}
	}

	override updated(changed: Map<PropertyKey, unknown>) {
		this.#animateViewsHeight();
		this.#syncDepositWatch();
		if (changed.has('_importOpen') && this._importOpen) {
			this.shadowRoot?.querySelector<HTMLInputElement>('.import input')?.focus();
		}
		if (changed.has('_view') && changed.get('_view') !== undefined) {
			// Move focus with the view so keyboard and screen-reader users land on the new pane.
			const back = this.shadowRoot?.querySelector<HTMLButtonElement>('.pane:not(.inactive) .back');
			(this._view === 'bridge' ? this._historyToggle : back)?.focus();
		}
	}

	#heightAnimation = 0;

	/**
	 * Ease the card between its height before and after a render instead of snapping, whether
	 * the change came from switching views, opening the track panel, a quote appearing or a
	 * transfer card arriving.
	 */
	#animateViewsHeight() {
		const views = this._views;
		const start = this.#viewsStartHeight;
		this.#viewsStartHeight = undefined;
		if (!views || start === undefined) return;
		const active = views.querySelector<HTMLElement>('.pane:not(.inactive)');
		if (!active) return;
		const end = active.getBoundingClientRect().height;
		if (Math.abs(end - start) < 1) return;
		if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

		const token = ++this.#heightAnimation;
		views.style.transition = 'none';
		views.style.height = `${start}px`;
		void views.offsetHeight; // commit the start height before transitioning
		views.style.transition = 'height 0.28s cubic-bezier(0.4, 0, 0.2, 1)';
		views.style.height = `${end}px`;

		const done = () => {
			if (token !== this.#heightAnimation) return; // a newer animation took over
			views.style.height = '';
			views.style.transition = '';
			views.removeEventListener('transitionend', onEnd);
		};
		// transitionend bubbles from children (the slide track, the panes); only ours counts.
		const onEnd = (event: TransitionEvent) => {
			if (event.target === views && event.propertyName === 'height') done();
		};
		views.addEventListener('transitionend', onEnd);
		setTimeout(done, 400);
	}

	override render() {
		const kit = this.instance;
		if (!kit) return nothing;
		const view = this._view;
		const pane = (name: typeof view, content: unknown) =>
			html`<section
				class=${classMap({
					pane: true,
					[`pane-${name}`]: true,
					'pane-side': name !== 'bridge',
					inactive: view !== name,
				})}
				?inert=${view !== name}
				aria-hidden=${view !== name}
			>
				${content}
			</section>`;
		return html`
			<div class="card" part="card">
				<div class="views">
					${pane('bridge', this.renderBridgeView(kit))}
					${pane('history', this.renderHistoryView(kit))}
					${this.showRecover(kit) ? pane('recover', this.renderRecoverView(kit)) : nothing}
				</div>
			</div>
		`;
	}

	private renderBridgeView(kit: CctpKit) {
		if (this.#depositMode(kit)) {
			return this.renderDepositView(kit);
		}
		const canFlip = (kit.config.direction ?? 'both') === 'both';
		const problem = kit.validate();
		const title = kit.config.ui?.title ?? 'Bridge USDC';
		const speed = this.renderSpeed(kit);

		return html`
			${
				title || speed !== nothing
					? html`<div class="header">
							${title ? html`<h2 class="title">${title}</h2>` : nothing} ${speed}
						</div>`
					: nothing
			}
			${this.renderModeToggle(kit)}

			<div class="panels">
				${this.renderPanel(kit, 'from')}
				${
					canFlip
						? html`<button
								type="button"
								class="flip"
								part="flip"
								title="Swap direction"
								aria-label="Swap direction"
								@click=${() => kit.flipDirection()}
							>
								${flipIcon}
							</button>`
						: html`<span class="flip" aria-hidden="true">${downIcon}</span>`
				}
				${this.renderPanel(kit, 'to')}
			</div>

			${this.renderSpeedNote(kit)} ${this.renderQuote(kit)}
			${kit.warnings().map((warning) => html`<p class="notice" part="notice">${warning}</p>`)}

			<internal-button
				variant="primary"
				?disabled=${this._busy || problem !== null}
				@click=${() => this.submit()}
			>
				${this._busy ? 'Working…' : (problem ?? 'Bridge')}
			</internal-button>
			${this._formError ? html`<p class="error">${this._formError}</p>` : nothing}
			${this.renderTransfers(kit)} ${this._importOpen ? this.renderImport(kit) : nothing}
			<div class="footer-links">
				${this._importOpen ? nothing : this.renderImportToggle()} ${this.renderRecoverToggle(kit)}
				${this.renderHistoryToggle(kit)}
			</div>
		`;
	}

	/** Whether the deposit view shows: chosen on the tab, or the only view the host allows. */
	#depositMode(kit: CctpKit) {
		return (
			(this._mode === 'address' || !!kit.config.deposit?.only) && kit.depositChains().length > 0
		);
	}

	private renderModeToggle(kit: CctpKit) {
		if (kit.depositChains().length === 0 || kit.config.deposit?.only) return nothing;
		const mode = (value: 'wallet' | 'address', label: string) =>
			html`<button
				type="button"
				role="tab"
				aria-selected=${this._mode === value}
				class=${classMap({ active: this._mode === value })}
				@click=${() => (this._mode = value)}
			>
				${label}
			</button>`;
		return html`<div class="segmented mode" role="tablist" part="mode">
			${mode('wallet', 'Connect a wallet')} ${mode('address', 'Send to an address')}
		</div>`;
	}

	/** The deposit form's inputs as they stand, and the address they make, or why there is none. */
	private depositInputsFor(kit: CctpKit) {
		const chains = kit.depositChains();
		const from = chains.find((c) => c.key === this._depositFrom) ?? chains[0]!;
		const sui = kit.stores.$wallets.get().sui;
		// A typed recipient, once asked for, is the only one: never the wallet behind it.
		const custom = this._depositRecipient !== '';
		const recipient = (custom ? this._depositRecipient.trim() : (sui?.address ?? '')).toLowerCase();
		const recovery = kit.config.deposit?.recovery ?? 'none';
		const owner =
			recovery === 'none' || !recipient ? null : kit.savedRecovery({ from: from.key, recipient });
		let address: ReturnType<CctpKit['depositAddress']> | null = null;
		let problem: string | null = null;
		if (!recipient) problem = 'Connect your Sui wallet, or enter the Sui address to receive on';
		else {
			try {
				address = kit.depositAddress({ from: from.key, recipient, owner });
			} catch (error) {
				problem = error instanceof Error ? error.message : String(error);
			}
		}
		return { chains, from, recipient, owner, recovery, address, problem };
	}

	#syncDepositWatch() {
		const kit = this.instance;
		const inputs = kit && this.#depositMode(kit) ? this.depositInputsFor(kit) : null;
		const key =
			inputs?.address && kit
				? `${inputs.from.key}:${inputs.recipient}:${inputs.address.owner ?? ''}`
				: '';
		if (key === this.#depositKey) return;
		this.#stopDeposit?.();
		this.#stopDeposit = undefined;
		this.#depositKey = key;
		if (key && kit && inputs) {
			this.#stopDeposit = kit.watchDeposit({
				from: inputs.from.key,
				recipient: inputs.recipient,
				owner: inputs.owner,
			});
		}
	}

	/**
	 * Read the recipient's USDC on Sui when the recipient changes, and again when a deposit lands,
	 * so the widget shows what it added. Sui may serve the old balance for a moment after the
	 * claim, so a read that shows no change is tried again.
	 */
	#syncSuiBalance(kit: CctpKit) {
		const { recipient } = this.depositInputsFor(kit);
		if (!/^0x[0-9a-f]{64}$/.test(recipient)) {
			if (this._suiBalance) this._suiBalance = null;
			return;
		}
		const run = kit.stores.$deposit.get()?.latest;
		const record = run?.burnTx
			? kit.stores.$transfers.get().find((t) => t.sourceTxHash === run.burnTx)
			: undefined;
		const landed = run?.burnTx && !run.recovered && record?.status === 'complete' ? run.burnTx : '';
		const fresh = this._suiBalance?.address !== recipient;
		if (!fresh && landed === this.#balanceAfter) return;
		this.#balanceAfter = landed;
		const before = fresh ? null : this._suiBalance!.amount;
		if (fresh) this._suiBalance = { address: recipient, amount: null, gained: null };
		void (async () => {
			for (let attempt = 0; attempt < (landed && before !== null ? 4 : 1); attempt++) {
				if (attempt) await new Promise((r) => setTimeout(r, 1_500));
				const amount = await kit.suiUsdcBalance(recipient).catch(() => null);
				if (this._suiBalance?.address !== recipient) return;
				if (amount === null) continue;
				const gained = before !== null && amount > before ? amount - before : null;
				this._suiBalance = { address: recipient, amount, gained };
				if (gained !== null) break;
			}
			if (this._suiBalance?.gained) {
				clearTimeout(this.#gainTimer);
				this.#gainTimer = setTimeout(() => {
					if (this._suiBalance) this._suiBalance = { ...this._suiBalance, gained: null };
				}, DEPOSIT_SUCCESS_MS);
			}
		})();
	}

	private renderSuiBalance() {
		const balance = this._suiBalance;
		if (!balance || balance.amount === null) return nothing;
		return html`<div class="row" part="sui-balance">
			<span class="muted">Balance</span>
			<span class="sui-balance">
				${
					balance.gained
						? html`<span class="trusted balance-gain">+${formatUsdc(balance.gained)}</span>`
						: nothing
				}
				<span>${formatUsdc(balance.amount)} USDC</span>
			</span>
		</div>`;
	}

	private renderConnectSui(kit: CctpKit) {
		return html`<internal-button variant="secondary" small @click=${() => this.#connectSui(kit)}>
			Connect wallet
		</internal-button>`;
	}

	/**
	 * Open dapp-kit's own wallet window for the Sui wallet. It goes on the page, not in this
	 * element: this element's scoped registry would not upgrade dapp-kit's elements. The kit
	 * shares the host's dapp-kit (a peer dependency), so the import defines nothing twice.
	 */
	async #connectSui(kit: CctpKit) {
		this._depositRecipient = '';
		this._suiConnectError = null;
		try {
			await import('@mysten/dapp-kit-core/web');
			const modal = document.createElement('mysten-dapp-kit-connect-modal');
			modal.instance = kit.config.dAppKit as typeof modal.instance;
			modal.addEventListener('closed', () => modal.remove(), { once: true });
			document.body.append(modal);
			await modal.show();
		} catch (error) {
			this._suiConnectError = describeError(error);
		}
	}

	private renderDepositView(kit: CctpKit) {
		const title = kit.config.ui?.title ?? 'Bridge USDC';
		const inputs = this.depositInputsFor(kit);
		const { from } = inputs;
		const sui = kit.stores.$wallets.get().sui;
		const state = kit.stores.$deposit.get();
		const watched =
			state && inputs.address && state.address === inputs.address.address ? state : null;
		const suiName =
			kit.stores.$destinationChain.get().ecosystem === 'sui'
				? kit.stores.$destinationChain.get().name
				: 'Sui';

		return html`
			${title ? html`<div class="header"><h2 class="title">${title}</h2></div>` : nothing}
			${this.renderModeToggle(kit)}

			<div class="panels">
				<div class="panel" part="from">
					<div class="row">
						<span class="label">Send USDC on</span>
						<internal-chain-select
							.options=${inputs.chains}
							.value=${from.key}
							@chain-change=${(e: CustomEvent<{ key: ChainKey }>) => (this._depositFrom = e.detail.key)}
						></internal-chain-select>
					</div>
					${this.renderRecovery(kit, inputs)}
				</div>
				<span class="flip" aria-hidden="true">${downIcon}</span>
				<div class="panel" part="to">
					<div class="row">
						<span class="label">Receive on</span>
						<span class="chain-static" part="sui-chain">
							${renderChainIcon(kit.chains.find((c) => c.ecosystem === 'sui')!)}
							<span>${suiName}</span>
						</span>
					</div>
					<div class="row">
						${
							// The connected Sui wallet by default; a typed address only once asked for.
							this._depositRecipient
								? html`<span class="muted">Sui address to receive on</span> ${
											sui
												? html`<button
														type="button"
														class="text-button"
														@click=${() => (this._depositRecipient = '')}
													>
														Use connected wallet
													</button>`
												: this.renderConnectSui(kit)
										}`
								: html`<button
											type="button"
											class="text-button"
											@click=${() => (this._depositRecipient = ' ')}
										>
											${sui ? 'Send to a different address' : 'Enter an address instead'}
										</button>
										${
											sui
												? html`<span class="pill" title=${sui.address}
														>${shorten(sui.address)}</span
													>`
												: this.renderConnectSui(kit)
										}`
						}
					</div>
					${
						this._suiConnectError
							? html`<span class="error hint">${this._suiConnectError}</span>`
							: nothing
					}
					${
						this._depositRecipient
							? html`<input
									class="field"
									type="text"
									placeholder="0x… (64 hex)"
									.value=${this._depositRecipient.trim()}
									@input=${(e: Event) =>
										(this._depositRecipient = (e.target as HTMLInputElement).value || ' ')}
								/>`
							: nothing
					}
					${this.renderSuiBalance()}
				</div>
			</div>

			${
				inputs.address
					? this.renderDepositAddress(kit, from, inputs.address, watched)
					: html`<p class="notice" part="notice">${inputs.problem}</p>`
			}
			${this.renderTransfers(kit)}
			<div class="footer-links">
				${this.renderRecoverToggle(kit)} ${this.renderHistoryToggle(kit)}
			</div>
		`;
	}

	/**
	 * The recovery address for this Sui address on this source chain. Once saved, it is one line
	 * with Change; the form only shows to add one, or to replace or remove it.
	 */
	private renderRecovery(kit: CctpKit, inputs: ReturnType<CctpBridge['depositInputsFor']>) {
		const { from, recipient, recovery, owner } = inputs;
		if (recovery === 'none') return nothing;
		const edit = (draft: string) => {
			this._recoveryDraft = draft;
			this._recoveryError = null;
			this._recoveryEditing = true;
		};
		if (owner && !this._recoveryEditing) {
			return html`<div class="row" part="recovery">
				<span class="muted">Recovery address</span>
				<span class="recovery-saved">
					<span class="pill" title=${owner}>${shorten(owner)}</span>
					<button type="button" class="text-button" @click=${() => edit(owner)}>Change</button>
				</span>
			</div>`;
		}
		if (!owner && !this._recoveryEditing && recovery === 'optional') {
			return html`<div class="row" part="recovery">
				${this.tip(
					'recovery-optional',
					html`<button
						type="button"
						class="text-button"
						aria-expanded="false"
						aria-describedby="tip-recovery-optional"
						@click=${() => edit('')}
					>
						Recovery address (optional)
					</button>`,
					html`Add an address you own on ${inputs.from.name}. Only USDC is bridged to Sui: anything
					else sent to the deposit address, like another token, can then be taken back by that
					address. Without one, it stays there for good.`,
				)}
			</div>`;
		}
		return this.renderRecoveryForm(kit, from, recipient, recovery, owner);
	}

	private renderRecoveryForm(
		kit: CctpKit,
		from: ChainDefinition,
		recipient: string,
		recovery: 'optional' | 'required',
		saved: string | null,
	) {
		const sourceAccount = kit.stores.$wallets.get()[from.ecosystem as 'evm' | 'solana'];
		const canConnect = from.ecosystem === 'evm' || from.ecosystem === 'solana';
		const save = (value: string | null) => {
			if (!recipient) {
				this._recoveryError = 'Enter the Sui address to receive on first';
				return;
			}
			try {
				kit.saveRecovery({ from: from.key, recipient, owner: value });
				this._recoveryEditing = false;
				this._recoveryError = null;
				this.requestUpdate();
			} catch (error) {
				this._recoveryError = error instanceof Error ? error.message : String(error);
			}
		};
		const close = () => {
			this._recoveryEditing = false;
			this._recoveryError = null;
		};
		return html`<div class="row" part="recovery">
				<span class="muted">Recovery address${recovery === 'optional' ? ' (optional)' : ''}</span>
				${
					// Always through the picker, so the address is a wallet the user chose here and
					// not whichever one happened to be connected already.
					!canConnect
						? nothing
						: sourceAccount
							? html`<button
									type="button"
									class="text-button"
									@click=${() => this.pickRecoveryWallet(kit, from, save)}
								>
									Use a wallet
								</button>`
							: html`<internal-button
									variant="secondary"
									small
									@click=${() => this.pickRecoveryWallet(kit, from, save)}
								>
									Connect wallet
								</internal-button>`
				}
			</div>
			<div class="recovery-input">
				<input
					class="field"
					type="text"
					placeholder="Your address on ${from.name}"
					.value=${this._recoveryDraft}
					@input=${(e: Event) => {
						this._recoveryDraft = (e.target as HTMLInputElement).value;
						this._recoveryError = null;
					}}
					@keydown=${(e: KeyboardEvent) => {
						if (e.key === 'Enter') save(this._recoveryDraft);
					}}
				/>
				<internal-button
					variant="secondary"
					small
					?disabled=${!this._recoveryDraft.trim()}
					@click=${() => save(this._recoveryDraft)}
				>
					Save
				</internal-button>
			</div>
			${this._recoveryError ? html`<span class="error hint">${this._recoveryError}</span>` : nothing}
			<span class="muted hint"
				>Only this address can take back, on ${from.name}, funds that were not bridged yet: the
				wrong token, or too little to bridge. It is saved for this Sui address.</span
			>
			${
				saved || recovery === 'optional'
					? html`<div class="recovery-actions">
							<button type="button" class="text-button" @click=${close}>Cancel</button>
							${
								saved && recovery === 'optional'
									? html`<button type="button" class="text-button" @click=${() => save(null)}>
											Remove
										</button>`
									: nothing
							}
						</div>`
					: nothing
			}`;
	}

	private renderDepositAddress(
		kit: CctpKit,
		from: ChainDefinition,
		address: ReturnType<CctpKit['depositAddress']>,
		state: DepositState | null,
	) {
		const qr = encodeQr(address.address, { border: 2, ecc: 'M' });
		const cells = [];
		for (let y = 0; y < qr.size; y++) {
			for (let x = 0; x < qr.size; x++) {
				if (qr.data[y]![x]) cells.push(`M${x} ${y}h1v1h-1z`);
			}
		}
		const minimum = state?.minimum;
		const copy = async () => {
			try {
				await navigator.clipboard.writeText(address.address);
				this._copied = true;
				setTimeout(() => (this._copied = false), 1500);
			} catch {
				// The address stays on screen to copy by hand.
			}
		};
		return html`
			<div class="deposit" part="deposit">
				<div class="qr" part="qr" aria-label="QR code of the deposit address">
					${svg`<svg viewBox="0 0 ${qr.size} ${qr.size}" shape-rendering="crispEdges" role="img">
						<rect width=${qr.size} height=${qr.size} fill="#fff"></rect>
						<path d=${cells.join('')} fill="#000"></path>
					</svg>`}
				</div>
				<div class="deposit-body">
					<span class="label">Deposit address on ${from.name}</span>
					<code class="deposit-address" part="deposit-address">${address.address}</code>
					<div class="row">
						<internal-button variant="secondary" small @click=${copy}>
							${this._copied ? 'Copied' : 'Copy address'}
						</internal-button>
						${
							address.owner
								? this.tip(
										'recoverable',
										html`<span class="trusted">${smallCheckIcon}Recoverable</span>`,
										html`Only USDC is bridged to Sui. Anything else sent here, like another token,
										can be taken back by your recovery address ${shorten(address.owner)} on
										${from.name}.`,
										true,
									)
								: this.tip(
										'non-recoverable',
										html`<span class="warning">Non-recoverable</span>`,
										html`This address has no recovery address. Only USDC is bridged to Sui: anything
										else sent here, like another token, stays here for
										good.${
											kit.config.deposit?.recovery === 'optional'
												? ' Add a recovery address above to be able to take it back.'
												: ''
										}`,
										true,
									)
						}
					</div>
				</div>
			</div>
			<div class="quote deposit-terms" part="deposit-terms">
				<div class="row"><span>Send</span><span>USDC on ${from.name} only</span></div>
				${
					minimum !== undefined
						? html`<div class="row">
									<span>Minimum</span><span>${formatUsdc(roundUpToCent(minimum))} USDC</span>
								</div>
								<div class="row">
									<span>Fee</span><span>${formatUsdc(state!.keeperFee)} USDC + Circle's fee</span>
								</div>`
						: nothing
				}
				${
					address.owner
						? nothing
						: html`<div class="row"><span>Recovery</span><span>None</span></div>`
				}
			</div>
			${this.renderDepositActivity(kit, from, state)}
		`;
	}

	/**
	 * What the deposit address is doing now. A deposit can cross in seconds, so it gets a moment of
	 * its own: a tracker while it moves, a success panel when it lands, then back to waiting with
	 * the last deposit still on screen. All of it stays inside the widget.
	 */
	private renderDepositActivity(kit: CctpKit, from: ChainDefinition, state: DepositState | null) {
		if (!state) return nothing;
		if (state.phase === 'mismatch') {
			return html`<p class="error" role="alert">
				Do not send to this address: the service derived a different one. ${state.error}
			</p>`;
		}
		const sui = kit.chains.find((c) => c.ecosystem === 'sui')!;
		const run = state.latest;
		const record = run?.burnTx
			? kit.stores.$transfers.get().find((t) => t.sourceTxHash === run.burnTx)
			: undefined;
		const startedAt = run ? (run.incoming?.at ?? run.seenAt) : 0;

		// In flight: funds seen, or a burn the kit is still taking to Sui.
		if (
			run &&
			(state.phase === 'received' ||
				(run.burnTx && (!record || (record.status !== 'complete' && record.status !== 'failed'))))
		) {
			const sentThroughCircle =
				!!record && ['readyToMint', 'minting', 'complete'].includes(record.status);
			const step = !run.burnTx ? 1 : sentThroughCircle ? 3 : 2;
			const sent = run.sent ?? (record ? BigInt(record.amount) + state.keeperFee : null);
			return this.renderDepositTracker(
				[
					html`Received ${sent !== null ? `${formatUsdc(sent)} USDC` : 'USDC'} on
					${from.name}${
						run.incoming ? html` ${this.renderTxLink(from, run.incoming.txHash)}` : nothing
					}`,
					html`Sent through
					Circle${run.burnTx ? html` ${this.renderTxLink(from, run.burnTx)}` : nothing}`,
					html`Arriving on ${sui.name}`,
				],
				step,
				this._now - startedAt,
			);
		}

		const waiting = html`<p class="muted deposit-status" part="deposit-status" aria-live="polite">
			${this.renderDepositWaiting(from, state)}
		</p>`;
		if (!run || !record || record.status !== 'complete') return waiting;

		const received = netAmountOf(record.message) ?? BigInt(record.amount);
		const sent = run.sent ?? BigInt(record.amount) + state.keeperFee;
		const took = record.completedAt && !run.recovered ? record.completedAt - startedAt : null;
		const tookText = took !== null && took > 0 ? formatTook(took) : null;
		const link = record.destinationTxHash
			? html`<a
					class="link"
					href=${txUrl(sui, record.destinationTxHash)}
					target="_blank"
					rel="noreferrer"
					>View on ${sui.name}</a
				>`
			: nothing;

		// Just landed: a moment of its own, then back to waiting.
		if (
			!run.recovered &&
			record.completedAt &&
			this._now - record.completedAt < DEPOSIT_SUCCESS_MS
		) {
			return html`<div class="deposit-success" part="deposit-success" role="status">
				${checkIcon}
				<div class="deposit-success-body">
					<strong>${formatUsdc(received)} USDC arrived on ${sui.name}</strong>
					<span class="muted"
						>Sent ${formatUsdc(sent)} USDC · ${formatUsdc(sent > received ? sent - received : 0n)}
						USDC in fees${tookText ? html` · ${tookText}` : nothing}</span
					>
					${link}
				</div>
			</div>`;
		}

		return html`${waiting}
			<p class="deposit-last" part="deposit-last">
				${smallCheckIcon}
				<span
					>Last deposit: ${formatUsdc(received)} USDC arrived on
					${sui.name}${tookText ? html` in ${tookText}` : nothing}.</span
				>
				${
					record.destinationTxHash
						? html`<a
								class="link"
								href=${txUrl(sui, record.destinationTxHash)}
								target="_blank"
								rel="noreferrer"
								>View</a
							>`
						: nothing
				}
			</p>`;
	}

	private renderDepositTracker(steps: unknown[], current: number, elapsedMs: number) {
		return html`<div class="deposit-progress" part="deposit-progress" aria-live="polite">
			<ol>
				${steps.map(
					(label, i) =>
						html`<li class=${classMap({ done: i + 1 < current, active: i + 1 === current })}>
							<span class="step-mark" aria-hidden="true"></span><span>${label}</span>
						</li>`,
				)}
			</ol>
			<span class="muted elapsed">${elapsedMs > 0 ? formatTook(elapsedMs) : ''}</span>
		</div>`;
	}

	private renderTxLink(chain: ChainDefinition, hash: string) {
		return html`<a class="link" href=${txUrl(chain, hash)} target="_blank" rel="noreferrer"
			>${shorten(hash)}</a
		>`;
	}

	private renderDepositWaiting(from: ChainDefinition, state: DepositState) {
		const incoming = state.incoming
			? html` in ${this.renderTxLink(from, state.incoming.txHash)}`
			: nothing;
		const balance = state.balance !== null ? formatUsdc(state.balance) : '';
		// One span: the status line is a flex row, which would break the sentence at the link.
		switch (state.phase) {
			case 'belowMinimum':
				return html`<span
					>Received ${balance} USDC${incoming}. That is below the minimum of
					${formatUsdc(roundUpToCent(state.minimum))} USDC: send more and it adds up.</span
				>`;
			case 'unavailable':
				return html`<span
					>Received ${balance} USDC${incoming}. The service cannot send it on right now:
					${depositProblem(from, state.error)}. It will try again shortly.</span
				>`;
			default:
				return html`<span class="pulse" aria-hidden="true"></span>
					<span>Waiting for USDC on ${from.name}…</span>`;
		}
	}

	private renderPanel(kit: CctpKit, side: 'from' | 'to') {
		const { stores } = kit;
		const chain = side === 'from' ? stores.$sourceChain.get() : stores.$destinationChain.get();
		const account =
			side === 'from' ? stores.$sourceAccount.get() : stores.$destinationAccount.get();
		const isSui = chain.ecosystem === 'sui';

		return html`
			<div class="panel" part=${side}>
				<div class="row">
					<span class="label">${side === 'from' ? 'From' : 'To'}</span>
					${
						isSui
							? html`<span class="chain-static" part="sui-chain">
									${renderChainIcon(chain)}
									<span>${chain.name}</span>
								</span>`
							: html`<internal-chain-select
									.options=${stores.$counterpartOptions.get()}
									.value=${chain.key}
									@chain-change=${(e: CustomEvent<{ key: ChainKey }>) =>
										kit.setCounterpartChain(e.detail.key)}
								></internal-chain-select>`
					}
				</div>

				${side === 'from' ? this.renderAmount(kit) : this.renderReceive(kit)}

				<div class="row">
					${side === 'from' ? this.renderBalance(kit) : this.renderRecipientToggle(kit, chain)}
					${this.renderWallet(kit, chain, account)}
				</div>

				${
					side === 'to' && this.showRecipientField(kit, chain, account)
						? html`<input
								class="field"
								type="text"
								placeholder="Recipient address on ${chain.name}"
								?readonly=${kit.config.recipient?.editable === false}
								.value=${stores.$recipient.get()}
								@input=${(e: Event) => kit.setRecipient((e.target as HTMLInputElement).value)}
							/>`
						: nothing
				}
			</div>
		`;
	}

	private renderAmount(kit: CctpKit) {
		return html`
			<div class="amount-row">
				<input
					class="amount-input"
					type="text"
					inputmode="decimal"
					autocomplete="off"
					placeholder="0.00"
					aria-label="Amount"
					.value=${kit.stores.$amount.get()}
					@input=${(e: Event) => kit.setAmount((e.target as HTMLInputElement).value)}
				/>
				<span class="unit">USDC</span>
			</div>
		`;
	}

	private renderReceive(kit: CctpKit) {
		const quote = kit.stores.$quote.get();
		const value = quote && quote.amount > 0n ? formatUsdc(quote.receiveAmount) : '';
		return html`
			<div class="amount-row">
				<span class=${classMap({ 'amount-static': true, empty: !value })} aria-label="You receive">
					${value || '0.00'}
				</span>
				<span class="unit">USDC</span>
			</div>
		`;
	}

	private renderBalance(kit: CctpKit) {
		const balance = kit.stores.$balance.get().source;
		if (balance === null) return html`<span class="muted"></span>`;
		return html`<span class="muted">
			Balance: ${formatUsdc(balance)} USDC
			${
				balance > 0n
					? html`<span class="text-button" @click=${() => kit.setAmount(formatUsdc(balance))}
							>Max</span
						>`
					: nothing
			}
		</span>`;
	}

	private renderRecipientToggle(kit: CctpKit, chain: ChainDefinition) {
		if (kit.config.recipient?.editable === false) return html`<span></span>`;
		const account = kit.stores.$destinationAccount.get();
		if (!account && chain.ecosystem !== 'sui') {
			return html`<span class="muted">Sending to a custom address</span>`;
		}
		if (this._customRecipient || kit.stores.$recipient.get()) {
			return html`<button
				type="button"
				class="text-button"
				@click=${() => {
					this._customRecipient = false;
					kit.setRecipient('');
				}}
			>
				Use connected wallet
			</button>`;
		}
		return html`<button
			type="button"
			class="text-button"
			@click=${() => (this._customRecipient = true)}
		>
			Send to a different address
		</button>`;
	}

	/**
	 * A typed recipient is what the transfer will use, whatever wallet is connected, so it is
	 * never off screen: connecting a wallet after typing an address must not make it look as if
	 * the funds will go to that wallet. The same holds, read-only, for a locked one the host set.
	 */
	private showRecipientField(
		kit: CctpKit,
		chain: ChainDefinition,
		account: { address: string } | null,
	) {
		if (kit.config.recipient?.editable === false) return !!kit.stores.$recipient.get();
		return (
			this._customRecipient ||
			!!kit.stores.$recipient.get() ||
			(!account && chain.ecosystem !== 'sui')
		);
	}

	private renderWallet(kit: CctpKit, chain: ChainDefinition, account: { address: string } | null) {
		if (chain.ecosystem === 'sui') {
			return account
				? html`<span class="pill" title=${account.address}>${shorten(account.address)}</span>`
				: html`<span class="muted">Connect your Sui wallet to continue</span>`;
		}
		const ecosystem = chain.ecosystem;
		return account
			? html`<span class="pill" title=${account.address}>
					${shorten(account.address)}
					<button type="button" class="text-button" @click=${() => kit.disconnect(ecosystem)}>
						Disconnect
					</button>
				</span>`
			: html`<internal-button variant="secondary" small @click=${() => this.connect(kit, chain)}>
					Connect wallet
				</internal-button>`;
	}

	private renderSpeed(kit: CctpKit) {
		if (kit.allowedSpeeds.length < 2) return nothing;
		const speed = kit.stores.$speed.get();
		const fastAvailable = kit.stores.$fastAvailable.get();
		const reason = kit.stores.$fastUnavailableReason.get();
		return html`
			<div class="segmented" role="radiogroup" aria-label="Transfer speed">
				${kit.allowedSpeeds.map((s) => {
					const disabled = s === 'fast' && fastAvailable === false;
					return html`<button
						type="button"
						role="radio"
						aria-checked=${s === speed}
						?disabled=${disabled}
						title=${disabled && reason ? reason : ''}
						class=${s === speed ? 'active' : ''}
						@click=${() => kit.setSpeed(s)}
					>
						${s === 'fast' ? 'Fast' : 'Standard'}
					</button>`;
				})}
			</div>
		`;
	}

	private renderSpeedNote(kit: CctpKit) {
		if (kit.allowedSpeeds.length < 2) return nothing;
		const reason = kit.stores.$fastUnavailableReason.get();
		if (kit.stores.$fastAvailable.get() !== false || !reason) return nothing;
		return html`<p class="muted" part="speed-note">Fast Transfer unavailable: ${reason}.</p>`;
	}

	private renderQuote(kit: CctpKit) {
		const quote = kit.stores.$quote.get();
		const error = kit.stores.$quoteError.get();
		if (error) return html`<p class="error">${error}</p>`;
		if (!quote || quote.amount === 0n) return nothing;
		return html`
			<div class="quote" part="quote">
				<div class="row">
					<span>Circle fee</span>
					<span>${quote.fee === 0n ? 'Free' : `${formatUsdc(quote.fee)} USDC`}</span>
				</div>
				<div class="row">
					<span>Attestation wait</span>
					<span>${formatDuration(quote.estimate.minSeconds, quote.estimate.maxSeconds)}</span>
				</div>
				<div class="row">
					<span>Then</span>
					<span>${this.claimStep(kit)}</span>
				</div>
			</div>
		`;
	}

	private claimStep(kit: CctpKit) {
		const { name } = kit.stores.$destinationChain.get();
		switch (kit.claimer()) {
			case 'sponsor':
				return `Claimed on ${name} for you`;
			case 'executor':
				return `Mint on ${name}`;
			case 'wallet':
				return `Mint on ${name}, signed by you`;
		}
	}

	/** Transfers that are not finished and not dismissed, the active one first. */
	private pendingTransfers(kit: CctpKit): TransferRecord[] {
		const activeId = kit.stores.$activeTransferId.get();
		return kit.stores.$transfers
			.get()
			.filter((t) => t.status !== 'complete' && !t.hidden)
			.sort((a, b) => (a.id === activeId ? -1 : b.id === activeId ? 1 : b.createdAt - a.createdAt));
	}

	/** In-flight transfers, one card at a time, the active one first. */
	private renderTransfers(kit: CctpKit) {
		const list = this.pendingTransfers(kit);
		if (!list.length) return nothing;
		const index = Math.min(this._transferIndex, list.length - 1);
		const many = list.length > 1;
		return html`
			<div class="transfers" part="transfers">
				<div class="row transfers-head">
					<span class="label">
						${many ? `Transfers · ${index + 1} of ${list.length}` : 'Transfer'}
					</span>
					${
						many
							? html`<span class="pager">
									<button
										type="button"
										class="pager-btn"
										aria-label="Previous transfer"
										?disabled=${index === 0}
										@click=${() => (this._transferIndex = index - 1)}
									>
										${backIcon}
									</button>
									<button
										type="button"
										class="pager-btn"
										aria-label="Next transfer"
										?disabled=${index === list.length - 1}
										@click=${() => (this._transferIndex = index + 1)}
									>
										${nextIcon}
									</button>
								</span>`
							: nothing
					}
				</div>
				<div class="carousel">
					<div class="track" style="transform: translateX(-${index * 100}%)">
						${list.map(
							(t, i) =>
								html`<div class="slide" ?inert=${i !== index} aria-hidden=${i !== index}>
									${this.renderTransfer(t, kit)}
								</div>`,
						)}
					</div>
				</div>
			</div>
		`;
	}

	private renderTransfer(transfer: TransferRecord, kit: CctpKit) {
		const from = kit.chains.find((c) => c.key === transfer.from);
		const to = kit.chains.find((c) => c.key === transfer.to);
		const activeIndex = STEPS.findIndex((s) => s.statuses.includes(transfer.status));
		const failed = transfer.status === 'failed';
		const complete = transfer.status === 'complete';
		const running = kit.isRunning(transfer.id);
		const interrupted =
			!running &&
			(transfer.status === 'attesting' ||
				transfer.status === 'minting' ||
				(transfer.status === 'burning' && !!transfer.sourceTxHash));
		// Never got as far as a burn hash: the burn did not go through, so this is a fresh retry.
		const unstarted =
			!running &&
			!transfer.sourceTxHash &&
			(transfer.status === 'pending' ||
				transfer.status === 'approving' ||
				transfer.status === 'burning');
		// A sponsor that is at work needs nothing from anyone, and a press could only get in its way.
		const sponsoring = running && transfer.sponsorClaim === 'pending';
		const canResume =
			!sponsoring && (failed || transfer.status === 'readyToMint' || interrupted || unstarted);
		const canRemove = neverBurned(transfer) && !running;
		const sponsorState = kit.sponsorState(transfer);
		const statusLabel = complete
			? 'Complete'
			: failed
				? 'Needs attention'
				: sponsorState === 'claiming'
					? `Claiming on ${to?.name ?? transfer.to} for you…`
					: (STEP_LABELS[transfer.status as keyof typeof STEP_LABELS] ?? '');

		return html`
			<div class="transfer" part="transfer">
				<div class="row">
					<span class="transfer-title">
						${formatUsdc(transfer.amount)} USDC · ${from?.name} → ${to?.name}
					</span>
					<span class="muted">${statusLabel}</span>
				</div>
				${transfer.status === 'attesting' && from ? this.renderWait(transfer, from) : nothing}
				<ol class="stepper" aria-label="Transfer progress">
					${STEPS.map((step, i) => {
						const done =
							complete ||
							(activeIndex !== -1 && i < activeIndex) ||
							(step.key === 'burn' && !!transfer.sourceTxHash) ||
							(step.key === 'attest' && !!transfer.attestation);
						const isActive = !complete && !failed && i === activeIndex;
						const isFailed = failed && !done && i === failedIndex(transfer);
						const link =
							step.key === 'burn' && transfer.sourceTxHash && from
								? txUrl(from, transfer.sourceTxHash)
								: step.key === 'mint' && transfer.destinationTxHash && to
									? txUrl(to, transfer.destinationTxHash)
									: null;
						return html`<li
								class=${classMap({ step: true, done, active: isActive, failed: isFailed })}
							>
								<span class="dot"></span>
								<span>${step.label}</span>
								${
									link
										? html`<a class="link muted" target="_blank" rel="noreferrer" href=${link}
												>view</a
											>`
										: nothing
								}
							</li>
							${
								i < STEPS.length - 1
									? html`<li class="connector" aria-hidden="true"></li>`
									: nothing
							}`;
					})}
				</ol>
				${failed && transfer.error ? html`<p class="error">${transfer.error}</p>` : nothing}
				${
					sponsorState === 'unavailable' || sponsorState === 'refused'
						? html`<p class="notice" part="notice">${SPONSOR_NOTICES[sponsorState]}</p>`
						: nothing
				}
				${
					canResume
						? html`<div class="actions">
								<internal-button
									variant="primary"
									small
									?disabled=${this._busy}
									@click=${() => this.resume(kit, transfer.id)}
								>
									${
										transfer.status === 'readyToMint' || (failed && transfer.attestation)
											? 'Claim'
											: interrupted || (failed && transfer.sourceTxHash)
												? 'Resume'
												: 'Retry'
									}
								</internal-button>
								${canRemove ? this.renderRemove(kit, transfer) : nothing}
							</div>`
						: nothing
				}
			</div>
		`;
	}

	private renderWait(transfer: TransferRecord, from: ChainDefinition) {
		const [min, max] = estimateRange(from, transfer.speed);
		const progress = waitProgress(
			transfer.attestingSince ?? transfer.updatedAt,
			min,
			max,
			this._now,
		);
		return html`
			<div class="wait" part="wait">
				<div class="row">
					<span class="muted">Waiting ${formatElapsed(progress.elapsedSeconds)}</span>
					<span class="muted">
						${
							progress.overdue
								? `Taking longer than the usual ${formatDuration(min, max)}`
								: `${progress.remaining} remaining`
						}
					</span>
				</div>
				<div
					class="progress"
					role="progressbar"
					aria-valuemin="0"
					aria-valuemax="100"
					aria-valuenow=${Math.round(progress.fraction * 100)}
				>
					<span
						class=${progress.overdue ? 'overdue' : ''}
						style="width: ${progress.fraction * 100}%"
					></span>
				</div>
			</div>
		`;
	}

	private renderImportToggle() {
		return html`<button
			type="button"
			class="text-button"
			part="import-toggle"
			@click=${() => (this._importOpen = true)}
		>
			Track a transfer by transaction hash
		</button>`;
	}

	private renderImport(kit: CctpKit) {
		return html`
			<div class="panel import" part="import">
				<div class="row">
					<span class="label">Track a transfer</span>
					<button
						type="button"
						class="pager-btn"
						aria-label="Close"
						@click=${() => this.closeImport()}
					>
						${closeIcon}
					</button>
				</div>
				<p class="muted import-hint">
					Paste the transaction that sent the USDC or the one that claimed it, as a hash or as its
					link in a block explorer, from any chain. The transfer is added to your list.
				</p>
				<input
					class="field"
					type="text"
					autocomplete="off"
					spellcheck="false"
					placeholder="Transaction hash or link"
					aria-label="Transaction hash or link"
					.value=${this._importHash}
					@input=${(e: Event) => {
						this._importHash = (e.target as HTMLInputElement).value;
						this._importFound = null;
					}}
					@keydown=${(e: KeyboardEvent) => {
						if (e.key === 'Enter' && this._importHash.trim() && !this._busy) {
							void this.importTransfer(kit);
						}
					}}
				/>
				${this._importError ? html`<p class="error">${this._importError}</p>` : nothing}
				${
					this._importFound
						? html`<p class="import-found" part="import-found">
									This transfer is complete. It is also listed under History.
								</p>
								${this.renderHistoryRow(this._importFound, kit)}`
						: nothing
				}
				<internal-button
					variant="primary"
					?disabled=${this._busy || !this._importHash.trim()}
					@click=${() => this.importTransfer(kit)}
				>
					${this._busy ? 'Looking up…' : 'Track transfer'}
				</internal-button>
			</div>
		`;
	}

	/**
	 * A tooltip for `trigger`, shown on hover and on focus (a tap, on touch). It opens as a popover
	 * in the top layer, so the card's clipping and slide transitions cannot cut it off. A trigger
	 * that is not focusable itself (a label) passes `focusable`; one that is (a button) names the
	 * bubble with `aria-describedby="tip-<name>"`.
	 */
	private tip(name: string, trigger: unknown, text: unknown, focusable = false) {
		const id = `tip-${name}`;
		return html`<span
			class="tip"
			tabindex=${focusable ? '0' : nothing}
			aria-describedby=${focusable ? id : nothing}
			@mouseenter=${this.#showTip}
			@mouseleave=${this.#hideTip}
			@focusin=${this.#showTip}
			@focusout=${this.#hideTip}
			@keydown=${(e: KeyboardEvent) => {
				if (e.key === 'Escape') this.#closeTip(e.currentTarget as HTMLElement);
			}}
			>${trigger}<span id=${id} class="tip-bubble" role="tooltip" popover="manual"
				>${text}</span
			></span
		>`;
	}

	#showTip = (e: Event) => {
		const host = e.currentTarget as HTMLElement;
		const bubble = host.querySelector<HTMLElement>(':scope > .tip-bubble');
		if (!bubble || typeof bubble.showPopover !== 'function') return;
		if (!bubble.matches(':popover-open')) bubble.showPopover();
		const anchor = host.getBoundingClientRect();
		const box = bubble.getBoundingClientRect();
		const gap = 6;
		const top =
			anchor.top - box.height - gap >= 8 ? anchor.top - box.height - gap : anchor.bottom + gap;
		const left = Math.min(
			Math.max(8, anchor.left + anchor.width / 2 - box.width / 2),
			window.innerWidth - box.width - 8,
		);
		bubble.style.top = `${top}px`;
		bubble.style.left = `${left}px`;
		// Fixed in the top layer, it would stay put while the page moves under it.
		if (!this.#tipScroll) {
			this.#tipScroll = () => this.#closeTip(host);
			window.addEventListener('scroll', this.#tipScroll, { capture: true, once: true });
		}
	};

	#tipScroll: (() => void) | undefined;

	#hideTip = (e: Event) => {
		const host = e.currentTarget as HTMLElement;
		// Leaving with the mouse keeps a focused tip; losing focus keeps a hovered one.
		if (host.matches(e.type === 'focusout' ? ':hover' : ':focus-within')) return;
		this.#closeTip(host);
	};

	#closeTip(host: HTMLElement) {
		const bubble = host.querySelector<HTMLElement>(':scope > .tip-bubble');
		if (bubble?.matches(':popover-open')) bubble.hidePopover();
		if (this.#tipScroll) window.removeEventListener('scroll', this.#tipScroll, { capture: true });
		this.#tipScroll = undefined;
	}

	/** The recover page exists when the host has recovery addresses and the service recovery mode. */
	private showRecover(kit: CctpKit) {
		return (
			this._recoveryOn === true &&
			(kit.config.deposit?.recovery ?? 'none') !== 'none' &&
			kit.depositChains().length > 0
		);
	}

	/**
	 * Recover funds: the widget's own page when the service has recovery mode, otherwise a link to
	 * a page that has it (`deposit.recoverUrl`, the Sui bridge app by default) with the deposit's
	 * context. Nothing while the service has not answered, or with recovery addresses off.
	 */
	private renderRecoverToggle(kit: CctpKit) {
		if (this.showRecover(kit)) {
			return html`<button
				type="button"
				class="text-button"
				part="recover-toggle"
				@click=${() => (this._view = 'recover')}
			>
				Recover funds
			</button>`;
		}
		if (this._recoveryOn !== false || kit.depositChains().length === 0) return nothing;
		const { from, recipient } = this.depositInputsFor(kit);
		const href = kit.recoverLink({ from: from.key, recipient });
		if (!href) return nothing;
		const host = new URL(href).host;
		return this.tip(
			'recover-link',
			html`<a
				class="text-button recover-link"
				part="recover-link"
				href=${href}
				target="_blank"
				rel="noopener noreferrer"
				aria-describedby="tip-recover-link"
				>Recover funds${externalIcon}</a
			>`,
			html`Take back what was sent to a deposit address and not bridged, with its recovery wallet.
			Opens ${host}.`,
		);
	}

	/**
	 * The recover page: pick the network, connect the recovery wallet, say which Sui address the
	 * deposit was for, and take back what is there, one asset per transaction the wallet signs.
	 */
	private renderRecoverView(kit: CctpKit) {
		const chains = kit.depositChains();
		const from = chains.find((c) => c.key === this._recoverFrom) ?? chains[0]!;
		const account = kit.stores.$wallets.get()[from.ecosystem as 'evm' | 'solana'] ?? null;
		const saved = account ? kit.recoveryRecipients({ from: from.key, owner: account.address }) : [];
		const suiWallet = kit.stores.$wallets.get().sui?.address.toLowerCase();
		const recipient = (this._recoverSui.trim() || saved[0] || suiWallet || '').toLowerCase();
		let deposit: ReturnType<CctpKit['depositAddress']> | null = null;
		let problem: string | null = null;
		const hint =
			this._recoverHint && (!this._recoverHint.chain || this._recoverHint.chain === from.key)
				? this._recoverHint.recovery
				: null;
		const hintMismatch =
			!!account &&
			!!hint &&
			(hint.startsWith('0x')
				? hint.toLowerCase() !== account.address.toLowerCase()
				: hint !== account.address);
		if (!account) {
			problem = hint
				? `Connect the recovery wallet ${shorten(hint)} on ${from.name}`
				: `Connect the recovery wallet on ${from.name}`;
		} else if (!recipient) problem = 'Enter the Sui address the deposit address was made for';
		else {
			try {
				deposit = kit.depositAddress({ from: from.key, recipient, owner: account.address });
			} catch (error) {
				problem = describeError(error);
			}
		}
		const key = deposit ? `${from.key}:${recipient}:${deposit.owner}` : '';
		if (deposit && this._recoverAssets?.key !== key && !this._recoverLoading) {
			queueMicrotask(() => this.#loadRecoverAssets(kit, from.key, recipient, deposit!.owner, key));
		}
		const answer = this._recoverAssets?.key === key ? this._recoverAssets.answer : null;
		const suggestions = [...new Set([...saved, ...(suiWallet ? [suiWallet] : [])])].filter(
			(s) => s !== recipient,
		);

		return html`
			<div class="header">
				<button
					type="button"
					class="back"
					part="back"
					aria-label="Back to bridge"
					@click=${() => (this._view = 'bridge')}
				>
					${backIcon}
				</button>
				<h2 class="title">Recover funds</h2>
				<span class="header-spacer"></span>
			</div>
			<p class="muted recover-intro">
				Take back what was sent to a deposit address and not bridged. Only its recovery wallet can.
			</p>
			<div class="panels">
				<div class="panel" part="recover-network">
					<div class="row">
						<span class="label">Network</span>
						<internal-chain-select
							.options=${chains}
							.value=${from.key}
							@chain-change=${(e: CustomEvent<{ key: ChainKey }>) => {
								this._recoverFrom = e.detail.key;
								this._recoverDone = null;
								this._recoverError = null;
							}}
						></internal-chain-select>
					</div>
					<div class="row">
						<span class="muted">Recovery wallet</span>
						${this.renderWallet(kit, from, account)}
					</div>
				</div>
				<div class="panel" part="recover-sui">
					<div class="row"><span class="label">Deposit made for Sui address</span></div>
					<input
						class="field"
						type="text"
						placeholder=${recipient || '0x… (64 hex)'}
						.value=${this._recoverSui}
						@input=${(e: Event) => (this._recoverSui = (e.target as HTMLInputElement).value)}
					/>
					${
						suggestions.length
							? html`<div class="recover-suggestions">
									<span class="muted">Saved here:</span>
									${suggestions.map(
										(s) =>
											html`<button
												type="button"
												class="text-button"
												title=${s}
												@click=${() => (this._recoverSui = s)}
											>
												${shorten(s)}
											</button>`,
									)}
								</div>`
							: nothing
					}
				</div>
			</div>
			${problem ? html`<p class="notice" part="notice">${problem}</p>` : nothing}
			${
				hintMismatch
					? html`<p class="notice" part="notice">
							This wallet is not ${shorten(hint!)}, the recovery address the link named.
						</p>`
					: nothing
			}
			${deposit ? this.renderRecoverAssets(kit, from, recipient, deposit.address, answer) : nothing}
			${
				this._recoverDone
					? html`<div class="deposit-success" part="recover-success" role="status">
							${checkIcon}
							<div class="deposit-success-body">
								<strong>${this._recoverDone.label} is back in the recovery wallet</strong>
								${this.renderTxLink(from, this._recoverDone.tx)}
							</div>
						</div>`
					: nothing
			}
			${this._recoverError ? html`<p class="error" role="alert">${this._recoverError}</p>` : nothing}
		`;
	}

	async #loadRecoverAssets(
		kit: CctpKit,
		from: ChainKey,
		recipient: string,
		owner: string | null,
		key: string,
	) {
		if (this._recoverLoading) return;
		this._recoverLoading = true;
		try {
			const answer = await kit.depositAssets({ from, recipient, owner });
			this._recoverAssets = { key, answer };
		} finally {
			this._recoverLoading = false;
		}
	}

	private renderRecoverAssets(
		kit: CctpKit,
		from: ChainDefinition,
		recipient: string,
		address: string,
		answer: DepositAssetsAnswer | null,
	) {
		const head = html`<div class="row">
			<span class="label">Deposit address</span>
			<span class="pill" title=${address}>${shorten(address)}</span>
		</div>`;
		if (!answer)
			return html`<div class="recover-assets">
				${head}
				<p class="muted">Looking…</p>
			</div>`;
		if (answer.status !== 'ok') {
			return html`<div class="recover-assets">
				${head}
				<p class="error">
					${answer.status === 'recovery_off' ? 'Recovery is not available here.' : answer.reason}
				</p>
			</div>`;
		}
		const [here, ...elsewhere] = answer.chains;
		type Row = { id: string; label: string; asset: RecoveryAsset; note?: string };
		const rows: Row[] = [];
		if (here && BigInt(here.native.amount) > 0n) {
			rows.push({
				id: 'native',
				label: `${formatUnits(BigInt(here.native.amount), here.native.decimals)} ${here.native.symbol}`,
				asset: { kind: 'native', amount: BigInt(here.native.amount) },
			});
		}
		for (const t of here?.tokens ?? []) {
			rows.push({
				id: t.address,
				label: `${formatUnits(BigInt(t.amount), t.decimals)} ${t.symbol ?? shorten(t.address)}`,
				asset: {
					kind: 'token',
					address: t.address,
					amount: BigInt(t.amount),
					decimals: t.decimals,
					account: t.account,
					program: t.program,
				},
				note: t.bridgeable ? 'Will be bridged to Sui unless you take it back' : undefined,
			});
		}
		const refresh = () => {
			this._recoverAssets = null;
		};
		return html`<div class="recover-assets" part="recover-assets">
			${head} ${here?.error ? html`<p class="error">${here.error}</p>` : nothing}
			${
				rows.length
					? html`<ul class="recover-list">
							${rows.map(
								(row) =>
									html`<li>
										<span class="recover-amount">
											${row.label}
											${row.note ? html`<span class="muted hint">${row.note}</span>` : nothing}
										</span>
										<internal-button
											variant="secondary"
											small
											?disabled=${this._recoverBusy !== null}
											@click=${() => this.#recover(kit, from, recipient, row)}
										>
											${this._recoverBusy === row.id ? 'Recovering…' : 'Recover'}
										</internal-button>
									</li>`,
							)}
						</ul>`
					: html`<p class="muted">Nothing to recover on ${from.name}.</p>`
			}
			${
				elsewhere.length
					? html`<p class="muted hint">
							The same address also holds
							${elsewhere
								.map(
									(c) =>
										`${[
											...(BigInt(c.native.amount) > 0n
												? [
														`${formatUnits(BigInt(c.native.amount), c.native.decimals)} ${c.native.symbol}`,
													]
												: []),
											...c.tokens.map(
												(t) =>
													`${formatUnits(BigInt(t.amount), t.decimals)} ${t.symbol ?? 'tokens'}`,
											),
										].join(
											', ',
										)} on ${c.name}${c.deployed ? '' : ' (no deposit contracts there yet)'}`,
								)
								.join('; ')}.
						</p>`
					: nothing
			}
			<button type="button" class="text-button" @click=${refresh}>Check again</button>
		</div>`;
	}

	async #recover(
		kit: CctpKit,
		from: ChainDefinition,
		recipient: string,
		row: { id: string; label: string; asset: RecoveryAsset },
	) {
		this._recoverBusy = row.id;
		this._recoverError = null;
		this._recoverDone = null;
		try {
			const tx = await kit.recoverDepositAsset({ from: from.key, recipient, asset: row.asset });
			this._recoverDone = { label: row.label, tx };
			this._recoverAssets = null; // read again: it should be gone
		} catch (error) {
			this._recoverError = describeError(error);
		} finally {
			this._recoverBusy = null;
		}
	}

	private renderHistoryToggle(kit: CctpKit) {
		const count = kit.stores.$history.get().length;
		return html`<button
			type="button"
			class="text-button"
			part="history-toggle"
			@click=${() => (this._view = 'history')}
		>
			${count ? `History (${count})` : 'History'}
		</button>`;
	}

	private renderHistoryView(kit: CctpKit) {
		const records = [...kit.stores.$history.get()].sort((a, b) => b.createdAt - a.createdAt);
		const wallets = kit.stores.$wallets.get();
		const connected = !!(wallets.sui || wallets.evm || wallets.solana);
		return html`
			<div class="header">
				<button
					type="button"
					class="back"
					part="back"
					aria-label="Back to bridge"
					@click=${() => (this._view = 'bridge')}
				>
					${backIcon}
				</button>
				<h2 class="title">History</h2>
				<span class="header-spacer"></span>
			</div>
			${
				records.length
					? html`<div class="history" part="history">
							${records.map((t) => this.renderHistoryRow(t, kit))}
						</div>`
					: html`<p class="muted history-empty">
							${
								connected
									? 'No transfers for the connected wallet yet.'
									: 'Connect a wallet to see its transfers.'
							}
						</p>`
			}
		`;
	}

	private renderHistoryRow(transfer: TransferRecord, kit: CctpKit) {
		const from = kit.chains.find((c) => c.key === transfer.from);
		const to = kit.chains.find((c) => c.key === transfer.to);
		const running = kit.isRunning(transfer.id);
		const actionable =
			!running &&
			(transfer.status === 'failed' ||
				transfer.status === 'readyToMint' ||
				(!transfer.sourceTxHash && transfer.status !== 'complete'));
		const label =
			transfer.status === 'complete'
				? 'Complete'
				: transfer.status === 'failed'
					? 'Failed'
					: transfer.status === 'readyToMint'
						? 'Ready to claim'
						: running
							? 'In progress'
							: 'Interrupted';
		return html`
			<div class="history-row">
				<div class="history-main">
					<span
						>${formatUsdc(transfer.amount)} USDC · ${from?.name ?? transfer.from} →
						${to?.name ?? transfer.to}</span
					>
					<span class="muted">
						${new Date(transfer.createdAt).toLocaleString()} · ${label}
						${
							transfer.sourceTxHash && from
								? html` ·
										<a
											class="link"
											target="_blank"
											rel="noreferrer"
											href=${txUrl(from, transfer.sourceTxHash)}
											>burn</a
										>`
								: nothing
						}
						${
							transfer.destinationTxHash && to
								? html` ·
										<a
											class="link"
											target="_blank"
											rel="noreferrer"
											href=${txUrl(to, transfer.destinationTxHash)}
											>mint</a
										>`
								: nothing
						}
					</span>
				</div>
				<div class="actions">
					${
						actionable
							? html`<internal-button
									variant="secondary"
									small
									?disabled=${this._busy}
									@click=${() => this.resume(kit, transfer.id)}
								>
									${transfer.status === 'readyToMint' ? 'Claim' : 'Retry'}
								</internal-button>`
							: nothing
					}
					${neverBurned(transfer) && !running ? this.renderRemove(kit, transfer) : nothing}
				</div>
			</div>
		`;
	}

	private closeImport() {
		this._importOpen = false;
		this._importHash = '';
		this._importError = null;
		this._importFound = null;
	}

	private async importTransfer(kit: CctpKit) {
		this._busy = true;
		this._importError = null;
		this._importFound = null;
		try {
			const found = await kit.importTransfer({ txHash: this._importHash });
			if (found.status === 'complete') {
				// A transfer still on its way gets a card, which is the answer. A finished one gets
				// none, and closing the tracker on it looked as if nothing had happened.
				this._importFound = found;
				this._importHash = '';
			} else {
				this.closeImport();
			}
		} catch (error) {
			this._importError = describeError(error);
		} finally {
			this._busy = false;
		}
	}

	/** Open the source chain's wallet picker, then save the wallet connected when it closes. */
	private async pickRecoveryWallet(
		kit: CctpKit,
		from: ChainDefinition,
		save: (value: string | null) => void,
	) {
		const ecosystem = from.ecosystem as 'evm' | 'solana';
		const chosen = this._depositFrom;
		this._recoveryError = null;
		try {
			await kit.connect(ecosystem);
		} catch (error) {
			this._recoveryError = describeError(error);
			return;
		}
		// Another chain was chosen while the picker was open. (The save is for the Sui address the
		// form was for, so a recipient changed meanwhile is not a problem.)
		if (this._depositFrom !== chosen) return;
		const account = kit.stores.$wallets.get()[ecosystem];
		if (account) save(account.address);
	}

	private async connect(kit: CctpKit, chain: ChainDefinition) {
		if (chain.ecosystem === 'sui') return;
		this._formError = null;
		try {
			await kit.connect(chain.ecosystem);
		} catch (error) {
			this._formError = describeError(error);
		}
	}

	/** Offered only for a transfer that never burned: there is nothing to lose track of. */
	private renderRemove(kit: CctpKit, transfer: TransferRecord) {
		return html`<internal-button
			variant="ghost"
			small
			?disabled=${this._busy}
			@click=${() => kit.removeUnburned(transfer.id)}
		>
			Remove
		</internal-button>`;
	}

	private async submit() {
		const kit = this.instance;
		if (!kit || this._busy) return;
		this._formError = null;
		// Check the amount against what the wallet holds now, not what it held when the form
		// was filled in. Not from Sui: a Sui wallet that signs in a window it opens itself can
		// only open it while the click is still being handled, so nothing may be awaited first.
		if (kit.stores.$sourceChain.get().ecosystem !== 'sui') {
			this._busy = true;
			try {
				await Promise.race([kit.refreshBalance(), sleep(BALANCE_CHECK_LIMIT_MS)]);
			} finally {
				this._busy = false;
			}
			const problem = kit.validate();
			if (problem) {
				this._formError = problem;
				return;
			}
		}
		await this.runWithBusy(kit, () => kit.transfer(), { clearAmountOnBurn: true });
	}

	/**
	 * Hold the form busy only while the user is signing / the burn is confirming; once the burn
	 * has a hash the transfer card takes over and the form is free for another transfer.
	 */
	private async runWithBusy(
		kit: CctpKit,
		start: () => Promise<TransferRecord>,
		options: { clearAmountOnBurn?: boolean; id?: string } = {},
	) {
		this._busy = true;
		let released = false;
		let unsubscribe: (() => void) | undefined;
		const release = (burned: boolean) => {
			if (released) return;
			released = true;
			unsubscribe?.();
			this._busy = false;
			if (burned && options.clearAmountOnBurn) kit.setAmount('');
		};
		// The transfer this run is about: the one named, or the one `start` creates. Not whichever
		// transfer was active before, which is what is left when `start` creates nothing.
		const known = new Set(kit.stores.$transfers.get().map((t) => t.id));
		let id: string | undefined = options.id;
		try {
			const run = start();
			id ??= kit.stores.$transfers.get().find((t) => !known.has(t.id))?.id;
			if (id) {
				unsubscribe = kit.stores.$transfers.subscribe((list) => {
					const t = list.find((r) => r.id === id);
					if (!t) return;
					const pastBurn =
						!!t.sourceTxHash &&
						t.status !== 'pending' &&
						t.status !== 'approving' &&
						t.status !== 'burning';
					if (pastBurn || t.status === 'complete') release(true);
				});
				// The store calls back once straight away, before there was anything to unsubscribe.
				if (released) unsubscribe();
			}
			await run;
			release(false);
		} catch (error) {
			// A failed transfer says why on its own card. The form reports only what never
			// became a transfer.
			if (!id) this._formError = describeError(error);
			release(false);
		}
	}

	private async resume(kit: CctpKit, id: string) {
		if (this._busy) return;
		this._formError = null;
		const transfer = kit.stores.$transfers.get().find((t) => t.id === id);
		const start =
			transfer?.message && transfer.attestation ? () => kit.claim(id) : () => kit.resume(id);
		await this.runWithBusy(kit, start, { id });
	}
}

/** How long Bridge waits for a fresh balance before going ahead with the one it has. */
const BALANCE_CHECK_LIMIT_MS = 5_000;

/** No burn was sent for this transfer, so no funds depend on its record. */
function neverBurned(transfer: TransferRecord): boolean {
	return (
		!transfer.sourceTxHash &&
		!transfer.sourceBatchId &&
		!transfer.droppedSourceTxHash &&
		transfer.status !== 'complete' &&
		!transfer.attestation
	);
}

const backIcon = html`<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
	<path
		d="M10 3L5 8l5 5"
		stroke="currentColor"
		stroke-width="1.75"
		stroke-linecap="round"
		stroke-linejoin="round"
	/>
</svg>`;

const nextIcon = html`<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
	<path
		d="M6 3l5 5-5 5"
		stroke="currentColor"
		stroke-width="1.75"
		stroke-linecap="round"
		stroke-linejoin="round"
	/>
</svg>`;

const closeIcon = html`<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
	<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
</svg>`;

const flipIcon = html`<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
	<path
		d="M5 2.5v11M5 13.5l-2.5-2.5M5 13.5l2.5-2.5M11 13.5v-11M11 2.5L8.5 5M11 2.5L13.5 5"
		stroke="currentColor"
		stroke-width="1.6"
		stroke-linecap="round"
		stroke-linejoin="round"
	/>
</svg>`;

const downIcon = html`<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
	<path
		d="M8 2.5v11M8 13.5l-3.5-3.5M8 13.5l3.5-3.5"
		stroke="currentColor"
		stroke-width="1.6"
		stroke-linecap="round"
		stroke-linejoin="round"
	/>
</svg>`;

function estimateRange(chain: ChainDefinition, speed: 'fast' | 'standard'): [number, number] {
	const range = (speed === 'fast' && chain.finality.fast) || chain.finality.standard;
	return [range[0], range[1]];
}

/** How long a deposit that just landed keeps the success panel before the view goes back to waiting. */
const DEPOSIT_SUCCESS_MS = 8_000;

/** "8 s", "1 min 5 s": how long a deposit took, to the second. */
function formatTook(ms: number): string {
	const s = Math.max(1, Math.round(ms / 1000));
	return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
}

const checkIcon = html`<svg class="check" viewBox="0 0 24 24" fill="none" aria-hidden="true">
	<circle class="check-ring" cx="12" cy="12" r="11"></circle>
	<path class="check-tick" d="M7 12.5l3.2 3.2L17 9"></path>
</svg>`;

/** Why the service could not process a deposit, in words: its reasons are codes. */
function depositProblem(from: ChainDefinition, reason: string | undefined): string {
	switch (reason) {
		case 'low_gas':
			return `its ${from.name} wallet is low on gas`;
		case 'gas_too_high':
			return `gas on ${from.name} costs too much`;
		case undefined:
			return 'it is unavailable';
		default:
			// Other codes say nothing to a user; messages (a network failure, say) do.
			return /^[a-z_]+$/.test(reason) ? 'it is unavailable' : reason.replace(/\.$/, '');
	}
}

const externalIcon = html`<svg class="external" viewBox="0 0 16 16" fill="none" aria-hidden="true">
	<path
		d="M6 3.5H3.5v9h9V10M9 3h4v4M13 3 7.5 8.5"
		stroke="currentColor"
		stroke-width="1.5"
		stroke-linecap="round"
		stroke-linejoin="round"
	/>
</svg>`;

const smallCheckIcon = html`<svg
	class="small-check"
	viewBox="0 0 16 16"
	fill="none"
	aria-hidden="true"
>
	<path d="M3.5 8.5l2.8 2.8L12.5 5"></path>
</svg>`;

/** Minimums read better in cents, and rounding up keeps them minimums. */
function roundUpToCent(amount: bigint): bigint {
	return ((amount + 9_999n) / 10_000n) * 10_000n;
}

function shorten(address: string): string {
	return address.length > 13 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

function txUrl(chain: ChainDefinition, hash: string): string {
	switch (chain.ecosystem) {
		case 'sui':
			return `${chain.explorerUrl}/tx/${hash}`;
		case 'solana':
			return chain.explorerUrl.includes('?')
				? `https://explorer.solana.com/tx/${hash}?cluster=devnet`
				: `${chain.explorerUrl}/tx/${hash}`;
		case 'evm':
			return `${chain.explorerUrl}/tx/${hash}`;
	}
}

/** Best guess of which step a failed transfer was on, from what it persisted. */
function failedIndex(transfer: TransferRecord): number {
	if (transfer.attestation) return 2;
	if (transfer.sourceTxHash) return 1;
	return 0;
}

declare global {
	interface HTMLElementTagNameMap {
		'mysten-cctp-bridge': CctpBridge;
	}
}
