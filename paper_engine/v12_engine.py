#!/usr/bin/env python3
"""Faithful reconstruction of the v12 backtest engine (from Part 3 of the PDF report)."""
import collections
import datetime as dt
import json
from pathlib import Path
from zoneinfo import ZoneInfo
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RES = ROOT / "results"
RES.mkdir(parents=True, exist_ok=True)

NY = ZoneInfo("America/New_York")
ASIA_END, SIG_END, EOD = 480, 1140, 1320  # minutes since 18:00 NY: 02:00 / 13:00 / 16:00
W0, W1 = dt.date(2015, 1, 1), dt.date(2026, 12, 31)

MICRO = {
    "Gold": dict(mult=10, tick=0.10, comm=1.5, fee=0.0),
    "Silver": dict(mult=1000, tick=0.005, comm=1.5, fee=0.0),
    "Nasdaq": dict(mult=2, tick=0.25, comm=1.2, fee=0.0),
}
CRYPTO = {
    "Gold": dict(mult=1, tick=0.10, comm=0.0, fee=0.0004),
    "Silver": dict(mult=1, tick=0.005, comm=0.0, fee=0.0004),
}

MACRO = [("h4m2", "4h", 2.0), ("h4m3", "4h", 3.0), ("dm15", "D", 1.5), ("dm2", "D", 2.0)]
H1_M = 1.5
DISP = 1.0
EXPIRY = 48
HOLD = 72
MIN_RISK_ATR = 0.3
MAX_RISK_ATR = 4.0
LOOKBACK = 1000
MIN_RR = 1.5
TP2_GAP = 0.5
BIG = 10**9

MODES = ["strict", "d1primary"]
E1_MODES = ["fix3", "tp100", "tp100_skipblue", "tp50", "tp50_skipblue"]
E2_MODES = ["base", "fix3", "tp100", "tp100_skipblue", "tp50", "tp50_skipblue"]
E2_HOLDS = ["eod", "h72"]

# ======================= Data loading & resampling (v4/v6/v8) =======================

def read_csv_utc(path: Path, tcol: str = "timestamp_utc") -> pd.DataFrame:
    df = pd.read_csv(path)
    df.columns = [c.lower() for c in df.columns]
    if tcol not in df.columns:
        for alt in ("t", "timestamp", "time", "datetime"):
            if alt in df.columns:
                tcol = alt
                break
    t = pd.to_datetime(df[tcol], utc=True)
    out = pd.DataFrame({"t": t, "o": df.open, "h": df.high, "l": df.low, "c": df.close}).dropna()
    return out.sort_values("t").drop_duplicates("t").reset_index(drop=True)

def load_all():
    out = {}
    for sym, v in (("Gold", "XAUUSD"), ("Silver", "XAGUSD"), ("Nasdaq", "NSXUSD")):
        p = DATA / f"histdata_{v}_1h.csv"
        if p.exists():
            out[("histdata_1h", sym)] = (60, MICRO[sym], read_csv_utc(p, "timestamp_utc"))
    for sym, v, start in (("Gold", "XAUUSDT", "2026-01-05"), ("Silver", "XAGUSDT", "2026-01-07")):
        p = DATA / f"binance_{v}_1h.csv"
        if p.exists():
            x = read_csv_utc(p, "timestamp_utc")
            x = x[x.t >= pd.Timestamp(start, tz=NY) - pd.Timedelta(hours=6)].reset_index(drop=True)
            out[("binance_1h", sym)] = (60, CRYPTO[sym], x)
    return out

def _ns(s):
    ser = pd.Series(s) if not isinstance(s, (pd.Series, pd.DatetimeIndex)) else s
    return pd.to_datetime(ser, utc=True).dt.tz_convert("UTC").dt.tz_localize(None).to_numpy().astype("datetime64[ns]").astype(np.int64)

def day_key(ts):
    loc = ts.dt.tz_convert(NY)
    return (loc + pd.Timedelta(hours=6)).dt.date

def resample_tf(df, step, tf):
    """tf: '4h' (UTC aligned), '1h' or 'D' (trading day, 18:00 NY start). Only completed HTF bars."""
    steptd = pd.Timedelta(minutes=step)
    x = df[["t", "o", "h", "l", "c"]].copy()
    x["close_t"] = x.t + steptd
    data_end = x.close_t.iloc[-1]
    if tf in ("4h", "1h"):
        w = pd.Timedelta(hours=4 if tf == "4h" else 1)
        g = x.set_index("t").resample(tf).agg(
            o=("o", "first"), h=("h", "max"), l=("l", "min"), c=("c", "last"),
            close_t=("close_t", "max"), nb=("c", "size")
        ).dropna(subset=["c"])
        g = g[g.index + w <= data_end]
        g["close_t"] = g.index + w
    else:
        x["d"] = day_key(x.t)
        g = x.groupby("d").agg(
            o=("o", "first"), h=("h", "max"), l=("l", "min"), c=("c", "last"),
            close_t=("close_t", "max"), nb=("c", "size"), start=("t", "min")
        )
        g = g[g.nb >= 0.5 * 1440 / step]
        end_ny = [pd.Timestamp(d).tz_localize(NY) + pd.Timedelta(hours=17) for d in g.index]
        g["nom_close"] = pd.to_datetime(pd.Series(end_ny)).dt.tz_convert("UTC").to_numpy() if len(g) else []
        g["nom_close"] = pd.to_datetime(g["nom_close"], utc=True)
        g = g[g.nom_close <= data_end]
        g["close_t"] = g.nom_close
        g = g.set_index("start")
    return g.reset_index(drop=True)

