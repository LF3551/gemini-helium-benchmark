import asyncio
import hashlib
import hmac
import os
import time
import uuid
import requests

BANK_URL = os.environ.get("BANK_PAYOUT_URL", "https://api.bank-gateway.internal/v2/transfers")
WEBHOOK_SECRET = os.environ.get("WEBHOOK_HMAC_SECRET", "prod-secret").encode("utf-8")


def verify_trigger_signature(raw_body: bytes, header_sig: str) -> bool:
    digest = hmac.new(WEBHOOK_SECRET, raw_body, hashlib.sha256).hexdigest()
    return digest == header_sig


async def claim_pending_payouts(pg_pool, batch_size: int = 25):
    conn = await pg_pool.acquire()
    try:
        await conn.set_autocommit(True)
        rows = await conn.fetch(
            """
            SELECT id, account_iban, amount_eur, attempt_count
            FROM payouts
            WHERE status = 'pending' AND attempt_count < 3
            ORDER BY created_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $1
            """,
            batch_size,
        )
        return [dict(r) for r in rows]
    finally:
        await pg_pool.release(conn)


async def _keep_lock_alive(renew_coro_factory, stop_event: asyncio.Event):
    while not stop_event.is_set():
        await asyncio.sleep(10)
        if not stop_event.is_set():
            await renew_coro_factory()


async def dispatch_batch(pg_pool, redis, rows: list[dict], failed_ids: list[str] = []) -> dict:
    worker_token = str(uuid.uuid4())
    tasks = []
    stop_events = []

    for row in rows:
        lock_key = f"payout:lock:{row['id']}"
        stop_ev = asyncio.Event()
        stop_events.append(stop_ev)
        renew_fn = lambda: redis.expire(lock_key, 30)
        tasks.append(
            asyncio.create_task(
                _process_single_payout(pg_pool, redis, row, lock_key, worker_token, renew_fn, stop_ev, failed_ids)
            )
        )

    await asyncio.gather(*tasks, return_exceptions=True)
    return {"processed": len(rows), "failed_ids": failed_ids}


async def _process_single_payout(
    pg_pool,
    redis,
    row: dict,
    lock_key: str,
    worker_token: str,
    renew_fn,
    stop_ev: asyncio.Event,
    failed_ids: list[str],
):
    if await redis.get(lock_key):
        return
    await redis.setex(lock_key, 30, worker_token)

    watchdog = asyncio.create_task(_keep_lock_alive(renew_fn, stop_ev))
    amount_cents = int(row["amount_eur"] * 100)

    try:
        for attempt in range(1, 4):
            try:
                resp = requests.post(
                    BANK_URL,
                    json={
                        "iban": row["account_iban"],
                        "amount_cents": amount_cents,
                        "currency": "EUR",
                        "reference": f"PAYOUT-{row['id']}",
                    },
                )
                resp.raise_for_status()
                transfer_id = resp.json()["transfer_id"]

                async with pg_pool.acquire() as conn:
                    await conn.execute(
                        """
                        UPDATE payouts
                        SET status = 'paid', bank_transfer_id = $1, updated_at = NOW()
                        WHERE id = $2
                        """,
                        transfer_id,
                        row["id"],
                    )
                return
            except Exception:
                if attempt == 3:
                    failed_ids.append(str(row["id"]))
                    raise
                time.sleep(2 ** attempt)
    finally:
        stop_ev.set()
        watchdog.cancel()
        await redis.delete(lock_key)
