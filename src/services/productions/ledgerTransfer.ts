import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../../config/database.js";
import { InsufficientFundsError, AccountNotFoundError } from "../../domain/errors.js";

export interface LedgerTransferInput {
    sourceAccountId: string,
    targetAccountId: string,
    amount: bigint,
    /** Identifies the client's request. The same key is only ever recorded once. */
    idempotencyKey?: string
}

export interface TransferResult {
    transactionId: string,
    sourceBalance: bigint,
    targetBalance: bigint
}

export interface LedgerTransferResult extends TransferResult {
    /** True when this key was already recorded, so no money moved this time. */
    isReplay: boolean
}

async function findRecordedTransfer(client: PoolClient, idempotencyKey: string): Promise<TransferResult> {
    const res = await client.query<{ id: string; direction: string; balance_after: string | null }>(
        `SELECT t.id, e.direction, e.balance_after
        FROM transactions t JOIN ledger_entries e ON e.transaction_id = t.id
        WHERE t.idempotency_key = $1`,
        [idempotencyKey]
    )

    const debit = res.rows.find((r) => r.direction === 'DEBIT');
    const credit = res.rows.find((r) => r.direction === 'CREDIT');

    if(!debit?.balance_after || !credit?.balance_after){
        throw new Error(`Recorded transfer for key "${idempotencyKey}" is incomplete`);
    }

    return {
        transactionId: debit.id,
        sourceBalance: BigInt(debit.balance_after),
        targetBalance: BigInt(credit.balance_after)
    }
}

export async function executeLedgerTransfer(input: LedgerTransferInput): Promise<LedgerTransferResult>{
    if(input.amount <= 0n){
        throw new Error('Transfer amount must be positive');
    }

    if(input.sourceAccountId === input.targetAccountId){
        throw new Error('Cannot transfer to the same account');
    }

    const idempotencyKey = input.idempotencyKey ?? randomUUID();
    const client = await pool.connect();
    let connectionError: Error | undefined;

    try {
        await client.query('BEGIN');

        //Step 1 : record the key first. A concurrent request with the same key waits here until
        //this transaction ends, and holds no account locks while it waits
        const transactionRes = await client.query<{id: string}>(
            `INSERT INTO transactions (idempotency_key, status, amount) VALUES ($1, 'COMPLETED', $2)
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING id`,
            [idempotencyKey, input.amount.toString()]
        )

        if(transactionRes.rows.length === 0){
            const recorded = await findRecordedTransfer(client, idempotencyKey);
            await client.query('COMMIT');
            return { ...recorded, isReplay: true };
        }

        const transactionId = transactionRes.rows[0].id;

        //Step 2 : deterministic row-level locking & prevent race condition
        const lockedRes = await client.query<{ id: string; balance: string }>(
            'SELECT id, balance FROM accounts WHERE id IN ($1,$2) ORDER BY id ASC FOR UPDATE',
            [input.sourceAccountId, input.targetAccountId]
        )

        if(lockedRes.rows.length !== 2){
            throw new AccountNotFoundError('One or both accounts not found')
        }

        const sourceRow = lockedRes.rows.find((r) => r.id === input.sourceAccountId);
        const targetRow = lockedRes.rows.find((r) => r.id === input.targetAccountId)

        if(!sourceRow || !targetRow){
            throw new AccountNotFoundError('Account Mapping Failed!');
        }

        const currentSourceBalance = BigInt(sourceRow.balance);
        const currentTargetBalance = BigInt(targetRow.balance);

        if(currentSourceBalance < input.amount){
            throw new InsufficientFundsError(currentSourceBalance, input.amount)
        }

        const newSourceBalance = currentSourceBalance - input.amount;
        const newTargetBalance = currentTargetBalance + input.amount;

        //Step 3 : create and insert double-entry ledger (debit,credit)
        await client.query(
            `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount, balance_after)
            VALUES ($1, $2, 'DEBIT', $4, $5), ($1, $3, 'CREDIT', $4, $6)`,
            [
                transactionId,
                input.sourceAccountId,
                input.targetAccountId,
                input.amount.toString(),
                newSourceBalance.toString(),
                newTargetBalance.toString()
            ]
        )

        //Step 4 : update both source and target account's balance
        await client.query(
            `UPDATE accounts SET balance = $1 WHERE id = $2`,
            [newSourceBalance.toString(), input.sourceAccountId]
        )

        await client.query(
            `UPDATE accounts SET balance = $1 WHERE id = $2`,
            [newTargetBalance.toString(), input.targetAccountId]
        )

        await client.query('COMMIT');

        return {
            transactionId,
            sourceBalance: newSourceBalance,
            targetBalance: newTargetBalance,
            isReplay: false
        }
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch (rollbackError) {
            //the connection is unusable, so drop it instead of returning it to the pool
            connectionError = rollbackError as Error;
        }
        throw error;
    }finally{
        client.release(connectionError)
    }
}