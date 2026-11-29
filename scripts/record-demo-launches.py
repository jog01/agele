"""Record a curated sample of real Solana pump.fun launches for the demo."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import gzip
from hashlib import sha256
from io import BytesIO
from itertools import groupby, islice
import json
from pathlib import Path
from queue import PriorityQueue
import random
import re
import sqlite3
import struct
from threading import Lock
import time
import unicodedata
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
import zlib

from PIL import Image, ImageOps, UnidentifiedImageError


SOURCE = "https://lite-api.jup.ag/tokens/v2/tag?query=verified"
TARGET = Path(__file__).resolve().parents[1] / "src/services/chain-ingest/demo-launches.json.gz"
CANDIDATES = TARGET.with_name("demo-launch-candidates.json.gz")
ASSETS = TARGET.parent / "demo-logos"
RPC = "https://api.mainnet-beta.solana.com"
ARCHIVE_RPC = "https://api.mainnet.solana.com"
PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
ARCHIVE_WINDOW = 2 * 3600
ARCHIVE_TRADE_CAP = 1_000
ARCHIVE_PAGE_CAP = 20
ARCHIVE_TIME_MARGIN = 600
ARCHIVE_RATE_LOCK = Lock()
ARCHIVE_NEXT_CALL = {}
ARCHIVE_PACE = {"getTransaction": 1.9}
ARCHIVE_CACHE_LOCK = Lock()
ARCHIVE_DB = None
ARCHIVE_STATS = {"getTransaction": 0, "getBlock": 0, "getSignaturesForAddress": 0, "429": 0}
ARCHIVE_STARTED = time.monotonic()
ARCHIVE_LAST_STATS = ARCHIVE_STARTED
PROGRAM = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
GATEWAYS = ("pump.mypinata.cloud", "gateway.pinata.cloud", "ipfs.io", "dweb.link")
IPFS_PATH = re.compile(r"(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z2-7]{20,100})(?:/[a-zA-Z0-9._%/-]+)?")
MAX_IMAGE = 4 * 1024 * 1024
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
ADDRESS = re.compile(r"[1-9A-HJ-NP-Za-km-z]{32,44}")
IMAGE = re.compile(r"https://static\.datapi\.jup\.ag/token-icons/[0-9a-f]{64}\.webp")
EXCLUDED = re.compile(
    r"fuck|fap|porn|goatse|retard|testicl|butthole|pussy|titcoin|boob|"
    r"nigga|nigger|chink|hitler|naz[ij]|rape|incest|sex|epstein|mangione|"
    r"slur|scam|exfil|assdaq|shill|\b(?:ass|fag|ke[kq]ius|rug)\b|"
    r"official|giveback|rewards?|life changing|generational wealth|"
    r"\b(?:usdc|usdt|sol|btc|eth|jup|xrp|ada|gme|openai|chatgpt|tesla|"
    r"trump|maga|elon|altman|bitcoin|ethereum|solana|monero|pumpfun)\b|"
    r"gta|vine coin|new xai|blackcoin|cryptocurrency coin|\b401jk\b|"
    r"just buy|trendtrader|wealth coin|infinite money|magic internet money|"
    r"buttcoin|gyat coin|dash_eats|looksmax|crime onchain",
    re.I,
)


def label(value, maximum):
    return (
        isinstance(value, str)
        and 0 < len(value) <= maximum
        and not any(unicodedata.category(char) in {"Cc", "Cf"} for char in value)
    )


def candidate(row):
    mint = row.get("id", "")
    name = (row.get("name") or "").strip()
    symbol = (row.get("symbol") or "").strip()
    image = row.get("icon") or ""
    creator = row.get("dev") or ""
    created = (row.get("firstPool") or {}).get("createdAt")
    if (
        row.get("launchpad") != "pump.fun"
        or row.get("decimals") != 6
        or row.get("isVerified") is not True
        or not mint.endswith("pump")
        or not ADDRESS.fullmatch(mint)
        or not IMAGE.fullmatch(image)
        or not label(name, 100)
        or not label(symbol, 32)
        or EXCLUDED.search(unicodedata.normalize("NFKC", f"{name} {symbol}"))
        or not created
    ):
        return None
    return {
        "mint": mint,
        "name": name,
        "symbol": symbol,
        "imageUrl": image,
        "decimals": row["decimals"],
        "creator": creator if ADDRESS.fullmatch(creator) else None,
        "recordedAt": int(datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()),
    }


def decode58(address):
    number = 0
    for char in address:
        number = number * 58 + ALPHABET.index(char)
    return bytes(len(address) - len(address.lstrip("1"))) + number.to_bytes((number.bit_length() + 7) // 8, "big")


def encode58(value):
    number = int.from_bytes(value, "big")
    out = ""
    while number:
        number, digit = divmod(number, 58)
        out = ALPHABET[digit] + out
    return "1" * (len(value) - len(value.lstrip(b"\0"))) + out


def on_ed25519(value):
    prime = 2**255 - 19
    y = int.from_bytes(value, "little") & (2**255 - 1)
    if y >= prime:
        return False
    d = -121665 * pow(121666, -1, prime) % prime
    square = (y * y - 1) * pow(d * y * y + 1, prime - 2, prime) % prime
    return pow(square, (prime - 1) // 2, prime) != prime - 1


def bonding_curve(mint):
    for bump in range(255, -1, -1):
        address = sha256(b"bonding-curve" + decode58(mint) + bytes([bump]) +
                         decode58(PUMP) + b"ProgramDerivedAddress").digest()
        if not on_ed25519(address):
            return encode58(address)
    raise ValueError("No bonding curve PDA")


def archive_rpc(rpc, method, calls):
    global ARCHIVE_LAST_STATS
    cacheable = ARCHIVE_DB is not None and method in ("getTransaction", "getBlock")
    keys = [json.dumps([method, params], separators=(",", ":")) for params in calls]
    outstanding = {i: {"jsonrpc": "2.0", "id": i, "method": method, "params": params}
                   for i, params in enumerate(calls)}
    results = {}
    if cacheable:
        with ARCHIVE_CACHE_LOCK:
            for i, key in enumerate(keys):
                cached = ARCHIVE_DB.execute("SELECT payload FROM rpc WHERE key = ?", (key,)).fetchone()
                if not cached and calls[i][1].get("maxSupportedTransactionVersion") == 1:
                    legacy = [calls[i][0], {**calls[i][1], "maxSupportedTransactionVersion": 0}]
                    legacy_key = json.dumps([method, legacy], separators=(",", ":"))
                    cached = ARCHIVE_DB.execute("SELECT payload FROM rpc WHERE key = ?", (legacy_key,)).fetchone()
                if cached:
                    results[i] = json.loads(zlib.decompress(cached[0]))
                    outstanding.pop(i)
    if not outstanding:
        return [results[i] for i in range(len(calls))]

    def defer(seconds, limited=False):
        with ARCHIVE_RATE_LOCK:
            ARCHIVE_NEXT_CALL[method] = max(ARCHIVE_NEXT_CALL[method], time.monotonic() + seconds)
            ARCHIVE_STATS["429"] += limited
            if limited:
                pace = min(4, ARCHIVE_PACE.get(method, 1.5) * 1.25)
                ARCHIVE_PACE[method] = pace
                print(f"Backoff {method}: 429; spacing now {pace:.2f}s per request", flush=True)

    for attempt in range(8):
        requests = list(outstanding.values())
        body = json.dumps(requests if len(requests) > 1 else requests[0]).encode()
        request = Request(rpc, data=body, headers={"Content-Type": "application/json"})
        while True:
            with ARCHIVE_RATE_LOCK:
                now = time.monotonic()
                delay = ARCHIVE_NEXT_CALL.get(method, now) - now
                if delay <= 0:
                    ARCHIVE_NEXT_CALL[method] = now + ARCHIVE_PACE.get(method, 1.5) * len(requests)
                    break
            time.sleep(delay)
        try:
            with urlopen(request, timeout=30) as response:
                replies = json.load(response)
            misses = 0
            downloaded = {}
            for row in replies if isinstance(replies, list) else [replies]:
                error = row.get("error")
                if error:
                    if error["code"] in (429, 503):
                        misses += error["code"] == 429
                        continue
                    raise ValueError(f"{method}: {error}")
                results[row["id"]] = row["result"]
                downloaded[row["id"]] = row["result"]
                outstanding.pop(row["id"])
            with ARCHIVE_RATE_LOCK:
                ARCHIVE_STATS[method] += len(downloaded)
                if time.monotonic() - ARCHIVE_LAST_STATS >= 30:
                    ARCHIVE_LAST_STATS = time.monotonic()
                    print(f"RPC {round(ARCHIVE_LAST_STATS - ARCHIVE_STARTED)}s {json.dumps(ARCHIVE_STATS)}", flush=True)
            if cacheable and downloaded:
                with ARCHIVE_CACHE_LOCK, ARCHIVE_DB:
                    ARCHIVE_DB.executemany("INSERT OR REPLACE INTO rpc VALUES (?, ?)", [
                        (keys[i], zlib.compress(json.dumps(value, separators=(",", ":")).encode()))
                        for i, value in downloaded.items() if value is not None
                    ])
            if not outstanding:
                return [results[i] for i in range(len(calls))]
            defer(max(10, min(2**attempt, 30)), bool(misses))
        except HTTPError as error:
            if error.code not in (429, 500, 502, 503, 504) or attempt == 7:
                raise
            defer(max(float(error.headers.get("Retry-After") or 0), 10, min(2**attempt, 30)), error.code == 429)
        except (URLError, TimeoutError):
            if attempt == 7:
                raise
            time.sleep(min(2**attempt, 16))
    raise ValueError(f"{method}: archive rate limit exhausted")


CREATE = sha256(b"event:CreateEvent").digest()[:8]
TRADE = sha256(b"event:TradeEvent").digest()[:8]
COMPLETE = sha256(b"event:CompleteEvent").digest()[:8]
CPI = bytes.fromhex("e445a52e51cb9a1d")
PUMP_CALLS = {
    sha256(f"global:{name}".encode()).digest()[:8]: event
    for event, names in (
        (CREATE, ("create", "create_v2")),
        (TRADE, ("buy", "sell", "buy_exact_sol_in", "buy_v2", "sell_v2",
                 "buy_exact_quote_in_v2", "buy_v3", "sell_v3", "buy_exact_quote_in_v3")),
        (None, ("migrate", "migrate_v2")),
    )
    for name in names
}


def verify_pump_cpi(tx, mint, curve):
    inner = tx["meta"]["innerInstructions"]
    if inner is None:
        raise ValueError("missing CPI instructions for truncated logs")
    by_instruction = {group["index"]: group["instructions"] for group in inner}
    expected = []
    matched = []
    mint_key = decode58(mint)
    for index, top in enumerate(tx["transaction"]["message"]["instructions"]):
        issuers = []
        for depth, ix in [(1, top), *((ix["stackHeight"], ix) for ix in by_instruction.get(index, []))]:
            if not isinstance(depth, int) or not 1 <= depth <= len(issuers) + 1:
                raise ValueError("incomplete CPI stack")
            del issuers[depth - 1:]
            parent = issuers[-1] if issuers else None
            issuer = None
            if ix.get("programId") == PUMP and "data" in ix:
                data = decode58(ix["data"])
                if data.startswith(CPI) and parent is not None:
                    raw = data[len(CPI):]
                    event = raw[:8]
                    if event == expected[parent]:
                        target = create_payload(raw)[0] if event == CREATE else raw[8:40]
                        if target == mint_key:
                            matched[parent] += 1
                elif not data.startswith(CPI) and (mint in ix["accounts"] or curve in ix["accounts"]):
                    if data[:8] not in PUMP_CALLS:
                        raise ValueError("unknown Pump.fun call in truncated logs")
                    if event := PUMP_CALLS[data[:8]]:
                        issuer = len(expected)
                        expected.append(event)
                        matched.append(0)
            issuers.append(issuer)
    if any(count != 1 for count in matched):
        raise ValueError("cannot verify a Pump.fun event from truncated logs")


def pump_events(tx, mint, curve):
    meta = tx["meta"]
    logs, stack = [], []
    for line in meta["logMessages"] or []:
        if line.startswith("Program ") and " invoke [" in line:
            stack.append(line.split()[1])
        elif line.startswith("Program ") and (line.endswith(" success") or " failed:" in line):
            if stack:
                stack.pop()
        elif stack and stack[-1] == PUMP and line.startswith("Program data: "):
            logs.append(base64.b64decode(line.split()[-1], validate=True))
    cpi = []
    for group in meta["innerInstructions"] or []:
        for ix in group["instructions"]:
            if ix.get("programId") == PUMP and "data" in ix:
                raw = decode58(ix["data"])
                if raw.startswith(CPI):
                    cpi.append(raw[8:])
    chain_events = (CREATE, TRADE, COMPLETE)
    log_events = [raw for raw in logs if raw[:8] in chain_events]
    cpi_events = [raw for raw in cpi if raw[:8] in chain_events]
    # Anchor may emit the same event both as a log and as a CPI.
    if not meta["logMessages"] or "Log truncated" in meta["logMessages"]:
        verify_pump_cpi(tx, mint, curve)
        longer, shorter = cpi_events, log_events
    else:
        longer, shorter = sorted((log_events, cpi_events), key=len, reverse=True)
    candidates = iter(longer)
    if not all(event in candidates for event in shorter):
        raise ValueError("inconsistent Pump.fun log and CPI event order")
    return enumerate(longer)


def create_payload(raw):
    cursor = 8
    for _ in range(3):
        length, = struct.unpack_from("<I", raw, cursor)
        cursor += 4 + length
    if len(raw) < cursor + 96:
        raise ValueError("Incomplete CreateEvent")
    return (raw[cursor:cursor + 32], encode58(raw[cursor + 32:cursor + 64]),
            encode58(raw[cursor + 96:cursor + 128] if len(raw) >= cursor + 128 else raw[cursor + 64:cursor + 96]))


def archive_signatures(rpc, launch):
    curve = bonding_curve(launch["mint"])
    reference = launch["recordedAt"]
    before, rows = None, []
    for _ in range(ARCHIVE_PAGE_CAP):
        page, = archive_rpc(rpc, "getSignaturesForAddress", [
            [curve, {"limit": 1000, **({"before": before} if before else {})}],
        ])
        if any(row["blockTime"] is None and row["err"] is None for row in page):
            raise ValueError("missing signature block time")
        rows.extend(row for row in page if row["err"] is None and reference - ARCHIVE_TIME_MARGIN <=
                    (row["blockTime"] or 0) <= reference + ARCHIVE_WINDOW + ARCHIVE_TIME_MARGIN)
        if len(page) < 1000 or (page[-1]["blockTime"] or reference) < reference - ARCHIVE_TIME_MARGIN:
            break
        before = page[-1]["signature"]
    else:
        raise ValueError("signature history exceeded page cap before launch")
    return rows


def archive_launch(rpc, launch, rows):
    mint = decode58(launch["mint"])
    curve = bonding_curve(launch["mint"])

    def ordered():
        for slot, group in groupby(reversed(rows), key=lambda row: row["slot"]):
            same_slot = list(group)
            if len(same_slot) > 1:
                block, = archive_rpc(rpc, "getBlock", [
                    [slot, {"transactionDetails": "signatures", "rewards": False, "maxSupportedTransactionVersion": 1}],
                ])
                if not block:
                    raise ValueError("missing historical block order")
                order = {sig: i for i, sig in enumerate(block["signatures"])}
                same_slot.sort(key=lambda row: order[row["signature"]])
            yield from same_slot

    created, trades = None, []
    def completed(reason):
        if not created or not trades:
            raise ValueError("missing CreateEvent or first TradeEvent")
        return {**launch, "creator": created[2], "recordedAt": created[0], "createSignature": created[1],
                "createEventIndex": created[3], "bondingCurve": curve, "trades": trades, "historyEnd": reason}

    ordered_rows = iter(ordered())
    while batch := list(islice(ordered_rows, 3)):
        txs = archive_rpc(rpc, "getTransaction", [
            [row["signature"], {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 1}]
            for row in batch
        ])
        for row, tx in zip(batch, txs, strict=True):
            block_time, signature = row["blockTime"], row["signature"]
            if created and block_time > created[0] + ARCHIVE_WINDOW:
                return completed("time-cap")
            if (not tx or not tx["meta"] or tx["meta"]["err"] is not None or tx["slot"] != row["slot"]
                    or tx["blockTime"] != block_time or tx["transaction"]["signatures"][0] != signature):
                raise ValueError("missing or inconsistent historical transaction")
            for index, raw in pump_events(tx, launch["mint"], curve):
                kind = raw[:8]
                if kind == CREATE:
                    target, market, creator = create_payload(raw)
                    if target == mint and market == curve:
                        if created or abs(block_time - launch["recordedAt"]) > ARCHIVE_TIME_MARGIN:
                            raise ValueError("inconsistent CreateEvent in the archive window")
                        created = (block_time, signature, creator, index)
                elif kind == TRADE and raw[8:40] == mint:
                    if not created or len(raw) < 105:
                        raise ValueError("TradeEvent is missing its CreateEvent or amounts")
                    sol, tokens, buy = struct.unpack_from("<QQB", raw, 40)
                    if buy not in (0, 1):
                        raise ValueError("invalid TradeEvent side")
                    if not tokens:
                        continue
                    if not sol:
                        raise ValueError("unsupported non-SOL TradeEvent")
                    trader = encode58(raw[57:89])
                    offset = block_time - created[0]
                    if offset < (trades[-1][0] if trades else 0):
                        raise ValueError("non-monotonic historical block time")
                    trades.append([offset, signature, index, buy, str(sol), str(tokens), trader])
                    if len(trades) == ARCHIVE_TRADE_CAP:
                        return completed("trade-cap")
                elif kind == COMPLETE and raw[40:72] == mint and created:
                    return completed("curve-completed")
    return completed("time-cap")


def metadata_pda(mint):
    program = decode58(PROGRAM)
    for bump in range(255, -1, -1):
        key = sha256(b"metadata" + program + decode58(mint) + bytes([bump]) + program + b"ProgramDerivedAddress").digest()
        if not on_ed25519(key):
            return encode58(key)
    raise RuntimeError(f"No metadata PDA for {mint}")


def read_metadata_uris(mints):
    uris = {}
    for offset in range(0, len(mints), 100):
        batch = mints[offset:offset + 100]
        body = {"jsonrpc": "2.0", "method": "getMultipleAccounts", "id": 1,
                "params": [[metadata_pda(mint) for mint in batch], {"encoding": "base64"}]}
        request = Request(RPC, json.dumps(body).encode(), {"Content-Type": "application/json"})
        with urlopen(request, timeout=20) as response:
            result = json.load(response)
        if "error" in result:
            raise RuntimeError(f"Solana RPC metadata lookup failed: {result['error']}")
        for mint, account in zip(batch, result["result"]["value"], strict=True):
            if not account or account["owner"] != PROGRAM:
                continue
            raw = base64.b64decode(account["data"][0])
            index = 65
            for field in range(3):
                size = int.from_bytes(raw[index:index + 4], "little")
                index += 4
                if field == 2:
                    uris[mint] = raw[index:index + size].decode().strip("\0 ")
                index += size
    return uris


def pump_metadata_uris(mints):
    wanted = set(mints)
    found = {}
    for offset in range(0, 2000, 50):
        source = (
            "https://frontend-api-v3.pump.fun/coins"
            f"?offset={offset}&limit=50&sort=market_cap&order=DESC&includeNsfw=false"
        )
        with urlopen(source, timeout=15) as response:
            coins = json.load(response)
        if not coins:
            break
        for coin in coins:
            mint = coin.get("mint")
            if mint in wanted and not coin.get("nsfw") and not coin.get("is_banned") and coin.get("metadata_uri"):
                found[mint] = coin["metadata_uri"]
    return found


def gateway_urls(uri):
    parsed = urlsplit(uri)
    if parsed.scheme == "ipfs":
        path = (parsed.netloc + parsed.path).removeprefix("ipfs/")
    elif parsed.scheme == "https" and "/ipfs/" in parsed.path:
        path = parsed.path.split("/ipfs/", 1)[1]
    elif parsed.scheme == "https" and parsed.netloc == "arweave.net":
        return [uri]
    elif parsed.scheme == "https" and parsed.netloc in {"ipfs.launchblitz.ai", "pump.mypinata.cloud"}:
        return [uri]
    else:
        return []
    if not IPFS_PATH.fullmatch(path) or ".." in path.split("/"):
        return []
    return [f"https://{host}/ipfs/{path}" for host in GATEWAYS]


def fetch(uri, limit, headers=None):
    try:
        with urlopen(Request(uri, headers=headers or {"User-Agent": "curl/8.14.1"}), timeout=6) as response:
            data = response.read(limit + 1)
            return data if len(data) <= limit else None
    except (URLError, TimeoutError):
        return None


def normalize(data):
    if not data:
        return None
    try:
        with Image.open(BytesIO(data), formats=["PNG", "WEBP", "JPEG", "GIF"]) as image:
            if max(image.size) > 4096:
                return None
            resized = ImageOps.pad(image.convert("RGBA"), (128, 128), Image.Resampling.LANCZOS)
            output = BytesIO()
            resized.save(output, format="WEBP", quality=80, method=6)
            return output.getvalue()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError):
        return None


def resolve_logo(row, uri):
    if uri:
        for url in gateway_urls(uri):
            metadata = fetch(url, 128 * 1024)
            try:
                image = json.loads(metadata or b"{}").get("image")
            except (UnicodeError, ValueError, AttributeError):
                continue
            if not isinstance(image, str):
                continue
            for image_url in gateway_urls(image):
                data = normalize(fetch(image_url, MAX_IMAGE))
                if data:
                    return image, data
            break
    fallback = row["imageUrl"]
    data = normalize(fetch(fallback, MAX_IMAGE, {"User-Agent": USER_AGENT, "Referer": "https://jup.ag/"}))
    return (fallback, data) if data else (None, None)


def main():
    global ARCHIVE_DB
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--assets", type=Path, default=ASSETS)
    parser.add_argument("--archive-from", type=Path, help="Recover on-chain history for every mint in this logo fixture")
    parser.add_argument("--archive-mint", action="append", default=[], help="Only recover this mint (repeatable)")
    parser.add_argument("--archive-cache", type=Path, help="Optional directory for resuming successful archive downloads")
    parser.add_argument("--rpc", default=ARCHIVE_RPC, help="Archival Solana JSON-RPC endpoint")
    parser.add_argument("--archive-workers", type=int, default=4)
    args = parser.parse_args()
    if args.archive_from:
        source = json.loads(gzip.decompress(args.archive_from.read_bytes()))
        selected = set(args.archive_mint)
        candidates = [launch for launch in source["launches"] if not selected or launch["mint"] in selected]
        if missing := selected - {launch["mint"] for launch in candidates}:
            parser.error(f"mints not in the candidate roster: {', '.join(sorted(missing))}")
        candidate_count = len(candidates)
        print(f"Recovering {candidate_count} candidates from Solana JSON-RPC", flush=True)
        cache_dir = None
        if args.archive_cache:
            cache_dir = args.archive_cache / f"window-{ARCHIVE_WINDOW}-cap-{ARCHIVE_TRADE_CAP}"
            cache_dir.mkdir(parents=True, exist_ok=True)
            ARCHIVE_DB = sqlite3.connect(args.archive_cache / "solana-rpc.sqlite", check_same_thread=False)
            ARCHIVE_DB.execute("PRAGMA journal_mode=WAL")
            ARCHIVE_DB.execute("CREATE TABLE IF NOT EXISTS rpc (key TEXT PRIMARY KEY, payload BLOB NOT NULL)")

        def plan(launch):
            mint, symbol = launch["mint"], launch["symbol"]
            cache = cache_dir / f"{mint}.json" if cache_dir else None
            try:
                if cache and cache.exists():
                    return launch, cache, json.loads(cache.read_text()), []
                signature_cache = cache.with_suffix(".signatures.json") if cache else None
                if signature_cache and signature_cache.exists():
                    rows = json.loads(signature_cache.read_text())
                else:
                    rows = archive_signatures(args.rpc, launch)
                    if signature_cache:
                        pending = signature_cache.with_suffix(".tmp")
                        pending.write_text(json.dumps(rows, separators=(",", ":")))
                        pending.replace(signature_cache)
                start = launch["recordedAt"]
                offsets = [row["blockTime"] - start for row in rows if start <= row["blockTime"] < start + ARCHIVE_WINDOW]
                span = max(offsets) - min(offsets) if offsets else 0
                slots = len({row["slot"] for row in rows})
                print(f"Plan {mint} {symbol}: {len(rows)} signatures; {span}s span; {slots} slots", flush=True)
                return launch, cache, None, rows
            except (ValueError, KeyError, URLError, TimeoutError) as error:
                print(f"Dropped {mint} {symbol}: {error}", flush=True)
                return None

        def recover(job):
            launch, cache, saved, rows = job
            mint = launch["mint"]
            try:
                result = saved or archive_launch(args.rpc, launch, rows)
                if cache and not cache.exists():
                    pending = cache.with_suffix(".tmp")
                    pending.write_text(json.dumps(result, ensure_ascii=False))
                    pending.replace(cache)
                print(f"Recovered {mint} {launch['symbol']}: {len(result['trades'])} ({result['historyEnd']})", flush=True)
                return result
            except (ValueError, KeyError, struct.error, URLError, TimeoutError) as error:
                print(f"Dropped {mint} {launch['symbol']}: {error}", flush=True)
                return None

        random.Random(43).shuffle(candidates)
        queue = PriorityQueue()

        def collect():
            recovered = []
            while (job := queue.get()[2]) is not None:
                if result := recover(job):
                    recovered.append(result)
            return recovered

        with (ThreadPoolExecutor(max_workers=args.archive_workers) as scanner,
              ThreadPoolExecutor(max_workers=args.archive_workers) as decoder):
            workers = [decoder.submit(collect) for _ in range(args.archive_workers)]
            plans = [scanner.submit(plan, launch) for launch in candidates]
            try:
                for index, planned in enumerate(as_completed(plans)):
                    if job := planned.result():
                        launch, _, saved, rows = job
                        start = launch["recordedAt"]
                        times = [row["blockTime"] for row in rows if start <= row["blockTime"] <= start + ARCHIVE_WINDOW]
                        span = max(times) - min(times) if times else 0
                        priority = (int(not saved), span < 45 * 60, len(rows))
                        queue.put((priority, index, job))
            finally:
                for index in range(args.archive_workers):
                    queue.put(((2, True, 0), index, None))
            launches = [row for worker in workers for row in worker.result()]
        if ARCHIVE_DB is not None:
            ARCHIVE_DB.close()
        if not launches:
            raise RuntimeError("No complete launch histories recovered")
        launches.sort(key=lambda row: (row["recordedAt"], row["mint"]))
        payload = {
            "source": source["source"], "archiveSource": urlsplit(args.rpc).hostname,
            "windowSeconds": ARCHIVE_WINDOW, "tradeCap": ARCHIVE_TRADE_CAP,
            "candidateCount": candidate_count, "launches": launches,
        }
        packed = gzip.compress(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0)
        (args.output or TARGET).write_bytes(packed)
        skipped = candidate_count - len(launches)
        print(f"Recovered {len(launches)}/{candidate_count} launches; "
              f"dropped {skipped}; {len(packed)} compressed bytes")
        return
    with urlopen(SOURCE, timeout=30) as response:
        rows = json.load(response)
    choices = [entry for row in rows if (entry := candidate(row))]
    mints = [row["mint"] for row in choices]
    uris = pump_metadata_uris(mints)
    uris.update(read_metadata_uris([mint for mint in mints if mint not in uris]))
    print(f"Resolving {len(choices)} logos ({len(uris)} token metadata URIs)", flush=True)
    with ThreadPoolExecutor(max_workers=8) as executor:
        images = executor.map(lambda row: resolve_logo(row, uris.get(row["mint"])), choices)
        seen_mints, seen_names, seen_symbols, seen_images = set(), set(), set(), set()
        launches = []
        assets = {}
        for row, (original, data) in zip(choices, images, strict=True):
            mint, name, symbol = row["mint"], row["name"].casefold(), row["symbol"].casefold()
            if not data or mint in seen_mints or name in seen_names or symbol in seen_symbols or data in seen_images:
                continue
            seen_mints.add(mint)
            seen_names.add(name)
            seen_symbols.add(symbol)
            seen_images.add(data)
            filename = f"{mint}.webp"
            assets[filename] = data
            launches.append({**row, "imageUrl": f"/demo/logos/{filename}", "originalImageUrl": original,
                             "metadataUri": uris.get(mint)})
    if len(launches) < 145:
        raise RuntimeError(f"Only {len(launches)} verified launches; need over a day of 10-minute slots")
    launches.sort(key=lambda row: (row["recordedAt"], row["mint"]))
    payload = json.dumps({"source": SOURCE, "launches": launches}, ensure_ascii=False, separators=(",", ":"))
    args.assets.mkdir(exist_ok=True)
    for filename, data in assets.items():
        (args.assets / filename).write_bytes(data)
    (args.output or CANDIDATES).write_bytes(gzip.compress(payload.encode(), mtime=0))
    print(f"Recorded {len(launches)} launches ({len(choices)} candidates from {len(rows)} verified tokens)")


if __name__ == "__main__":
    main()
