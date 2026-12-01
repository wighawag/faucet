import {Context, Hono} from 'hono';
import {ServerOptions} from '../types.js';
import {setup} from '../setup.js';
import {
	CHAIN_LOCK_TIMEOUT_SECONDS,
	CLAIM_RETENTION_SECONDS,
	Env,
	USED_TOKEN_RETENTION_SECONDS,
	getBigIntEnv,
	getCooldowns,
} from '../env.js';
import {isAddress, type Hex, type Address} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {
	estimateTransferCost,
	feePerGas,
	getChainStateKey,
	getFeeParams,
	getPublicClient,
	getWalletClient,
	parseChainId,
	resolveChain,
} from '../chains.js';
import {hashToken, verifyProsopoCaptcha} from '../captcha.js';
import {
	getArbitraryCallsMode,
	getCallAllowlist,
	getCallLimits,
	isCallAllowed,
	parseCallRequest,
	planGas,
} from '../calls.js';

type ClaimRequest = {
	token: string;
	chainId: string;
	address: string;
};

type ExecuteRequest = {
	token: string;
	chainId: string;
	to: string;
	data?: string;
	value?: string;
};

// A refusal, kept as data so shared checks can be reused across endpoints
// without fighting hono's response typing.
type Refusal = {error: string; status: 401 | 500 | 503};

/**
 * Burns the captcha token so it cannot be replayed, then verifies it with the
 * provider. Shared by /claim and /execute. Returns null when the caller may
 * proceed. A disabled captcha skips both.
 */
