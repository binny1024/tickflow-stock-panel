"""筹码成本分布 — 逐日 COST(pct) 序列。

模型与 ``app.indicators.levels._support_resistance`` 完全一致（国内筹码分布的换手率衰减模型）：

    当日收盘后各价位筹码 = 前一日各价位筹码 × (1 - 当日换手率)
                         + 当日成交量（按 low~high 区间均摊到价位桶）

区别只在于输出：``levels.py`` 只取最后一天的密集区做支撑压力位，
这里输出**每一天**的 pct 分位成本价（默认 50%，即通达信 ``COST(50)``），
供 K 线主图画成本线使用。

注意：这是逐日滚动迭代的结果，依赖起算日；调用方应传入尽量长的历史
（建议 ≥ 250 个交易日）以减少起算点偏差。
"""
from __future__ import annotations

import polars as pl

__all__ = ["cost_series"]


def cost_series(
    df: pl.DataFrame,
    pct: float = 50.0,
    bins: int = 100,
    min_bars: int = 20,
) -> list[float | None]:
    """按日期升序返回每一天的筹码 pct 分位成本价，长度与 df 行数一致。

    df 需含 high / low / volume，可选 turnover_rate（百分数，如 1.23 表示 1.23%）；
    缺 turnover_rate 时退化为纯成交量累加（无衰减），仍有参考意义。
    """
    if df.is_empty() or not {"high", "low", "volume"} <= set(df.columns):
        return [None] * (df.height if not df.is_empty() else 0)

    hi = float(df["high"].max())
    lo = float(df["low"].min())
    if not (hi > lo > 0):
        return [None] * df.height

    n = df.height
    if n < min_bars:
        return [None] * n

    step = (hi - lo) / bins
    has_turnover = "turnover_rate" in df.columns
    turnovers = df["turnover_rate"].to_list() if has_turnover else [0.0] * n
    highs = df["high"].to_list()
    lows = df["low"].to_list()
    vols = df["volume"].to_list()

    chips = [0.0] * bins
    out: list[float | None] = []
    target_ratio = max(0.0, min(pct, 100.0)) / 100.0

    for i in range(n):
        t = float(turnovers[i] or 0)
        decay = 1.0 - max(0.0, min(t, 100.0)) / 100.0
        if decay < 1.0:
            for k in range(bins):
                chips[k] *= decay

        v = vols[i] or 0
        if v > 0:
            k_low = min(int((lows[i] - lo) / step), bins - 1)
            k_high = min(int((highs[i] - lo) / step), bins - 1)
            if k_low > k_high:
                k_low, k_high = k_high, k_low
            k_low = max(k_low, 0)
            k_high = min(k_high, bins - 1)
            if k_high >= 0 and k_low <= bins - 1 and k_high >= k_low:
                share = v / (k_high - k_low + 1)
                for k in range(k_low, k_high + 1):
                    chips[k] += share

        total = sum(chips)
        if total <= 0:
            out.append(None)
            continue
        target = total * target_ratio
        acc = 0.0
        price = lo + (bins - 0.5) * step
        for k in range(bins):
            acc += chips[k]
            if acc >= target:
                price = lo + (k + 0.5) * step
                break
        out.append(round(price, 2))

    return out


def chip_levels(
    df: pl.DataFrame,
    bins: int = 100,
) -> dict | None:
    """返回最后一日收盘后的筹码分布 (价格桶 + 持仓占比)。

    与 ``cost_series`` 同一套换手率衰减模型，只是不取分位数而是返回整条分布曲线，
    供前端在日K 右侧画"筹码分布"横向柱。df 需按日期升序。
    """
    if df.is_empty() or not {"high", "low", "volume"} <= set(df.columns):
        return None
    hi = float(df["high"].max())
    lo = float(df["low"].min())
    if not (hi > lo > 0) or df.height < 20:
        return None

    step = (hi - lo) / bins
    turnovers = df["turnover_rate"].to_list() if "turnover_rate" in df.columns else [0.0] * df.height
    chips = [0.0] * bins
    for i in range(df.height):
        decay = 1.0 - max(0.0, min(float(turnovers[i] or 0), 100.0)) / 100.0
        if decay < 1.0:
            for k in range(bins):
                chips[k] *= decay
        v = float(df["volume"][i] or 0)
        h = float(df["high"][i]); l = float(df["low"][i])
        if v <= 0 or h <= 0 or l <= 0:
            continue
        k_low = max(min(int((l - lo) / step), bins - 1), 0)
        k_high = max(min(int((h - lo) / step), bins - 1), 0)
        if k_low > k_high:
            k_low, k_high = k_high, k_low
        share = v / (k_high - k_low + 1)
        for k in range(k_low, k_high + 1):
            chips[k] += share

    total = sum(chips)
    if total <= 0:
        return None
    peak = max(range(bins), key=lambda k: chips[k])
    levels = [
        {"price": round(lo + (k + 0.5) * step, 2), "pct": round(chips[k] / total * 100, 4)}
        for k in range(bins) if chips[k] > 0
    ]
    return {
        "min": round(lo, 2),
        "max": round(hi, 2),
        "bins": bins,
        "levels": levels,
        "peak_price": round(lo + (peak + 0.5) * step, 2),
        "peak_pct": round(chips[peak] / total * 100, 2),
    }
