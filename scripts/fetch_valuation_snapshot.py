"""拉取 A 股全市场的估值与股东户数快照（东财公开接口，免 key）。

产出: data/ext_data/valuation_cn/snapshot.parquet
字段: symbol / name / pe_ttm / pb / total_mv / float_mv / price / change_pct
       holder_num / holder_end_date / holder_chg / holder_chg_pct

用法:
    backend/.venv/bin/python scripts/fetch_valuation_snapshot.py

说明:
- 市盈率口径是东财的「市盈率(动态)」(f9), 市净率 f23, 总市值 f20, 流通市值 f21。
- 股东户数是东财数据中心「最新股东户数」表(RPT_HOLDERNUMLATEST), 每股只保留最新一期。
- 全市场约 5500 只, 单次全量约 20~40 秒, 建议每天收盘后跑一次(cron 或日更流水线)。
"""

from __future__ import annotations

import json
import ssl
import sys
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

import polars as pl

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "ext_data" / "valuation_cn" / "snapshot.parquet"

QUOTE_URL = "https://push2.eastmoney.com/api/qt/clist/get"
HOLDER_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get"
QUOTE_FIELDS = "f12,f14,f9,f23,f20,f21,f2,f3"
FS_ALL_A = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048"


def _ctx() -> ssl.SSLContext:
    # 东财证书链在本机会校验失败, 这里同为公开行情快照, 关闭校验。
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _get(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=30, context=_ctx()) as resp:
        return json.loads(resp.read().decode("utf-8"))


def to_symbol(code: str) -> str:
    code = str(code).strip()
    if code.startswith(("6", "5")):
        return f"{code}.SH"
    if code.startswith(("4", "8", "9")):
        return f"{code}.BJ"
    return f"{code}.SZ"


def _num(v) -> float | None:
    if v in ("-", "", None):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def fetch_quotes() -> list[dict]:
    rows: list[dict] = []
    # 东财 clist 单页最多回 100 行(pz>100 会被截断), 因此按「翻到空页」为止来终止。
    page, size = 1, 100
    while True:
        query = urllib.parse.urlencode({
            "pn": page, "pz": size, "po": 1, "np": 1, "fltt": 2, "invt": 2,
            "fid": "f12", "fs": FS_ALL_A, "fields": QUOTE_FIELDS,
        })
        data = (_get(f"{QUOTE_URL}?{query}") or {}).get("data") or {}
        diff = data.get("diff") or []
        if not diff:
            break
        for d in diff:
            code = str(d.get("f12") or "")
            if not code:
                continue
            rows.append({
                "symbol": to_symbol(code),
                "name": d.get("f14"),
                "price": _num(d.get("f2")),
                "change_pct": _num(d.get("f3")),
                "pe_ttm": _num(d.get("f9")),
                "pb": _num(d.get("f23")),
                "total_mv": _num(d.get("f20")),
                "float_mv": _num(d.get("f21")),
            })
        if len(diff) < size:
            break
        page += 1
        if page > 80:
            break
    return rows


def fetch_holders() -> list[dict]:
    rows: list[dict] = []
    page, size = 1, 500
    while True:
        query = urllib.parse.urlencode({
            "reportName": "RPT_HOLDERNUMLATEST",
            "columns": "SECURITY_CODE,HOLDER_NUM,END_DATE,HOLDER_NUM_CHANGE,HOLDER_NUM_RATIO",
            "pageNumber": page, "pageSize": size,
            "sortColumns": "SECURITY_CODE", "sortTypes": 1,
        })
        payload = _get(f"{HOLDER_URL}?{query}")
        result = (payload or {}).get("result") or {}
        data = result.get("data") or []
        if not data:
            break
        for d in data:
            code = str(d.get("SECURITY_CODE") or "")
            if not code:
                continue
            rows.append({
                "symbol": to_symbol(code),
                "holder_num": _num(d.get("HOLDER_NUM")),
                "holder_end_date": str(d.get("END_DATE") or "")[:10],
                "holder_chg": _num(d.get("HOLDER_NUM_CHANGE")),
                "holder_chg_pct": _num(d.get("HOLDER_NUM_RATIO")),
            })
        pages = int(result.get("pages") or 1)
        if page >= pages:
            break
        page += 1
    return rows


def main() -> int:
    quotes = fetch_quotes()
    holders = fetch_holders()
    print(f"quotes={len(quotes)} holders={len(holders)}")

    df_q = pl.DataFrame(quotes, infer_schema_length=None)
    df_h = pl.DataFrame(holders, infer_schema_length=None)
    df = df_q.join(df_h, on="symbol", how="left")
    df = df.unique(subset=["symbol"], keep="first").sort("symbol")
    df = df.with_columns(pl.lit(datetime.now().strftime("%Y-%m-%d %H:%M:%S")).alias("fetched_at"))

    OUT.parent.mkdir(parents=True, exist_ok=True)
    df.write_parquet(OUT)
    print(f"写盘 {OUT} rows={df.height} cols={len(df.columns)}")
    print(df.select(["symbol", "pe_ttm", "pb", "holder_num"]).head(5))
    return 0


if __name__ == "__main__":
    sys.exit(main())