def state_series_at(S, times):
    ct = S.ct_ns.to_numpy() if "ct_ns" in S else _ns(S.close_t)
    te = _ns(pd.Series(list(times)))
    j = np.searchsorted(ct, te, side="right") - 1
    st = S.state.to_numpy()
    return np.where(j >= 0, st[np.clip(j, 0, None)], 0)

def stats(tr):
    tr = sorted(tr, key=lambda x: (x["entry_time"], x["symbol"]))
    R = np.array([x["R"] for x in tr], float)
    if not len(R):
        return dict(trades=0, total_R=0.0, zero_cost_R=0.0, ex_top5_R=0.0, ex_top10_R=0.0,
                    win_rate=None, avg_R=None, mdd_R=0.0, years={}, years_n={}, pos_years=0, n_years=0)
    cum = np.concatenate([[0], R.cumsum()])
    yr = {}
    yn = {}
    for x in tr:
        yr[x["year"]] = yr.get(x["year"], 0) + x["R"]
        yn[x["year"]] = yn.get(x["year"], 0) + 1
    srt = np.sort(R)[::-1]
    return dict(
        trades=len(R),
        total_R=round(float(R.sum()), 2),
        zero_cost_R=round(float(np.nansum([x["R_zero"] for x in tr])), 2),
        win_rate=round(float((R > 0.1).mean()), 3),
        avg_R=round(float(R.mean()), 3),
        mdd_R=round(float((np.maximum.accumulate(cum) - cum).max()), 2),
        ex_top5_R=round(float(R.sum() - srt[:5].sum()), 2),
        ex_top10_R=round(float(R.sum() - srt[:10].sum()), 2),
        years={int(k): round(float(v), 2) for k, v in sorted(yr.items())},
        years_n={int(k): v for k, v in sorted(yn.items())},
        pos_years=int(sum(v > 0 for v in yr.values())),
        n_years=len(yr),
    )

# ======================= Causal ATR ZigZag & Macro Structure (v9) =======================

def atr14(H, Lo, C, n=14):
    pc = np.concatenate([[C[0]], C[:-1]])
    tr = np.maximum(H - Lo, np.maximum(np.abs(H - pc), np.abs(Lo - pc)))
    return pd.Series(tr).ewm(alpha=1 / n, adjust=False, min_periods=n).mean().to_numpy()

def zigzag(g, M):
    H = np.ascontiguousarray(g.h.to_numpy(float))
    Lo = np.ascontiguousarray(g.l.to_numpy(float))
    C = g.c.to_numpy(float)
    A = atr14(H, Lo, C)
    n = len(H)
    log = []
    d = 0
    hi_i = 0; hi = H[0]; lo_i = 0; lo = Lo[0]
    for j in range(1, n):
        a = A[j]
        if d == 0:
            if H[j] > hi: hi = H[j]; hi_i = j
            if Lo[j] < lo: lo = Lo[j]; lo_i = j
            if np.isnan(a): continue
            thr = M * a
            if hi_i < j and hi - Lo[j] >= thr:
                log.append((hi_i, j, 1, hi, thr)); d = -1; lo = Lo[j]; lo_i = j
            elif lo_i < j and H[j] - lo >= thr:
                log.append((lo_i, j, -1, lo, thr)); d = 1; hi = H[j]; hi_i = j
        elif d == 1:
            if H[j] > hi: hi = H[j]; hi_i = j; continue
            if np.isnan(a): continue
            thr = M * a
            if hi - Lo[j] >= thr:
                log.append((hi_i, j, 1, hi, thr)); d = -1; lo = Lo[j]; lo_i = j
        else:
            if Lo[j] < lo: lo = Lo[j]; lo_i = j; continue
            if np.isnan(a): continue
            thr = M * a
            if H[j] - lo >= thr:
                log.append((lo_i, j, -1, lo, thr)); d = 1; hi = H[j]; hi_i = j
    out = []
    prev = {1: None, -1: None}
    LAB = {(1, 1): "HH", (1, -1): "LH", (-1, 1): "HL", (-1, -1): "LL"}
    for idx, conf, kind, p, thr in log:
        pv = prev[kind]
        lab = None if pv is None else LAB[(kind, 1 if p > pv else -1)]
        prev[kind] = p
        out.append(dict(idx=idx, conf=conf, kind=kind, price=float(p), label=lab, thr=float(thr)))
    return out

LABC = {"HH": 2, "HL": 1, "LH": -1, "LL": -2, None: 0}

