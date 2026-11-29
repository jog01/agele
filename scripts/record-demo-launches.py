"""Record a curated sample of real Solana pump.fun launches for the demo."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import gzip
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import unicodedata
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from PIL import Image, ImageOps, UnidentifiedImageError


SOURCE = "https://lite-api.jup.ag/tokens/v2/tag?query=verified"
TARGET = Path(__file__).resolve().parents[1] / "src/services/chain-ingest/demo-launches.json.gz"
ASSETS = TARGET.parent / "demo-logos"
RPC = "https://api.mainnet-beta.solana.com"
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
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=TARGET)
    parser.add_argument("--assets", type=Path, default=ASSETS)
    args = parser.parse_args()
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
    args.output.write_bytes(gzip.compress(payload.encode(), mtime=0))
    print(f"Recorded {len(launches)} launches ({len(choices)} candidates from {len(rows)} verified tokens)")


if __name__ == "__main__":
    main()
