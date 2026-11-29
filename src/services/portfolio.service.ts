import { z } from "zod";
import { badRequest } from "../lib/errors";
import type { PgPortfolioRepository, TradeCursor } from "../repositories/portfolio.repository";
import { SOL_MINT } from "./helius-parser";
import type { MarketDataProvider } from "./market-data";
import { demoPrice } from "./market-data/demo-replay";
import type { PositionQuote } from "./market-data/position-quotes";
import type { WalletBalanceProvider } from "./wallet-balance.provider";

const cursorSchema = z.object({ executedAt: z.iso.datetime(), id: z.uuid() });
export type HistoryRange = "7d" | "30d" | "all";

export function decodeTradeCursor(cursor: string): TradeCursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error("Invalid encoding");
    const decoded = Buffer.from(cursor, "base64url");
    if (decoded.toString("base64url") !== cursor) throw new Error("Invalid encoding");
    const parsed = cursorSchema.parse(JSON.parse(decoded.toString()));
    return { executedAt: new Date(parsed.executedAt), id: parsed.id };
  } catch {
    throw badRequest("Invalid trades cursor");
  }
}

export class PortfolioService {
  constructor(
    private readonly repository: PgPortfolioRepository,
    private readonly market: MarketDataProvider,
    private readonly balances: WalletBalanceProvider,
    private readonly now: () => number = Date.now,
    private readonly positionQuote: PositionQuote = (mint) => market.getToken(mint),
  ) {}

  async getPortfolio(userId: string) {
    const [summary, wallets] = await Promise.all([
      this.getPositionSummary(userId),
      this.repository.getWallets(userId),
    ]);
    const { usdcBalance, usdtBalance, solBalance } = await this.balances.getBalances(
      wallets.map((wallet) => wallet.address),
    );
    const solPrice = solBalance > 0 ? (await this.market.getToken(SOL_MINT))?.priceUsd : 0;
    const solValueUsd = solPrice && Number.isFinite(solPrice) && solPrice > 0 ? solBalance * solPrice : 0;
    return {
      equityUsd:
        usdcBalance +
        usdtBalance +
        solValueUsd +
        summary.positions.reduce((sum, position) => sum + position.valueUsd, 0),
      usdcBalance,
      ...summary,
    };
  }

  async getPositionSummary(userId: string) {
    const rows = await this.repository.getPositions(userId);
    const positions = await Promise.all(
      rows
        .filter(({ position }) => Number(position.quantity) > 0)
        .map(async ({ position, symbol, imageUrl, seeded }) => {
          const quantity = Number(position.quantity);
          const cost = Number(position.costBasisUsd);
          const avgCostUsd = cost / quantity;
          const token = await this.positionQuote(position.mint, seeded);
          const hasPrice = token && Number.isFinite(token.priceUsd) && token.priceUsd > 0;
          const priceUsd = hasPrice ? token.priceUsd : avgCostUsd;
          const valueUsd = hasPrice ? quantity * priceUsd : cost;
          return {
            mint: position.mint,
            symbol,
            imageUrl,
            quantity,
            avgCostUsd,
            priceUsd,
            valueUsd,
            unrealizedPnlUsd: valueUsd - cost,
            realizedPnlUsd: Number(position.realizedPnlUsd),
          };
        }),
    );
    return {
      unrealizedPnlUsd: positions.reduce((sum, position) => sum + position.unrealizedPnlUsd, 0),
      realizedPnlUsd: rows.reduce((sum, { position }) => sum + Number(position.realizedPnlUsd), 0),
      positions,
    };
  }

  async getHistory(userId: string, range: HistoryRange) {
    const now = this.now();
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    if (range !== "all") start.setUTCDate(start.getUTCDate() - (range === "7d" ? 7 : 30));
    const [snapshots, live] = await Promise.all([
      this.repository.history(userId, range === "all" ? undefined : start.toISOString().slice(0, 10)),
      this.getPortfolio(userId),
    ]);
    return {
      points: [
        ...snapshots.map((snapshot) => ({
          time: Date.parse(`${snapshot.day}T00:00:00Z`) / 1000,
          valueUsd: Number(snapshot.valueUsd),
        })),
        { time: Math.floor(now / 1000), valueUsd: live.equityUsd },
      ],
    };
  }

