"""指数成分股（东方财富数据中心）。

数据源：``datacenter-web.eastmoney.com`` 的 ``RPT_INDEX_TS_COMPONENT`` 报表
（字段：SECUCODE / SECURITY_NAME_ABBR / CLOSE_PRICE / CHANGE_RATE / WEIGHT / INDUSTRY），
用 ``TYPE`` 区分指数样本集合。

成分股调整频率很低（中证系列半年调一次），所以落盘缓存，默认 7 天过期；
前端可点「刷新」强制重取。缓存路径 ``<data_dir>/cache/index_constituents/<code>.json``。
"""
from __future__ import annotations

import json
import logging
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

CACHE_TTL = 7 * 24 * 3600

# 指数代码(6位) → (东财 TYPE, 展示名)。只收录已核对样本数量与市场构成的集合，
# 未收录的指数明确返回 unsupported，不猜。
INDEX_TYPE: dict[str, tuple[int, str]] = {
    "000300": (1, "沪深300"),
    "000016": (2, "上证50"),
    "000905": (3, "中证500"),
    "000688": (4, "科创50"),
    "399001": (6, "深证成指"),
    "000852": (7, "中证1000"),
    "899050": (10, "北证50"),
    "000010": (11, "上证180"),
    "399303": (13, "国证2000"),
}

_BASE = (
    "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_INDEX_TS_COMPONENT"
    "&columns=ALL&pageNumber={page}&pageSize={size}&filter={flt}&source=WEB&client=WEB"
)


class UnsupportedIndex(Exception):
    pass


def _cache_path(code: str) -> Path:
    from app.config import settings
    d = settings.data_dir / "cache" / "index_constituents"
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{code}.json"


def _fetch_page(type_code: int, page: int, size: int = 500) -> dict:
    flt = urllib.parse.quote(f'(TYPE="{type_code}")')
    url = _BASE.format(page=page, size=size, flt=flt)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _fetch_all(type_code: int) -> list[dict]:
    rows: list[dict] = []
    page = 1
    while page <= 6:  # 最大 2000+ 只，6 页足够
        payload = _fetch_page(type_code, page)
        result = payload.get("result") or {}
        data = result.get("data") or []
        if not data:
            break
        for r in data:
            rows.append({
                "symbol": r.get("SECUCODE"),
                "code": r.get("SECURITY_CODE"),
                "name": r.get("SECURITY_NAME_ABBR"),
                "price": r.get("CLOSE_PRICE"),
                "change_pct": r.get("CHANGE_RATE"),
                "weight": r.get("WEIGHT"),
                "industry": r.get("INDUSTRY"),
                "region": r.get("REGION"),
                "float_cap": r.get("FREE_CAP"),
                "pe": r.get("PE"),
            })
        total = result.get("count") or 0
        if len(rows) >= total:
            break
        page += 1
    # 按权重降序（无权重的排在后面，按代码）
    rows.sort(key=lambda r: (-(r["weight"] or 0), r["symbol"] or ""))
    return rows


def _normalize_code(symbol: str) -> str:
    s = (symbol or "").strip().upper()
    if "." in s:
        s = s.split(".")[0]
    return s


# ── 全市场型指数：官方名单就是"该市场全部 A 股"，用本地股票池直接合成 ──
LOCAL_POOL: dict[str, tuple[str, str]] = {
    "000001": ("sh_a", "上证指数"),
    "000002": ("cn_a", "Ａ股指数"),
    "000003": ("sh_b", "Ｂ股指数"),
    "399106": ("sz_a", "深证综指"),
    "399101": ("sz_a", "深证A指"),
    "000680": ("sh_kc", "科创综指"),
}

_SINA = (
    "http://vip.stock.finance.sina.com.cn/corp/go.php/vII_NewestComponent/"
    "indexid/{code}.phtml"
)


