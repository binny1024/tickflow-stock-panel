"""内置扩展数据预设 — 概念/行业数据。

设计原则:
  - 扩展数据通用逻辑零改动 (ExtConfig / API / 前端均不动)
  - 仅在本模块做「接口结构 → 本地 schema」的转换
  - 「已存在则跳过」: 绝不覆盖用户已有数据, 老用户零影响
  - 拉取失败只记 warning, 不阻断启动 (保持「没数据也能跑」)

种子数据来源 (2026-11 起改为东方财富公开行情接口, 免鉴权):
  - 概念: https://push2.eastmoney.com/api/qt/clist/get?fs=m:90+t:3  (概念板块列表)
          逐板块取成分 fs=b:BKxxxx, 再按股票聚合
  - 行业: 同上, fs=m:90+t:2 (行业板块列表)
原先的同花顺镜像 shy313.com 已对该接口返回 403「当前用户未获此接口权限」,
故预设 URL 改为内部协议 em://concepts / em://industries, 由 fetch_eastmoney_rows()
落地抓取, 通用定时拉取与「获取数据」按钮都走同一分支。

接入点: app.main.lifespan → ensure_builtin_presets(store.data_dir)
"""
from __future__ import annotations

import asyncio
import logging
import math
from pathlib import Path

from app.services.ext_data import (
    ExtConfig,
    ExtConfigStore,
    ExtField,
    PullConfig,
    rows_to_parquet,
)

logger = logging.getLogger(__name__)

# 种子数据源: 内部协议, 由 fetch_eastmoney_rows() 展开为多请求抓取
_CONCEPT_DATA_URL = "em://concepts"
_INDUSTRY_DATA_URL = "em://industries"
# 旧版第三方镜像 (已 403); 启动时把老配置迁移到新协议
_LEGACY_PRESET_URL_PREFIX = "https://shy313.com/api/plugins/market_flow/exports/"

# 东方财富行情接口 (公开, 免 token)
EM_QUOTE_ENDPOINT = "https://push2.eastmoney.com/api/qt/clist/get"
EM_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
    ),
    "Referer": "https://quote.eastmoney.com/",
}
# 板块列表筛选: t:3=概念板块, t:2=行业板块
EM_BOARD_FILTER = {"concepts": "m:90+t:3", "industries": "m:90+t:2"}


# ---------------------------------------------------------------------------
# 预设定义: 字段结构 + 拉取配方
# ---------------------------------------------------------------------------

def _concept_preset() -> ExtConfig:
    """扩展概念 (ext_gn_ths)。

    接口结构: [{symbol, name, concepts: [概念1, 概念2, ...]}]
    本地 schema: 股票代码 / 股票简称 / 所属概念(分号拼接) / symbol / code
    """
    return ExtConfig(
        id="ext_gn_ths",
        label="扩展概念",
        mode="snapshot",
        fields=[
            ExtField("symbol", "string", "标的代码"),
            ExtField("code", "string", "代码"),
            ExtField("股票代码", "string", "股票代码"),
            ExtField("股票简称", "string", "股票简称"),
            ExtField("所属概念", "string", "所属概念"),
        ],
        description="东方财富概念板块 (免鉴权公开接口, 可在扩展数据页手动更新)",
        symbol_map={"type": "mapped", "col": "股票代码"},
        code_map={"type": "computed", "from": "symbol", "method": "strip_exchange"},
        pull=PullConfig(
            url=_CONCEPT_DATA_URL,
            method="GET",
            schedule_minutes=1440,
            enabled=True,
        ),
    )


def _industry_preset() -> ExtConfig:
    """扩展行业 (ext_hy_ths)。

    接口结构: [{symbol, name, industries: [一级行业, 二级行业, 三级行业]}]
    本地 schema: 股票代码 / 股票简称 / 所属同花顺行业(横杠拼接) / symbol / code
    """
    return ExtConfig(
        id="ext_hy_ths",
        label="扩展行业",
        mode="snapshot",
        fields=[
            ExtField("symbol", "string", "标的代码"),
            ExtField("code", "string", "代码"),
            ExtField("股票代码", "string", "股票代码"),
            ExtField("股票简称", "string", "股票简称"),
            ExtField("所属同花顺行业", "string", "所属同花顺行业"),
        ],
        description="东方财富行业板块 (多级行业链, 免鉴权公开接口, 可在扩展数据页手动更新)",
        symbol_map={"type": "mapped", "col": "股票代码"},
        code_map={"type": "computed", "from": "symbol", "method": "strip_exchange"},
        pull=PullConfig(
            url=_INDUSTRY_DATA_URL,
            method="GET",
            schedule_minutes=1440,
            enabled=True,
        ),
    )


