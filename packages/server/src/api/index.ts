import {Context, Hono} from 'hono';
import {ServerOptions} from '../types.js';
import {setup} from '../setup.js';
import {
	CHAIN_LOCK_TIMEOUT_SECONDS,
	CLAIM_RETENTION_SECONDS,
	DEFAULT_CLAIM_COOLDOWN_SECONDS,
	Env,
	USED_TOKEN_RETENTION_SECONDS,
	getNumberEnv,
} from '../env.js';
import {isAddress, type Hex, type Address} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {
	estimateArbitraryTxCost,
	estimateTransferCost,
	getChainConfig,
	getPublicClient,
	getWalletClient,
} from '../chains.js';
import {hashToken, verifyProsopoCaptcha} from '../captcha.js';

type ClaimRequest = {
	token: string;
	chainId: string;
	address: string;
};

type ExecuteRequest = {
	token: string;
	chainId: string;
	to: string;
	value?: string;
	data?: string;
};

const TX_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;

/**
 * Best effort ip of the caller, used as a rate limiting bucket.
 * Returns '' when the server sits behind no proxy that tells us: in that case
 * the ip bucket is skipped entirely rather than lumping every user together.
 */
function getClientIp(c: Context): string {
	const headers = ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for'];
	for (const header of headers) {
		const value = c.req.header(header);
		if (value) {
			// x-forwarded-for is a list, the left most entry is the client
			const ip = value.split(',')[0].trim();
			if (ip) {
				return ip;
			}
		}
	}
	return '';
}

// Waits for the per chain send lock instead of turning the caller away: a
// dispense takes a few hundred milliseconds, so concurrent claims queue rather
// than fail. Gives up after LOCK_WAIT_MS so a request never hangs.
const LOCK_WAIT_MS = 12000;
const LOCK_RETRY_INTERVAL_MS = 300;

async function acquireChainLockWaiting(
	storage: {
		acquireChainLock: (
			chainId: string,
			now: number,
			lockedUntil: number,
		) => Promise<{acquired: boolean; lastNonce: number | null}>;
	},
	chainId: string,
): Promise<{acquired: boolean; lastNonce: number | null}> {
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		const now = Math.floor(Date.now() / 1000);
		const lock = await storage.acquireChainLock(
			chainId,
			now,
			now + CHAIN_LOCK_TIMEOUT_SECONDS,
		);
		if (lock.acquired || Date.now() >= deadline) {
			return lock;
		}
		await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));
	}
}

// Runs a promise outside of the response path, on platforms that support it.
function background(c: Context, promise: Promise<unknown>): void {
	const safe = promise.catch((err) => {
		console.error('background task failed', err);
	});
	try {
		c.executionCtx.waitUntil(safe);
	} catch (err) {
		// no execution context (node), the promise just runs on its own
	}
}

