#!/usr/bin/env python3
"""Official Live Paper Trading Engine for v14-Plus (Hyperliquid xyz:GOLD / xyz:SILVER / xyz:XYZ100).

Runs the exact causal v14-Plus dual-engine strategy (E1 1H MSS + 2.0 ATR box cap + 4H TP2;
E2 1H Asian Range Breakout NY04+ + D1 EMA20 deadband + 4H alignment) over live 1H candles,
producing:
  1. Official Live Paper Account (compounding from --start-date, default $10,000 @ 2.0% risk)
  2. Real-time Market Radar (prices, macro biases, Asian range, trading windows, liquidity levels)
  3. Active Open Positions (with live mark-to-market unrealized PnL & current stop / TP status)
  4. Active Pending E1 Limit Orders (exact entry, stop, TP1, TP2, expiry countdown)
  5. 30-Day Shadow Validation Replay (real recent Hyperliquid candles for Day-1 verification)
  6. Optional HTTP POST sync straight to the Management Room website (/api/actions/syncpaper)

Usage:
  python3 src/paper_trader.py
  python3 src/paper_trader.py --capital 10000 --risk 0.02 --start-date 2026-12-27
  python3 src/paper_trader.py --sync-url https://management-room.maxchen345.workers.dev --api-key <KEY>
"""
import argparse
import datetime as dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import v12_engine as V12
import v14_plus as V14

NY = ZoneInfo("America/New_York")
TPE = ZoneInfo("Asia/Taipei")

# Hyperliquid HIP-3 (xyz DEX) real-time 1H feeds + CME Micro Futures fixed commission model
HL_SPECS = {
    "Gold": dict(
        symbol="Gold",
        zh_name="黃金",
        exchange="CME微期貨費率 / HL報價",
        ticker="xyz:GOLD",
        sz_decimals=4,
        price_decimals=1,
        tick=0.10,
        cme_comm=1.50,
        cme_mult=10.0,
        mult=1.0,
        comm=0.0,
        fee=0.0,
        max_leverage=10.0,
    ),
    "Silver": dict(
        symbol="Silver",
        zh_name="白銀",
        exchange="CME微期貨費率 / HL報價",
        ticker="xyz:SILVER",
        sz_decimals=2,
        price_decimals=3,
        tick=0.005,
        cme_comm=1.50,
        cme_mult=1000.0,
        mult=1.0,
        comm=0.0,
        fee=0.0,
        max_leverage=10.0,
    ),
    "Nasdaq": dict(
        symbol="Nasdaq",
        zh_name="納斯達克 100",
        exchange="CME微期貨費率 / HL報價",
        ticker="xyz:XYZ100",
        sz_decimals=4,
        price_decimals=1,
        tick=0.25,
        cme_comm=1.20,
        cme_mult=2.0,
        mult=1.0,
        comm=0.0,
        fee=0.0,
        max_leverage=10.0,
    ),
}


def http_json(url, payload=None, headers=None, timeout=25):
    hdrs = {"User-Agent": "v14-paper-trader/1.0"}
    if headers:
        hdrs.update(headers)
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_hyperliquid_1h(ticker: str, days: int = 365):
    """Fetch closed 1H candles (CME active hours only) + latest live mark price via paginated Hyperliquid API."""
    now_utc = dt.datetime.now(dt.timezone.utc)
    now_ms = int(now_utc.timestamp() * 1000)
    cur_hour_start_ms = int(now_utc.replace(minute=0, second=0, microsecond=0).timestamp() * 1000)
    start_ms = now_ms - days * 86400 * 1000

    # Paginate in 180-day chunks (< 4,500 bars each, safely below Hyperliquid's 5,000-candle cap)
    chunk_ms = 180 * 86400 * 1000
    raw = []
    cursor = start_ms
    while cursor < now_ms:
        chunk_end = min(now_ms, cursor + chunk_ms)
        part = http_json(
            "https://api.hyperliquid.xyz/info",
            {
                "type": "candleSnapshot",
                "req": {
                    "coin": ticker,
                    "interval": "1h",
                    "startTime": cursor,
                    "endTime": chunk_end,
                },
            },
        )
        if part:
            raw.extend(part)
        cursor = chunk_end + 1

    if not raw:
        raise RuntimeError(f"Hyperliquid returned empty candleSnapshot for {ticker}")

    raw.sort(key=lambda c: int(c["t"]))
    mark_price = float(raw[-1]["c"])
    mark_time_ms = int(raw[-1]["T"])
    rows = []

    for c in raw:
        t_open = int(c["t"])
        # Strictly exclude the currently-forming open 1H bar to guarantee 0 lookahead / repainting
        if t_open >= cur_hour_start_ms:
            mark_price = float(c["c"])
            continue
        ts = pd.Timestamp(t_open, unit="ms", tz="UTC")
        # Exclude weekend, daily 17:00 NY halt, CME full-day holidays, and zero-range/zero-volume dead bars
        if not is_cme_active_hour(ts):
            continue
        hi_v = float(c["h"])
        lo_v = float(c["l"])
        vol_v = float(c.get("v", 0.0))
        if hi_v <= lo_v and vol_v <= 0.0:
            continue
        rows.append(
            dict(
                t=ts,
                o=float(c["o"]),
                h=hi_v,
                l=lo_v,
                c=float(c["c"]),
                v=vol_v,
            )
        )

    df = pd.DataFrame(rows).drop_duplicates(subset=["t"]).sort_values("t").reset_index(drop=True)
    return df, mark_price, dt.datetime.fromtimestamp(mark_time_ms / 1000, tz=dt.timezone.utc)


