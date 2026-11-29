"""通达信公式库持久化。

存储位置: ``data/user_data/formulas.json``，结构 ``{"items": [...]}``。
早期版本公式只存在浏览器 localStorage，跨设备/清缓存即丢；这里改为服务端存一份，
前端 localStorage 仅作为离线缓存。

并发：进程内一把锁 + 临时文件原子替换，避免两个请求交叉写坏 JSON。
"""
from __future__ import annotations

import json
import logging
import re
import os
import threading
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_lock = threading.Lock()

MAX_TEXT = 20_000
MAX_NAME = 64


def _path() -> Path:
    from app.config import settings
    p = settings.data_dir / "user_data" / "formulas.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _read() -> list[dict]:
    p = _path()
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except Exception as e:  # noqa: BLE001
        logger.warning("formulas.json malformed: %s", e)
        return []
    items = raw.get("items") if isinstance(raw, dict) else raw
    return [i for i in items if isinstance(i, dict)] if isinstance(items, list) else []


def _write(items: list[dict]) -> None:
    p = _path()
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"items": items}, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, p)


def _normalize(raw: dict, existing_id: str | None = None) -> dict:
    kind = str(raw.get("kind") or "screen").lower()
    if kind not in ("main", "screen"):
        kind = "screen"
    text = str(raw.get("text") or "").strip()
    name = str(raw.get("name") or "").strip()[:MAX_NAME] or text.splitlines()[0][:MAX_NAME] or "未命名公式"
    params = str(raw.get("params") or "").strip()[:400]
    fid = existing_id or str(raw.get("id") or "").strip() or f"f{int(time.time() * 1000)}"
    saved_at = raw.get("savedAt")
    try:
        saved_at = int(saved_at)
    except (TypeError, ValueError):
        saved_at = int(time.time() * 1000)
    spec: list[dict] = []
    raw_spec = raw.get("paramSpec") or raw.get("param_spec") or []
    if isinstance(raw_spec, list):
        for p in raw_spec[:24]:
            if not isinstance(p, dict):
                continue
            nm = str(p.get("name") or "").strip().upper()[:16]
            if not re.fullmatch(r"[A-Z_][A-Z0-9_]*", nm):
                continue

            def _num(key: str, fallback: float) -> float:
                try:
                    return float(p.get(key))
                except (TypeError, ValueError):
                    return fallback

            dflt = _num("default", 0.0)
            spec.append({
                "name": nm,
                "default": dflt,
                "min": _num("min", dflt * 3 if dflt < 0 else 0.0),
                "max": _num("max", max(abs(dflt) * 3, dflt + 10) if dflt else 100.0),
            })

    return {
        "id": fid,
        "name": name,
        "text": text[:MAX_TEXT],
        "params": params,
        "kind": kind,
        "savedAt": saved_at,
        "note": str(raw.get("note") or "")[:200],
        "paramSpec": spec,
    }


def list_items() -> list[dict]:
    with _lock:
        return sorted(_read(), key=lambda i: -(i.get("savedAt") or 0))


def upsert(raw: dict, item_id: str | None = None) -> dict:
    """新增或覆盖。item_id 为空时按 name+kind 去重（同名同类型视为覆盖）。"""
    with _lock:
        items = _read()
        item = _normalize(raw, item_id)
        hit = None
        if item_id:
            hit = next((i for i in items if i.get("id") == item_id), None)
        else:
            hit = next((i for i in items
                        if i.get("id") == item["id"]
                        or (i.get("name") == item["name"] and i.get("kind") == item["kind"])), None)
        if hit:
            item["id"] = hit.get("id", item["id"])
            # 正文或参数发生变化时，把旧版本塞进历史（最多保留 20 条）
            if hit.get("text") != item["text"] or hit.get("params") != item["params"]:
                ver = {
                    "id": f"v{int(time.time() * 1000)}",
                    "text": hit.get("text") or "",
                    "params": hit.get("params") or "",
                    "kind": hit.get("kind") or item["kind"],
                    "savedAt": hit.get("savedAt") or 0,
                }
                item["versions"] = ([ver] + list(hit.get("versions") or []))[:20]
            else:
                item["versions"] = list(hit.get("versions") or [])
            items = [item if i is hit else i for i in items]
        else:
            items.insert(0, item)
        _write(items)
        return item


def delete(item_id: str) -> bool:
    with _lock:
        items = _read()
        keep = [i for i in items if i.get("id") != item_id]
        if len(keep) == len(items):
            return False
        _write(keep)
        return True


def import_many(raw_items: list[dict]) -> dict:
    """把浏览器 localStorage 里的公式一次性搬上来（按 name+kind 幂等）。"""
    added = 0
    skipped = 0
    with _lock:
        items = _read()
        for raw in raw_items:
            if not isinstance(raw, dict) or not str(raw.get("text") or "").strip():
                continue
            item = _normalize(raw)
            dup = next((i for i in items
                        if i.get("id") == item["id"]
                        or (i.get("name") == item["name"] and i.get("kind") == item["kind"])), None)
            if dup:
                skipped += 1
                continue
            items.insert(0, item)
            added += 1
        if added:
            _write(items)
    return {"added": added, "skipped": skipped, "total": len(items)}


def as_dict(items: list[dict]) -> dict[str, Any]:
    return {"items": items, "count": len(items)}


def list_versions(item_id: str) -> list[dict]:
    with _lock:
        for i in _read():
            if i.get("id") == item_id:
                return list(i.get("versions") or [])
    return []


def restore_version(item_id: str, version_id: str) -> dict | None:
    """把某个历史版本恢复成当前内容（当前内容会作为新版本入栈，可再次回滚）。"""
    with _lock:
        items = _read()
        for idx, i in enumerate(items):
            if i.get("id") != item_id:
                continue
            versions = list(i.get("versions") or [])
            target = next((v for v in versions if v.get("id") == version_id), None)
            if not target:
                return None
            current = {
                "id": f"v{int(time.time() * 1000)}",
                "text": i.get("text") or "",
                "params": i.get("params") or "",
                "kind": i.get("kind") or "screen",
                "savedAt": i.get("savedAt") or 0,
            }
            restored = {**i, "text": target.get("text") or "", "params": target.get("params") or "",
                        "savedAt": int(time.time() * 1000),
                        "versions": ([current] + [v for v in versions if v.get("id") != version_id])[:20]}
            items[idx] = restored
            _write(items)
            return restored
    return None
