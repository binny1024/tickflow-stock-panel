#!/usr/bin/env bash
# zswap 运行状态速查：压缩比、节省量、是否回写磁盘、池是否打满
# 用法：bash deploy/zswap-stats.sh
# 说明：Ubuntu 22.04(5.15) 的 debugfs 里没有聚合的 "stats" 文件，
#       每个计数是单独一个小文件（stored_pages / pool_total_size / ...）。
#       swapon --show 的 USED 是「逻辑 swap 槽位」，含被 zswap 接管但未落盘的页，
#       不能当成磁盘写量看。

set -u

ZSWAP_DIR=/sys/kernel/debug/zswap
PAGE_SIZE=$(getconf PAGESIZE)

if ! mountpoint -q /sys/kernel/debug; then
  mount -t debugfs none /sys/kernel/debug 2>/dev/null || {
    echo "debugfs 未挂载且挂载失败，请用 root 执行" >&2
    exit 1
  }
fi

if [ ! -d "$ZSWAP_DIR" ]; then
  echo "zswap 未启用（$ZSWAP_DIR 不存在）"
  echo "检查：cat /sys/module/zswap/parameters/enabled"
  exit 1
fi

read_counter() {
  # per-CPU 计数有短暂滞后：连读两次取后一次
  local name=$1
  local v
  v=$(cat "$ZSWAP_DIR/$name" 2>/dev/null || echo 0)
  sleep 0.2
  cat "$ZSWAP_DIR/$name" 2>/dev/null || echo "$v"
}

stored_pages=$(read_counter stored_pages)
pool_bytes=$(read_counter pool_total_size)
written_back=$(read_counter written_back_pages)
pool_limit_hit=$(read_counter pool_limit_hit)
reject_poor=$(read_counter reject_compress_poor)
same_filled=$(read_counter same_filled_pages)

orig_bytes=$(( stored_pages * PAGE_SIZE ))
pool_mb=$(( pool_bytes / 1024 / 1024 ))
orig_mb=$(( orig_bytes / 1024 / 1024 ))
saved_mb=$(( orig_mb - pool_mb ))

if [ "$pool_bytes" -gt 0 ]; then
  ratio=$(awk -v o="$orig_bytes" -v p="$pool_bytes" 'BEGIN{printf "%.2f", o/p}')
else
  ratio="n/a"
fi

echo "enabled=$(cat /sys/module/zswap/parameters/enabled)"
echo "compressor=$(cat /sys/module/zswap/parameters/compressor)  zpool=$(cat /sys/module/zswap/parameters/zpool)  max_pool_percent=$(cat /sys/module/zswap/parameters/max_pool_percent)"
echo "stored_pages=$stored_pages  原始 ≈ ${orig_mb}MB"
echo "pool_total_size=${pool_mb}MB  压缩比 ≈ ${ratio}:1  约节省 ${saved_mb}MB"
echo "written_back_pages=$written_back  （>0 才代表真正写盘）"
echo "pool_limit_hit=$pool_limit_hit  （>0 说明 20% 池上限被打满，可考虑调高或换 z3fold）"
echo "reject_compress_poor=$reject_poor  same_filled_pages=$same_filled"
echo "----"
echo "物理 swap 占用（只看设备，不含 zswap 内存池）："
swapon --show
