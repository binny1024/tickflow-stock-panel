# TickFlow 面板 —— AS 云服务器部署记录

部署日期：2026-11-29
服务器：腾讯云 Ubuntu 22.04（4 核 / 3.6G 内存 / 60G 盘），`root@123.207.201.177`
域名：<https://as.kfxh.work>（宝塔托管，证书 `/www/server/panel/vhost/cert/as.kfxh.work/`，有效期至 2027-02-26）

## 为什么不用 Docker

服务器只有 3.6G 内存且已跑其他容器，Docker 两阶段构建（node 前端 + 大量 Python wheel）峰值容易 OOM。
改为**源码 + systemd**：后端 uv 虚拟环境，前端 `pnpm build` 产出 `frontend/dist` 由 FastAPI 同源托管，nginx 反代 3018。

## 目录与进程

| 项 | 路径 / 命令 |
| --- | --- |
| 代码 | `/opt/tickflow`（含 `.git`，remote 指向 fork） |
| 数据 | `/opt/tickflow/data`（从本机同步 360M，含日K、enriched、财务、两融、概念/行业） |
| Python | uv 管理的 3.12，venv 在 `/opt/tickflow/backend/.venv` |
| 前端产物 | `/opt/tickflow/frontend/dist` |
| 服务 | `systemctl status tickflow` / `journalctl -u tickflow -f` |
| 端口 | 仅监听 `127.0.0.1:3018`，不对外 |
| nginx | `/www/server/panel/vhost/nginx/extension/as.kfxh.work/tickflow.conf`（`location ^~ /` 反代，SSE 关 buffering） |

## 首次部署步骤

```bash
# 1. 代码（本机执行，排除 data/.venv/node_modules；注意别用 --exclude=data，会误伤 frontend/src/components/data）
tar -czf - --exclude=data --exclude=frontend/node_modules --exclude=backend/.venv . | ssh as "tar xzf - -C /opt/tickflow"

# 2. 数据
tar -czf - --exclude=data/_backup_multimarket data | ssh as "tar xzf - -C /opt/tickflow"

# 3. 依赖（服务器）
pip3 install uv -i https://pypi.tuna.tsinghua.edu.cn/simple
uv python install 3.12
cd /opt/tickflow/backend && UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple uv sync --extra backtest
cd /opt/tickflow/frontend && npm i -g pnpm@9 && pnpm install && pnpm build

# 4. systemd + nginx
cp deploy/tickflow.service /etc/systemd/system/ && systemctl enable tickflow --now
cp deploy/nginx-tickflow.conf /www/server/panel/vhost/nginx/extension/as.kfxh.work/tickflow.conf
nginx -t && nginx -s reload
```

## 后续更新

```bash
# 本机提交推送后，增量同步代码（同样排除 data）
tar -czf - --exclude=data --exclude=frontend/node_modules --exclude=backend/.venv backend frontend/src frontend/package.json frontend/pnpm-lock.yaml \
  | ssh as "tar xzf - -C /opt/tickflow"
ssh as "cd /opt/tickflow/frontend && pnpm build && systemctl restart tickflow"
```

仅改后端时可跳过 `pnpm build`。

## 运行注意

- `.env` 在 `/opt/tickflow/.env`（600），`DATA_DIR=/opt/tickflow/data`，`AUTH_PASSWORD` 已在首次部署时预置；
- TickFlow API Key 目前为空（Free 模式），与本地一致；如需解锁全量数据，在 `.env` 填 `TICKFLOW_API_KEY` 后重启；
- 内存余量约 1G，盘后 15:30 管道运行时压力最大，建议观察 `journalctl` 有无 OOM；必要时停止 rustdesk/apphub 等非必要容器；
- 磁盘 17G 可用，data 会随日K增长，建议后续挂独立盘或定期清理 `data/backtest_results`、`ai_cache`。
