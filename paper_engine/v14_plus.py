#!/usr/bin/env python3
"""Official Standalone Backtest & Verification Engine for v14-Plus (CME Micro Futures: MGC, SIL, MNQ).

Usage:
    python3 src/v14_plus.py                         # Run full 11-year backtest + 2x stress + $50k sim + Monte Carlo
    python3 src/v14_plus.py --causal-check          # Also run 0-mismatch truncation causal check across all datasets
    python3 src/v14_plus.py --e1-max-risk 4.0       # Compare against legacy 4.0 ATR E1 box width cap (default is 2.0)
    python3 src/v14_plus.py --hybrid-entry          # Test optional 50% market + 50% strict-penetration mid-limit on E2 direct
    python3 src/v14_plus.py --capital 50000 --risk 0.005
"""
import argparse
import json
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
import numpy as np
import pandas as pd

import v12_engine as V12

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
RES = ROOT / "results"
RES.mkdir(parents=True, exist_ok=True)
IS_END = 2022

# ---------------- Causal Macro Features ----------------

def build_daily_context(df, SM, step=60):
    """100% causal daily EMA20 (0.25 D1-ATR deadband) + 4H ZigZag alignment mapped to each 1H bar open."""
    gD = V12.resample_tf(df, step, "D")
    d_c = gD.c.to_numpy(float)
    d_h = gD.h.to_numpy(float)
    d_l = gD.l.to_numpy(float)
    ema20 = pd.Series(d_c).ewm(span=20, adjust=False, min_periods=20).mean().to_numpy()
    d_atr = V12.atr14(d_h, d_l, d_c, n=14)
    ctD = V12._ns(gD.close_t)
    t1 = V12._ns(df.t)
    jD = np.searchsorted(ctD, t1, side="right") - 1
    valid = jD >= 0
    jDc = np.clip(jD, 0, max(0, len(gD) - 1))

    h4 = V12.state_series_at(SM["h4m2"]["bars"], list(df.t))
    e20 = np.where(valid, ema20[jDc], np.nan)
    dc = np.where(valid, d_c[jDc], np.nan)
    da = np.where(valid, d_atr[jDc], np.nan)
    dist = np.where((da > 0) & (~np.isnan(e20)) & (~np.isnan(dc)), (dc - e20) / da, 0.0)
    emaH4_dead = np.where((dist >= 0.25) & (h4 == 1), 1, np.where((dist <= -0.25) & (h4 == -1), -1, 0))

    days, m_arr, last = V12.day_info(df)
    loc_hr = df.t.dt.tz_convert(V12.NY).dt.hour.to_numpy()
    return dict(emaH4_dead=emaH4_dead, days=days, m=m_arr, last=last, loc_hr=loc_hr)

# ---------------- Engine 1 (v14-Plus) ----------------

def select_targets_v14(pool, d, side, entry, stop):
    """TP1 >= 1.5R nearest unmitigated 1H/4H swing; TP2 >= TP1 + 1.0R nearest unmitigated 4H swing only."""
    risk = side * (entry - stop)
    act = pool.active(d, side)
    opp = [a for a in act if side * (a["price"] - entry) > 1e-12]
    base = dict(tp1=None, tp2=None, tp1_src=None, tp2_src=None, nearest_rr=None, tp2_rr=None)
    if not opp:
        return dict(base, status="bluesky")
    opp.sort(key=lambda a: side * (a["price"] - entry))
    near = opp[0]
    rr = side * (near["price"] - entry) / risk
    b2 = dict(base, tp1=float(near["price"]), tp1_src=near["src"], nearest_rr=float(rr))
    if rr < V12.MIN_RR - 1e-12:
        return dict(b2, status="blocked")
    further_4h = [a for a in opp[1:] if a["src"] == "4H" and side * (a["price"] - near["price"]) / risk >= 1.0 - 1e-12]
    if further_4h:
        tp2 = further_4h[0]
        b2.update(tp2=float(tp2["price"]), tp2_src="4H", tp2_rr=float(side * (tp2["price"] - entry) / risk))
    return dict(b2, status="ok")

