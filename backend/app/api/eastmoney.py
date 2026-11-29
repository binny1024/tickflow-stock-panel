"""东方财富自选股 API — 用浏览器缓存的 Cookie 把个股加进东财自选。

Cookie 只在请求里透传, 不落库、不写盘。
"""
from __future__ import annotations

import json
import re
import time

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/eastmoney", tags=["eastmoney"])

TEMPLATE_URL = (
    "https://myfavor.eastmoney.com/v4/webouter/asz"
    "?appkey=e9166c7e9cdfad3aa3fd7d93b757e9b1"
    "&cb=jQuery3710026947945545375718_{ts}"
    "&g=1&sc={code}&_={ts}"
)

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
    ),
    "Referer": "https://quote.eastmoney.com/",
}


class AddFavoriteRequest(BaseModel):
    symbol: str = Field(..., description="代码, 支持 600000.SH / 000001.SZ / 600000 三种写法")
    cookie: str = Field(..., description="东财登录态 Cookie (由前端本地缓存提供)")


def _normalize(symbol: str) -> str:
    """东财 sc 参数: 沪市 1$600000, 深市 0$000001"""
    code = symbol.split(".")[0].strip()
    if not code.isdigit() or len(code) != 6:
        raise HTTPException(status_code=400, detail="股票代码格式不对")
    prefix = "1%24" if code.startswith("6") else "0%24"
    return f"{prefix}{code}"


@router.post("/favorite/add")
def add_favorite(payload: AddFavoriteRequest):
    cookie = re.sub(r"^\s*cookie\s*:\s*", "", payload.cookie.strip(), flags=re.I)
    if not cookie:
        raise HTTPException(status_code=400, detail="缺少东财 Cookie")
    ts = int(time.time() * 1000)
    url = TEMPLATE_URL.format(code=_normalize(payload.symbol), ts=ts)
    headers = {**HEADERS, "Cookie": cookie}
    try:
        with httpx.Client(timeout=10.0) as client:
            resp = client.get(url, headers=headers)
        resp.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"请求东财失败: {exc}") from exc
    match = re.search(r"\((.*)\)\s*;?\s*$", resp.text, re.S)
    if not match:
        raise HTTPException(status_code=502, detail=f"东财返回无法解析: {resp.text[:120]}")
    try:
        data = json.loads(match.group(1))
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=502, detail=f"东财返回不是 JSON: {resp.text[:120]}") from exc
    state = data.get("state")
    ok = state == 0
    message = "已加入东财自选" if ok else (data.get("message") or str(data))
    return {"ok": ok, "state": state, "message": message}