export function getAPI<CustomEnv extends Env>(
	options: ServerOptions<CustomEnv>,
) {
	const app = new Hono<{Bindings: CustomEnv}>()
		.use(setup({serverOptions: options}))
		.get('/config', async (c) => {
			const config = c.get('config');
			const env = config.env;
			const captchaDisabled = env.DISABLE_CAPTCHA === 'true';
			return c.json({captchaDisabled});
		})
		.get('/chain/:chainId', async (c) => {
			const config = c.get('config');
			const env = config.env;

			const chainIdNum = parseInt(c.req.param('chainId'), 10);
			if (isNaN(chainIdNum) || chainIdNum <= 0) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const lookup = getChainConfig(env, chainIdNum);
			if (lookup.status === 'not-configured') {
				return c.json(
					{error: `Faucet not configured for chain ${chainIdNum}`},
					404,
				);
			}
			if (lookup.status === 'invalid') {
				console.error(
					`invalid config for chain ${chainIdNum}: ${lookup.details}`,
				);
				return c.json({error: `Faucet misconfigured`}, 500);
			}

			// Note: the rpc endpoint is deliberately NOT returned, it is a server
			// side secret. Clients follow their transaction through /tx instead.
			return c.json({
				chainId: chainIdNum,
				amount: lookup.config.amount.toString(),
			});
		})
		.get('/tx/:chainId/:txHash', async (c) => {
			const config = c.get('config');
			const env = config.env;

			const chainIdNum = parseInt(c.req.param('chainId'), 10);
			if (isNaN(chainIdNum) || chainIdNum <= 0) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const txHash = c.req.param('txHash');
			if (!TX_HASH_REGEX.test(txHash)) {
				return c.json({error: 'Invalid transaction hash'}, 400);
			}

			const lookup = getChainConfig(env, chainIdNum);
			if (lookup.status !== 'ok') {
				return c.json(
					{error: `Faucet not configured for chain ${chainIdNum}`},
					404,
				);
			}

			const publicClient = getPublicClient(lookup.config);
			try {
				const receipt = await publicClient.getTransactionReceipt({
					hash: txHash as Hex,
				});
				return c.json({
					status: receipt.status === 'success' ? 'success' : 'failed',
					blockNumber: receipt.blockNumber.toString(),
				});
			} catch (err) {
				// viem throws when the receipt is not available yet
				return c.json({status: 'pending'});
			}
		})
		.post('/claim', async (c) => {
			const config = c.get('config');
			const {env, storage} = config;

			const captchaDisabled = env.DISABLE_CAPTCHA === 'true';
			const secret = env.PROSOPO_SITE_PRIVATE_KEY;
			if (!captchaDisabled && !secret) {
				return c.json({error: 'PROSOPO_SITE_PRIVATE_KEY not configured'}, 500);
			}

			const faucetPrivateKey = env.FAUCET_PRIVATE_KEY;
			if (!faucetPrivateKey) {
				return c.json({error: 'FAUCET_PRIVATE_KEY not configured'}, 500);
			}

			let body: ClaimRequest;
			try {
				body = await c.req.json<ClaimRequest>();
			} catch (err) {
				return c.json({error: 'Invalid JSON body'}, 400);
			}
			const {token, chainId, address} = body;

			if (!token) {
				return c.json({error: 'Missing token'}, 400);
			}
			if (!chainId) {
				return c.json({error: 'Missing chainId'}, 400);
			}
			if (!address) {
				return c.json({error: 'Missing address'}, 400);
			}
			if (!isAddress(address)) {
				return c.json({error: 'Invalid Ethereum address'}, 400);
			}

			const chainIdNum = parseInt(chainId, 10);
			if (isNaN(chainIdNum) || chainIdNum <= 0) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const lookup = getChainConfig(env, chainIdNum);
			if (lookup.status === 'not-configured') {
				return c.json(
					{error: `Faucet not configured for chain ${chainIdNum}`},
					400,
				);
			}
			if (lookup.status === 'invalid') {
				console.error(
					`invalid config for chain ${chainIdNum}: ${lookup.details}`,
				);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const chainConfig = lookup.config;

			const now = Math.floor(Date.now() / 1000);
			const ip = getClientIp(c);
			const normalizedAddress = address.toLowerCase();
			const chainIdKey = String(chainIdNum);

			// ---------------------------------------------------------------
			// 1. captcha: single use token, then provider verification
			// ---------------------------------------------------------------
			if (!captchaDisabled) {
				const tokenHash = await hashToken(token);
				const fresh = await storage.burnToken(tokenHash, now);
				if (!fresh) {
					return c.json({error: 'Captcha token already used'}, 401);
				}

				const verification = await verifyProsopoCaptcha(token, secret!, {
					failOpen: env.CAPTCHA_FAIL_OPEN === 'true',
					ip: ip || undefined,
				});
				if (!verification.ok) {
					if (verification.reason === 'unavailable') {
						console.error(`captcha unavailable: ${verification.details}`);
						return c.json(
							{
								error:
									'Captcha verification is temporarily unavailable, please try again later',
							},
							503,
						);
					}
					return c.json({error: 'Captcha verification failed'}, 401);
				}
			}

			const publicClient = getPublicClient(chainConfig);

			// ---------------------------------------------------------------
			// 2. do not top up an address that already holds enough
			// ---------------------------------------------------------------
			const maxRecipientBalance =
				env.MAX_RECIPIENT_BALANCE === undefined ||
				env.MAX_RECIPIENT_BALANCE === ''
					? chainConfig.amount * 10n
					: BigInt(env.MAX_RECIPIENT_BALANCE);
			if (maxRecipientBalance > 0n) {
				try {
					const recipientBalance = await publicClient.getBalance({
						address: address as Address,
					});
					if (recipientBalance >= maxRecipientBalance) {
						return c.json(
							{
								error:
									'This address already holds enough funds on this chain, the faucet is for empty accounts',
							},
							400,
						);
					}
				} catch (err) {
					console.error('could not read recipient balance', err);
					return c.json({error: 'Could not reach the chain rpc'}, 503);
				}
			}

			// ---------------------------------------------------------------
			// 3. rate limit: atomically reserve a slot for this address / ip
			// ---------------------------------------------------------------
			const addressCooldown = getNumberEnv(
				env.CLAIM_COOLDOWN_SECONDS,
				DEFAULT_CLAIM_COOLDOWN_SECONDS,
			);
			const ipCooldown = getNumberEnv(env.IP_COOLDOWN_SECONDS, addressCooldown);

			const claimId = await storage.reserveClaim({
				chainId: chainIdKey,
				address: normalizedAddress,
				ip,
				amount: chainConfig.amount.toString(),
				now,
				addressCutoff: now - addressCooldown,
				ipCutoff: now - ipCooldown,
			});

			if (claimId === null) {
				const hit = await storage.getRateLimitHit({
					chainId: chainIdKey,
					address: normalizedAddress,
					ip,
					now,
					addressCutoff: now - addressCooldown,
					ipCutoff: now - ipCooldown,
					addressCooldown,
					ipCooldown,
				});
				const subject = hit.reason === 'address' ? 'This address' : 'You';
				return c.json(
					{
						error: `${subject} already claimed recently, please wait ${formatDuration(
							hit.retryAfter,
						)}`,
						retryAfter: hit.retryAfter,
					},
					429,
					{'Retry-After': String(hit.retryAfter)},
				);
			}

			// From here on, any failure must give the reservation back.
			const abort = async (
				message: string,
				status: 400 | 500 | 503,
			): Promise<Response> => {
				await storage.cancelClaim(claimId).catch((err) => {
					console.error('could not cancel claim reservation', err);
				});
				return c.json({error: message}, status);
			};

			const account = privateKeyToAccount(faucetPrivateKey as Hex);

			// ---------------------------------------------------------------
			// 4. can the faucet still pay?
			// ---------------------------------------------------------------
			try {
				const faucetBalance = await publicClient.getBalance({
					address: account.address,
				});
				const gasCost = await estimateTransferCost(publicClient);
				if (faucetBalance < chainConfig.amount + gasCost) {
					console.error(
						`faucet ${account.address} is out of funds on chain ${chainIdNum}: balance ${faucetBalance}, needs ${
							chainConfig.amount + gasCost
						}`,
					);
					return abort(
						'The faucet is temporarily out of funds, please try again later',
						503,
					);
				}
			} catch (err) {
				console.error('could not check faucet balance', err);
				return abort('Could not reach the chain rpc', 503);
			}

			// ---------------------------------------------------------------
			// 5. serialise sending so concurrent claims cannot reuse a nonce
			// ---------------------------------------------------------------
			const lock = await acquireChainLockWaiting(storage, chainIdKey);
			if (!lock.acquired) {
				return abort(
					'The faucet is busy dispensing other claims, please try again in a few seconds',
					503,
				);
			}

			let nonceUsed: number | null = null;
			try {
				const pendingNonce = await publicClient.getTransactionCount({
					address: account.address,
					blockTag: 'pending',
				});
				// the chain is the source of truth, our own counter only guards
				// against two claims reading the same pending nonce
				const nonce =
					lock.lastNonce === null
						? pendingNonce
						: Math.max(lock.lastNonce + 1, pendingNonce);

				const walletClient = getWalletClient(chainConfig, account);
				const txHash = await walletClient.sendTransaction({
					to: address as Address,
					value: chainConfig.amount,
					nonce,
				});
				nonceUsed = nonce;

				await storage.releaseChainLock(chainIdKey, nonceUsed);
				await storage.recordClaimTx(claimId, txHash);

				background(
					c,
					storage.cleanup(
						now - USED_TOKEN_RETENTION_SECONDS,
						now - CLAIM_RETENTION_SECONDS,
					),
				);

				return c.json({success: true, txHash});
			} catch (err) {
				console.error('Transaction error:', err);
				await storage.releaseChainLock(chainIdKey, nonceUsed).catch((e) => {
					console.error('could not release chain lock', e);
				});
				const errorMessage =
					err instanceof Error ? err.message : 'Transaction failed';
				return abort(errorMessage, 500);
			}
		})
		.post('/execute', async (c) => {
			const config = c.get('config');
			const {env, storage} = config;

			const captchaDisabled = env.DISABLE_CAPTCHA === 'true';
			const secret = env.PROSOPO_SITE_PRIVATE_KEY;
			if (!captchaDisabled && !secret) {
				return c.json({error: 'PROSOPO_SITE_PRIVATE_KEY not configured'}, 500);
			}

			const faucetPrivateKey = env.FAUCET_PRIVATE_KEY;
			if (!faucetPrivateKey) {
				return c.json({error: 'FAUCET_PRIVATE_KEY not configured'}, 500);
			}

			let body: ExecuteRequest;
			try {
				body = await c.req.json<ExecuteRequest>();
			} catch (err) {
				return c.json({error: 'Invalid JSON body'}, 400);
			}
			const {token, chainId, to, value: valueStr = '0', data: dataStr = '0x'} = body;

			if (!token) {
				return c.json({error: 'Missing token'}, 400);
			}
			if (!chainId) {
				return c.json({error: 'Missing chainId'}, 400);
			}
			if (!to) {
				return c.json({error: 'Missing to'}, 400);
			}
			if (!isAddress(to)) {
				return c.json({error: 'Invalid Ethereum address'}, 400);
			}

			let parsedValue: bigint;
			try {
				parsedValue = BigInt(valueStr);
				if (parsedValue < 0n) {
					return c.json({error: 'value must be non-negative'}, 400);
				}
			} catch {
				return c.json({error: 'Invalid value: must be a non-negative integer'}, 400);
			}

			if (!dataStr.startsWith('0x')) {
				return c.json({error: 'data must start with 0x'}, 400);
			}
			// Validate hex
			try {
				const hex = dataStr.slice(2);
				if (hex.length % 2 !== 0) {
					return c.json({error: 'data must have even number of hex characters'}, 400);
				}
				BigInt('0x' + hex);
			} catch {
				return c.json({error: 'data contains invalid hex characters'}, 400);
			}

			const chainIdNum = parseInt(chainId, 10);
			if (isNaN(chainIdNum) || chainIdNum <= 0) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const lookup = getChainConfig(env, chainIdNum);
			if (lookup.status === 'not-configured') {
				return c.json(
					{error: `Faucet not configured for chain ${chainIdNum}`},
					400,
				);
			}
			if (lookup.status === 'invalid') {
				console.error(
					`invalid config for chain ${chainIdNum}: ${lookup.details}`,
				);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const chainConfig = lookup.config;

			const now = Math.floor(Date.now() / 1000);
			const ip = getClientIp(c);
			const normalizedTo = to.toLowerCase();
			const chainIdKey = String(chainIdNum);

			// ---------------------------------------------------------------
			// 1. captcha: single use token, then provider verification
			// ---------------------------------------------------------------
			if (!captchaDisabled) {
				const tokenHash = await hashToken(token);
				const fresh = await storage.burnToken(tokenHash, now);
				if (!fresh) {
					return c.json({error: 'Captcha token already used'}, 401);
				}

				const verification = await verifyProsopoCaptcha(token, secret!, {
					failOpen: env.CAPTCHA_FAIL_OPEN === 'true',
					ip: ip || undefined,
				});
				if (!verification.ok) {
					if (verification.reason === 'unavailable') {
						console.error(`captcha unavailable: ${verification.details}`);
						return c.json(
							{
								error:
									'Captcha verification is temporarily unavailable, please try again later',
							},
							503,
						);
					}
					return c.json({error: 'Captcha verification failed'}, 401);
				}
			}

			const publicClient = getPublicClient(chainConfig);

			// ---------------------------------------------------------------
			// 2. do not top up an address that already holds enough
			// ---------------------------------------------------------------
			const maxRecipientBalance =
				env.MAX_RECIPIENT_BALANCE === undefined ||
				env.MAX_RECIPIENT_BALANCE === ''
					? chainConfig.amount * 10n
					: BigInt(env.MAX_RECIPIENT_BALANCE);
			if (maxRecipientBalance > 0n) {
				try {
					const recipientBalance = await publicClient.getBalance({
						address: to as Address,
					});
					if (recipientBalance >= maxRecipientBalance) {
						return c.json(
							{
								error:
									'This address already holds enough funds on this chain, the faucet is for empty accounts',
							},
							400,
						);
					}
				} catch (err) {
					console.error('could not read recipient balance', err);
					return c.json({error: 'Could not reach the chain rpc'}, 503);
				}
			}

			// ---------------------------------------------------------------
			// 3. rate limit: atomically reserve a slot for this address / ip
			// ---------------------------------------------------------------
			const addressCooldown = getNumberEnv(
				env.CLAIM_COOLDOWN_SECONDS,
				DEFAULT_CLAIM_COOLDOWN_SECONDS,
			);
			const ipCooldown = getNumberEnv(env.IP_COOLDOWN_SECONDS, addressCooldown);

			const claimId = await storage.reserveClaim({
				chainId: chainIdKey,
				address: normalizedTo,
				ip,
				amount: chainConfig.amount.toString(),
				now,
				addressCutoff: now - addressCooldown,
				ipCutoff: now - ipCooldown,
			});

			if (claimId === null) {
				const hit = await storage.getRateLimitHit({
					chainId: chainIdKey,
					address: normalizedTo,
					ip,
					now,
					addressCutoff: now - addressCooldown,
					ipCutoff: now - ipCooldown,
					addressCooldown,
					ipCooldown,
				});
				const subject = hit.reason === 'address' ? 'This address' : 'You';
				return c.json(
					{
						error: `${subject} already claimed recently, please wait ${formatDuration(
							hit.retryAfter,
						)}`,
						retryAfter: hit.retryAfter,
					},
					429,
					{'Retry-After': String(hit.retryAfter)},
				);
			}

			// From here on, any failure must give the reservation back.
			const abort = async (
				message: string,
				status: 400 | 500 | 503,
			): Promise<Response> => {
				await storage.cancelClaim(claimId).catch((err) => {
					console.error('could not cancel claim reservation', err);
				});
				return c.json({error: message}, status);
			};

			const account = privateKeyToAccount(faucetPrivateKey as Hex);

			// ---------------------------------------------------------------
			// 4. simulate: dry run to catch reverts before paying gas
			// ---------------------------------------------------------------
			try {
				await publicClient.call({
					to: to as Address,
					value: parsedValue,
					data: dataStr as Hex,
					account: account.address,
				});
			} catch (err) {
				const errorMsg =
					err instanceof Error ? err.message : 'Simulation failed';
				console.error('Simulation reverted:', errorMsg);
				return abort(`Transaction would revert: ${errorMsg}`, 400);
			}

			// ---------------------------------------------------------------
			// 5. estimate gas + budget check
			// ---------------------------------------------------------------
			const gasEstimate = await estimateArbitraryTxCost(publicClient, {
				to: to as Address,
				value: parsedValue,
				data: dataStr as Hex,
				from: account.address,
			});

			const gasBuffer = 1.2;
			const bufferedGasLimit = BigInt(
				Math.ceil(Number(gasEstimate.gasLimit) * gasBuffer),
			);
			const totalCost =
				bufferedGasLimit * gasEstimate.maxFeePerGas + parsedValue;

			if (totalCost > chainConfig.amount) {
				return abort(
					`Estimated cost ${totalCost} exceeds allowance ${chainConfig.amount}. Reduce value or calldata.`,
					400,
				);
			}

			// ---------------------------------------------------------------
			// 6. can the faucet still pay?
			// ---------------------------------------------------------------
			try {
				const faucetBalance = await publicClient.getBalance({
					address: account.address,
				});
				if (faucetBalance < totalCost) {
					console.error(
						`faucet ${account.address} is out of funds on chain ${chainIdNum}: balance ${faucetBalance}, needs ${totalCost}`,
					);
					return abort(
						'The faucet is temporarily out of funds, please try again later',
						503,
					);
				}
			} catch (err) {
				console.error('could not check faucet balance', err);
				return abort('Could not reach the chain rpc', 503);
			}

			// ---------------------------------------------------------------
			// 7. serialise sending so concurrent claims cannot reuse a nonce
			// ---------------------------------------------------------------
			const lock = await acquireChainLockWaiting(storage, chainIdKey);
			if (!lock.acquired) {
				return abort(
					'The faucet is busy dispensing other claims, please try again in a few seconds',
					503,
				);
			}

			let nonceUsed: number | null = null;
			try {
				const pendingNonce = await publicClient.getTransactionCount({
					address: account.address,
					blockTag: 'pending',
				});
				// the chain is the source of truth, our own counter only guards
				// against two claims reading the same pending nonce
				const nonce =
					lock.lastNonce === null
						? pendingNonce
						: Math.max(lock.lastNonce + 1, pendingNonce);

				const walletClient = getWalletClient(chainConfig, account);
				const txHash = await walletClient.sendTransaction({
					to: to as Address,
					value: parsedValue,
					data: dataStr as Hex,
					gas: bufferedGasLimit,
					nonce,
				});
				nonceUsed = nonce;

				await storage.releaseChainLock(chainIdKey, nonceUsed);
				await storage.recordClaimTx(claimId, txHash);

				background(
					c,
					storage.cleanup(
						now - USED_TOKEN_RETENTION_SECONDS,
						now - CLAIM_RETENTION_SECONDS,
					),
				);

				return c.json({success: true, txHash});
			} catch (err) {
				console.error('Transaction error:', err);
				await storage.releaseChainLock(chainIdKey, nonceUsed).catch((e) => {
					console.error('could not release chain lock', e);
				});
				const errorMessage =
					err instanceof Error ? err.message : 'Transaction failed';
				return abort(errorMessage, 500);
			}
		});

	return app;
}

function formatDuration(seconds: number): string {
	if (seconds < 60) {
		return `${seconds} second${seconds === 1 ? '' : 's'}`;
	}
	const minutes = Math.ceil(seconds / 60);
	if (minutes < 60) {
		return `${minutes} minute${minutes === 1 ? '' : 's'}`;
	}
	const hours = Math.ceil(minutes / 60);
	return `${hours} hour${hours === 1 ? '' : 's'}`;
}