def run_e1_plus(df, setups, spec, sym, bias_d1p, pool, ctx,
                expiry=24, e1_max_risk_atr=2.0, e1_exit_mode="tp100",
                slip_mult=1.0, entry_slip_ticks=0.0, A=None):
    if A is None: A = tuple(df[k].to_numpy(float) for k in "ohlc")
    n = len(df)
    loc_hr = ctx["loc_hr"]; days = ctx["days"]
    cand = [x for x in setups if x["sr"] == "SR3" and x["valid"] and x["risk_atr"] <= e1_max_risk_atr]
    trades = []; busy = -1
    tick = spec["tick"]; is_cx = spec["fee"] > 0

    for su in sorted(cand, key=lambda z: z["mss_bar"]):
        j = su["mss_bar"]; p0 = j + 1
        if p0 >= n or p0 <= busy: continue
        if int(bias_d1p[p0]) != su["side"]: continue
        s = su["side"]
        tg = select_targets_v14(pool, j, s, su["limit"], su["stop"])
        if tg["status"] in ("blocked", "bluesky"): continue
        if not (3 <= loc_hr[p0] < 16): continue
        stt, fill, entry, eb, _ = V12.e1_fill(A, su, expiry=expiry)
        if stt != "filled":
            if stt != "no_next_bar": busy = eb
            continue
        # Option A (live-executable): once placed during NY 03:00-16:00, any fill within 24h expiry counts.
        fills, why, xi, risk = V12.e1_exit(A, pool, su, fill, entry, spec, e1_exit_mode, tg, fix_oi_bug=True)
        busy = xi
        ent = entry + (s * tick * entry_slip_ticks if not is_cx else 0.0)
        gross = 0.0; cost = 0.0
        for frac, px_s, _, maker in fills:
            px = px_s * s
            sl = 0.0 if (is_cx or maker) else tick * slip_mult
            gross += frac * s * ((px - s * sl) - ent)
            if is_cx:
                cost += frac * (0.0002 * entry + (0.0002 if maker else 0.0004) * px)
            else:
                cost += frac * spec["comm"] / spec["mult"]
        R = (gross - cost) / risk
        Rz = V12.pnl(fills, s, entry, risk, spec, 1, zero=True)
        trades.append(dict(
            engine="E1", symbol=sym, side=int(s), entry=float(entry), stop=float(su["stop"]),
            risk=float(risk), risk_usd_1c=float(risk * spec["mult"]),
            tp1=tg["tp1"], tp2=None if e1_exit_mode == "tp100" else tg["tp2"],
            tp1_rr=tg["nearest_rr"], tp2_rr=None if e1_exit_mode == "tp100" else tg["tp2_rr"],
            R=float(R), R_raw=float(R), R_zero=float(Rz), weight=1.0, why=why,
            fill_bar=int(fill), exit_bar=int(xi),
            date=str(days[fill]), year=int(days[fill].year),
            entry_time=str(df.t.iloc[fill]), exit_time=str(df.t.iloc[xi]),
        ))
    return trades

# ---------------- Engine 2 (v14-Plus) ----------------