def _presets() -> list[ExtConfig]:
    return [_concept_preset(), _industry_preset()]


# ---------------------------------------------------------------------------
# 接口结构 → 本地 schema 转换 (仅预设使用)
# ---------------------------------------------------------------------------

def _symbol_to_code(symbol: str) -> str:
    """symbol (000001.SZ) → code (000001)。"""
    return symbol.split(".", 1)[0] if "." in symbol else symbol


def _dimension_label(value: object) -> str:
    if value is None or (isinstance(value, float) and not math.isfinite(value)):
        return ""
    text = str(value).strip()
    return "" if text.casefold() in {"nan", "none", "null"} else text


def _flatten_concept_rows(raw_rows: list[dict]) -> list[dict]:
    """概念: concepts 数组 → 分号拼接成「所属概念」字符串。

    [{symbol, name, concepts:[...]}] → [{股票代码, 股票简称, 所属概念, symbol, code}]
    注: code 由 symbol 派生 (000001.SZ → 000001), 因 rows_to_parquet 不执行 code_map。
    """
    out: list[dict] = []
    for r in raw_rows:
        sym = (r.get("symbol") or "").strip()
        if not sym:
            continue
        concepts = r.get("concepts") or []
        labels = [label for c in concepts if (label := _dimension_label(c))]
        out.append({
            "股票代码": sym,
            "股票简称": r.get("name") or "",
            "所属概念": ";".join(labels),
            "symbol": sym,
            "code": _symbol_to_code(sym),
        })
    return out


def _flatten_industry_rows(raw_rows: list[dict]) -> list[dict]:
    """行业: industries 数组 → 横杠拼接成「所属同花顺行业」字符串。

    [{symbol, name, industries:[...]}] → [{股票代码, 股票简称, 所属同花顺行业, symbol, code}]
    """
    out: list[dict] = []
    for r in raw_rows:
        sym = (r.get("symbol") or "").strip()
        if not sym:
            continue
        inds = r.get("industries") or []
        labels = [label for i in inds if (label := _dimension_label(i))]
        out.append({
            "股票代码": sym,
            "股票简称": r.get("name") or "",
            "所属同花顺行业": "-".join(labels),
            "symbol": sym,
            "code": _symbol_to_code(sym),
        })
    return out


# ---------------------------------------------------------------------------
# 拉取执行 (复用 httpx, 不依赖 fetch_and_ingest 的 PullConfig 路径)
# ---------------------------------------------------------------------------

# 部分网络环境 (CDN/WAF/网关) 会把数组包成 {data: [...]}/{list: [...]}/{rows: [...]} 信封。
# 这里做一次兼容解包, 避免误判为「接口返回不是数组」。
_ENVELOPE_KEYS = ("data", "list", "rows", "result", "results")


async def _fetch_json(url: str) -> list[dict]:
    """请求 JSON 接口, 返回行数组。超时 30s, 失败抛异常由调用方兜底。

    兼容两种上游返回形态:
      - 直接是数组: [{...}, ...]          → 原样返回
      - 信封包裹: {data: [{...}]} 等       → 自动解包
    """
    import httpx

    # 部分第三方站点(如同花顺概念镜像 shy313.com)证书过期, 证书校验会直接失败并让
    # 整条预设拉取报错; 这些源只是公开行情快照, 这里降级为不校验证书以保证可用。
    async with httpx.AsyncClient(timeout=30, verify=False) as client:
        resp = await client.get(url)
        resp.raise_for_status()
        data = resp.json()

    if isinstance(data, list):
        return data

    # 信封解包: 在常见键里找第一个值为数组的
    if isinstance(data, dict):
        for key in _ENVELOPE_KEYS:
            inner = data.get(key)
            if isinstance(inner, list):
                return inner
        # 兜底: 遍历所有值, 取第一个数组
        for v in data.values():
            if isinstance(v, list):
                return v

    raise ValueError(
        f"接口返回不是数组 (type={type(data).__name__}), "
        f"响应预览: {str(data)[:200]}"
    )