def _board_of(symbol: str) -> str:
    """把标的归到大板块：sh_a / sh_b / sh_kc / sz_a / bj / other。"""
    s = symbol.upper()
    code, _, suffix = s.rpartition(".") if "." in s else (s, "", "")
    suffix = suffix or ("BJ" if s.startswith(("8", "4", "920")) else "")
    if suffix == "BJ":
        return "bj"
    digits = code or s
    if suffix == "SH":
        if digits.startswith("900"):
            return "sh_b"
        if digits.startswith(("688", "689")):
            return "sh_kc"
        return "sh_a"
    if suffix == "SZ":
        return "sz_a"
    return "other"


_POOL_FILTER = {
    "sh_a": lambda b: b == "sh_a",
    "sh_b": lambda b: b == "sh_b",
    "sh_kc": lambda b: b == "sh_kc",
    "sz_a": lambda b: b == "sz_a",
    "cn_a": lambda b: b in ("sh_a", "sz_a", "sh_kc", "bj"),
}


def _fetch_from_pool(pool_key: str, repo) -> list[dict]:
    """用本地 instruments 生成近似成分名单（官方名单本身就是该市场全样本）。"""
    if repo is None:
        return []
    df = repo.get_instruments_asset("stock")
    if df.is_empty() or "symbol" not in df.columns:
        return []
    keep = _POOL_FILTER[pool_key]
    rows = []
    for r in df.select([c for c in ["symbol", "name"] if c in df.columns]).to_dicts():
        sym = r.get("symbol") or ""
        if not keep(_board_of(sym)):
            continue
        rows.append({
            "symbol": sym,
            "code": sym.split(".")[0],
            "name": r.get("name"),
            "price": None,
            "change_pct": None,
            "weight": None,
            "industry": None,
        })
    return rows


def _sina_page(code: str, page: int) -> str:
    url = _SINA.format(code=code)
    if page > 1:
        url += f"?page={page}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read().decode("gbk", errors="ignore")


def _parse_sina(html: str) -> tuple[str, list[dict], int]:
    """解析新浪「最新成分」页：返回 (指数名, 成分行, 总页数)。"""
    title = re.findall(r"<title>(.*?)_最新成分", html)
    name = title[0].strip() if title else ""
    rows: list[dict] = []
    blocks = re.findall(
        r'<td><div align="center">(\d{6})</div></td>\s*<td><div align="center">'
        r'<a[^>]*>(.*?)</a>', html, flags=re.S)
    suffix = ".SH" if name.startswith(("上证", "沪")) else ".SZ"
    if "创业板" in name or "深证" in name or "国证" in name:
        suffix = ".SZ"
    for code, nm in blocks:
        if code.startswith(("6", "5")):
            suffix = ".SH"
        elif code.startswith(("0", "3")):
            suffix = ".SZ"
        elif code.startswith(("8", "4", "920")):
            suffix = ".BJ"
        rows.append({
            "symbol": f"{code}{suffix}",
            "code": code,
            "name": re.sub(r"<[^>]+>", "", nm).strip(),
            "price": None,
            "change_pct": None,
            "weight": None,
            "industry": None,
        })
    pages = re.findall(r"page=(\d+)&indexid=", html)
    total_pages = max([int(x) for x in pages], default=1)
    return name, rows, total_pages


def _fetch_from_sina(code: str, max_pages: int = 60) -> tuple[str, list[dict]]:
    name, rows, total_pages = _parse_sina(_sina_page(code, 1))
    seen = {r["symbol"] for r in rows}
    for page in range(2, min(total_pages, max_pages) + 1):
        try:
            _, more, _ = _parse_sina(_sina_page(code, page))
        except Exception as e:  # noqa: BLE001
            logger.debug("sina page %s failed: %s", page, e)
            break
        added = 0
        for r in more:
            if r["symbol"] not in seen:
                seen.add(r["symbol"])
                rows.append(r)
                added += 1
        if not added:
            break
    return name, rows