def macro_structure(g, M):
    log = zigzag(g, M)
    H = g.h.to_numpy(float); Lo = g.l.to_numpy(float); C = g.c.to_numpy(float); O = g.o.to_numpy(float)
    CT = _ns(g.close_t); n = len(g)
    by_conf = {}
    for z in log: by_conf.setdefault(z["conf"], []).append(z)
    states = np.zeros(n, int); sh_lab = np.zeros(n, int); sl_lab = np.zeros(n, int)
    last_sh = np.full(n, np.nan); last_sl = np.full(n, np.nan)
    piv = []
    bu_sh = False; bd_sl = False
    events = []
    for j in range(n):
        for z in by_conf.get(j, []):
            piv.append((z["kind"], z["idx"], z["price"], LABC[z["label"]]))
            if z["kind"] == 1: bu_sh = False
            else: bd_sl = False
        L_ = len(piv)
        if L_ == 0: ish = -1; isl = -1
        elif piv[-1][0] == 1: ish = L_ - 1; isl = L_ - 2 if L_ >= 2 else -1
        else: isl = L_ - 1; ish = L_ - 2 if L_ >= 2 else -1
        a = piv[ish][3] if ish >= 0 else 0
        b = piv[isl][3] if isl >= 0 else 0
        if ish >= 0: last_sh[j] = piv[ish][2]; sh_lab[j] = a
        if isl >= 0: last_sl[j] = piv[isl][2]; sl_lab[j] = b
        bos_up = ish >= 0 and C[j] > piv[ish][2]
        bos_dn = isl >= 0 and C[j] < piv[isl][2]
        if bos_up and not bu_sh:
            bu_sh = True
            oi = piv[isl][1] if isl >= 0 and piv[isl][1] < piv[ish][1] else int(
                np.argmin(Lo[max(0, piv[ish][1] - 10):piv[ish][1] + 1])) + max(0, piv[ish][1] - 10)
            events.append(dict(bar=j, kind="MSS_UP", level=piv[ish][2], lvl_idx=piv[ish][1],
                               origin_idx=int(oi), origin=float(Lo[oi]),
                               leg_ext=float(H[oi:j + 1].max()), close=float(C[j]), body=float(C[j] - O[j])))
        if bos_dn and not bd_sl:
            bd_sl = True
            oi = piv[ish][1] if ish >= 0 and piv[ish][1] < piv[isl][1] else int(
                np.argmax(H[max(0, piv[isl][1] - 10):piv[isl][1] + 1])) + max(0, piv[isl][1] - 10)
            events.append(dict(bar=j, kind="MSS_DOWN", level=piv[isl][2], lvl_idx=piv[isl][1],
                               origin_idx=int(oi), origin=float(H[oi]),
                               leg_ext=float(Lo[oi:j + 1].min()), close=float(C[j]), body=float(O[j] - C[j])))
        if (a == 2 and b == 1) or (bos_up and b == 1): st = 1
        elif (a == -1 and b == -2) or (bos_dn and a == -1): st = -1
        else: st = 0
        states[j] = st
    KN = {1: "SH", -1: "SL"}
    LG = pd.DataFrame(
        [dict(conf=z["conf"], idx=z["idx"], kind=KN[z["kind"]], price=z["price"], label=z["label"], thr=z["thr"]) for z in log],
        columns=["conf", "idx", "kind", "price", "label", "thr"]
    )
    E = pd.DataFrame(events, columns=["bar", "kind", "level", "lvl_idx", "origin_idx", "origin", "leg_ext", "close", "body"])
    cts = pd.to_datetime(CT, unit="ns", utc=True)
    if len(LG): LG["conf_t"] = cts[LG.conf.to_numpy()]
    if len(E): E["t"] = cts[E.bar.to_numpy()]
    S = pd.DataFrame(dict(close_t=cts, state=states, last_sh=last_sh, last_sl=last_sl, sh_lab=sh_lab, sl_lab=sl_lab,
                          o=O, h=H, l=Lo, c=C))
    S["ct_ns"] = CT
    return dict(log=LG, events=E, bars=S, M=M, pivots=LG)

def build_macro(step, df):
    out = {}; cache = {}
    for name, tf, M in MACRO:
        if tf not in cache: cache[tf] = resample_tf(df, step, tf)
        out[name] = macro_structure(cache[tf], M)
    return out

def build_1h(step, df):
    g = df.assign(close_t=df.t + pd.Timedelta(minutes=step)) if step == 60 else resample_tf(df, step, "1h")
    return macro_structure(g.reset_index(drop=True), H1_M), g.reset_index(drop=True)

# ======================= Direction & Time Info (v10) =======================

def bias_from(d, h4, mode):
    d = np.asarray(d); h4 = np.asarray(h4)
    if mode == "strict": return np.where((d == 1) & (h4 == 1), 1, np.where((d == -1) & (h4 == -1), -1, 0))
    if mode == "d1primary": return np.where((d == 1) & (h4 != -1), 1, np.where((d == -1) & (h4 != 1), -1, 0))
    if mode == "h4only": return h4.copy()
    if mode == "d1only": return d.copy()
    raise ValueError(mode)

def macro_states(step, df, times, SM=None):
    if SM is None: SM = build_macro(step, df)
    st = {n: state_series_at(SM[n]["bars"], times) for n in ("h4m2", "h4m3", "dm15", "dm2")}
    out = dict(dm2=st["dm2"], h4m2=st["h4m2"], dm15=st["dm15"], h4m3=st["h4m3"])
    out["strict"] = bias_from(st["dm2"], st["h4m2"], "strict")
    out["d1primary"] = bias_from(st["dm2"], st["h4m2"], "d1primary")
    out["h4only"] = st["h4m2"].copy()
    out["d1only"] = st["dm2"].copy()
    return out, SM

def bias_by_bar(step, df, SM=None):
    B, _ = macro_states(step, df, list(df.t), SM=SM)
    return {m: np.asarray(B[m]) for m in MODES}

