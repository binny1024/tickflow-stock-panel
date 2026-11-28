# 东方财富公开数据接入（财务 + 两融）

TickFlow 的 FINANCIAL（财务）与融资融券数据都需要付费套餐/额外授权，本地部署下财务页会直接
`available=false` 不可见。本 fork 增加两条免鉴权的东财公开数据链路，作为默认数据源。

## 一、财务数据（5 张表）

入口：`backend/app/services/eastmoney_financials.py`
接口：`datacenter-web.eastmoney.com/api/data/v1/get`

| 表 | reportName | 说明 |
| --- | --- | --- |
| 利润表 | `RPT_DMSK_FN_INCOME` | 营业收入/成本/三费/营业利润/利润总额/净利润/扣非 |
| 资产负债表 | `RPT_DMSK_FN_BALANCE` | 总资产/负债/权益/货币资金/应收/存货/固定资产/短贷/资产负债率 |
| 现金流量表 | `RPT_DMSK_FN_CASHFLOW` | 经营/投资/筹资净额、购建长期资产、现金净增加 |
| 核心指标 | `RPT_LICO_FN_CPD` | EPS/BPS/每股经营现金流/加权 ROE/毛利率/营收与净利同比 |
| 股本 | `push2 clist f84/f85` | 总股本/流通股本快照 |

要点：

- **报告期回溯 8 个季度**（`recent_quarters()`），供财务因子/回测使用，避免只有单期快照造成未来函数。
- metrics 由利润表 + 资产负债表 + 现金流量表 + 业绩报表合成（净利率、ROA、经营现金/营收、存货周转率）。
- 东财 `clist` 单页上限 100 行，`datacenter` 单页 500 行，所有抓取都按 `count` 翻页。
- 列名与 TickFlow 财务表保持同名（`period_end` / `announce_date` / `revenue` / `eps_basic` …），
  前端财务页、财务因子（`backtest/fundamentals.py`）、AI 财务分析零改动。
- 全量 5 表约 **97 秒**（5660 只标的 × 8 期）；单表最新一期约 3~8 秒。

### 数据源切换

- `preferences.get_financial_provider()` 默认改为 `eastmoney`；
- `_ALLOWED_DATA_PROVIDERS` 增加 `eastmoney`；
- `/api/settings/data-sources` 的 builtin 列表新增「东方财富(公开)」，仅声明 `financial` 数据集；
- 财务 API 门控放宽为：套餐 / eastmoney / custom 财务源 / 本地已有 `financials/metrics/part.parquet` 任一成立即可见；
- 老用户本地已有财务文件时，即使 provider 仍是 tickflow，也能看到数据（只读）。

## 二、融资融券

入口：`backend/app/services/eastmoney_margin.py`，API：`/api/margin/*`

| 数据 | reportName | 落盘 |
| --- | --- | --- |
| 沪深两市两融余额（4046 个交易日） | `RPTA_RZRQ_LSHJ` | `data/margin/market.parquet` |
| 个股两融明细（最近交易日，约 4500 只） | `RPTA_WEB_RZRQ_GGMX` | `data/margin/stock.parquet` |

字段：`date`、`rz_balance`（融资余额）、`rq_balance`（融券余额）、`total_balance`（两融余额）、
`rz_pct_float_mv`（融资余额/流通市值）、`rz_buy` / `rz_repay`；个股附带 `close` / `change_pct`。

接口：

- `GET /api/margin/market?days=180` → 最新值 + 前一日变动 + 历史序列
- `GET /api/margin/stock?symbol=600519.SH` → 个股两融；不传 symbol 返回融资余额 Top N
- `POST /api/margin/refresh` → 强制刷新（默认缓存 6 小时）

前端新增「两融数据」菜单（`/margin`）：4 张概览卡 + 双轴余额趋势图（两融/融资/融券/融资占流通市值）
+ 个股两融排行/代码查询。

## 三、顺带修复

- `/api/data/status` 的 `daily` / `enriched` 行数原固定返回 0（"零数据扫描"），数据页显示 0 行；
  改为读每个分区 parquet 的 footer 元数据求和（260 个分区约 0.2 秒），现返回 474 万行。
- `/api/regime/mainline` 在 `data/mainline_history` 缺失时返回空数组（市场环境页主线卡片空白）；
  改为首次访问懒回填最近 180 天并持久化。
