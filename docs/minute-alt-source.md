# 免费分时数据源(选股通 / 东财)

TickFlow 的 `kline.minute.batch`(分钟K)是 **Pro+** 能力，Free / 无 key 时下载分时会返回 `需要 Pro+ 权限`。
本项目补了一条免付费的补拉链，只在「本地没有分钟数据」时启用，不落库、不影响原有同步逻辑。

## 链路

```
GET /api/kline/minute
   └─ 本地 kline_minute parquet 命中且完整 → source=local
   └─ 选股通 ddc 分时（需 XUANGUTONG_TOKEN）     → source=xuangubao
   └─ 东方财富 push2his 1 分钟（免 key）          → source=eastmoney
   └─ TickFlow（需 Pro+）                        → source=live
   └─ 都失败                                     → source=none
```

实现位置：

- `backend/app/services/alt_minute.py` — 两个源的取数与归一（`datetime/open/high/low/close/volume/amount`，成交量统一为「股」，金额统一为「元」）
- `backend/app/api/kline.py` — `_live_minute_rows()`，被 `get_minute()` 的两处补拉分支调用

## 配置

`.env`（权限 600，已 gitignore）：

```env
# 选股通登录态 token，浏览器请求头 X-Ivanka-Token 的值
XUANGUTONG_TOKEN='xxxxx'
```

- 留空 → 只剩东财，仍然免费可用
- 也可以放进 `data/user_data/secrets.json` 的 `xuangutong_token` 字段（优先级低于环境变量）

## 接口事实（实测）

| 源 | 地址 | 鉴权 | 粒度 |
| --- | --- | --- | --- |
| 选股通 | `https://api-ddc-wscn.xuangubao.com.cn/market/trend?fields=tick_at,close_px,avg_px,turnover_volume,turnover_value,open_px,high_px,low_px&prod_code=600519.SH` | 头 `X-Ivanka-Token` | 1 分钟，241 点 |
| 东财 | `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=1.600519&fields2=f51..f58&ndays=1` | 无 | 1 分钟，241 点 |

- 选股通返回 `data.candle.<code>.lines`，每行 `[tick_at(epoch秒), close, avg, volume(股), amount(元), open, high, low, ...]`
- 东财返回 `data.trends` 字符串数组，`时间,开,收,高,低,量(手),额,均价`，代码里按 ×100 折算成股
- 指数（`000001.SH` 等）不在该链路内，仍走 `/api/index/minute`

## token 过期

登录态失效时选股通返回 `{"code":50008,"message":"非法的token"}`，自动降级到东财，分时图不会空。
重新取法：浏览器登录 xuangutong.com.cn → DevTools → Network 过滤 `flash-api` 或 `ddc` → 任意请求的 `X-Ivanka-Token` → 替换 `.env` 里那行，重启服务或等下一次加载。

## 边界

- 选股通支持沪深，北交所会失败并自动降级东财（实测 `920592.BJ` 走东财正常）
- 两者都是公开/半公开的非 SLA 接口，字段可能变；只建议本机个人自用
- 走 token 的方式不符合对方用户协议时，风险自负；代码里没有绕过任何付费墙，只是用你自己登录态的同源接口
