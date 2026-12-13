"""东方财富财务数据源 — 免鉴权替代 TickFlow FINANCIAL 套餐。

数据来源 (datacenter-web.eastmoney.com/api/data/v1/get, 公开接口):
  - 利润表     RPT_DMSK_FN_INCOME    (按报告期, 全市场分页)
  - 资产负债表 RPT_DMSK_FN_BALANCE
  - 现金流量表 RPT_DMSK_FN_CASHFLOW
  - 核心指标   RPT_LICO_FN_CPD       (业绩报表: EPS/BPS/ROE/毛利率/同比)
  - 股本       push2 clist f84/f85   (总股本/流通股本快照)

产出与 TickFlow 财务表同名同列 (data/financials/<table>/part.parquet),
前端财务页、财务因子、AI 分析均零改动。
"""
from __future__ import annotations

import asyncio
import logging
from datetime import date
from pathlib import Path
from typing import Any

import polars as pl

logger = logging.getLogger(__name__)

DC_ENDPOINT = "https://datacenter-web.eastmoney.com/api/data/v1/get"
QUOTE_ENDPOINT = "https://push2.eastmoney.com/api/qt/clist/get"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    ),
    "Referer": "https://data.eastmoney.com/",
}
_PAGE_SIZE = 500
_CONCURRENCY = 4
_QUARTERS = 8  # 回溯期数 (2 年), 供财务因子/回测使用
_VALID_SUFFIX = (".SH", ".SZ", ".BJ")


# ---------------------------------------------------------------------------
# 报告期
# ---------------------------------------------------------------------------

def recent_quarters(n: int = _QUARTERS, today: date | None = None) -> list[str]:
    """最近 n 个已结束季度末 (YYYY-MM-DD), 新→旧。"""
    today = today or date.today()
    year, month = today.year, today.month
    if month <= 3:
        y, m = year - 1, 12
    elif month <= 6:
        y, m = year, 3
    elif month <= 9:
        y, m = year, 6
    else:
        y, m = year, 9
    out: list[str] = []
    for _ in range(n):
        day = 31 if m in (3, 12) else 30
        out.append(f"{y}-{m:02d}-{day}")
        if m == 3:
            y, m = y - 1, 12
        elif m == 6:
            m = 3
        elif m == 9:
            m = 6
        else:
            m = 9
    return out


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

async def _get_json(client, params: dict[str, Any], *, tries: int = 3) -> dict:
    last: Exception | None = None
    for i in range(tries):
        try:
            resp = await client.get(DC_ENDPOINT, params=params)
            resp.raise_for_status()
            payload = resp.json()
            result = payload.get("result")
            if result is None:
                return {}
            return result
        except Exception as e:  # noqa: BLE001
            last = e
            await asyncio.sleep(0.4 * (i + 1))
    logger.warning("东财财务接口失败 %s: %s", params.get("reportName"), last)
    return {}


