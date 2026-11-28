"""东方财富融资融券数据 — 市场合计 + 个股两融余额。

来源 (datacenter-web.eastmoney.com, 公开):
  - 市场合计 RPTA_RZRQ_LSHJ      (沪深两市逐日融资/融券余额, 全历史 4000+ 行)
  - 个股明细 RPTA_WEB_RZRQ_GGMX  (按日期筛选, 单日约 4000+ 只标的)

落盘 data/margin/market.parquet / stock.parquet, 供 /api/margin 查询。
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from pathlib import Path

import polars as pl

logger = logging.getLogger(__name__)

DC_ENDPOINT = "https://datacenter-web.eastmoney.com/api/data/v1/get"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    ),
    "Referer": "https://data.eastmoney.com/rzrq/",
}
_PAGE_SIZE = 500


async def _get(client, params: dict, tries: int = 3) -> dict:
    last: Exception | None = None
    for i in range(tries):
        try:
            resp = await client.get(DC_ENDPOINT, params=params)
            resp.raise_for_status()
            payload = resp.json()
            return payload.get("result") or {}
        except Exception as e:  # noqa: BLE001
            last = e
            await asyncio.sleep(0.4 * (i + 1))
    logger.warning("两融接口失败 %s: %s", params.get("reportName"), last)
    return {}


async def _paged(client, report: str, filter_expr: str = "", sort: str = "DIM_DATE") -> list[dict]:
    rows: list[dict] = []
    page = 1
    while True:
        result = await _get(client, {
            "reportName": report,
            "columns": "ALL",
            "pageNumber": page,
            "pageSize": _PAGE_SIZE,
            "sortColumns": sort,
            "sortTypes": -1,
            "source": "WEB",
            "client": "WEB",
            **({"filter": filter_expr} if filter_expr else {}),
        })
        data = result.get("data") or []
        rows.extend(data)
        total = int(result.get("count") or 0)
        if not data or len(rows) >= total:
            break
        page += 1
        if page > 40:
            break
    return rows


def _num(v):
    try:
        return float(v) if v is not None and v != "" else None
    except (TypeError, ValueError):
        return None


def _map_market(rows: list[dict]) -> list[dict]:
    out = []
    for r in rows:
        d = str(r.get("DIM_DATE") or "")[:10]
        if not d:
            continue
        out.append({
            "date": d,
            "rz_balance": _num(r.get("RZYE")),      # 融资余额(元)
            "rq_balance": _num(r.get("RQYE")),      # 融券余额(元)
            "total_balance": _num(r.get("RZRQYE")), # 融资融券余额(元)
            "rz_pct_float_mv": _num(r.get("RZYEZB")),
            "float_market_value": _num(r.get("LTSZ")),
            "rz_buy": _num(r.get("RZMRE")),
            "rz_repay": _num(r.get("RZCHE")),
        })
    # 去重按日期升序
    dedup = {r["date"]: r for r in out}
    return sorted(dedup.values(), key=lambda x: x["date"])


def _map_stock(rows: list[dict], trade_date: str) -> list[dict]:
    out = []
    for r in rows:
        sym = str(r.get("SECUCODE") or "").upper()
        if not sym.endswith((".SH", ".SZ", ".BJ")):
            continue
        out.append({
            "date": trade_date,
            "symbol": sym,
            "name": r.get("SECNAME") or "",
            "rz_balance": _num(r.get("RZYE")),
            "rq_balance": _num(r.get("RQYE")),
            "total_balance": _num(r.get("RZRQYE")),
            "rz_pct_float_mv": _num(r.get("RZYEZB")),
            "close": _num(r.get("SPJ")),
            "change_pct": _num(r.get("ZDF")),
        })
    return out


async def _fetch_all() -> tuple[list[dict], list[dict]]:
    import httpx

    async with httpx.AsyncClient(timeout=30, headers=HEADERS) as client:
        market_rows = await _paged(client, "RPTA_RZRQ_LSHJ")
        market = _map_market(market_rows)
        stock: list[dict] = []
        dates = [m["date"] for m in market][-5:]
        for latest in reversed(dates):  # 逐日回溯, 跳过节假日/未发布日
            rows = await _paged(
                client, "RPTA_WEB_RZRQ_GGMX", f"(DATE='{latest}')", "SECUCODE"
            )
            if rows:
                stock = _map_stock(rows, latest)
                break
        return market, stock


def _write(data_dir: Path, name: str, rows: list[dict]) -> int:
    if not rows:
        return 0
    out = data_dir / "margin"
    out.mkdir(parents=True, exist_ok=True)
    df = pl.DataFrame(rows, infer_schema_length=None)
    df.write_parquet(out / f"{name}.parquet")
    return df.height


def _fresh(path: Path, hours: int = 6) -> bool:
    if not path.exists():
        return False
    age = datetime.now() - datetime.fromtimestamp(path.stat().st_mtime)
    return age.total_seconds() < hours * 3600


def refresh(data_dir: Path, force: bool = False) -> dict:
    """刷新两融数据; 默认 6 小时内复用缓存。"""
    market_path = data_dir / "margin" / "market.parquet"
    stock_path = data_dir / "margin" / "stock.parquet"
    if not force and _fresh(market_path):
        return {"market": pl.read_parquet(market_path).height,
                "stock": pl.read_parquet(stock_path).height if stock_path.exists() else 0,
                "cached": True}
    market, stock = asyncio.run(_fetch_all())
    n1 = _write(data_dir, "market", market)
    n2 = _write(data_dir, "stock", stock)
    logger.info("两融数据刷新: market=%d stock=%d", n1, n2)
    return {"market": n1, "stock": n2, "cached": False}


def load_market(data_dir: Path) -> pl.DataFrame:
    path = data_dir / "margin" / "market.parquet"
    if not path.exists():
        refresh(data_dir)
    if not path.exists():
        return pl.DataFrame()
    return pl.read_parquet(path).sort("date")


def load_stock(data_dir: Path) -> pl.DataFrame:
    path = data_dir / "margin" / "stock.parquet"
    if not path.exists():
        refresh(data_dir)
    if not path.exists():
        return pl.DataFrame()
    return pl.read_parquet(path)
