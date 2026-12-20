import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { pool } from '../src/config/database.js';
import { redis } from '../src/config/redis.js';
import { executeIdempotentTransfer } from '../src/services/productions/idempotentTransfer.js';
import { executeLedgerTransfer } from '../src/services/productions/ledgerTransfer.js';

describe('Retry Safety Test (Redis and commit failures)', () => {
  let aliceId: string;
  let bobId: string;

  beforeEach(async () => {
    await pool.query('DELETE FROM ledger_entries;');
    await pool.query('DELETE FROM transactions;');
    await pool.query('DELETE FROM accounts;');
    await redis.flushdb();

    const res = await pool.query<{ id: string; owner_name: string }>(
      `INSERT INTO accounts (owner_name, balance) VALUES ('Alice', 10000), ('Bob', 0) RETURNING id, owner_name;`
    );
    aliceId = res.rows.find((r) => r.owner_name === 'Alice')!.id;
    bobId = res.rows.find((r) => r.owner_name === 'Bob')!.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  const transferInput = (idempotencyKey: string) => ({
    sourceAccountId: aliceId,
    targetAccountId: bobId,
    amount: 2000n,
    idempotencyKey,
  });

  const balanceOf = async (id: string) => {
    const res = await pool.query<{ balance: string }>('SELECT balance FROM accounts WHERE id = $1;', [id]);
    return BigInt(res.rows[0].balance);
  };

  it('does not charge twice when Redis loses the key after a transfer commits', async () => {
    const key = randomUUID();
    const first = await executeIdempotentTransfer(transferInput(key));

    await redis.flushdb();
    const retry = await executeIdempotentTransfer(transferInput(key));

    expect(await balanceOf(aliceId)).toBe(8000n);
    expect(retry.isCachedReplay).toBe(true);
    expect(retry.result).toEqual(first.result);
  });

  it('returns the original balances on replay, even after later transfers', async () => {
    const key = randomUUID();
    const first = await executeIdempotentTransfer(transferInput(key));
    await executeIdempotentTransfer(transferInput(randomUUID()));

    await redis.flushdb();
    const retry = await executeIdempotentTransfer(transferInput(key));

    expect(retry.result).toEqual(first.result);
    expect(await balanceOf(aliceId)).toBe(6000n);
  });

  it('reports success when the transfer commits but caching the result fails', async () => {
    const key = randomUUID();
    const originalSet = redis.set.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(redis, 'set').mockImplementation(((...args: unknown[]) =>
      String(args[1]).includes('COMPLETED')
        ? Promise.reject(new Error('Redis unavailable'))
        : originalSet(...args)) as never);

    const first = await executeIdempotentTransfer(transferInput(key));
    expect(first.isCachedReplay).toBe(false);

    vi.restoreAllMocks();
    await redis.flushdb(); // the short claim expires
    const retry = await executeIdempotentTransfer(transferInput(key));

    expect(retry.result.transactionId).toBe(first.result.transactionId);
    expect(await balanceOf(aliceId)).toBe(8000n);
  });

  it('claims a key only briefly, so a crash does not block retries for long', async () => {
    const key = randomUUID();
    const setSpy = vi.spyOn(redis, 'set');
    await executeIdempotentTransfer(transferInput(key));

    const claim = setSpy.mock.calls.find((args) => String(args[1]).includes('IN_PROGRESS'))!;
    expect(Number(claim[3 as never])).toBeLessThanOrEqual(60);
  });

  it('lets a failed transfer be retried with the same key', async () => {
    const key = randomUUID();
    await expect(executeIdempotentTransfer({ ...transferInput(key), amount: 15000n })).rejects.toThrow(
      'Insufficient funds'
    );

    await pool.query('UPDATE accounts SET balance = 20000 WHERE id = $1;', [aliceId]);
    const retry = await executeIdempotentTransfer({ ...transferInput(key), amount: 15000n });

    expect(retry.isCachedReplay).toBe(false);
    expect(await balanceOf(aliceId)).toBe(5000n);
  });

  it('records one transfer when PostgreSQL receives the same key many times at once', async () => {
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => executeLedgerTransfer(transferInput(key)))
    );

    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(await balanceOf(aliceId)).toBe(8000n);
  });

  it('rejects when PostgreSQL fails to commit', async () => {
    const client = await pool.connect();
    const originalQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
      if (args[0] !== 'COMMIT') return originalQuery(...args);
      const failure = Promise.reject(new Error('Commit failed'));
      failure.catch(() => {}); // keep an unawaited rejection from stopping the test run
      return failure;
    }) as never);
    vi.spyOn(pool, 'connect').mockImplementation((() => Promise.resolve(client)) as never);

    await expect(executeLedgerTransfer(transferInput(randomUUID()))).rejects.toThrow('Commit failed');

    vi.restoreAllMocks();
    expect(await balanceOf(aliceId)).toBe(10000n);
  });
});
