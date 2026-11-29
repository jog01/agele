#!/usr/bin/env python3
"""Record keyless public OHLCV and token metrics for Agele's demo replay."""

import argparse
import calendar
import csv
import gzip
import io
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

MINTS = {
    "SOL": "So11111111111111111111111111111111111111112",
    "JUP": "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    "BONK": "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    "WIF": "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
    "TRUMP": "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN",
    "PENGU": "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv",
    "PYTH": "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
    "PUMP": "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn",
}


def get(url):
    with urlopen(url, timeout=45) as response:
        return response.read()


def record_archive(symbol, interval, month, start, end):
    pair = f"{symbol}USDT"
    stem = f"{pair}-{interval}m-{month}"
    archive = get(
        "https://data.binance.vision/data/spot/monthly/klines/"
        f"{pair}/{interval}m/{stem}.zip?archive=full"
    )
    step = interval * 60
    candles, sizes = [], []
    with ZipFile(io.BytesIO(archive)) as zipped:
        with zipped.open(f"{stem}.csv") as member:
            for row in csv.reader(io.TextIOWrapper(member)):
                raw_time = int(row[0])
                time = raw_time // (1_000_000 if raw_time >= 10**15 else 1000)
                if time != start + len(candles) * step:
                    raise ValueError(f"{stem}: missing or misaligned candle at {time}")
                op, high, low, close = map(float, row[1:5])
                quote_volume, trades = float(row[7]), int(row[8])
                if not 0 < low <= min(op, close) <= max(op, close) <= high or quote_volume < 0:
                    raise ValueError(f"{stem}: invalid candle at {time}")
                candles.append([op, high, low, close, round(quote_volume, 2)])
                if interval == 1 and trades:
                    sizes.append(quote_volume / trades)
    if len(candles) != (end - start) // step:
        raise ValueError(f"{stem}: expected complete month, got {len(candles)} candles")
    return candles, sizes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--month", required=True, help="Complete Binance archive month, YYYY-MM")
    parser.add_argument("--replay-end", required=True, help="UTC day to align to the end of the recording")
    args = parser.parse_args()
    month = datetime.strptime(args.month, "%Y-%m").replace(tzinfo=timezone.utc)
    days = calendar.monthrange(month.year, month.month)[1]
    if days < 30:
        parser.error("choose a month that has at least 30 days")
    start = int(month.timestamp())
    end = start + days * 86_400
    replay_end = int(datetime.strptime(args.replay_end, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())
    metadata = json.loads(get(
        "https://lite-api.jup.ag/tokens/v2/search?query=" + ",".join(MINTS.values())
    ))
    by_mint = {token["id"]: token for token in metadata}
    assets = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        archives = {
            (symbol, interval): pool.submit(record_archive, symbol, interval, args.month, start, end)
            for symbol in MINTS for interval in (1, 5)
        }
        for symbol, mint in MINTS.items():
            token = by_mint[mint]
            minute, sizes = archives[symbol, 1].result()
            five, _ = archives[symbol, 5].result()
            if not all(token[key] > 0 for key in ("holderCount", "circSupply", "liquidity")):
                raise ValueError(f"Missing on-chain snapshot metrics for {symbol}")
            sizes.sort()
            daily = [
                sum(row[4] for row in minute[offset:offset + 1440])
                for offset in range(0, len(minute), 1440)
            ]
            assets[mint] = {
                "holders": token["holderCount"],
                "supply": token["circSupply"],
                "liquidityUsd": round(token["liquidity"], 2),
                "referencePriceUsd": token["usdPrice"],
                "tradeUsd": [round(sizes[len(sizes) // 10], 2), round(sizes[len(sizes) * 95 // 100], 2)],
                "dailyVolumeUsd": [round(min(daily), 2), round(max(daily), 2)],
                "minute": minute,
                "fiveMinutes": five,
            }
            print(f"{symbol}: {len(minute)} x 1m, {len(five)} x 5m")
    dataset = {"start": start, "end": end, "replayEnd": replay_end, "assets": assets}
    path = Path(__file__).resolve().parents[1] / "src/services/market-data/demo-market.json.gz"
    path.write_bytes(gzip.compress(json.dumps(dataset, separators=(",", ":")).encode(), mtime=0))
    print(f"{path.name}: {path.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
