# 选股的基本面与题材维度（PE / PB / 股东户数 / 概念）

自定义策略 `custom_tdx_multi_buy`（主图 B 点多买点 + 近期涨停）从「只看形态」扩展到「形态 + 基本面 + 题材」。
平台自带的 `data/financials/*` 五张表在免费档下全是空表、也没有股东户数字段，所以这里改用东财公开接口自己拉快照，
不依赖 TickFlow 付费权限。

## 数据来源与快照文件

| 内容 | 接口 | 落盘文件 | 体量 |
| --- | --- | --- | --- |
| 全市场估值 | `push2.eastmoney.com/api/qt/clist/get`（f9 市盈率动 / f23 市净率 / f20 总市值 / f21 流通市值） | `data/ext_data/valuation_cn/snapshot.parquet` | 5931 行 |
| 股东户数 | `datacenter-web.eastmoney.com/api/data/v1/get`（`RPT_HOLDERNUMLATEST`，含 `HOLDER_NUM_CHANGE`） | 同上（按 symbol left join） | 5582 行 |
| 概念/行业成分 | `push2.eastmoney.com/api/qt/clist/get`（概念 `m:90+t:3` 562 个、行业 `m:90+t:2`，再按 `b:BKxxxx` 拉成分） | `data/ext_data/concept_cn/snapshot.parquet` | 95,204 行 / 5662 只 |

两个脚本（幂等，可反复跑）：

```bash
backend/.venv/bin/python scripts/fetch_valuation_snapshot.py   # 约 30~40 秒
backend/.venv/bin/python scripts/fetch_concept_snapshot.py     # 约 40~60 秒（并发 8）
```

说明：东财 clist 单页最多回 100 行（`pz>100` 会被截断），脚本按「翻到不足一页」为止，不要按 `total` 推算页数。
抓取时关闭了 TLS 校验（`ssl.CERT_NONE`），因为本机对东财证书链校验会失败；这只是公开行情快照。

原同花顺概念源 `shy313.com`（`ext_gn_ths` / `ext_hy_ths` 预设）现在返回 **403 Forbidden**，
仅放宽证书校验（`services/ext_presets.py` 里 `verify=False`）也救不回来，已放弃该源，改走东财。

## 概念/行业预设也已切到东财（2026-11-29）

`ext_gn_ths` / `ext_hy_ths` 两个内置预设不再指向 shy313，`pull.url` 改为内部协议
`em://concepts` / `em://industries`，由 `ext_presets.fetch_eastmoney_rows()` 展开抓取：

1. 板块列表：`push2.eastmoney.com/api/qt/clist/get?fs=m:90+t:3`（概念）/ `t:2`（行业），按 `total` 翻页；
2. 板块成分：`fs=b:BKxxxx`，**东财单页最多 100 行**，必须按 `total` 翻页（否则大板块被截到 100，实测「先进封装」115 只丢 15 只）；
3. 按股票反转聚合 → `所属概念` 分号拼接 / `所属同花顺行业` 横杠拼接（列名保持不变，下游分析菜单零改动）。

并发 12，全量约 4 s，产出约 5660 只标的。老配置在启动时自动迁移（只改 URL，定时/启用状态保留）。

## 策略新增的参数

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `use_fundamentals` | true | 关掉即回到纯形态选股，方便对比 |
| `pe_min` | 0 | 下限；0 = 只保留盈利股（PE 为负的亏损股剔除） |
| `pe_max` | 60 | 上限；0 = 不过滤 |
| `pb_max` | 5 | 市净率上限；0 = 不过滤 |
| `holder_chg_max` | 0 | 股东户数变动上限%；0 = 只保留户数下降（筹码集中） |
| `concept_keywords` | 空 | 题材关键词，逗号分隔，任一命中即通过（匹配概念名，不匹配行业） |

新增输出列：`pe_ttm` `pb` `total_mv_yi` `holder_num` `holder_chg_pct` `concepts` `industry` `fund_score`，
与原 `buy_pts_20d` `limit_up_cnt_30d` 等一起写在选股结果行里。

综合分 `score = 0.65 * 形态分 + 0.35 * 基本面分`：

- 形态分 = 买点密度（8 个封顶）+ 涨停个数（1 个 0.6 / 2~3 个 1.0 / 更多 0.7）+ 横盘优于下跌；
- 基本面分 = PE 越低越高（`1 - PE/80`）+ PB 越低越高（`1 - PB/8`）+ 户数下降越多越高（`-Δ%/8 + 0.5`），各自裁剪到 0~1。

## 前端：策略输出列现在能直接显示

「自定义列」面板里新增「策略输出列」区块，把策略输出字段勾选成列即可（列配置里是 `source.type='row'`，
直接取 `row[field]` 渲染，数字右对齐、文本左对齐两行截断）。`pe_ttm` / `pb` 也可以走平台内置的 PE/PB 列显示。

## 命中量与回测对比（2026-09-01 ~ 2026-11-27，position，10 仓，持有 10）

单日全市场命中（40 日窗口统计的日均量）：

| 过滤档 | 日均命中 |
| --- | --- |
| 纯形态 | ≈2750 |
| + PE 0~60 / PB≤5 / 户数下降 | ≈400 |
| + 题材「固态电池,储能,人形机器人」 | ≈55 |

回测（同一区间）：

| 版本 | 总收益 | 最大回撤 | 胜率 | 交易数 | 盈亏比 | Sharpe |
| --- | --- | --- | --- | --- | --- | --- |
| 纯形态（use_fundamentals=false） | -30.7% | -31.2% | 22.6% | 84 | 0.56 | -4.76 |
| 形态 + 基本面（默认参数） | **-14.4%** | **-17.0%** | **36.7%** | 60 | 0.57 | -2.83 |

结论：基本面过滤把回撤砍掉近一半、胜率提了 14 个点，但这段行情整体仍是负收益，只能当候选池 + 人工判断，
不能直接当交易信号。题材关键词进一步收窄到几十只，适合按当前热点主题做定向观察。

## 注意点（回测口径）

- 估值与户数快照是「最新一期」，回测历史日期时属于轻度前视（look-ahead），基本面只作粗筛，别拿它评估当日选股能力的精确性。
- 概念成分为当前成分，历史上被调入/调出的股票不会还原。
- 两个快照都建议随日更跑一次（收盘后），否则 PE/PB/户数会停在旧值。
