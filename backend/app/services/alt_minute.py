"""备用分钟数据源(免 TickFlow Pro+)。

- 首选: 选股通/选股宝 ddc 行情 (`api-ddc-wscn.xuangubao.com.cn`), 需要 `XUANGUTONG_TOKEN`
- 备选: 东方财富 `push2his` 1 分钟分时, 免 key

两者都归一成平台内部分钟列: datetime / open / high / low / close / volume(股) / amount(元)。
只在本地无分钟数据且无 TickFlow Pro 权限时使用, 不做落库。
"""
from __future__ import annotations

import json
import logging
import time
import os
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone

import polars as pl

logger = logging.getLogger(__name__)

CN_TZ = timezone(timedelta(hours=8))

DDC_TREND = "https://api-ddc-wscn.xuangubao.com.cn/market/trend"
DDC_FIELDS = "tick_at,close_px,avg_px,turnover_volume,turnover_value,open_px,high_px,low_px"
EM_TREND = "https://push2his.eastmoney.com/api/qt/stock/trends2/get"

_COLUMNS = ["datetime", "open", "high", "low", "close", "volume", "amount"]


def _token() -> str:
    token = (os.getenv("XUANGUTONG_TOKEN") or "").strip()
    if not token:
        try:
            from app.config import settings

            token = (settings.xuangutong_token or "").strip()
        except Exception:  # noqa: BLE001
            token = ""
    if token:
        return token
    try:
        from app import secrets_store

        return str(secrets_store.load().get("xuangutong_token") or "").strip()
    except Exception:  # noqa: BLE001
        return ""


def _get_json(url: str, headers: dict[str, str] | None = None, timeout: float = 8.0) -> dict:
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
        return json.loads(resp.read().decode("utf-8"))


def _em_secid(symbol: str) -> str:
    code, _, suffix = symbol.partition(".")
    return f"{'1' if suffix.upper() == 'SH' else '0'}.{code}"


def _to_df(rows: list[dict]) -> pl.DataFrame:
    if not rows:
        return pl.DataFrame()
    return pl.DataFrame(rows, orient="row", schema={
        "datetime": pl.Datetime("us"),
        "open": pl.Float64,
        "high": pl.Float64,
        "low": pl.Float64,
        "close": pl.Float64,
        "volume": pl.Float64,
        "amount": pl.Float64,
    })


def _filter_date(df: pl.DataFrame, trade_date: date) -> pl.DataFrame:
    if df.is_empty():
        return df
    return df.filter(pl.col("datetime").dt.date() == trade_date).sort("datetime")


def fetch_xuangubao(symbol: str, trade_date: date) -> pl.DataFrame:
    """选股通/选股宝 1 分钟分时。"""
    token = _token()
    if not token:
        return pl.DataFrame()
    query = urllib.parse.urlencode({"fields": DDC_FIELDS, "prod_code": symbol})
    data = _get_json(f"{DDC_TREND}?{query}", headers={"X-Ivanka-Token": token})
    candle = ((data or {}).get("data") or {}).get("candle") or {}
    node = candle.get(symbol) or (next(iter(candle.values()), None) if candle else None)
    if not node:
        return pl.DataFrame()

    rows: list[dict] = []
    for line in node.get("lines") or []:
        if len(line) < 8:
            continue
        ts, close, _avg, vol, amt, open_px, high, low = line[:8]
        rows.append({
            "datetime": datetime.fromtimestamp(float(ts), tz=CN_TZ).replace(tzinfo=None),
            "open": float(open_px),
            "high": float(high),
            "low": float(low),
            "close": float(close),
            "volume": float(vol),
            "amount": float(amt),
        })
    return _filter_date(_to_df(rows), trade_date)


def fetch_eastmoney(symbol: str, trade_date: date) -> pl.DataFrame:
    """东财 1 分钟分时(免 key, 只覆盖最近 5 个交易日)。成交量单位是手, 这里按 100 股折算。"""
    query = urllib.parse.urlencode({
        "secid": _em_secid(symbol),
        "fields1": "f1,f2,f3,f4,f5",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58",
        "iscr": "0",
        "ndays": "5",
    })
    data = _get_json(f"{EM_TREND}?{query}")
    trends = ((data or {}).get("data") or {}).get("trends") or []

    rows: list[dict] = []
    for item in trends:
        parts = item.split(",")
        if len(parts) < 7:
            continue
        stamp, open_px, close, high, low, vol, amt = parts[:7]
        rows.append({
            "datetime": datetime.strptime(stamp, "%Y-%m-%d %H:%M"),
            "open": float(open_px),
            "high": float(high),
            "low": float(low),
            "close": float(close),
            "volume": float(vol) * 100.0,
            "amount": float(amt),
        })
    return _filter_date(_to_df(rows), trade_date)


_CACHE: dict[tuple[str, date], tuple[float, pl.DataFrame, str]] = {}
_CACHE_TTL = 45.0


def fetch_minute(symbol: str, trade_date: date) -> tuple[pl.DataFrame, str]:
    """依次尝试选股通 → 东财。返回 (df, source)。失败返回空表。

    带 45s TTL 内存缓存: 前端在 K 线与分时之间来回切日期时会反复请求同一日,
    命中缓存可避免重复打上游(上游单次 60~90ms, 但叠加串行等待后体感明显变慢)。
    """
    key = (symbol, trade_date)
    hit = _CACHE.get(key)
    if hit and time.monotonic() - hit[0] < _CACHE_TTL:
        return hit[1], hit[2]
    for source, fetcher in (("xuangubao", fetch_xuangubao), ("eastmoney", fetch_eastmoney)):
        try:
            df = fetcher(symbol, trade_date)
        except Exception as e:  # noqa: BLE001
            logger.warning("alt minute %s failed for %s %s: %s", source, symbol, trade_date, e)
            continue
        if not df.is_empty():
            _CACHE[key] = (time.monotonic(), df, source)
            return df, source
    _CACHE[key] = (time.monotonic(), pl.DataFrame(), "none")
    return pl.DataFrame(), "none"