def good_friday(year: int) -> dt.date:
    """Anonymous Gregorian Easter algorithm minus 2 days."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return dt.date(year, month, day) - dt.timedelta(days=2)


def cme_full_holidays(year: int) -> set:
    """CME Globex Metals & Equity Index full-day closures (New Year's Day, Good Friday, Christmas Day)."""
    return {
        dt.date(year, 1, 1),
        good_friday(year),
        dt.date(year, 12, 25),
    }


def cme_trade_date(ts_utc: pd.Timestamp) -> dt.date:
    """CME trading day starts at 18:00 NY the previous evening."""
    loc = ts_utc.tz_convert(NY)
    return (loc + pd.Timedelta(hours=6)).date()


def is_cme_trading_day(ny_day: dt.date) -> bool:
    """CME/TradFi sessions run Mon-Fri excluding full-day CME holidays."""
    return ny_day.weekday() < 5 and (ny_day not in cme_full_holidays(ny_day.year))


def is_cme_active_hour(ts_utc: pd.Timestamp) -> bool:
    """True when underlying CME Globex session is open (Sun 18:00 NY -> Fri 17:00 NY, excl. daily 17:00 break & holidays)."""
    loc = ts_utc.tz_convert(NY)
    wd = loc.weekday()  # Mon=0 .. Sat=5, Sun=6
    hr = loc.hour
    if wd == 5:  # Saturday
        return False
    if wd == 6 and hr < 18:  # Sunday before 18:00 NY open
        return False
    if hr == 17:  # Daily CME 17:00-18:00 NY maintenance halt (and Friday close)
        return False
    if wd == 4 and hr >= 17:  # Friday after 17:00 NY close
        return False
    tday = cme_trade_date(ts_utc)
    if tday in cme_full_holidays(tday.year):
        return False
    return True


def round_down(val: float, decimals: int) -> float:
    factor = 10 ** decimals
    return math.floor(val * factor) / factor


def calc_position_size(equity: float, risk_pct: float, entry: float, stop: float, spec: dict):
    """Fractional position sizing matching Hyperliquid szDecimals with safety leverage cap."""
    risk_per_unit = abs(entry - stop)
    if risk_per_unit <= 0 or equity <= 0:
        return 0.0, 0.0, 0.0
    risk_budget = equity * risk_pct
    raw_units = risk_budget / risk_per_unit
    max_units = (equity * spec.get("max_leverage", 10.0)) / max(entry, 1e-9)
    units = round_down(min(raw_units, max_units), spec["sz_decimals"])
    notional = units * entry
    actual_risk_usd = units * risk_per_unit
    return units, notional, actual_risk_usd


def manage_with_live_state(A, pool, ei, side, entry, stop, end, mode, tg, tp_from, tick,
                           base_rule=None, fix_oi_bug=True, reached_data_end_open=False):
    """Identical to V12.manage, plus exposes live open-position state when still active at last bar."""
    O, H, Lo, C = A
    s = side
    e = entry * s
    st = stop * s
    R = e - st
    fills = []
    rem = 1.0
    cur = st
    stage = 0
    ok = tg is not None and tg["status"] == "ok"
    tp1 = tg["tp1"] * s if ok else None
    tp2 = tg["tp2"] * s if (ok and tg["tp2"] is not None) else None
    blue = tg is not None and tg["status"] == "bluesky"
    trail = blue and mode in ("tp100", "tp50")
    armed = False
    why = None
    xi = None

    for i in range(ei, end + 1):
        oi = O[i] * s if fix_oi_bug else (e if i == ei else O[i] * s)
        lo = Lo[i] if s > 0 else -H[i]
        hi = H[i] if s > 0 else -Lo[i]
        if lo <= cur:
            px = min(oi, cur)
            w = "stop" if cur < e - 1e-12 else ("breakeven" if cur <= e + 1e-12 else "trail")
            fills.append((rem, px, i, False))
            why = w if stage == 0 else "tp1_" + w
            xi = i
            rem = 0.0
            break
        can_tp = i >= tp_from
        if mode in ("tp100", "tp50"):
            if stage == 0 and tp1 is not None and can_tp and hi >= tp1:
                px = max(oi, tp1)
                if mode == "tp100":
                    fills.append((rem, px, i, True))
                    why = "tp1"
                    xi = i
                    rem = 0.0
                    break
                fills.append((0.5, px, i, True))
                rem = 0.5
                stage = 1
                cur = max(cur, e)
                if tp2 is None:
                    trail = True
                if lo <= cur:
                    fills.append((rem, cur, i, False))
                    why = "tp1_breakeven"
                    xi = i
                    rem = 0.0
                    break
                if tp2 is not None and hi >= tp2:
                    fills.append((rem, max(oi, tp2), i, True))
                    why = "tp2"
                    xi = i
                    rem = 0.0
                    break
                continue
            if stage == 1 and tp2 is not None and hi >= tp2:
                fills.append((rem, max(oi, tp2), i, True))
                why = "tp2"
                xi = i
                rem = 0.0
                break
        elif mode == "base" and base_rule == "be2":
            just = False
            if not armed and hi >= e + 2 * R:
                armed = True
                just = True
                cur = max(cur, e)
            if just and C[i] * s <= e:
                fills.append((rem, e, i, False))
                why = "breakeven"
                xi = i
                rem = 0.0
                break
        if trail:
            for x in pool.sw1.get(i, []):
                if x["kind"] == -s and x["idx"] >= ei - 1:
                    cand = x["price"] * s - tick
                    if cand > cur and cand < C[i] * s:
                        cur = cand

    is_open = False
    if rem > 0:
        xi = end
        if reached_data_end_open:
            is_open = True
            why = "open_tp1" if stage == 1 else "open"
        else:
            fills.append((rem, C[end] * s, end, False))
            why = "tp1_time" if stage == 1 else "time"

    return dict(
        fills=fills,
        why=why,
        xi=xi,
        is_open=is_open,
        rem=rem,
        stage=stage,
        cur_stop=float(cur * s),
        be_armed=bool(armed or stage == 1),
        trailing=bool(trail),
    )


def calc_perp_r(fills, side, entry, risk, spec, entry_is_maker):
    """Compute realistic CME Micro Futures fixed-commission R + 1-tick exit slippage (identical to v14_plus.py)."""
    s = side
    tick = spec["tick"]
    gross = 0.0
    cost = 0.0
    comm_per_unit = spec["cme_comm"] / spec["cme_mult"]
    for frac, px_s, _, is_maker in fills:
        px = px_s * s
        slip = 0.0 if (entry_is_maker and is_maker) else tick
        exit_px = px - s * slip
        gross += frac * s * (exit_px - entry)
        cost += frac * comm_per_unit
    return float((gross - cost) / risk), float(cost / risk)


def build_trade_chart(df, A, spec, *, start_i, end_i, box=None, signal=None, mss_level=None,
                      entry=None, stop_price=None, current_stop=None, tp1=None, exit_info=None, caption=""):
    """Build compact 1H OHLC + trade-annotation payload for interactive frontend K-line rendering."""
    O, H, Lo, C = A
    n = len(df)
    dec = spec["price_decimals"]
    i0 = max(0, int(start_i))
    i1 = min(n - 1, int(end_i))
    if i1 < i0:
        i0, i1 = max(0, i1), min(n - 1, i0)
    # Keep chart window compact (max ~90 bars even for 72h holds)
    if i1 - i0 > 90:
        i0 = i1 - 90
    bars = [
        [
            df.t.iloc[k].isoformat(),
            round(float(O[k]), dec),
            round(float(H[k]), dec),
            round(float(Lo[k]), dec),
            round(float(C[k]), dec),
        ]
        for k in range(i0, i1 + 1)
    ]
    return dict(
        price_decimals=dec,
        bars=bars,
        box=box,
        signal=signal,
        mss_level=round(float(mss_level), dec) if mss_level is not None else None,
        entry=entry,
        stop_price=round(float(stop_price), dec) if stop_price is not None else None,
        current_stop=round(float(current_stop), dec) if current_stop is not None else None,
        tp1=round(float(tp1), dec) if tp1 is not None else None,
        exit=exit_info,
        caption=caption,
    )


def evaluate_symbol_live(df: pd.DataFrame, mark_price: float, spec: dict, e1_max_risk: float = 2.0, e1_exit_mode: str = "tp100"):
    """Run causal v14-Plus E1 & E2 on one symbol; return closed trades, open positions, pending orders, radar."""
    sym = spec["symbol"]
    step = 60
    S1, _ = V12.build_1h(step, df)
    SM = V12.build_macro(step, df)
    pool = V12.Pool(step, df, S1=S1, SM=SM)
    _, setups = V12.build_setups(df, sym, S1)
    bb = V12.bias_by_bar(step, df, SM=SM)
    ctx = V14.build_daily_context(df, SM, step)
    RA = V12.range_base("hyperliquid_1h", step, sym, df, spec, SM=SM)
    A = tuple(df[k].to_numpy(float) for k in "ohlc")
    O, H, Lo, C = A
    n = len(df)
    last_bar = n - 1
    chart_cutoff_ts = df.t.iloc[last_bar] - pd.Timedelta(days=45)
    loc_hr = ctx["loc_hr"]
    days = ctx["days"]
    m_arr = ctx["m"]
    last_eod = ctx["last"]
    bias_d1p = bb["d1primary"]
    bias_e2 = ctx["emaH4_dead"]
    atr1 = V12.atr14(H, Lo, C)
    tick = spec["tick"]
    dec = spec["price_decimals"]

    def make_e1_box(su):
        z0 = max(0, int(su["z0"]))
        z1 = min(last_bar, int(su["z1"]))
        return dict(
            kind="sr3_box",
            label="突破前盤整箱體",
            start_time=df.t.iloc[z0].isoformat(),
            end_time=df.t.iloc[z1].isoformat(),
            high=round(float(su["zone_hi"]), dec),
            low=round(float(su["zone_lo"]), dec),
        )

    def make_e2_box(ei_idx, x_rec):
        day_d = days[ei_idx]
        asia_idx = [k for k in range(max(0, ei_idx - 24), ei_idx + 1) if days[k] == day_d and m_arr[k] < V12.ASIA_END]
        a0 = asia_idx[0] if asia_idx else max(0, ei_idx - 8)
        a1 = asia_idx[-1] if asia_idx else max(0, ei_idx - 1)
        return a0, dict(
            kind="asian_range",
            label="亞洲盤區間（美東 18:00–02:00）",
            start_time=df.t.iloc[a0].isoformat(),
            end_time=df.t.iloc[a1].isoformat(),
            high=round(float(x_rec["AH"]), dec),
            low=round(float(x_rec["AL"]), dec),
        )

    closed_trades = []
    open_positions = []
    pending_orders = []

    # -------- ENGINE 1 LIVE (1H MSS + SR-3 Limit, max box 2.0 ATR, Option 1 4H TP2) --------
    cand = [x for x in setups if x["sr"] == "SR3" and x["valid"] and x["risk_atr"] <= e1_max_risk]
    busy = -1
    for su in sorted(cand, key=lambda z: z["mss_bar"]):
        j = su["mss_bar"]
        p0 = j + 1
        if p0 > n or p0 <= busy:
            continue
        # For a setup that just confirmed on the latest closed bar (p0 == n), check pending immediately!
        ref_bar = min(p0, last_bar)
        if int(bias_d1p[ref_bar]) != su["side"]:
            continue
        s = int(su["side"])
        tg = V14.select_targets_v14(pool, j, s, su["limit"], su["stop"])
        if tg["status"] in ("blocked", "bluesky"):
            continue

        # Check CME trading hours (avoid weekend phantom setups)
        place_ts = df.t.iloc[j] + pd.Timedelta(hours=1)
        place_ny = place_ts.tz_convert(NY)
        if not is_cme_active_hour(place_ts) or not (3 <= place_ny.hour < 16):
            continue

        # Case A: Brand-new setup on the very latest closed bar -> active pending limit order!
        tp2_val = None if e1_exit_mode == "tp100" else (round(float(tg["tp2"]), spec["price_decimals"]) if tg["tp2"] else None)
        tp2_rr_val = None if e1_exit_mode == "tp100" else (round(float(tg["tp2_rr"]), 2) if tg["tp2_rr"] else None)
        dir_zh = "做多" if s > 0 else "做空"
        if p0 == n:
            chart_obj = build_trade_chart(
                df, A, spec,
                start_i=min(int(su["z0"]), j) - 8,
                end_i=last_bar,
                box=make_e1_box(su),
                signal=dict(time=df.t.iloc[j].isoformat(), price=round(float(C[j]), dec), label="結構突破訊號 K"),
                mss_level=su["level"],
                entry=dict(time=place_ts.isoformat(), price=round(float(su["limit"]), dec), is_pending=True),
                stop_price=su["stop"],
                current_stop=su["stop"],
                tp1=tg["tp1"],
                caption=f"第一套 1 小時結構突破待成交掛單（{spec['zh_name']}{dir_zh}）：於盤整箱體邊緣掛限價 {round(float(su['limit']), dec)}，停損 {round(float(su['stop']), dec)}，第一目標全平 {round(float(tg['tp1']), dec) if tg['tp1'] else '—'}（24 小時內有效）。",
            )
            pending_orders.append(
                dict(
                    id=f"E1-{sym}-{df.t.iloc[j].strftime('%Y%m%d%H')}",
                    engine="E1",
                    symbol=sym,
                    zh_name=spec["zh_name"],
                    ticker=spec["ticker"],
                    side=s,
                    side_label=dir_zh,
                    limit_price=round(float(su["limit"]), spec["price_decimals"]),
                    stop_price=round(float(su["stop"]), spec["price_decimals"]),
                    tp1=round(float(tg["tp1"]), spec["price_decimals"]) if tg["tp1"] else None,
                    tp2=tp2_val,
                    tp1_rr=round(float(tg["nearest_rr"]), 2) if tg["nearest_rr"] else None,
                    tp2_rr=tp2_rr_val,
                    exit_mode=e1_exit_mode,
                    risk_atr=round(float(su["risk_atr"]), 2),
                    placed_at=place_ts.isoformat(),
                    expires_at=(place_ts + pd.Timedelta(hours=24)).isoformat(),
                    hours_left=24,
                    mark_price=round(mark_price, spec["price_decimals"]),
                    chart=chart_obj,
                )
            )
            continue

        # Check fill status up to last_bar (exact parity with V12.e1_fill: gap-through-stop -> fill -> origin cancel)
        end_wait = min(n - 1, p0 + 24 - 1)
        stt = "expired"
        fill = None
        entry = None
        eb = end_wait
        lim = float(su["limit"])
        stp = float(su["stop"])
        org = float(su["origin"])
        for k in range(p0, end_wait + 1):
            oi = float(O[k]) * s
            lo_k = float(Lo[k]) if s > 0 else -float(H[k])
            if oi <= stp * s:
                stt = "cancelled"
                eb = k
                break
            if lo_k <= lim * s:
                stt = "filled"
                fill = k
                entry = min(oi, lim * s) * s
                eb = k
                break
            if float(C[k]) * s < org * s:
                stt = "cancelled"
                eb = k
                break

        # Case B: Still waiting for fill and within 24h expiry window at last_bar!
        if stt == "expired" and (p0 + 24 - 1) > last_bar:
            hrs_used = (last_bar - p0) + 1
            hrs_left = max(1, 24 - hrs_used)
            chart_obj = build_trade_chart(
                df, A, spec,
                start_i=min(int(su["z0"]), j) - 8,
                end_i=last_bar,
                box=make_e1_box(su),
                signal=dict(time=df.t.iloc[j].isoformat(), price=round(float(C[j]), dec), label="結構突破訊號 K"),
                mss_level=su["level"],
                entry=dict(time=place_ts.isoformat(), price=round(lim, dec), is_pending=True),
                stop_price=stp,
                current_stop=stp,
                tp1=tg["tp1"],
                caption=f"第一套 1 小時結構突破待成交掛單（{spec['zh_name']}{dir_zh}）：限價 {round(lim, dec)} 等待回踩中（剩餘 {int(hrs_left)} 小時），停損 {round(stp, dec)}，第一目標全平 {round(float(tg['tp1']), dec) if tg['tp1'] else '—'}。",
            )
            pending_orders.append(
                dict(
                    id=f"E1-{sym}-{df.t.iloc[j].strftime('%Y%m%d%H')}",
                    engine="E1",
                    symbol=sym,
                    zh_name=spec["zh_name"],
                    ticker=spec["ticker"],
                    side=s,
                    side_label=dir_zh,
                    limit_price=round(lim, spec["price_decimals"]),
                    stop_price=round(stp, spec["price_decimals"]),
                    tp1=round(float(tg["tp1"]), spec["price_decimals"]) if tg["tp1"] else None,
                    tp2=tp2_val,
                    tp1_rr=round(float(tg["nearest_rr"]), 2) if tg["nearest_rr"] else None,
                    tp2_rr=tp2_rr_val,
                    exit_mode=e1_exit_mode,
                    risk_atr=round(float(su["risk_atr"]), 2),
                    placed_at=place_ts.isoformat(),
                    expires_at=(place_ts + pd.Timedelta(hours=24)).isoformat(),
                    hours_left=int(hrs_left),
                    mark_price=round(mark_price, spec["price_decimals"]),
                    chart=chart_obj,
                )
            )
            continue

        if stt != "filled":
            busy = eb
            continue

        fill_ts = df.t.iloc[fill]
        # Option A (live-executable): resting 24h limit order fills count regardless of NY hour.
        risk = s * (entry - stp)
        if risk <= 0:
            busy = fill
            continue

        # Same-bar stop check on fill bar (identical to V12.e1_exit)
        if (Lo[fill] <= stp) if s > 0 else (H[fill] >= stp):
            fills = [(1.0, stp * s, fill, False)]
            res = dict(fills=fills, why="stop_entry_bar", xi=fill, is_open=False, rem=0.0, stage=0, cur_stop=stp, be_armed=False, trailing=False)
        elif fill + 1 >= n:
            res = dict(fills=[], why="open", xi=fill, is_open=True, rem=1.0, stage=0, cur_stop=stp, be_armed=False, trailing=False)
        else:
            max_end = fill + V12.HOLD - 1  # Exact parity with V12.e1_exit (72 bars including fill bar)
            still_running = max_end > last_bar
            end_i = min(last_bar, max_end)
            res = manage_with_live_state(
                A, pool, fill + 1, s, entry, stp, end_i, e1_exit_mode, tg, fill + 1, tick,
                fix_oi_bug=True, reached_data_end_open=still_running,
            )

        busy = res["xi"]
        if res["is_open"]:
            realized_R = 0.0
            if res["fills"]:
                realized_R, _ = calc_perp_r(res["fills"], s, entry, risk, spec, entry_is_maker=True)
            unr_R = float(res["rem"] * s * (mark_price - entry) / risk)
            chart_obj = build_trade_chart(
                df, A, spec,
                start_i=min(int(su["z0"]), j) - 8,
                end_i=last_bar,
                box=make_e1_box(su),
                signal=dict(time=df.t.iloc[j].isoformat(), price=round(float(C[j]), dec), label="結構突破訊號 K"),
                mss_level=su["level"],
                entry=dict(time=fill_ts.isoformat(), price=round(entry, dec), is_pending=False),
                stop_price=stp,
                current_stop=res["cur_stop"],
                tp1=tg["tp1"],
                caption=f"第一套 1 小時結構突破持倉中（{spec['zh_name']}{dir_zh}）：限價回踩成交於 {round(entry, dec)}，目前停損 {round(res['cur_stop'], dec)}，第一目標全平 {round(float(tg['tp1']), dec) if tg['tp1'] else '—'}。",
            )
            open_positions.append(
                dict(
                    id=f"E1-{sym}-{fill_ts.strftime('%Y%m%d%H')}",
                    engine="E1",
                    symbol=sym,
                    zh_name=spec["zh_name"],
                    ticker=spec["ticker"],
                    side=s,
                    side_label=dir_zh,
                    entry_price=round(entry, spec["price_decimals"]),
                    initial_stop=round(stp, spec["price_decimals"]),
                    current_stop=round(res["cur_stop"], spec["price_decimals"]),
                    tp1=round(float(tg["tp1"]), spec["price_decimals"]) if tg["tp1"] else None,
                    tp2=tp2_val,
                    exit_mode=e1_exit_mode,
                    rem_frac=float(res["rem"]),
                    tp1_hit=bool(res["stage"] >= 1),
                    be_armed=bool(res["be_armed"]),
                    trailing=bool(res["trailing"]),
                    mark_price=round(mark_price, spec["price_decimals"]),
                    realized_R=round(realized_R, 3),
                    unrealized_R=round(unr_R, 3),
                    total_R=round(realized_R + unr_R, 3),
                    risk_dist=float(risk),
                    entry_time=fill_ts.isoformat(),
                    max_exit_time=(fill_ts + pd.Timedelta(hours=V12.HOLD)).isoformat(),
                    chart=chart_obj,
                )
            )
        else:
            R_net, fee_R = calc_perp_r(res["fills"], s, entry, risk, spec, entry_is_maker=True)
            exit_px = sum(fr * (px_s * s) for fr, px_s, _, _ in res["fills"])
            chart_obj = None
            if fill_ts >= chart_cutoff_ts:
                chart_obj = build_trade_chart(
                    df, A, spec,
                    start_i=min(int(su["z0"]), j) - 8,
                    end_i=res["xi"] + 6,
                    box=make_e1_box(su),
                    signal=dict(time=df.t.iloc[j].isoformat(), price=round(float(C[j]), dec), label="結構突破訊號 K"),
                    mss_level=su["level"],
                    entry=dict(time=fill_ts.isoformat(), price=round(entry, dec), is_pending=False),
                    stop_price=stp,
                    current_stop=res["cur_stop"],
                    tp1=tg["tp1"],
                    exit_info=dict(time=df.t.iloc[res["xi"]].isoformat(), price=round(float(exit_px), dec), why=res["why"]),
                    caption=f"第一套 1 小時結構突破回踩（{spec['zh_name']}{dir_zh}）：回踩盤整區限價進場於 {round(entry, dec)}，停損 {round(stp, dec)}，最終出場價 {round(float(exit_px), dec)}（結果 {R_net:+.2f} 倍風險）。",
                )
            closed_trades.append(
                dict(
                    id=f"E1-{sym}-{fill_ts.strftime('%Y%m%d%H')}",
                    engine="E1",
                    symbol=sym,
                    zh_name=spec["zh_name"],
                    ticker=spec["ticker"],
                    side=s,
                    side_label=dir_zh,
                    entry_price=round(entry, spec["price_decimals"]),
                    exit_price=round(float(exit_px), spec["price_decimals"]),
                    stop_price=round(stp, spec["price_decimals"]),
                    tp1=round(float(tg["tp1"]), spec["price_decimals"]) if tg["tp1"] else None,
                    tp2=tp2_val,
                    exit_mode=e1_exit_mode,
                    risk_dist=float(risk),
                    R=round(R_net, 4),
                    fee_R=round(fee_R, 4),
                    why=res["why"],
                    date=str(days[fill]),
                    entry_time=fill_ts.isoformat(),
                    exit_time=df.t.iloc[res["xi"]].isoformat(),
                    chart=chart_obj,
                )
            )

    # -------- ENGINE 2 LIVE (1H Asian Range Breakout NY04+, D1 EMA20 deadband + 4H) --------
    idx = {pd.Timestamp(t): i for i, t in enumerate(df.t)}
    for x in sorted(RA, key=lambda z: z["entry_time"]):
        ei = idx.get(pd.Timestamp(x["entry_time"]))
        si = idx.get(pd.Timestamp(x["signal_time"]))
        if ei is None or si is None:
            continue
        if not is_cme_trading_day(days[ei]):
            continue
        if loc_hr[si] < 4:
            continue
        if int(bias_e2[ei]) != x["side"]:
            continue

        a = atr1[si]
        if np.isnan(a) or a <= 0:
            continue
        s = int(x["side"])
        stop = float(x["stop"])
        plan_px = float(C[si])
        plan_risk = s * (plan_px - stop)
        if plan_risk <= 0:
            continue
        if plan_risk < 0.75 * a:
            stop = plan_px - s * 0.75 * a
            plan_risk = s * (plan_px - stop)
        if plan_risk > 1.5 * a:
            continue

        end = int(last_eod[ei])
        if end < ei:
            continue
        entry_raw = float(O[ei])
        if s * (entry_raw - stop) <= 0:
            continue
        entry = entry_raw + s * tick
        risk = s * (entry - stop)
        if risk <= 0:
            continue

        # Is this today's session still open (has NY 15:00-16:00 bar closed yet)?
        # Note: m_arr = minutes since 18:00 NY; NY 15:00 bar has m = 1260 and closes at NY 16:00.
        still_running = (end == last_bar) and (m_arr[last_bar] < 1260) and (days[ei] == days[last_bar])
        res = manage_with_live_state(
            A, pool, ei, s, entry, stop, end, "base", None, ei, tick,
            base_rule="be2", fix_oi_bug=True, reached_data_end_open=still_running,
        )
        ent_ts = df.t.iloc[ei]
        dir_zh2 = "做多" if s > 0 else "做空"
        if res["is_open"]:
            unr_R = float(s * (mark_price - entry) / risk)
            ny_day = days[ei]
            eod_ts = pd.Timestamp(dt.datetime(ny_day.year, ny_day.month, ny_day.day, 16, 0, tzinfo=NY)).tz_convert("UTC")
            a0, e2_box = make_e2_box(ei, x)
            chart_obj = build_trade_chart(
                df, A, spec,
                start_i=a0 - 6,
                end_i=last_bar,
                box=e2_box,
                signal=dict(time=df.t.iloc[si].isoformat(), price=round(float(C[si]), dec), label="強勢突破訊號 K"),
                entry=dict(time=ent_ts.isoformat(), price=round(entry, dec), is_pending=False),
                stop_price=stop,
                current_stop=res["cur_stop"],
                caption=f"第二套 1 小時亞洲盤順勢突破持倉中（{spec['zh_name']}{dir_zh2}）：突破亞洲盤區間後於隔根開盤 {round(entry, dec)} 進場，目前停損 {round(res['cur_stop'], dec)}，賺滿 +2 倍推保本、抱至美東下午 4 點收盤。",
            )
            open_positions.append(
                dict(
                    id=f"E2-{sym}-{ent_ts.strftime('%Y%m%d%H')}",
                    engine="E2",
                    symbol=sym,
                    zh_name=spec["zh_name"],
                    ticker=spec["ticker"],
                    side=s,
                    side_label=dir_zh2,
                    entry_price=round(entry, spec["price_decimals"]),
                    initial_stop=round(stop, spec["price_decimals"]),
                    current_stop=round(res["cur_stop"], spec["price_decimals"]),
                    tp1=None,
                    tp2=None,
                    rem_frac=1.0,
                    tp1_hit=False,
                    be_armed=bool(res["be_armed"]),
                    trailing=False,
                    mark_price=round(mark_price, spec["price_decimals"]),
                    realized_R=0.0,
                    unrealized_R=round(unr_R, 3),
                    total_R=round(unr_R, 3),
                    risk_dist=float(risk),
                    entry_time=ent_ts.isoformat(),
                    max_exit_time=eod_ts.isoformat(),
                    chart=chart_obj,
                )
            )
        else:
            why = "eod" if res["why"] == "time" else res["why"]
            R_net, fee_R = calc_perp_r(res["fills"], s, entry, risk, spec, entry_is_maker=False)
            exit_px = sum(fr * (px_s * s) for fr, px_s, _, _ in res["fills"])
            chart_obj = None
            if ent_ts >= chart_cutoff_ts:
                a0, e2_box = make_e2_box(ei, x)
                chart_obj = build_trade_chart(
                    df, A, spec,
                    start_i=a0 - 6,
                    end_i=res["xi"] + 6,
                    box=e2_box,
                    signal=dict(time=df.t.iloc[si].isoformat(), price=round(float(C[si]), dec), label="強勢突破訊號 K"),
                    entry=dict(time=ent_ts.isoformat(), price=round(entry, dec), is_pending=False),
                    stop_price=stop,
                    current_stop=res["cur_stop"],
                    exit_info=dict(time=df.t.iloc[res["xi"]].isoformat(), price=round(float(exit_px), dec), why=why),
                    caption=f"第二套 1 小時亞洲盤順勢突破（{spec['zh_name']}{dir_zh2}）：美東 04:00 後出現強勢突破訊號，於隔根開盤 {round(entry, dec)} 進場、停損 {round(stop, dec)}，最終出場價 {round(float(exit_px), dec)}（結果 {R_net:+.2f} 倍風險）。",
                )
            closed_trades.append(
                dict(
                    id=f"E2-{sym}-{ent_ts.strftime('%Y%m%d%H')}",
                    engine="E2",
                    symbol=sym,
                    zh_name=spec["zh_name"],
                    ticker=spec["ticker"],
                    side=s,
                    side_label=dir_zh2,
                    entry_price=round(entry, spec["price_decimals"]),
                    exit_price=round(float(exit_px), spec["price_decimals"]),
                    stop_price=round(stop, spec["price_decimals"]),
                    tp1=None,
                    tp2=None,
                    risk_dist=float(risk),
                    R=round(R_net, 4),
                    fee_R=round(fee_R, 4),
                    why=why,
                    date=str(days[ei]),
                    entry_time=ent_ts.isoformat(),
                    exit_time=df.t.iloc[res["xi"]].isoformat(),
                    chart=chart_obj,
                )
            )

    # -------- LIVE MARKET RADAR --------
    latest_ts = df.t.iloc[last_bar]
    latest_ny = latest_ts.tz_convert(NY)
    cur_ny_day = days[last_bar]
    # Find most recent weekday Asian range (18:00-02:00 NY, m < 480)
    asia_hi = None
    asia_lo = None
    asia_day = None
    for d_cand in sorted(set(days), reverse=True):
        if not is_cme_trading_day(d_cand):
            continue
        mask = (days == d_cand) & (m_arr < V12.ASIA_END)
        if mask.any():
            asia_hi = float(H[mask].max())
            asia_lo = float(Lo[mask].min())
            asia_day = str(d_cand)
            break

    # Nearest active unmitigated liquidity above and below mark_price
    up_lv = sorted(
        [a for a in pool.active(last_bar, 1) if a["price"] > mark_price],
        key=lambda a: a["price"] - mark_price,
    )
    dn_lv = sorted(
        [a for a in pool.active(last_bar, -1) if a["price"] < mark_price],
        key=lambda a: mark_price - a["price"],
    )

    def bias_lbl(v):
        return "偏多" if v == 1 else ("偏空" if v == -1 else "觀望")

    # Daily EMA20 distance
    gD = V12.resample_tf(df, step, "D")
    d_c = gD.c.to_numpy(float)
    d_ema20 = pd.Series(d_c).ewm(span=20, adjust=False, min_periods=20).mean().to_numpy()
    d_atr = V12.atr14(gD.h.to_numpy(float), gD.l.to_numpy(float), d_c, n=14)
    ema_dist = float((d_c[-1] - d_ema20[-1]) / d_atr[-1]) if (len(d_c) and not np.isnan(d_ema20[-1]) and d_atr[-1] > 0) else 0.0

    radar = dict(
        symbol=sym,
        zh_name=spec["zh_name"],
        ticker=spec["ticker"],
        exchange=spec["exchange"],
        mark_price=round(mark_price, spec["price_decimals"]),
        last_close=round(float(C[last_bar]), spec["price_decimals"]),
        last_bar_utc=latest_ts.isoformat(),
        atr_1h=round(float(atr1[last_bar]), spec["price_decimals"] + 1),
        e1_bias=int(bias_d1p[last_bar]),
        e1_bias_label=bias_lbl(int(bias_d1p[last_bar])),
        e2_bias=int(bias_e2[last_bar]),
        e2_bias_label=bias_lbl(int(bias_e2[last_bar])),
        d1_ema20_dist_atr=round(ema_dist, 2),
        asia_day=asia_day,
        asia_high=round(asia_hi, spec["price_decimals"]) if asia_hi is not None else None,
        asia_low=round(asia_lo, spec["price_decimals"]) if asia_lo is not None else None,
        asia_width_atr=round((asia_hi - asia_lo) / float(atr1[last_bar]), 2) if (asia_hi is not None and atr1[last_bar] > 0) else None,
        nearest_liq_above=dict(price=round(up_lv[0]["price"], spec["price_decimals"]), src=up_lv[0]["src"]) if up_lv else None,
        nearest_liq_below=dict(price=round(dn_lv[0]["price"], spec["price_decimals"]), src=dn_lv[0]["src"]) if dn_lv else None,
        cme_session_open=bool(is_cme_active_hour(pd.Timestamp.now(tz="UTC"))),
        in_e1_window=bool(is_cme_active_hour(pd.Timestamp.now(tz="UTC")) and (3 <= dt.datetime.now(NY).hour < 16)),
        in_e2_window=bool(is_cme_active_hour(pd.Timestamp.now(tz="UTC")) and (4 <= dt.datetime.now(NY).hour <= 12)),
    )

    return closed_trades, open_positions, pending_orders, radar


def simulate_portfolio(closed_trades, open_positions, pending_orders, init_capital: float, risk_pct: float, start_utc: pd.Timestamp):
    """Compound fractional Hyperliquid paper account strictly from start_utc onward."""
    scoped_closed = sorted(
        [t for t in closed_trades if pd.Timestamp(t["entry_time"]) >= start_utc],
        key=lambda x: (x["exit_time"], x["entry_time"], x["symbol"]),
    )
    scoped_open = sorted(
        [p for p in open_positions if pd.Timestamp(p["entry_time"]) >= start_utc],
        key=lambda x: (x["entry_time"], x["symbol"]),
    )

    eq = float(init_capital)
    peak = eq
    mdd_pct = 0.0
    mdd_r = 0.0
    cum_r = 0.0
    peak_r = 0.0
    ledger = []
    curve = [dict(time=start_utc.isoformat(), equity=round(eq, 2), cum_r=0.0, label="起始資金")]

    for t in scoped_closed:
        spec = HL_SPECS[t["symbol"]]
        units, notional, risk_usd = calc_position_size(eq, risk_pct, t["entry_price"], t["stop_price"], spec)
        pnl_usd = risk_usd * t["R"]
        eq += pnl_usd
        cum_r += t["R"]
        if eq > peak:
            peak = eq
        if cum_r > peak_r:
            peak_r = cum_r
        dd_pct = (peak - eq) / peak * 100.0 if peak > 0 else 0.0
        dd_r = peak_r - cum_r
        mdd_pct = max(mdd_pct, dd_pct)
        mdd_r = max(mdd_r, dd_r)

        row = dict(
            t,
            units=units,
            notional_usd=round(notional, 2),
            risk_usd=round(risk_usd, 2),
            pnl_usd=round(pnl_usd, 2),
            equity_after=round(eq, 2),
        )
        ledger.append(row)
        curve.append(
            dict(
                time=t["exit_time"],
                equity=round(eq, 2),
                cum_r=round(cum_r, 2),
                label=f"{t['engine']} {t['zh_name']} {t['side_label']} ({t['R']:+.2f}R)",
            )
        )

    # Size active open positions & pending orders using current equity
    sized_open = []
    total_unrealized_usd = 0.0
    total_open_realized_usd = 0.0
    total_open_risk_usd = 0.0
    for p in scoped_open:
        spec = HL_SPECS[p["symbol"]]
        units, notional, risk_usd = calc_position_size(eq, risk_pct, p["entry_price"], p["initial_stop"], spec)
        unr_usd = risk_usd * p["unrealized_R"]
        real_usd = risk_usd * p["realized_R"]
        total_unrealized_usd += unr_usd
        total_open_realized_usd += real_usd
        if not p["be_armed"]:
            total_open_risk_usd += risk_usd * p["rem_frac"]
        sized_open.append(
            dict(
                p,
                units=units,
                rem_units=round_down(units * p["rem_frac"], spec["sz_decimals"]),
                notional_usd=round(notional * p["rem_frac"], 2),
                risk_usd=round(risk_usd, 2),
                realized_usd=round(real_usd, 2),
                unrealized_usd=round(unr_usd, 2),
            )
        )

    sized_pending = []
    for o in pending_orders:
        spec = HL_SPECS[o["symbol"]]
        units, notional, risk_usd = calc_position_size(eq, risk_pct, o["limit_price"], o["stop_price"], spec)
        sized_pending.append(
            dict(
                o,
                units=units,
                notional_usd=round(notional, 2),
                risk_usd=round(risk_usd, 2),
            )
        )

    wins = [t for t in ledger if t["R"] > 0]
    losses = [t for t in ledger if t["R"] <= 0]
    gross_win = sum(t["pnl_usd"] for t in wins)
    gross_loss = abs(sum(t["pnl_usd"] for t in losses))
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.0 if gross_win > 0 else 0.0)
    net_equity = eq + total_open_realized_usd + total_unrealized_usd

    by_engine = {}
    for eng in ("E1", "E2"):
        sub = [t for t in ledger if t["engine"] == eng]
        by_engine[eng] = dict(
            trades=len(sub),
            total_r=round(sum(t["R"] for t in sub), 2),
            pnl_usd=round(sum(t["pnl_usd"] for t in sub), 2),
            win_rate=round(sum(1 for t in sub if t["R"] > 0) / len(sub) * 100, 1) if sub else 0.0,
        )

    by_symbol = {}
    for sym in ("Gold", "Silver", "Nasdaq"):
        sub = [t for t in ledger if t["symbol"] == sym]
        by_symbol[sym] = dict(
            zh_name=HL_SPECS[sym]["zh_name"],
            ticker=HL_SPECS[sym]["ticker"],
            trades=len(sub),
            total_r=round(sum(t["R"] for t in sub), 2),
            pnl_usd=round(sum(t["pnl_usd"] for t in sub), 2),
            win_rate=round(sum(1 for t in sub if t["R"] > 0) / len(sub) * 100, 1) if sub else 0.0,
        )

    summary = dict(
        init_capital=round(init_capital, 2),
        risk_pct=round(risk_pct * 100, 2),
        realized_equity=round(eq + total_open_realized_usd, 2),
        unrealized_pnl_usd=round(total_unrealized_usd, 2),
        net_equity=round(net_equity, 2),
        total_pnl_usd=round(net_equity - init_capital, 2),
        total_return_pct=round((net_equity / init_capital - 1.0) * 100.0, 2) if init_capital > 0 else 0.0,
        total_r=round(cum_r, 2),
        mdd_pct=round(mdd_pct, 2),
        mdd_r=round(mdd_r, 2),
        closed_trades=len(ledger),
        win_rate=round(len(wins) / len(ledger) * 100.0, 1) if ledger else 0.0,
        profit_factor=pf,
        open_positions_count=len(sized_open),
        pending_orders_count=len(sized_pending),
        open_risk_usd=round(total_open_risk_usd, 2),
        by_engine=by_engine,
        by_symbol=by_symbol,
    )

    closed_newest_first = list(reversed(ledger))
    # Keep chart OHLC slices only on newest 20 closed trades so D1 snapshot stays compact
    for idx_c, row_c in enumerate(closed_newest_first):
        if idx_c >= 20 and "chart" in row_c:
            row_c["chart"] = None

    return dict(
        start_utc=start_utc.isoformat(),
        summary=summary,
        open_positions=sized_open,
        pending_orders=sized_pending,
        closed_trades=closed_newest_first,  # newest first for UI display
        equity_curve=curve,
    )


