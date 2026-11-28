# 自定义主图（通达信公式移植）

平台原本的主图指标是写死的：蜡烛 + MA5/10/20/60 + BOLL 叠加，副图固定 VOL/MACD/RSI/KDJ。
「TDX主图」是给 K 线页加的一层可选主图叠加，用来承载通达信主图公式，改动只在前端。

## 使用

1. 打开任意个股的日 K（个股分析 / 自选股预览 / 选股结果详情都行）
2. 指标按钮条最右侧点「TDX主图」，再次点击关闭
3. 叠加内容：M5（红）、M21（紫红）、30 日最高价（浅红虚线）、30 日最低价（绿）、筹码中位价（白虚线，近似）
4. 信号标记：`B`（连续 3~7 根阴线且收盘低于 MA21，箭头画在下方）、`S`（当日量能接近窗口内天量，箭头画在上方，同区间 10 根内只标一次）

## 公式映射

| 通达信源码 | 实现 | 说明 |
| --- | --- | --- |
| `M5:=MA(C,5),COLORRED` | `M5` 线 | 与代码里 `rollingMean(close,5)` 一致，已用 600519.SH 校验与后端 `ma5` 列完全相同 |
| `M21:=MA(C,21),COLORMAGENTA` | `M21` 线 | |
| `高:HHV(H,M)` | `高30` 线 | `M` 参数取常量 `TDX_MAIN_WINDOW = 30` |
| `低:LLV(L,M)` | `低30` 线 | |
| `中:COST(50)` | `中:COST50`（后端算，换手率衰减） | 后端 `app/indicators/chips.py` 逐日迭代 `筹码×（1-换手率）+ 当日成交按[low,high]分摊`，取 50% 分位价，与 `levels.py` 的筹码模型一致；接口没给 `cost50` 时（实时兜底区间）前端退回成交量分箱近似，线名会变成`中(筹码近似)` |
| `MAY_BUY` | `B` 标记 | `BARSLASTCOUNT(C<O)` 落在 (2, 8) 且 `C<MA21` |
| `MVB:=HHV(V,600)/V<2` | `S` 标记 | 数据不足 600 根时退化为可用区间，少于 120 根不出信号 |
| `STICKLINE` 红涨绿跌 | 已有 | 平台蜡烛本来就是红涨绿跌 |
| `ZTB` 涨停黄柱 | 蜡烛着色 | 后端 `signal_limit_up` 经 `toOHLC` 传成 `limitUp`，`EChartsCandlestick` 对涨停日蜡烛单独下发 `itemStyle{color:'#FACC15'}`（黄色实心+黄描边）；炸板日仍是常规红色，另由「板/炸」标记提示 |
| `DRAWTEXT_FIX` 行业/概念/平均成本 | 未搬 | 行业概念走 info bar 的板块信息；`COST` 见上 |
| `FINANCE(...)`、`WINNER`、`SJLT/SHIZHI` | 未搬 | K 线接口不返回财务与流通股本派生列，`WINNER` 需要筹码引擎 |

## 代码位置

- 计算：`frontend/src/custom/tdx-main/overlay.ts`（纯函数，无 React 依赖，可用 `node --experimental-strip-types` 直接跑单测）
- 筹码成本：`backend/app/indicators/chips.py` 算 `cost50` 列，`backend/app/api/kline.py` 的 `/daily` 注入（取数起点前推 900 天预热，算完裁回请求区间；实测单请求 ~0.1s）
- 绘制：`frontend/src/components/EChartsCandlestick.tsx` 的 `OVERLAY_INDICATORS` 注册 + 主图叠加循环
- 标记：`frontend/src/components/StockDailyKChart.tsx` 的 `tdxMarkers`，与「TDX主图」开关联动

因为平台没有图表插槽（当前只有 `layout.navigation.extra`、`stock-preview.footer`、`watchlist.toolbar`），按 `docs/secondary-development.md` 的分级属于 L3：核心组件动了 3 处、共十来行，其余逻辑都收在 `custom/tdx-main/` 里，便于升级时合并。

## 改公式

- 改窗口/阈值：`overlay.ts` 里的 `TDX_MAIN_WINDOW`、`VOLUME_NEAR_MAX_RATIO`
- 加新线：在 `tdxMainLines()` 里追加一条 `{ name, color, dashed, values }`，`values` 长度必须与 K 线行数一致，缺值用 `'-'`
- 加新标记：在 `tdxMainMarkers()` 里 push，`kind` 用 `buy`/`sell`/`neutral`，走平台既有的标记渲染（箭头 + 文字）

## 数据限制

- 筹码成本依赖换手率衰减，起算点会影响结果：本地数据从 2026-03 起，成本线在区间前段会偏「近端成本」，历史补全后自然收敛

- 前端只算当前图表已加载的区间（默认 6 个月，最多 2000 天），所以依赖长窗口的条件（`HHV(V,600)`）在短区间下是近似值
- 只支持日线；分钟级主图用的是另外的组件（`EChartsIntraday` 等），没有接这层


## TDX 主图参数（指标信息）

工具栏「⚙ TDX」打开，形态与通达信「指标信息」一致：

- 指标类型 技术 / 画线方式 主图叠加（当前实现即叠加，其它两项为展示位）
- 参数设置表：参数名 / 最小值 / 最大值 / 默认值，可增删行，按通达信默认给了一组
- 用法注释：可写备注，随配置持久化

默认参数与通达信一致：`M=21` `MB=7` `LBS=1` `TOP=1` `JLD=15` `T=2` `FT=30`。

