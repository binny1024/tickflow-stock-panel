"""筹码分布 (CYQ) — 东方财富同款算法。

来源: 东财 K 线页面前端 ``CYQCalculator``(cyq.js) 的等价实现, key 细节保持一致:

    accuracy = max(0.01, (high_max - low_min) / (factor - 1))     # 价格分档步长
    当日均价  avg = (open + close + high + low) / 4
    三角撒量  在 [low, high] 上叠加三角形, 顶点在 avg,
              密度系数 G = 2 / (high - low), 一字板(high==low) 时 G = factor - 1
    换手衰减  xdata *= (1 - turnoverRate), 再把 turnoverRate 的三角形撒进去
              => 总量恒等于 1 (代表 100% 流通筹码)

注意: 东财用**换手率**而不是成交量作为撒量权重, 所以各股量级无关, 形态可比。
"""

from __future__ import annotations

import polars as pl

__all__ = ["cost_series", "chip_levels", "cyq_distribution", "cyq_series"]

DEFAULT_FACTOR = 150


def _resolve(df: pl.DataFrame, factor: int) -> dict | None:
    """按日期升序滚动迭代筹码分布, 返回最后一日的分布与逐日 COST(50)。"""
    if df.is_empty() or not {"open", "close", "high", "low"} <= set(df.columns):
        return None
    highs = df["high"].to_list()
    lows = df["low"].to_list()
    opens = df["open"].to_list()
    closes = df["close"].to_list()
    maxprice = max(float(h) for h in highs)
    minprice = min(float(l) for l in lows)
    if not (maxprice > minprice > 0):
        return None
    factor = max(int(factor), 20)
    accuracy = max(0.01, (maxprice - minprice) / (factor - 1))
    prices = [round(minprice + accuracy * i, 2) for i in range(factor)]

    has_turnover = "turnover_rate" in df.columns
    turnovers = df["turnover_rate"].to_list() if has_turnover else [0.0] * df.height
    has_volume = "volume" in df.columns
    vols = df["volume"].to_list() if has_volume else [0.0] * df.height

    xdata = [0.0] * factor
    costs: list[float | None] = []

    for i in range(df.height):
        o, c, h, l = float(opens[i]), float(closes[i]), float(highs[i]), float(lows[i])
        if has_turnover:
            turnover = min(1.0, max(0.0, float(turnovers[i] or 0) / 100.0))
        else:
            # 无换手率时退化为按成交量归一 (仅保形态)
            turnover = 1.0 if (vols[i] or 0) > 0 else 0.0
        avg = (o + c + h + l) / 4.0

        if turnover <= 0:
            costs.append(None)
            continue

        # 衰减
        decay = 1.0 - turnover
        for n in range(factor):
            xdata[n] *= decay

        if h == l:
            # 一字板: 矩形面积是三角形的 2 倍
            g = factor - 1
            gidx = max(min(int((avg - minprice) / accuracy), factor - 1), 0)
            xdata[gidx] += g * turnover / 2.0
        else:
            h_idx = int((h - minprice) / accuracy)          # floor
            l_idx = int((l - minprice) / accuracy)
            if l_idx < h_idx and (l - minprice) / accuracy - l_idx > 0:
                l_idx += 1                                    # ceil
            g = 2.0 / (h - l)
            h_idx = max(min(h_idx, factor - 1), 0)
            l_idx = max(min(l_idx, factor - 1), 0)
            for j in range(l_idx, h_idx + 1):
                cur = minprice + accuracy * j
                if cur <= avg:
                    if abs(avg - l) < 1e-8:
                        xdata[j] += g * turnover
                    else:
                        xdata[j] += (cur - l) / (avg - l) * g * turnover
                else:
                    if abs(h - avg) < 1e-8:
                        xdata[j] += g * turnover
                    else:
                        xdata[j] += (h - cur) / (h - avg) * g * turnover

        total = sum(xdata)
        if total <= 0:
            costs.append(None)
            continue
        target = total * 0.5
        acc = 0.0
        cost = prices[-1]
        for k in range(factor):
            acc += xdata[k]
            if acc > target:
                cost = prices[k]
                break
        costs.append(round(cost, 2))

    return {
        "xdata": xdata,
        "prices": prices,
        "minprice": minprice,
        "maxprice": maxprice,
        "accuracy": accuracy,
        "factor": factor,
        "costs": costs,
        "close": float(closes[-1]) if df.height else None,
    }