def run_e2_plus(df, RA, spec, sym, pool, ctx,
                slip_mult=1.0, hybrid_entry=False, limit_entry_slip_ticks=0.0, A=None):
    if A is None: A = tuple(df[k].to_numpy(float) for k in "ohlc")
    O, H, Lo, C = A
    atr1 = V12.atr14(H, Lo, C)
    idx = {pd.Timestamp(t): i for i, t in enumerate(df.t)}
    loc_hr = ctx["loc_hr"]; last = ctx["last"]; days = ctx["days"]; bias_arr = ctx["emaH4_dead"]
    tick = spec["tick"]

    out = []
    for x in sorted(RA, key=lambda z: z["entry_time"]):
        ei = idx.get(pd.Timestamp(x["entry_time"]))
        si = idx.get(pd.Timestamp(x["signal_time"]))
        if ei is None or si is None: continue
        if loc_hr[si] < 4: continue
        if int(bias_arr[ei]) != x["side"]: continue

        a = atr1[si]
        if np.isnan(a) or a <= 0: continue
        s = int(x["side"])
        stop = float(x["stop"])
        plan_px = float(C[si])
        plan_risk = s * (plan_px - stop)
        if plan_risk <= 0: continue
        if plan_risk < 0.75 * a:
            stop = plan_px - s * 0.75 * a
            plan_risk = s * (plan_px - stop)
        if plan_risk > 1.5 * a: continue

        end = int(last[ei])
        if end < ei: continue
        entry_raw = float(O[ei])
        if s * (entry_raw - stop) <= 0: continue

        entry = entry_raw + s * tick * slip_mult
        risk = s * (entry - stop)
        if risk <= 0: continue

        fills, why, xi = V12.manage(A, pool, ei, s, entry, stop, end, "base", None, ei, tick, base_rule="be2")
        if why == "time": why = "eod"
        gross = sum(fr * s * ((px_s * s - s * tick * slip_mult) - entry) for fr, px_s, _, _ in fills)
        cost = spec["comm"] / spec["mult"] + spec["fee"] * (entry + sum(fr * (px_s * s) for fr, px_s, _, _ in fills))
        R_m = (gross - cost) / risk

        fills_z, _, _ = V12.manage(A, pool, ei, s, entry_raw, stop, end, "base", None, ei, tick, base_rule="be2")
        Rz_m = V12.pnl(fills_z, s, entry_raw, s * (entry_raw - stop), spec, 2, zero=True)

        if hybrid_entry and x["kind"] == "direct":
            mid = (H[si] + Lo[si]) / 2.0
            stop_l = stop if s * (mid - stop) >= 0.5 * a else (mid - s * 0.5 * a)
            filled = None
            for k in range(ei, min(end + 1, ei + 3)):
                oi = O[k] * s; lo_k = Lo[k] if s > 0 else -H[k]
                if oi <= stop_l * s: break
                if oi <= mid * s or lo_k <= (mid * s - tick):
                    filled = (k, min(oi, mid * s) * s); break
            R_l = 0.0; Rz_l = 0.0
            if filled is not None:
                fk, fent = filled; frisk = s * (fent - stop_l)
                if frisk > 0:
                    lo_f = Lo[fk] if s > 0 else -H[fk]
                    if lo_f <= stop_l * s:
                        fl = [(1.0, stop_l * s, fk, False)]
                    elif fk + 1 <= end:
                        fl, _, _ = V12.manage(A, pool, fk + 1, s, fent, stop_l, end, "base", None, fk + 1, tick, base_rule="be2", fix_oi_bug=True)
                    else:
                        fl = [(1.0, C[fk] * s, fk, False)]
                    ent_l = fent + s * tick * limit_entry_slip_ticks
                    gl = sum(fr * s * ((px_s * s - s * tick * slip_mult) - ent_l) for fr, px_s, _, _ in fl)
                    cl = spec["comm"] / spec["mult"] + spec["fee"] * (fent + sum(fr * (px_s * s) for fr, px_s, _, _ in fl))
                    R_l = (gl - cl) / frisk
                    Rz_l = sum(fr * s * (px_s * s - fent) for fr, px_s, _, _ in fl) / frisk
            R_fin = 0.5 * R_m + (0.5 * R_l if filled is not None else 0.0)
            Rz_fin = 0.5 * Rz_m + (0.5 * Rz_l if filled is not None else 0.0)
        else:
            R_fin = R_m; Rz_fin = Rz_m

        out.append(dict(
            engine="E2", symbol=sym, side=int(s), kind=x["kind"],
            entry=float(entry), stop=float(stop), risk=float(risk),
            risk_usd_1c=float(risk * spec["mult"]),
            R=float(R_fin), R_raw=float(R_fin), R_zero=float(Rz_fin), weight=1.0, why=why,
            date=str(days[ei]), year=int(days[ei].year),
            entry_time=str(df.t.iloc[ei]), exit_time=str(df.t.iloc[xi]),
        ))
    return out

# ---------------- Analytics & Causal Check ----------------