def day_info(df):
    loc = df.t.dt.tz_convert(NY)
    shifted = loc + pd.Timedelta(hours=6)
    d = shifted.dt.date.to_numpy()
    m = ((loc.dt.hour * 60 + loc.dt.minute - 1080) % 1440).to_numpy()
    n = len(df)
    last = np.full(n, -1)
    by = {}
    for i in range(n):
        if m[i] < EOD: by.setdefault(d[i], []).append(i)
    for dd, ix in by.items():
        for i in ix: last[i] = ix[-1]
    return d, m, last

# ======================= Engine 2: Asian Range Bull-2 / Bear-2 (v4/v5) =======================

def prep_days(df, step):
    loc = df.t.dt.tz_convert(NY)
    shifted = loc + pd.Timedelta(hours=6)
    d = shifted.dt.date
    m = (loc.dt.hour * 60 + loc.dt.minute - 1080) % 1440
    excl = {"asian_coverage_lt_80": 0, "no_afternoon": 0}
    days = []
    x = df.assign(d=d, m=m)
    for day, g in x.groupby("d", sort=True):
        if day.weekday() > 4 or day < W0 or day > W1: continue
        g = g[g.m < EOD]
        a = g[g.m < ASIA_END]
        if len(a) < 0.8 * 480 / step:
            excl["asian_coverage_lt_80"] += 1; continue
        if not ((g.m >= ASIA_END).sum() > 0 and g.m.iloc[-1] >= 1080):
            excl["no_afternoon"] += 1; continue
        AH, AL = a.h.max(), a.l.min()
        if AH <= AL: continue
        days.append((
            day, g.o.to_numpy(float), g.h.to_numpy(float), g.l.to_numpy(float), g.c.to_numpy(float),
            g.m.to_numpy(int), list(g.t), float(AH), float(AL)
        ))
    return days, excl

def strong(O, H, L, C, i):
    r = H[i] - L[i]
    return r > 0 and C[i] > O[i] and (C[i] - O[i]) / r >= 0.55 and (H[i] - C[i]) / r <= 0.30

def pivlow(L, p):
    return p >= 1 and p + 1 < len(L) and L[p] < L[p - 1] and L[p] <= L[p + 1]

def bull_break(O, H, L, C, first, last, AH, AL):
    R = AH - AL
    b = None
    for i in range(first, last):
        if b is None:
            if C[i] > AH:
                b = i
                if strong(O, H, L, C, i):
                    piv = [p for p in range(1, i) if pivlow(L[:i + 1], p)]
                    if len(piv) >= 2 and L[piv[-1]] > L[piv[-2]]:
                        return dict(t=i, stop=L[i], kind="direct")
            continue
        if C[i] <= AH:
            b = None; continue
        if not (strong(O, H, L, C, i) and C[i] > H[i - 1]): continue
        rt = [q for q in range(b + 1, i + 1) if L[q] <= AH + 0.25 * R]
        if rt:
            return dict(t=i, stop=min(L[q] for q in range(b + 1, i + 1)), kind="retest")
        for q in range(i - 1, b, -1):
            if pivlow(L[:i + 1], q):
                if C[i] > max(H[b:q]):
                    return dict(t=i, stop=L[q], kind="hl")
                break
    return None

def signals_e2(day, step=60):
    _, O, H, L, C, m, _, AH, AL = day
    n = len(O)
    first = next((i for i in range(n) if m[i] >= ASIA_END), n)
    last = next((i for i in range(n) if m[i] + step > SIG_END), n)
    out = {}
    for name, side in (("Bull-2", 1), ("Bear-2", -1)):
        r = bull_break(O, H, L, C, first, last, AH, AL) if side > 0 else bull_break(-O, -L, -H, -C, first, last, -AL, -AH)
        if r:
            out[name] = dict(r, side=side, stop=r["stop"] * side)
    return out

def v5_walk(day, ei, side, entry, stop, tp, mode, slip, tick):
    _, O, H, L, C, m, _, _, _ = day
    s = side
    o = O * s; c = C * s; h = H if s > 0 else -L; l = L if s > 0 else -H
    e = entry * s; st = stop * s; T = None if tp is None else tp * s; R = e - st
    trig = {"v5_be2R_eod": 2, "fixed_eod": None}[mode]
    cur = st; rem = 1.0; fills = []; armed = False; abar = None
    for i in range(ei, len(O)):
        oi = e if i == ei else o[i]
        if l[i] <= cur:
            why = "stop" if cur < e - 1e-9 else ("breakeven" if cur <= e + 1e-9 else "trail")
            fills.append((rem, (min(oi, cur) - slip) * s, i))
            return fills, why, armed, abar
        new = cur; just = False
        if trig and not armed and h[i] >= e + trig * R:
            armed = just = True; abar = i; new = max(cur, e)
        if T is not None and h[i] >= T:
            fills.append((rem, (T - slip) * s, i)); return fills, "target", armed, abar
        if just and c[i] <= e:
            fills.append((rem, (e - slip) * s, i)); return fills, "breakeven", armed, abar
        cur = new
    fills.append((rem, (c[-1] - slip) * s, len(O) - 1))
    return fills, "eod", armed, abar