async def _seed_one(config: ExtConfig, flatten, data_dir: Path) -> int:
    """拉取 + 转换 + 写入单个预设。返回写入行数。"""
    from datetime import date

    if config.pull.url.startswith("em://"):
        raw = await fetch_eastmoney_rows(config.pull.url)
    else:
        raw = await _fetch_json(config.pull.url)
    rows = flatten(raw)
    if not rows:
        raise ValueError(f"接口返回 0 行: {config.pull.url}")
    n = rows_to_parquet(rows, config, data_dir, snapshot_date=date.today())
    return n


# ---------------------------------------------------------------------------
# 东方财富概念/行业抓取
# ---------------------------------------------------------------------------

def _em_symbol(code: object) -> str:
    """东财裸代码 → 带后缀 symbol (6→.SH, 0/3→.SZ, 4/8/9→.BJ)。"""
    c = str(code or "").strip()
    if not c:
        return ""
    if c.startswith("6"):
        return f"{c}.SH"
    if c.startswith(("0", "3")):
        return f"{c}.SZ"
    if c.startswith(("4", "8", "9")):
        return f"{c}.BJ"
    return c


async def _em_get(client, params: dict, *, tries: int = 3) -> dict:
    """请求东财 clist 接口, 返回 data 段。带重试与限流退避。"""
    last: Exception | None = None
    for i in range(tries):
        try:
            resp = await client.get(EM_QUOTE_ENDPOINT, params=params)
            resp.raise_for_status()
            payload = resp.json()
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, dict):
                raise ValueError("东财接口返回 data 为空")
            return data
        except Exception as e:  # noqa: BLE001
            last = e
            await asyncio.sleep(0.4 * (i + 1))
    raise RuntimeError(f"东财接口请求失败: {last}")


async def _em_boards(client, fs: str) -> list[tuple[str, str]]:
    """翻页取板块列表 [(BK代码, 板块名)]。"""
    boards: list[tuple[str, str]] = []
    page = 1
    while True:
        data = await _em_get(client, {
            "pn": page, "pz": 100, "po": 1, "np": 1,
            "fltt": 2, "invt": 2, "fid": "f3",
            "fs": fs, "fields": "f12,f14",
        })
        diff = data.get("diff") or []
        for item in diff:
            code = str(item.get("f12") or "").strip()
            name = str(item.get("f14") or "").strip()
            if code and name:
                boards.append((code, name))
        total = int(data.get("total") or 0)
        if not diff or len(boards) >= total:
            break
        page += 1
        if page > 30:  # 防御: 板块数异常时不死循环
            break
    return boards


async def _em_members(client, board_code: str, sem: asyncio.Semaphore) -> list[dict]:
    """取单个板块成分股 (东财单页最多 100 行, 必须翻页)。"""
    rows: list[dict] = []
    page = 1
    async with sem:
        while True:
            data = await _em_get(client, {
                "pn": page, "pz": 100, "po": 1, "np": 1,
                "fltt": 2, "invt": 2, "fid": "f12",
                "fs": f"b:{board_code}", "fields": "f12,f13,f14",
            })
            diff = data.get("diff") or []
            rows.extend(diff)
            total = int(data.get("total") or 0)
            if not diff or len(rows) >= total:
                break
            page += 1
            if page > 60:  # 防御: 单板块 >6000 只属异常
                break
    return rows


