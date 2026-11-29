"""个股长周期日 K（东财公开接口 + 本地缓存）。

用途：本地 kline_daily 只保留近期分区（约 1 年），个股弹窗要回看到 2020 年时
按需拉取该标的完整历史，并落到 <data_dir>/cache/daily_hist/<symbol>.json，
避免每次开弹窗都远程拉一遍。

数据口径：klt=101 日线，fqt=1 前复权，f57 成交额（元），f56 成交量（手），
与本地 kline_daily 的 volume 单位一致（手）。
"""
from __future__ import annotations

import json
import logging
import time
import urllib.request
from datetime import date

import polars as pl

from app.config import settings

logger = logging.getLogger(__name__)

_DEFAULT_START = "20200101"
# 当天已收盘过一次就不再重复拉；盘中允许 6 小时缓存
_TTL_INTRADAY = 6 * 3600
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36"}


def _cache_path(symbol: str):
    return settings.data_dir / "cache" / "daily_hist" / f"{symbol.upper()}.json"


def _em_secid(symbol: str) -> str:
    code, _, suffix = symbol.partition(".")
    return f"{'1' if suffix.upper() == 'SH' else '0'}.{code}"


def _fetch_remote(symbol: str, beg: str = _DEFAULT_START) -> pl.DataFrame:
    url = (
        "https://push2his.eastmoney.com/api/qt/stock/kline/get?"
        f"secid={_em_secid(symbol)}&klt=101&fqt=1&beg={beg}&end=20500101"
        "&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57"
    )
    raw = None
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={**UA, "Referer": "https://quote.eastmoney.com/"})
            raw = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))
            break
        except Exception as e:  # noqa: BLE001
            last_err = e
            time.sleep(1.0 * (attempt + 1))
    if raw is None:
        raise RuntimeError(f"东财日线重试 3 次仍失败: {last_err}")
    klines = (raw.get("data") or {}).get("klines") or []
    rows = []
    for line in klines:
        p = line.split(",")
        if len(p) < 7:
            continue
        rows.append({
            "date": p[0],
            "open": float(p[1]),
            "close": float(p[2]),
            "high": float(p[3]),
            "low": float(p[4]),
            "volume": float(p[5]),
            "amount": float(p[6]),
        })
    if not rows:
        return pl.DataFrame()
    return pl.DataFrame(rows).with_columns(pl.col("date").str.to_date("%Y-%m-%d"))


def load_history(symbol: str, force: bool = False) -> pl.DataFrame:
    """取该标的 2020 年起的前复权日 K（带磁盘缓存）。"""
    path = _cache_path(symbol)
    if not force and path.exists():
        age = time.time() - path.stat().st_mtime
        if age < _TTL_INTRADAY:
            try:
                rows = json.loads(path.read_text(encoding="utf-8"))
                if rows:
                    return pl.DataFrame(rows).with_columns(pl.col("date").str.to_date("%Y-%m-%d"))
            except Exception as e:  # noqa: BLE001
                logger.debug("daily_hist cache read failed %s: %s", symbol, e)
    try:
        df = _fetch_remote(symbol)
    except Exception as e:  # noqa: BLE001
        logger.warning("daily_hist fetch failed %s: %s", symbol, e)
        if path.exists():
            try:
                rows = json.loads(path.read_text(encoding="utf-8"))
                return pl.DataFrame(rows).with_columns(pl.col("date").str.to_date("%Y-%m-%d"))
            except Exception:  # noqa: BLE001
                return pl.DataFrame()
        return pl.DataFrame()
    if df.is_empty():
        return df
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = [{**r, "date": str(r["date"])} for r in df.to_dicts()]
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    except Exception as e:  # noqa: BLE001
        logger.debug("daily_hist cache write failed %s: %s", symbol, e)
    return df


def history_enriched(symbol: str, start: date, end: date) -> pl.DataFrame:
    """返回 [start, end] 区间、已算好全套指标的日 K。"""
    from app.indicators.pipeline import compute_enriched_single

    df = load_history(symbol)
    if df.is_empty():
        return df
    df = df.with_columns(pl.lit(symbol.upper()).alias("symbol"))
    df = df.filter((pl.col("date") >= start) | (pl.col("date") >= start))
    # 指标需要连续序列：先用完整历史算，再裁区间
    full = compute_enriched_single(df.filter(pl.col("date") <= end))
    if full.is_empty():
        return full
    return full.filter(pl.col("date") >= start)
