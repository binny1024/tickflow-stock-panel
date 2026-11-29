"""通达信公式解析与求值引擎 (主图叠加 / 选股通用)。

设计目标: 尽量「万能」——用户把通达信的指标公式或选股公式原样贴进来,
前端不用改代码就能算。实现路径:

    源码 --(词法)--> token --(递归下降)--> AST --(numpy 向量求值)--> 逐日序列

支持的语法
-----------
* 语句        ``A:=表达式;`` (中间变量, 不输出)
              ``A:表达式,COLORRED,LINETHICK2;`` (输出一条线)
              也可写 ``=`` 赋值 与 裸表达式语句
* 运算符      + - * / % ^, 比较 = <> != > >= < <=, 逻辑 AND/OR/NOT(&& || !)
* 数据字段    O/C/H/L、OPEN/CLOSE/HIGH/LOW、V/VOL/VOLUME、AMOUNT/AMO、以及
              扩展列 (如 TURNOVER_RATE 若行情里有该列)
* 函数        MA EMA SMA REF HHV LLV SUM CROSS COUNT EVERY EXIST BARSLAST
              MAX MIN ABS SQRT POW LOG LN EXP SIGN INTPART ROUND FLOOR CEIL
              STD VAR IF IIF BETWEEN COST WINNER
* 绘图        DRAWTEXT(cond, y, '文字')、DRAWICON(cond, y, icon)、DRAWNUMBER
              (转成前端标注; STICKLINE/DRAWLINE 暂不绘制, 只记警告)

不支持 (会返回 warning, 该处取 NaN, 其余公式照常计算)
------------------------------------------------------
* FINANCE(...) / DYNAINFO(...) 财务与实时行情
* HYBLOCK / GNBLOCK / DYBLOCK 等板块函数
* 各类扩展数据函数 (EXTDATA/GPJYVALUE 等)

单位约定: 与通达信一致, 成交量字段为「手」, 金额为「元」; 本平台的 volume
为股数, 引擎内部统一换算为手 (除以 100), 与 TDX 的 VOL 口径对齐。
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field

import numpy as np

__all__ = ["FormulaError", "parse_formula", "evaluate_formula", "FormulaProgram"]

# ---------------------------------------------------------------------------
# 词法
# ---------------------------------------------------------------------------

_TOKEN_RE = re.compile(
    r"""
    (?P<ws>\s+)
  | (?P<comment>\{[^}]*\})
  | (?P<number>\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)
  | (?P<string>'(?:[^']*)'|"(?:[^"]*)")
  | (?P<ident>[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*)
  | (?P<op>:=|<=|>=|<>|!=|&&|\|\||[+\-*/%^()\[\],;:.<>=!])
    """,
    re.VERBOSE,
)

_SKIP = {"ws", "comment"}


class FormulaError(Exception):
    """公式语法/求值错误, message 中带出错位置。"""


@dataclass
class Token:
    kind: str  # number / string / ident / op
    value: str
    pos: int


def tokenize(src: str) -> list[Token]:
    tokens: list[Token] = []
    i = 0
    n = len(src)
    while i < n:
        m = _TOKEN_RE.match(src, i)
        if not m:
            raise FormulaError(f"无法识别的字符 {src[i]!r} (位置 {i})")
        kind = m.lastgroup or ""
        if kind not in _SKIP:
            tokens.append(Token(kind, m.group(), m.start()))
        i = m.end()
    return tokens


# ---------------------------------------------------------------------------
# 语法 (递归下降)
# ---------------------------------------------------------------------------

_COMPARE = {"=", "<", ">", "<=", ">=", "<>", "!="}
_COLOR_MODS = {
    "COLORRED": "#FF3B30", "COLORGREEN": "#12B76A", "COLORBLUE": "#3B82F6",
    "COLORYELLOW": "#F5C542", "COLORWHITE": "#E5E7EB", "COLORCYAN": "#22D3EE",
    "COLORMAGENTA": "#E879F9", "COLORGRAY": "#9CA3AF", "COLORBLACK": "#111111",
    "COLORORANGE": "#FB923C", "COLORLIRED": "#F87171", "COLORBBLUE": "#60A5FA",
}
_STYLE_MODS = {
    "DOTLINE": "dashed", "DASHLINE": "dashed", "CROSSDOT": "dotted",
    "CIRCLEDOT": "dotted", "POINTDOT": "dotted", "SOLIDLINE": "solid",
}


@dataclass
class Expr:
    kind: str
    value: object = None
    args: list["Expr"] = field(default_factory=list)


@dataclass
class Statement:
    name: str | None
    output: bool
    expr: Expr
    color: str | None = None
    style: str | None = None
    width: int | None = None
    nodraw: bool = False


@dataclass
class FormulaProgram:
    statements: list[Statement]
    source: str

    def output_names(self) -> list[str]:
        return [s.name for s in self.statements if s.output and s.name and not s.nodraw]


class _Parser:
    def __init__(self, tokens: list[Token], src: str):
        self.tokens = tokens
        self.i = 0
        self.src = src

    # --- 基础 ---
    def peek(self) -> Token | None:
        return self.tokens[self.i] if self.i < len(self.tokens) else None

    def peek_value(self) -> str | None:
        t = self.peek()
        return t.value.upper() if t else None

    def next(self) -> Token:
        t = self.peek()
        if t is None:
            raise FormulaError("公式意外结束 (可能缺少右括号或分号)")
        self.i += 1
        return t

    def expect(self, value: str) -> Token:
        t = self.next()
        if t.value != value:
            raise FormulaError(f"期望 {value!r}, 实际 {t.value!r} (位置 {t.pos})")
        return t

    # --- 语句 ---
    def parse_program(self) -> list[Statement]:
        stmts: list[Statement] = []
        while self.peek() is not None:
            if self.peek_value() == ";":
                self.next()
                continue
            stmts.append(self.parse_statement())
            if self.peek_value() == ";":
                self.next()
        return stmts

    def parse_statement(self) -> Statement:
        t = self.peek()
        # 赋值/输出: IDENT := expr / IDENT : expr [, MOD ...]
        if t and t.kind == "ident" and self.i + 1 < len(self.tokens):
            nxt = self.tokens[self.i + 1].value
            if nxt in {":=", ":", "="}:
                name = t.value
                self.i += 2
                expr = self.parse_expr()
                stmt = Statement(name=name, output=(nxt != ":="), expr=expr)
                # 通达信里 `:=` 也能跟修饰词 (M5:=MA(C,5),COLORRED,LINETHICK1;), 一并吃掉
                self.parse_modifiers(stmt)
                return stmt
        expr = self.parse_expr()
        stmt = Statement(name=None, output=False, expr=expr)
        if expr.kind == "call":
            self.parse_modifiers(stmt)
        return stmt

    def parse_modifiers(self, stmt: Statement) -> None:
        while self.peek_value() == ",":
            self.next()
            t = self.next()
            mod = t.value
            upper = mod.upper()
            if upper.startswith("COLOR"):
                if upper.startswith("COLORREF") or upper.startswith("COLORRGB"):
                    # COLORRGB(r,g,b) 这类调用: 跳过括号参数
                    while self.peek_value() not in {",", ";", None}:
                        self.next()
                else:
                    hexpart = upper[5:]
                    if re.fullmatch(r"[0-9A-F]{6}", hexpart):
                        # 通达信 COLORxxYYZZ 是 BGR 顺序
                        b, g, r = hexpart[0:2], hexpart[2:4], hexpart[4:6]
                        stmt.color = f"#{r}{g}{b}"
                    elif _COLOR_MODS.get(upper):
                        stmt.color = _COLOR_MODS[upper]
            elif upper in _STYLE_MODS:
                stmt.style = _STYLE_MODS[upper]
            elif re.fullmatch(r"LINETHICK\d", upper):
                stmt.width = int(upper[-1])
            elif upper in {"NODRAW", "NOTEXT"}:
                stmt.nodraw = True
            elif upper in {"VOLSTICK", "STICK", "CROSSDOTSTICK"}:
                pass  # 蜡烛/柱状绘制在 K 线上已有, 忽略
            else:
                # 未知修饰 (如 ALERT) 直接忽略
                pass

    # --- 表达式优先级 ---
    def parse_expr(self) -> Expr:
        return self.parse_or()

    def parse_or(self) -> Expr:
        left = self.parse_and()
        while self.peek_value() in {"OR", "||"}:
            self.next()
            right = self.parse_and()
            left = Expr("bin", "OR", [left, right])
        return left

    def parse_and(self) -> Expr:
        left = self.parse_not()
        while self.peek_value() in {"AND", "&&"}:
            self.next()
            right = self.parse_not()
            left = Expr("bin", "AND", [left, right])
        return left

    def parse_not(self) -> Expr:
        if self.peek_value() in {"NOT", "!"}:
            self.next()
            return Expr("unary", "NOT", [self.parse_not()])
        return self.parse_compare()

    def parse_compare(self) -> Expr:
        left = self.parse_add()
        while self.peek_value() in _COMPARE:
            op = self.next().value
            right = self.parse_add()
            left = Expr("bin", op, [left, right])
        return left

    def parse_add(self) -> Expr:
        left = self.parse_mul()
        while self.peek_value() in {"+", "-"}:
            op = self.next().value
            right = self.parse_mul()
            left = Expr("bin", op, [left, right])
        return left

    def parse_mul(self) -> Expr:
        left = self.parse_pow()
        while self.peek_value() in {"*", "/", "%"}:
            op = self.next().value
            right = self.parse_pow()
            left = Expr("bin", op, [left, right])
        return left

    def parse_pow(self) -> Expr:
        left = self.parse_unary()
        while self.peek_value() == "^":
            self.next()
            right = self.parse_unary()
            left = Expr("bin", "^", [left, right])
        return left

    def parse_unary(self) -> Expr:
        if self.peek_value() == "-":
            self.next()
            return Expr("unary", "-", [self.parse_unary()])
        if self.peek_value() == "+":
            self.next()
            return self.parse_unary()
        return self.parse_primary()

    def parse_primary(self) -> Expr:
        t = self.next()
        if t.kind == "number":
            return Expr("num", float(t.value))
        if t.kind == "string":
            return Expr("str", t.value[1:-1])
        if t.value == "(":
            expr = self.parse_expr()
            self.expect(")")
            return expr
        if t.kind == "ident":
            name = t.value
            if self.peek_value() == "(":
                self.next()
                args: list[Expr] = []
                if self.peek_value() != ")":
                    args.append(self.parse_expr())
                    while self.peek_value() == ",":
                        self.next()
                        args.append(self.parse_expr())
                self.expect(")")
                return Expr("call", name.upper(), args)
            return Expr("var", name)
        raise FormulaError(f"无法解析的记号 {t.value!r} (位置 {t.pos})")


def parse_formula(src: str) -> FormulaProgram:
    if not src or not src.strip():
        raise FormulaError("公式为空")
    src = src.replace("：=", ":=").replace("：", ":").replace("，", ",")
    src = src.replace("；", ";").replace("（", "(").replace("）", ")")
    tokens = tokenize(src)
    stmts = _Parser(tokens, src).parse_program()
    if not stmts:
        raise FormulaError("公式里没有任何语句")
    return FormulaProgram(stmts, src)


# ---------------------------------------------------------------------------
# 求值
# ---------------------------------------------------------------------------

TURNOVER_UNIT = 100.0  # volume: 股 -> 手


def _rolling(x: np.ndarray, n: int, how: str = "mean", min_periods: int = 1) -> np.ndarray:
    """滚动窗口统计 (pandas 内核, 比 Python 循环快一个量级)。

    how: mean / max / min / sum / std / var / count
    """
    import pandas as pd

    n = max(int(n), 1)
    s = pd.Series(np.asarray(x, dtype=float))
    if how == "count":
        s = pd.Series(np.where(np.isnan(s.to_numpy()), np.nan, 1.0))
    r = s.rolling(window=n, min_periods=min_periods)
    out = {
        "mean": r.mean, "max": r.max, "min": r.min,
        "sum": r.sum, "std": r.std, "var": r.var, "count": r.sum,
    }[how]().to_numpy(dtype=float)
    return out


def _ema(x: np.ndarray, n: int) -> np.ndarray:
    out = np.full(x.shape[0], np.nan)
    alpha = 2.0 / (max(int(n), 1) + 1.0)
    prev = np.nan
    for i, v in enumerate(x):
        if np.isnan(v):
            out[i] = prev
            continue
        prev = v if np.isnan(prev) else prev + alpha * (v - prev)
        out[i] = prev
    return out


def _sma(x: np.ndarray, n: int, m: int) -> np.ndarray:
    out = np.full(x.shape[0], np.nan)
    n = max(int(n), 1)
    m = max(min(int(m), n), 1)
    prev = np.nan
    for i, v in enumerate(x):
        if np.isnan(v):
            out[i] = prev
            continue
        prev = v if np.isnan(prev) else (m * v + (n - m) * prev) / n
        out[i] = prev
    return out


def _ref(x: np.ndarray, n: int) -> np.ndarray:
    n = int(n)
    out = np.full(x.shape[0], np.nan)
    if n <= 0:
        return x.copy()
    if n < x.shape[0]:
        out[n:] = x[:-n]
    return out


def _barslast(cond: np.ndarray) -> np.ndarray:
    out = np.full(cond.shape[0], np.nan)
    last = None
    for i, v in enumerate(cond):
        if v and not np.isnan(v):
            last = i
        out[i] = np.nan if last is None else float(i - last)
    return out


def _cross(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    prev_a = _ref(a, 1)
    prev_b = _ref(b, 1)
    return ((a > b) & (prev_a <= prev_b)).astype(float)


def _series(names: dict, key: str) -> np.ndarray:
    if key not in names:
        raise FormulaError(f"未知变量 {key}")
    return names[key]


class _Evaluator:
    def __init__(self, n: int, columns: dict[str, np.ndarray], dates: list[str], code: str = "", name: str = ""):
        self.n = n
        self.code = (code or "").upper()
        self.stock_name = (name or "").upper()
        self.n = n
        self.cols = {k.upper(): v for k, v in columns.items()}
        self.dates = dates
        self.env: dict[str, np.ndarray] = {}
        self.lines: list[dict] = []
        self.markers: list[dict] = []
        self.warnings: list[str] = []
        self._cost_cache: dict[int, np.ndarray] = {}
        self._winner_cache: dict[float, np.ndarray] = {}

    # --- 工具 ---
    def scalar(self, x: np.ndarray) -> float:
        v = x[-1] if x.shape[0] else np.nan
        return float(v)

    def broadcast(self, v) -> np.ndarray:
        if isinstance(v, np.ndarray):
            return v
        return np.full(self.n, float(v))

    def var(self, name: str) -> np.ndarray:
        key = name.upper()
        if key in self.env:
            return self.env[key]
        field_alias = {
            "O": "OPEN", "C": "CLOSE", "H": "HIGH", "L": "LOW",
            "V": "VOLUME", "VOL": "VOLUME", "AMO": "AMOUNT", "AMOUNT": "AMOUNT",
        }
        target = field_alias.get(key, key)
        if target in self.cols:
            arr = self.cols[target]
            if target == "VOLUME":
                arr = arr / TURNOVER_UNIT
            return arr
        # 通达信里以裸标识符出现的常量: 外部数据缺失时按 NaN 降级, 不炸整条公式
        if key == "CAPITAL" and "FLOAT_SHARES" in self.cols:
            return self.cols["FLOAT_SHARES"]
        if key in {"CAPITAL", "VOLINST", "TOTALCAPITAL", "HSTOTAL"}:
            self.warn(f"{key} 股本数据不在本平台行情里, 返回 NaN")
            return np.full(self.n, np.nan)
        raise FormulaError(f"未知变量 {name} (行情里没有这个字段)")

    # --- 求值主循环 ---
    def eval(self, e: Expr) -> np.ndarray:
        kind = e.kind
        if kind == "num":
            return self.broadcast(e.value)
        if kind == "str":
            return np.full(self.n, np.nan)
        if kind == "var":
            return self.var(str(e.value))
        if kind == "unary":
            v = self.eval(e.args[0])
            if e.value == "-":
                return -v
            if e.value == "NOT":
                return np.where(np.isnan(v) | (v == 0), 1.0, 0.0)
            return v
        if kind == "bin":
            return self.bin(e.value, self.eval(e.args[0]), self.eval(e.args[1]))
        if kind == "call":
            return self.call(str(e.value), e.args)
        raise FormulaError(f"未知表达式类型 {kind}")

    def bin(self, op: str, a: np.ndarray, b: np.ndarray) -> np.ndarray:
        if op == "+":
            return a + b
        if op == "-":
            return a - b
        if op == "*":
            return a * b
        if op == "/":
            with np.errstate(divide="ignore", invalid="ignore"):
                out = a / b
            out[~np.isfinite(out)] = np.nan
            return out
        if op == "%":
            with np.errstate(divide="ignore", invalid="ignore"):
                out = np.mod(a, b)
            out[~np.isfinite(out)] = np.nan
            return out
        if op == "^":
            with np.errstate(invalid="ignore"):
                out = np.power(np.abs(a), b) * np.sign(a)
            out[~np.isfinite(out)] = np.nan
            return out
        if op in {"AND", "&&"}:
            return ((a != 0) & (b != 0) & ~np.isnan(a) & ~np.isnan(b)).astype(float)
        if op in {"OR", "||"}:
            return ((a != 0) | (b != 0)).astype(float)
        if op in _COMPARE:
            aa, bb = a, b
            valid = ~np.isnan(aa) & ~np.isnan(bb)
            if op in {"=", "=="}:
                out = aa == bb
            elif op == "<":
                out = aa < bb
            elif op == ">":
                out = aa > bb
            elif op == "<=":
                out = aa <= bb
            elif op == ">=":
                out = aa >= bb
            else:  # <> !=
                out = aa != bb
            return (out & valid).astype(float)
        raise FormulaError(f"未知运算符 {op}")

    def arg(self, args: list[Expr], i: int, default=None) -> np.ndarray:
        if i < len(args):
            return self.eval(args[i])
        if default is None:
            raise FormulaError("函数参数不足")
        return self.broadcast(default)

    def call(self, name: str, args: list[Expr]) -> np.ndarray:
        upper = name.upper()
        # 绘图函数: 不求值返回值, 直接登记标注
        if upper in {"DRAWTEXT", "DRAWICON", "DRAWNUMBER", "STICKLINE", "DRAWLINE", "DRAWTEXT_FIX"}:
            self.draw(upper, args)
            return np.full(self.n, np.nan)

        if upper in {"MA", "EMA", "SMA"}:
            x = self.arg(args, 0)
            n = int(self.scalar(self.arg(args, 1)))
            if upper == "MA":
                return _rolling(x, n, "mean")
            if upper == "EMA":
                return _ema(x, n)
            m = int(self.scalar(self.arg(args, 2, n)))
            return _sma(x, n, m)
        if upper == "REF":
            return _ref(self.arg(args, 0), int(self.scalar(self.arg(args, 1))))
        if upper in {"HHV", "LLV"}:
            x = self.arg(args, 0)
            n = int(self.scalar(self.arg(args, 1)))
            return _rolling(x, n, "max" if upper == "HHV" else "min")
        if upper == "SUM":
            x = self.arg(args, 0)
            n = int(self.scalar(self.arg(args, 1, 0)))
            if n <= 0:
                return np.nancumsum(np.nan_to_num(x, nan=0.0))
            return _rolling(x, n, "sum")
        if upper == "CROSS":
            return _cross(self.arg(args, 0), self.arg(args, 1))
        if upper in {"COUNT", "EVERY", "EXIST"}:
            cond = self.arg(args, 0)
            n = int(self.scalar(self.arg(args, 1)))
            base = _rolling((cond != 0).astype(float), n, "sum")
            if upper == "COUNT":
                return base
            if upper == "EVERY":
                return (base >= np.minimum(n, self._valid_count(cond, n))).astype(float)
            return (base > 0).astype(float)
        if upper in {"BARSLAST", "BARSSINCE"}:
            cond = self.arg(args, 0)
            out = _barslast(cond != 0)
            if upper == "BARSSINCE":
                first = np.where(cond != 0)[0]
                if first.size == 0:
                    return np.full(self.n, np.nan)
                return np.arange(self.n, dtype=float) - float(first[0])
            return out
        if upper == "BARSLASTCOUNT":
            cond = self.arg(args, 0)
            out = np.zeros(self.n)
            run = 0.0
            for i, v in enumerate(cond):
                run = run + 1.0 if (v and not np.isnan(v)) else 0.0
                out[i] = run
            return out
        if upper == "ISLASTBAR":
            out = np.zeros(self.n)
            if self.n:
                out[-1] = 1.0
            return out
        if upper in {"CODELIKE", "NAMELIKE"}:
            if not args or args[0].kind != "str":
                raise FormulaError(f"{name}() 需要字符串参数, 例如 CODELIKE('300')")
            pattern = str(args[0].value).upper()
            if upper == "CODELIKE":
                hit = 1.0 if pattern and self.code.startswith(pattern) else 0.0
            else:
                hit = 1.0 if pattern and pattern in self.stock_name else 0.0
            return np.full(self.n, hit)
        if upper in {"CAPITAL"}:
            if "FLOAT_SHARES" in self.cols:
                return self.cols["FLOAT_SHARES"]
            self.warn("CAPITAL() 流通股本不在本次行情里, 返回 NaN")
            return np.full(self.n, np.nan)
        if upper in {"STRCAT", "CON2STR", "STRCMP", "STRLEN", "STRFIND", "TOSTRING", "VAR2STR"}:
            self.warn(f"{upper}() 是字符串函数, 本平台只画数值, 返回 NaN")
            return np.full(self.n, np.nan)
        if upper in {"MAX", "MIN"}:
            a, b = self.arg(args, 0), self.arg(args, 1)
            return np.fmax(a, b) if upper == "MAX" else np.fmin(a, b)
        if upper in {"ABS", "SQRT", "LN", "LOG", "EXP", "SIGN", "INTPART", "ROUND", "FLOOR", "CEIL"}:
            x = self.arg(args, 0)
            with np.errstate(all="ignore"):
                fn = {
                    "ABS": np.abs, "SQRT": np.sqrt, "LN": np.log,
                    "LOG": np.log10, "EXP": np.exp, "SIGN": np.sign,
                    "INTPART": lambda v: np.trunc(v), "ROUND": np.round,
                    "FLOOR": np.floor, "CEIL": np.ceil,
                }[upper]
                out = fn(x)
            out = np.asarray(out, dtype=float)
            out[~np.isfinite(out)] = np.nan
            return out
        if upper in {"POW"}:
            return self.bin("^", self.arg(args, 0), self.arg(args, 1))
        if upper in {"STD", "STDDEV", "VAR"}:
            x = self.arg(args, 0)
            n = int(self.scalar(self.arg(args, 1)))
            if upper == "VAR":
                return _rolling(x, n, "var")
            return _rolling(x, n, "std")
        if upper in {"IF", "IIF"}:
            cond, a, b = self.arg(args, 0), self.arg(args, 1), self.arg(args, 2)
            return np.where((cond != 0) & ~np.isnan(cond), a, b)
        if upper == "BETWEEN":
            a, lo, hi = self.arg(args, 0), self.arg(args, 1), self.arg(args, 2)
            return ((a >= lo) & (a <= hi)).astype(float)
        if upper == "COST":
            pct = float(self.scalar(self.arg(args, 0, 50)))
            return self._cost(pct)
        if upper == "WINNER":
            price = self.arg(args, 0)
            return self._winner(price)
        if upper == "FINANCE":
            # 46 = 流通股本(股)。平台有 instruments 股本表时按标的静态值返回，
            # 其余财务口径（如 40 财务数据）暂无，降级 NaN。
            idx = None
            if args and args[0].kind == "num":
                idx = int(args[0].value)
            elif args:
                idx = int(self.scalar(self.arg(args, 0, np.nan)))
            if idx == 46 and "FLOAT_SHARES" in self.cols:
                return self.cols["FLOAT_SHARES"]
            self.warn("FINANCE() 仅支持 46=流通股本, 其余财务口径暂缺, 返回 NaN")
            return np.full(self.n, np.nan)
        if upper in {"HYBLOCK", "GNBLOCK", "DYBLOCK", "INBLOCK", "BLOCKSETNUM"}:
            self.warn(f"{upper}() 板块函数暂不支持, 返回 NaN")
            return np.full(self.n, np.nan)
        if upper in {"DYNAINFO", "EXTDATA", "GPJYVALUE", "EXTERNVALUE", "TDXSTEP"}:
            self.warn(f"{upper}() 平台无对应数据源, 返回 NaN")
            return np.full(self.n, np.nan)
        raise FormulaError(f"未实现的函数 {name}()")

    def _valid_count(self, cond: np.ndarray, n: int) -> np.ndarray:
        return _rolling(np.ones_like(cond, dtype=float), n, "count")

    def warn(self, msg: str) -> None:
        if msg not in self.warnings:
            self.warnings.append(msg)

    # --- 筹码相关 (借用 chips.py 东财 CYQ 递推) ---
    def _cost(self, pct: float) -> np.ndarray:
        key = int(pct)
        if key in self._cost_cache:
            return self._cost_cache[key]
        from app.indicators.chips import cost_series

        # cost_series 目前只给 COST(50); 其它分位用同口径单点近似: 无则退化为 50 分位
        if abs(pct - 50) > 1e-6:
            self.warn(f"COST({pct}) 暂按 COST(50) 口径返回")
        vals = cost_series(self._df_like(), pct=50.0)
        out = np.array([v if v is not None else np.nan for v in vals], dtype=float)
        self._cost_cache[key] = out
        return out

    def _df_like(self):
        import polars as pl

        cols = {"open": self.cols["OPEN"], "close": self.cols["CLOSE"],
                "high": self.cols["HIGH"], "low": self.cols["LOW"]}
        if "TURNOVER_RATE" in self.cols:
            cols["turnover_rate"] = self.cols["TURNOVER_RATE"]
        return pl.DataFrame(cols)

    def _winner(self, price: np.ndarray) -> np.ndarray:
        self.warn("WINNER() 用筹码成本分位近似, 精度有限")
        cost = self._cost(50.0)
        return (price >= cost).astype(float)

    # --- 绘图 ---
    def draw(self, upper: str, args: list[Expr]) -> None:
        if upper == "DRAWTEXT_FIX":
            self.warn("DRAWTEXT_FIX 固定位置文字暂不支持, 已忽略")
            return
        if upper in {"STICKLINE", "DRAWLINE"}:
            self.warn(f"{upper} 暂不支持绘制, 已忽略")
            return
        cond = self.eval(args[0]) if args else np.zeros(self.n)
        y = self.eval(args[1]) if len(args) > 1 else np.full(self.n, np.nan)
        text = ""
        icon = None
        if len(args) > 2:
            if args[2].kind == "str":
                text = str(args[2].value)
            else:
                val = self.eval(args[2])
                icon = int(self.scalar(val)) if upper == "DRAWICON" else None
                if upper == "DRAWNUMBER":
                    text = ""
        for i in np.where((cond != 0) & ~np.isnan(cond))[0]:
            price = float(y[i]) if not np.isnan(y[i]) else np.nan
            self.markers.append({
                "date": self.dates[i] if i < len(self.dates) else None,
                "index": int(i),
                "kind": upper.lower(),
                "text": text,
                "icon": icon,
                "price": None if math.isnan(price) else round(price, 3),
            })


def evaluate_formula(
    src: str,
    bars: dict[str, list],
    dates: list[str] | None = None,
    params: dict[str, float] | None = None,
    code: str | None = None,
    name: str | None = None,
) -> dict:
    """把公式跑在一段 K 线上。

    bars: {"open"/"high"/"low"/"close"/"volume"/"amount"/...: list}
    dates: 与 bars 等长的日期字符串
    code/name: 股票代码与名称, 供 CODELIKE()/NAMELIKE() 使用
    返回: {"lines": [...], "markers": [...], "warnings": [...], "names": [...]}
    """
    program = parse_formula(src)
    n = len(next(iter(bars.values()))) if bars else 0
    if n == 0:
        raise FormulaError("行情数据为空")
    cols: dict[str, np.ndarray] = {}
    for k, v in bars.items():
        cols[k.upper()] = np.asarray([np.nan if x is None else float(x) for x in v], dtype=float)
    ev = _Evaluator(n, cols, dates or [""] * n, code=code or "", name=name or "")
    # 通达信「参数」: 外部传入的常量先注入环境, 公式里可直接引用 (如 MA(C,N))
    for pname, pval in (params or {}).items():
        try:
            ev.env[str(pname).strip().upper()] = np.full(n, float(pval))
        except (TypeError, ValueError):
            ev.warnings.append(f"参数 {pname}={pval} 不是数字, 已忽略")

    for st in program.statements:
        if st.expr.kind == "call" and str(st.expr.value).upper() in {
            "DRAWTEXT", "DRAWICON", "DRAWNUMBER", "STICKLINE", "DRAWLINE", "DRAWTEXT_FIX",
        }:
            ev.eval(st.expr)
            continue
        values = ev.eval(st.expr)
        if values.shape[0] != n:
            values = np.resize(values, n)
        if st.name:
            ev.env[st.name.upper()] = values
        if st.output and st.name and not st.nodraw:
            ev.lines.append({
                "name": st.name,
                "color": st.color,
                "style": st.style or "solid",
                "width": st.width or 1,
                "values": [None if (v is None or not np.isfinite(v)) else round(float(v), 4) for v in values],
            })

    return {
        "lines": ev.lines,
        "markers": [m for m in ev.markers if m["date"] is not None],
        "warnings": ev.warnings,
        "names": program.output_names(),
        "bars": n,
    }
