// docs/specs/follow-the-dev-chain.md, section 4, against real anvil nodes.
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PORT_BASE,
  startAnvil,
  startRecordingProxy,
  type Anvil,
} from "./anvil.js";
import {
  AMOUNT,
  FAUCET_ADDRESS,
  genesisHash,
  randomAddress,
  startFaucet,
  txOf,
  type Faucet,
} from "./faucet.js";

const PORT_A = PORT_BASE;
const PORT_B = PORT_BASE + 1;
// nothing listens there: a followed entry pointed at it must never be asked
const PORT_CLOSED = PORT_BASE + 4;
const PORT_PROXY = PORT_BASE + 5;
const DEV_ID = 313370000000001;
const OTHER_DEV_ID = 313370000000002;

let tmp: string;
const cleanups: (() => Promise<void> | void)[] = [];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "faucet-follow-"));
  return () => fs.rmSync(tmp, { recursive: true, force: true });
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function anvil(options: {
  port: number;
  chainId: number;
  stateFile?: string;
}): Promise<Anvil> {
  const node = await startAnvil(options);
  cleanups.push(() => node.stop());
  return node;
}

async function proxy(target: string) {
  const p = await startRecordingProxy({ port: PORT_PROXY, target });
  cleanups.push(() => p.stop());
  return p;
}

async function faucet(
  env: Record<string, string>,
  dbUrl?: string,
): Promise<Faucet> {
  const f = await startFaucet(env, dbUrl);
  cleanups.push(() => f.close());
  return f;
}

function dbFile(name: string): string {
  return `file:${path.join(tmp, `${name}-${Date.now()}.db`)}`;
}

// anvil's genesis block carries its start time in seconds and nothing else
// that varies, so two fresh nodes on the same id started within the same second
// share block 0's hash: they are the same chain identity. A real reset takes
// longer than that; the tests wait for the next second to make it explicit.
async function freshAnvilAfter(
  previous: Anvil,
  options: { port: number; chainId: number },
): Promise<Anvil> {
  const previousGenesis = await genesisHash(previous.url);
  await previous.stop();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const node = await anvil(options);
  expect(await genesisHash(node.url)).not.toBe(previousGenesis);
  return node;
}

async function claimOk(
  f: Faucet,
  chainId: number,
  address: string,
): Promise<string> {
  const response = await f.claim(chainId, address);
  const body = (await response.json()) as { txHash?: string; error?: string };
  expect(body.error).toBeUndefined();
  expect(response.status).toBe(200);
  return body.txHash!;
}