  async getPublicPositionsHistory(userId: string, range: HistoryRange | "24h", includeCurrent = false) {
    const hourly = range === "24h";
    const step = hourly ? 3_600_000 : 86_400_000;
    const now = this.now();
    const end = Math.floor(now / step) * step;
    const days = { "24h": 1, "7d": 7, "30d": 30, all: 0 }[range];
    const start = end - days * 86_400_000;
    const points = hourly
      ? (await this.repository.hourlyPositionsHistory(userId, new Date(start))).map((row) => ({
          time: row.hour.getTime() / 1000,
          valueUsd: Number(row.valueUsd),
        }))
      : (
          await this.repository.positionsHistory(
            userId,
            days ? new Date(start).toISOString().slice(0, 10) : undefined,
          )
        ).map((row) => ({
          time: Date.parse(`${row.day}T00:00:00Z`) / 1000,
          valueUsd: Number(row.valueUsd),
        }));
    let baselineTime = start / 1000;
    let closingTime = end / 1000;
    if (includeCurrent) {
      const { positions } = await this.getPositionSummary(userId);
      const current = {
        time: Math.floor(now / 1000),
        valueUsd: positions.reduce((value, position) => value + position.valueUsd, 0),
      };
      closingTime = current.time;
      while (points.length && points.at(-1)!.time >= current.time) points.pop();
      if (days) {
        baselineTime = current.time - days * 86_400;
        const baseline = await this.demoPositionsValueAt(userId, baselineTime, hourly);
        while (points[0] && points[0].time <= baselineTime) points.shift();
        if (baseline !== null) points.unshift({ time: baselineTime, valueUsd: baseline });
      }
      points.push(current);
    }
    if (!days) return { points };
    const first = points[0];
    const current = points.at(-1);
    const changeUsd =
      first?.time === baselineTime && current?.time === closingTime
        ? current.valueUsd - first.valueUsd
        : null;
    return {
      points,
      changeUsd,
      changePct:
        changeUsd !== null && first && first.valueUsd > 0 ? (changeUsd / first.valueUsd) * 100 : null,
    };
  }

  private async demoPositionsValueAt(userId: string, time: number, hourly: boolean) {
    const at = new Date(time * 1000);
    const holdings = await this.repository.positionsAt(userId, at);
    const open = holdings.filter(({ quantity }) => Number(quantity) > 0);
    const priced = open.map(({ mint, quantity }) => ({
      quantity: Number(quantity),
      price: demoPrice(mint, time),
    }));
    if (holdings.length && priced.every(({ price }) => price !== null)) {
      return priced.reduce((value, { quantity, price }) => value + quantity * price!, 0);
    }
    const snapshot = await this.repository.positionSnapshotAtOrBefore(userId, at, hourly);
    return snapshot == null ? null : Number(snapshot);
  }

  async getTrades(userId: string, limit: number, cursor?: string) {
    const rows = await this.repository.getTrades(
      userId,
      limit + 1,
      cursor === undefined ? undefined : decodeTradeCursor(cursor),
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1)?.trade;
    return {
      trades: page.map(({ trade, symbol, imageUrl }) => ({
        id: trade.id,
        signature: trade.signature,
        mint: trade.mint,
        symbol,
        imageUrl,
        side: trade.side,
        tokenAmount: Number(trade.tokenAmount),
        priceUsd: Number(trade.priceUsd),
        valueUsd: Number(trade.quoteAmountUsd),
        realizedPnlUsd:
          trade.side === "buy" || trade.realizedPnlUsd === null ? null : Number(trade.realizedPnlUsd),
        time: Math.floor(trade.executedAt.getTime() / 1000),
      })),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify({ executedAt: last.executedAt.toISOString(), id: last.id })).toString(
              "base64url",
            )
          : null,
    };
  }
}