def cost_series(df: pl.DataFrame, pct: float = 50.0, factor: int = DEFAULT_FACTOR,
                min_bars: int = 20) -> list[float | None]:
    """逐日 COST(pct) 成本线 (默认 50%), 与东财 avgCost 口径一致。"""
    if df.is_empty():
        return []
    res = _resolve(df, factor)
    if not res:
        return [None] * df.height
    return res["costs"]


def _chip_price(xdata: list[float], target: float, prices: list[float]) -> float:
    acc = 0.0
    for k, x in enumerate(xdata):
        acc += x
        if acc > target:
            return prices[k]
    return prices[-1]


def _percent_range(xdata: list[float], percent: float, total: float, prices: list[float]) -> dict:
    lo = _chip_price(xdata, total * (1 - percent) / 2.0, prices)
    hi = _chip_price(xdata, total * (1 + percent) / 2.0, prices)
    concentration = 0.0 if (lo + hi) == 0 else (hi - lo) / (lo + hi)
    return {"range": [round(lo, 2), round(hi, 2)], "concentration": round(concentration, 4)}


def cyq_distribution(df: pl.DataFrame, factor: int = DEFAULT_FACTOR) -> dict | None:
    """返回最后一日筹码分布与东财同款统计量。"""
    res = _resolve(df, factor)
    if not res:
        return None
    xdata: list[float] = res["xdata"]
    prices: list[float] = res["prices"]
    total = sum(xdata)
    if total <= 0:
        return None
    close = res["close"]
    peak = max(range(len(xdata)), key=lambda k: xdata[k])
    levels = [
        {"price": prices[k], "pct": round(xdata[k] / total * 100, 4)}
        for k in range(len(xdata)) if xdata[k] > 0
    ]
    benefit = None
    if close is not None:
        below = sum(x for k, x in enumerate(xdata) if close >= prices[k])
        benefit = round(below / total * 100, 2)
    return {
        "min": round(res["minprice"], 2),
        "max": round(res["maxprice"], 2),
        "accuracy": round(res["accuracy"], 4),
        "bins": res["factor"],
        "levels": levels,
        "peak_price": prices[peak],
        "peak_pct": round(xdata[peak] / total * 100, 2),
        "close": close,
        "profit_ratio": benefit,
        "benefit_part": None if benefit is None else round(benefit / 100, 4),
        "avg_cost": round(_chip_price(xdata, total * 0.5, prices), 2),
        "cost5": round(_chip_price(xdata, total * 0.05, prices), 2),
        "cost50": round(_chip_price(xdata, total * 0.5, prices), 2),
        "cost95": round(_chip_price(xdata, total * 0.95, prices), 2),
        "percent90": _percent_range(xdata, 0.9, total, prices),
        "percent70": _percent_range(xdata, 0.7, total, prices),
        "model": "eastmoney_cyq",
    }


def chip_levels(df: pl.DataFrame, bins: int = DEFAULT_FACTOR) -> dict | None:
    """兼容旧调用名: 等同于 cyq_distribution。"""
    return cyq_distribution(df, factor=bins)

