import {RemoteSQL} from 'remote-sql';
import schema from '../schema/ts/db.sql.js';

export type ClaimRow = {
	id: number;
	chain_id: string;
	address: string;
	ip: string;
	amount: string;
	tx_hash: string | null;
	claimed_at: number;
};

export type ChainLockAcquisition = {
	acquired: boolean;
	// last nonce this faucet is known to have used on that chain, if any
	lastNonce: number | null;
};

export type RateLimitHit = {
	// which bucket was hit
	reason: 'address' | 'ip';
	// seconds the caller has to wait before trying again
	retryAfter: number;
};

// A statement chunk that only contains comments cannot be executed on its own.
function isExecutable(statement: string): boolean {
	return statement
		.split('\n')
		.some((line) => line.trim().length > 0 && !line.trim().startsWith('--'));
}

export class RemoteSQLStorage {
	constructor(protected db: RemoteSQL) {}

	// ------------------------------------------------------------------------
	// schema
	// ------------------------------------------------------------------------

	// Idempotent: every statement in db.sql is a CREATE ... IF NOT EXISTS.
	async setup(): Promise<void> {
		const statements = schema
			.split(';')
			.map((v) => v.trim())
			.filter((v) => v.length > 0 && isExecutable(v))
			.map((v) => this.db.prepare(`${v};`));
		await this.db.batch(statements);
	}

	// ------------------------------------------------------------------------
	// captcha token replay protection
	// ------------------------------------------------------------------------

	// Burns a captcha token. Returns false when that token was already used,
	// which means the request is a replay of an earlier successful verification.
	async burnToken(tokenHash: string, now: number): Promise<boolean> {
		const {results} = await this.db
			.prepare(
				`INSERT INTO UsedTokens (token_hash, used_at) VALUES (?, ?)
				 ON CONFLICT (token_hash) DO NOTHING
				 RETURNING token_hash;`,
			)
			.bind(tokenHash, now)
			.all<{token_hash: string}>();
		return results.length > 0;
	}

	// ------------------------------------------------------------------------
	// rate limiting
	// ------------------------------------------------------------------------

	// Atomically reserves a claim slot: the row is only inserted when no recent
	// claim exists for that address or that ip. A single INSERT ... SELECT
	// WHERE NOT EXISTS statement is atomic in SQLite, so two concurrent requests
	// cannot both reserve. An empty `ip` disables the ip bucket, and an empty
	// `address` disables the address bucket (used by /api/execute, whose `to` is
	// a shared contract and so cannot be a rate limiting key: without the
	// `address <> ''` guard every such row would collide with every other one
	// and the first call would lock out every caller for a whole cooldown).
	async reserveClaim(params: {
		chainId: string;
		address: string;
		ip: string;
		amount: string;
		now: number;
		addressCutoff: number;
		ipCutoff: number;
	}): Promise<number | null> {
		const {chainId, address, ip, amount, now, addressCutoff, ipCutoff} = params;
		const {results} = await this.db
			.prepare(
				`INSERT INTO Claims (chain_id, address, ip, amount, claimed_at)
				 SELECT ?, ?, ?, ?, ?
				 WHERE NOT EXISTS (
					SELECT 1 FROM Claims
					WHERE chain_id = ?
					AND (
						(address <> '' AND address = ? AND claimed_at > ?)
						OR (ip <> '' AND ip = ? AND claimed_at > ?)
					)
				 )
				 RETURNING id;`,
			)
			.bind(
				chainId,
				address,
				ip,
				amount,
				now,
				chainId,
				address,
				addressCutoff,
				ip,
				ipCutoff,
			)
			.all<{id: number}>();
		if (results.length === 0) {
			return null;
		}
		return results[0].id;
	}