def simulate_account(trades, init_cap=50000.0, risk_pct=0.005, max_overshoot=1.25):
    tr = sorted(trades, key=lambda x: (x["entry_time"], x["symbol"]))
    eq = init_cap; peak = init_cap; mdd_pct = 0.0
    taken = 0; skipped = 0; skip_sym = {}
    for t in tr:
        target = eq * risk_pct * t.get("weight", 1.0)
        u1 = t["risk_usd_1c"]
        if u1 <= 0: continue
        if u1 <= target: qty = int(target // u1)
        elif u1 <= target * max_overshoot: qty = 1
        else:
            skipped += 1; skip_sym[t["symbol"]] = skip_sym.get(t["symbol"], 0) + 1; continue
        eq += qty * u1 * t.get("R_raw", t["R"])
        taken += 1
        if eq > peak: peak = eq
        dd = (peak - eq) / peak * 100.0 if peak > 0 else 0.0
        if dd > mdd_pct: mdd_pct = dd
    cagr = ((eq / init_cap) ** (1.0 / 10.85) - 1.0) * 100.0 if eq > 0 else -100.0
    return dict(init_cap=init_cap, risk_pct=risk_pct, final_eq=round(eq, 0),
                cagr_pct=round(cagr, 2), mdd_pct=round(mdd_pct, 2),
                taken=taken, skipped=skipped, skip_sym=skip_sym)

def monte_carlo(trades, n_sim=10000, seed=42):
    rng = np.random.default_rng(seed)
    R = np.array([t["R"] for t in sorted(trades, key=lambda x: x["entry_time"])], float)
    n = len(R)
    mdds = np.empty(n_sim)
    for k in range(n_sim):
        cum = np.concatenate([[0.0], np.cumsum(rng.permutation(R))])
        mdds[k] = float((np.maximum.accumulate(cum) - cum).max())
    idx = rng.integers(0, n, size=(n_sim, n))
    p_val = float((R[idx].mean(axis=1) <= 0).mean())
    dfm = pd.DataFrame([(pd.Timestamp(t["entry_time"]).strftime("%Y-%m"), t["R"]) for t in trades], columns=["m", "R"])
    all_m = pd.date_range("2016-01-01", "2026-11-01", freq="MS").strftime("%Y-%m")
    ms = dfm.groupby("m")["R"].sum().reindex(all_m, fill_value=0.0)
    r24 = ms.rolling(24).sum().dropna(); r36 = ms.rolling(36).sum().dropna()
    return dict(
        p_val=round(p_val, 5),
        mdd_p50=round(float(np.percentile(mdds, 50)), 2),
        mdd_p95=round(float(np.percentile(mdds, 95)), 2),
        mdd_p99=round(float(np.percentile(mdds, 99)), 2),
        safe_r_pct=round(20.0 / float(np.percentile(mdds, 99)), 2),
        roll24_pos=round(float((r24 > 0).mean() * 100.0), 1),
        roll36_pos=round(float((r36 > 0).mean() * 100.0), 1),
    )

def _sym_worker(args):
    ds, sym, step, spec, df, e1_max_risk, e1_exit_mode, hybrid = args
    S1, _ = V12.build_1h(step, df); SM = V12.build_macro(step, df)
    pool = V12.Pool(step, df, S1=S1, SM=SM)
    _, setups = V12.build_setups(df, sym, S1)
    bb = V12.bias_by_bar(step, df, SM=SM)
    ctx = build_daily_context(df, SM, step)
    RA = V12.range_base(ds, step, sym, df, spec, SM=SM)
    A = tuple(df[k].to_numpy(float) for k in "ohlc")

    e1 = run_e1_plus(df, setups, spec, sym, bb["d1primary"], pool, ctx, expiry=24, e1_max_risk_atr=e1_max_risk, e1_exit_mode=e1_exit_mode, A=A)
    e2 = run_e2_plus(df, RA, spec, sym, pool, ctx, hybrid_entry=hybrid, A=A)
    e1_s2 = run_e1_plus(df, setups, spec, sym, bb["d1primary"], pool, ctx, expiry=24, e1_max_risk_atr=e1_max_risk, e1_exit_mode=e1_exit_mode, slip_mult=2.0, entry_slip_ticks=1.0, A=A)
    e2_s2 = run_e2_plus(df, RA, spec, sym, pool, ctx, slip_mult=2.0, hybrid_entry=hybrid, limit_entry_slip_ticks=1.0, A=A)
    return dict(ds=ds, sym=sym, e1=e1, e2=e2, e1_s2=e1_s2, e2_s2=e2_s2)

def _causal_worker(args):
    ds, sym, step, spec, df, e1_max_risk, e1_exit_mode, hybrid = args
    rng = np.random.default_rng(1499)
    res = dict(e1=dict(checked=0, mismatch=0), e2=dict(checked=0, mismatch=0))

    def run_on(dframe):
        S1, _ = V12.build_1h(step, dframe); SM = V12.build_macro(step, dframe)
        pool = V12.Pool(step, dframe, S1=S1, SM=SM)
        _, setups = V12.build_setups(dframe, sym, S1)
        bb = V12.bias_by_bar(step, dframe, SM=SM)
        ctx = build_daily_context(dframe, SM, step)
        RA = V12.range_base(ds, step, sym, dframe, spec, SM=SM)
        A = tuple(dframe[k].to_numpy(float) for k in "ohlc")
        return dict(
            e1=run_e1_plus(dframe, setups, spec, sym, bb["d1primary"], pool, ctx, expiry=24, e1_max_risk_atr=e1_max_risk, e1_exit_mode=e1_exit_mode, A=A),
            e2=run_e2_plus(dframe, RA, spec, sym, pool, ctx, hybrid_entry=hybrid, A=A),
        )

    full = run_on(df)
    _, _, lastF = V12.day_info(df)
    idxF = {pd.Timestamp(t): i for i, t in enumerate(df.t)}
    t0, t1 = df.t.iloc[0], df.t.iloc[-1]
    def kf(t): return (t["entry_time"], int(t["side"]), round(float(t["entry"]), 6), round(float(t["R"]), 5), t["why"])

    for _ in range(4):
        cut = pd.Timestamp(t0 + (t1 - t0) * rng.uniform(0.15, 0.95)).tz_convert("UTC")
        sub = df[df.t <= cut].reset_index(drop=True)
        kend = len(sub) - 1
        idxS = {pd.Timestamp(t): i for i, t in enumerate(sub.t)}
        prem = kend < len(df) - 1 and lastF[kend] > kend
        part = run_on(sub)
        for k in ("e1", "e2"):
            def done(x, is_sub=False):
                if "data_end" in x["why"]: return False
                xb = idxS.get(pd.Timestamp(x["exit_time"])) if is_sub else idxF.get(pd.Timestamp(x["exit_time"]))
                if xb is None or xb > kend: return False
                if k == "e2" and prem and x["why"].endswith("eod") and xb == kend: return False
                return True
            ft = {kf(x) for x in full[k] if done(x, False)}
            pt = {kf(x) for x in part[k] if done(x, True)}
            res[k]["checked"] += len(ft)
            res[k]["mismatch"] += len(ft ^ pt)
    return ds, sym, res

def fmt(lbl, tr):
    a = V12.stats(tr); i = V12.stats([x for x in tr if x["year"] <= IS_END]); o = V12.stats([x for x in tr if x["year"] > IS_END])
    cal = a["total_R"] / a["mdd_R"] if a["mdd_R"] else 0.0
    print(f"{lbl:<34} | N={a['trades']:>3} R={a['total_R']:>+7.2f} ex5={a['ex_top5_R']:>+6.2f} ex10={a['ex_top10_R']:>+6.2f} "
          f"MDD={a['mdd_R']:>4.1f} Cal={cal:>4.2f} PY={a['pos_years']:>2}/{a['n_years']} | IS={i['total_R']:>+6.2f} | OOS={o['total_R']:>+6.2f}(MDD={o['mdd_R']:.1f})")
    return a, i, o

def main():
    ap = argparse.ArgumentParser(description="v14-Plus Micro Futures Backtest Engine")
    ap.add_argument("--causal-check", action="store_true", help="Run random truncation 0-mismatch causal verification")
    ap.add_argument("--e1-max-risk", type=float, default=2.0, help="E1 max consolidation risk in ATR (default 2.0; legacy 4.0)")
    ap.add_argument("--e1-exit-mode", type=str, default="tp100", choices=["tp100", "tp50"], help="E1 exit mode (default tp100 single-contract full exit at TP1)")
    ap.add_argument("--hybrid-entry", action="store_true", help="Use 50% market + 50% strict-penetration midpoint limit on E2 direct")
    ap.add_argument("--capital", type=float, default=50000.0, help="Starting capital USD for integer-contract simulation")
    ap.add_argument("--risk", type=float, default=0.005, help="Per-trade risk fraction of equity (default 0.005 = 0.5%)")
    args = ap.parse_args()

    D = V12.load_all()
    jobs = [(ds, sym, step, spec, df, args.e1_max_risk, args.e1_exit_mode, args.hybrid_entry) for (ds, sym), (step, spec, df) in D.items()]
    with ProcessPoolExecutor(max_workers=min(5, len(jobs))) as ex:
        outs = list(ex.map(_sym_worker, jobs))

    hd = [o for o in outs if o["ds"] == "histdata_1h"]
    bn = [o for o in outs if o["ds"] == "binance_1h"]
    e1 = [x for o in hd for x in o["e1"]]; e2 = [x for o in hd for x in o["e2"]]
    both = e1 + e2
    both_s2 = [x for o in hd for x in o["e1_s2"]] + [x for o in hd for x in o["e2_s2"]]

    print(f"\n=== v14-Plus Micro Futures (Option A, e1_exit={args.e1_exit_mode}, e1_max_risk={args.e1_max_risk}, hybrid={args.hybrid_entry}) ===")
    fmt(f"Engine 1 (1H MSS {args.e1_exit_mode})", e1)
    fmt("Engine 2 (Asian Break NY04+)", e2)
    st_all, st_is, st_oos = fmt("Combined Portfolio [indep]", both)
    fmt("Combined 2x Slippage Stress", both_s2)
    for sym in ("Gold", "Silver", "Nasdaq"):
        fmt(f"  Symbol: {sym}", [x for x in both if x["symbol"] == sym])
    if bn:
        fmt("Cross-Exchange: Binance 2026", [x for o in bn for x in o["e1"]] + [x for o in bn for x in o["e2"]])

    acc = simulate_account(both, args.capital, args.risk)
    mc = monte_carlo(both)
    print(f"\nAccount Simulation (${args.capital:,.0f} @ {args.risk*100:.2f}% risk): Final=${acc['final_eq']:,.0f} | CAGR=+{acc['cagr_pct']:.2f}% | MDD=-{acc['mdd_pct']:.2f}% | Taken={acc['taken']} Skipped={acc['skipped']} {acc['skip_sym']}")
    print(f"Monte Carlo (10k): p={mc['p_val']:.4f} | MDD p50={mc['mdd_p50']}R p95={mc['mdd_p95']}R p99={mc['mdd_p99']}R (safe<=20%DD: {mc['safe_r_pct']}%) | Roll24m+={mc['roll24_pos']}% Roll36m+={mc['roll36_pos']}%")

    cc_tot = None
    if args.causal_check:
        with ProcessPoolExecutor(max_workers=min(5, len(jobs))) as ex:
            ccs = list(ex.map(_causal_worker, jobs))
        cc_tot = {"e1": [0, 0], "e2": [0, 0]}
        for _, _, r in ccs:
            for k in ("e1", "e2"):
                cc_tot[k][0] += r[k]["checked"]; cc_tot[k][1] += r[k]["mismatch"]
        print("Causal Check (all datasets):", {k: f"{v[0]} checked / {v[1]} mismatch" for k, v in cc_tot.items()})

    if args.e1_max_risk == 2.0 and args.e1_exit_mode == "tp100" and not args.hybrid_entry:
        pd.DataFrame(both).to_csv(RES / "v14_plus_trades.csv", index=False)
        (RES / "v14_plus_summary.json").write_text(json.dumps(
            dict(all=st_all, is_16_22=st_is, oos_23_26=st_oos, account_50k_05pct=acc, monte_carlo=mc, causal=cc_tot),
            indent=2, ensure_ascii=False,
        ))
        print(f"Saved results/v14_plus_trades.csv & results/v14_plus_summary.json")

if __name__ == "__main__":
    main()