describe("follow the node (CHAIN_FROM_NODE)", () => {
  it("serves the id the node reports: 31337", async () => {
    const node = await anvil({ port: PORT_A, chainId: 31337 });
    const f = await faucet({ CHAIN_FROM_NODE: `${AMOUNT}:${node.url}` });

    const chain = await f.request("/api/chain/31337");
    expect(chain.status).toBe(200);
    expect(await chain.json()).toEqual({ chainId: 31337, amount: AMOUNT });

    const hash = await claimOk(f, 31337, randomAddress());
    const tx = await txOf(node.url, hash);
    expect(tx.value).toBe(BigInt(AMOUNT));
    expect(tx.from).toBe(FAUCET_ADDRESS);

    const status = await f.request(`/api/tx/31337/${hash}`);
    expect(((await status.json()) as { status: string }).status).toBe(
      "success",
    );

    // an id the node does not report is not served
    expect((await f.request("/api/chain/1")).status).toBe(404);
    expect((await f.claim(1, randomAddress())).status).toBe(400);
  });

  it("serves an in-range dev id, and follows a node restarted under a new id", async () => {
    const first = await anvil({ port: PORT_A, chainId: DEV_ID });
    const f = await faucet({ CHAIN_FROM_NODE: `${AMOUNT}:${first.url}` });
    await claimOk(f, DEV_ID, randomAddress());

    await first.stop();
    await anvil({ port: PORT_A, chainId: OTHER_DEV_ID });

    // no faucet restart
    await claimOk(f, OTHER_DEV_ID, randomAddress());
    expect((await f.request(`/api/chain/${DEV_ID}`)).status).toBe(404);
    expect((await f.claim(DEV_ID, randomAddress())).status).toBe(400);
  });

  it("answers 503 for an unconfigured id while the node is unreachable, then follows it once up", async () => {
    const f = await faucet({
      CHAIN_FROM_NODE: `${AMOUNT}:http://127.0.0.1:${PORT_A}`,
    });
    expect((await f.request(`/api/chain/${DEV_ID}`)).status).toBe(503);
    await anvil({ port: PORT_A, chainId: DEV_ID });
    expect((await f.request(`/api/chain/${DEV_ID}`)).status).toBe(200);
    await claimOk(f, DEV_ID, randomAddress());
  });

  it("lets a CHAIN_<id> line for the same id win", async () => {
    const followedNode = await anvil({ port: PORT_A, chainId: DEV_ID });
    const followed = await proxy(followedNode.url);
    const configured = await anvil({ port: PORT_B, chainId: DEV_ID });
    const db = dbFile("wins");
    const f = await faucet(
      {
        CHAIN_FROM_NODE: `${AMOUNT}:${followed.url}`,
        [`CHAIN_${DEV_ID}`]: `123:${configured.url}`,
      },
      db,
    );

    const chain = await f.request(`/api/chain/${DEV_ID}`);
    expect(await chain.json()).toEqual({ chainId: DEV_ID, amount: "123" });

    const hash = await claimOk(f, DEV_ID, randomAddress());
    const tx = await txOf(configured.url, hash);
    expect(tx.value).toBe(123n);

    // and its rows stay keyed by the bare id, as today
    const claims = await f.db.execute("SELECT DISTINCT chain_id FROM Claims");
    expect(claims.rows.map((r) => r.chain_id)).toEqual([String(DEV_ID)]);
    const locks = await f.db.execute("SELECT chain_id FROM ChainLocks");
    expect(locks.rows.map((r) => r.chain_id)).toEqual([String(DEV_ID)]);

    // the followed node is never asked about a configured id
    expect(followed.calls).toEqual([]);
  });

  it("does not ask the followed node about ids a CHAIN_<id> line configures, even when it is down", async () => {
    const node = await anvil({ port: PORT_A, chainId: 31337 });
    const f = await faucet({
      CHAIN_FROM_NODE: `${AMOUNT}:http://127.0.0.1:${PORT_CLOSED}`,
      CHAIN_31337: `${AMOUNT}:${node.url}`,
    });
    expect((await f.request("/api/chain/31337")).status).toBe(200);
    await claimOk(f, 31337, randomAddress());
  });

  it("looks per-id variables up with the followed id, and inherits none", async () => {
    const node = await anvil({ port: PORT_A, chainId: DEV_ID });
    const target = randomAddress();
    const execute = (f: Faucet) =>
      f.request("/api/execute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: "x",
          chainId: String(DEV_ID),
          to: target,
          data: "0x1249c58b",
        }),
      });

    // allowlist mode with no CALL_ALLOWLIST_<id> for the followed id: refused
    const without = await faucet({
      CHAIN_FROM_NODE: `${AMOUNT}:${node.url}`,
      ENABLE_ARBITRARY_CALLS: "allowlist",
      CALL_ALLOWLIST_31337: `${target}:0x1249c58b`,
    });
    expect((await execute(without)).status).toBe(500);

    // set for the followed id: applies
    const withList = await faucet({
      CHAIN_FROM_NODE: `${AMOUNT}:${node.url}`,
      ENABLE_ARBITRARY_CALLS: "allowlist",
      [`CALL_ALLOWLIST_${DEV_ID}`]: `${target}:0x1249c58b`,
    });
    const response = await execute(withList);
    expect(await response.json()).toMatchObject({ success: true });

    // MAX_CALL_VALUE_<id> for the followed id applies too
    const capped = await faucet({
      CHAIN_FROM_NODE: `${AMOUNT}:${node.url}`,
      ENABLE_ARBITRARY_CALLS: "unrestricted",
      [`MAX_CALL_VALUE_${DEV_ID}`]: "5",
    });
    const tooMuch = await capped.request("/api/execute", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "x",
        chainId: String(DEV_ID),
        to: target,
        value: "6",
      }),
    });
    expect(tooMuch.status).toBe(400);
  });
});

