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

## 全量重算压测（2026-11-29）

在 AS 服务器上执行 `POST /api/kline/rebuild_enriched`：

- 耗时 **10 秒**，242 个交易日、133 万行全部重算；
- 进程 RSS 峰值 **1.61GB**（基线 1.5GB），系统可用内存最低 ~1.0G，未触发 OOM，swap 没有明显增长；
- 重算后 `/api/data/status` 行数一致，连板梯队、日K、财务接口均正常。

首次触发时被覆盖保护拦下：`cn` 目录里残留 18 个「只有港美股行情」的 0 行分区（元旦、春节、清明等 A 股休市日），
全量产出不含这些日期，于是报「缺少已有日期分区，拒绝覆盖」。已做两件事：

1. 删除这 18 个空分区（日K + enriched 各一份）；
2. `run_pipeline` 覆盖检查改为只统计非空分区，并顺手清掉 0 行目录，避免其它实例再被拦。

## 完整管道压测（2026-11-29）

在 AS 服务器手动触发 `POST /api/pipeline/run`（维表 → 日K → 指数 → enriched → 深度/主线），全程采样 5 秒一次：

- 总耗时 **136 秒**，终态 succeeded，`stage_errors` 为空；
- 进程 RSS 峰值 **2.15GB**（约 2101MB），平时基线 1.5GB，峰值出现在日K批量拉取/指标计算阶段；
- 系统可用内存最低 **543MB**，swap 未被吃满，`dmesg` 无 OOM kill；
- 结束后回落到 1.7GB，服务 active，连板梯队/日K/数据页接口正常；
- 当天是周日，只刷新了最近 2 个交易日，`enriched_days=0`（周五分区已存在），没有新增分区。

结论：3.6G 内存可以跑完整管道，但 543MB 余量偏薄，交易日（有新 K 线 + 更多落盘合并）时建议留意；
若想更稳，可把 `SYM_BATCH` 调小或给机器加 2G swap。

## Swap 扩容（2026-11-29）

原机只有 `/swapfile` 4G，管道峰值时可用内存最低 543MB，余量偏薄。已新增 2G：

- `fallocate -l 2G /swapfile2 && mkswap && swapon`，`/etc/fstab` 已登记，重启自动挂载；
- 当前 swap 总量 **6G**（4G + 2G），`vm.swappiness=10`（偏保守，尽量不用 swap，只在峰值兜底）；
- 扩容后未重启服务，`swapon --show` 显示两个 swap 文件均 active。