def v5_trade(day, sig, setup, spec, mode, zero=False):
    d, O, H, L, C, m, T, AH, AL = day
    t = sig["t"]; side = sig["side"]; ei = t + 1
    if ei >= len(O) or m[ei] >= EOD: return None
    tick = spec["tick"]; slip = 0 if zero else tick
    entry = O[ei] + side * slip
    stop = sig["stop"] - side * tick
    if side * (entry - stop) <= 0 or side * (O[ei] - stop) <= 0: return None
    risk = side * (entry - stop)
    fills, why, armed, abar = v5_walk(day, ei, side, entry, stop, None, mode, slip, tick)
    xi = fills[-1][2]
    gross = sum(f * side * (px - entry) for f, px, _ in fills)
    cost = 0 if zero else spec["fee"] * (entry + sum(f * px for f, px, _ in fills)) + spec["comm"] / spec["mult"]
    return dict(
        date=str(d), year=int(d.year), setup=setup, variant=setup,
        R=float((gross - cost) / risk), why=why, armed=bool(armed), side=int(side),
        kind=sig.get("kind"), entry=float(entry), stop=float(stop), tp=None,
        risk=float(risk), AH=float(AH), AL=float(AL),
        signal_time=str(T[t]), entry_time=str(T[ei]), exit_time=str(T[xi]),
        exit=float(fills[-1][1]), t=int(t),
    )

def range_base(ds, step, sym, df, spec, SM=None):
    days, _ = prep_days(df, step)
    tr = []
    for day in days:
        sg_all = signals_e2(day, step)
        for su, sg in sg_all.items():
            mode = "v5_be2R_eod" if su == "Bull-2" else "fixed_eod"
            r = v5_trade(day, sg, su, spec, mode, zero=False)
            z = v5_trade(day, sg, su, spec, mode, zero=True)
            if r is None: continue
            r["R_zero"] = float(z["R"]) if z else np.nan
            r["symbol"] = sym
            r["dataset"] = ds
            r["part"] = "A"
            r["method"] = "range"
            tr.append(r)
    if tr:
        B, _ = macro_states(step, df, [x["entry_time"] for x in tr], SM=SM)
        for i, x in enumerate(tr):
            for k in ("strict", "d1primary", "h4only", "d1only", "dm2", "h4m2"):
                x["bias_" + k] = int(B[k][i])
    return tr

# ======================= Engine 1: 1H MSS + SR-3 (v11) =======================

def mss_events(df, S1):
    H = df.h.to_numpy(float); Lo = df.l.to_numpy(float); C = df.c.to_numpy(float)
    A = atr14(H, Lo, C); E = S1["events"]; out = []
    for r in E.itertuples():
        j = int(r.bar); a = A[j]
        if np.isnan(a) or r.body < DISP * a: continue
        out.append(dict(
            mss_bar=j, side=1 if r.kind == "MSS_UP" else -1,
            level=float(r.level), lvl_idx=int(r.lvl_idx),
            origin=float(r.origin), origin_idx=int(r.origin_idx),
            atr=float(a), body_atr=float(r.body / a),
        ))
    return out

def sr3(ev, O, H, Lo, C):
    j = ev["mss_bar"]; s = ev["side"]; a = ev["atr"]; L = ev["level"]
    w0 = max(0, j - 8); idx = list(range(w0, j))
    t = [k for k in idx if H[k] >= L - 0.35 * a] if s > 0 else [k for k in idx if Lo[k] <= L + 0.35 * a]
    if len(t) < 2: return None
    if s > 0:
        bhi = float(max(H[k] for k in t))
        blo = float(min(min(O[k], C[k]) for k in t))
        return dict(zone_lo=blo, zone_hi=bhi, limit=bhi, stop=blo - 0.25 * a, z0=min(t), z1=max(t), touches=len(t))
    blo = float(min(Lo[k] for k in t))
    bhi = float(max(max(O[k], C[k]) for k in t))
    return dict(zone_lo=blo, zone_hi=bhi, limit=blo, stop=bhi + 0.25 * a, z0=min(t), z1=max(t), touches=len(t))

def build_setups(df, sym, S1=None):
    if S1 is None: S1, _ = build_1h(60, df)
    O = df.o.to_numpy(float); H = df.h.to_numpy(float); Lo = df.l.to_numpy(float); C = df.c.to_numpy(float)
    evs = mss_events(df, S1); out = []
    for ev in evs:
        j = ev["mss_bar"]; s = ev["side"]; a = ev["atr"]
        z = sr3(ev, O, H, Lo, C)
        rec = dict(ev, sr="SR3", symbol=sym, valid=False, reason=None)
        if z is None:
            rec["reason"] = "no_zone"; out.append(rec); continue
        rec.update(z)
        E = z["limit"]; risk = s * (E - z["stop"])
        rec["risk_plan"] = float(risk); rec["risk_atr"] = float(risk / a)
        if risk <= 0: rec["reason"] = "risk<=0"
        elif s * (C[j] - E) <= 0: rec["reason"] = "limit_not_on_pullback_side"
        elif risk < MIN_RISK_ATR * a: rec["reason"] = "micro_zone"
        elif risk > MAX_RISK_ATR * a: rec["reason"] = "zone_too_wide"
        else: rec["valid"] = True
        out.append(rec)
    return evs, out

# ======================= v12 Liquidity Pool & Trade Management =======================

