"""Bind every inventory row to its replayed receipt and emit a deterministic bridge-history manifest."""
import argparse
import hashlib
import json
from pathlib import Path
from urllib.request import Request, urlopen

GENESIS = "0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5"


def rpc(endpoint, method, *parameters):
    """Read a canonical chain identity through an approved HTTP RPC."""
    payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": parameters}
    request = Request(endpoint, json.dumps(payload).encode(), {"Content-Type": "application/json"})
    with urlopen(request, timeout=20) as stream:
        return json.load(stream)["result"]


def key(row):
    """Bind the receipt to the exact data needed to identify a persisted history row."""
    return tuple(row[field] for field in ("id", "blockHash", "blockHeight", "module", "method"))


def assemble(pairs, through):
    """Compare complete inventories, check common finalized cutoff and order rows deterministically."""
    rows = []
    for inventory, receipts in pairs:
        expected = json.loads(Path(inventory).read_bytes())
        actual = [json.loads(line) for line in Path(receipts).read_bytes().splitlines()]
        if sorted(map(key, actual)) != sorted(map(key, expected)):
            raise ValueError("Receipt coverage differs from its source inventory")
        rows.extend(actual)
    if not rows or len({r["id"] for r in rows}) != len(rows):
        raise ValueError("Empty inventory or ambiguous extrinsic identity")
    rows.sort(key=lambda row: (row["blockHeight"], row["id"]))
    if rows[-1]["blockHeight"] > through:
        raise ValueError("Repair crosses its cutoff")
    hashes = set()
    for endpoint in ["https://ws.mof.sora.org", "https://mof2.sora.org/archive"]:
        finalized = rpc(endpoint, "chain_getHeader", rpc(endpoint, "chain_getFinalizedHead"))
        if int(finalized["number"], 16) < through or rpc(endpoint, "chain_getBlockHash", 0) != GENESIS:
            raise ValueError("Chain identity or finalized range differs")
        hashes.add(rpc(endpoint, "chain_getBlockHash", through))
    if len(hashes) != 1 or None in hashes:
        raise ValueError("Cutoff differs between nodes")
    return {
        "schema": "pi-ethereum-bridge-history-v1",
        "genesisHash": GENESIS,
        "firstBlock": rows[0]["blockHeight"],
        "throughBlock": through,
        "throughHash": hashes.pop(),
        "records": rows,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pair", nargs=2, metavar=("INVENTORY", "RECEIPTS"), action="append", required=True)
    parser.add_argument("--through", type=int, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    manifest = assemble(args.pair, args.through)
    raw = (json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n").encode()
    with args.output.open("xb") as stream:
        stream.write(raw)
    print(hashlib.sha256(raw).hexdigest(), args.output)
