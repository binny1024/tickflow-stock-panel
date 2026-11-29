"""通达信公式 API: 主图叠加求值 + 公式选股。"""

from __future__ import annotations

import logging
import re
from datetime import date, timedelta
from typing import Optional

import numpy as np
import polars as pl
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel

from app.indicators.tdx_formula import FormulaError, evaluate_formula

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/formula", tags=["formula"])

_BAR_COLS = ["open", "high", "low", "close", "volume", "amount", "turnover_rate", "float_shares"]



_OUT_LINE = re.compile(r"[A-Za-z_]\w*\s*:(?!=)")


def _ensure_output(formula: str) -> str:
    """通达信条件选股公式常把最后一行写成裸表达式（没有 XG:）。

    兜底：整段没有任何输出线时，把最后一条非空语句提升成 `XG:` 输出。
    """
    if _OUT_LINE.search(formula):
        return formula
    text = formula.rstrip()
    core = text[:-1] if text.endswith(";") else text
    idx = core.rfind(";")
    head, tail = (core[: idx + 1], core[idx + 1 :]) if idx >= 0 else ("", core)
    if not tail.strip():
        return formula
    if re.match(r"\s*[A-Za-z_]\w*\s*:=", tail):
        return formula  # 最后一条仍是赋值语句
    lead = tail[: len(tail) - len(tail.lstrip())]
    return f"{head}{lead}XG:{tail.strip()};"


class EvalRequest(BaseModel):
    symbol: str
    formula: str
    days: int = 400
    start: Optional[date] = None
    end: Optional[date] = None
    market: str = "cn"
    asset_type: Optional[str] = None
    params: dict[str, float] = {}


class ScreenRequest(BaseModel):
    formula: str
    lookback: int = 120
    limit: int = 60
    pool: Optional[list[str]] = None
    as_of: Optional[date] = None
    asset_type: str = "stock"
    market: str = "cn"
    params: dict[str, float] = {}


def _float_shares_col(df: pl.DataFrame, atom: pl.DataFrame) -> pl.DataFrame:
    """把流通股本挂到日线上（FINANCE(46)/CAPITAL 用）。"""
    if atom.is_empty() or "float_shares" not in atom.columns:
        return df
    want = [c for c in ("symbol", "float_shares") if c in atom.columns]
    if len(want) < 2:
        return df
    atom = atom.select(want).unique(subset=["symbol"])
    df = df.drop("float_shares") if "float_shares" in df.columns else df
    return df.join(atom, on="symbol", how="left")


def _with_float_shares(df: pl.DataFrame, repo, symbol: str, asset_type: str) -> pl.DataFrame:
    try:
        if asset_type == "stock":
            atom = repo.get_instruments()
        else:
            atom = repo.get_instruments_asset(asset_type)
    except Exception:  # noqa: BLE001
        return df
    return _float_shares_col(df, atom)


def _join_float_shares(df: pl.DataFrame, repo, asset_type: str) -> pl.DataFrame:
    if "symbol" not in df.columns:
        return df
    try:
        atom = repo.get_instruments() if asset_type == "stock" else repo.get_instruments_asset(asset_type)
    except Exception:  # noqa: BLE001
        return df
    return _float_shares_col(df, atom)


def _bars_from_df(df: pl.DataFrame) -> tuple[dict[str, list], list[str]]:
    cols = {}
    for c in _BAR_COLS:
        if c in df.columns:
            cols[c] = [None if v is None else float(v) for v in df[c].to_list()]
    dates = [str(d) for d in df["date"].to_list()] if "date" in df.columns else []
    return cols, dates


@router.post("/eval")
def eval_formula(req: EvalRequest, request: Request):
    """把一段通达信公式跑在某个标的的日线上, 返回多输出线 + 文字标注。"""
    if not req.formula.strip():
        raise HTTPException(400, "公式为空")
    repo = request.app.state.repo
    end = req.end or date.today()
    start = req.start or (end - timedelta(days=max(req.days, 60) * 2))
    asset_type = req.asset_type or repo.resolve_asset_type(req.symbol)
    df = repo.get_daily_asset(asset_type, req.symbol, start, end, market=req.market)
    if df.is_empty():
        raise HTTPException(404, f"{req.symbol} 该区间没有日线数据")
    df = df.sort("date")
    df = _with_float_shares(df, repo, req.symbol, asset_type)
    bars, dates = _bars_from_df(df)
    name = None
    try:
        name = repo.get_name_map([req.symbol]).get(req.symbol)
    except Exception:  # noqa: BLE001
        pass
    try:
        result = evaluate_formula(req.formula, bars, dates, req.params or None,
                                  code=req.symbol, name=name)
    except FormulaError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        logger.warning("公式求值失败 %s: %s", req.symbol, e)
        raise HTTPException(400, f"公式求值失败: {e}") from e
    return {"symbol": req.symbol, "name": name, "dates": dates, **result}


