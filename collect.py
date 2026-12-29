#!/usr/bin/env python3
"""💧 유동성 레이더 — 미국 화폐 유동성 데이터 수집기

무료·키 없는 공식 출처만 사용합니다.
  - FRED CSV (fredgraph.csv): WALCL, WTREGEN, RRPONTSYD, M2SL, WRESBAL, SOFR, IORB
  - NY Fed Markets API: SOFR/EFFR 최신, SRF(상설레포) 최근 이용액
  - US Treasury Fiscal Data API: TGA 일별 마감잔고
  - (보조) Federal Reserve H.4.1 / H.6 페이지 — FRED 실패 시 스냅샷 대체 없음

원칙: 조회 실패 시 임의·가짜 숫자를 만들지 않는다. 직전 data/liquidity.json에
있던 검증값을 그대로 두고 stale/errors 표시만 남긴다.
"""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(HERE, "data", "liquidity.json")

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36 liquidity-radar/1.0"
)

FRED_IDS = ["WALCL", "WTREGEN", "RRPONTSYD", "M2SL", "WRESBAL", "SOFR", "IORB", "IOER", "USREC"]

# 시계열은 공식 시작일부터 전체 구간을 수집한다(가짜·보간 값 없음).
# JSON 경량화를 위한 다운샘플 구간(최근 1년은 원본 해상도 유지)
KEEP_FULL_DAYS = 365
KEEP_WEEKLY_DAYS = 1095  # 1~3년: 주간 말일(실제 관측값)
# 3년 초과: 월간 말일(실제 관측값)

NYFED_SOFR = "https://markets.newyorkfed.org/api/rates/secured/sofr/last/5.json"
NYFED_EFFR = "https://markets.newyorkfed.org/api/rates/unsecured/effr/last/5.json"
NYFED_SRF = "https://markets.newyorkfed.org/api/rp/repo/all/results/lastTwoWeeks.json"
TREASURY_TGA = (
    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/"
    "v1/accounting/dts/operating_cash_balance"
    "?filter=account_type:eq:Treasury%20General%20Account%20(TGA)%20Closing%20Balance"
    "&sort=-record_date&page[size]=30"
)