	// Only called when reserveClaim returned null, to explain why.
	async getRateLimitHit(params: {
		chainId: string;
		address: string;
		ip: string;
		now: number;
		addressCutoff: number;
		ipCutoff: number;
		addressCooldown: number;
		ipCooldown: number;
	}): Promise<RateLimitHit> {
		const {
			chainId,
			address,
			ip,
			now,
			addressCutoff,
			ipCutoff,
			addressCooldown,
			ipCooldown,
		} = params;
		const {results} = await this.db
			.prepare(
				`SELECT address, ip, claimed_at FROM Claims
				 WHERE chain_id = ?
				 AND (
					(address <> '' AND address = ? AND claimed_at > ?)
					OR (ip <> '' AND ip = ? AND claimed_at > ?)
				 )
				 ORDER BY claimed_at DESC LIMIT 1;`,
			)
			.bind(chainId, address, addressCutoff, ip, ipCutoff)
			.all<{address: string; ip: string; claimed_at: number}>();

		if (results.length === 0) {
			// the offending claim expired between the two queries, ask for an immediate retry
			return {reason: 'address', retryAfter: 1};
		}
		const row = results[0];
		// `address !== ''` matters: an /api/execute row also has an empty address,
		// so a plain `row.address === address` would call an ip hit an address hit
		// and report the wrong cooldown.
		const matchedAddress = address !== '' && row.address === address;
		const cooldown = matchedAddress ? addressCooldown : ipCooldown;
		const retryAfter = Math.max(1, row.claimed_at + cooldown - now);
		return {reason: matchedAddress ? 'address' : 'ip', retryAfter};
	}

	// Releases a reservation when the claim ended up not being dispensed.
	async cancelClaim(id: number): Promise<void> {
		await this.db.prepare(`DELETE FROM Claims WHERE id = ?;`).bind(id).all();
	}

	async recordClaimTx(id: number, txHash: string): Promise<void> {
		await this.db
			.prepare(`UPDATE Claims SET tx_hash = ? WHERE id = ?;`)
			.bind(txHash, id)
			.all();
	}

	// ------------------------------------------------------------------------
	// per chain send lock (nonce serialisation)
	// ------------------------------------------------------------------------

	// Takes the per chain lock so only one claim at a time picks a nonce.
	// The lock is time boxed, so a crashed request cannot wedge the faucet.
	async acquireChainLock(
		chainId: string,
		now: number,
		lockedUntil: number,
	): Promise<ChainLockAcquisition> {
		await this.db
			.prepare(
				`INSERT INTO ChainLocks (chain_id, locked_until, last_nonce)
				 VALUES (?, 0, NULL)
				 ON CONFLICT (chain_id) DO NOTHING;`,
			)
			.bind(chainId)
			.all();

		const {results} = await this.db
			.prepare(
				`UPDATE ChainLocks SET locked_until = ?
				 WHERE chain_id = ? AND locked_until < ?
				 RETURNING last_nonce;`,
			)
			.bind(lockedUntil, chainId, now)
			.all<{last_nonce: number | null}>();

		if (results.length === 0) {
			return {acquired: false, lastNonce: null};
		}
		return {acquired: true, lastNonce: results[0].last_nonce ?? null};
	}

	async releaseChainLock(
		chainId: string,
		nonceUsed?: number | null,
	): Promise<void> {
		if (typeof nonceUsed === 'number') {
			await this.db
				.prepare(
					`UPDATE ChainLocks SET locked_until = 0, last_nonce = ? WHERE chain_id = ?;`,
				)
				.bind(nonceUsed, chainId)
				.all();
		} else {
			await this.db
				.prepare(`UPDATE ChainLocks SET locked_until = 0 WHERE chain_id = ?;`)
				.bind(chainId)
				.all();
		}
	}

	// ------------------------------------------------------------------------
	// housekeeping
	// ------------------------------------------------------------------------

	async cleanup(tokenCutoff: number, claimCutoff: number): Promise<void> {
		await this.db.batch([
			this.db
				.prepare(`DELETE FROM UsedTokens WHERE used_at < ?;`)
				.bind(tokenCutoff),
			this.db
				.prepare(`DELETE FROM Claims WHERE claimed_at < ?;`)
				.bind(claimCutoff),
		]);
	}
}
