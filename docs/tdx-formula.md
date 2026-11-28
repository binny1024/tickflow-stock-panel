# 通达信公式引擎（主图 / 选股通用）

一句话：把通达信的指标公式或选股公式原样贴进来，后端解析成 AST 再用 numpy 向量化求值，不需要改代码。

## 用在哪

- **个股日K 主图**：工具栏「公式」按钮 → 弹窗粘贴公式 → 「应用」。公式里的输出线（`名称:表达式`）会画在主图上，颜色/线型取自公式修饰符（`COLORRED`、`DOTLINE`、`LINETHICK2` 等）；`DRAWTEXT` 会画成文字标注。公式源码存在 `localStorage` 的 `stock_formula_main`，下次打开自动重算。
- **选股**：策略页右上角「公式选股」→ 弹窗粘贴公式 →「开始选股」，结果按命中只数列出，点击任意一行直接打开该股日K。也可直接调 `POST /api/formula/screen`，同一公式跑遍当日股票池，取每只票最后一根 K 线的第一个输出线值，> 0 视为命中。

## 接口

```http
POST /api/formula/eval
{"symbol":"600982.SH","formula":"M5:MA(C,5),COLORRED;","start":"2026-05-28","end":"2026-11-28"}

POST /api/formula/screen
{"formula":"XG:MA(C,5)>MA(C,20) AND V>REF(MA(V,5),1) AND C>O;","lookback":120,"limit":40}
```

`eval` 返回 `lines / markers / warnings / dates`；`screen` 返回 `matched / rows[{symbol,name,close,score,outputs}]`；结果按请求的 market 只保留对应市场标的（cn 仅 .SH/.SZ/.BJ）。

## 语法支持

| 类别 | 内容 |
|---|---|
| 语句 | `A:=表达式;`（中间量）、`A:表达式,COLORRED,LINETHICK2;`（输出线）、裸表达式语句 |
| 运算符 | `+ - * / % ^`、`= <> != > >= < <=`、`AND/OR/NOT`（也认 `&& || !`） |
| 行情字段 | `O/C/H/L`、`OPEN/CLOSE/HIGH/LOW`、`V/VOL/VOLUME`、`AMOUNT/AMO`，以及行情里存在的扩展列（如 `TURNOVER_RATE`） |
| 函数 | `MA EMA SMA REF HHV LLV SUM CROSS COUNT EVERY EXIST BARSLAST BARSSINCE MAX MIN ABS SQRT POW LOG LN EXP SIGN INTPART ROUND FLOOR CEIL STD VAR IF IIF BETWEEN COST WINNER` |
| 绘图 | `DRAWTEXT(cond,y,'text')`、`DRAWICON(cond,y,icon)`、`DRAWNUMBER` |
| 修饰符 | `COLORxxx`、`DOTLINE/DASHLINE/CROSSDOT/CIRCLEDOT/SOLIDLINE`、`LINETHICK1~4`、`NODRAW` |

中文变量名、中文全角标点（`：，；（）`）都会被归一化，`{注释}` 会被剔除。

## 参数（通达信「参数」面板）

两种用法都支持：

1. **公式内赋值**：`N:=20;` 写进源码，路径最短。
2. **外部参数**：公式里只写 `MA(C,N)`，在弹窗「参数」框填 `N=20,M=60`，前端解析成 `{N:20,M:60}` 通过接口 `params` 字段传给引擎，引擎在求值前把参数注入变量环境。改参数不用改公式，切换也只需改这一格。

接口层同样接受：

```json
{"formula":"M:MA(C,N);","params":{"N":20}}
```

参数名不分大小写，值必须是数字；非数字会被忽略并在 `warnings` 里说明。

## 记住之前的公式

- **主图**：最近一次应用的公式与参数存在 `localStorage`（`stock_formula_main` / `stock_formula_params`），重开个股自动恢复并重算。
- **公式库**：主图和选股弹窗都有「名称 + 保存到公式库」，保存后以 `★ 名称` 标签列出，点一下连同参数一起回填；同名保存会覆盖。
- **最近使用**：自动记录最近 20 条，弹窗里显示前 4 条，点一下直接回填源码和参数。

## 口径说明

- 成交量按通达信习惯换算成「手」（内部 `volume/100`），`AMOUNT` 为元。
- `COST(N)` 走东财 CYQ 递推（`chips.py`），目前只精确支持 `COST(50)`；其它分位暂时按 50 分位近似并给出 warning。
- `WINNER(P)` 用成本分位近似，精度有限，会给 warning。
- 条件表达式求值为 0/1 序列，`&`/`|` 语义与 `AND`/`OR` 一致。
- 滚动窗口（`MA/HHV/LLV/SUM/STD` 等）用 pandas 内核，`min_periods=1`，与通达信「数据不足按已有数据算」一致。

## 明确不支持（返回 NaN + warning，不影响其余部分）

- `FINANCE(...)`、`DYNAINFO(...)`：财务与实时行情不在本平台数据里
- `HYBLOCK/GNBLOCK/DYBLOCK/INBLOCK`：板块函数
- `EXTDATA/GPJYVALUE/EXTERNVALUE`：扩展数据
- `STICKLINE/DRAWLINE`：不绘制，只记 warning

## 实现位置

- 引擎：`backend/app/indicators/tdx_formula.py`
- 接口：`backend/app/api/formula.py`（`/api/formula/eval`、`/api/formula/screen`）
- 前端：`frontend/src/components/StockDailyKChart.tsx`（公式弹窗）、`frontend/src/components/EChartsCandlestick.tsx`（`formulaOverlay` 渲染）
