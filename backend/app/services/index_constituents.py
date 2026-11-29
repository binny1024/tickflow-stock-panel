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


def get_constituents(symbol: str, force: bool = False) -> dict:
    code = _normalize_code(symbol)
    if code not in INDEX_TYPE:
        raise UnsupportedIndex(
            f"东财暂未提供 {symbol} 的成分股数据（目前支持沪深300、上证50、中证500、科创50、"
            f"深证成指、中证1000、北证50、上证180、国证2000）"
        )
    type_code, index_name = INDEX_TYPE[code]
    path = _cache_path(code)

    now = time.time()
    if not force and path.exists():
        try:
            cached = json.loads(path.read_text(encoding="utf-8"))
            if now - float(cached.get("fetched_at") or 0) < CACHE_TTL:
                cached["cached"] = True
                return cached
        except Exception as e:  # noqa: BLE001
            logger.warning("成分股缓存读取失败 %s: %s", code, e)

    rows = _fetch_all(type_code)
    if not rows:
        raise UnsupportedIndex(f"东财返回空数据（{index_name} / TYPE={type_code}）")

    payload = {
        "symbol": symbol,
        "code": code,
        "index_name": index_name,
        "type": type_code,
        "source": "eastmoney",
        "fetched_at": now,
        "ttl_hours": CACHE_TTL // 3600,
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