当前接入语义：

| 参数 | 用途 |
|---|---|
| M | 高低通道窗口（HHV/LLV 周期） |
| MB | B 点连阴根数上限（下限固定 3） |
| T | S 点天量比：HHV(V,FT)/V 小于该值即视为接近天量 |
| FT | S 点放量回看窗口（根） |
| LBS / TOP / JLD | 暂存（移植版暂未使用），可在用法注释里记录原公式含义 |

存储键 `stock_tdx_main_config`，改动后主图即时重算。

### 源码模式（默认开启）

「⚙ TDX」弹窗里多了一栏「源码编辑」：勾选「用源码求值」后，主图交给后端公式引擎（`/api/formula/eval`）执行，参数表里的每一行按名字注入成常量，改哪个参数都会重新求值。

- 默认源码 `TDX_MAIN_FORMULA`（`frontend/src/custom/tdx-main/overlay.ts`）由用户在通达信里的原公式裁剪而来，去掉了本平台没有数据源的部分（`FINANCE`、`CAPITAL`、`HYBLOCK/GNBLOCK`、`DRAWTEXT_FIX`）
- 原始整段公式留档在 `docs/tdx-main-source.txt`，需要逐行对照时看这个
- 原公式的实际情况：`MB`/`T`/`FT`/`TOP`/`JLD` 在源码里是注释掉的或是常量，真正参与计算的只有 `M`（`HHV(H,M)`/`LLV(L,M)`）和 `LBS`（连板价 `LBV`）。默认源码把 `MB`、`T`、`FT` 按注释里的原意接了回去（`LXSYD2:=MB`、`HHV(V,FT)`、`MVB<T`），这样参数表才有反馈
- 弹窗里橙色字是公式引擎的告警（例如 `WINNER()` 用成本分位近似、`FINANCE()` 返回 NaN），不影响其它线
- 关闭「用源码求值」则退回前端移植版画线（`tdxMainLines` / `tdxMainMarkers`），只剩 M/MB/T/FT 有效

显示勾选在源码模式下只管移植版：源码模式下线的显隐看公式里的 `NODRAW` / 是否有输出，「B / S 标记」仍然管 `DRAWTEXT` 标注是否显示。

### 公式引擎为这份源码补的能力

- `:=` 后面允许跟 `COLORxxx` / `LINETHICKn` / `NODRAW` 修饰，`COLOR40FF00` 这类六位十六进制按 BGR 解析
- 新增 `BARSLASTCOUNT`（连续满足条件的根数）、`ISLASTBAR`、`CODELIKE('300')`、`NAMELIKE('ST')`（要 `/api/formula/eval` 传 `symbol`，后端顺带取到名称）
- `CAPITAL`、`STRCAT/CON2STR` 等字符串族、`DRAWTEXT_FIX`、`STICKLINE` 目前是 NaN + warning：不炸公式，但画不出来

验收截图：`docs/images/tdx-main-chart.png`（源码模式主图，M=5 通道收紧）、`docs/images/tdx-main-dialog.png`（指标信息 + 源码编辑）。

## 预测区（预测K线 + 虚拟成交量）

预测段（`预测·加 N 板`）不再追加到主图 x 轴末尾，而是单独占一块**预测区**：

- 位置：夹在主图右边界与筹码列（78%）之间，宽度按「可见根数 60 / 预测 N 板」的蜡烛宽度换算，正好容纳 N+2 根柱，不开筹码时贴右边缘
- 柱宽与真实柱一致：预测K线、虚拟量柱的 `barWidth` 按 `0.6 × N/(N+2)` 换算，视觉效果跟主图真实蜡烛/成交量柱同宽（不是按类目 52% 硬放大）
- 预测K线用半透明红填充 + 红色虚线描边，价格轴与主图共用同一套区间（`pxLo/pxHi` 已把预测最高最低算进去，所以不会被裁掉），`boundaryGap` 归零，十字光标横向能和主图刻度对齐
- 预测区下方的虚拟成交量柱，垂直方向跟第一组副图（成交量）对齐，横轴标签只写板数 `1/2/3/4`
- 主图、副图的 x 轴都只放真实日期，副图指标线不再往预测段延伸，避免主副图日期错位
- 左上角有 `预测区 · N板` 小字标注；悬停预测K线时信息栏显示「预测·N」+ 虚拟开高低收
- 信息栏第一行常显：日期、开/高/低/收、涨跌幅、成交量、换手率；悬停任一真实K线即切换成当天数据
- 鼠标滑到某根K线时，光标旁还会浮出一个小面板（深色圆角、`confine` 不出画布），列出日期 / 开 / 高 / 低 / 收 / 涨跌 / 振幅 / 量；滑到预测K线则显示「预测·N · 示意」和虚拟数值
- 虚拟量口径：最近 5 日均量的 6 成作为基准，逐板按 0.85 递减，不低于 500 手（`buildProjection` 里算）

验收截图：`docs/images/proj-zone.png`。

## 涨停蜡烛着色

真实日K里 `signal_limit_up = true` 的交易日，蜡烛整根画成黄色（`#FACC15` 实心 + 同色描边），对齐通达信 `ZTB` 涨停黄柱的视觉习惯；炸板日（`signal_broken_limit_up`）不染黄，仍按红涨绿跌，上面照旧有紫色「炸」标记。数据从 `/api/kline/daily` 的 `signal_limit_up` 列来，`StockDailyKChart` 的 `toOHLC` 里转成 `limitUp` 字段透传给 `EChartsCandlestick`。
