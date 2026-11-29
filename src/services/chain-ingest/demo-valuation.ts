import { sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { SOL_MINT } from "../helius-parser";
import { demoPrice } from "../market-data/demo-replay";

export async function repriceDemoChain(tx: Pick<Db, "execute">) {
  const minutes = await tx.execute<{ time: string }>(sql`
    select distinct time / 60 * 60 as time from chain_trades where source = 'demo'
  `);
  if (!minutes.length) return;
  const prices = minutes.map(({ time }) => ({ time, price: demoPrice(SOL_MINT, Number(time)) }));
  const [result] = await tx.execute<{ changed: boolean }>(sql`
    with quotes as (
      select * from jsonb_to_recordset(${JSON.stringify(prices)}::jsonb) as quote(time bigint, price float8)
    ), valued as (
      select t.signature, t.event_index,
        (t.sol_amount_lamports::float8 / 1e9) * q.price as amount,
        ((t.sol_amount_lamports::float8 / 1e9) * q.price)
          / (t.token_amount_raw::float8 / power(10::float8, token.decimals)) as price
      from chain_trades t
      join quotes q on q.time = t.time / 60 * 60
      join chain_tokens token on token.source = t.source and token.mint = t.mint
      where t.source = 'demo'
    ), changed as (
      update chain_trades t set amount_usd = v.amount, price_usd = v.price
      from valued v
      where t.source = 'demo' and t.signature = v.signature and t.event_index = v.event_index
        and (t.amount_usd, t.price_usd) is distinct from (v.amount, v.price)
      returning 1
    )
    select exists(select 1 from changed) as changed
  `);
  if (!result?.changed) return;
  await tx.execute(sql`
    update chain_tokens token set price_usd = t.price_usd
    from chain_trades t
    where token.source = 'demo' and t.source = token.source and t.mint = token.mint
      and t.order_key = token.last_trade_key and token.price_usd is distinct from t.price_usd
  `);
  await tx.execute(sql`
    with candles as (
      select mint, time / 60 * 60 as bucket, max(price_usd) as high, min(price_usd) as low,
        sum(amount_usd) as volume,
        (array_agg(price_usd order by time, order_key))[1] as open,
        (array_agg(price_usd order by time desc, order_key desc))[1] as close
      from chain_trades where source = 'demo' group by mint, bucket
    )
    update chain_candles_1m c set
      open = v.open, high = v.high, low = v.low, close = v.close, volume = v.volume
    from candles v where c.source = 'demo' and c.mint = v.mint and c.time = v.bucket
      and (c.open, c.high, c.low, c.close, c.volume) is distinct from (v.open, v.high, v.low, v.close, v.volume)
  `);
}
