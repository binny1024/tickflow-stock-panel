"""个股画像快照: 最新一期财务指标 + 股东户数/人均持股。

- 财务取本地 data/financials/metrics/part.parquet (东财 / TickFlow 同步产物), 按文件 mtime 做内存缓存;
- 股东户数走 holders.get_holders 的 7 天磁盘缓存;
- 任一来源缺失只返回空字段, 不抛异常, 供主图信息条做非阻塞展示。
"""
from __future__ import annotations

import logging
from pathlib import Path

logger = logging.getLogger(__name__)

_FINANCIAL_COLUMNS = (
    "symbol",
    "period_end",
    "revenue",
    "net_income",
    "debt_to_asset_ratio",
    "eps_basic",
    "bps",
    "roe",
    "gross_margin",
    "net_margin",
    "revenue_yoy",
    "net_income_yoy",
)

_cache: dict[str, object] = {"mtime": -1.0, "df": None}


def _load_metrics(data_dir: Path):
    import polars as pl

    path = Path(data_dir) / "financials" / "metrics" / "part.parquet"
    if not path.exists():
        return None
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return None
    if _cache["df"] is not None and abs(float(_cache["mtime"]) - mtime) < 1e-6:
        return _cache["df"]
    try:
        df = pl.read_parquet(path, columns=list(_FINANCIAL_COLUMNS))
    except Exception:  # noqa: BLE001 — 列缺失时退化读取
        try:
            df = pl.read_parquet(path)
        except Exception as e:  # noqa: BLE001
            logger.debug("财务快照读取失败: %s", e)
            return None
    _cache["df"] = df
    _cache["mtime"] = mtime
    return df


def financial_snapshot(data_dir: Path, symbol: str) -> dict:
    """最新一期财务指标 (按报告期倒序取第一条)。"""
    import polars as pl

    df = _load_metrics(data_dir)
    if df is None or df.is_empty():
        return {}
    if "symbol" not in df.columns:
        return {}
    try:
        hit = (
            df.filter(pl.col("symbol") == symbol)
            .sort("period_end", descending=True)
            .head(1)
        )
    except Exception:  # noqa: BLE001
        return {}
    if hit.is_empty():
        return {}
    row = hit.to_dicts()[0]

    def _num(key):
        v = row.get(key)
        try:
            f = float(v)
            return f if f == f else None  # 过滤 NaN
        except (TypeError, ValueError):
            return None

    out = {k: _num(k) for k in ("revenue", "net_income", "debt_to_asset_ratio",
                                "eps_basic", "bps", "roe", "gross_margin",
                                "net_margin", "revenue_yoy", "net_income_yoy")}
    out["period_end"] = row.get("period_end")
    return {k: v for k, v in out.items() if v is not None or k == "period_end"}


def get_profile(data_dir: Path, symbol: str) -> dict:
    from app.services.holders import get_holders

    return {
        "financial": financial_snapshot(data_dir, symbol),
        "holders": get_holders(data_dir, symbol),
    }
