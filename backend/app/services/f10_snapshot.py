"""东方财富 F10 轻量快照 — 主营业务 / 主营构成 / 十大流通股东。

数据来源(均为公开接口):
  datacenter-web.eastmoney.com  RPT_F10_BASIC_ORGINFO  公司概况(含 MAIN_BUSINESS)
  datacenter-web.eastmoney.com  RPT_F10_FN_MAINOP      主营构成(按产品/行业/地区)
  emweb.securities.eastmoney.com  ShareholderResearch  十大流通股东(sdltgd)

都是季度级数据, 磁盘缓存 7 天; 任一项失败只返回空, 不影响其它字段。
"""
from __future__ import annotations

import json
import logging
import time
import urllib.parse
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

DATACENTER = "https://datacenter-web.eastmoney.com/api/data/v1/get"
EMWEB = "https://emweb.securities.eastmoney.com/PC_HSF10/{page}/PageAjax"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    ),
    "Referer": "https://data.eastmoney.com/",
}
_TTL_SECONDS = 7 * 24 * 3600
_MISS_TTL_SECONDS = 12 * 3600


def _cache_path(data_dir: Path, symbol: str) -> Path:
    return Path(data_dir) / "cache" / "f10" / f"{symbol.replace('.', '_')}.json"


def _datacenter(report_name: str, flt: str, page_size: int = 20) -> list[dict]:
    params = {
        "reportName": report_name,
        "columns": "ALL",
        "filter": flt,
        "pageSize": str(page_size),
        "pageNumber": "1",
        "source": "WEB",
        "client": "WEB",
    }
    url = DATACENTER + "?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(  # noqa: S310
        urllib.request.Request(url, headers=HEADERS), timeout=10
    ) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    return ((payload.get("result") or {}).get("data") or [])


