"""拉取 A 股「题材/概念」成分快照（东财公开板块接口，免 key）。

产出: data/ext_data/concept_cn/snapshot.parquet
字段: symbol / board_code / board_name / board_type
      board_type: concept(概念) / industry(行业)

用法:
    backend/.venv/bin/python scripts/fetch_concept_snapshot.py

说明:
- 板块清单: 概念 m:90+t:3, 行业 m:90+t:2; 再逐个板块拉成分股(fs=b:BKxxxx)。
- 一只股票通常挂多个概念, 因此是「一股多行」的长表, 用时要 group_by(symbol) 聚成概念串。
- 全量约 600+ 板块、700 次左右请求, 并发 8, 约 30~60 秒; 建议随日更跑。
"""

from __future__ import annotations

import asyncio
import ssl
import sys
from pathlib import Path

import httpx
import polars as pl

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "ext_data" / "concept_cn" / "snapshot.parquet"

CLIST = "https://push2.eastmoney.com/api/qt/clist/get"
BOARD_TYPES = {"m:90+t:3": "concept", "m:90+t:2": "industry"}
SEM = asyncio.Semaphore(8)


def to_symbol(code: str) -> str:
    code = str(code).strip()
    if code.startswith(("6", "5")):
        return f"{code}.SH"
    if code.startswith(("4", "8", "9")):
        return f"{code}.BJ"
    return f"{code}.SZ"


async def _page(client: httpx.AsyncClient, fs: str, page: int, size: int = 100) -> list[dict]:
    params = {
        "pn": page, "pz": size, "po": 1, "np": 1, "fltt": 2, "invt": 2,
        "fid": "f3", "fs": fs, "fields": "f12,f14",
    }
    async with SEM:
        for attempt in range(3):
            try:
                r = await client.get(CLIST, params=params) if False else await client.get(
                    CLIST,
                    params={k: str(v) for k, v in params.items()},
                )
                data = (r.json() or {}).get("data") or {}
                return data.get("diff") or []
            except Exception:
                await asyncio.sleep(0.4 * (attempt + 1))
    return []


async def boards(client: httpx.AsyncClient, fs: str, btype: str) -> list[dict]:
    rows: list[dict] = []
    page = 1
    while page <= 10:
        diff = await _page(client, fs, page)
        rows.extend(dict(d, __type=btype) for d in diff)
        if len(diff) < 100:
            break
        page += 1
    return rows


async def members(client: httpx.AsyncClient, board: dict) -> list[dict]:
    rows: list[dict] = []
    page = 1
    while page <= 10:
        diff = await _page(client, f"b:{board['f12']}", page)
        for d in diff:
            code = str(d.get("f12") or "")
            if code:
                rows.append({
                    "symbol": to_symbol(code),
                    "board_code": board["f12"],
                    "board_name": board["f14"],
                    "board_type": board["__type"],
                })
        if len(diff) < 100:
            break
        page += 1
    return rows


async def main_async() -> int:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    async with httpx.AsyncClient(timeout=30, verify=False, headers={"User-Agent": "Mozilla/5.0"}) as client:
        all_boards: list[dict] = []
        for fs, btype in BOARD_TYPES.items():
            all_boards.extend(await boards(client, fs, btype))
        print(f"板块数: {len(all_boards)} (概念 {sum(1 for b in all_boards if b['__type']=='concept')})")

        results = await asyncio.gather(*(members(client, b) for b in all_boards))
        rows = [r for sub in results for r in sub]

    df = pl.DataFrame(rows, infer_schema_length=None).unique()
    OUT.parent.mkdir(parents=True, exist_ok=True)
    df.write_parquet(OUT)
    print(f"写盘 {OUT} rows={df.height} 股票数={df['symbol'].n_unique()}")
    print(df.group_by("board_type").len())
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main_async()))