def fetch(url: str, timeout: int = 25, tries: int = 2, ua: str | None = None) -> bytes:
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": ua or UA, "Accept": "*/*"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.0 + i)
    raise last  # type: ignore[misc]


# FRED(fredgraph.csv)는 봇 UA("Mozilla…")를 느리게 응답하는 경우가 있어 curl UA를 쓴다
FRED_UA = "curl/8.5.0"


def fred_csv(series_id: str) -> list[tuple[str, float]]:
    """FRED CSV → [(YYYY-MM-DD, value)] (결측 제거, 오름차순)"""
    raw = fetch(f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series_id}", ua=FRED_UA)
    text = raw.decode("utf-8", "replace")
    out: list[tuple[str, float]] = []
    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    for row in reader:
        if len(row) < 2:
            continue
        d, v = row[0].strip(), row[1].strip()
        if not d or v in ("", ".", "NA", "null"):
            continue
        try:
            out.append((d[:10], float(v)))
        except ValueError:
            continue
    out.sort(key=lambda x: x[0])
    return out


def date_of(s: str) -> datetime:
    return datetime.strptime(s[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)


def days_between(a: str, b: str) -> int:
    return (date_of(b) - date_of(a)).days


def clamp(v: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, v))


def level_from_score(score: float) -> int:
    """0~100 → 1~5 (1 매우 긴축·위험 … 5 매우 완화·풍부)"""
    if score >= 80:
        return 5
    if score >= 60:
        return 4
    if score >= 40:
        return 3
    if score >= 20:
        return 2
    return 1


LEVEL_LABEL = {
    1: "위험",
    2: "주의",
    3: "중립",
    4: "완화",
    5: "풍부",
}
LEVEL_NAME = {
    1: "매우 긴축",
    2: "긴축 주의",
    3: "중립",
    4: "완화 우위",
    5: "유동성 풍부",
}


def ymd(d: str) -> str:
    return d[5:10]


def r1(v: float) -> float:
    return round(float(v), 1)


def r2(v: float) -> float:
    return round(float(v), 2)


# ─────────────────────────── 지표 계산 ───────────────────────────


def build(payload: dict, old: dict | None) -> dict:
    """payload: series_id → list[(date, value)] 또는 NY Fed 원자료"""
    errors: list[str] = []
    fred: dict[str, list[tuple[str, float]]] = payload["fred"]
    now = datetime.now(KST)

    walcl = fred["WALCL"]
    wtreg = fred["WTREGEN"]
    rrp = fred["RRPONTSYD"]
    m2sl = fred["M2SL"]
    wresbal = fred["WRESBAL"]
    sofr = fred["SOFR"]
    iorb = fred["IORB"]
    ioer = fred.get("IOER") or []
    usrec = fred.get("USREC") or []

    # NBER 공식 경기침체 구간(FRED USREC 월간 0/1 → 연속 1 구간 [시작 YYYY-MM, 끝 YYYY-MM])
    recessions: list[list[str]] = []
    _cur: list[str] | None = None
    for d, v in usrec:
        ym = d[:7]
        if v >= 0.5:
            if _cur is None:
                _cur = [ym, ym]
            else:
                _cur[1] = ym
        elif _cur is not None:
            recessions.append(_cur)
            _cur = None
    if _cur is not None:
        recessions.append(_cur)

    # ── 순유동성 = WALCL(주간) − WTREGEN(주간 평균 TGA) − ON RRP(같은 날 또는 직전)
    def rrp_on(d: str) -> float:
        # RRPONTSYD 는 $B. d 이하 가장 최근 값 (주말·휴일은 직전 영업일)
        lo, hi = 0, len(rrp) - 1
        ans = None
        while lo <= hi:
            mid = (lo + hi) // 2
            if rrp[mid][0] <= d:
                ans = rrp[mid][1]
                lo = mid + 1
            else:
                hi = mid - 1
        if ans is None:
            raise ValueError("no rrp value before " + d)
        return ans

    wt_map = dict(wtreg)
    first_rrp = rrp[0][0] if rrp else "9999-99-99"
    # 전체 공식 구간(세 계열 모두 존재하는 날부터)
    net_series: list[tuple[str, float]] = []
    for d, v in walcl:
        if d not in wt_map or d < first_rrp:
            continue
        net_b = v / 1000.0 - wt_map[d] / 1000.0 - rrp_on(d)
        net_series.append((d, net_b))

    if len(net_series) < 10:
        raise RuntimeError("net liquidity series too short")

    latest_net_date, latest_net = net_series[-1]
    # 2년(104주) 범위
    cut = (date_of(latest_net_date) - timedelta(days=731)).strftime("%Y-%m-%d")
    net2 = [(d, v) for d, v in net_series if d >= cut]
    vals = [v for _, v in net2]
    mn, mx = min(vals), max(vals)
    pctile = 0.0 if mx == mn else (latest_net - mn) / (mx - mn) * 100.0
    chg_1w = latest_net - net_series[-2][1] if len(net_series) >= 2 else 0.0
    chg_4w = latest_net - net_series[-5][1] if len(net_series) >= 5 else 0.0

    net_trend_score = clamp(50.0 + chg_4w * 0.18, 0, 100)
    net_score = clamp(0.65 * pctile + 0.35 * net_trend_score)
    net_level = level_from_score(net_score)

    # ── M2 (M2SL, $B → $T) YoY
    m2_by_date = dict(m2sl)
    m2_latest_date, m2_latest = m2sl[-1]
    y, m = int(m2_latest_date[:4]), int(m2_latest_date[5:7])
    prev_date = f"{y - 1:04d}-{m:02d}-01"
    m2_yoy = None
    if prev_date in m2_by_date and m2_by_date[prev_date] > 0:
        m2_yoy = (m2_latest / m2_by_date[prev_date] - 1.0) * 100.0

    m2_yoy_series: list[tuple[str, float]] = []
    for d, v in m2sl:
        yy, mm = int(d[:4]), int(d[5:7])
        pd_ = f"{yy - 1:04d}-{mm:02d}-01"
        if pd_ in m2_by_date and m2_by_date[pd_] > 0:
            m2_yoy_series.append((d, (v / m2_by_date[pd_] - 1.0) * 100.0))
    m2_yoy_series = [(d, round(v, 2)) for d, v in m2_yoy_series]

    if m2_yoy is None:
        errors.append("M2 YoY: 전년 동월 값 없음")
        m2_score = 50.0
    else:
        m2_score = clamp(40.0 + m2_yoy * 7.5, 3, 98)
    m2_level = level_from_score(m2_score)

    # ── 연준 총자산 (WALCL) 추세
    fa_date, fa_val = walcl[-1]
    fa_chg_4w = fa_val - walcl[-5][1] if len(walcl) >= 5 else 0.0
    fa_chg_4w_pct = fa_chg_4w / walcl[-5][1] * 100.0 if len(walcl) >= 5 else 0.0
    fa_chg_13w = fa_val - walcl[-14][1] if len(walcl) >= 14 else 0.0
    fa_chg_13w_pct = fa_chg_13w / walcl[-14][1] * 100.0 if len(walcl) >= 14 else 0.0
    if fa_chg_4w_pct > 0.5:
        fa_trend = "빠른 확장(QE)"
    elif fa_chg_4w_pct > 0.1:
        fa_trend = "소폭 확장"
    elif fa_chg_4w_pct >= -0.1:
        fa_trend = "중립(보합)"
    elif fa_chg_4w_pct >= -0.5:
        fa_trend = "완만한 축소(QT)"
    else:
        fa_trend = "빠른 축소(QT)"
    fa_score = clamp(50.0 + fa_chg_13w_pct * 30.0)
    fa_level = level_from_score(fa_score)

    # ── TGA: H.4.1 주간 평균(WTREGEN) + 재무부 일별 마감잔고
    tga_date, tga_avg = wtreg[-1]  # $M
    tga_4w_ago = wtreg[-5][1] if len(wtreg) >= 5 else tga_avg
    tga_chg_4w = tga_avg - tga_4w_ago
    tga_chg_4w_pct = tga_chg_4w / tga_4w_ago * 100.0 if tga_4w_ago else 0.0
    # TGA 감소 = 유동성 공급(긍정), 증가 = 흡수(부정)
    tga_score = clamp(50.0 - tga_chg_4w_pct * 5.0)
    tga_level = level_from_score(tga_score)

    tga_daily = payload.get("tga_daily") or {}
    tga_daily_val = None
    tga_daily_date = None
    if tga_daily.get("value_m") is not None:
        tga_daily_val = tga_daily["value_m"] / 1000.0  # $B
        tga_daily_date = tga_daily.get("date")

    # ── ON RRP (RRPONTSYD, $B) + 비상 쿠션 경고
    rrp_vals = [(d, v) for d, v in rrp if v is not None]
    rrp_date, rrp_val = rrp_vals[-1]
    rrp_1w = rrp_vals[-6][1] if len(rrp_vals) >= 6 else rrp_val
    rrp_4w = rrp_vals[-21][1] if len(rrp_vals) >= 21 else rrp_val
    rrp_chg_1w = rrp_val - rrp_1w
    rrp_chg_4w = rrp_val - rrp_4w
    if rrp_val < 50:
        rrp_score = 10.0
        rrp_zone = "완충재 소진(경고)"
    elif rrp_val < 200:
        rrp_score = 35.0
        rrp_zone = "완충재 얇음"
    elif rrp_val < 500:
        rrp_score = 55.0
        rrp_zone = "보통"
    elif rrp_val < 1000:
        rrp_score = 75.0
        rrp_zone = "두꺼움"
    else:
        rrp_score = 90.0
        rrp_zone = "풍부"
    rrp_level = level_from_score(rrp_score)
    rrp_warning = rrp_val < 50.0

    rrp_series = [(d, round(v, 3)) for d, v in rrp_vals]

    # ── 은행 지급준비금 (WRESBAL, $M → $B/$T) — $3T 경계선
    res_date, res_val = wresbal[-1]  # $M
    res_t = res_val / 1_000_000.0
    res_chg_4w = res_val - wresbal[-5][1] if len(wresbal) >= 5 else 0.0
    res_chg_4w_b = res_chg_4w / 1000.0
    res_level_score = clamp(50.0 + (res_t - 3.0) * 50.0)
    res_trend_score = clamp(50.0 + res_chg_4w_b * 0.5)
    res_score = clamp(0.7 * res_level_score + 0.3 * res_trend_score)
    if res_t < 2.8:
        res_score = min(res_score, 15.0)
    elif res_t < 3.0:
        res_score = min(res_score, 35.0)
    res_level = level_from_score(res_score)
    res_below_3t = res_t < 3.0

    # ── SOFR − IORB 스프레드 (bp)
    # IORB 출시(2021-07-29) 이전 구간은 같은 정책금리인 FRED IOER(2008-10-09~2021-07-28)로 연결.
    # 어느 쪽도 없는 날은 건너뛴다(보간·가짜 값 없음).
    iorb_map = dict(iorb)
    ioer_map = dict(ioer)
    spread_series: list[tuple[str, float]] = []
    ioer_used_until = None
    for d, s in sofr:
        if d in iorb_map:
            spread_series.append((d, round((s - iorb_map[d]) * 100.0, 2)))
        elif d in ioer_map:
            spread_series.append((d, round((s - ioer_map[d]) * 100.0, 2)))
            if ioer_used_until is None or d > ioer_used_until:
                ioer_used_until = d
    if not spread_series:
        raise RuntimeError("SOFR-IORB series empty")
    sp_date, sp_bp = spread_series[-1]

    def spread_score(bp: float) -> float:
        if bp <= -10:
            return 95.0
        if bp <= -3:
            return 75.0 + (bp + 10) / 7.0 * 20.0
        if bp <= 0:
            return 60.0 + (bp + 3) / 3.0 * 15.0
        if bp <= 3:
            return 45.0 + (3 - bp) / 3.0 * 15.0
        if bp <= 8:
            return 25.0 + (8 - bp) / 5.0 * 20.0
        if bp <= 15:
            return 10.0 + (15 - bp) / 7.0 * 15.0
        return 5.0

    sp_score = spread_score(sp_bp)

    # NY Fed 최신 (SOFR·EFFR)
    effr = payload.get("effr") or {}
    sofr_ny = payload.get("sofr_ny") or {}
    srf = payload.get("srf") or {}

    srf_accepted_b = srf.get("accepted_b")
    if srf_accepted_b is not None and srf_accepted_b > 0:
        sp_score = clamp(sp_score - 10.0)
    sp_level = level_from_score(sp_score)

    sp_series = list(spread_series)

    # ── 종합 점수
    weights = {
        "net_liquidity": 25,
        "reserves": 18,
        "sofr_iorb": 15,
        "on_rrp": 12,
        "tga": 10,
        "m2": 10,
        "fed_assets": 10,
    }
    scores = {
        "net_liquidity": net_score,
        "reserves": res_score,
        "sofr_iorb": sp_score,
        "on_rrp": rrp_score,
        "tga": tga_score,
        "m2": m2_score,
        "fed_assets": fa_score,
    }
    overall_score = sum(scores[k] * weights[k] for k in weights) / sum(weights.values())
    overall_level = level_from_score(overall_score)

    # ── 신선도
    today = now.strftime("%Y-%m-%d")

    def fresh(as_of: str | None, tol: int) -> dict:
        if not as_of:
            return {"as_of": None, "age_days": None, "stale": True}
        age = days_between(as_of, today)
        return {"as_of": as_of, "age_days": age, "stale": age > tol}

    net_f = fresh(latest_net_date, 21)
    m2_f = fresh(m2_latest_date, 75)
    fa_f = fresh(fa_date, 21)
    tga_f = fresh(tga_date, 21)
    tga_d_f = fresh(tga_daily_date, 10) if tga_daily_date else {"as_of": None, "age_days": None, "stale": True}
    rrp_f = fresh(rrp_date, 7)
    res_f = fresh(res_date, 21)
    sp_f = fresh(sp_date, 7)

    def lv(score: float) -> int:
        return level_from_score(score)

    metrics = {
        "net_liquidity": {
            "name": "순유동성",
            "sub": "연준 총자산 − TGA − ON RRP",
            "value_b": r2(latest_net),
            "chg_1w_b": r1(chg_1w),
            "chg_4w_b": r1(chg_4w),
            "pctile_2y": r1(pctile),
            "min_2y_b": r1(mn),
            "max_2y_b": r1(mx),
            "score": r1(net_score),
            "level": net_level,
            "level_label": LEVEL_LABEL[net_level],
            "source": "Fed H.4.1 (WALCL·WTREGEN) · NY Fed ON RRP (FRED)",
            "as_of": net_f["as_of"],
            "age_days": net_f["age_days"],
            "stale": net_f["stale"],
        },
        "m2": {
            "name": "M2 통화량",
            "sub": "전년 대비 증가율",
            "value_t": r2(m2_latest / 1000.0),
            "yoy_pct": None if m2_yoy is None else r2(m2_yoy),
            "score": r1(m2_score),
            "level": m2_level,
            "level_label": LEVEL_LABEL[m2_level],
            "source": "Fed H.6 (M2SL · FRED)",
            "as_of": m2_f["as_of"],
            "age_days": m2_f["age_days"],
            "stale": m2_f["stale"],
        },
        "fed_assets": {
            "name": "연준 총자산",
            "sub": "QE / QT 추세",
            "value_t": r2(fa_val / 1_000_000.0),
            "chg_1w_b": r1((fa_val - walcl[-2][1]) / 1000.0) if len(walcl) >= 2 else 0.0,
            "chg_4w_b": r1(fa_chg_4w / 1000.0),
            "chg_4w_pct": r2(fa_chg_4w_pct),
            "chg_13w_pct": r2(fa_chg_13w_pct),
            "trend": fa_trend,
            "score": r1(fa_score),
            "level": fa_level,
            "level_label": LEVEL_LABEL[fa_level],
            "source": "Fed H.4.1 (WALCL · FRED)",
            "as_of": fa_f["as_of"],
            "age_days": fa_f["age_days"],
            "stale": fa_f["stale"],
        },
        "tga": {
            "name": "재무부 일반계좌 (TGA)",
            "sub": "주간 평균 · 높을수록 유동성 흡수",
            "value_b": r1(tga_avg / 1000.0),
            "chg_1w_b": r1((tga_avg - wtreg[-2][1]) / 1000.0) if len(wtreg) >= 2 else 0.0,
            "chg_4w_b": r1(tga_chg_4w / 1000.0),
            "chg_4w_pct": r2(tga_chg_4w_pct),
            "daily_value_b": None if tga_daily_val is None else r1(tga_daily_val),
            "daily_as_of": tga_daily_date,
            "daily_stale": tga_d_f["stale"],
            "score": r1(tga_score),
            "level": tga_level,
            "level_label": LEVEL_LABEL[tga_level],
            "source": "Fed H.4.1 (WTREGEN · 주간 평균) · Treasury Fiscal Data (일별 마감)",
            "as_of": tga_f["as_of"],
            "age_days": tga_f["age_days"],
            "stale": tga_f["stale"],
        },
        "on_rrp": {
            "name": "역레포 (ON RRP)",
            "sub": "단기 자금 비상 쿠션",
            "value_b": r2(rrp_val),
            "chg_1w_b": r2(rrp_chg_1w),
            "chg_4w_b": r2(rrp_chg_4w),
            "zone": rrp_zone,
            "warning": rrp_warning,
            "score": r1(rrp_score),
            "level": rrp_level,
            "level_label": LEVEL_LABEL[rrp_level],
            "source": "NY Fed (RRPONTSYD · FRED)",
            "as_of": rrp_f["as_of"],
            "age_days": rrp_f["age_days"],
            "stale": rrp_f["stale"],
        },
        "reserves": {
            "name": "은행 지급준비금",
            "sub": "$3T 경계선",
            "value_t": round(res_t, 3),
            "chg_1w_b": r1((res_val - wresbal[-2][1]) / 1000.0) if len(wresbal) >= 2 else 0.0,
            "chg_4w_b": r1(res_chg_4w_b),
            "below_3t": res_below_3t,
            "line_t": 3.0,
            "score": r1(res_score),
            "level": res_level,
            "level_label": LEVEL_LABEL[res_level],
            "source": "Fed H.4.1 (WRESBAL · FRED)",
            "as_of": res_f["as_of"],
            "age_days": res_f["age_days"],
            "stale": res_f["stale"],
        },
        "sofr_iorb": {
            "name": "SOFR − IORB",
            "sub": "단기 자금 배관 스프레드",
            "sofr": r2(sofr_ny.get("rate", dict(sofr).get(sp_date, sofr[-1][1]))),
            "sofr_date": sofr_ny.get("date", sofr[-1][0]),
            "iorb": r2(iorb_map.get(sp_date, iorb[-1][1])),
            "spread_bp": r1(sp_bp),
            "effr": None if not effr else r2(effr.get("rate")),
            "effr_date": None if not effr else effr.get("date"),
            "target_from": None if not effr else effr.get("target_from"),
            "target_to": None if not effr else effr.get("target_to"),
            "srf_accepted_b": srf_accepted_b,
            "srf_date": srf.get("date"),
            "srf_rate": srf.get("rate"),
            "score": r1(sp_score),
            "level": sp_level,
            "level_label": LEVEL_LABEL[sp_level],
            "source": "NY Fed Markets API (SOFR·EFFR·SRF) · Fed (IORB · FRED)" + (" · 2021-07 이전 IOER 대체" if ioer_used_until else ""),
            "as_of": sp_f["as_of"],
            "age_days": sp_f["age_days"],
            "stale": sp_f["stale"],
        },
    }

    # ── 해석 카드
    insights = build_insights(metrics, overall_score, overall_level)

    # ── 요약
    overall_label = LEVEL_NAME[overall_level]
    summary = build_summary(metrics, overall_level)

    # 전체 구간 시리즈 정리 (차트용) — 최근 1년 원본, 1~3년 주간 말일, 3년 초과 월간 말일
    def fmt_pts(points, nd=1):
        return [[d, round(v, nd)] for d, v in points]

    def downsample(points: list[tuple[str, float]], freq: str) -> list[tuple[str, float]]:
        """실제 관측값만 유지한 채 해상도만 낮춘다(보간 없음).
        freq 'M'은 이미 월간이라 그대로. 'D'/'W'는 최근 1년 원본, 1~3년 ISO주 마지막 관측값, 3년 초과 월 마지막 관측값."""
        if freq == "M" or len(points) <= 2:
            return points
        last = date_of(points[-1][0])
        cut_1y = (last - timedelta(days=KEEP_FULL_DAYS)).strftime("%Y-%m-%d")
        cut_3y = (last - timedelta(days=KEEP_WEEKLY_DAYS)).strftime("%Y-%m-%d")
        recent: list[tuple[str, float]] = []
        weekly: dict[tuple[int, int], tuple[str, float]] = {}
        monthly: dict[tuple[int, int], tuple[str, float]] = {}
        for d, v in points:
            if d >= cut_1y:
                recent.append((d, v))
                continue
            dt = date_of(d)
            if d >= cut_3y:
                iso = dt.isocalendar()
                weekly[(iso[0], iso[1])] = (d, v)
            else:
                monthly[(dt.year, dt.month)] = (d, v)
        return [monthly[k] for k in sorted(monthly)] + [weekly[k] for k in sorted(weekly)] + recent

    net_out = downsample(net_series, "W")
    sp_out = downsample(sp_series, "D")
    rrp_out = downsample(rrp_series, "D")
    m2_out = m2_yoy_series  # 월간 원본 그대로

    # 원자료 단위 → 차트 단위 ($M → $B, $B → $B): 가짜·보간 없이 실제 관측값만 변환
    fed_assets_series = [(d, v / 1000.0) for d, v in walcl]      # WALCL ($M) → $B → 차트 $T 표기
    tga_series = [(d, v / 1000.0) for d, v in wtreg]             # WTREGEN ($M) → $B
    reserves_series = [(d, v / 1000.0) for d, v in wresbal]      # WRESBAL ($M) → $B → 차트 $T 표기
    m2_level_series = [(d, v) for d, v in m2sl]                  # M2SL ($B) → 차트 $T 표기
    fa_out = downsample(fed_assets_series, "W")
    tga_out = downsample(tga_series, "W")
    res_out = downsample(reserves_series, "W")
    m2_level_out = m2_level_series  # 월간 원본 그대로

    def span_years(pts) -> float:
        if len(pts) < 2:
            return 0.0
        return round((date_of(pts[-1][0]) - date_of(pts[0][0])).days / 365.25, 1)

    series = {
        "net_liquidity": {
            "label": "순유동성", "unit": "$T", "kind": "t_from_b", "freq": "주간",
            "start": net_out[0][0], "end": net_out[-1][0], "years": span_years(net_out),
            "points": fmt_pts(net_out),
        },
        "sofr_iorb": {
            "label": "SOFR − IORB", "unit": "bp", "kind": "bp", "freq": "일별",
            "start": sp_out[0][0], "end": sp_out[-1][0], "years": span_years(sp_out),
            "ioer_until": ioer_used_until,
            "points": fmt_pts(sp_out, 2),
        },
        "on_rrp": {
            "label": "ON RRP", "unit": "$B", "kind": "b", "freq": "일별",
            "start": rrp_out[0][0], "end": rrp_out[-1][0], "years": span_years(rrp_out),
            "points": fmt_pts(rrp_out, 3),
        },
        "m2_yoy": {
            "label": "M2 YoY", "unit": "%", "kind": "pct", "freq": "월간",
            "start": m2_out[0][0], "end": m2_out[-1][0], "years": span_years(m2_out),
            "points": fmt_pts(m2_out, 2),
        },
        "fed_assets": {
            "label": "연준 총자산", "unit": "$T", "kind": "t_from_b", "freq": "주간",
            "start": fa_out[0][0], "end": fa_out[-1][0], "years": span_years(fa_out),
            "points": fmt_pts(fa_out),
        },
        "tga": {
            "label": "TGA", "unit": "$B", "kind": "b", "freq": "주간",
            "start": tga_out[0][0], "end": tga_out[-1][0], "years": span_years(tga_out),
            "points": fmt_pts(tga_out),
        },
        "reserves": {
            "label": "지급준비금", "unit": "$T", "kind": "t_from_b", "freq": "주간",
            "start": res_out[0][0], "end": res_out[-1][0], "years": span_years(res_out),
            "points": fmt_pts(res_out),
        },
        "m2_level": {
            "label": "M2 총액", "unit": "$T", "kind": "t_from_b", "freq": "월간",
            "start": m2_level_out[0][0], "end": m2_level_out[-1][0], "years": span_years(m2_level_out),
            "points": fmt_pts(m2_level_out),
        },
    }
    series["sofr_iorb"]["source_note"] = (
        "SOFR 출시 2018-04-03부터. IORB(2021-07-29~) 이전 구간은 FRED IOER로 연결"
        + (f" (IOER 대체 ~{ioer_used_until})" if ioer_used_until else "")
    )

    data_as_of = max(
        [m["as_of"] for m in metrics.values() if m.get("as_of")] or [today]
    )

    out = {
        "meta": {
            "title": "💧 유동성 레이더",
            "generated_kst": now.strftime("%Y-%m-%d %H:%M KST"),
            "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "data_as_of": data_as_of,
            "errors": errors,
            "history": "각 계열의 공식 시작일부터 전체 구간(다운샘플: 최근 1년 원본 · 1~3년 주간 말일 · 3년 초과 월간 말일). 가짜·보간 값 없음.",
            "notes": (
                "순유동성 = 연준 총자산(WALCL) − 재무부 일반계좌 주간 평균(WTREGEN) − 역레포(RRPONTSYD). "
                "모든 값은 공식 무료 출처(FRED·NY Fed·Treasury Fiscal Data)에서 수집하며, 조회 실패 시 직전 검증값을 유지하고 지연 배지를 표시합니다. "
                "SOFR−IORB의 2021-07-29 이전 구간은 IORB 대신 FRED IOER 기준입니다."
            ),
        },
        "overall": {
            "score": r1(overall_score),
            "level": overall_level,
            "label": overall_label,
            "summary": summary,
            "weights": weights,
            "items": [
                {
                    "key": k,
                    "name": metrics[k]["name"],
                    "score": metrics[k]["score"],
                    "level": metrics[k]["level"],
                }
                for k in ["net_liquidity", "reserves", "sofr_iorb", "on_rrp", "tga", "m2", "fed_assets"]
            ],
        },
        "metrics": metrics,
        "series": series,
        "recessions": recessions,
        "insights": insights,
    }
    return out


def usd_b(v: float) -> str:
    return f"{v:,.1f}B"


def build_summary(m: dict, level: int) -> str:
    net = m["net_liquidity"]
    sp = m["sofr_iorb"]
    res = m["reserves"]
    rrp = m["on_rrp"]
    bits = []
    bits.append(f"순유동성 ${net['value_b'] / 1000:.2f}T (2년 범위 {net['pctile_2y']:.0f}%)")
    bits.append(f"SOFR−IORB {sp['spread_bp']:+.1f}bp")
    if res["below_3t"]:
        bits.append(f"지급준비금 ${res['value_t']:.3f}T로 $3T 아래")
    if rrp["warning"]:
        bits.append(f"역레포 완충재 ${rrp['value_b']:.2f}B로 소진")
    return " · ".join(bits)


def build_insights(m: dict, overall_score: float, overall_level: int) -> list[dict]:
    out: list[dict] = []
    net = m["net_liquidity"]
    m2 = m["m2"]
    fa = m["fed_assets"]
    tga = m["tga"]
    rrp = m["on_rrp"]
    res = m["reserves"]
    sp = m["sofr_iorb"]

    pct = net["pctile_2y"]
    if pct >= 70:
        pos = "2년 범위 위쪽"
    elif pct >= 40:
        pos = "2년 범위 중간"
    else:
        pos = "2년 범위 아래쪽"
    d4 = net["chg_4w_b"]
    dir4 = f"4주간 +${abs(d4):,.1f}B 늘며" if d4 >= 0 else f"4주간 −${abs(d4):,.1f}B 줄며"
    out.append({
        "tone": "good" if net["level"] >= 4 else ("warn" if net["level"] <= 2 else "info"),
        "icon": "💧",
        "title": "순유동성 — 시장에 실제 풀린 돈",
        "text": (
            f"${net['value_b'] / 1000:.2f}T로 {pos}({pct:.0f}%)에 있고, {dir4} "
            f"{'완화' if d4 >= 0 else '긴축'} 방향입니다. 연준 총자산에서 TGA와 역레포를 뺀 값이라 "
            "\"돈 총량\"보다 체감 유동성에 가깝습니다."
        ),
    })

    # M2 vs 실질 유동성
    if m2.get("yoy_pct") is not None:
        yoy = m2["yoy_pct"]
        diff_txt = ""
        if yoy > 0 and net["chg_4w_b"] < 0:
            diff_txt = "M2는 늘어도 TGA·역레포로 돈이 빨려 들어가 순유동성은 줄고 있어 체감이 팍팍할 수 있습니다."
        elif yoy > 0 and res["below_3t"]:
            diff_txt = "통화량은 늘어도 은행 준비금이 $3T 아래면 자금이 대형 기관·국채로 쏠려 체감이 팍팍할 수 있습니다."
        elif yoy > 0:
            diff_txt = "통화량 증가가 실물·시장 유동성으로 이어지는 흐름입니다."
        else:
            diff_txt = "통화량이 줄고 있어 유동성 측면에서 부담 요인입니다."
        out.append({
            "tone": "good" if yoy >= 4 else ("warn" if yoy < 0 else "info"),
            "icon": "🪙",
            "title": f"왜 M2가 늘어도 팍팍할까 — M2 +{yoy:.1f}% YoY",
            "text": (
                f"M2는 ${m2['value_t']:.2f}T로 전년 대비 {yoy:+.2f}%입니다. {diff_txt} "
                "M2는 '총량', 순유동성·준비금·레포는 '배관'이라 둘을 같이 봐야 합니다."
            ),
        })

    # ON RRP cushion
    if rrp["warning"]:
        out.append({
            "tone": "bad",
            "icon": "🛢️",
            "title": f"역레포 완충재 소진 — ${rrp['value_b']:.2f}B",
            "text": (
                f"역레포 잔고가 ${rrp['value_b']:.2f}B로 $50B 경고선 아래입니다. "
                "그동안 TGA·국채 발행 충격을 흡수해 주던 완충재가 바닥나, 이제 작은 자금 변동도 SOFR을 흔들 수 있습니다."
            ),
        })
    else:
        out.append({
            "tone": "good" if rrp["level"] >= 4 else "info",
            "icon": "🛢️",
            "title": f"역레포 완충재 ${rrp['value_b']:.1f}B",
            "text": (
                f"역레포 잔고 ${rrp['value_b']:.1f}B ({rrp['zone']}). "
                "잔고가 둥글수록 단기 자금 충격을 흡수할 여유가 큽니다. $50B 아래면 경고입니다."
            ),
        })

    # Reserves
    if res["below_3t"]:
        out.append({
            "tone": "warn" if res["value_t"] >= 2.8 else "bad",
            "icon": "🏦",
            "title": f"은행 지급준비금 ${res['value_t']:.3f}T — $3T 아래",
            "text": (
                f"준비금이 $3T 경계선 아래(${res['value_t']:.3f}T)입니다. 4주 변화 {res['chg_4w_b']:+,.1f}B. "
                "너무 낮아지면 은행 간 자금 거래가 뻣뻣해지고 SOFR이 IORB를 웃돌 수 있어 QT 지속 여부를 봐야 합니다."
            ),
        })
    else:
        out.append({
            "tone": "good" if res["level"] >= 4 else "info",
            "icon": "🏦",
            "title": f"은행 지급준비금 ${res['value_t']:.3f}T — $3T 위",
            "text": (
                f"준비금이 $3T 경계선 위(${res['value_t']:.3f}T, 4주 {res['chg_4w_b']:+,.1f}B)로 아직 여유가 있습니다."
            ),
        })

    # SOFR-IORB
    bp = sp["spread_bp"]
    srf_txt = (
        f"상설레포(SRF) 최근 이용 ${sp['srf_accepted_b']:,.1f}B ({sp['srf_date'][5:] if sp.get('srf_date') else '—'})."
        if sp.get("srf_accepted_b") is not None else "상설레포(SRF) 자료 없음."
    )
    if bp >= 8:
        tone, state = "bad", "단기 자금이 꽤 빡빡합니다"
    elif bp >= 3:
        tone, state = "warn", "약한 압력이 있습니다"
    elif bp > -3:
        tone, state = "info", "중립 구간입니다"
    else:
        tone, state = "good", "자금이 넉넉합니다"
    out.append({
        "tone": tone,
        "icon": "🚰",
        "title": f"SOFR − IORB = {bp:+.1f}bp",
        "text": (
            f"SOFR {sp['sofr']:.2f}% − IORB {sp['iorb']:.2f}% = {bp:+.1f}bp → {state}. "
            f"플러스(+)면 단기 자금이 IORB보다 비싸게 거래된다는 뜻이고, 10bp 이상이면 경계입니다. {srf_txt}"
            + (f" EFFR {sp['effr']:.2f}%." if sp.get("effr") is not None else "")
        ),
    })

    # TGA + Fed assets (combined)
    tga_dir = "감소 → 유동성 공급 요인" if tga["chg_4w_b"] <= 0 else "증가 → 유동성 흡수 요인"
    out.append({
        "tone": "good" if tga["level"] >= 4 else ("warn" if tga["level"] <= 2 else "info"),
        "icon": "🏛️",
        "title": f"TGA ${tga['value_b']:,.1f}B · 연준 총자산 ${fa['value_t']:.2f}T ({fa['trend']})",
        "text": (
            f"TGA 주간 평균 ${tga['value_b']:,.1f}B (4주 {tga['chg_4w_b']:+,.1f}B, {tga_dir})"
            + (f", 일별 마감 ${tga['daily_value_b']:,.1f}B ({tga['daily_as_of'][5:]})" if tga.get("daily_value_b") is not None else "")
            + f". 연준 총자산은 4주 {fa['chg_4w_b']:+,.1f}B, 13주 {fa['chg_13w_pct']:+.2f}% — {fa['trend']}."
        ),
    })

    return out


# ─────────────────────────── 원자료 수집 ───────────────────────────


def collect_fred(errors: list[str]) -> dict[str, list[tuple[str, float]]]:
    fred: dict[str, list[tuple[str, float]]] = {}
    for sid in FRED_IDS:
        try:
            rows = fred_csv(sid)
            if not rows:
                raise RuntimeError("empty")
            fred[sid] = rows
        except Exception as e:  # noqa: BLE001
            errors.append(f"FRED {sid}: {type(e).__name__}: {e}")
    return fred


def collect_nyfed(errors: list[str]) -> dict:
    out: dict = {}
    try:
        d = json.loads(fetch(NYFED_SOFR).decode("utf-8"))
        r = d["refRates"][0]
        out["sofr_ny"] = {"date": r["effectiveDate"], "rate": r["percentRate"]}
    except Exception as e:  # noqa: BLE001
        errors.append(f"NY Fed SOFR: {type(e).__name__}: {e}")
    try:
        d = json.loads(fetch(NYFED_EFFR).decode("utf-8"))
        r = d["refRates"][0]
        out["effr"] = {
            "date": r["effectiveDate"],
            "rate": r["percentRate"],
            "target_from": r.get("targetRateFrom"),
            "target_to": r.get("targetRateTo"),
        }
    except Exception as e:  # noqa: BLE001
        errors.append(f"NY Fed EFFR: {type(e).__name__}: {e}")
    try:
        d = json.loads(fetch(NYFED_SRF).decode("utf-8"))
        ops = d["repo"]["operations"]
        # 가장 최근 영업일의 1일물 레포 결과 (results)
        ops = [o for o in ops if o.get("auctionStatus") == "Results"]
        ops.sort(key=lambda o: (o.get("operationDate", ""), o.get("operationId", "")))
        # 날짜별 합산 대신 최신 operation 하나(보통 하루 1건)
        last = ops[-1]
        rate = None
        for det in last.get("details", []):
            if det.get("percentOfferingRate") is not None:
                rate = det["percentOfferingRate"]
                break
        out["srf"] = {
            "date": last.get("operationDate"),
            "accepted_b": round(last.get("totalAmtAccepted", 0) / 1e9, 3),
            "submitted_b": round(last.get("totalAmtSubmitted", 0) / 1e9, 3),
            "rate": rate,
        }
    except Exception as e:  # noqa: BLE001
        errors.append(f"NY Fed SRF: {type(e).__name__}: {e}")
    return out


def collect_tga_daily(errors: list[str]) -> dict:
    try:
        d = json.loads(fetch(TREASURY_TGA).decode("utf-8"))
        rows = d.get("data", [])
        for r in rows:
            # Closing Balance 행은 close_today_bal 이 null 이고 open_today_bal 에 마감값이 실린다
            v = r.get("close_today_bal")
            if v in (None, "null", ""):
                v = r.get("open_today_bal")
            if v in (None, "null", ""):
                continue
            return {"date": r["record_date"], "value_m": float(v)}
        errors.append("Treasury TGA: 마감잔고 행 없음")
    except Exception as e:  # noqa: BLE001
        errors.append(f"Treasury TGA: {type(e).__name__}: {e}")
    return {}


def main() -> int:
    errors: list[str] = []
    old = None
    if os.path.exists(DATA_PATH):
        try:
            with open(DATA_PATH, "r", encoding="utf-8") as f:
                old = json.load(f)
        except Exception:  # noqa: BLE001
            old = None

    fred = collect_fred(errors)
    ny = collect_nyfed(errors)
    tga_daily = collect_tga_daily(errors)

    # 실패한 계열은 직전 파일의 원천 값이 없으므로, 필수 계열이 빠지면 직전 파일 유지
    required = ["WALCL", "WTREGEN", "RRPONTSYD", "M2SL", "WRESBAL", "SOFR", "IORB"]  # IOER는 있어야 좋지만 없으면 2021-07 이후만 표시
    missing = [k for k in required if k not in fred]
    if missing and old is not None:
        # 직전 data를 유지하되 meta.errors 만 갱신
        old.setdefault("meta", {})
        old["meta"]["errors"] = errors + [f"필수 계열 누락({', '.join(missing)}) — 직전 검증값 유지"]
        old["meta"]["last_attempt_kst"] = datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")
        with open(DATA_PATH, "w", encoding="utf-8") as f:
            json.dump(old, f, ensure_ascii=False, separators=(",", ":"))
        print("missing series, kept previous data:", missing)
        return 0

    payload = {"fred": fred, **ny, "tga_daily": tga_daily}

    # 개별 지표 조회 실패 시 직전 값 유지 (계열 단위)
    try:
        out = build(payload, old)
    except Exception as e:  # noqa: BLE001
        errors.append(f"build: {type(e).__name__}: {e}")
        if old is not None:
            old.setdefault("meta", {})
            old["meta"]["errors"] = errors + ["계산 실패 — 직전 검증값 유지"]
            old["meta"]["last_attempt_kst"] = datetime.now(KST).strftime("%Y-%m-%d %H:%M KST")
            with open(DATA_PATH, "w", encoding="utf-8") as f:
                json.dump(old, f, ensure_ascii=False, separators=(",", ":"))
            print("build failed, kept previous:", e)
            return 0
        raise

    out["meta"]["errors"] = errors
    os.makedirs(os.path.dirname(DATA_PATH), exist_ok=True)
    tmp = DATA_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, DATA_PATH)

    ov = out["overall"]
    print(f"OK generated_kst={out['meta']['generated_kst']} overall={ov['score']} L{ov['level']} {ov['label']}")
    for k, mm in out["metrics"].items():
        print(f"  {k}: level={mm['level']} score={mm['score']} as_of={mm['as_of']} stale={mm['stale']}")
    print(f"  errors={errors}")
    print(f"  json bytes={os.path.getsize(DATA_PATH):,}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