def _emweb(page: str, code: str) -> dict:
    url = EMWEB.format(page=page) + "?code=" + code
    with urllib.request.urlopen(  # noqa: S310
        urllib.request.Request(url, headers=HEADERS), timeout=10
    ) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _num(v):
    try:
        return float(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def _fetch(symbol: str) -> dict:
    code, _, suffix = symbol.partition(".")
    if not code or suffix not in ("SH", "SZ", "BJ"):
        return {}
    secucode = f"{code}.{suffix}"
    result: dict = {"main_business": None, "business_scope": None, "revenue": None, "holders": []}

    # 1) 公司概况: 主营业务 + 经营范围
    try:
        rows = _datacenter("RPT_F10_BASIC_ORGINFO", f'(SECUCODE="{secucode}")', 1)
        if rows:
            result["main_business"] = (rows[0].get("MAIN_BUSINESS") or "").strip() or None
            result["business_scope"] = (rows[0].get("BUSINESS_SCOPE") or "").strip() or None
    except Exception as e:  # noqa: BLE001
        logger.debug("F10 公司概况失败 %s: %s", symbol, e)

    # 2) 主营构成: BusinessAnalysis 接口按 行业/产品/地区 三类给全, 比 datacenter 全量
    try:
        payload = _emweb("BusinessAnalysis", secucode)
        rows = payload.get("zygcfx") or []
        if rows:
            latest_date = max((r.get("REPORT_DATE") or "") for r in rows)
            latest = [r for r in rows if (r.get("REPORT_DATE") or "") == latest_date]
            # MAINOP_TYPE: 1=按行业 2=按产品 3=按地区
            buckets: dict[str, list[dict]] = {"1": [], "2": [], "3": []}
            for r in latest:
                t = str(r.get("MAINOP_TYPE") or "")
                if t not in buckets:
                    continue
                buckets[t].append({
                    "name": (r.get("ITEM_NAME") or "").strip(),
                    "income": _num(r.get("MAIN_BUSINESS_INCOME")),
                    "ratio": _num(r.get("MBI_RATIO")),
                    "gross": _num(r.get("GROSS_RPOFIT_RATIO")),
                    "profit_ratio": _num(r.get("MBR_RATIO")),
                })
            for t in buckets:
                buckets[t].sort(key=lambda x: x["income"] or 0, reverse=True)
            total = None
            for item in buckets["2"] or buckets["1"] or buckets["3"]:
                if item["income"] and item["ratio"]:
                    total = item["income"] / item["ratio"]
                    break
            report_date = latest_date[:10]
            result["revenue"] = {
                "report": report_date,
                "date": report_date,
                "total_income": round(total, 2) if total else None,
                "by_industry": buckets["1"],
                "by_product": buckets["2"],
                "by_region": buckets["3"],
            }
    except Exception as e:  # noqa: BLE001
        logger.debug("F10 主营构成(BusinessAnalysis) 失败 %s: %s", symbol, e)

    # 兜底: BusinessAnalysis 不可用时退回 datacenter RPT_F10_FN_MAINOP
    if not result.get("revenue"):
        try:
            rows = _datacenter("RPT_F10_FN_MAINOP", f'(SECUCODE="{secucode}")', 60)
            if rows:
                rows.sort(key=lambda r: (r.get("REPORT_DATE") or ""), reverse=True)
                latest_date = rows[0].get("REPORT_DATE") or ""
                latest = [r for r in rows if (r.get("REPORT_DATE") or "") == latest_date]
                buckets2: dict[str, list[dict]] = {"1": [], "2": [], "3": []}
                for r in latest:
                    t = str(r.get("MAINOP_TYPE") or "")
                    if t in buckets2:
                        buckets2[t].append({
                            "name": (r.get("ITEM_NAME") or "").strip(),
                            "income": _num(r.get("MAIN_BUSINESS_INCOME")),
                            "ratio": _num(r.get("MBI_RATIO")),
                            "gross": _num(r.get("GROSS_RPOFIT_RATIO")),
                            "profit_ratio": _num(r.get("MBR_RATIO")),
                        })
                for t in buckets2:
                    buckets2[t].sort(key=lambda x: x["income"] or 0, reverse=True)
                result["revenue"] = {
                    "report": (latest[0].get("REPORT_NAME") or "").strip(),
                    "date": latest_date[:10],
                    "total_income": _num(latest[0].get("TOTAL_BUSINESS_INCOME")),
                    "by_industry": buckets2["1"],
                    "by_product": buckets2["2"],
                    "by_region": buckets2["3"],
                }
        except Exception as e:  # noqa: BLE001
            logger.debug("F10 主营构成(datacenter) 失败 %s: %s", symbol, e)

    # 3) 十大流通股东(最新报告期) + 增减
    try:
        payload = _emweb("ShareholderResearch", secucode)
        rows = payload.get("sdltgd") or []
        if rows:
            latest_date = max((r.get("END_DATE") or "") for r in rows)
            latest = [r for r in rows if (r.get("END_DATE") or "") == latest_date]
            latest.sort(key=lambda r: r.get("HOLDER_RANK") or 0)
            for r in latest:
                chg = r.get("HOLD_NUM_CHANGE")
                num = None
                if isinstance(chg, (int, float)):
                    num = float(chg)
                elif isinstance(chg, str):
                    try:
                        num = float(chg.replace(",", "").strip())
                    except ValueError:
                        num = None
                if num is not None:
                    chg = "增持" if num > 0 else ("减持" if num < 0 else "不变")
                result["holders"].append({
                    "rank": r.get("HOLDER_RANK"),
                    "name": (r.get("HOLDER_NAME") or "").strip(),
                    "type": r.get("HOLDER_TYPE"),
                    "hold_num": _num(r.get("HOLD_NUM")),
                    "ratio": _num(r.get("FREE_HOLDNUM_RATIO")),
                    "change": str(chg).strip() if chg else None,
                    "change_ratio": _num(r.get("CHANGE_RATIO")),
                })
            result["holders_date"] = latest_date[:10]
    except Exception as e:  # noqa: BLE001
        logger.debug("F10 股东失败 %s: %s", symbol, e)

    return result


def get_f10(data_dir: Path, symbol: str) -> dict:
    """返回 {main_business, business_scope, revenue, holders, holders_date}，带磁盘缓存。"""
    path = _cache_path(data_dir, symbol)
    now = time.time()
    try:
        if path.exists():
            cached = json.loads(path.read_text(encoding="utf-8"))
            age = now - float(cached.get("_fetched_at", 0))
            has_data = bool(cached.get("data"))
            ttl = _TTL_SECONDS if has_data else _MISS_TTL_SECONDS
            if age < ttl:
                return cached.get("data") or {}
    except Exception:  # noqa: BLE001
        pass

    try:
        data = _fetch(symbol)
    except Exception as e:  # noqa: BLE001
        logger.debug("F10 拉取失败 %s: %s", symbol, e)
        data = {}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps({"_fetched_at": now, "data": data}, ensure_ascii=False),
            encoding="utf-8",
        )
    except Exception:  # noqa: BLE001
        pass
    return data
