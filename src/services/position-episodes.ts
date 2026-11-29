import { decimal, divide, formatDecimal } from "../lib/decimal";
import type { Trade } from "../models";

export interface PositionEpisode {
  id: string;
  mint: string;
  openedAt: Date;
  closedAt: Date | null;
  quantity: bigint;
  costBasis: bigint;
  invested: bigint;
  bought: bigint;
  realizedProceeds: bigint;
  realizedPnl: bigint;
  realizedByFill: Map<string, bigint>;
  fills: Trade[];
}

function orderedFills(trades: Trade[]) {
  const haveSlots = trades.every((trade) => trade.slot !== null);
  return trades.toSorted(
    (a, b) =>
      (haveSlots ? a.slot! - b.slot! : a.executedAt.getTime() - b.executedAt.getTime()) ||
      (a.slot ?? Number.MAX_SAFE_INTEGER) - (b.slot ?? Number.MAX_SAFE_INTEGER) ||
      (a.transactionIndex ?? Number.MAX_SAFE_INTEGER) - (b.transactionIndex ?? Number.MAX_SAFE_INTEGER) ||
      (a.eventIndex ?? Number.MAX_SAFE_INTEGER) - (b.eventIndex ?? Number.MAX_SAFE_INTEGER) ||
      a.executedAt.getTime() - b.executedAt.getTime() ||
      (a.fillSequence < b.fillSequence ? -1 : a.fillSequence > b.fillSequence ? 1 : 0) ||
      a.id.localeCompare(b.id),
  );
}

export function positionEpisodes(trades: Trade[]) {
  const episodes: PositionEpisode[] = [];
  const open = new Map<string, PositionEpisode>();
  function applyFill(trade: Trade) {
    let position = open.get(trade.mint);
    const amount = decimal(trade.tokenAmount);
    const usd = decimal(trade.quoteAmountUsd);
    if (amount <= 0n) return;
    if (trade.side === "buy") {
      if (!position) {
        position = {
          id: trade.id,
          mint: trade.mint,
          openedAt: trade.executedAt,
          closedAt: null,
          quantity: 0n,
          costBasis: 0n,
          invested: 0n,
          bought: 0n,
          realizedProceeds: 0n,
          realizedPnl: 0n,
          realizedByFill: new Map(),
          fills: [],
        };
        episodes.push(position);
        open.set(trade.mint, position);
      }
      position.quantity += amount;
      position.costBasis += usd;
      position.invested += usd;
      position.bought += amount;
    } else {
      if (!position) return;
      let sold = amount;
      if (sold > position.quantity) sold = position.quantity;
      const proceeds = (usd * sold) / amount;
      const weightedBasis = (position.costBasis * sold) / position.quantity;
      const realized =
        trade.realizedPnlUsd === null ? proceeds - weightedBasis : decimal(trade.realizedPnlUsd);
      const impliedBasis = proceeds - realized;
      const basis =
        sold === position.quantity || impliedBasis < 0n || impliedBasis > position.costBasis
          ? weightedBasis
          : impliedBasis;
      position.realizedProceeds += proceeds;
      position.realizedPnl += proceeds - basis;
      position.realizedByFill.set(trade.id, proceeds - basis);
      position.quantity -= sold;
      position.costBasis -= basis;
      if (!position.quantity) {
        position.closedAt = trade.executedAt;
        open.delete(trade.mint);
      }
    }
    position.fills.push(trade);
  }

  let tied: Trade[] = [];
  function applyUnorderedGroup() {
    const deferredSells: Trade[] = [];
    for (const trade of tied) {
      if (trade.side !== "sell") continue;
      if (decimal(trade.tokenAmount) <= (open.get(trade.mint)?.quantity ?? 0n)) applyFill(trade);
      else deferredSells.push(trade);
    }
    for (const trade of tied) if (trade.side === "buy") applyFill(trade);
    for (const trade of deferredSells) applyFill(trade);
    tied = [];
  }

  for (const trade of orderedFills(trades)) {
    const hasChainOrder = trade.slot !== null || trade.transactionIndex !== null || trade.eventIndex !== null;
    if (tied.length && (hasChainOrder || tied[0]!.executedAt.getTime() !== trade.executedAt.getTime())) {
      applyUnorderedGroup();
    }
    if (hasChainOrder) applyFill(trade);
    else tied.push(trade);
  }
  if (tied.length) applyUnorderedGroup();
  return episodes;
}

export function valueEpisode(episode: PositionEpisode, quote: number | null) {
  const number = (value: bigint) => Number(formatDecimal(value));
  const quantity = number(episode.quantity);
  const investedUsd = number(episode.invested);
  const remainingCostBasisUsd = number(episode.costBasis);
  const avgCostUsd = number(
    divide(episode.quantity ? episode.costBasis : episode.invested, episode.quantity || episode.bought),
  );
  const priceUsd = quote ?? avgCostUsd;
  const valueUsd = quote === null ? remainingCostBasisUsd : quantity * priceUsd;
  const realizedProceedsUsd = number(episode.realizedProceeds);
  const realizedPnlUsd = number(episode.realizedPnl);
  const unrealizedPnlUsd = valueUsd - remainingCostBasisUsd;
  const pnlUsd = realizedPnlUsd + unrealizedPnlUsd;
  const pnlPct = investedUsd > 0 ? (100 * pnlUsd) / investedUsd : 0;
  return {
    quantity,
    investedUsd,
    remainingCostBasisUsd,
    avgCostUsd,
    priceUsd,
    valueUsd,
    realizedProceedsUsd,
    realizedPnlUsd,
    unrealizedPnlUsd,
    pnlUsd,
    pnlPct,
  };
}

/** Token-weighted average market cap of one side's fills, or null when any fill lacks cap data. */
export const weightedCap = (fills: Trade[], side: Trade["side"]) => {
  let total = 0;
  let amount = 0;
  for (const fill of fills) {
    if (fill.side !== side) continue;
    if (fill.marketCapUsd === null) return null;
    const size = Number(fill.tokenAmount);
    total += size * Number(fill.marketCapUsd);
    amount += size;
  }
  return amount > 0 ? total / amount : null;
};