class Pool:
    def __init__(self, step, df, S1=None, SM=None):
        n = len(df); self.n = n
        H = df.h.to_numpy(float); Lo = df.l.to_numpy(float)
        t1 = _ns(df.t); c1 = _ns(df.t + pd.Timedelta(minutes=step))
        if S1 is None: S1, _ = build_1h(step, df)
        if SM is None: SM = build_macro(step, df)
        g4 = resample_tf(df, step, "4h"); ct4 = _ns(g4.close_t)
        raw = []
        for r in S1["log"].itertuples():
            raw.append(dict(idx=int(r.idx), conf=int(r.conf), kind=1 if r.kind == "SH" else -1, price=float(r.price), src="1H"))
        for r in SM["h4m2"]["log"].itertuples():
            i4 = int(r.idx); conf = int(np.searchsorted(c1, ct4[int(r.conf)], side="right")) - 1
            t0 = ct4[i4] - 4 * 3600 * 10**9; t1e = ct4[i4]
            a = int(np.searchsorted(t1, t0, side="left")); b = int(np.searchsorted(t1, t1e, side="left"))
            kind = 1 if r.kind == "SH" else -1
            if b <= a: idx = max(0, min(a, n - 1))
            else:
                seg = H[a:b] if kind == 1 else Lo[a:b]
                idx = a + (int(np.argmax(seg)) if kind == 1 else int(np.argmin(seg)))
            raw.append(dict(idx=idx, conf=conf, kind=kind, price=float(r.price), src="4H"))
        out = []
        for x in raw:
            if x["conf"] < 0 or x["conf"] >= n: continue
            s0 = x["conf"] + 1
            if s0 >= n: mit = BIG
            else:
                seg = H[s0:] if x["kind"] == 1 else Lo[s0:]
                hit = np.flatnonzero(seg > x["price"]) if x["kind"] == 1 else np.flatnonzero(seg < x["price"])
                mit = int(s0 + hit[0]) if len(hit) else BIG
            out.append(dict(x, mit=mit))
        self.lv = out
        self.side_lv = {1: [x for x in out if x["kind"] == 1], -1: [x for x in out if x["kind"] == -1]}
        self.sw1 = collections.defaultdict(list)
        for x in out:
            if x["src"] == "1H": self.sw1[x["conf"]].append(x)

    def active(self, d, side):
        res = []
        for x in self.side_lv[side]:
            if x["conf"] > d or x["idx"] < d - LOOKBACK or x["mit"] <= d: continue
            res.append(x)
        return res

def select_targets(pool, d, side, entry, stop):
    risk = side * (entry - stop)
    act = pool.active(d, side)
    opp = [a for a in act if side * (a["price"] - entry) > 1e-12]
    base = dict(tp1=None, tp2=None, tp1_src=None, tp2_src=None, tp1_idx=None, tp2_idx=None,
                tp1_conf=None, tp2_conf=None, nearest_rr=None, tp2_rr=None, n_active=len(act))
    if not opp:
        return dict(base, status="bluesky")
    opp.sort(key=lambda a: side * (a["price"] - entry))
    near = opp[0]; rr = side * (near["price"] - entry) / risk
    b2 = dict(base, tp1=float(near["price"]), tp1_src=near["src"], tp1_idx=int(near["idx"]),
              tp1_conf=int(near["conf"]), nearest_rr=float(rr))
    if rr < MIN_RR - 1e-12:
        return dict(b2, status="blocked")
    further = [a for a in opp[1:] if side * (a["price"] - near["price"]) / risk >= TP2_GAP - 1e-12]
    tp2 = None
    if further:
        f4 = [a for a in further if a["src"] == "4H"]
        tp2 = f4[0] if f4 else further[0]
    if tp2 is not None:
        b2.update(tp2=float(tp2["price"]), tp2_src=tp2["src"], tp2_idx=int(tp2["idx"]),
                  tp2_conf=int(tp2["conf"]), tp2_rr=float(side * (tp2["price"] - entry) / risk))
    return dict(b2, status="ok")

def manage(A, pool, ei, side, entry, stop, end, mode, tg, tp_from, tick, base_rule=None, fix_oi_bug=False):
    O, H, Lo, C = A; s = side
    e = entry * s; st = stop * s; R = e - st
    fills = []; rem = 1.0; cur = st; stage = 0
    ok = tg is not None and tg["status"] == "ok"
    tp1 = tg["tp1"] * s if ok else None
    tp2 = tg["tp2"] * s if (ok and tg["tp2"] is not None) else None
    blue = tg is not None and tg["status"] == "bluesky"
    trail = blue and mode in ("tp100", "tp50")
    armed = False; why = None; xi = None
    for i in range(ei, end + 1):
        oi = O[i] * s if fix_oi_bug else (e if i == ei else O[i] * s)
        lo = Lo[i] if s > 0 else -H[i]; hi = H[i] if s > 0 else -Lo[i]
        if lo <= cur:
            px = min(oi, cur)
            w = "stop" if cur < e - 1e-12 else ("breakeven" if cur <= e + 1e-12 else "trail")
            fills.append((rem, px, i, False)); why = w if stage == 0 else "tp1_" + w; xi = i; rem = 0; break
        can_tp = i >= tp_from
        if mode == "fix3":
            if can_tp and hi >= e + 3 * R:
                fills.append((rem, e + 3 * R, i, True)); why = "target"; xi = i; rem = 0; break
        elif mode in ("tp100", "tp50"):
            if stage == 0 and tp1 is not None and can_tp and hi >= tp1:
                px = max(oi, tp1)
                if mode == "tp100":
                    fills.append((rem, px, i, True)); why = "tp1"; xi = i; rem = 0; break
                fills.append((0.5, px, i, True)); rem = 0.5; stage = 1
                cur = max(cur, e)
                if tp2 is None: trail = True
                if lo <= cur:
                    fills.append((rem, cur, i, False)); why = "tp1_breakeven"; xi = i; rem = 0; break
                if tp2 is not None and hi >= tp2:
                    fills.append((rem, max(oi, tp2), i, True)); why = "tp2"; xi = i; rem = 0; break
                continue
            if stage == 1 and tp2 is not None and hi >= tp2:
                fills.append((rem, max(oi, tp2), i, True)); why = "tp2"; xi = i; rem = 0; break
        elif mode == "base" and base_rule == "be2":
            just = False
            if not armed and hi >= e + 2 * R:
                armed = True; just = True; cur = max(cur, e)
            if just and C[i] * s <= e:
                fills.append((rem, e, i, False)); why = "breakeven"; xi = i; rem = 0; break
        if trail:
            for x in pool.sw1.get(i, []):
                if x["kind"] == -s and x["idx"] >= ei - 1:
                    cand = x["price"] * s - tick
                    if cand > cur and cand < C[i] * s: cur = cand
    if rem > 0:
        xi = end
        fills.append((rem, C[end] * s, end, False))
        why = "time"
        if stage == 1: why = "tp1_" + why
    return fills, why, xi

