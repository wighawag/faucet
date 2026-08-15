import {describe, it, expect, beforeEach} from 'vitest';
import {env} from 'cloudflare:test';
import {RemoteD1} from 'remote-sql-d1';
import {RemoteSQLStorage} from 'faucet-server-app';

function getStorage() {
	return new RemoteSQLStorage(new RemoteD1(env.DB));
}

const address = `0x${'11'.repeat(20)}`;
const other = `0x${'22'.repeat(20)}`;

describe('storage', () => {
	beforeEach(async () => {
		// setup is idempotent, it must be safe to run on an already migrated db
		await getStorage().setup();
		const db = new RemoteD1(env.DB);
		await db.batch([
			db.prepare('DELETE FROM Claims;'),
			db.prepare('DELETE FROM UsedTokens;'),
			db.prepare('DELETE FROM ChainLocks;'),
		]);
	});

	it('burns a captcha token only once', async () => {
		const storage = getStorage();
		expect(await storage.burnToken('hash-a', 1000)).toBe(true);
		expect(await storage.burnToken('hash-a', 1000)).toBe(false);
		expect(await storage.burnToken('hash-b', 1000)).toBe(true);
	});

	it('reserves a claim once per address within the cooldown', async () => {
		const storage = getStorage();
		const now = 10_000;
		const params = {
			chainId: '11155111',
			address,
			ip: '1.2.3.4',
			amount: '1',
			now,
			addressCutoff: now - 3600,
			ipCutoff: now - 3600,
		};

		expect(await storage.reserveClaim(params)).not.toBe(null);
		expect(await storage.reserveClaim(params)).toBe(null);

		// a different address on the same ip is blocked too
		expect(await storage.reserveClaim({...params, address: other})).toBe(null);

		// same address from another ip is still blocked
		expect(await storage.reserveClaim({...params, ip: '5.6.7.8'})).toBe(null);

		// another address and ip goes through
		expect(
			await storage.reserveClaim({...params, address: other, ip: '5.6.7.8'}),
		).not.toBe(null);

		// past the cooldown it is allowed again
		expect(
			await storage.reserveClaim({
				...params,
				now: now + 7200,
				addressCutoff: now + 7200 - 3600,
				ipCutoff: now + 7200 - 3600,
			}),
		).not.toBe(null);
	});

	it('skips the ip bucket when the ip is unknown', async () => {
		const storage = getStorage();
		const now = 10_000;
		const params = {
			chainId: '11155111',
			address,
			ip: '',
			amount: '1',
			now,
			addressCutoff: now - 3600,
			ipCutoff: now - 3600,
		};
		expect(await storage.reserveClaim(params)).not.toBe(null);
		expect(await storage.reserveClaim({...params, address: other})).not.toBe(
			null,
		);
	});

	it('skips the address bucket when the address is unknown', async () => {
		// /api/execute reserves with an empty address, because its `to` is a
		// shared contract and would lock out every other caller. Without the
		// `address <> ''` guard all such rows collide with each other instead.
		const storage = getStorage();
		const now = 10_000;
		const params = {
			chainId: '11155111',
			address: '',
			ip: '1.2.3.4',
			amount: '1',
			now,
			addressCutoff: now,
			ipCutoff: now - 3600,
		};
		expect(await storage.reserveClaim(params)).not.toBe(null);

		// the ip bucket still applies
		expect(await storage.reserveClaim(params)).toBe(null);

		// but another ip is free, rather than colliding on the empty address
		expect(await storage.reserveClaim({...params, ip: '5.6.7.8'})).not.toBe(
			null,
		);

		// and a normal claim is unaffected by those rows
		expect(
			await storage.reserveClaim({
				...params,
				address,
				ip: '9.9.9.9',
				addressCutoff: now - 3600,
			}),
		).not.toBe(null);
	});

	it('calls an empty address hit an ip hit, not an address hit', async () => {
		const storage = getStorage();
		const now = 10_000;
		const cooldown = 3600;
		await storage.reserveClaim({
			chainId: '11155111',
			address: '',
			ip: '1.2.3.4',
			amount: '1',
			now,
			addressCutoff: now,
			ipCutoff: now - cooldown,
		});

		const hit = await storage.getRateLimitHit({
			chainId: '11155111',
			address: '',
			ip: '1.2.3.4',
			now: now + 600,
			addressCutoff: now + 600,
			ipCutoff: now + 600 - cooldown,
			addressCooldown: 99999,
			ipCooldown: cooldown,
		});
		// both are '', so a naive equality check would report 'address' here and
		// then quote the wrong cooldown back to the caller
		expect(hit.reason).toBe('ip');
		expect(hit.retryAfter).toBe(cooldown - 600);
	});

	it('reports which bucket was hit and when to retry', async () => {
		const storage = getStorage();
		const now = 10_000;
		const cooldown = 3600;
		await storage.reserveClaim({
			chainId: '11155111',
			address,
			ip: '1.2.3.4',
			amount: '1',
			now,
			addressCutoff: now - cooldown,
			ipCutoff: now - cooldown,
		});

		const hit = await storage.getRateLimitHit({
			chainId: '11155111',
			address: other,
			ip: '1.2.3.4',
			now: now + 600,
			addressCutoff: now + 600 - cooldown,
			ipCutoff: now + 600 - cooldown,
			addressCooldown: cooldown,
			ipCooldown: cooldown,
		});
		expect(hit.reason).toBe('ip');
		expect(hit.retryAfter).toBe(cooldown - 600);
	});

	it('frees the slot when a claim is cancelled', async () => {
		const storage = getStorage();
		const now = 10_000;
		const params = {
			chainId: '11155111',
			address,
			ip: '1.2.3.4',
			amount: '1',
			now,
			addressCutoff: now - 3600,
			ipCutoff: now - 3600,
		};
		const id = await storage.reserveClaim(params);
		expect(id).not.toBe(null);
		await storage.cancelClaim(id!);
		expect(await storage.reserveClaim(params)).not.toBe(null);
	});

	it('lets a single claim hold the chain lock', async () => {
		const storage = getStorage();
		const now = 10_000;

		const first = await storage.acquireChainLock('11155111', now, now + 30);
		expect(first.acquired).toBe(true);
		expect(first.lastNonce).toBe(null);

		const second = await storage.acquireChainLock('11155111', now, now + 30);
		expect(second.acquired).toBe(false);

		// another chain is independent
		expect(
			(await storage.acquireChainLock('31337', now, now + 30)).acquired,
		).toBe(true);

		await storage.releaseChainLock('11155111', 7);
		const third = await storage.acquireChainLock('11155111', now, now + 30);
		expect(third.acquired).toBe(true);
		expect(third.lastNonce).toBe(7);
	});

	it('expires a stale chain lock', async () => {
		const storage = getStorage();
		const now = 10_000;
		await storage.acquireChainLock('11155111', now, now + 30);
		// a request that died without releasing: the lock times out
		expect(
			(await storage.acquireChainLock('11155111', now + 31, now + 61)).acquired,
		).toBe(true);
	});
});
