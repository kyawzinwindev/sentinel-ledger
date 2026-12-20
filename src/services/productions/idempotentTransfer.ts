import { redis } from "../../config/redis.js";
import { executeLedgerTransfer, LedgerTransferInput, LedgerTransferResult, TransferResult } from "./ledgerTransfer.js";

//short, so a crashed request does not block retries for long. If it expires while a transfer is
//still running, the unique key in PostgreSQL still prevents a second charge
const CLAIM_TTL_SECONDS = 30;
const RESULT_TTL_SECONDS = 86400; //24hours

export class DuplicateRequestInProgressError extends Error {
    constructor(key: string){
        super(`Request with idempotency key "${key}" is currently being processed`);
        this.name = 'DuplicateRequestInProgressError';
    }
}

export interface IdempotentTransferInput extends LedgerTransferInput{
    idempotencyKey: string;
}

interface CachedIdempotencyRecord {
    status: 'IN_PROGRESS' | 'COMPLETED',
    response?: {
        transactionId: string;
        sourceBalance: string;
        targetBalance: string;
    }
}

export async function executeIdempotentTransfer(
    input: IdempotentTransferInput
): Promise<{result: TransferResult; isCachedReplay: boolean}> {
    const redisKey = `idempotency:transfer:${input.idempotencyKey}`;

    const initialRecord: CachedIdempotencyRecord = { status: 'IN_PROGRESS'};

    //check the key whether existed or not
    const acquired = await redis.set(
        redisKey,
        JSON.stringify(initialRecord),
        'EX',
        CLAIM_TTL_SECONDS,
        'NX'
    )

    //return result from the cache for duplicate request
    if(!acquired) {
        const existingRaw = await redis.get(redisKey);
        if(existingRaw) {
            const existing: CachedIdempotencyRecord = JSON.parse(existingRaw);

            if(existing.status === 'IN_PROGRESS'){
                throw new DuplicateRequestInProgressError(input.idempotencyKey);
            }

            if(existing.status === 'COMPLETED' && existing.response){
                return {
                    result: {
                        transactionId: existing.response.transactionId,
                        sourceBalance: BigInt(existing.response.sourceBalance),
                        targetBalance: BigInt(existing.response.targetBalance)
                    },
                    isCachedReplay: true,
                }
            }
        }
    }

    //if key or request is new to redis, do the postgreSql ledger transfer
    let transfer: LedgerTransferResult;
    try {
        transfer = await executeLedgerTransfer(input);
    } catch (error) {
        //release the claim so the client can retry. If this fails, the claim expires on its own
        await redis.del(redisKey).catch((redisError) => {
            console.error('Could not release idempotency key:', redisError);
        });
        throw error;
    }

    const { isReplay, ...result } = transfer;
    const completedRecord: CachedIdempotencyRecord = {
        status: 'COMPLETED',
        response: {
            transactionId: result.transactionId,
            sourceBalance: result.sourceBalance.toString(),
            targetBalance: result.targetBalance.toString()
        }
    }

    //the money has already moved, so a caching failure must not be reported as a failed transfer
    try {
        await redis.set(
            redisKey,
            JSON.stringify(completedRecord),
            'EX',
            RESULT_TTL_SECONDS
        )
    } catch (redisError) {
        console.error('Could not cache transfer result:', redisError);
    }

    return { result, isCachedReplay: isReplay };
}