async def fetch_eastmoney_rows(url: str) -> list[dict]:
    """展开 em:// 预设: 拉全部板块 → 拉成分 → 按股票聚合。

    Returns:
        [{"symbol": "600519.SH", "name": "贵州茅台", "concepts": [...]}]
        行业预设返回键名 industries。
    """
    kind = url.split("://", 1)[1] if "://" in url else ""
    fs = EM_BOARD_FILTER.get(kind)
    if fs is None:
        raise ValueError(f"未知的东财预设: {url}")

    import httpx

    async with httpx.AsyncClient(
        timeout=30, headers=EM_HEADERS, follow_redirects=True,
    ) as client:
        boards = await _em_boards(client, fs)
        if not boards:
            raise ValueError("东财板块列表为空")
        sem = asyncio.Semaphore(12)
        member_lists = await asyncio.gather(*[
            _em_members(client, code, sem) for code, _ in boards
        ])

    agg: dict[str, dict] = {}
    for (_, board_name), members in zip(boards, member_lists):
        for row in members:
            symbol = _em_symbol(row.get("f12"))
            if not symbol:
                continue
            rec = agg.setdefault(symbol, {
                "symbol": symbol,
                "name": str(row.get("f14") or ""),
                "items": [],
            })
            if board_name not in rec["items"]:
                rec["items"].append(board_name)

    key = "concepts" if kind == "concepts" else "industries"
    out = [
        {"symbol": rec["symbol"], "name": rec["name"], key: rec["items"]}
        for rec in agg.values()
    ]
    logger.info(
        "东财 %s 抓取完成: %d 个板块 → %d 只标的",
        kind, len(boards), len(out),
    )
    return out


# ---------------------------------------------------------------------------
# 对外入口
# ---------------------------------------------------------------------------

def get_preset(config_id: str) -> ExtConfig | None:
    """按 id 取预设定义 (供 API 层校验 id 合法性)。"""
    for c in _presets():
        if c.id == config_id:
            return c
    return None


async def ensure_builtin_presets(data_dir: Path) -> None:
    """启动时: 为缺失的预设创建 config.json (含 pull 配置), 但【不拉取数据】。

    设计: 数据获取改为用户在概念/行业页手动点「获取数据」触发, 避免启动时
    网络请求阻塞, 也避免「自动拉取」与「用户自主控制」的预期冲突。

    安全保证:
      - 已存在则完全跳过 (绝不覆盖用户数据)
      - 只写 config.json, 失败只记 warning 不阻断启动
    """
    store = ExtConfigStore(data_dir)

    for config in _presets():
        existing = store.get(config.id)
        if existing is not None:
            # 老配置若还指向已 403 的同花顺镜像, 只改 URL 迁移到东财协议;
            # 其余字段(定时/启用状态/用户改动)原样保留。
            if (existing.pull and existing.pull.url
                    and existing.pull.url.startswith(_LEGACY_PRESET_URL_PREFIX)):
                try:
                    old_url = existing.pull.url
                    existing.pull.url = config.pull.url
                    store.upsert(existing)
                    logger.info(
                        "内置扩展表 %s 数据源已迁移: %s → %s",
                        config.id, old_url, config.pull.url,
                    )
                except Exception as e:
                    logger.warning("内置扩展表 %s 迁移失败: %s", config.id, e)
            # 用户已有此表 (老用户 / 自己重建过) → 不覆盖其他配置
            continue
        try:
            store.upsert(config)
            logger.info("内置扩展表 %s 配置已就绪 (待用户手动获取数据)", config.id)
        except Exception as e:
            logger.warning("内置扩展表 %s 配置写入失败 (不影响启动): %s", config.id, e)


async def fetch_preset(config_id: str, data_dir: Path) -> int:
    """手动触发某个预设的数据拉取 (供 API 调用)。

    Raises:
        ValueError: config_id 不是内置预设
        Exception: 网络请求/解析/写入失败 (由 API 层转 HTTP 错误)
    """
    config = get_preset(config_id)
    if config is None:
        raise ValueError(f"未知的内置预设: {config_id}")

    flatten = _flatten_concept_rows if config_id == "ext_gn_ths" else _flatten_industry_rows

    # 确保 config.json 存在 (用户可能从未启动过 ensure_builtin_presets)
    store = ExtConfigStore(data_dir)
    if store.get(config_id) is None:
        store.upsert(config)

    n = await _seed_one(config, flatten, data_dir)
    logger.info("内置扩展表 %s 手动拉取成功: %d 行", config_id, n)
    return n
