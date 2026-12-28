/* 💧 유동성 레이더 — 프론트엔드 (웹앱·피클 미니앱 공용, 외부 의존성 없음) */
(function () {
  "use strict";

  var MODE = window.__LR_MODE__ || "web";
  var DATA_URL = "data/liquidity.json";
  var API_URL = "api/load";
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
    }
  };

  var state = {
    data: null,
    chart: "net_liquidity",
    range: 2,
    fromCache: false,
    lastLoaded: 0,
    refreshing: false
  };
  var chartGeom = null;
  var pointerBound = false;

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
    var app = $("app");
    if (!app) return;
    if (!data || !data.metrics || !data.overall) {
      app.innerHTML = '<div class="loading">데이터 형식이 올바르지 않습니다. 새로고침(↻)을 눌러 주세요.</div>';
      return;
    }
    state.data = data;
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
    html += '<section class="sec"><h2 class="sec-h">📈 시계열 추이 <span class="hint">손가락으로 문질러 값 확인</span></h2>' +
      '<div class="controls" role="tablist" aria-label="차트 지표 선택">' +
      Object.keys(CH).map(function (k) {
        return '<button class="seg-btn' + (state.chart === k ? " on" : "") + '" data-chart="' + k + '" role="tab" aria-selected="' +
          (state.chart === k) + '">' + esc(CH[k].short) + '</button>';
      }).join("") + '</div>' +
      '<div class="controls" aria-label="기간 선택">' +
      '<button class="seg-btn small' + (state.range === 1 ? " on" : "") + '" data-range="1">1년</button>' +
      '<button class="seg-btn small' + (state.range === 2 ? " on" : "") + '" data-range="2">2년</button>' +
      '</div>' +
      '<div class="chart-card"><div class="chart-head"><span class="chart-title" id="chart-title">' + esc(CH[state.chart].title) + '</span>' +
      '<span class="chart-last" id="chart-last"></span></div>' +
      '<div class="chart-wrap" id="chart-wrap"></div>' +
      '<div class="chart-foot" id="chart-foot">' + esc(CH[state.chart].foot) + '</div></div></section>';

    // 푸터
    html += '<footer class="foot"><b>데이터 출처</b><ul>' +
      '<li>FRED (Federal Reserve Bank of St. Louis) — WALCL · WTREGEN · RRPONTSYD · M2SL · WRESBAL · SOFR · IORB</li>' +
      '<li>Federal Reserve H.4.1 / H.6 — <a href="https://www.federalreserve.gov/releases/h41/" target="_blank" rel="noopener">H.4.1</a> · ' +
      '<a href="https://www.federalreserve.gov/releases/h6/" target="_blank" rel="noopener">H.6</a></li>' +
      '<li>NY Fed Markets API — <a href="https://markets.newyorkfed.org/" target="_blank" rel="noopener">markets.newyorkfed.org</a> (SOFR · EFFR · SRF · ON RRP)</li>' +
      '<li>US Treasury Fiscal Data — <a href="https://fiscaldata.treasury.gov/" target="_blank" rel="noopener">fiscaldata.treasury.gov</a> (TGA 일별 마감잔고)</li>' +
      '</ul><p>' + esc(meta.notes || "") + '</p>' +
      '<p>※ 투자 조언이 아닌 참고용 지표입니다. 각 지표의 기준일(발표 시점)을 확인하세요. 이 화면은 GitHub Actions가 매일 08:30 KST에 자동 갱신합니다.</p></footer>';

    app.innerHTML = html;
    app.classList.remove("fade-in");
    void app.offsetWidth;
    app.classList.add("fade-in");

    renderChart(false);
    if (!pointerBound) bindChartPointer();
  }

  // ───────────────────────── 차트 ─────────────────────────
  function seriesSlice(series, range) {
    var pts = series.points.slice();
    if (range === 1 && pts.length) {
      var last = new Date(pts[pts.length - 1][0] + "T00:00:00Z").getTime();
      var cut = last - 365 * 86400000;
      pts = pts.filter(function (p) { return new Date(p[0] + "T00:00:00Z").getTime() >= cut; });
    }
    return pts;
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

  function renderChart(onlyUpdateHead) {
    var wrap = $("chart-wrap");
    if (!wrap || !state.data) return;
    var key = state.chart;
    var spec = CH[key];
    var series = state.data.series && state.data.series[key];
    var lastEl = $("chart-last");
    if (!series || !series.points || !series.points.length) {
      wrap.innerHTML = '<div class="loading">시계열 데이터가 없습니다.</div>';
      chartGeom = null;
      return;
    }
    var kind = series.kind;
    var range = state.range;
    var pts = seriesSlice(series, range);
    var lastV = series.points[series.points.length - 1][1];
    if (lastEl) {
      lastEl.innerHTML = fmtVal(kind, lastV) + '<small>' +
        (key === "net_liquidity" ? "최신 " + shortDate(series.points[series.points.length - 1][0])
          : (key === "m2_yoy" ? "최신 " + shortDate(series.points[series.points.length - 1][0]).slice(0, 7)
            : "최신 " + shortDate(series.points[series.points.length - 1][0]))) + '</small>';
    }
    var titleEl = $("chart-title");
    if (titleEl) titleEl.textContent = spec.title;
    var footEl = $("chart-foot");
    if (footEl) footEl.textContent = spec.foot + " · " + (range === 1 ? "최근 1년" : "최근 2년");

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
    // x 라벨 4개
    for (i = 0; i <= 3; i++) {
      var tt = x0 + (x1 - x0) * i / 3;
      var lx = X(tt);
      var d = new Date(tt);
      var yy = String(d.getUTCFullYear()).slice(2);
      var mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      var dd = String(d.getUTCDate()).padStart(2, "0");
      var lab = range === 1 ? (mm + "." + dd) : (yy + "." + mm);
      var anc = i === 0 ? "start" : (i === 3 ? "end" : "middle");
      s += '<text x="' + lx.toFixed(1) + '" y="' + (H - 7) + '" text-anchor="' + anc +
        '" fill="#8ea2bd" font-size="10.5" font-family="JetBrains Mono, monospace">' + lab + '</text>';
    }

    s += '<path d="' + area + '" fill="url(#gArea)"/>';
    s += '<path d="' + line + '" fill="none" stroke="' + spec.color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>';
    // 마지막 점
    var lpx = px[px.length - 1], lpy = py[py.length - 1];
    s += '<circle cx="' + lpx.toFixed(1) + '" cy="' + lpy.toFixed(1) + '" r="4" fill="' + spec.color + '" stroke="#07101f" stroke-width="2"/>';
    // 크로스헤어(숨김)
    s += '<line id="ch-cross" x1="0" y1="' + pad.t + '" x2="0" y2="' + baseY + '" stroke="#cbd5e1" stroke-width="1" stroke-dasharray="3 3" opacity="0"/>';
    s += '<circle id="ch-dot" cx="0" cy="0" r="4.5" fill="#fff" stroke="' + spec.color + '" stroke-width="2" opacity="0"/>';

    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H +
      '" role="img" aria-label="' + esc(spec.title) + ' 시계열 차트" style="max-width:100%;height:auto;display:block">' + s + '</svg>';

    wrap.innerHTML = svg + '<div class="chart-tip" id="chart-tip"></div>';

    chartGeom = {
      W: W, H: H, pad: pad,
      px: px, py: py, xs: xs, ys: ys, dates: pts.map(function (p) { return p[0]; }),
      kind: kind, color: spec.color
    };
    if (onlyUpdateHead) return;
  }

  function bindChartPointer() {
    var wrap = $("chart-wrap");
    if (!wrap) return;
    pointerBound = true;

    function show(e) {
      if (!chartGeom) return;
      var svg = wrap.querySelector("svg");
      var tip = $("chart-tip");
      if (!svg || !tip) return;
      var r = svg.getBoundingClientRect();
      if (!r.width) return;
      var cx = e.clientX != null ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : null);
      if (cx == null) return;
      var x = (cx - r.left) * (chartGeom.W / r.width);
      var best = 0, bd = Infinity, i, d;
      for (i = 0; i < chartGeom.px.length; i++) {
        d = Math.abs(chartGeom.px[i] - x);
        if (d < bd) { bd = d; best = i; }
      }
      var px = chartGeom.px[best], py = chartGeom.py[best];
      var cross = svg.querySelector("#ch-cross");
      var dot = svg.querySelector("#ch-dot");
      if (cross) { cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("opacity", "1"); }
      if (dot) { dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("opacity", "1"); }
      var scale = r.width / chartGeom.W;
      var leftCss = Math.max(52, Math.min(r.width - 52, px * scale));
      var topCss = py * scale;
      tip.style.left = leftCss + "px";
      tip.style.top = topCss + "px";
      tip.innerHTML = '<b>' + esc(fmtVal(chartGeom.kind, chartGeom.ys[best])) + '</b><span>' + esc(chartGeom.dates[best]) + '</span>';
      tip.classList.add("show");
    }
    function hide() {
      var tip = $("chart-tip");
      if (tip) tip.classList.remove("show");
      var svg = wrap.querySelector("svg");
      if (svg) {
        var cross = svg.querySelector("#ch-cross"), dot = svg.querySelector("#ch-dot");
        if (cross) cross.setAttribute("opacity", "0");
        if (dot) dot.setAttribute("opacity", "0");
      }
    }
    wrap.addEventListener("pointermove", function (e) {
      if (e.pointerType === "mouse" || e.buttons || e.pressure > 0 || e.pointerType === "touch") show(e);
    });
    wrap.addEventListener("pointerdown", show);
    wrap.addEventListener("pointerleave", hide);
    wrap.addEventListener("pointerup", function (e) { if (e.pointerType === "mouse") hide(); });
    wrap.addEventListener("pointercancel", hide);
  }

  // ───────────────────────── 데이터 로딩 ─────────────────────────
  function loadFromSource() {
    if (MODE === "mini") {
      return fetch(API_URL, { cache: "no-store" }).then(function (r) {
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

  function boot() {
    var app = $("app");
    state.lastLoaded = Date.now();

    if (MODE === "mini" && window.initialData && window.initialData.metrics) {
      render(window.initialData);
      return;
    }
    if (MODE === "mini" && window.initialData && window.initialData.error) {
      // 백엔드가 캐시도 없이 실패한 경우
      app.innerHTML = '<div class="loading">데이터를 불러오지 못했습니다.<br>' + esc(window.initialData.error) +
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
        app.innerHTML = '<div class="loading">데이터를 불러오지 못했습니다.<br>(' + esc(e.message) +
          ')<br><br>네트워크를 확인하고 새로고침해 주세요.</div>' +
          '<div style="text-align:center"><button class="seg-btn" data-act="refresh">↻ 다시 시도</button></div>';
      }
    });
  }

  // ───────────────────────── 이벤트 ─────────────────────────
  document.addEventListener("click", function (e) {
    var t = e.target.closest ? e.target.closest("button") : null;
    if (!t) return;
    if (t.getAttribute("data-act") === "refresh") { refresh(false); return; }
    var ck = t.getAttribute("data-chart");
    if (ck) {
      if (state.chart === ck) return;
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
      var rv = parseInt(rg, 10);
      if (state.range === rv) return;
      state.range = rv;
      var rb = document.querySelectorAll("[data-range]");
      for (var j = 0; j < rb.length; j++) {
        rb[j].classList.toggle("on", parseInt(rb[j].getAttribute("data-range"), 10) === rv);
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
