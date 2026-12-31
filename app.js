/* 💧 유동성 레이더 — 프론트엔드 (웹앱·피클 미니앱 공용, 외부 의존성 없음) */
(function () {
  "use strict";

  var MODE = window.__LR_MODE__ || "web";
  var DATA_URL = "data/liquidity.json";
  var API_URL = "api/load";
  var FULL_URL = "api/full";
  var LS_KEY = "lr_last_data_v1";

  var LV_COLORS = { 1: "#ef4444", 2: "#f97316", 3: "#eab308", 4: "#84cc16", 5: "#10b981" };
  var LV_LABELS = { 1: "매우 긴축", 2: "주의", 3: "중립", 4: "완화", 5: "풍부" };
  var TONE_CLASS = { good: "tone-good", warn: "tone-warn", bad: "tone-bad", info: "tone-info" };

  var CH = {
    net_liquidity: {
      title: "순유동성 (연준 총자산 − TGA − ON RRP)",
      short: "순유동성",
      color: "#38bdf8",
      foot: "주간 · Fed H.4.1 (WALCL·WTREGEN) + NY Fed ON RRP (RRPONTSYD · FRED)"
    },
    sofr_iorb: {
      title: "SOFR − IORB 스프레드",
      short: "SOFR−IORB",
      color: "#f59e0b",
      foot: "일별 (bp) · NY Fed SOFR · Fed IORB (FRED). 0 위 = 단기 자금 압력"
    },
    on_rrp: {
      title: "역레포 (ON RRP) 잔고",
      short: "ON RRP",
      color: "#a78bfa",
      foot: "일별 ($B) · NY Fed (RRPONTSYD · FRED)"
    },
    m2_yoy: {
      title: "M2 통화량 전년 대비 (YoY)",
      short: "M2 YoY",
      color: "#34d399",
      foot: "월별 (%) · Fed H.6 (M2SL · FRED)"
    },
    fed_assets: {
      title: "연준 총자산 (WALCL) — QE / QT 추세",
      short: "연준 총자산",
      color: "#60a5fa",
      foot: "주간 ($T) · Fed H.4.1 (WALCL · FRED)"
    },
    tga: {
      title: "재무부 일반계좌 (TGA) — 주간 평균",
      short: "TGA",
      color: "#f472b6",
      foot: "주간 ($B) · Fed H.4.1 (WTREGEN · FRED) · 높을수록 유동성 흡수"
    },
    reserves: {
      title: "은행 지급준비금 (WRESBAL)",
      short: "지급준비금",
      color: "#2dd4bf",
      foot: "주간 ($T) · Fed H.4.1 (WRESBAL · FRED) · $3T 경계선"
    },
    m2_level: {
      title: "M2 통화량 총액 (M2SL)",
      short: "M2 총액",
      color: "#a3e635",
      foot: "월별 ($T) · Fed H.6 (M2SL · FRED)"
    }
  };

  var state = {
    data: null,
    chart: "net_liquidity",
    range: "12",
    fromCache: false,
    lastLoaded: 0,
    refreshing: false
  };
  var chartGeom = null;
  var pointerBound = false;
  var chartPin = { active: false, pinned: false, idx: -1 };
  var RECESS = [];

  var RANGES = [
    { key: 1, label: "1개월" },
    { key: 3, label: "3개월" },
    { key: 6, label: "6개월" },
    { key: 12, label: "1년" },
    { key: 36, label: "3년" },
    { key: 60, label: "5년" },
    { key: 120, label: "10년" },
    { key: 240, label: "20년" },
    { key: 360, label: "30년" },
    { key: "all", label: "전체" }
  ];

  function rangeInfo(key) {
    for (var i = 0; i < RANGES.length; i++) {
      if (String(RANGES[i].key) === String(key)) return RANGES[i];
    }
    return RANGES[3];
  }

  // ───────────────────────── 유틸 ─────────────────────────
  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function n1(v) { return Number(v).toLocaleString("en-US", { maximumFractionDigits: 1, minimumFractionDigits: 1 }); }
  function n2(v) { return Number(v).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }); }

  function signedB(v) {
    var s = v > 0 ? "+" : (v < 0 ? "−" : "");
    return s + "$" + n1(Math.abs(v)) + "B";
  }
  function signedPct(v) {
    var s = v > 0 ? "+" : (v < 0 ? "−" : "");
    return s + Math.abs(v).toFixed(2) + "%";
  }
  function signedBp(v) {
    var s = v > 0 ? "+" : (v < 0 ? "−" : "");
    return s + Math.abs(v).toFixed(1) + "bp";
  }
  function shortDate(d) { return d ? String(d).slice(0, 10) : "—"; }
  function usdT(fromB) { return "$" + (fromB / 1000).toFixed(2) + "T"; }

  function fmtVal(kind, v) {
    if (kind === "t_from_b") return usdT(v);
    if (kind === "bp") return signedBp(v);
    if (kind === "b") return "$" + v.toFixed(2) + "B";
    if (kind === "pct") return (v > 0 ? "+" : (v < 0 ? "−" : "")) + Math.abs(v).toFixed(1) + "%";
    return String(v);
  }
  function fmtAxis(kind, v) {
    if (kind === "t_from_b") return "$" + (v / 1000).toFixed(2) + "T";
    if (kind === "bp") return (v > 0 ? "+" : (v < 0 ? "−" : "")) + Math.abs(v).toFixed(0) + "bp";
    if (kind === "b") return "$" + (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)) + "B";
    if (kind === "pct") return (v > 0 ? "+" : (v < 0 ? "−" : "")) + Math.abs(v).toFixed(1) + "%";
    return String(v);
  }

  function chip(text, cls) {
    return '<span class="chip' + (cls ? " " + cls : "") + '">' + text + '</span>';
  }

  function gauge(level, extraCls) {
    var lv = Math.max(1, Math.min(5, level || 3));
    var segs = "", lbl = "", i;
    for (i = 1; i <= 5; i++) {
      segs += '<i class="seg' + (i <= lv ? " on" : "") + (i === lv ? " cur" : "") +
        '" style="--seg:' + LV_COLORS[i] + '"></i>';
    }
    for (i = 1; i <= 5; i++) {
      lbl += '<span' + (i === lv ? ' class="cur"' : '') + '>' + LV_LABELS[i] + '</span>';
    }
    return '<div class="g5' + (extraCls ? " " + extraCls : "") + '" role="img" aria-label="5단계 중 ' + lv + '단계 ' +
      LV_LABELS[lv] + '"><div class="bar">' + segs + '</div><div class="lbl">' + lbl + '</div></div>';
  }

  function rangeBar(pct, leftTxt, midTxt, rightTxt, tickPct) {
    var p = Math.max(0, Math.min(100, pct));
    return '<div class="range"><div class="range-wrap"><div class="range-track">' +
      '<div class="fill" style="width:' + p.toFixed(1) + '%"></div>' +
      (tickPct != null ? '<div class="tick" style="left:' + tickPct + '%"></div>' : '') +
      '<div class="mark" style="left:' + p.toFixed(1) + '%"></div>' +
      '</div></div><div class="range-lbl"><span>' + leftTxt + '</span><span class="mid">' + midTxt +
      '</span><span>' + rightTxt + '</span></div></div>';
  }

  function mHead(m) {
    var color = LV_COLORS[m.level] || LV_COLORS[3];
    return '<div class="m-head"><div><div class="m-name">' + esc(m.name) + '</div>' +
      '<div class="m-sub">' + esc(m.sub) + '</div></div>' +
      '<span class="lv-pill" style="--c:' + color + '"><i></i>' + esc(m.level_label) + '</span></div>';
  }

  function mFoot(m) {
    var stale = m.stale
      ? '<span class="stale-badge">⚠ 기준일 지연</span>'
      : (m.age_days != null ? '<span>' + m.age_days + '일 전</span>' : "");
    return '<div class="m-foot"><span class="asof">기준 ' + esc(shortDate(m.as_of)) + '</span>' + stale +
      '<span class="src">' + esc(m.source) + '</span></div>';
  }

  // ───────────────────────── 지표 카드 ─────────────────────────
  function cardNet(m) {
    var d1 = m.chg_1w_b, d4 = m.chg_4w_b;
    var html = '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">$' + (m.value_b / 1000).toFixed(3) + '</span><span class="m-unit">T</span></div>' +
      '<div class="m-chips">' + chip("1주 " + signedB(d1), d1 >= 0 ? "up" : "down") +
      chip("4주 " + signedB(d4), d4 >= 0 ? "up" : "down") + chip("순유동성", "plain") + '</div>' +
      rangeBar(m.pctile_2y, usdT(m.min_2y_b), "2년 범위 " + Math.round(m.pctile_2y) + "%", usdT(m.max_2y_b)) +
      gauge(m.level) + mFoot(m) + '</article>';
    return html;
  }

  function cardM2(m) {
    var yoy = m.yoy_pct;
    var cls = yoy == null ? "warn" : (yoy >= 3 ? "up" : (yoy < 0 ? "down" : "plain"));
    return '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">$' + n2(m.value_t) + '</span><span class="m-unit">T</span></div>' +
      '<div class="m-chips">' + chip("YoY " + (yoy == null ? "—" : signedPct(yoy)), cls) +
      chip("전년 동월 대비", "plain") + '</div>' +
      gauge(m.level) + mFoot(m) + '</article>';
  }

  function cardFedAssets(m) {
    return '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">$' + n2(m.value_t) + '</span><span class="m-unit">T</span></div>' +
      '<div class="m-chips">' + chip("1주 " + signedB(m.chg_1w_b), m.chg_1w_b >= 0 ? "up" : "down") +
      chip("4주 " + signedB(m.chg_4w_b), m.chg_4w_b >= 0 ? "up" : "down") +
      chip("13주 " + (m.chg_13w_pct >= 0 ? "+" : "−") + Math.abs(m.chg_13w_pct).toFixed(2) + "%", m.chg_13w_pct >= 0 ? "up" : "down") +
      chip(esc(m.trend), "strong") + '</div>' +
      gauge(m.level) + mFoot(m) + '</article>';
  }

  function cardTga(m) {
    var d1 = m.chg_1w_b, d4 = m.chg_4w_b;
    // TGA 감소 = 유동성 공급(긍정 → up), 증가 = 흡수(부정 → down)
    var impact = d4 <= 0 ? "up" : "down";
    var daily = "";
    if (m.daily_value_b != null) {
      daily = chip("일별 마감 $" + n1(m.daily_value_b) + "B (" + String(m.daily_as_of || "").slice(5) + ")",
        m.daily_stale ? "warn" : "plain");
    }
    return '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">$' + n1(m.value_b) + '</span><span class="m-unit">B</span>' +
      '<span class="m-val-note">주간 평균</span></div>' +
      '<div class="m-chips">' + chip("1주 " + signedB(d1), d1 <= 0 ? "up" : "down") +
      chip("4주 " + signedB(d4), impact) + daily +
      chip(d4 <= 0 ? "감소 → 유동성 공급" : "증가 → 유동성 흡수", impact) + '</div>' +
      gauge(m.level) + mFoot(m) + '</article>';
  }

  function cardOnRrp(m) {
    var d1 = m.chg_1w_b, d4 = m.chg_4w_b;
    // 역레포 증가 = 완충재 축적(긍정 → up)
    var alert = m.warning
      ? '<div class="alert">⚠ <span>완충재 소진 경고 — 잔고가 <b>$50B</b> 경고선 아래입니다. TGA·국채 발행 충격을 흡수할 여유가 거의 없습니다.</span></div>'
      : "";
    return '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">$' + n2(m.value_b) + '</span><span class="m-unit">B</span></div>' +
      '<div class="m-chips">' + chip("1주 " + signedB(d1), d1 >= 0 ? "up" : "down") +
      chip("4주 " + signedB(d4), d4 >= 0 ? "up" : "down") + chip(esc(m.zone), m.warning ? "warn" : "plain") + '</div>' +
      alert + gauge(m.level) + mFoot(m) + '</article>';
  }

  function cardReserves(m) {
    var lo = 2.6, hi = 3.4;
    var pct = (m.value_t - lo) / (hi - lo) * 100;
    var tick = (3.0 - lo) / (hi - lo) * 100;
    var alert = m.below_3t
      ? '<div class="alert warn">▼ <span>$3T 경계선 <b>아래</b> (' + m.value_t.toFixed(3) + 'T). 준비금 희소성 위험을 봐야 합니다.</span></div>'
      : "";
    return '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">$' + m.value_t.toFixed(3) + '</span><span class="m-unit">T</span></div>' +
      '<div class="m-chips">' + chip("1주 " + signedB(m.chg_1w_b), m.chg_1w_b >= 0 ? "up" : "down") +
      chip("4주 " + signedB(m.chg_4w_b), m.chg_4w_b >= 0 ? "up" : "down") +
      chip(m.below_3t ? "$3T 아래 ▼" : "$3T 위 ▲", m.below_3t ? "warn" : "up") + '</div>' +
      alert + rangeBar(pct, "$2.6T", m.below_3t ? "$3T 경계선 아래" : "$3T 경계선 위", "$3.4T", tick) +
      gauge(m.level) + mFoot(m) + '</article>';
  }

  function cardSpread(m) {
    var spread = m.spread_bp;
    var cls = spread >= 8 ? "down" : (spread >= 3 ? "warn" : (spread < -3 ? "up" : "plain"));
    var srfCls = m.srf_accepted_b != null && m.srf_accepted_b > 0 ? "warn" : "plain";
    var srf = m.srf_accepted_b == null ? "" :
      chip("SRF $" + n1(m.srf_accepted_b) + "B (" + String(m.srf_date || "").slice(5) + ")", srfCls);
    var target = (m.target_from != null && m.target_to != null)
      ? chip("목표 " + n2(m.target_from) + "–" + n2(m.target_to) + "%", "plain") : "";
    var effr = m.effr != null ? chip("EFFR " + n2(m.effr) + "%", "plain") : "";
    return '<article class="mcard" style="--c:' + LV_COLORS[m.level] + '">' + mHead(m) +
      '<div class="m-val-row"><span class="m-val">' + (spread >= 0 ? "+" : "−") + Math.abs(spread).toFixed(1) + '</span><span class="m-unit">bp</span>' +
      '<span class="m-val-note">SOFR ' + n2(m.sofr) + '% − IORB ' + n2(m.iorb) + '%</span></div>' +
      '<div class="m-chips">' + effr + target + srf + chip("0 위 = 자금 압력", "plain") + '</div>' +
      gauge(m.level) + mFoot(m) + '</article>';
  }

  // ───────────────────────── 전체 렌더 ─────────────────────────
  function render(data) {
    var view = $("view") || $("app");
    if (!view) return;
    if (!data || !data.metrics || !data.overall) {
      view.innerHTML = '<div class="loading">데이터 형식이 올바르지 않습니다. 새로고침(↻)을 눌러 주세요.</div>';
      return;
    }
    state.data = data;
    RECESS = data.recessions || [];
    var meta = data.meta || {};
    var ov = data.overall;
    var m = data.metrics;
    var color = LV_COLORS[ov.level] || LV_COLORS[3];
    var errors = meta.errors || [];

    var html = "";

    // 헤더
    html += '<header class="top"><div class="title-row"><h1>💧 유동성 레이더</h1>' +
      '<button class="refresh" data-act="refresh" aria-label="새로고침" title="새로고침">↻</button></div>' +
      '<p class="sub">미국 화폐 유동성 일일 점검 대시보드</p>' +
      '<div class="meta-line">' +
      '<span class="meta-pill">갱신 <b>' + esc(meta.generated_kst || "—") + '</b></span>' +
      '<span class="meta-pill">데이터 기준 <b>' + esc(meta.data_as_of || "—") + '</b></span>' +
      (state.fromCache ? '<span class="meta-pill warn">오프라인 저장본</span>' : '') +
      (errors.length ? '<span class="meta-pill warn">일부 조회 실패 ' + errors.length + '건</span>' : '') +
      '</div>';
    if (errors.length) {
      html += '<div class="error-bar"><b>수집 경고:</b> ' + errors.map(esc).join(" / ") +
        '<br>누락된 값은 직전 검증값을 유지했거나 표시하지 않았습니다. 임의 숫자로 채우지 않습니다.</div>';
    }
    html += '</header>';

    // 종합 카드
    html += '<section class="hero fade-in" style="--c:' + color + '">' +
      '<div class="hero-kicker">종합 유동성 — 7개 지표 가중 평균</div>' +
      '<div class="hero-label">' + esc(ov.label) + '</div>' +
      '<div class="hero-score">유동성 점수 <b>' + n1(ov.score) + '</b> / 100</div>' +
      gauge(ov.level) +
      '<div class="hero-summary">' + esc(ov.summary || "") + '</div>' +
      '<div class="hero-items">' + (ov.items || []).map(function (it) {
        return '<span class="hpill" style="--c:' + (LV_COLORS[it.level] || LV_COLORS[3]) + '"><i></i>' +
          esc(it.name) + ' <b>' + n1(it.score) + '</b></span>';
      }).join("") + '</div></section>';

    // 해석 카드
    html += '<section class="sec"><h2 class="sec-h">💡 한눈에 해석 <span class="hint">쉬운 말로 지금 상태</span></h2>' +
      '<div class="insights">' + (data.insights || []).map(function (ins) {
        var tc = TONE_CLASS[ins.tone] || "tone-info";
        return '<article class="insight ' + tc + '"><div class="insight-head"><span class="insight-ico">' +
          esc(ins.icon || "•") + '</span><h3>' + esc(ins.title) + '</h3></div><p>' + esc(ins.text) + '</p></article>';
      }).join("") + '</div></section>';

    // 핵심 지표
    html += '<section class="sec"><h2 class="sec-h">📊 핵심 지표 <span class="hint">색이 초록 쪽일수록 유동성 여유 · 빨강은 경계</span></h2>' +
      '<div class="mgrid">' +
      cardNet(m.net_liquidity) + cardReserves(m.reserves) + cardSpread(m.sofr_iorb) +
      cardOnRrp(m.on_rrp) + cardTga(m.tga) + cardFedAssets(m.fed_assets) + cardM2(m.m2) +
      '</div></section>';

    // 차트
    html += '<section class="sec"><h2 class="sec-h">📈 시계열 추이 <span class="hint">탭·드래그로 값 확인 — 손을 떼도 고정</span></h2>' +
      '<div class="controls chart-controls" role="tablist" aria-label="차트 지표 선택">' +
      Object.keys(CH).map(function (k) {
        return '<button class="seg-btn' + (state.chart === k ? " on" : "") + '" data-chart="' + k + '" role="tab" aria-selected="' +
          (state.chart === k) + '">' + esc(CH[k].short) + '</button>';
      }).join("") + '</div>' +
      '<div class="controls range-controls" aria-label="기간 선택">' +
      RANGES.map(function (r) {
        return '<button class="seg-btn small' + (String(state.range) === String(r.key) ? " on" : "") + '" data-range="' + r.key + '">' + r.label + '</button>';
      }).join("") +
      '</div>' +
      '<div class="chart-card"><div class="chart-head"><span class="chart-title" id="chart-title">' + esc(CH[state.chart].title) + '</span>' +
      '<span class="chart-last" id="chart-last"></span></div>' +
      '<div class="chart-note" id="chart-note" hidden></div>' +
      '<div class="chart-wrap" id="chart-wrap"></div>' +
      '<div class="chart-foot" id="chart-foot">' + esc(CH[state.chart].foot) + '</div></div></section>';

    // 푸터(데이터 출처 · 링크)는 index.html의 정적 마크업을 그대로 두고, 여기서는 meta.notes만 채운다.
    var footNotes = $("footNotes");
    if (footNotes) footNotes.textContent = meta.notes || "";

    view.innerHTML = html;
    view.classList.remove("fade-in");
    void view.offsetWidth;
    view.classList.add("fade-in");

    renderChart(false);
    // render()는 #view를 통째로 다시 그려 #chart-wrap이 새 요소가 되므로 매번 다시 연결한다
    pointerBound = false;
    bindChartPointer();
  }

  // ───────────────────────── 차트 ─────────────────────────
  function cutMs(lastStr, months) {
    var p = String(lastStr).slice(0, 10).split("-");
    var y = parseInt(p[0], 10), m = parseInt(p[1], 10) - 1, d = parseInt(p[2], 10);
    var ty = y, tm = m - months;
    while (tm < 0) { tm += 12; ty -= 1; }
    var lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    return Date.UTC(ty, tm, Math.min(d, lastDay));
  }

  function seriesSlice(series, rangeKey) {
    var all = (series && series.points) || [];
    var out = { pts: all, monthly: false, extended: false, windowStart: null, dataStart: all.length ? all[0][0] : null };
    if (!all.length) return out;
    var t0 = new Date(all[0][0] + "T00:00:00Z").getTime();
    var tn = new Date(all[all.length - 1][0] + "T00:00:00Z").getTime();
    var avgGap = all.length > 1 ? (tn - t0) / (all.length - 1) : 0;
    out.monthly = series.freq === "월간" || (!series.freq && avgGap > 28 * 86400000);
    if (String(rangeKey) === "all") { out.windowStart = t0; return out; }
    var months = parseInt(rangeKey, 10) || 12;
    var cut = cutMs(all[all.length - 1][0], months);
    out.windowStart = cut;
    var pts = all.filter(function (p) { return new Date(p[0] + "T00:00:00Z").getTime() >= cut; });
    if (out.monthly && pts.length < 3 && all.length > pts.length) {
      pts = all.slice(Math.max(0, all.length - 3));
      out.extended = true;
    }
    out.pts = pts;
    return out;
  }

  function ymStartMs(ym) {
    var p = String(ym).split("-");
    return Date.UTC(parseInt(p[0], 10), parseInt(p[1], 10) - 1, 1);
  }
  function ymNextMs(ym) {
    var p = String(ym).split("-");
    return Date.UTC(parseInt(p[0], 10), parseInt(p[1], 10), 1);
  }
  function inRecession(dateStr) {
    var ym = String(dateStr).slice(0, 7);
    for (var i = 0; i < RECESS.length; i++) {
      if (ym >= RECESS[i][0] && ym <= RECESS[i][1]) return true;
    }
    return false;
  }

  function niceScale(min, max, target) {
    if (!isFinite(min) || !isFinite(max)) { min = 0; max = 1; }
    if (min === max) { max = min + 1; }
    var span = max - min;
    var raw = span / target;
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var norm = raw / mag;
    var step = (norm < 1.5 ? 1 : (norm < 3 ? 2 : (norm < 7 ? 5 : 10))) * mag;
    var lo = Math.floor(min / step) * step;
    var hi = Math.ceil(max / step) * step;
    var ticks = [];
    for (var v = lo; v <= hi + step * 1e-6; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
    return { lo: lo, hi: hi, ticks: ticks, step: step };
  }

  function renderChart() {
    var wrap = $("chart-wrap");
    if (!wrap || !state.data) return;
    chartPin.active = false; chartPin.pinned = false; chartPin.idx = -1;
    var key = state.chart;
    var spec = CH[key];
    var series = state.data.series && state.data.series[key];
    var lastEl = $("chart-last");
    var noteEl = $("chart-note");
    var footEl = $("chart-foot");
    if (!series || !series.points || !series.points.length) {
      wrap.innerHTML = '<div class="loading">시계열 데이터가 없습니다.</div>';
      if (noteEl) { noteEl.hidden = true; noteEl.textContent = ""; }
      chartGeom = null;
      return;
    }
    var kind = series.kind;
    var rangeKey = state.range;
    var ri = rangeInfo(rangeKey);
    var sl = seriesSlice(series, rangeKey);
    var pts = sl.pts;
    var lastP = series.points[series.points.length - 1];
    if (lastEl) {
      lastEl.innerHTML = fmtVal(kind, lastP[1]) + '<small>최신 ' +
        (sl.monthly ? shortDate(lastP[0]).slice(0, 7) : shortDate(lastP[0])) + '</small>';
    }
    var titleEl = $("chart-title");
    if (titleEl) titleEl.textContent = spec.title;

    var firstDate = pts[0][0], lastDate = pts[pts.length - 1][0];
    if (footEl) {
      footEl.textContent = spec.foot + " · " + (String(rangeKey) === "all" ? "전체 구간" : "최근 " + ri.label) +
        " (" + shortDate(firstDate) + " ~ " + shortDate(lastDate) +
        ", " + pts.length + "포인트) · 회색 음영: 미국 경기침체(NBER·USREC)";
    }

    // 안내 1줄 (제공 구간 · 월간 지표 최소 포인트 · IOER 대체 구간)
    var notes = [];
    if (sl.extended) {
      var a = firstDate.slice(0, 7).split("-"), b = lastDate.slice(0, 7).split("-");
      var spanM = (parseInt(b[0], 10) - parseInt(a[0], 10)) * 12 + (parseInt(b[1], 10) - parseInt(a[1], 10)) + 1;
      notes.push("월간 지표 — 최근 " + spanM + "개월(" + pts.length + "포인트) 표시");
    } else if (sl.windowStart != null && new Date(sl.dataStart + "T00:00:00Z").getTime() > sl.windowStart + 86400000) {
      notes.push("제공 시작: " + sl.dataStart.slice(0, 7) + " (약 " + Number(series.years || 0).toFixed(1) + "년) — 실제 제공 구간만 표시");
    } else if (String(rangeKey) === "all") {
      notes.push("제공 시작: " + firstDate.slice(0, 7) + " (약 " + Number(series.years || 0).toFixed(1) + "년) · 전체 구간");
    }
    if (key === "sofr_iorb" && series.ioer_until && firstDate <= series.ioer_until) {
      notes.push("※ " + series.ioer_until.slice(0, 7) + " 이전은 IORB 대신 IOER 기준");
    }
    if (noteEl) {
      noteEl.textContent = notes.join(" · ");
      noteEl.hidden = !notes.length;
    }

    var W = Math.max(280, Math.round(wrap.clientWidth || 340));
    var H = W < 430 ? 206 : 236;
    var pad = { l: 52, r: 14, t: 14, b: 24 };
    var pw = W - pad.l - pad.r;
    var ph = H - pad.t - pad.b;
    var xs = [], ys = [], i;
    for (i = 0; i < pts.length; i++) {
      xs.push(new Date(pts[i][0] + "T00:00:00Z").getTime());
      ys.push(pts[i][1]);
    }
    var x0 = xs[0], x1 = xs[xs.length - 1];
    var ymin = Math.min.apply(null, ys), ymax = Math.max.apply(null, ys);
    if (kind === "bp") {
      if (ymin > 0 && ymin < 15) ymin = 0;
      if (ymax < 0 && ymax > -15) ymax = 0;
    }
    var sc = niceScale(ymin, ymax, 4);
    var ylo = sc.lo, yhi = sc.hi;
    function X(t) { return pad.l + (t - x0) / ((x1 - x0) || 1) * pw; }
    function Y(v) { return pad.t + (1 - (v - ylo) / ((yhi - ylo) || 1)) * ph; }

    var px = [], py = [];
    for (i = 0; i < pts.length; i++) { px.push(X(xs[i])); py.push(Y(ys[i])); }

    var baseY = pad.t + ph;
    var line = "";
    for (i = 0; i < px.length; i++) {
      line += (i ? "L" : "M") + px[i].toFixed(1) + " " + py[i].toFixed(1);
    }
    var area = line + "L" + px[px.length - 1].toFixed(1) + " " + baseY + "L" + px[0].toFixed(1) + " " + baseY + "Z";

    var s = "";
    s += '<defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="' + spec.color + '" stop-opacity="0.30"/>' +
      '<stop offset="1" stop-color="' + spec.color + '" stop-opacity="0"/></linearGradient></defs>';

    // 경기침체 음영 (배경 레이어 — 데이터 선 뒤쪽, 현재 x축 범위와 겹치는 구간만)
    for (i = 0; i < RECESS.length; i++) {
      var rs = ymStartMs(RECESS[i][0]), re = ymNextMs(RECESS[i][1]);
      if (re <= x0 || rs >= x1) continue;
      var bx1 = X(Math.max(rs, x0)), bx2 = X(Math.min(re, x1));
      if (bx2 - bx1 < 0.6) continue;
      if (bx2 - bx1 < 2) { var mid = (bx1 + bx2) / 2; bx1 = Math.max(pad.l, mid - 1); bx2 = Math.min(W - pad.r, bx1 + 2); }
      s += '<rect class="rec-band" x="' + bx1.toFixed(1) + '" y="' + pad.t + '" width="' + (bx2 - bx1).toFixed(1) +
        '" height="' + ph + '" fill="#94a3b8" fill-opacity="0.13" data-rec="' + RECESS[i][0] + '~' + RECESS[i][1] + '"/>';
    }

    // y 그리드 (깔끔한 눈금)
    for (i = 0; i < sc.ticks.length; i++) {
      var v = sc.ticks[i];
      var gy = Y(v);
      s += '<line x1="' + pad.l + '" y1="' + gy.toFixed(1) + '" x2="' + (W - pad.r) + '" y2="' + gy.toFixed(1) +
        '" stroke="#1c2c47" stroke-width="1"/>';
      s += '<text x="' + (pad.l - 6) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" fill="#8ea2bd" font-size="10.5" font-family="JetBrains Mono, monospace">' +
        esc(fmtAxis(kind, v)) + '</text>';
    }
    // 0선 (스프레드)
    if (kind === "bp" && ylo < 0 && yhi > 0) {
      var gz = Y(0);
      s += '<line x1="' + pad.l + '" y1="' + gz.toFixed(1) + '" x2="' + (W - pad.r) + '" y2="' + gz.toFixed(1) +
        '" stroke="#64748b" stroke-width="1" stroke-dasharray="4 4"/>';
      s += '<text x="' + (W - pad.r - 2) + '" y="' + (gz - 4).toFixed(1) + '" text-anchor="end" fill="#94a3b8" font-size="10" font-family="JetBrains Mono, monospace">0</text>';
    }

    // x 라벨 4개 — 월간/장기 구간은 실제 포인트 위치에 표시
    var rnum = parseInt(rangeKey, 10) || 0;
    var labYearOnly = String(rangeKey) === "all" || rnum >= 240;
    var labMd = !sl.monthly && rnum <= 6;
    function fmtXLab(t) {
      var d = new Date(t);
      var yyyy = String(d.getUTCFullYear());
      var yy = yyyy.slice(2);
      var mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      var dd = String(d.getUTCDate()).padStart(2, "0");
      if (labYearOnly) return yyyy;
      if (labMd) return mm + "." + dd;
      return yy + "." + mm;
    }
    if (sl.monthly) {
      var npt = pts.length;
      var idxs = [];
      [0, Math.round((npt - 1) / 3), Math.round(2 * (npt - 1) / 3), npt - 1].forEach(function (ix) {
        if (idxs.indexOf(ix) === -1) idxs.push(ix);
      });
      for (i = 0; i < idxs.length; i++) {
        var ix = idxs[i];
        var ancM = i === 0 ? "start" : (i === idxs.length - 1 ? "end" : "middle");
        s += '<text x="' + px[ix].toFixed(1) + '" y="' + (H - 7) + '" text-anchor="' + ancM +
          '" fill="#8ea2bd" font-size="10.5" font-family="JetBrains Mono, monospace">' + fmtXLab(xs[ix]) + '</text>';
      }
    } else {
      for (i = 0; i <= 3; i++) {
        var tt = x0 + (x1 - x0) * i / 3;
        var lx = X(tt);
        var anc = i === 0 ? "start" : (i === 3 ? "end" : "middle");
        s += '<text x="' + lx.toFixed(1) + '" y="' + (H - 7) + '" text-anchor="' + anc +
          '" fill="#8ea2bd" font-size="10.5" font-family="JetBrains Mono, monospace">' + fmtXLab(tt) + '</text>';
      }
    }

    s += '<path d="' + area + '" fill="url(#gArea)"/>';
    s += '<path d="' + line + '" fill="none" stroke="' + spec.color + '" stroke-width="1" stroke-linejoin="round" stroke-linecap="round"/>';

    // 데이터 포인트 마커 — 드문 시리즈(주간 1개월·월간 등)는 점을 선명히 표시
    var nPts = pts.length;
    var avgPx = nPts > 1 ? pw / (nPts - 1) : 0;
    var showDots = nPts > 1 && avgPx >= 16;
    if (showDots) {
      s += '<g class="pt-dots">';
      for (i = 0; i < nPts - 1; i++) {
        s += '<circle cx="' + px[i].toFixed(1) + '" cy="' + py[i].toFixed(1) + '" r="3" fill="' + spec.color +
          '" stroke="#07101f" stroke-width="1.4"/>';
      }
      s += '</g>';
    }

    // 마지막 점
    var lpx = px[px.length - 1], lpy = py[py.length - 1];
    s += '<circle cx="' + lpx.toFixed(1) + '" cy="' + lpy.toFixed(1) + '" r="4" fill="' + spec.color + '" stroke="#07101f" stroke-width="2"/>';
    // 크로스헤어(숨김)
    s += '<line id="ch-cross" x1="0" y1="' + pad.t + '" x2="0" y2="' + baseY + '" stroke="#cbd5e1" stroke-width="1" stroke-dasharray="3 3" opacity="0"/>';
    s += '<circle id="ch-dot" cx="0" cy="0" r="4.5" fill="#fff" stroke="' + spec.color + '" stroke-width="2" opacity="0"/>';

    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H +
      '" role="img" aria-label="' + esc(spec.title) + ' 시계열 차트" style="max-width:100%;height:auto;display:block">' + s + '</svg>';

    wrap.innerHTML = svg + '<div class="chart-tip" id="chart-tip" role="status"></div>';

    chartGeom = {
      W: W, H: H, pad: pad,
      px: px, py: py, xs: xs, ys: ys, dates: pts.map(function (p) { return p[0]; }),
      kind: kind, color: spec.color, key: key, monthly: sl.monthly,
      ioer_until: series.ioer_until || null
    };
  }

  // ── 툴팁 고정: 탭/클릭한 지점에 말풍선 고정, 드래그하면 따라 움직이고 손을 떼면 그 자리에 고정 ──
  function nearestIndex(clientX) {
    var wrap = $("chart-wrap");
    if (!wrap || !chartGeom) return -1;
    var svg = wrap.querySelector("svg");
    if (!svg) return -1;
    var r = svg.getBoundingClientRect();
    if (!r.width) return -1;
    var x = (clientX - r.left) * (chartGeom.W / r.width);
    var best = 0, bd = Infinity, i, d;
    for (i = 0; i < chartGeom.px.length; i++) {
      d = Math.abs(chartGeom.px[i] - x);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  function paintTip(idx, pinned) {
    var wrap = $("chart-wrap");
    if (!wrap || !chartGeom || idx < 0) return;
    var svg = wrap.querySelector("svg");
    var tip = $("chart-tip");
    if (!svg || !tip) return;
    var r = svg.getBoundingClientRect();
    if (!r.width) return;
    var sx = r.width / chartGeom.W, sy = r.height / chartGeom.H;
    var px = chartGeom.px[idx], py = chartGeom.py[idx];
    var cross = svg.querySelector("#ch-cross");
    var dot = svg.querySelector("#ch-dot");
    if (cross) { cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("opacity", "1"); }
    if (dot) { dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("opacity", "1"); }
    var tags = "";
    if (chartGeom.key === "sofr_iorb" && chartGeom.ioer_until && chartGeom.dates[idx] <= chartGeom.ioer_until) {
      tags += ' <i class="tip-tag ioer">IOER 기준</i>';
    }
    if (inRecession(chartGeom.dates[idx])) {
      tags += ' <i class="tip-tag rec">경기침체</i>';
    }
    var dateTxt = chartGeom.monthly ? String(chartGeom.dates[idx]).slice(0, 7) : chartGeom.dates[idx];
    tip.innerHTML = '<div class="tip-main"><b>' + esc(fmtVal(chartGeom.kind, chartGeom.ys[idx])) + '</b>' +
      '<span>' + esc(dateTxt) + tags + '</span></div>' +
      '<button type="button" class="chart-tip-x" aria-label="말풍선 닫기">×</button>';
    tip.classList.add("show");
    // 고정된 말풍선만 터치/클릭을 받는다(호버 미리보기가 마우스 포인터·탭을 가로채지 않도록)
    tip.classList.toggle("pin", !!pinned);
    // 390px 좌우 가장자리를 절대 벗어나지 않게 클램핑(flip/clamp)
    var wrapW = wrap.clientWidth, wrapH = wrap.clientHeight;
    var tipW = tip.offsetWidth, tipH = tip.offsetHeight;
    var pxCss = px * sx, pyCss = py * sy;
    var left = pxCss - tipW / 2;
    left = Math.max(4, Math.min(wrapW - tipW - 4, left));
    var top = pyCss - tipH - 12;
    if (top < 2) top = pyCss + 14;
    top = Math.max(2, Math.min(wrapH - tipH - 2, top));
    if (wrapW - tipW - 4 < 4) left = 4;
    tip.style.left = left + "px";
    tip.style.top = top + "px";
    chartPin.active = true;
    chartPin.idx = idx;
    if (pinned != null) chartPin.pinned = !!pinned;
  }

  function hideChartTip() {
    chartPin.active = false; chartPin.pinned = false; chartPin.idx = -1;
    var wrap = $("chart-wrap");
    var tip = $("chart-tip");
    if (tip) { tip.classList.remove("show"); tip.classList.remove("pin"); }
    if (wrap) {
      var svg = wrap.querySelector("svg");
      if (svg) {
        var cross = svg.querySelector("#ch-cross"), dot = svg.querySelector("#ch-dot");
        if (cross) cross.setAttribute("opacity", "0");
        if (dot) dot.setAttribute("opacity", "0");
      }
    }
  }

  function bindChartPointer() {
    var wrap = $("chart-wrap");
    if (!wrap) return;
    pointerBound = true;
    var drag = null;

    wrap.addEventListener("pointerdown", function (e) {
      if (!chartGeom) return;
      if (e.target && e.target.closest && e.target.closest(".chart-tip")) {
        // 고정된 말풍선 본체를 다시 탭하면 해제(× 버튼은 아래 click 핸들러가 처리)
        if (!e.target.closest(".chart-tip-x")) hideChartTip();
        return;
      }
      if (e.pointerType === "mouse" && e.button !== 0) return;
      var idx = nearestIndex(e.clientX);
      if (idx < 0) return;
      var wasSame = chartPin.pinned && chartPin.idx === idx;
      drag = {
        id: e.pointerId, startX: e.clientX, moved: false, toggle: wasSame,
        prev: { active: chartPin.active, idx: chartPin.idx, pinned: chartPin.pinned }
      };
      try { wrap.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      paintTip(idx, true);
      if (e.cancelable) e.preventDefault();
    });

    wrap.addEventListener("pointermove", function (e) {
      if (!chartGeom) return;
      if (drag) {
        if (e.pointerId !== drag.id) return;
        if (Math.abs(e.clientX - drag.startX) > 4) drag.moved = true;
        if (drag.moved) {
          var idx = nearestIndex(e.clientX);
          if (idx >= 0) paintTip(idx, true);
        }
        return;
      }
      // 마우스 호버는 고정 전 미리보기만 (손을 떼면/벗어나면 사라짐)
      if (e.pointerType === "mouse" && !chartPin.pinned) {
        var i = nearestIndex(e.clientX);
        if (i >= 0) paintTip(i, false);
      }
    });

    function endDrag(e, cancelled) {
      if (!drag) return;
      if (e.pointerId != null && e.pointerId !== drag.id) return;
      var d = drag;
      drag = null;
      try { wrap.releasePointerCapture(d.id); } catch (err) { /* ignore */ }
      if (cancelled) {
        // 페이지 스크롤 등으로 취소되면 누르기 전 상태로 복원
        if (d.prev.active && d.prev.idx >= 0) paintTip(d.prev.idx, d.prev.pinned);
        else hideChartTip();
        return;
      }
      if (!d.moved && d.toggle) hideChartTip();  // 같은 지점 재터치 → 해제
      // 그 외에는 손을 떼도 마지막 지점에 고정 유지
    }
    wrap.addEventListener("pointerup", function (e) { endDrag(e, false); });
    wrap.addEventListener("pointercancel", function (e) { endDrag(e, true); });

    wrap.addEventListener("pointerleave", function (e) {
      if (e.pointerType === "mouse" && !drag && !chartPin.pinned) hideChartTip();
    });
  }

  // ───────────────────────── 데이터 로딩 ─────────────────────────
  function loadFromSource() {
    if (MODE === "mini") {
      // initialData(api/load)는 64KB 한도 때문에 요약 + 기본 시계열만 담고,
      // 8개 전체 시계열은 api/full 에서 받는다 (새로고침·탭 복귀 때도 동일).
      return fetch(FULL_URL, { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
    }
    return fetch(DATA_URL + "?t=" + Date.now(), { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  function saveCache(data) {
    if (MODE !== "web") return;
    try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (e) { /* ignore */ }
  }
  function readCache() {
    if (MODE !== "web") return null;
    try {
      var raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function toast(msg, isErr) {
    var t = document.createElement("div");
    t.className = "toast" + (isErr ? " err" : "");
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add("show"); }, 10);
    setTimeout(function () { t.classList.remove("show"); setTimeout(function () { t.remove(); }, 250); }, 2200);
  }

  function refresh(silent) {
    if (state.refreshing) return;
    state.refreshing = true;
    var btn = document.querySelector('[data-act="refresh"]');
    if (btn) btn.classList.add("spin");
    loadFromSource().then(function (data) {
      state.fromCache = false;
      state.lastLoaded = Date.now();
      render(data);
      saveCache(data);
      if (!silent) toast("최신 데이터로 갱신했습니다");
    }).catch(function (e) {
      if (!silent) toast("불러오지 못했습니다 (" + e.message + ")", true);
    }).then(function () {
      state.refreshing = false;
      var b2 = document.querySelector('[data-act="refresh"]');
      if (b2) b2.classList.remove("spin");
    });
  }

  function seriesComplete(data) {
    if (!data || !data.series) return false;
    return Object.keys(CH).every(function (k) {
      return data.series[k] && data.series[k].points && data.series[k].points.length;
    });
  }

  function sameSummary(a, b) {
    if (!a || !b) return false;
    return JSON.stringify(a.overall) === JSON.stringify(b.overall) &&
      JSON.stringify(a.metrics) === JSON.stringify(b.metrics) &&
      JSON.stringify(a.insights) === JSON.stringify(b.insights) &&
      JSON.stringify(a.meta) === JSON.stringify(b.meta) &&
      JSON.stringify(a.recessions) === JSON.stringify(b.recessions);
  }

  function boot() {
    var view = $("view") || $("app");
    state.lastLoaded = Date.now();

    if (MODE === "mini" && window.initialData && window.initialData.metrics) {
      var initData = window.initialData;
      // 1) initialData(요약·지표 + 기본 시계열)로 화면을 즉시 그린다
      render(initData);
      // 2) 8개 전체 시계열은 백그라운드에서 api/full 로 받아 조용히 채운다
      if (!seriesComplete(initData)) {
        loadFromSource().then(function (data) {
          if (!data || !data.metrics || !data.series) return;
          state.lastLoaded = Date.now();
          if (state.data && sameSummary(state.data, data) && seriesComplete(data)) {
            // 요약·카드는 그대로 두고 state.data.series만 교체해 현재 차트를 다시 그린다
            state.fromCache = false;
            state.data.series = data.series;
            renderChart();
          } else {
            state.fromCache = false;
            render(data);
          }
        }).catch(function () { /* 저장본(요약 + 기본 차트) 유지 */ });
      }
      return;
    }
    if (MODE === "mini" && window.initialData && window.initialData.error) {
      // 백엔드가 캐시도 없이 실패한 경우
      view.innerHTML = '<div class="loading">데이터를 불러오지 못했습니다.<br>' + esc(window.initialData.error) +
        '<br><br>잠시 후 새로고침(↻)을 눌러 주세요.</div>';
      return;
    }
    loadFromSource().then(function (data) {
      state.fromCache = false;
      render(data);
      saveCache(data);
    }).catch(function (e) {
      var cached = readCache();
      if (cached && cached.metrics) {
        state.fromCache = true;
        render(cached);
      } else {
        view.innerHTML = '<div class="loading">데이터를 불러오지 못했습니다.<br>(' + esc(e.message) +
          ')<br><br>네트워크를 확인하고 새로고침해 주세요.</div>' +
          '<div style="text-align:center"><button class="seg-btn" data-act="refresh">↻ 다시 시도</button></div>';
      }
    });
  }

  // ───────────────────────── 이벤트 ─────────────────────────
  // 차트 바깥 빈 곳 터치/클릭 → 고정된 말풍선 해제
  document.addEventListener("pointerdown", function (e) {
    if (!chartPin.active) return;
    var inWrap = e.target && e.target.closest ? e.target.closest("#chart-wrap") : null;
    if (!inWrap) hideChartTip();
  });

  document.addEventListener("click", function (e) {
    var t = e.target.closest ? e.target.closest("button") : null;
    if (!t) return;
    if (t.classList.contains("chart-tip-x")) { hideChartTip(); return; }
    if (t.getAttribute("data-act") === "refresh") { refresh(false); return; }
    var ck = t.getAttribute("data-chart");
    if (ck) {
      if (state.chart === ck) return;
      hideChartTip();
      state.chart = ck;
      var btns = document.querySelectorAll("[data-chart]");
      for (var i = 0; i < btns.length; i++) {
        var on = btns[i].getAttribute("data-chart") === ck;
        btns[i].classList.toggle("on", on);
        btns[i].setAttribute("aria-selected", on ? "true" : "false");
      }
      renderChart();
      return;
    }
    var rg = t.getAttribute("data-range");
    if (rg) {
      if (String(state.range) === String(rg)) return;
      hideChartTip();
      state.range = String(rg);
      var rb = document.querySelectorAll("[data-range]");
      for (var j = 0; j < rb.length; j++) {
        rb[j].classList.toggle("on", String(rb[j].getAttribute("data-range")) === String(rg));
      }
      renderChart();
    }
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && Date.now() - state.lastLoaded > 5 * 60 * 1000) {
      refresh(true);
    }
  });

  var resizeTimer = null;
  window.addEventListener("resize", function () {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (state.data && $("chart-wrap")) renderChart();
    }, 160);
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
