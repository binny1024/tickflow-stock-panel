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

## enriched 批次调小至 500（2026-11-29，长期保持）

`SYM_BATCH` 取自偏好 `enriched_batch_size`（`preferences.get_enriched_batch_size()`，默认 1000，可设 10–6000）。
服务器上通过接口写入 **500**，写入位置 `data/preferences.json`，重启服务/重启机器都不丢：

```bash
curl -b cookie -X PUT https://as.kfxh.work/api/settings/preferences/enriched-batch-size \
  -H 'Content-Type: application/json' -d '{"size":500}'
# 复核：GET /api/settings → enriched_batch_size
```

500 时 5895 只拆成 **12 批**（原 1000 为 6 批）。同条件完整管道复测对比：

| 批次 | 耗时 | RSS 峰值 | 峰值较基线增量 | 系统可用内存最低 |
| --- | --- | --- | --- | --- |
| 1000 | 136s | 2101MB | ~650MB（基线 1.5G） | 543MB |
| 500 | 87s | 2264MB | ~251MB（基线 2013MB） | 636MB |

500 的绝对峰值看着更高，是因为上一轮跑完常驻内存（2013MB）没回落，采样起点就已在 2G；
按**增量**看，单批内存需求降了约 60%，可用内存余量也更宽。结论：长期保持 500，代码默认值仍留 1000 作为未配置时的兜底。

## 内核内存参数取舍（结论）

- `vm.swappiness=10` 已生效且合适：这是「回收文件页 vs 换出匿名页」的权重，不是使用阈值；
  跑大 parquet 的场景宁愿丢 page cache 也不愿同步换入换出，保持 10。
- **zswap 已启用（2026-11-29）**：匿名页先压缩进内存池（`lz4` + `max_pool_percent=20`），池满才写 `/swapfile`。
  参数写进 GRUB（`/etc/default/grub`，备份 `grub.bak.20261129`），重启生效，`dmesg` 可见 `zswap: loaded using pool lz4/zbud`。
  只能启动时生效，改完必须重启。
- **zram 不需要**：它与 zswap 功能重叠（都是内存中压缩），但会占用一块「内存型块设备」并挤掉磁盘 swap；
  当前已在用磁盘 swap，zswap 更透明，二选一即可。
- 「swap 必须 ≥ 内存」只对休眠（suspend-to-disk）成立，云主机不做休眠，不适用。

## zswap 启用与重启验证（2026-11-29）

改 `/etc/default/grub` 的 `GRUB_CMDLINE_LINUX_DEFAULT`，追加：

```
zswap.enabled=1 zswap.compressor=lz4 zswap.max_pool_percent=20
```

`update-grub` 后重启。重启前后确认：

- `cat /sys/module/zswap/parameters/enabled` → `Y`，`compressor` → `lz4`；
  `dmesg | grep zswap` 出现 `zswap: loaded using pool lz4/zbud`（池类型是内核 5.15 默认 zbud）。
- 容器无需手工拉起：四个容器 restart policy 均为 `unless-stopped`，**重启后自动恢复**；
  `nginx / mysqld / redis / tickflow` 四个 systemd 服务均 `enabled`，同样自启。
  实测 `https://as.kfxh.work/` 200、`/health` 200。
- 注意：`blkio`/`docker` 的 `unless-stopped` 只在「手动 stop」后失效，重启本身不影响。

重启后完整管道复测（`POST /api/pipeline/run`，批次 500）：耗时 86 秒，succeeded；
RSS 峰值 2145MB，期间逻辑 swap 用量 19M → 622M，但 zswap 计数 `written_back_pages=0`，即**没有一个页真正写盘**：

```
stored_pages=157900        # 157900 * 4K ≈ 631MB 原始匿名页
pool_total_size=372MB     # 压缩后实际占用，压缩比 ≈ 1.70:1
written_back_pages=0       # 回写磁盘的页数
pool_limit_hit=0           # 池未打满
```

结论：压缩比 1.7 倍、约省下 260MB，磁盘 swap 零写入。注意 `swapon --show` 的 USED 是**逻辑 swap 槽位**，
包含已被 zswap 接管但未落盘的页，不能当作磁盘写量看。
（说明：`stored_pages` 这类 per-cpu 计数有短暂滞后，需要 `approx` 口径时才准，压测取值时已跑完再读。）

## 换更密的压缩池：z3fold 失败 → zsmalloc（2026-11-29）

想再省内存，先把 `zswap.zpool` 从默认 `zbud` 换掉。踩坑结论：

- `zswap.zpool=z3fold` **不会生效**。`CONFIG_Z3FOLD=m`，是外部模块，别名只有 `zpool-z3fold`；
  而 zswap 在启动早期初始化池时**不会按名字 request_module 去加载 zpool 驱动**，模块还没进来，于是静默回落到 `zbud`。
  `dmesg` 仍是 `zswap: loaded using pool lz4/zbud`，`/sys/module/zswap/parameters/zpool` 也仍是 `zbud`，参数写了等于没写。
- 正确做法是用**内建**的 `zsmalloc`：`CONFIG_ZSMALLOC=y`，启动时一定可用。参数改成 `zswap.zpool=zsmalloc` 后重启，
  得到 `zswap: loaded using pool lz4/zsmalloc`。

三者对比（同为 lz4 压缩、批次 500 的完整管道）：

| zpool | 原始匿名页 | 压缩后占用 | 压缩比 | 约节省 | 回写磁盘 |
| --- | --- | --- | --- | --- | --- |
| zbud（默认） | 576MB | 334MB | 1.72:1 | 242MB | 0 |
| zsmalloc | 630MB | 183MB | **3.43:1** | **447MB** | 0 |

zsmalloc 用变长 slab 分配，没有「同一物理页只放 2 个压缩页」的硬限制，密度显著高于 zbud；
代价是 `same_filled_pages` 这类 zbud 专有的「全 0 页去重」没有了（实际影响很小，`reject_compress_poor` 直接为 0）。
管道耗时仍是 87 秒、RSS 峰值 2251MB，没有退化。

## 统计口径的坑与工具（2026-11-29）

- Ubuntu 22.04(5.15) 的 debugfs 里**没有**聚合的 `/sys/kernel/debug/zswap/stats` 文件，
  每个计数是单独一个小文件：`stored_pages`、`pool_total_size`、`written_back_pages`、`pool_limit_hit` 等。
  按 `stats` 去 grep 会一直读空，误以为 zswap 没工作。
- 这些计数是 **per-CPU 累加的**，读取时有短暂滞后，连续两次读取取值更稳。
- `swapon --show` 的 **USED 是逻辑 swap 槽位**：被 zswap 接管、尚未落盘的页也算在里面，
  `written_back_pages=0` 时它照样会显示几百 MB，**不能当成磁盘写量**。
- 为免再踩，仓库里加了 `deploy/zswap-stats.sh`：自动挂 debugfs、二次采样、算压缩比与节省量，
  并把池是否打满、是否回写磁盘分开列出来。

```bash
scp deploy/zswap-stats.sh as:/root/zswap-stats.sh
ssh as "bash /root/zswap-stats.sh"
```