async function checkCaptcha(params: {
	env: Env;
	storage: {burnToken: (hash: string, now: number) => Promise<boolean>};
	token: string;
	ip: string;
	now: number;
}): Promise<Refusal | null> {
	const {env, storage, token, ip, now} = params;
	if (env.DISABLE_CAPTCHA === 'true') {
		return null;
	}

	const tokenHash = await hashToken(token);
	const fresh = await storage.burnToken(tokenHash, now);
	if (!fresh) {
		return {error: 'Captcha token already used', status: 401};
	}

	const verification = await verifyProsopoCaptcha(
		token,
		env.PROSOPO_SITE_PRIVATE_KEY!,
		{
			failOpen: env.CAPTCHA_FAIL_OPEN === 'true',
			ip: ip || undefined,
		},
	);
	if (!verification.ok) {
		if (verification.reason === 'unavailable') {
			console.error(`captcha unavailable: ${verification.details}`);
			return {
				error:
					'Captcha verification is temporarily unavailable, please try again later',
				status: 503,
			};
		}
		return {error: 'Captcha verification failed', status: 401};
	}
	return null;
}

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
			const modeLookup = getArbitraryCallsMode(env);
			if (modeLookup.status === 'invalid') {
				// same answer as /execute gives, rather than quietly reporting 'off'
				// for a mode the operator clearly meant to set
				console.error(
					`invalid ENABLE_ARBITRARY_CALLS: "${env.ENABLE_ARBITRARY_CALLS}"`,
				);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const mode = modeLookup.mode;
			// only advertised when enabled, so a faucet that never turns this on
			// answers exactly what it always did
			if (mode === 'off') {
				return c.json({captchaDisabled});
			}
			// the address a call is signed by is what the user is really lending,
			// so the popup can show it. It is public: every dispensed transaction
			// carries it as the sender.
			let faucetAddress: string | undefined;
			try {
				faucetAddress = privateKeyToAccount(
					env.FAUCET_PRIVATE_KEY as Hex,
				).address;
			} catch (err) {
				// a missing or malformed key is reported by the claim path instead
			}
			return c.json({captchaDisabled, arbitraryCalls: mode, faucetAddress});
		})
		.get('/chain/:chainId', async (c) => {
			const config = c.get('config');
			const env = config.env;

			const chainIdNum = parseChainId(c.req.param('chainId'));
			if (chainIdNum === null) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const lookup = await resolveChain(env, chainIdNum);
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
			if (lookup.status === 'unreachable') {
				console.error(`could not reach the followed node: ${lookup.details}`);
				return c.json({error: 'Could not reach the chain rpc'}, 503);
			}

			// Note: the rpc endpoint is deliberately NOT returned, it is a server
			// side secret. Clients follow their transaction through /tx instead.
			return c.json({
				chainId: chainIdNum,
				amount: lookup.chain.config.amount.toString(),
			});
		})
		.get('/tx/:chainId/:txHash', async (c) => {
			const config = c.get('config');
			const env = config.env;

			const chainIdNum = parseChainId(c.req.param('chainId'));
			if (chainIdNum === null) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const txHash = c.req.param('txHash');
			if (!TX_HASH_REGEX.test(txHash)) {
				return c.json({error: 'Invalid transaction hash'}, 400);
			}

			const lookup = await resolveChain(env, chainIdNum);
			if (lookup.status === 'unreachable') {
				console.error(`could not reach the followed node: ${lookup.details}`);
				return c.json({error: 'Could not reach the chain rpc'}, 503);
			}
			if (lookup.status !== 'ok') {
				return c.json(
					{error: `Faucet not configured for chain ${chainIdNum}`},
					404,
				);
			}

			const publicClient = getPublicClient(lookup.chain.config);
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

			const chainIdNum = parseChainId(chainId);
			if (chainIdNum === null) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const lookup = await resolveChain(env, chainIdNum);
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
			if (lookup.status === 'unreachable') {
				console.error(`could not reach the followed node: ${lookup.details}`);
				return c.json({error: 'Could not reach the chain rpc'}, 503);
			}
			const chain = lookup.chain;
			const chainConfig = chain.config;

			// ---------------------------------------------------------------
			// 0. the limits this faucet runs under. Parsed up front, before any
			//    network work: a typo in one of them is a refusal, never a
			//    quietly weaker limit.
			// ---------------------------------------------------------------
			const maxRecipientBalanceEnv = getBigIntEnv(env.MAX_RECIPIENT_BALANCE);
			if (maxRecipientBalanceEnv.status === 'invalid') {
				console.error(
					`MAX_RECIPIENT_BALANCE is not a wei amount: "${env.MAX_RECIPIENT_BALANCE}"`,
				);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const maxRecipientBalance =
				maxRecipientBalanceEnv.status === 'ok'
					? maxRecipientBalanceEnv.value
					: chainConfig.amount * 10n;

			const cooldowns = getCooldowns(env);
			if (cooldowns.status === 'invalid') {
				console.error(cooldowns.details);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const {addressCooldown, ipCooldown} = cooldowns;

			const now = Math.floor(Date.now() / 1000);
			const ip = getClientIp(c);
			const normalizedAddress = address.toLowerCase();

			// the key the rate limits and the nonce lock live under: the bare id
			// for a CHAIN_<id> entry, the chain identity for a followed one. Read
			// before the captcha so an unreachable node does not burn the token.
			let chainIdKey: string;
			try {
				chainIdKey = await getChainStateKey(chain);
			} catch (err) {
				console.error('could not read the chain identity', err);
				return c.json({error: 'Could not reach the chain rpc'}, 503);
			}

			// ---------------------------------------------------------------
			// 1. captcha: single use token, then provider verification
			// ---------------------------------------------------------------
			const refusal = await checkCaptcha({env, storage, token, ip, now});
			if (refusal) {
				return c.json({error: refusal.error}, refusal.status);
			}

			const publicClient = getPublicClient(chainConfig);

			// ---------------------------------------------------------------
			// 2. do not top up an address that already holds enough
			// ---------------------------------------------------------------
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
		/**
		 * Executes a caller chosen call, paid for by the faucet.
		 *
		 * Off unless ENABLE_ARBITRARY_CALLS says otherwise, because this lends the
		 * faucet key's authority to whoever passes the captcha. See
		 * docs/specs/arbitrary-calls.md for the threat model.
		 */
		.post('/execute', async (c) => {
			const config = c.get('config');
			const {env, storage} = config;

			const modeLookup = getArbitraryCallsMode(env);
			if (modeLookup.status === 'invalid') {
				console.error(
					`invalid ENABLE_ARBITRARY_CALLS: "${env.ENABLE_ARBITRARY_CALLS}"`,
				);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const mode = modeLookup.mode;
			if (mode === 'off') {
				return c.json(
					{error: 'Arbitrary calls are not enabled on this faucet'},
					404,
				);
			}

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
			const {token, chainId} = body;

			if (!token && !captchaDisabled) {
				return c.json({error: 'Missing token'}, 400);
			}
			if (!chainId) {
				return c.json({error: 'Missing chainId'}, 400);
			}
			const chainIdNum = parseChainId(chainId);
			if (chainIdNum === null) {
				return c.json({error: 'Invalid chainId'}, 400);
			}

			const parsed = parseCallRequest(body);
			if (parsed.status === 'invalid') {
				return c.json({error: parsed.error}, 400);
			}
			const {to, data, value} = parsed.call;

			const lookup = await resolveChain(env, chainIdNum);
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
			if (lookup.status === 'unreachable') {
				console.error(`could not reach the followed node: ${lookup.details}`);
				return c.json({error: 'Could not reach the chain rpc'}, 503);
			}
			const chain = lookup.chain;
			const chainConfig = chain.config;

			// parsed before any network work, so a typo in a limit is a refusal
			const cooldowns = getCooldowns(env);
			if (cooldowns.status === 'invalid') {
				console.error(cooldowns.details);
				return c.json({error: 'Faucet misconfigured'}, 500);
			}
			const {addressCooldown, ipCooldown} = cooldowns;

			// ---------------------------------------------------------------
			// 1. is this call permitted at all
			// ---------------------------------------------------------------
			if (mode === 'allowlist') {
				const allowlistLookup = getCallAllowlist(env, chainIdNum);
				if (allowlistLookup.status !== 'ok') {
					console.error(
						`CALL_ALLOWLIST_${chainIdNum} is ${
							allowlistLookup.status === 'invalid'
								? `invalid: ${allowlistLookup.details}`
								: 'not set, every call on this chain is refused'
						}`,
					);
					return c.json({error: 'Faucet misconfigured'}, 500);
				}
				if (!isCallAllowed(allowlistLookup.allowlist, to, data)) {
					return c.json(
						{
							error:
								'This faucet does not allow that contract and function combination',
						},
						400,
					);
				}
			}

			const now = Math.floor(Date.now() / 1000);
			const ip = getClientIp(c);

			// `to` is a shared contract, so it cannot be a rate limiting key: the ip
			// is the only one this endpoint has. Without it there is no limit at
			// all, so an unknown ip is refused rather than served.
			if (!captchaDisabled && ip === '') {
				console.error(
					'refusing /execute: no client ip, so no rate limit would apply. Put the server behind a proxy that sets X-Forwarded-For.',
				);
				return c.json(
					{
						error:
							'This faucet cannot determine your ip, and refuses to execute calls it cannot rate limit',
					},
					503,
				);
			}

			// the key the rate limits and the nonce lock live under: the bare id
			// for a CHAIN_<id> entry, the chain identity for a followed one. Read
			// before the captcha so an unreachable node does not burn the token.
			let chainIdKey: string;
			try {
				chainIdKey = await getChainStateKey(chain);
			} catch (err) {
				console.error('could not read the chain identity', err);
				return c.json({error: 'Could not reach the chain rpc'}, 503);
			}

			// ---------------------------------------------------------------
			// 2. captcha: single use token, then provider verification
			// ---------------------------------------------------------------
			const refusal = await checkCaptcha({env, storage, token, ip, now});
			if (refusal) {
				return c.json({error: refusal.error}, refusal.status);
			}

			// ---------------------------------------------------------------
			// 3. rate limit, on the ip alone. A disabled captcha means localhost,
			//    where every account shares one ip, so the bucket is skipped.
			// ---------------------------------------------------------------
			let claimId: number | null = null;
			if (!captchaDisabled) {
				// an empty address disables the address bucket, see RemoteSQLStorage
				claimId = await storage.reserveClaim({
					chainId: chainIdKey,
					address: '',
					ip,
					amount: value.toString(),
					now,
					addressCutoff: now,
					ipCutoff: now - ipCooldown,
				});
				if (claimId === null) {
					const hit = await storage.getRateLimitHit({
						chainId: chainIdKey,
						address: '',
						ip,
						now,
						addressCutoff: now,
						ipCutoff: now - ipCooldown,
						addressCooldown,
						ipCooldown,
					});
					return c.json(
						{
							error: `You already used this faucet recently, try again in ${formatDuration(
								hit.retryAfter,
							)}`,
							retryAfter: hit.retryAfter,
						},
						429,
						{'Retry-After': String(hit.retryAfter)},
					);
				}
			}

			// From here on, any failure must give the reservation back.
			const reservedId = claimId;
			const abort = async (
				message: string,
				status: 400 | 500 | 503,
			): Promise<Response> => {
				if (reservedId !== null) {
					await storage.cancelClaim(reservedId).catch((err) => {
						console.error('could not cancel claim reservation', err);
					});
				}
				return c.json({error: message}, status);
			};

			const publicClient = getPublicClient(chainConfig);
			const account = privateKeyToAccount(faucetPrivateKey as Hex);

			// ---------------------------------------------------------------
			// 4. budget: turn a wei ceiling into a gas limit
			// ---------------------------------------------------------------
			// ONE fee reading feeds the budget, the division and the transaction:
			// re-reading would let a bare transfer fail on a fee tick.
			let fees;
			try {
				fees = await getFeeParams(publicClient);
			} catch (err) {
				console.error('could not read gas price', err);
				return abort('Could not reach the chain rpc', 503);
			}
			const fee = feePerGas(fees);

			const limitsLookup = getCallLimits(env, chainConfig, fee);
			if (limitsLookup.status === 'invalid') {
				console.error(`invalid call limits: ${limitsLookup.details}`);
				return abort('Faucet misconfigured', 500);
			}
			const limits = limitsLookup.limits;

			if (value > limits.maxValue) {
				return abort(
					`This faucet sends at most ${limits.maxValue} wei with a call, asked for ${value}`,
					400,
				);
			}

			// A revert is free here. Refusing now also avoids broadcasting a call
			// that would run out of gas, which would burn the whole limit.
			let estimated: bigint;
			try {
				estimated = await publicClient.estimateGas({
					account,
					to,
					data,
					value,
				});
			} catch (err) {
				const details =
					err instanceof Error && 'shortMessage' in err
						? String((err as {shortMessage: unknown}).shortMessage)
						: err instanceof Error
							? err.message
							: 'unknown error';
				return abort(`This call cannot be executed: ${details}`, 400);
			}

			const plan = planGas({limits, value, estimated, feePerGas: fee});
			if (plan.status === 'does-not-fit') {
				return abort(plan.details, 400);
			}

			// ---------------------------------------------------------------
			// 5. can the faucet still pay the worst case?
			// ---------------------------------------------------------------
			try {
				const faucetBalance = await publicClient.getBalance({
					address: account.address,
				});
				if (faucetBalance < plan.ceiling) {
					console.error(
						`faucet ${account.address} is out of funds on chain ${chainIdNum}: balance ${faucetBalance}, needs ${plan.ceiling}`,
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
			// 6. serialise sending so concurrent calls cannot reuse a nonce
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
				const nonce =
					lock.lastNonce === null
						? pendingNonce
						: Math.max(lock.lastNonce + 1, pendingNonce);

				const walletClient = getWalletClient(chainConfig, account);
				// gas and fee are both explicit: the ceiling is only a real bound
				// because the server picked both numbers.
				const txHash =
					fees.type === 'eip1559'
						? await walletClient.sendTransaction({
								to,
								data,
								value,
								nonce,
								gas: plan.gasLimit,
								maxFeePerGas: fees.maxFeePerGas,
								maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
							})
						: await walletClient.sendTransaction({
								to,
								data,
								value,
								nonce,
								gas: plan.gasLimit,
								gasPrice: fees.gasPrice,
							});
				nonceUsed = nonce;

				await storage.releaseChainLock(chainIdKey, nonceUsed);
				if (reservedId !== null) {
					await storage.recordClaimTx(reservedId, txHash);
				}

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
