// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Deposit addresses on testnet: send USDC to an address on Base Sepolia or Solana devnet, from any
// wallet, and it arrives on Sui. The claimer (MystenLabs/cctpv2-claimer) processes the deposit and
// claims it on Sui; run it locally with `SUI_NETWORK=testnet pnpm serve`.
//
//   VITE_CLAIMER_URL   the claimer's origin (default http://localhost:8787)
//   ?recovery=none|optional|required   the recovery address field (default: optional, so the
//                                      page shows both kinds of address)
//   ?only                         deposit addresses only, with no wallet tab
//   ?view=recover                 open on the recover page (needs the claimer's ALCHEMY_API_KEY)
//   &chain=&recipient=&recovery=0x...  what a "Recover funds" link carries: the recover page
//                                      starts with them
//   VITE_RECOVER_URL   where "Recover funds" links when the claimer has no recovery mode
//                      (default: the Sui bridge app)
//   VITE_REOWN_PROJECT_ID   optional: adds WalletConnect (QR) to the wallet picker; browser
//                           extension wallets work without one
import { createDAppKit } from '@mysten/dapp-kit-core';
import '@mysten/dapp-kit-core/web';
import { createCctpKit } from '@mysten-incubation/cctp-kit';
import type { ChainKey } from '@mysten-incubation/cctp-kit';
import '@mysten-incubation/cctp-kit/web';
import { appKitWallets } from '@mysten-incubation/cctp-kit/appkit';
import { SuiGrpcClient } from '@mysten/sui/grpc';

const claimer = import.meta.env.VITE_CLAIMER_URL || 'http://localhost:8787';
const params = new URLSearchParams(location.search);
const recovery = params.get('recovery');
const view = params.get('view');
// `recovery` is the field's mode here, or, on a link to the recover page, the recovery address.
const recoveryMode = recovery === 'none' || recovery === 'required' ? recovery : 'optional';
const recoveryAddress = recovery && recovery !== recoveryMode ? recovery : undefined;

const dAppKit = createDAppKit({
	networks: ['testnet'],
	defaultNetwork: 'testnet',
	createClient: (network) =>
		new SuiGrpcClient({ network, baseUrl: `https://fullnode.${network}.sui.io:443` }),
	enableBurnerWallet: import.meta.env.VITE_ENABLE_BURNER_WALLET === 'true',
});

const kit = createCctpKit({
	dAppKit,
	network: 'testnet',
	direction: 'inflow',
	chains: { from: { allow: ['base', 'solana'] } },
	sponsor: { baseUrl: claimer },
	deposit: {
		baseUrl: claimer,
		recovery: recoveryMode,
		defaultOpen: true,
		only: params.has('only'),
		recoverUrl: import.meta.env.VITE_RECOVER_URL || undefined,
	},
	// The recovery wallet, and the wallet tab's source wallet: Connect opens AppKit's picker.
	wallets: { layer: appKitWallets({ projectId: import.meta.env.VITE_REOWN_PROJECT_ID }) },
	ui: {
		title: 'Deposit USDC to Sui',
		initialView: view === 'recover' || view === 'history' ? view : 'bridge',
		recover: {
			// A chain the widget has no deposit address on falls back to its first one.
			chain: (params.get('chain') ?? undefined) as ChainKey | undefined,
			recipient: params.get('recipient') ?? undefined,
			recovery: recoveryAddress,
		},
	},
});

document.querySelector('mysten-dapp-kit-connect-button')!.instance = dAppKit;
document.querySelector('mysten-cctp-bridge')!.instance = kit;