def build_paper_snapshot(capital=10000.0, risk_pct=0.02, start_date="2026-12-27", e1_max_risk=2.0, e1_exit_mode="tp100", lookback_days=365):
    now_utc = dt.datetime.now(dt.timezone.utc)
    all_closed = []
    all_open = []
    all_pending = []
    radars = []
    errors = []

    for sym in ("Gold", "Silver", "Nasdaq"):
        spec = HL_SPECS[sym]
        try:
            df, mark_px, _ = fetch_hyperliquid_1h(spec["ticker"], days=lookback_days)
            c_tr, o_pos, p_ord, rad = evaluate_symbol_live(df, mark_px, spec, e1_max_risk=e1_max_risk, e1_exit_mode=e1_exit_mode)
            all_closed.extend(c_tr)
            all_open.extend(o_pos)
            all_pending.extend(p_ord)
            radars.append(rad)
        except Exception as exc:
            errors.append(f"{sym} ({spec['ticker']}): {exc}")

    start_utc = pd.Timestamp(f"{start_date}T00:00:00Z")
    live_account = simulate_portfolio(all_closed, all_open, all_pending, capital, risk_pct, start_utc)

    # Also compute a 30-day real Hyperliquid forward-walk reference (separate from official live account!)
    shadow_start = pd.Timestamp((now_utc - dt.timedelta(days=30)).strftime("%Y-%m-%dT00:00:00Z"))
    shadow_30d = simulate_portfolio(all_closed, all_open, all_pending, capital, risk_pct, shadow_start)

    return dict(
        version="v14-plus-live-1c",
        strategy_label="v14 強化版（實盤修正版：第一套跨夜成交照算＋單口第一目標全平）",
        data_source="Hyperliquid 即時 1H 報價（黃金／白銀／納指，已排除休市日）｜CME 微型期貨固定手續費",
        updated_at=now_utc.isoformat(),
        updated_at_tpe=now_utc.astimezone(TPE).strftime("%Y-%m-%d %H:%M:%S"),
        updated_at_ny=now_utc.astimezone(NY).strftime("%Y-%m-%d %H:%M:%S"),
        config=dict(
            init_capital=capital,
            risk_pct=round(risk_pct * 100, 2),
            start_date=start_date,
            e1_max_risk_atr=e1_max_risk,
            e1_exit_mode=e1_exit_mode,
            symbols=["Gold", "Silver", "Nasdaq"],
        ),
        risk_warning=(
            "風險提醒：目前模擬盤設定為單筆 2.0% 風險（約為蒙地卡羅保守安全上限 0.44% 的 4.5 倍），"
            "適合用來快速測試模擬盤波動與部位放大效果；未來轉實盤前建議將單筆風險下調至 0.4%–0.8%。"
            if risk_pct > 0.008
            else ""
        ),
        errors=errors,
        market_radar=radars,
        live=live_account,
        shadow_30d=shadow_30d,
    )


