import {createPublicClient, createWalletClient, http, type Chain} from 'viem';
import type {PrivateKeyAccount} from 'viem/accounts';
import {Env} from './env.js';

export type ChainConfig = {
	chainId: number;
	amount: bigint;
	rpcUrl: string;
};

/**
 * A chain id, from a url segment, a json body or a CHAIN_<id> variable name.
 *
 * Strict for the same reason the limits are: parseInt partial parses, so
 * '31337x' used to resolve to chain 31337, and a CHAIN_1_TEST variable used to
 * register itself as chain 1. Numbers are accepted as well as strings, because
 * a json body may carry either.
 */
export function parseChainId(value: unknown): number | null {
	if (typeof value === 'number') {
		return Number.isSafeInteger(value) && value > 0 ? value : null;
	}
	if (typeof value !== 'string') {
		return null;
	}
	const trimmed = value.trim();
	if (!/^[0-9]+$/.test(trimmed)) {
		return null;
	}
	const parsed = Number(trimmed);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		return null;
	}
	return parsed;
}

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
	const parsed = parseChainEntry(value);
	if (parsed.status !== 'ok') {
		return parsed;
	}
	return {status: 'ok', config: {chainId, ...parsed.entry}};
}

export type ChainEntry = {amount: bigint; rpcUrl: string};

/**
 * Parses the `<amount_in_wei>:<rpc_endpoint>` value shared by CHAIN_<id> and
 * CHAIN_FROM_NODE.
 */
export function parseChainEntry(
	value: string,
): {status: 'ok'; entry: ChainEntry} | {status: 'invalid'; details: string} {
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

	return {status: 'ok', entry: {amount, rpcUrl}};
}

/**
 * CHAIN_FROM_NODE=<amount_in_wei>:<rpc_endpoint>: a chain whose id is whatever
 * the node at that endpoint reports, for a local dev chain whose id is chosen
 * when it starts. See docs/specs/follow-the-dev-chain.md.
 */
export function getFollowedChainEntry(
	env: Env,
):
	| {status: 'ok'; entry: ChainEntry}
	| {status: 'not-configured'}
	| {status: 'invalid'; details: string} {
	const value = env.CHAIN_FROM_NODE;
	if (value === undefined || value.trim() === '') {
		return {status: 'not-configured'};
	}
	return parseChainEntry(value);
}

// A local node answers in milliseconds; failing fast keeps a request for an id
// the faucet does not serve from hanging on a node that is down.
const FOLLOW_TIMEOUT_MS = 5000;

/**
 * Asks the followed node for its chain id. No cache: the node can be restarted
 * under a new id at any time, and a stale id would send a claim to a chain
 * that is not the one the caller named.
 */
export async function readFollowedChainId(entry: ChainEntry): Promise<number> {
	return getFollowClient(entry.rpcUrl).getChainId();
}

function getFollowClient(rpcUrl: string) {
	return createPublicClient({
		transport: http(rpcUrl, {retryCount: 0, timeout: FOLLOW_TIMEOUT_MS}),
	});
}

export type ResolvedChain = {
	config: ChainConfig;
	// true when the chain is served through CHAIN_FROM_NODE: its state is then
	// keyed by chain identity, see getChainStateKey
	followed: boolean;
};

export type ChainLookup =
	| {status: 'ok'; chain: ResolvedChain}
	| {status: 'not-configured'}
	| {status: 'invalid'; details: string}
	| {status: 'unreachable'; details: string};

/**
 * The chain a request names: a CHAIN_<id> line first (explicit configuration
 * beats discovery), else the followed node when it reports that id.
 */
export async function resolveChain(
	env: Env,
	chainId: number,
): Promise<ChainLookup> {
	const configured = getChainConfig(env, chainId);
	if (configured.status === 'ok') {
		return {
			status: 'ok',
			chain: {config: configured.config, followed: false},
		};
	}
	if (configured.status === 'invalid') {
		return configured;
	}

	const followed = getFollowedChainEntry(env);
	if (followed.status === 'not-configured') {
		return {status: 'not-configured'};
	}
	if (followed.status === 'invalid') {
		return {
			status: 'invalid',
			details: `CHAIN_FROM_NODE: ${followed.details}`,
		};
	}

	let nodeChainId: number;
	try {
		nodeChainId = await readFollowedChainId(followed.entry);
	} catch (err) {
		return {
			status: 'unreachable',
			details: err instanceof Error ? err.message : String(err),
		};
	}
	if (nodeChainId !== chainId) {
		return {status: 'not-configured'};
	}
	return {
		status: 'ok',
		chain: {config: {chainId, ...followed.entry}, followed: true},
	};
}

/**
 * The key a chain's rows (Claims, ChainLocks) are stored under.
 *
 * A CHAIN_<id> entry keeps the bare id, as it always has. A followed chain is
 * keyed by its identity, the id AND block 0's hash: a dev chain can be reset
 * on the same id, and its rate limits and above all its last nonce must not
 * carry over (a nonce from the old chain would be one the new chain never
 * reaches). Read on EVERY request, before the lock and before the nonce: a
 * cached hash would still be the old chain's on the first claim after a reset.
 */
export async function getChainStateKey(chain: ResolvedChain): Promise<string> {
	const id = String(chain.config.chainId);
	if (!chain.followed) {
		return id;
	}
	const genesis = await getFollowClient(chain.config.rpcUrl).getBlock({
		blockNumber: 0n,
	});
	if (!genesis.hash) {
		throw new Error('the node returned no hash for block 0');
	}
	return `${id}:${genesis.hash.toLowerCase()}`;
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
 * One fee reading, used for the whole of a call: the budget default, the gas
 * limit division and the transaction itself.
 *
 * Reading fees twice would let a bare transfer (whose gas limit lands exactly
 * on the budget boundary) fail on a fee tick, so callers must thread a single
 * FeeParams through rather than re-estimating.
 */
export type FeeParams =
	| {type: 'eip1559'; maxFeePerGas: bigint; maxPriorityFeePerGas?: bigint}
	| {type: 'legacy'; gasPrice: bigint};

export async function getFeeParams(
	publicClient: ReturnType<typeof getPublicClient>,
): Promise<FeeParams> {
	try {
		const fees = await publicClient.estimateFeesPerGas();
		if (fees.maxFeePerGas) {
			return {
				type: 'eip1559',
				maxFeePerGas: fees.maxFeePerGas,
				maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
			};
		}
	} catch (err) {
		// chain without eip-1559 support, fall through to gas price
	}
	const gasPrice = await publicClient.getGasPrice();
	return {type: 'legacy', gasPrice};
}

/**
 * The per gas price a spending ceiling has to be computed against: the most
 * the chain can charge for one unit of gas on this transaction.
 */
export function feePerGas(fees: FeeParams): bigint {
	return fees.type === 'eip1559' ? fees.maxFeePerGas : fees.gasPrice;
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
