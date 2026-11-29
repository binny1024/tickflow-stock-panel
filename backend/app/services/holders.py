"""东方财富股东户数 / 人均持股 — 单标的按需拉取 + 本地磁盘缓存。

数据来源: datacenter-web.eastmoney.com 公开接口 RPT_HOLDERNUMLATEST
字段:
  HOLDER_NUM     股东户数
  AVG_HOLD_NUM   人均持股(股)
  END_DATE       报告期
  HOLDER_NUM_RATIO 户数环比(%)

股东户数按季披露, 一年最多 4 次变化, 因此缓存 7 天足够;
失败时返回空 dict, 不影响主图其它字段渲染。
"""
from __future__ import annotations

import json
import logging
import time
import urllib.parse
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

ENDPOINT = "https://datacenter-web.eastmoney.com/api/data/v1/get"
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    ),
    "Referer": "https://data.eastmoney.com/",
}
_TTL_SECONDS = 7 * 24 * 3600
_MISS_TTL_SECONDS = 12 * 3600  # 拉不到时短缓存, 避免每次请求都打接口


def _cache_path(data_dir: Path, symbol: str) -> Path:
    return Path(data_dir) / "cache" / "holders" / f"{symbol.replace('.', '_')}.json"


def _fetch(symbol: str) -> dict:
    code, _, suffix = symbol.partition(".")
    if not code or suffix not in ("SH", "SZ", "BJ"):
        return {}
    params = {
        "reportName": "RPT_HOLDERNUMLATEST",
        "columns": "ALL",
        "filter": f'(SECURITY_CODE="{code}")',
        "pageSize": "1",
        "pageNumber": "1",
        "source": "WEB",
        "client": "WEB",
    }
    url = ENDPOINT + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=8) as resp:  # noqa: S310
        payload = json.loads(resp.read().decode("utf-8"))
    rows = ((payload.get("result") or {}).get("data") or [])
    if not rows:
        return {}
    r = rows[0]

    def _num(key):
        v = r.get(key)
        try:
            return float(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    return {
        "holder_num": _num("HOLDER_NUM"),
        "avg_hold_num": _num("AVG_HOLD_NUM"),
        "end_date": (r.get("END_DATE") or "")[:10] or None,
        "holder_num_change_pct": _num("HOLDER_NUM_RATIO"),
    }


def get_holders(data_dir: Path, symbol: str) -> dict:
    """返回 {holder_num, avg_hold_num, end_date, holder_num_change_pct}，带磁盘缓存。"""
    path = _cache_path(data_dir, symbol)
    now = time.time()
    try:
        if path.exists():
            cached = json.loads(path.read_text(encoding="utf-8"))
            age = now - float(cached.get("_fetched_at", 0))
            ttl = _TTL_SECONDS if cached.get("data") else _MISS_TTL_SECONDS
            if age < ttl:
                return cached.get("data") or {}
    except Exception:  # noqa: BLE001
        pass

    try:
        data = _fetch(symbol)
    except Exception as e:  # noqa: BLE001
        logger.debug("股东户数拉取失败 %s: %s", symbol, e)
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