def sync_to_website(snapshot: dict, base_url: str, api_key: str):
    url = base_url.rstrip("/") + "/api/actions/syncpaper"
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    return http_json(url, payload={"snapshot": snapshot}, headers=headers, timeout=25)


def main():
    ap = argparse.ArgumentParser(description="v14-Plus Live Hyperliquid Paper Trading Runner")
    ap.add_argument("--capital", type=float, default=10000.0, help="Initial paper capital USD (default 10000)")
    ap.add_argument("--risk", type=float, default=0.02, help="Per-trade risk fraction (default 0.02 = 2%)")
    ap.add_argument("--start-date", type=str, default="2026-12-27", help="Paper account start date UTC YYYY-MM-DD")
    ap.add_argument("--e1-max-risk", type=float, default=2.0, help="E1 max consolidation width in ATR (default 2.0)")
    ap.add_argument("--e1-exit-mode", type=str, default="tp100", choices=["tp100", "tp50"], help="E1 exit mode (default tp100 single-contract full exit)")
    ap.add_argument("--out", type=str, default="", help="Optional path to save snapshot JSON locally")
    ap.add_argument("--sync-url", type=str, default=os.environ.get("MANAGEMENT_ROOM_URL", ""), help="Website URL to sync snapshot")
    ap.add_argument("--api-key", type=str, default=os.environ.get("PAPER_SYNC_KEY", os.environ.get("MANAGEMENT_ROOM_API_KEY", "")), help="Sync or Admin API Key")
    args = ap.parse_args()

    snap = build_paper_snapshot(
        capital=args.capital,
        risk_pct=args.risk,
        start_date=args.start_date,
        e1_max_risk=args.e1_max_risk,
        e1_exit_mode=args.e1_exit_mode,
    )

    live = snap["live"]["summary"]
    sh = snap["shadow_30d"]["summary"]
    print(f"=== v14-Plus Live Paper Trader ({snap['updated_at_tpe']} Taipei) ===")
    print(f"Source: {snap['data_source']}")
    for r in snap["market_radar"]:
        print(
            f"  {r['zh_name']:<6} ({r['ticker']:<10}): mark={r['mark_price']:>9} | ATR1H={r['atr_1h']} | "
            f"E1={r['e1_bias_label']} E2={r['e2_bias_label']} | Asia=[{r['asia_low']} ~ {r['asia_high']}]"
        )
    print(
        f"Live Paper (since {args.start_date}): Net=${live['net_equity']:,.2f} ({live['total_return_pct']:+.2f}%) | "
        f"Closed={live['closed_trades']} Open={live['open_positions_count']} Pending={live['pending_orders_count']}"
    )
    print(
        f"30-Day Shadow Replay ($10k@2%): Net=${sh['net_equity']:,.2f} ({sh['total_return_pct']:+.2f}%, {sh['total_r']:+.2f}R) | "
        f"Closed={sh['closed_trades']} WR={sh['win_rate']}% PF={sh['profit_factor']} MDD=-{sh['mdd_pct']}%"
    )
    if snap["errors"]:
        print("Errors:", snap["errors"])

    out_path = Path(args.out) if args.out else (SCRIPT_DIR.parent / "results" / "paper_snapshot.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(snap, indent=2, ensure_ascii=False))
    print(f"Saved local snapshot -> {out_path}")

    if args.sync_url:
        res = sync_to_website(snap, args.sync_url, args.api_key)
        print("Synced to website:", res.get("ok"), res.get("data", {}).get("updated_at"))


if __name__ == "__main__":
    main()