def pnl(fills, side, entry, risk, spec, engine, zero=False, entry_slip=False):
    s = side; tick = spec["tick"]; is_cx = spec["fee"] > 0
    ent = entry + (s * tick if (entry_slip and engine == 1 and not is_cx and not zero) else 0.0)
    gross = 0.0; cost = 0.0
    for frac, px_s, bar, maker in fills:
        px = px_s * s
        if zero: sl = 0.0
        elif engine == 1: sl = 0.0 if (is_cx or maker) else tick
        else: sl = tick
        pxe = px - s * sl
        gross += frac * s * (pxe - ent)
        if not zero:
            if engine == 1:
                if is_cx: cost += frac * (0.0002 * entry + (0.0002 if maker else 0.0004) * px)
                else: cost += frac * spec["comm"] / spec["mult"]
            else:
                cost += frac * spec["fee"] * (entry + px)
    if not zero and engine == 2:
        cost += spec["comm"] / spec["mult"]
    return (gross - cost) / risk

def e1_fill(A, su, expiry=EXPIRY, start_offset=0):
    O, H, Lo, C = A; n = len(O); j = su["mss_bar"]; s = su["side"]
    E = su["limit"]; SL = su["stop"]; org = su["origin"]
    p0 = j + 1 + start_offset
    if p0 >= n: return "no_next_bar", None, None, None, None
    # If start_offset > 0, check if origin/stop invalidated during skipped bars
    for k in range(j + 1, p0):
        if O[k] * s <= SL * s: return "cancelled", None, None, k, "gap_through_stop"
        if C[k] * s < org * s: return "cancelled", None, None, k, "close_beyond_origin"
    for i in range(p0, min(n, j + 1 + expiry)):
        oi = O[i] * s; lo = Lo[i] if s > 0 else -H[i]
        if oi <= SL * s: return "cancelled", None, None, i, "gap_through_stop"
        if lo <= E * s: return "filled", i, min(oi, E * s) * s, None, None
        if C[i] * s < org * s: return "cancelled", None, None, i, "close_beyond_origin"
    if j + expiry <= n - 1: return "expired", None, None, j + expiry, None
    return "open_pending", None, None, n - 1, None

def e1_exit(A, pool, su, fill, entry, spec, mode, tg, fix_oi_bug=False):
    O, H, Lo, C = A; n = len(O); s = su["side"]; SL = su["stop"]
    risk = s * (entry - SL)
    end = min(n - 1, fill + HOLD - 1)
    lo_f = Lo[fill] if s > 0 else -H[fill]
    if lo_f <= SL * s:
        fills = [(1.0, SL * s, fill, False)]; why = "stop"; xi = fill
    else:
        fills, why, xi = (
            manage(A, pool, fill + 1, s, entry, SL, end, mode if mode != "base" else "fix3", tg, fill + 1, spec["tick"], fix_oi_bug=fix_oi_bug)
            if fill + 1 <= end else ([(1.0, C[fill] * s, fill, False)], "data_end" if fill == n - 1 else "time", fill)
        )
    if fill + 1 > end and fill == n - 1: why = "data_end"
    if why in ("time", "tp1_time") and end == n - 1 and end < fill + HOLD - 1:
        why = why.replace("time", "data_end")
    return fills, why, xi, risk

