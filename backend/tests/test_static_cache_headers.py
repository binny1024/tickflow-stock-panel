"""静态资源缓存头回归测试。

对应问题: 前端重新 build 后 chunk 文件名换 hash, 仍开着的旧标签页会去拉已删除的
旧 chunk → 404 → "Failed to fetch dynamically imported module"。除了前端做一次性
重载守卫, 后端必须把两类响应头的语义区分开:

- 命中: /assets/* 200/304 → 长缓存 immutable (文件名带 hash, 内容不可变)
- 未命中: /assets/* 404 → no-store (避免浏览器把"地址不存在"缓存住)
- 其他路径: 不动 (index.html 在 SPA fallback 里单独设 no-store)
"""
from __future__ import annotations

import asyncio

import pytest

from app.main import AssetStaticFiles, asset_cache_control


@pytest.mark.parametrize(
    ("path", "status_code", "expected"),
    [
        ("/assets/index-BofoYPQI.js", 200, "public, max-age=31536000, immutable"),
        ("/assets/Monitor-B1_ixanG.js", 304, "public, max-age=31536000, immutable"),
        ("/assets/Monitor-CamXWKI7.js", 404, "no-store"),
        ("/", 200, None),
        ("/monitor", 200, None),
        ("/api/health", 200, None),
        ("/assets/index-BofoYPQI.js", 500, None),
    ],
)
def test_asset_cache_control(path: str, status_code: int, expected: str | None) -> None:
    assert asset_cache_control(path, status_code) == expected


def _fetch(files: AssetStaticFiles, name: str) -> object:
    scope = {
        "type": "http",
        "method": "GET",
        "path": f"/assets/{name}",
        "root_path": "",
        "headers": [],
        "query_string": b"",
    }
    return asyncio.run(files.get_response(name, scope))


def test_asset_static_files_hit_sets_long_term_cache(tmp_path) -> None:
    (tmp_path / "Monitor-CXoDBa9L.js").write_text("console.log(1)", encoding="utf-8")
    files = AssetStaticFiles(directory=tmp_path)

    response = _fetch(files, "Monitor-CXoDBa9L.js")

    assert response.status_code == 200  # type: ignore[attr-defined]
    assert response.headers["cache-control"] == "public, max-age=31536000, immutable"  # type: ignore[attr-defined]


def test_asset_static_files_missing_sets_no_store(tmp_path) -> None:
    """旧标签页拉已删除的 chunk: StaticFiles 抛 404, 必须自己构造响应才能打 no-store。"""
    files = AssetStaticFiles(directory=tmp_path)

    response = _fetch(files, "Monitor-CamXWKI7.js")

    assert response.status_code == 404  # type: ignore[attr-defined]
    assert response.headers["cache-control"] == "no-store"  # type: ignore[attr-defined]
