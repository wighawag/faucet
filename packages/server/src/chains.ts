import {createPublicClient, createWalletClient, http, type Chain, type Address, type Hex} from 'viem';
import type {PrivateKeyAccount} from 'viem/accounts';
import {Env} from './env.js';

export type ChainConfig = {
	chainId: number;
	amount: bigint;
	rpcUrl: string;
};

export type ChainConfigLookup =
	| {status: 'ok'; config: ChainConfig}
	| {status: 'not-configured'}
	| {status: 'invalid'; details: string};

/**
 * Chains are configured as CHAIN_<CHAIN_ID>=<amount_in_wei>:<rpc_endpoint>.
 *
 * The rpc endpoint is a SERVER side secret: it usually embeds an api key and is
 * never returned to clients.
 */
export function getChainConfig(env: Env, chainId: number): ChainConfigLookup {
	const key = `CHAIN_${chainId}` as `CHAIN_${string}`;
	const value = env[key];
	if (!value) {
		return {status: 'not-configured'};
	}

	const colonIndex = value.indexOf(':');
	if (colonIndex === -1) {
		return {
			status: 'invalid',
			details: `expected <amount>:<rpc_endpoint>, got no separator`,
		};
	}
	const amountStr = value.substring(0, colonIndex).trim();
	const rpcUrl = value.substring(colonIndex + 1).trim();
	if (!amountStr || !rpcUrl) {
		return {
			status: 'invalid',
			details: `expected <amount>:<rpc_endpoint>`,
		};
	}

	let amount: bigint;
	try {
		amount = BigInt(amountStr);
	} catch (err) {
		return {
			status: 'invalid',
			details: `amount "${amountStr}" is not a number`,
		};
	}
	if (amount <= 0n) {
		return {status: 'invalid', details: `amount must be greater than zero`};
	}

	return {status: 'ok', config: {chainId, amount, rpcUrl}};
}

export function getViemChain(config: ChainConfig): Chain {
	return {
		id: config.chainId,
		name: `Chain ${config.chainId}`,
		nativeCurrency: {name: 'ETH', symbol: 'ETH', decimals: 18},
		rpcUrls: {default: {http: [config.rpcUrl]}},
	};
}

export function getPublicClient(config: ChainConfig) {
	return createPublicClient({
		chain: getViemChain(config),
		transport: http(config.rpcUrl),
	});
}

export function getWalletClient(
	config: ChainConfig,
	account: PrivateKeyAccount,
) {
	return createWalletClient({
		account,
		chain: getViemChain(config),
		transport: http(config.rpcUrl),
	});
}

/**
 * Worst case cost of a plain value transfer, used to check the faucet can still
 * pay for the transaction it is about to broadcast.
 */
export async function estimateTransferCost(
	publicClient: ReturnType<typeof getPublicClient>,
): Promise<bigint> {
	const gasLimit = 21000n;
	try {
		const fees = await publicClient.estimateFeesPerGas();
		if (fees.maxFeePerGas) {
			return gasLimit * fees.maxFeePerGas;
		}
	} catch (err) {
		// chain without eip-1559 support, fall through to gas price
	}
	try {
		const gasPrice = await publicClient.getGasPrice();
		return gasLimit * gasPrice;
	} catch (err) {
		return 0n;
	}
}

/**
 * Result of estimating gas for an arbitrary transaction.
 */
export type ArbitraryTxCost = {
	gasLimit: bigint;
	maxFeePerGas: bigint;
	totalCost: bigint;
};

/**
 * Estimate the gas limit and fee per gas for an arbitrary transaction.
 * Returns the gas limit (from estimateGas), maxFeePerGas (from estimateFeesPerGas),
 * and totalCost (gasLimit * maxFeePerGas).
 */
export async function estimateArbitraryTxCost(
	publicClient: ReturnType<typeof getPublicClient>,
	tx: {
		to: Address;
		value: bigint;
		data: Hex;
		from: Address;
	},
): Promise<ArbitraryTxCost> {
	const [gasLimit, fees] = await Promise.all([
		publicClient.estimateGas({
			to: tx.to,
			value: tx.value,
			data: tx.data,
			account: tx.from,
		}),
		publicClient.estimateFeesPerGas().catch(async () => {
			// chain without eip-1559 support, fall through to gas price
			const gasPrice = await publicClient.getGasPrice();
			return {
				maxFeePerGas: gasPrice,
				maxPriorityFeePerGas: 0n,
			};
		}),
	]);

	const maxFeePerGas = fees.maxFeePerGas || (await publicClient.getGasPrice());
	return {
		gasLimit,
		maxFeePerGas,
		totalCost: gasLimit * maxFeePerGas,
	};
}