async def _fetch_report(
    client, report_name: str, date_field: str, period: str,
) -> list[dict]:
    """按报告期翻页拉全市场一张报表。"""
    rows: list[dict] = []
    page = 1
    while True:
        result = await _get_json(client, {
            "reportName": report_name,
            "columns": "ALL",
            "filter": f"({date_field}='{period}')",
            "pageNumber": page,
            "pageSize": _PAGE_SIZE,
            "sortColumns": "SECURITY_CODE",
            "sortTypes": 1,
            "source": "WEB",
            "client": "WEB",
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


def _symbol_of(row: dict) -> str:
    secu = str(row.get("SECUCODE") or "").strip().upper()
    if secu.endswith(_VALID_SUFFIX):
        return secu
    return ""


def _num(v: Any) -> float | None:
    if v is None or v == "" or v == "-":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# 三表映射
# ---------------------------------------------------------------------------

def _map_income(rows: list[dict], period: str) -> list[dict]:
    out = []
    for r in rows:
        sym = _symbol_of(r)
        if not sym:
            continue
        revenue = _num(r.get("TOTAL_OPERATE_INCOME"))
        net = _num(r.get("PARENT_NETPROFIT"))
        out.append({
            "symbol": sym,
            "period_end": period,
            "announce_date": (r.get("NOTICE_DATE") or "")[:10] or None,
            "revenue": revenue,
            "total_revenue": revenue,
            "operating_cost": _num(r.get("OPERATE_COST")),
            "operating_profit": _num(r.get("OPERATE_PROFIT")),
            "total_profit": _num(r.get("TOTAL_PROFIT")),
            "selling_expense": _num(r.get("SALE_EXPENSE")),
            "admin_expense": _num(r.get("MANAGE_EXPENSE")),
            "financial_expense": _num(r.get("FINANCE_EXPENSE")),
            "income_tax": _num(r.get("INCOME_TAX")),
            "net_income": net,
            "net_income_attributable": net,
            "net_income_deducted": _num(r.get("DEDUCT_PARENT_NETPROFIT")),
            "rd_expense": None,
            "non_operating_income": None,
            "non_operating_expense": None,
            "basic_eps": None,
            "diluted_eps": None,
        })
    return out


def _map_balance(rows: list[dict], period: str) -> list[dict]:
    out = []
    for r in rows:
        sym = _symbol_of(r)
        if not sym:
            continue
        out.append({
            "symbol": sym,
            "period_end": period,
            "announce_date": (r.get("NOTICE_DATE") or "")[:10] or None,
            "total_assets": _num(r.get("TOTAL_ASSETS")),
            "total_current_assets": None,
            "total_non_current_assets": None,
            "cash_and_equivalents": _num(r.get("MONETARYFUNDS")),
            "accounts_receivable": _num(r.get("ACCOUNTS_RECE")),
            "inventory": _num(r.get("INVENTORY")),
            "fixed_assets": _num(r.get("FIXED_ASSET")),
            "intangible_assets": None,
            "goodwill": None,
            "total_liabilities": _num(r.get("TOTAL_LIABILITIES")),
            "total_current_liabilities": None,
            "total_non_current_liabilities": None,
            "short_term_borrowing": _num(r.get("SHORT_LOAN")),
            "long_term_borrowing": None,
            "accounts_payable": _num(r.get("ACCOUNTS_PAYABLE")),
            "total_equity": _num(r.get("TOTAL_EQUITY")),
            "equity_attributable": None,
            "retained_earnings": None,
            "minority_interest": None,
            "debt_to_asset_ratio": _num(r.get("DEBT_ASSET_RATIO")),
        })
    return out


def _map_cashflow(rows: list[dict], period: str) -> list[dict]:
    out = []
    for r in rows:
        sym = _symbol_of(r)
        if not sym:
            continue
        out.append({
            "symbol": sym,
            "period_end": period,
            "announce_date": (r.get("NOTICE_DATE") or "")[:10] or None,
            "net_operating_cash_flow": _num(r.get("NETCASH_OPERATE")),
            "net_investing_cash_flow": _num(r.get("NETCASH_INVEST")),
            "net_financing_cash_flow": _num(r.get("NETCASH_FINANCE")),
            "capex": _num(r.get("CONSTRUCT_LONG_ASSET")),
            "net_cash_change": _num(r.get("CCE_ADD")),
        })
    return out


def _map_performance(rows: list[dict], period: str) -> dict[str, dict]:
    """业绩报表 → 每股/盈利指标 (供 metrics 补充)。"""
    out: dict[str, dict] = {}
    for r in rows:
        sym = _symbol_of(r)
        if not sym:
            continue
        out[sym] = {
            "eps_basic": _num(r.get("BASIC_EPS")),
            "eps_diluted": None,
            "bps": _num(r.get("BPS")),
            "ocfps": _num(r.get("MGJYXJJE")),
            "roe": _num(r.get("WEIGHTAVG_ROE")),
            "roe_diluted": None,
            "gross_margin": _num(r.get("XSMLL")),
            "revenue_yoy": _num(r.get("YSTZ")),
            "net_income_yoy": _num(r.get("SJLTZ")),
            "announce_date": (r.get("NOTICE_DATE") or "")[:10] or None,
        }
    return out


def _build_metrics(
    income: list[dict], balance: list[dict], cash: list[dict], perf: dict[str, dict],
    period: str,
) -> list[dict]:
    bal_by_sym = {r["symbol"]: r for r in balance}
    cash_by_sym = {r["symbol"]: r for r in cash}
    out: list[dict] = []
    for inc in income:
        sym = inc["symbol"]
        bal = bal_by_sym.get(sym, {})
        cf = cash_by_sym.get(sym, {})
        p = perf.get(sym, {})
        revenue = inc.get("revenue")
        net = inc.get("net_income")
        assets = bal.get("total_assets")
        net_margin = (net / revenue * 100) if revenue and net is not None else None
        roa = (net / assets * 100) if assets and net is not None and assets > 0 else None
        ocf_ratio = (
            (cf.get("net_operating_cash_flow") / revenue * 100)
            if revenue and cf.get("net_operating_cash_flow") is not None else None
        )
        inv = bal.get("inventory")
        inv_turn = (
            inc.get("operating_cost") / inv
            if inv and inc.get("operating_cost") is not None and inv > 0 else None
        )
        row = {
            "symbol": sym,
            "period_end": period,
            "announce_date": inc.get("announce_date") or p.get("announce_date"),
            "eps_basic": p.get("eps_basic"),
            "eps_diluted": None,
            "bps": p.get("bps"),
            "ocfps": p.get("ocfps"),
            "roe": p.get("roe"),
            "roe_diluted": None,
            "roa": roa,
            "gross_margin": p.get("gross_margin"),
            "net_margin": net_margin,
            "debt_to_asset_ratio": bal.get("debt_to_asset_ratio"),
            "revenue_yoy": p.get("revenue_yoy"),
            "net_income_yoy": p.get("net_income_yoy"),
            "operating_cash_to_revenue": ocf_ratio,
            "inventory_turnover": inv_turn,
            "revenue": revenue,
            "net_income": net,
        }
        out.append(row)
    # 有业绩但缺利润表的标的也补一行 (小盘/新三板遗漏时兜底)
    inc_syms = {r["symbol"] for r in income}
    for sym, p in perf.items():
        if sym in inc_syms:
            continue
        out.append({
            "symbol": sym, "period_end": period,
            "announce_date": p.get("announce_date"),
            "eps_basic": p.get("eps_basic"), "eps_diluted": None,
            "bps": p.get("bps"), "ocfps": p.get("ocfps"),
            "roe": p.get("roe"), "roe_diluted": None, "roa": None,
            "gross_margin": p.get("gross_margin"), "net_margin": None,
            "debt_to_asset_ratio": None,
            "revenue_yoy": p.get("revenue_yoy"), "net_income_yoy": p.get("net_income_yoy"),
            "operating_cash_to_revenue": None, "inventory_turnover": None,
            "revenue": None, "net_income": None,
        })
    return out


# ---------------------------------------------------------------------------
# 股本快照
# ---------------------------------------------------------------------------

async def _fetch_shares(client) -> list[dict]:
    """全市场总股本/流通股本 (push2 clist f84/f85)。"""
    fs = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048"
    rows: list[dict] = []
    page = 1
    while True:
        resp = await client.get(QUOTE_ENDPOINT, params={
            "pn": page, "pz": 100, "po": 1, "np": 1,
            "fltt": 2, "invt": 2, "fid": "f12",
            "fs": fs, "fields": "f12,f13,f14,f84,f85",
        }, headers={**HEADERS, "Referer": "https://quote.eastmoney.com/"})
        data = (resp.json() or {}).get("data") or {}
        diff = data.get("diff") or []
        for item in diff:
            code = str(item.get("f12") or "")
            if not code:
                continue
            if code.startswith("6"):
                sym = f"{code}.SH"
            elif code.startswith(("0", "3")):
                sym = f"{code}.SZ"
            elif code.startswith(("4", "8", "9")):
                sym = f"{code}.BJ"
            else:
                continue
            rows.append({
                "symbol": sym,
                "period_end": date.today().isoformat(),
                "announce_date": date.today().isoformat(),
                "total_shares": _num(item.get("f84")),
                "float_shares": _num(item.get("f85")),
            })
        total = int(data.get("total") or 0)
        if not diff or len(rows) >= total:
            break
        page += 1
        if page > 80:
            break
    return _normalize_share_rows(rows)


# A 股流通/总股本正常量级: 1e6 ~ 1e12 股
_SHARE_MIN = 1e6
_SHARE_MAX = 1e12


def _normalize_share_rows(rows: list[dict]) -> list[dict]:
    """股本快照口径校验。

    东财 clist 的 f84/f85 正常情况下直接是"股"。但字段口径一旦错位(或接口
    改版)会拿到 5~86 这种量级的值，直接写进库会把换手率放大到 1e8%。
    这里做两步兜底: 先按量级猜单位(疑似亿股则 ×1e8)，仍不合理就整批丢弃,
    保留旧表不动。
    """
    if not rows:
        return rows
    values = sorted(
        v for r in rows if (v := r.get("float_shares")) is not None and v > 0
    )
    if not values:
        return []
    median = values[len(values) // 2]
    if median < 1e4:  # 疑似"亿股"口径
        for r in rows:
            for key in ("total_shares", "float_shares"):
                if r.get(key) is not None:
                    r[key] = r[key] * 1e8
        values = [v * 1e8 for v in values]
        median = values[len(values) // 2]
    if not (_SHARE_MIN <= median <= _SHARE_MAX):
        logger.warning(
            "东财股本快照口径异常(中位数 %.4g 股), 跳过写入以免污染换手率", median
        )
        return []
    return [
        r for r in rows
        if r.get("float_shares") is not None
        and _SHARE_MIN <= r["float_shares"] <= _SHARE_MAX
    ]


# ---------------------------------------------------------------------------
# 对外
# ---------------------------------------------------------------------------

async def fetch_table_async(table: str, periods: list[str]) -> pl.DataFrame:
    """拉取一张财务表(多期) → DataFrame (tickflow 同构列)。"""
    import httpx

    async with httpx.AsyncClient(timeout=30, headers=HEADERS) as client:
        if table == "shares":
            return pl.DataFrame(await _fetch_shares(client), infer_schema_length=None)

        sem = asyncio.Semaphore(_CONCURRENCY)

        async def load(report: str, date_field: str, period: str) -> list[dict]:
            async with sem:
                return await _fetch_report(client, report, date_field, period)

        if table == "income":
            frames = [await load("RPT_DMSK_FN_INCOME", "REPORT_DATE", p) for p in periods]
            rows = []
            for i, f in enumerate(frames):
                rows.extend(_map_income(f, periods[i]))
            return pl.DataFrame(rows, infer_schema_length=None)

        if table == "balance_sheet":
            frames = [await load("RPT_DMSK_FN_BALANCE", "REPORT_DATE", p) for p in periods]
            rows = []
            for i, f in enumerate(frames):
                rows.extend(_map_balance(f, periods[i]))
            return pl.DataFrame(rows, infer_schema_length=None)

        if table == "cash_flow":
            frames = [await load("RPT_DMSK_FN_CASHFLOW", "REPORT_DATE", p) for p in periods]
            rows = []
            for i, f in enumerate(frames):
                rows.extend(_map_cashflow(f, periods[i]))
            return pl.DataFrame(rows, infer_schema_length=None)

        if table == "metrics":
            inc_frames = [await load("RPT_DMSK_FN_INCOME", "REPORT_DATE", p) for p in periods]
            bal_frames = [await load("RPT_DMSK_FN_BALANCE", "REPORT_DATE", p) for p in periods]
            csh_frames = [await load("RPT_DMSK_FN_CASHFLOW", "REPORT_DATE", p) for p in periods]
            prf_frames = [await load("RPT_LICO_FN_CPD", "REPORTDATE", p) for p in periods]
            rows = []
            for i, period in enumerate(periods):
                inc = _map_income(inc_frames[i], period)
                bal = _map_balance(bal_frames[i], period)
                csh = _map_cashflow(csh_frames[i], period)
                perf = _map_performance(prf_frames[i], period)
                rows.extend(_build_metrics(inc, bal, csh, perf, period))
            return pl.DataFrame(rows, infer_schema_length=None)

    raise ValueError(f"未知财务表: {table}")


def fetch_table(table: str, periods: list[str] | None = None) -> pl.DataFrame:
    """同步入口: 拉取并在 data/financials/<table>/part.parquet 覆盖写入。"""
    periods = periods or recent_quarters()
    return asyncio.run(fetch_table_async(table, periods))


def write_table(table: str, df: pl.DataFrame, data_dir: Path) -> int:
    """覆盖写入单张财务表, 返回行数。"""
    if df.is_empty() or "symbol" not in df.columns:
        return 0
    out_dir = data_dir / "financials" / table
    out_dir.mkdir(parents=True, exist_ok=True)
    df.write_parquet(out_dir / "part.parquet")
    logger.info("东财财务 %s 写入 %d 行", table, df.height)
    return df.height


def sync_all(data_dir: Path, periods: list[str] | None = None) -> dict[str, int]:
    """一次性同步五张表: 三表各拉一次, metrics 复用已拉数据, 不重复请求。"""
    periods = periods or recent_quarters()
    results: dict[str, int] = {}

    def _do(table: str, df: pl.DataFrame) -> None:
        results[table] = write_table(table, df, data_dir)

    try:
        inc_df = fetch_table("income", periods)
        _do("income", inc_df)
        bal_df = fetch_table("balance_sheet", periods)
        _do("balance_sheet", bal_df)
        csh_df = fetch_table("cash_flow", periods)
        _do("cash_flow", csh_df)

        # 业绩报表 (每股/ROE/毛利率/同比) 只需一次抓取
        perf_all = _fetch_performance(periods)
        metrics_rows: list[dict] = []
        for period in periods:
            inc_rows = [r for r in inc_df.to_dicts() if r["period_end"] == period] if not inc_df.is_empty() else []
            bal_rows = [r for r in bal_df.to_dicts() if r["period_end"] == period] if not bal_df.is_empty() else []
            csh_rows = [r for r in csh_df.to_dicts() if r["period_end"] == period] if not csh_df.is_empty() else []
            metrics_rows.extend(_build_metrics(inc_rows, bal_rows, csh_rows, perf_all.get(period, {}), period))
        _do("metrics", pl.DataFrame(metrics_rows, infer_schema_length=None) if metrics_rows else pl.DataFrame())
    except Exception as e:  # noqa: BLE001
        logger.warning("东财财务同步失败: %s", e)

    try:
        results["shares"] = write_table("shares", fetch_table("shares", periods), data_dir)
    except Exception as e:  # noqa: BLE001
        logger.warning("东财股本同步失败: %s", e)
        results["shares"] = 0

    return results


def _fetch_performance(periods: list[str]) -> dict[str, dict[str, dict]]:
    """按报告期拉业绩报表, 返回 {period: {symbol: 指标}}。"""
    import httpx

    async def run() -> dict[str, dict[str, dict]]:
        async with httpx.AsyncClient(timeout=30, headers=HEADERS) as client:
            sem = asyncio.Semaphore(_CONCURRENCY)

            async def load(period: str) -> dict[str, dict]:
                async with sem:
                    rows = await _fetch_report(client, "RPT_LICO_FN_CPD", "REPORTDATE", period)
                return _map_performance(rows, period)

            out = {}
            for period in periods:
                out[period] = await load(period)
            return out

    return asyncio.run(run())


def sync_one(table: str, data_dir: Path, periods: list[str] | None = None) -> int:
    periods = periods or recent_quarters()
    return write_table(table, fetch_table(table, periods), data_dir)