def run_e1(df, setups, spec, sym, bias_arr, pool, mode, A=None, days=None,
           decide_at_place=False, ny_window=None, wait_bars=0, fix_oi_bug=False):
    """Exact v12 run_e1 with optional clean toggles for Step 1 experiments."""
    if A is None: A = tuple(df[k].to_numpy(float) for k in "ohlc")
    if days is None: days, _, _ = day_info(df)
    n = len(df)
    if ny_window is not None:
        loc_hr = df.t.dt.tz_convert(NY).dt.hour.to_numpy()
    cand = [x for x in setups if x["sr"] == "SR3" and x["valid"]]
    orders = []; trades = []; busy = -1
    for su in sorted(cand, key=lambda z: z["mss_bar"]):
        j = su["mss_bar"]; p0 = j + 1
        if p0 >= n or p0 <= busy: continue
        b = int(bias_arr[p0])
        if b != su["side"]: continue
        s = su["side"]

        # Optional: freeze target at MSS close (before placing order)
        tg_place = None
        if decide_at_place and mode != "fix3":
            tg_place = select_targets(pool, j, s, su["limit"], su["stop"])
            st_p = tg_place["status"]
            if st_p == "blocked" or (st_p == "bluesky" and mode.endswith("skipblue")):
                orders.append(dict(engine="E1", symbol=sym, mss_bar=j, side=s, status="skipped_" + st_p))
                continue

        # Optional: NY session filter at place time or fill time
        if ny_window is not None:
            h_lo, h_hi = ny_window
            if not (h_lo <= loc_hr[p0] < h_hi):
                continue

        stt, fill, entry, eb, cr = e1_fill(A, su, start_offset=wait_bars)
        od = dict(engine="E1", symbol=sym, mss_bar=j, side=s, status=stt, bias=b,
                  limit=su["limit"], stop=su["stop"], atr=su["atr"], risk_atr=su["risk_atr"])
        if stt != "filled":
            orders.append(od)
            if stt != "no_next_bar": busy = eb
            continue

        if ny_window is not None:
            h_lo, h_hi = ny_window
            if not (h_lo <= loc_hr[fill] < h_hi):
                od.update(status="skipped_session")
                orders.append(od); busy = fill
                continue

        tg = tg_place
        status = "na" if tg is None else tg["status"]
        if not decide_at_place and mode != "fix3":
            tg = select_targets(pool, fill - 1, s, entry, su["stop"])
            status = tg["status"]
            skip = status == "blocked" or (status == "bluesky" and mode.endswith("skipblue"))
            if skip:
                od.update(status="skipped_" + status, fill_bar=fill)
                orders.append(od); busy = fill
                continue

        mm = "fix3" if mode == "fix3" else ("tp100" if mode.startswith("tp100") else "tp50")
        fills, why, xi, risk = e1_exit(A, pool, su, fill, entry, spec, mm, tg, fix_oi_bug=fix_oi_bug)
        od.update(status="filled", fill_bar=fill); orders.append(od); busy = xi
        R = pnl(fills, s, entry, risk, spec, 1)
        Rz = pnl(fills, s, entry, risk, spec, 1, zero=True)
        t = dict(
            od, tp_mode=mode, entry=float(entry), stop=float(su["stop"]), risk=float(risk),
            why=why, exit_bar=int(xi), fill_bar=int(fill), bars_to_fill=int(fill - p0),
            R=float(R), R_zero=float(Rz), tgt_status=status,
            tp1=None if tg is None else tg["tp1"], tp2=None if tg is None else tg["tp2"],
            tp1_rr=None if tg is None else tg["nearest_rr"], tp2_rr=None if tg is None else tg["tp2_rr"],
            hold_bars=int(xi - fill + 1),
            date=str(days[fill]), year=int(days[fill].year),
            fill_time=str(df.t.iloc[fill]), entry_time=str(df.t.iloc[fill]), exit_time=str(df.t.iloc[xi]),
            setup="MSS_limit_long" if s > 0 else "MSS_limit_short",
        )
        trades.append(t)
    return orders, trades

def run_e2(df, RA, spec, sym, pool, mode, hold, A=None, last=None):
    if A is None: A = tuple(df[k].to_numpy(float) for k in "ohlc")
    if last is None: _, _, last = day_info(df)
    n = len(df)
    idx = {pd.Timestamp(t): i for i, t in enumerate(df.t)}
    out = []; skipped = []; busy = -1
    for x in sorted(RA, key=lambda z: z["entry_time"]):
        ei = idx.get(pd.Timestamp(x["entry_time"]))
        if ei is None: continue
        s = int(x["side"]); entry = float(x["entry"]); stop = float(x["stop"]); risk = s * (entry - stop)
        if risk <= 0: continue
        if hold == "h72":
            if ei <= busy: continue
            end = min(n - 1, ei + HOLD - 1); horizon_full = end == ei + HOLD - 1
        else:
            end = int(last[ei])
            if end < ei: continue
            horizon_full = True
        tg = None; status = "na"
        if mode.startswith("tp"):
            tg = select_targets(pool, ei - 1, s, entry, stop); status = tg["status"]
            if status == "blocked" or (status == "bluesky" and mode.endswith("skipblue")):
                skipped.append(dict(x, skip=status, ei=ei)); continue
        if mode == "base" and hold == "eod":
            t = dict(x)
            t.update(tp_mode="base", hold=hold, ei=ei, R=float(x["R"]), R_zero=float(x["R_zero"]),
                     tgt_status="na", engine="E2")
            out.append(t); continue
        mm = mode if mode in ("fix3", "base") else ("tp100" if mode.startswith("tp100") else "tp50")
        rule = "be2" if x["setup"] == "Bull-2" else "fixed"
        fills, why, xi = manage(A, pool, ei, s, entry, stop, end, mm, tg, ei, spec["tick"], base_rule=rule)
        if why.endswith("time") and end == n - 1 and not horizon_full: why = why.replace("time", "data_end")
        if why.endswith("time") and hold == "eod": why = why.replace("time", "eod")
        R = pnl(fills, s, entry, risk, spec, 2)
        Rz = pnl(fills, s, entry, risk, spec, 2, zero=True)
        if hold == "h72": busy = xi
        t = dict(x)
        t.update(tp_mode=mode, hold=hold, ei=ei, xi=int(xi), exit_bar=int(xi), why=why,
                 R=float(R), R_zero=float(Rz), exit=float(fills[-1][1] * s),
                 exit_time=str(df.t.iloc[xi]), tgt_status=status, engine="E2")
        out.append(t)
    return out, skipped