def _fill_quotes(rows: list[dict], repo) -> None:
    """给缺报价的行补上最新收盘/涨跌幅（来源：本地 enriched 最新日缓存）。"""
    if repo is None or not rows:
        return
    try:
        df, _d = repo.get_enriched_latest_asset("stock")
    except Exception as e:  # noqa: BLE001
        logger.debug("补报价失败: %s", e)
        return
    if df is None or df.is_empty() or "symbol" not in df.columns:
        return
    cols = [c for c in ["symbol", "close", "change_pct"] if c in df.columns]
    if "close" not in cols:
        return
    quotes = {r["symbol"]: r for r in df.select(cols).to_dicts()}
    for row in rows:
        q = quotes.get(row["symbol"])
        if not q:
            continue
        if row.get("price") is None:
            row["price"] = q.get("close")
        if row.get("change_pct") is None and q.get("change_pct") is not None:
            row["change_pct"] = q.get("change_pct")


def get_constituents(symbol: str, force: bool = False, repo=None) -> dict:
    """按优先级取成分股：东财 → 本地股票池（全市场型）→ 新浪。

    结果落盘缓存；东财/新浪 7 天，本地池 1 天（新上市要尽快进池）。
    """
    code = _normalize_code(symbol)
    path = _cache_path(code)
    now = time.time()

    if not force and path.exists():
        try:
            cached = json.loads(path.read_text(encoding="utf-8"))
            ttl = int(cached.get("ttl_hours") or CACHE_TTL // 3600) * 3600
            if now - float(cached.get("fetched_at") or 0) < ttl:
                cached["cached"] = True
                return cached
        except Exception as e:  # noqa: BLE001
            logger.warning("成分股缓存读取失败 %s: %s", code, e)

    rows: list[dict] = []
    index_name = ""
    source = ""
    ttl_hours = CACHE_TTL // 3600

    if code in INDEX_TYPE:
        type_code, index_name = INDEX_TYPE[code]
        rows = _fetch_all(type_code)
        source = "eastmoney"
    elif code in LOCAL_POOL:
        pool_key, index_name = LOCAL_POOL[code]
        rows = _fetch_from_pool(pool_key, repo)
        source = "local_pool"
        ttl_hours = 24
    else:
        try:
            index_name, rows = _fetch_from_sina(code)
            source = "sina"
        except Exception as e:  # noqa: BLE001
            logger.warning("新浪成分拉取失败 %s: %s", code, e)

    if not rows:
        raise UnsupportedIndex(
            f"{symbol} 暂无可用的成分股名单（东财、本地股票池、新浪三家都没有）。"
            f"东财覆盖沪深300/上证50/中证500/科创50/深证成指/中证1000/北证50/上证180/国证2000；"
            f"全市场型指数（上证指数/深证综指/科创综指等）走本地股票池；其余指数尝试新浪。"
        )

    if source in ("local_pool", "sina"):
        _fill_quotes(rows, repo)

    payload = {
        "symbol": symbol,
        "code": code,
        "index_name": index_name or code,
        "source": source,
        "fetched_at": now,
        "ttl_hours": ttl_hours,
        "cached": False,
        "total": len(rows),
        "rows": rows,
    }
    try:
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    except Exception as e:  # noqa: BLE001
        logger.warning("成分股缓存写入失败 %s: %s", code, e)
    return payload


def cached_summary() -> list[dict]:
    """列出本地已缓存的指数成分（供界面显示“离线可用”）。"""
    from app.config import settings
    d = settings.data_dir / "cache" / "index_constituents"
    out = []
    if not d.exists():
        return out
    for p in d.glob("*.json"):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            out.append({"code": data.get("code"), "index_name": data.get("index_name"),
                        "total": data.get("total"), "fetched_at": data.get("fetched_at")})
        except Exception:  # noqa: BLE001
            continue
    return sorted(out, key=lambda i: i.get("code") or "")
