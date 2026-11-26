// Copyright (c) Mysten Labs, Inc.
// SPDX-License-Identifier: Apache-2.0

// Wallets for the recovery wallet on the example page, without a Reown project: an injected EVM
// wallet (MetaMask and the like) through wagmi, and Phantom for Solana. A real host passes its own.
import {
	createEvmWalletFromWagmiConfig,
	signAndSendSolanaTransaction,
} from '@mysten-incubation/cctp-kit';
import type {
	SolanaProviderLike,
	SolanaWalletAdapter,
	WalletAccount,
} from '@mysten-incubation/cctp-kit';
import { connect, createConfig, http, injected } from '@wagmi/core';
import { baseSepolia } from '@wagmi/core/chains';

const wagmi = createConfig({
	chains: [baseSepolia],
	connectors: [injected()],
	transports: { [baseSepolia.id]: http() },
});

export const evmWallet = createEvmWalletFromWagmiConfig(wagmi, {
	openConnect: async () => {
		await connect(wagmi, { connector: injected() });
	},
});

type Phantom = SolanaProviderLike & {
	isConnected?: boolean;
	connect(): Promise<unknown>;
	disconnect(): Promise<void>;
	on(event: 'connect' | 'disconnect' | 'accountChanged', listener: () => void): void;
	off?(event: 'connect' | 'disconnect' | 'accountChanged', listener: () => void): void;
};

const phantom = (): Phantom | undefined =>
	(globalThis as { phantom?: { solana?: Phantom } }).phantom?.solana;

const account = (): WalletAccount | null => {
	const key = phantom()?.publicKey;
	return key ? { address: key.toBase58() } : null;
};

export const solanaWallet: SolanaWalletAdapter = {
	ecosystem: 'solana',
	getAccount: account,
	subscribe(listener) {
		const provider = phantom();
		if (!provider) return () => undefined;
		const onChange = () => listener(account());
		for (const event of ['connect', 'disconnect', 'accountChanged'] as const)
			provider.on(event, onChange);
		return () => {
			for (const event of ['connect', 'disconnect', 'accountChanged'] as const)
				provider.off?.(event, onChange);
		};
	},
	async connect() {
		const provider = phantom();
		if (!provider) throw new Error('Install Phantom (set to devnet) to connect a Solana wallet');
		await provider.connect();
	},
	async disconnect() {
		await phantom()?.disconnect();
	},
	signAndSendTransaction: (transaction, connection, signers) =>
		signAndSendSolanaTransaction(phantom()!, transaction, connection, signers),
};