def cyq_series(df: pl.DataFrame, factor: int = DEFAULT_FACTOR) -> dict | None:
    """逐日筹码分布序列 (同一价格分档网格), 供前端一次取全、随光标本地切换。

    与 cyq_distribution 同一套递推, 区别只是把每日快照都留下来:
    分档网格 prices 用整段行情的 [min, max] 生成, 因此各日期的 pct 数组等长、
    可按索引对齐, 前端在日期之间做线性补间就能平滑过渡, 不必每次重新对齐价格。
    """
    if df.is_empty() or not {"open", "close", "high", "low"} <= set(df.columns):
        return None
    highs = df["high"].to_list()
    lows = df["low"].to_list()
    opens = df["open"].to_list()
    closes = df["close"].to_list()
    maxprice = max(float(h) for h in highs)
    minprice = min(float(l) for l in lows)
    if not (maxprice > minprice > 0):
        return None
    factor = max(int(factor), 20)
    accuracy = max(0.01, (maxprice - minprice) / (factor - 1))
    prices = [round(minprice + accuracy * i, 2) for i in range(factor)]

    has_turnover = "turnover_rate" in df.columns
    turnovers = df["turnover_rate"].to_list() if has_turnover else [0.0] * df.height
    has_volume = "volume" in df.columns
    vols = df["volume"].to_list() if has_volume else [0.0] * df.height
    date_col = df["date"].to_list() if "date" in df.columns else [None] * df.height

    xdata = [0.0] * factor
    rows: list[dict] = []

    for i in range(df.height):
        o, c, h, l = float(opens[i]), float(closes[i]), float(highs[i]), float(lows[i])
        if has_turnover:
            turnover = min(1.0, max(0.0, float(turnovers[i] or 0) / 100.0))
        else:
            turnover = 1.0 if (vols[i] or 0) > 0 else 0.0
        avg = (o + c + h + l) / 4.0

        if turnover > 0:
            decay = 1.0 - turnover
            for n in range(factor):
                xdata[n] *= decay
            if h == l:
                g = factor - 1
                gidx = max(min(int((avg - minprice) / accuracy), factor - 1), 0)
                xdata[gidx] += g * turnover / 2.0
            else:
                h_idx = int((h - minprice) / accuracy)
                l_idx = int((l - minprice) / accuracy)
                if l_idx < h_idx and (l - minprice) / accuracy - l_idx > 0:
                    l_idx += 1
                g = 2.0 / (h - l)
                h_idx = max(min(h_idx, factor - 1), 0)
                l_idx = max(min(l_idx, factor - 1), 0)
                for j in range(l_idx, h_idx + 1):
                    cur = minprice + accuracy * j
                    if cur <= avg:
                        if abs(avg - l) < 1e-8:
                            xdata[j] += g * turnover
                        else:
                            xdata[j] += (cur - l) / (avg - l) * g * turnover
                    else:
                        if abs(h - avg) < 1e-8:
                            xdata[j] += g * turnover
                        else:
                            xdata[j] += (h - cur) / (h - avg) * g * turnover

        total = sum(xdata)
        if total <= 0:
            continue
        peak = max(range(factor), key=lambda k: xdata[k])
        below = sum(x for k, x in enumerate(xdata) if c >= prices[k])
        rows.append({
            "date": None if date_col[i] is None else str(date_col[i]),
            "pct": [round(x / total * 100, 3) for x in xdata],
            "close": round(c, 2),
            "peak_price": prices[peak],
            "peak_pct": round(xdata[peak] / total * 100, 2),
            "profit_ratio": round(below / total * 100, 2),
            "avg_cost": round(_chip_price(xdata, total * 0.5, prices), 2),
            "cost5": round(_chip_price(xdata, total * 0.05, prices), 2),
            "cost95": round(_chip_price(xdata, total * 0.95, prices), 2),
            "percent90": _percent_range(xdata, 0.9, total, prices),
            "percent70": _percent_range(xdata, 0.7, total, prices),
        })

    return {
        "min": round(minprice, 2),
        "max": round(maxprice, 2),
        "accuracy": round(accuracy, 4),
        "bins": factor,
        "prices": prices,
        "rows": rows,
        "model": "eastmoney_cyq",
    }