@router.post("/screen")
def screen_by_formula(req: ScreenRequest, request: Request):
    """公式选股: 对股票池里每只票跑同一公式, 取最新一根 K 线的输出真值。"""
    if not req.formula.strip():
        raise HTTPException(400, "公式为空")
    from app.services.screener import ScreenerService

    repo = request.app.state.repo
    as_of = req.as_of or repo.latest_enriched_date(req.asset_type) or date.today()
    lookback = max(40, min(req.lookback, 500))
    # 公式参数里若声明了窗口 (M/N 等), 保证取够历史, 否则 HHV(C,M) 会被截断成短窗口
    try:
        win = max(int(float(v)) for k, v in (req.params or {}).items() if str(k).upper() in {"M", "N", "PZ", "WIN"}
                  and float(v) >= 20)
        lookback = max(lookback, min(500, win + 30))
    except Exception:  # noqa: BLE001
        pass
    try:
        svc = ScreenerService(repo, asset_type=req.asset_type, market=req.market)
        df = svc._load_enriched_history(as_of, lookback)
    except Exception as e:  # noqa: BLE001
        logger.warning("公式选股历史加载失败: %s", e)
        raise HTTPException(500, f"历史行情加载失败: {e}") from e
    if df is None or df.is_empty():
        raise HTTPException(404, "没有可用的行情快照")
    df = _join_float_shares(df, repo, req.asset_type)
    if req.pool:
        df = df.filter(pl.col("symbol").is_in(req.pool))
    market = (req.market or "cn").lower()
    suffix_tokens = {"cn": [".SH", ".SZ", ".BJ"], "hk": [".HK"], "us": [".US", ".O", ".N"]}.get(market, [])
    if suffix_tokens:
        df = df.filter(pl.col("symbol").str.contains("|".join(suffix_tokens)))

    _formula = _ensure_output(req.formula)
    rows: list[dict] = []
    errors = 0
    last_msg = None
    for (symbol,), g in df.sort(["symbol", "date"]).group_by(["symbol"], maintain_order=True):
        bars, dates = _bars_from_df(g)
        try:
            res = evaluate_formula(_formula, bars, dates, req.params or None)
        except Exception as e:  # noqa: BLE001
            errors += 1
            last_msg = str(e)
            continue
        if not res["lines"]:
            # 纯赋值公式没有输出线时, 用最后一个中间变量? 这里按无信号处理
            continue
        line = res["lines"][0]
        last = line["values"][-1] if line["values"] else None
        if last is None:
            continue
        try:
            score = float(last)
        except (TypeError, ValueError):
            continue
        if score <= 0:
            continue
        rows.append({
            "symbol": symbol,
            "date": dates[-1] if dates else None,
            "close": bars["close"][-1] if bars.get("close") else None,
            "score": round(score, 4),
            "outputs": {l["name"]: l["values"][-1] for l in res["lines"]},
        })

    rows.sort(key=lambda r: (-(r["score"] or 0), r["symbol"]))
    total = len(rows)
    rows = rows[: max(1, min(req.limit, 300))]
    names = {}
    try:
        names = repo.get_name_map([r["symbol"] for r in rows])
    except Exception:  # noqa: BLE001
        pass
    for r in rows:
        r["name"] = names.get(r["symbol"])

    return {
        "as_of": str(as_of),
        "matched": total,
        "errors": errors,
        "error_sample": last_msg,
        "rows": rows,
    }


# ── 公式库（服务端持久化，替代浏览器 localStorage） ─────────────

class FormulaItemIn(BaseModel):
    id: Optional[str] = None
    name: str = ""
    text: str = ""
    params: str = ""
    kind: str = "screen"
    note: str = ""
    paramSpec: list[dict] = []
    savedAt: Optional[int] = None


