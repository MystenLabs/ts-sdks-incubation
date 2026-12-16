# @mysten-incubation/cctp-kit

Embeddable USDC bridge for Sui dapps, built on Circle CCTP v2. Framework-agnostic core (Lit +
nanostores) with React bindings under `@mysten-incubation/cctp-kit/react`. Pairs with
[dapp-kit 2.0](https://sdk.mystenlabs.com/dapp-kit) for the Sui side.

## Installation

```sh
npm i @mysten-incubation/cctp-kit @mysten/dapp-kit-core @mysten/sui @wagmi/core   # React apps: @mysten/dapp-kit-react instead of -core
# the ready-made EVM + Solana wallet layer (skip it if you pass your own adapters):
npm i @reown/appkit @reown/appkit-adapter-wagmi @reown/appkit-adapter-solana
```

## Usage (vanilla / any framework)

```ts
import { createDAppKit } from '@mysten/dapp-kit-core';
import { createCctpKit } from '@mysten-incubation/cctp-kit';
import { appKitWallets } from '@mysten-incubation/cctp-kit/appkit';
import '@mysten-incubation/cctp-kit/web'; // registers <mysten-cctp-bridge>

const kit = createCctpKit({
	dAppKit,
	direction: 'both',
	wallets: { layer: appKitWallets({ projectId }) },
});

const el = document.querySelector('mysten-cctp-bridge')!;
el.instance = kit;
```

### React

```tsx
import {
	createCctpKit,
	CctpKitProvider,
	useActiveCctpTransfer,
} from '@mysten-incubation/cctp-kit/react';
import { appKitWallets } from '@mysten-incubation/cctp-kit/appkit';
import { CctpBridge } from '@mysten-incubation/cctp-kit/react/ui';

const kit = createCctpKit({ dAppKit, wallets: { layer: appKitWallets({ projectId }) } });

export function App() {
	return (
		<CctpKitProvider kit={kit}>
			<CctpBridge />
		</CctpKitProvider>
	);
}
```

Every hook accepts an optional `{ kit }` to bypass context, mirroring dapp-kit's hooks. Import
`<CctpBridge />` from the `/react/ui` entry so the `/react` entry stays SSR-safe.

### Configuration

| Option                   | Description                                                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dAppKit`                | The host's dapp-kit 2.0 instance (required).                                                                                                                                                        |
| `network`                | `'mainnet'` or `'testnet'`; inferred from dapp-kit's current network.                                                                                                                               |
| `direction`              | `'both'`, `'inflow'` (all routes end on Sui) or `'outflow'`.                                                                                                                                        |
| `chains`                 | `{ allow, deny, from: { allow, deny }, to: { allow, deny } }` by chain key.                                                                                                                         |
| `transferSpeed`          | `{ default, allow }` with `'fast'` and/or `'standard'`.                                                                                                                                             |
| `rpc`                    | `{ urls: { base: ['https://a', 'https://b'] }, mode }`, where `mode` is `'prepend'` or `'replace'`.                                                                                                 |
| `icons`                  | Override chain icons by key (URL / data URI), or `null` for a text monogram. Defaults load from `icons.llamao.fi`; allow it in `img-src` or override.                                               |
| `wallets.evm`            | Inject an EVM adapter, e.g. `createEvmWalletFromWagmiConfig(config)`.                                                                                                                               |
| `wallets.solana`         | Inject a Solana adapter.                                                                                                                                                                            |
| `wallets.layer`          | Supplies the EVM and Solana wallets you do not inject. `appKitWallets({ projectId, metadata, themeMode })` from `/appkit` is the ready-made one, built on Reown AppKit.                             |
| `sui.executeTransaction` | Signs and executes the kit's Sui burns and claims in place of dapp-kit's wallet. See [Executing Sui transactions yourself](#executing-sui-transactions-yourself).                                   |
| `claim`                  | `'auto'` (default) claims as soon as Circle attests; `'manual'` stops at `readyToMint` until `kit.claim(id)`.                                                                                       |
| `sponsor`                | `{ baseUrl, fetch? }`: a service that claims transfers into Sui and pays the gas. Off unless `baseUrl` is set, and with `claim: 'manual'`. See [Sponsored claims on Sui](#sponsored-claims-on-sui). |
| `deposit`                | `{ baseUrl?, recovery?, defaultOpen?, only?, recoverUrl?, fetch? }`: deposit addresses. Off unless `baseUrl` (or `sponsor.baseUrl`) is set. See [Deposit addresses](#deposit-addresses).            |
| `recipient.editable`     | `false` removes the user's choice of recipient. See [Form behaviour](#form-behaviour).                                                                                                              |
| `storage` / `storageKey` | Where in-flight transfers are persisted (`localStorage` by default).                                                                                                                                |
| `onEvent`                | Transfer and wallet lifecycle events.                                                                                                                                                               |
| `ui.title`               | The widget's heading, `'Bridge USDC'` by default; `false` renders none (the speed toggle keeps its place).                                                                                          |

### Sponsored claims on Sui

```ts
const kit = createCctpKit({
	dAppKit,
	sponsor: { baseUrl: 'https://your-claimer.vercel.app' },
});
```

With `sponsor` set, a transfer into Sui goes to that service as soon as it is attested. The service
claims it with its own key and pays the gas. Circle always mints to the recipient in the attested
message, so the USDC never passes through the service. While it works, the card says "Claiming on
Sui for you…" and shows no **Claim** button, and the quote says "Claimed on Sui for you". The kit
calls `${baseUrl}/api/claim`, `/api/health` and `/api/denylist`.

- It is off unless `baseUrl` is given. With no `baseUrl`, the kit never calls the service.
- One deployment serves one Sui network. Pass the one for the kit's network.
- Only Sui destinations use it. Transfers to EVM chains and Solana are claimed as before.
- The service refuses some source chains, and lists them at `/api/denylist`. A transfer from one of
  those is claimed with a wallet as usual, with no request to the service.
- The service refuses a transfer of less than 0.1 USDC after fees (`MIN_SPONSORED_AMOUNT`), and does
  not publish that minimum, so the kit holds a copy. A transfer under it is claimed with a wallet as
  usual, with no request to the service. The form goes by the worst case, the amount less `maxFee`,
  and a transfer goes by what its attested message mints.
- The service has no watcher: it only claims what the page sends it. The page has to be open after
  the attestation for the claim to be sent. If it was closed, the claim is sent the next time the
  page loads, for any transfer that is attested and not yet claimed.
- The kit does not take the service's word for it. A transfer is complete only once the chain shows
  the message as claimed.
- When the service cannot claim, or is not available, the user's wallet is asked as before. A
  transfer picked up on page load waits at **Claim** instead, since nobody asked for the wallet. A
  press on **Claim** always goes straight to the wallet.
- `warnings()` drops what it says about needing SUI only while the service serves the form's route
  and amount. Between a keystroke and its quote the kit assumes a fee of 20 bps, above any Circle
  charges into Sui, so the warnings do not come and go as someone types. With no amount entered they
  follow the route alone.
- The card says "Claiming on Sui for you…" only while the service serves the transfer as far as is
  known. Until its status has been read, a transfer picked up on page load shows its usual step, and
  still no **Claim** button.

When a transfer waits at **Claim** because of the service, the card says so, and
`TransferRecord.sponsorClaim` says why:

- `unavailable`: the service could not claim it now. Its status said no or could not be read, the
  retries ran out, it was blocked, it failed, or the answer was not one the service gives (a 403 or
  404 from the platform during a deploy, say). The card says to claim from a Sui wallet that holds
  SUI, or to wait. While the page is visible the transfer is sent to the service again, at most
  every 5 minutes and once each time, on the 15 second pass that looks for finished claims. A reload
  sends it at once. These attempts never open a wallet and never end at `failed`, and a transfer
  that is running, here or in another tab, is left alone.
- `refused`: the service itself said it will not claim this message: a 422 `ineligible`, a 400 for a
  body it rejected, or the recipient on USDC's deny list. Nothing else counts, because this is
  final: the card says to claim from a wallet, and the transfer is not sent to the service again, on
  a reload either. A claim that failed on chain (`failedDigest`) is `unavailable`, since it can go
  through once the epoch changes.

A transfer under the minimum or from a denied source never reaches the service, so it gets neither.

The service sits behind a rate limit of 30 requests a minute per IP, whose 429 lasts about a minute
and which a browser sees as a failed request. So the kit retries what is worth retrying after about
3, 20 and 60 seconds, each lengthened by up to a quarter at random (never shortened, so the last
retry lands past the minute). It gives an attempt 20 seconds, and starts none once 120 seconds have
passed since the first. A `Retry-After` the page can read replaces the wait, and one over 90 seconds
ends the retries.

With `sui.executeTransaction`, the service goes first and the executor takes the wallet's place: it
is called once when the service gives up, and at once on a press on **Claim**. The quote then says
"Mint on Sui", and the card has nothing to say about wallets, since a press needs nothing from the
user. A transfer that waits at **Claim** is still sent to the service again.

With `claim: 'manual'` the host decides when claims happen, so the kit never sends a claim to the
service by itself, and does not read its status. `warnings()`, the quote and the card are as if no
`sponsor` were set. `kit.claim(id)` goes to the wallet, or the executor, as it always does.

### Deposit addresses

With `deposit` set, the widget gets a second tab, "Send to an address". The user picks a source
chain and a Sui recipient, and gets an address (with a QR code) on that chain. USDC sent there from
any wallet or exchange arrives on Sui. Nothing has to be connected on the source chain.

The recipient is the connected Sui wallet. With none connected, the receive panel offers "Connect
wallet", which opens dapp-kit's wallet window (`mysten-dapp-kit-connect-modal`, added to the page
for the moment it is open), and "Enter an address instead" for a typed one.

- **The widget derives the address itself** from the Sui recipient and, if there is one, a recovery
  address, the same way the contracts do (`deriveDepositAddress`). It asks no one, so a compromised
  service cannot hand out an address of its own.
- **It watches the address.** When the balance reaches the minimum (the keeper fee plus enough that
  0.1 USDC lands on Sui), it asks the claimer's `POST /api/deposit/process` to burn it through CCTP
  V2 Fast. The service answers with the address it derived; if that is not the widget's, the widget
  stops and tells the user not to send there.
- **The burn is then an ordinary transfer**: the widget tracks it, Circle attests it, and the
  sponsor claims it on Sui, with the usual card and wallet fallback.

`only: true` makes the widget a deposit widget: no wallet form and no tab to switch to it, and no
EVM or Solana wallet to configure (a Sui wallet is optional, since the recipient can be typed).
`createCctpKit` throws when no source chain has deposit contracts for the kit's network and chain
filter, mainnet today, rather than show an empty card. `defaultOpen: true` keeps both tabs and only
starts on this one.

`recovery` decides whose address goes with the deposit:

| `recovery`       | What the user sees                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `none` (default) | A Sui-only address. Nobody can take back what is sent there, so anything that cannot be bridged stays there |
| `optional`       | A field for a recovery address on the source chain, pasted or picked in the wallet picker                   |
| `required`       | The same field, and no address until it is filled in                                                        |

An optional recovery address stays closed behind a "Recovery address (optional)" link. Once the user
saves one, it's kept for that Sui address and source ecosystem (one for every EVM chain, one for
Solana) in the kit's `storage`, and the form gives way to one line with Change. Change can replace
it, or remove it to go back to a Sui-only address. The deposit address only ever uses the saved one.
Hosts can read and write it with `kit.savedRecovery()` and `kit.saveRecovery()`.

Only the recovery address can take back, on the source chain, what was not bridged yet: the wrong
token, or less than the minimum. "Recover funds", under the form, is where users do that, in one of
two ways:

- **The widget's own Recover page**, when the claimer has recovery mode (an `ALCHEMY_API_KEY` there,
  to list what a deposit address holds). The user picks the network, connects the recovery wallet,
  and signs one recovery per asset. `ui.initialView: 'recover'` opens on it, and
  `ui.recover: { chain?, recipient?, recovery? }` fills it in.
- **A link to a page that has it**, when the claimer has none: `deposit.recoverUrl`, the Sui bridge
  app's `https://bridge.sui.io/usdc/recover` by default, opened with the deposit in the query
  (`network`, `chain`, `recipient`, and `recovery` when one is saved). A page built with this kit
  passes that query to `ui.recover`. `recoverUrl: false` shows no link.

Hovering or focusing (tapping, on touch) "Recovery address (optional)", "Recoverable" and
"Non-recoverable" explains what each means. The receive panel also shows the recipient's USDC on Sui
(`kit.suiUsdcBalance()`), and what a deposit added once it lands.

Deposit contracts are on testnet only (Base Sepolia and Solana devnet, in `DEPOSIT_CONTRACTS`), so
the tab shows only there. `examples/cctp-kit-deposit` runs the whole flow against a local claimer.

### Theming

The widget reads the same shadcn-style custom properties as dapp-kit (`--background`,
`--foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--border`, `--accent`,
`--muted`, `--muted-foreground`, `--popover`, `--destructive`, `--positive`, `--warning`, `--ring`,
`--input`, `--radius`, `--font-sans`). Set them on `:root` or on `mysten-cctp-bridge`; a host that
has themed dapp-kit gets the widget themed for free. Three optional extras cover button typography
for brands with a distinct button face: `--font-button`, `--button-text-transform` and
`--button-letter-spacing`. See `examples/react/src/themes.ts` for complete presets (light, dark, a
deposit-only plugin, DeepBook, Sui, sunset).

### Form behaviour

Sui is always on one side of the form and is fixed to the network of the host's dapp-kit instance
(the host decides mainnet vs testnet; the widget never shows a Sui network picker). The other side
is a chain dropdown limited to the configured routes. In `both` mode the round button between the
panels swaps which side Sui is on.

Transfers go to the connected destination wallet unless a recipient is set: by the user, through
"Send to a different address", or by the host with `kit.setRecipient(address)`. Changing the route
clears it. With `recipient: { editable: false }` the user cannot set one: the widget shows no toggle
and no address field, and a recipient the host sets is shown read-only and survives route changes.
Pick a `direction` whose destination it belongs to: an address that does not fit the destination
chain blocks the form rather than being sent to.

```ts
const kit = createCctpKit({ dAppKit, direction: 'inflow', recipient: { editable: false } });
kit.setRecipient(accountAddress); // every transfer mints to this Sui address
```

### Tracking transfers started elsewhere

`kit.importTransfer({ txHash, sourceChain? })` looks up a burn by its source transaction hash
(Circle's attestation API first, then the chain itself for EVM burns Circle has not decoded yet),
persists it and drives it up to **Claim**. Sui digests and Solana signatures are recognised by
shape; EVM hashes need `sourceChain`. The widget exposes this as "Track a transfer by transaction
hash" under the pending list, so a dismissed card or a transfer made on another device can be
recovered.

### Time estimates

The in-flight card's "Waiting" clock counts from the burn's confirmation time on the source chain
(`burnedAt`, read from the block / checkpoint, also for transfers tracked by hash and backfilled for
older records). The quote's "attestation wait" comes from Circle's published finality table per
source chain (`FINALITY_BY_CHAIN`): seconds on fast-finality chains, 15 to 19 minutes on Ethereum
and most L2s, and up to 32 hours on Linea for standard transfers. Fast transfers wait a few
confirmations instead. The destination mint is a separate transaction the user signs, unless a
`sponsor` claims it.

### Persistence and resume

Every transfer is a record in `storage` (browser `localStorage` by default, keyed per network; pass
`storage: null` to disable) and is updated after each step, including the source transaction hash
the moment the wallet returns it. On creation the kit resumes any record that was interrupted: it
keeps polling for the attestation and stops at **Claim**, because the destination mint needs the
user's wallet. With a `sponsor`, the service is asked first, unless it has refused the transfer. The
card shows a Resume button for anything nothing is driving. A transfer started elsewhere can be
brought in with "Track a transfer by transaction hash".

A transfer into Sui can be finished by someone else: the sponsor, another tab or another device. So
that the card does not go on offering a claim that can only fail, the kit reads the nonce of every
attested, unclaimed transfer into Sui every 15 seconds while the page is visible, and at once when
the page becomes visible again or the window gains focus. A used nonce completes the transfer and
emits `transfer:complete`. This needs no sponsor.

What the widget lists follows the connected wallets:

- A transfer that is still in progress is always listed, whichever wallet is connected. Its record
  is the only way back to a burn that is waiting to be claimed, and anyone may submit the claim: the
  USDC goes to the recorded recipient either way.
- A completed transfer is listed only while a connected wallet (Sui, EVM or Solana) is its sender or
  its recipient. Records are never deleted; they reappear when that wallet connects again.
- A transfer looked up by hash stays listed until the page reloads.

`stores.$history` is that list; `stores.$transfers` is everything in storage.

### Executing Sui transactions yourself

`sui.executeTransaction` replaces dapp-kit's `signAndExecuteTransaction` for the kit's Sui burns and
claims, e.g. to use the app's own fullnode and gas budget, or another signer for claims.

```ts
const kit = createCctpKit({
	dAppKit,
	claim: 'manual',
	sui: {
		executeTransaction: ({ kind, transaction }) => {
			if (kind === 'claim') transaction.setSender(relayer.toSuiAddress());
			return client.signAndExecuteTransaction({ transaction, signer: relayer });
		},
	},
});
```

- A burn spends the connected wallet's USDC. Anyone may submit a claim whose destination caller is
  zero and the USDC still goes to the recorded recipient, so with an executor a claim needs no
  connected wallet.
- Resolve with the transaction result as the SDK returns it, from `signAndExecuteTransaction`,
  `core.executeTransaction` or a transaction executor. A `FailedTransaction` result fails the burn
  or claim. An executor that only gets a digest back can return
  `client.core.waitForTransaction({ digest })`.
- A claim made with no wallet connected has no sender: set the account that pays for it.

`claim: 'manual'` stops transfers at `readyToMint` until `kit.claim(id)`, which rejects a transfer
Circle has not attested and never burns.

### Adding the CCTP calls to your own transactions

`suiDepositForBurn` and `suiReceiveMessage` return transaction thunks for `tx.add()`.
`suiDepositForBurn` burns the coin it is given, which can come from an earlier call in the same
transaction:

```ts
import { mintRecipientBytes, SUI_MAINNET, suiDepositForBurn } from '@mysten-incubation/cctp-kit';

const tx = new Transaction();
const coin = tx.add(withdrawUsdcFromMyAccount(amount));
tx.add(
	suiDepositForBurn(SUI_MAINNET, {
		coin,
		destinationDomain: base.domain,
		mintRecipient: mintRecipientBytes(recipient, base),
		maxFee: 0n,
		minFinalityThreshold: 2000,
	}),
);
```

The whole coin is burned, so it must hold exactly the amount to send. Track the burn with
`kit.importTransfer({ txHash })`. Calls after a claim cannot use the minted USDC: Circle's handler
sends it straight to the recipient.

### Content Security Policy

Hosts with a strict CSP need to allow:

- `connect-src`: `https://iris-api.circle.com` (mainnet) or `https://iris-api-sandbox.circle.com`
  (testnet); every RPC host you keep in `rpc` or the built-in defaults (see the chain registry); the
  Sui endpoint your dapp-kit client uses; the origin of `sponsor.baseUrl`, if you set one. The
  default wallet layer (Reown AppKit) also talks to Reown's own hosts, typically
  `api.web3modal.org`, `pulse.walletconnect.org`, `relay.walletconnect.com` (wss) and
  `fonts.reown.com`; check Reown's current documentation for the full list.
- Solana needs no `wss://` entry: the kit polls for confirmations over HTTPS.
- `img-src`: `https://icons.llamao.fi` for the default chain icons, or override `icons`.

### Other web component libraries on the page

Like dapp-kit 2.0, the widget's components use scoped custom element registries and import the
`@webcomponents/scoped-custom-element-registry` polyfill for browsers without them. Installing that
polyfill replaces the page's custom element registry, and elements defined before that moment stop
upgrading (their classes throw "Illegal constructor"). If the host also uses a library that defines
custom elements at startup, such as Reown AppKit's own modal, load the polyfill before any of it:
put `import '@webcomponents/scoped-custom-element-registry'` at the very top of the client entry, or
prepend it to the bundler's entry. Importing it "first" inside a component is not enough when routes
are split into separate chunks.

Menus that open over the widget need a stacking layer of their own. The widget has positioned layers
(its sliding panes, the chain menu), and positioned content later on the page paints over an earlier
menu that sets no `z-index`. dapp-kit's account menu sets none, so a connect button placed above the
widget needs its container lifted, e.g. `position: relative; z-index: 10`.

### Solana notes

- The mint recipient on Solana is the wallet's USDC associated token account. The widget derives it
  from the recipient wallet and, when claiming, creates the account if it is missing (the claimer
  pays the rent), for the claimer's own wallet or for a third-party recipient whose wallet the
  record knows.
- Tracked transfers resolve the recipient wallet from the token account on-chain; if the account
  does not exist yet, the recipient wallet has to create it before the claim.
- The claim is a v0 transaction compiled against Circle's address lookup table for CCTP, which keeps
  it under Solana's 1232-byte limit once the wallet adds its priority fee. The burn and the token
  account transaction are legacy, so an adapter passed as `wallets.solana` has to sign and send both
  kinds.
- Solana RPC calls fall over to the next endpoint in `rpc` on transport errors. A balance that
  cannot be read shows as unknown rather than zero and does not block the form.

### Sui notes

- Circle does not run a relayer for Sui, so the destination mint is submitted by the user's wallet,
  or by whatever signs for `sui.executeTransaction`, or by a service you run if you set `sponsor`.
  The widget persists the attested message and shows a **Claim** button if the tab was closed in
  between.
- Sui is a standard-speed source: Circle lists Fast Transfer as not applicable there because a
  standard attestation already lands in seconds. Fast into Sui is offered when the source chain
  supports it.
