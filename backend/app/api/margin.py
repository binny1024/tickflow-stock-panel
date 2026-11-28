"""融资融券 API — 市场合计与个股两融余额 (东方财富公开数据)。"""
from __future__ import annotations

import polars as pl
from fastapi import APIRouter, HTTPException, Query, Request

from app.services import eastmoney_margin as em_margin

router = APIRouter(prefix="/api/margin", tags=["margin"])


def _data_dir(request: Request):
    return request.app.state.repo.store.data_dir


@router.get("/market")
def margin_market(request: Request, days: int = Query(180, ge=5, le=4046)):
    """沪深两市两融余额历史 (按日期升序, 最多 days 个交易日)。"""
    df = em_margin.load_market(_data_dir(request))
    if df.is_empty():
        return {"latest": None, "rows": []}
    tail = df.tail(days)
    rows = tail.to_dicts()
    latest = rows[-1]
    prev = rows[-2] if len(rows) > 1 else None
    chg = None
    if prev and latest.get("total_balance") and prev.get("total_balance"):
        chg = latest["total_balance"] - prev["total_balance"]
    return {
        "latest": {**latest, "total_change": chg},
        "rows": rows,
        "range": {"start": rows[0]["date"], "end": latest["date"]},
    }


@router.get("/stock")
def margin_stock(request: Request, symbol: str | None = None, limit: int = Query(20, ge=1, le=500)):
    """个股两融余额。

    指定 symbol → 该标的当日两融明细; 不指定 → 融资余额最大的 N 只 (排行榜)。
    """
    df = em_margin.load_stock(_data_dir(request))
    if df.is_empty():
        return {"date": None, "rows": []}
    if symbol:
        row = df.filter(pl.col("symbol") == symbol.upper())
        return {"date": df["date"][0], "rows": row.to_dicts()}
    top = df.sort("rz_balance", descending=True, nulls_last=True).head(limit)
    return {"date": df["date"][0], "rows": top.to_dicts()}


@router.post("/refresh")
def margin_refresh(request: Request):
    """强制刷新两融数据 (默认缓存 6 小时)。"""
    try:
        return {"status": "ok", **em_margin.refresh(_data_dir(request), force=True)}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"刷新失败: {e}") from e
