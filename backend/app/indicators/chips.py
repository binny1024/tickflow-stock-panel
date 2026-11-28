"""筹码分布 / 成本线 — 换手率衰减 + 三角分布撒量模型。

国内软件（通达信、东方财富）的筹码分布都是本地推演，东亚没有公开的 CYQ 接口：

    当日各价位新增筹码 = 当日成交量按「三角形分布」撒进 [low, high]，
                        顶点落在当日均价(amount/volume, 缺失时用 (H+L+C)/3)；
    收盘后各价位筹码 = 前一日筹码 × (1 - 当日换手率) + 当日新增筹码。

三角形分布比"均匀撒"更接近真实成交密集区（价格围绕均价成交最多），
因此筹码峰会比均匀模型更尖，更贴近东财/通达信的形态。

``cost_series`` 输出逐日 `COST(pct)`（默认 50%，即通达信 COST(50) 成本线），
``chip_levels`` 输出最后一日整条分布，供前端日K 右侧画横向筹码柱。
"""
from __future__ import annotations

import polars as pl

__all__ = ["cost_series", "chip_levels"]


def _run(
    df: pl.DataFrame,
    bins: int = 100,
    pct: float = 50.0,
    triangular: bool = True,
    min_bars: int = 20,
) -> dict | None:
    """按日期升序滚动迭代筹码分布。返回成本线序列与最后一日分布。"""
    if df.is_empty() or not {"high", "low", "volume"} <= set(df.columns):
        return None
    hi_all = float(df["high"].max())
    lo_all = float(df["low"].min())
    if not (hi_all > lo_all > 0) or df.height < min_bars:
        return None

    step = (hi_all - lo_all) / bins
    n = df.height
    has_turnover = "turnover_rate" in df.columns
    turnovers = df["turnover_rate"].to_list() if has_turnover else [0.0] * n
    has_amount = "amount" in df.columns
    amounts = df["amount"].to_list() if has_amount else [None] * n
    has_close = "close" in df.columns
    closes = df["close"].to_list() if has_close else [None] * n
    highs = df["high"].to_list()
    lows = df["low"].to_list()
    vols = df["volume"].to_list()

    chips = [0.0] * bins
    costs: list[float | None] = []
    target_ratio = max(0.0, min(pct, 100.0)) / 100.0

    for i in range(n):
        decay = 1.0 - max(0.0, min(float(turnovers[i] or 0), 100.0)) / 100.0
        if decay < 1.0:
            for k in range(bins):
                chips[k] *= decay

        v = float(vols[i] or 0)
        h = float(highs[i] or 0)
        l = float(lows[i] or 0)
        if v > 0 and h > 0 and l > 0:
            # 当日均价: 成交额/成交量; 缺失时退化为 (高+低+收)/3
            avg = None
            a = amounts[i]
            if a is not None and v > 0:
                try:
                    avg = float(a) / v
                except Exception:  # noqa: BLE001
                    avg = None
            if avg is None and has_close and closes[i] is not None:
                avg = (h + l + float(closes[i])) / 3.0
            if avg is None or avg <= 0:
                avg = (h + l) / 2.0
            avg = max(min(avg, h), l)
            if h <= l:
                k = max(min(int((l - lo_all) / step), bins - 1), 0)
                chips[k] += v
            else:
                k_low = max(min(int((l - lo_all) / step), bins - 1), 0)
                k_high = max(min(int((h - lo_all) / step), bins - 1), 0)
                if k_low > k_high:
                    k_low, k_high = k_high, k_low
                if triangular:
                    # 三角形权重: 顶点在均价, 两端为 0
                    left = max(avg - l, step * 0.5)
                    right = max(h - avg, step * 0.5)
                    weights: list[tuple[int, float]] = []
                    for k in range(k_low, k_high + 1):
                        c = lo_all + (k + 0.5) * step
                        if c < l or c > h:
                            continue
                        w = (c - l) / left if c <= avg else (h - c) / right
                        if w > 0:
                            weights.append((k, w))
                    total_w = sum(w for _, w in weights)
                    if total_w > 0:
                        for k, w in weights:
                            chips[k] += v * (w / total_w)
                    else:
                        share = v / (k_high - k_low + 1)
                        for k in range(k_low, k_high + 1):
                            chips[k] += share
                else:
                    share = v / (k_high - k_low + 1)
                    for k in range(k_low, k_high + 1):
                        chips[k] += share

        total = sum(chips)
        if total <= 0:
            costs.append(None)
            continue
        target = total * target_ratio
        acc = 0.0
        price = lo_all + 0.5 * step
        for k in range(bins):
            acc += chips[k]
            if acc >= target:
                price = lo_all + (k + 0.5) * step
                break
        costs.append(round(price, 2))

    return {
        "costs": costs,
        "chips": chips,
        "lo": lo_all,
        "hi": hi_all,
        "step": step,
        "close": float(closes[-1]) if has_close and closes[-1] is not None else None,
    }


def cost_series(
    df: pl.DataFrame,
    pct: float = 50.0,
    bins: int = 100,
    min_bars: int = 20,
) -> list[float | None]:
    """按日期升序返回每一天的筹码 pct 分位成本价，长度与 df 行数一致。

    df 需含 high / low / volume，可选 amount / close / turnover_rate
    （百分数，如 1.23 表示 1.23%）。
    """
    if df.is_empty():
        return []
    res = _run(df, bins=bins, pct=pct, min_bars=min_bars)
    if not res:
        return [None] * df.height
    return res["costs"]


def _percentile_price(chips: list[float], lo: float, step: float, ratio: float) -> float | None:
    total = sum(chips)
    if total <= 0:
        return None
    target = total * ratio
    acc = 0.0
    for k, c in enumerate(chips):
        acc += c
        if acc >= target:
            return round(lo + (k + 0.5) * step, 2)
    return round(lo + (len(chips) - 0.5) * step, 2)


def chip_levels(df: pl.DataFrame, bins: int = 100) -> dict | None:
    """返回最后一日收盘后的整条筹码分布 (价格桶 + 持仓占比)。

    额外给出成本分位 (5/50/95%)、筹码峰、获利盘占比，供前端横向筹码柱与信息栏使用。
    """
    if df.is_empty() or not {"high", "low", "volume"} <= set(df.columns):
        return None
    res = _run(df, bins=bins)
    if not res:
        return None
    chips: list[float] = res["chips"]
    lo: float = res["lo"]
    step: float = res["step"]
    total = sum(chips)
    if total <= 0:
        return None
    close = res["close"]
    peak = max(range(bins), key=lambda k: chips[k])
    levels = [
        {"price": round(lo + (k + 0.5) * step, 2), "pct": round(chips[k] / total * 100, 4)}
        for k in range(bins) if chips[k] > 0
    ]
    profit_ratio = None
    if close is not None:
        profit_ratio = round(sum(c for k, c in enumerate(chips)
                                 if lo + (k + 0.5) * step <= close) / total * 100, 2)
    return {
        "min": round(lo, 2),
        "max": round(res["hi"], 2),
        "bins": bins,
        "levels": levels,
        "peak_price": round(lo + (peak + 0.5) * step, 2),
        "peak_pct": round(chips[peak] / total * 100, 2),
        "close": close,
        "profit_ratio": profit_ratio,
        "cost5": _percentile_price(chips, lo, step, 0.05),
        "cost50": _percentile_price(chips, lo, step, 0.50),
        "cost95": _percentile_price(chips, lo, step, 0.95),
        "model": "triangular",
    }