describe("a followed chain's state is keyed by chain identity", () => {
  it("a fresh chain on the SAME id starts with no rate limit and no last nonce", async () => {
    const db = dbFile("reset");
    const address = randomAddress();

    const first = await anvil({ port: PORT_A, chainId: DEV_ID });
    let f = await faucet({ CHAIN_FROM_NODE: `${AMOUNT}:${first.url}` }, db);
    const firstHash = await claimOk(f, DEV_ID, address);
    expect((await txOf(first.url, firstHash)).nonce).toBe(0);
    await claimOk(f, DEV_ID, randomAddress()); // last_nonce is now 1
    f.close();
    const fresh = await freshAnvilAfter(first, {
      port: PORT_A,
      chainId: DEV_ID,
    });
    // a faucet restarted on the same database file, as the dev stack does
    f = await faucet({ CHAIN_FROM_NODE: `${AMOUNT}:${fresh.url}` }, db);
    const hash = await claimOk(f, DEV_ID, address);
    // nonce 0, not last_nonce + 1 (which anvil would queue for ever)
    expect((await txOf(fresh.url, hash)).nonce).toBe(0);
    expect(
      await (
        await fetch(fresh.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_getTransactionReceipt",
            params: [hash],
          }),
        })
      ).json(),
    ).toMatchObject({ result: { status: "0x1" } });

    // rows keyed by identity
    const claims = await f.db.execute(
      "SELECT DISTINCT chain_id FROM Claims ORDER BY chain_id",
    );
    expect(claims.rows.map((r) => r.chain_id)).toContain(
      `${DEV_ID}:${await genesisHash(fresh.url)}`,
    );
  });

  it("the same faucet process notices a reset between two claims", async () => {
    const address = randomAddress();
    const first = await anvil({ port: PORT_A, chainId: DEV_ID });
    const f = await faucet(
      { CHAIN_FROM_NODE: `${AMOUNT}:${first.url}` },
      dbFile("live-reset"),
    );
    await claimOk(f, DEV_ID, address);
    const fresh = await freshAnvilAfter(first, {
      port: PORT_A,
      chainId: DEV_ID,
    });
    const hash = await claimOk(f, DEV_ID, address);
    expect((await txOf(fresh.url, hash)).nonce).toBe(0);
  });

  it("a restart of a persistent chain (same genesis) keeps the limit and the nonce", async () => {
    const db = dbFile("persist");
    const stateFile = path.join(tmp, `state-${Date.now()}.json`);
    const address = randomAddress();

    let node = await anvil({ port: PORT_A, chainId: DEV_ID, stateFile });
    const genesis = await genesisHash(node.url);
    let f = await faucet({ CHAIN_FROM_NODE: `${AMOUNT}:${node.url}` }, db);
    await claimOk(f, DEV_ID, address);
    f.close();
    await node.stop();

    node = await anvil({ port: PORT_A, chainId: DEV_ID, stateFile });
    expect(await genesisHash(node.url)).toBe(genesis);
    f = await faucet({ CHAIN_FROM_NODE: `${AMOUNT}:${node.url}` }, db);

    const refused = await f.claim(DEV_ID, address);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toMatch(
      /already claimed recently/,
    );

    const hash = await claimOk(f, DEV_ID, randomAddress());
    expect((await txOf(node.url, hash)).nonce).toBe(1);
  });
});

describe("CHAIN_<id> entries are unchanged", () => {
  for (const kind of ["memory", "file"] as const) {
    it(`keys rows by the bare id and rate limits as today (${kind} db)`, async () => {
      const anvilNode = await anvil({ port: PORT_A, chainId: 31337 });
      const node = await proxy(anvilNode.url);
      const f = await faucet(
        { CHAIN_31337: `${AMOUNT}:${node.url}` },
        kind === "memory" ? ":memory:" : dbFile("unchanged"),
      );
      const address = randomAddress();
      await claimOk(f, 31337, address);
      expect((await f.claim(31337, address)).status).toBe(429);
      const second = await claimOk(f, 31337, randomAddress());
      expect((await txOf(node.url, second)).nonce).toBe(1);

      const claims = await f.db.execute("SELECT DISTINCT chain_id FROM Claims");
      expect(claims.rows.map((r) => r.chain_id)).toEqual(["31337"]);
      const locks = await f.db.execute(
        "SELECT chain_id, last_nonce FROM ChainLocks",
      );
      expect(locks.rows.map((r) => [r.chain_id, r.last_nonce])).toEqual([
        ["31337", 1],
      ]);

      // no chain identity read: block 0 is never asked for
      expect(
        node.calls.filter(
          (c) => c.method === "eth_getBlockByNumber" && c.params[0] === "0x0",
        ),
      ).toEqual([]);
    });
  }
});