class FormulaImportIn(BaseModel):
    items: list[dict] = []


@router.get("/lib")
def formula_lib():
    """列出服务端保存的全部公式（按保存时间倒序）。"""
    from app.services import formula_store

    return formula_store.as_dict(formula_store.list_items())


@router.post("/lib")
def formula_create(item: FormulaItemIn):
    from app.services import formula_store

    if not item.text.strip():
        raise HTTPException(400, "公式内容为空")
    saved = formula_store.upsert(item.model_dump())
    return {"item": saved, "count": len(formula_store.list_items())}


@router.put("/lib/{item_id}")
def formula_update(item_id: str, item: FormulaItemIn):
    from app.services import formula_store

    if not item.text.strip():
        raise HTTPException(400, "公式内容为空")
    saved = formula_store.upsert(item.model_dump(), item_id=item_id)
    return {"item": saved, "count": len(formula_store.list_items())}


@router.delete("/lib/{item_id}")
def formula_delete(item_id: str):
    from app.services import formula_store

    if not formula_store.delete(item_id):
        raise HTTPException(404, "公式不存在")
    return {"ok": True, "count": len(formula_store.list_items())}


@router.post("/lib/import")
def formula_import(payload: FormulaImportIn):
    """把本机 localStorage 里的旧公式一次性迁到服务端（幂等）。"""
    from app.services import formula_store

    result = formula_store.import_many(payload.items)
    return result


# ── 批量试算 ────────────────────────────────────────────────

class EvalBatchRequest(BaseModel):
    formula: str
    symbols: list[str]
    days: int = 400
    market: str = "cn"
    asset_type: Optional[str] = None
    params: dict[str, float] = {}


@router.post("/eval-batch")
def eval_formula_batch(req: EvalBatchRequest, request: Request):
    """同一公式批量跑多只票，返回每只票各输出线的最新值（试算对比用）。"""
    if not req.formula.strip():
        raise HTTPException(400, "公式为空")
    symbols = [s.strip().upper() for s in (req.symbols or []) if s and s.strip()][:60]
    if not symbols:
        raise HTTPException(400, "请至少填写一个标的")
    repo = request.app.state.repo
    end = date.today()
    start = end - timedelta(days=max(req.days, 60) * 2)
    rows: list[dict] = []
    errors: list[dict] = []
    for symbol in symbols:
        try:
            asset_type = req.asset_type or repo.resolve_asset_type(symbol)
            df = repo.get_daily_asset(asset_type, symbol, start, end, market=req.market)
            if df.is_empty():
                errors.append({"symbol": symbol, "error": "该区间没有日线数据"})
                continue
            df = _with_float_shares(df.sort("date"), repo, symbol, asset_type)
            bars, dates = _bars_from_df(df)
            res = evaluate_formula(req.formula, bars, dates, req.params or None, code=symbol)
            outs = {line["name"]: (line["values"][-1] if line["values"] else None) for line in res.get("lines", [])}
            try:
                name = repo.get_name_map([symbol]).get(symbol)
            except Exception:  # noqa: BLE001
                name = None
            rows.append({
                "symbol": symbol,
                "name": name,
                "date": dates[-1] if dates else None,
                "close": bars["close"][-1] if bars.get("close") else None,
                "outputs": outs,
                "warnings": res.get("warnings") or [],
            })
        except FormulaError as e:
            errors.append({"symbol": symbol, "error": str(e)})
        except Exception as e:  # noqa: BLE001
            errors.append({"symbol": symbol, "error": f"求值失败: {e}"})
    out_names: list[str] = []
    for r in rows:
        for k in r["outputs"]:
            if k not in out_names:
                out_names.append(k)
    return {"rows": rows, "errors": errors, "outputs": out_names}


# ── 历史版本 ────────────────────────────────────────────────

@router.get("/lib/{item_id}/versions")
def formula_versions(item_id: str):
    from app.services import formula_store

    return {"items": formula_store.list_versions(item_id)}


@router.post("/lib/{item_id}/restore/{version_id}")
def formula_restore(item_id: str, version_id: str):
    from app.services import formula_store

    item = formula_store.restore_version(item_id, version_id)
    if not item:
        raise HTTPException(404, "版本不存在")
    return {"item": item}
