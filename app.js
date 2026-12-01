/* 黄金行情分析看板 — 纯前端，无需后端，可直接部署在 GitHub Pages */
(() => {
'use strict';

const TF_SEC = { '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const TF_NAME = { '5m': '5 分钟', '15m': '15 分钟', '1h': '1 小时', '4h': '4 小时', '1d': '日线' };
const HIGHER = { '5m': '15m', '15m': '1h', '1h': '4h', '4h': '1d', '1d': '1d' };
const OKX_BAR = { '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1Dutc' };
const TZ = -new Date().getTimezoneOffset() * 60;           // 图表按本地时间显示
const C = { up: '#e0574a', down: '#3e9a5c', gold: '#b07a2a', fib: '#7a6bb0', blue: '#4a5f9e' };

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const S = {
  tf: store.get('gd_tf', '15m'),
  layers: store.get('gd_layers', { signals: true, boll: false, radar: true, trend: true }),
  calib: store.get('gd_calib', true),
  raw: {},            // tf -> 原始 PAXG K 线
  rawAt: {},          // tf -> 拉取时间
  spot: null, spotAt: 0,
  src: '',
  drawMode: null, drawPts: [],
  drawObjs: [],       // 当前图表上的绘图对象
  overlay: [],        // 自动生成的 series / priceLines
};

/* ---------------- 数据 ---------------- */
async function getJSON(url, ms = 8000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

const SOURCES = [
  { name: 'OKX XAUT', pair: 'XAUT/USDT',
    url: tf => `https://www.okx.com/api/v5/market/candles?instId=XAUT-USDT&bar=${{ '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1Dutc' }[tf]}&limit=300`,
    parse: d => d.data.map(k => [+k[0] / 1000, k[1], k[2], k[3], k[4], k[5]]) },
  { name: 'Bybit XAUT', pair: 'XAUT/USDT',
    url: tf => `https://api.bybit.com/v5/market/kline?category=spot&symbol=XAUTUSDT&interval=${{ '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 'D' }[tf]}&limit=300`,
    parse: d => d.result.list.map(k => [+k[0] / 1000, k[1], k[2], k[3], k[4], k[5]]) },
  { name: 'Bitget XAUT', pair: 'XAUT/USDT',
    url: tf => `https://api.bitget.com/api/v2/spot/market/candles?symbol=XAUTUSDT&granularity=${{ '5m': '5min', '15m': '15min', '1h': '1h', '4h': '4h', '1d': '1day' }[tf]}&limit=300`,
    parse: d => d.data.map(k => [+k[0] / 1000, k[1], k[2], k[3], k[4], k[5]]) },
  { name: 'Gate XAUT', pair: 'XAUT/USDT',
    url: tf => `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=XAUT_USDT&interval=${tf}&limit=300`,
    parse: d => d.map(k => [+k[0], k[5], k[3], k[4], k[2], k[6]]) },
  { name: 'Binance PAXG', pair: 'PAXG/USDT',
    url: tf => `https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT&interval=${tf}&limit=300`,
    parse: d => d.map(k => [k[0] / 1000, k[1], k[2], k[3], k[4], k[5]]) },
];
let srcIdx = 0;   // 记住上次成功的数据源
async function fetchKlines(tf) {
  for (let t = 0; t < SOURCES.length; t++) {
    const k = (srcIdx + t) % SOURCES.length, src = SOURCES[k];
    try {
      const rows = src.parse(await getJSON(src.url(tf)));
      if (!rows || rows.length < 30) throw new Error('short');
      srcIdx = k; S.src = src.name; S.pair = src.pair;
      const m = new Map();
      rows.forEach(r => { const b = { time: Math.floor(r[0]), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] };
        if (isFinite(b.open) && isFinite(b.close)) m.set(b.time, b); });
      return [...m.values()].sort((a, b) => a.time - b.time);
    } catch (e) { /* 换下一个源 */ }
  }
  throw new Error('all sources failed');
}

async function fetchSpot() {
  if (Date.now() - S.spotAt < 60000 && S.spot) return S.spot;
  try { const d = await getJSON('https://api.gold-api.com/price/XAU', 6000); if (d && d.price) { S.spot = +d.price; S.spotAt = Date.now(); } }
  catch (e) {}
  return S.spot;
}

async function loadTF(tf, maxAge = 0) {
  if (S.raw[tf] && Date.now() - (S.rawAt[tf] || 0) < maxAge) return S.raw[tf];
  const d = await fetchKlines(tf);
  S.raw[tf] = d; S.rawAt[tf] = Date.now();
  return d;
}

// PAXG 相对现货存在小幅溢价：用最新价差平移，转换为 XAU/USD 近似值
function offset(tf) {
  const base = S.raw[tf || S.tf];
  if (!S.calib || !S.spot || !base || !base.length) return 0;
  const off = S.spot - base[base.length - 1].close;
  return Math.abs(off) < 60 ? off : 0;          // 异常值保护
}
function bars(tf) {
  const r = S.raw[tf]; if (!r) return null; const o = offset(tf);
  return r.map(b => ({ time: b.time + TZ, open: b.open + o, high: b.high + o, low: b.low + o, close: b.close + o, volume: b.volume }));
}

/* ---------------- 指标 ---------------- */
const ema = (v, n) => { const k = 2 / (n + 1); const o = []; let p; v.forEach((x, i) => { p = i ? x * k + p * (1 - k) : x; o.push(p); }); return o; };
function sma(v, n) { const o = []; let s = 0; v.forEach((x, i) => { s += x; if (i >= n) s -= v[i - n]; o.push(i >= n - 1 ? s / n : null); }); return o; }
function boll(c, n = 20, k = 2) {
  const m = sma(c, n); const up = [], lo = [];
  c.forEach((_, i) => { if (m[i] == null) { up.push(null); lo.push(null); return; }
    let s = 0; for (let j = i - n + 1; j <= i; j++) s += (c[j] - m[i]) ** 2; const sd = Math.sqrt(s / n);
    up.push(m[i] + k * sd); lo.push(m[i] - k * sd); });
  return { m, up, lo };
}
function atr(b, n = 14) {
  const tr = b.map((x, i) => i ? Math.max(x.high - x.low, Math.abs(x.high - b[i - 1].close), Math.abs(x.low - b[i - 1].close)) : x.high - x.low);
  const o = []; let p; tr.forEach((x, i) => { p = i < n ? (i ? (p * i + x) / (i + 1) : x) : (p * (n - 1) + x) / n; o.push(p); }); return o;
}
function rsi(c, n = 14) {
  let g = 0, l = 0; const o = [null];
  for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; const up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= n) { g += up / n; l += dn / n; } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; }
    o.push(i < n ? null : 100 - 100 / (1 + g / (l || 1e-9))); }
  return o;
}

/* ---------------- 形态识别 ---------------- */
function detect(b) {
  const n = b.length, A = atr(b), sig = b.map(() => []);
  const tops = [], bots = [];
  for (let i = 2; i < n - 2; i++) {
    const h = b[i].high, l = b[i].low;
    if (h > b[i - 1].high && h > b[i - 2].high && h >= b[i + 1].high && h >= b[i + 2].high) { tops.push(i); sig[i].push({ k: '分型', d: -1 }); }
    if (l < b[i - 1].low && l < b[i - 2].low && l <= b[i + 1].low && l <= b[i + 2].low) { bots.push(i); sig[i].push({ k: '分型', d: 1 }); }
  }
  for (let i = 1; i < n; i++) {
    const p = b[i - 1], c = b[i], a = A[i] || 1;
    const pb = Math.abs(p.close - p.open), cb = Math.abs(c.close - c.open), rg = c.high - c.low;
    const pUp = p.close > p.open, cUp = c.close > c.open;
    // 吞没
    if (!pUp && cUp && c.close >= p.open && c.open <= p.close && cb > 1.1 * pb && cb > 0.6 * a) sig[i].push({ k: '吞没', d: 1 });
    if (pUp && !cUp && c.open >= p.close && c.close <= p.open && cb > 1.1 * pb && cb > 0.6 * a) sig[i].push({ k: '吞没', d: -1 });
    // 孕线
    if (pb > 1.0 * a && cb < 0.4 * pb && Math.max(c.open, c.close) <= Math.max(p.open, p.close) && Math.min(c.open, c.close) >= Math.min(p.open, p.close))
      sig[i].push({ k: '孕线', d: pUp ? -1 : 1 });
    // Pin bar
    if (rg > 0.8 * a) {
      const uw = c.high - Math.max(c.open, c.close), lw = Math.min(c.open, c.close) - c.low;
      if (uw >= 0.6 * rg && cb <= 0.3 * rg) sig[i].push({ k: 'pin', d: -1 });
      else if (lw >= 0.6 * rg && cb <= 0.3 * rg) sig[i].push({ k: 'pin', d: 1 });
    }
  }
  return { A, sig, tops, bots, mw: doubleTopBottom(b, A, tops, bots) };
}

// M 顶 / W 底：最近两个同向分型高度接近 + 中间颈线
function doubleTopBottom(b, A, tops, bots) {
  const n = b.length, a = A[n - 1], out = [];
  const scan = (piv, isTop) => {
    for (let x = piv.length - 1; x >= 1; x--) {
      const i2 = piv[x], i1 = piv[x - 1];
      if (n - 1 - i2 > 40) break;
      if (i2 - i1 < 4 || i2 - i1 > 60) continue;
      const p1 = isTop ? b[i1].high : b[i1].low, p2 = isTop ? b[i2].high : b[i2].low;
      if (Math.abs(p1 - p2) > Math.max(0.8 * a, p1 * 0.0015)) continue;
      let neck = isTop ? Infinity : -Infinity, ni = i1;
      for (let j = i1 + 1; j < i2; j++) {
        if (isTop && b[j].low < neck) { neck = b[j].low; ni = j; }
        if (!isTop && b[j].high > neck) { neck = b[j].high; ni = j; }
      }
      if (Math.abs((p1 + p2) / 2 - neck) < 1.2 * a) continue;
      let broke = -1, invalid = false;
      const ext = isTop ? Math.max(p1, p2) : Math.min(p1, p2);
      for (let j = i2 + 1; j < n; j++) {
        if (isTop ? b[j].close > ext : b[j].close < ext) { invalid = true; break; }
        if (broke < 0 && (isTop ? b[j].close < neck : b[j].close > neck)) broke = j;
      }
      if (invalid) continue;
      out.push({ type: isTop ? 'M' : 'W', i1, i2, ni, p1, p2, neck, broke, second: isTop ? Math.min(p1, p2) : Math.max(p1, p2), ext });
      return;
    }
  };
  scan(tops, true); scan(bots, false);
  return out;
}

// 由最近两个分型连出趋势线
function trendLines(b, tops, bots) {
  const n = b.length, lines = [];
  const mk = (piv, isTop) => {
    if (piv.length < 2) return;
    const i2 = piv[piv.length - 1], i1 = piv[piv.length - 2];
    const p1 = isTop ? b[i1].high : b[i1].low, p2 = isTop ? b[i2].high : b[i2].low;
    const slope = (p2 - p1) / (i2 - i1);
    const at = i => p1 + slope * (i - i1);
    lines.push({ isTop, i1, i2, p1, slope, at, now: at(n - 1) });
  };
  mk(tops, true); mk(bots, false);
  return lines;
}

/* ---------------- 趋势雷达 ---------------- */
function trendOf(b) {
  if (!b || b.length < 60) return null;
  const c = b.map(x => x.close), e20 = ema(c, 20), e50 = ema(c, 50), n = c.length - 1;
  const m = ema(c, 12).map((v, i) => v - ema(c, 26)[i]); const sig = ema(m, 9);
  let s = 0;
  s += e20[n] > e50[n] ? 1 : -1;
  s += c[n] > e20[n] ? 1 : -1;
  s += e20[n] > e20[n - 5] ? 1 : -1;
  s += m[n] - sig[n] > 0 ? 1 : -1;
  return { score: s, dir: s >= 2 ? 1 : s <= -2 ? -1 : 0 };
}
const dirTxt = d => d > 0 ? '向上' : d < 0 ? '向下' : '震荡';

/* ---------------- 操作建议 ---------------- */
function advise(b, D, lines, tf) {
  const n = b.length - 1, last = b[n], a = D.A[n], c = b.map(x => x.close);
  const bb = boll(c), r = rsi(c);
  const t1 = trendOf(b), t2 = trendOf(bars(HIGHER[tf])) || t1;
  const notes = [], tags = [];
  let side = 0, entry, sl, tp, eN = '', sN = '', tN = '';
  const supports = D.bots.map(i => b[i].low), resists = D.tops.map(i => b[i].high);
  const nextSupport = (below) => { const s = supports.filter(p => p < below - 0.3 * a).sort((x, y) => y - x); return s[0]; };
  const nextResist = (above) => { const s = resists.filter(p => p > above + 0.3 * a).sort((x, y) => x - y); return s[0]; };

  const M = D.mw.find(x => x.type === 'M' && x.broke >= 0 && n - x.broke <= 20);
  const W = D.mw.find(x => x.type === 'W' && x.broke >= 0 && n - x.broke <= 20);
  const htfName = HIGHER[tf] === tf ? '' : TF_NAME[HIGHER[tf]];

  if (M && t1.dir <= 0) {
    side = -1; entry = M.neck; eN = '回抽颈线';
    sl = Math.max(M.second + 0.2 * a, entry + 0.6 * a); sN = 'M顶次高点';
    tp = nextSupport(Math.min(entry, last.close)); tN = '下一关键支撑';
    if (!tp || (entry - tp) < (sl - entry)) { tp = entry - (M.ext - M.neck); tN = 'M顶量度目标'; }
    tags.push({ t: 'M顶跌破', d: -1 });
  } else if (W && t1.dir >= 0) {
    side = 1; entry = W.neck; eN = '回踩颈线';
    sl = Math.min(W.second - 0.2 * a, entry - 0.6 * a); sN = 'W底次低点';
    tp = nextResist(Math.max(entry, last.close)); tN = '下一关键阻力';
    if (!tp || (tp - entry) < (entry - sl)) { tp = entry + (W.neck - W.ext); tN = 'W底量度目标'; }
    tags.push({ t: 'W底突破', d: 1 });
  } else if (t1.dir !== 0 && t1.dir === t2.dir) {
    side = t1.dir; const e20 = ema(c, 20)[n];
    if (side > 0) {
      entry = Math.min(last.close, Math.max(e20, last.close - a)); eN = entry < last.close ? '回踩 EMA20' : '现价';
      const s = nextSupport(entry + 0.3 * a); sl = (s && entry - s < 3 * a ? s : entry - 1.5 * a) - 0.2 * a; sN = s ? '前低分型下方' : '1.5 ATR';
      tp = nextResist(Math.max(entry, last.close)); tN = '前高阻力';
      if (!tp || tp - entry < entry - sl) { tp = entry + 2 * (entry - sl); tN = '2R 目标'; }
    } else {
      entry = Math.max(last.close, Math.min(e20, last.close + a)); eN = entry > last.close ? '反抽 EMA20' : '现价';
      const s = nextResist(entry - 0.3 * a); sl = (s && s - entry < 3 * a ? s : entry + 1.5 * a) + 0.2 * a; sN = s ? '前高分型上方' : '1.5 ATR';
      tp = nextSupport(Math.min(entry, last.close)); tN = '前低支撑';
      if (!tp || entry - tp < sl - entry) { tp = entry - 2 * (sl - entry); tN = '2R 目标'; }
    }
  }

  // 说明
  if (htfName) {
    if (t1.dir !== 0 && t1.dir === t2.dir) notes.push(`${TF_NAME[tf]}与${htfName}同向${dirTxt(t1.dir)}，${side ? (side > 0 ? '顺势做多' : '顺势做空') : '等待形态确认'}`);
    else notes.push(`${TF_NAME[tf]}${dirTxt(t1.dir)}、${htfName}${dirTxt(t2.dir)}，方向不一致${side ? '，轻仓' : '，观望为主'}`);
  } else notes.push(`日线趋势${dirTxt(t1.dir)}`);
  if (last.close < bb.lo[n]) notes.push('价格在布林下轨外侧，不宜追低');
  else if (last.close > bb.up[n]) notes.push('价格在布林上轨外侧，不宜追高');
  if (r[n] > 70) notes.push(`RSI ${r[n].toFixed(0)} 超买`); else if (r[n] < 30) notes.push(`RSI ${r[n].toFixed(0)} 超卖`);
  if (side && Math.abs(last.close - entry) > 1.5 * a) notes.push('现价离入场位较远，挂单等待，不追单');

  // 触发信号
  lines.forEach(L => {
    if (L.isTop && last.close > L.now && L.slope <= 0) tags.push({ t: '突破下降趋势线', d: 1 });
    if (!L.isTop && last.close < L.now && L.slope >= 0) tags.push({ t: '跌破上升趋势线', d: -1 });
  });
  D.mw.filter(x => x.broke < 0).forEach(x => tags.push({ t: x.type === 'M' ? 'M顶形成中' : 'W底形成中', d: x.type === 'M' ? -1 : 1 }));
  for (let i = n; i > n - 3 && i >= 0; i--) D.sig[i].forEach(s => { if (s.k !== '分型') tags.push({ t: s.k + (s.d > 0 ? '(多)' : '(空)'), d: s.d }); });

  const risk = side ? Math.abs(entry - sl) : 0;
  return {
    side, entry, sl, tp, eN, sN, tN, notes, tags,
    rr: side ? Math.abs(tp - entry) / risk : null, riskPct: side ? risk / entry * 100 : null,
    support: nextSupport(last.close + 0.3 * a), resist: nextResist(last.close - 0.3 * a),
  };
}

/* ---------------- 图表 ---------------- */
const el = id => document.getElementById(id);
const chart = LightweightCharts.createChart(el('chart'), {
  layout: { background: { color: '#fffdf9' }, textColor: '#8a8580', fontSize: 12 },
  grid: { vertLines: { color: '#f3efe8' }, horzLines: { color: '#f3efe8' } },
  rightPriceScale: { borderVisible: false },
  timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 8, barSpacing: 8 },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  localization: { locale: 'zh-CN', priceFormatter: p => p.toFixed(2) },
  autoSize: true,
});
const candle = chart.addCandlestickSeries({
  upColor: C.up, downColor: C.down, borderVisible: false, wickUpColor: C.up, wickDownColor: C.down,
  priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
});
const lineOpt = { lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false };
const bbS = [chart.addLineSeries({ ...lineOpt, color: '#c9a86a', lineWidth: 1 }),
             chart.addLineSeries({ ...lineOpt, color: '#d9c49a', lineWidth: 1, lineStyle: 2 }),
             chart.addLineSeries({ ...lineOpt, color: '#d9c49a', lineWidth: 1, lineStyle: 2 })];

function clearOverlay() {
  S.overlay.forEach(o => { try { o.series ? chart.removeSeries(o.series) : candle.removePriceLine(o.line); } catch {} });
  S.overlay = [];
}
function segment(points, opt) {
  const s = chart.addLineSeries({ ...lineOpt, ...opt });
  s.setData(points.sort((x, y) => x.time - y.time).filter((p, i, a) => !i || p.time !== a[i - 1].time));
  S.overlay.push({ series: s }); return s;
}
function pLine(price, color, title, style = 2) {
  const l = candle.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title });
  S.overlay.push({ line: l });
}

let lastSig = '';
function render(fit) {
  const b = bars(S.tf); if (!b || b.length < 30) return;
  candle.setData(b);
  const D = detect(b), n = b.length - 1, a = D.A[n];
  const lines = trendLines(b, D.tops, D.bots);

  // 布林带
  const c = b.map(x => x.close), bb = boll(c);
  [bb.m, bb.up, bb.lo].forEach((arr, k) => bbS[k].setData(S.layers.boll ? b.map((x, i) => arr[i] == null ? { time: x.time } : { time: x.time, value: arr[i] }) : []));

  clearOverlay();
  // 信号标记
  const markers = [];
  if (S.layers.signals) {
    const nearPiv = i => [i - 1, i, i + 1].some(j => D.sig[j] && D.sig[j].some(x => x.k === '分型'));
    for (let i = Math.max(0, n - 60); i <= n; i++) {
      const g = D.sig[i].filter(x => x.k === '分型' || x.k === 'pin' || i > n - 15 || nearPiv(i)); if (!g.length) continue;
      [-1, 1].forEach(d => { const t = g.filter(s => s.d === d).map(s => s.k); if (!t.length) return;
        markers.push({ time: b[i].time, position: d < 0 ? 'aboveBar' : 'belowBar', shape: d < 0 ? 'arrowDown' : 'arrowUp', color: d < 0 ? C.down : C.up, text: t.join(' ') }); });
    }
    D.mw.forEach(x => {
      markers.push({ time: b[x.i2].time, position: x.type === 'M' ? 'aboveBar' : 'belowBar', shape: 'circle', color: x.type === 'M' ? C.down : C.up, text: x.type === 'M' ? 'M顶' : 'W底' });
      segment([{ time: b[x.i1].time, value: x.neck }, { time: b[n].time, value: x.neck }], { color: '#d63fb8', lineWidth: 2 });
    });
  }
  markers.sort((x, y) => x.time - y.time);
  candle.setMarkers(markers);

  // 自动趋势线
  if (S.layers.trend) lines.forEach(L => {
    segment([{ time: b[L.i1].time, value: L.p1 }, { time: b[n].time, value: L.now }],
      { color: L.isTop ? '#e0893a' : '#a8742a', lineWidth: 2, lineStyle: L.isTop ? 2 : 0 });
  });

  // 建议
  const adv = advise(b, D, lines, S.tf);
  if (S.layers.signals && adv.side) {
    pLine(adv.entry, '#555', '入场'); pLine(adv.sl, C.up, '止损'); pLine(adv.tp, C.blue, '止盈');
  }
  showAdvice(adv, b[n]);
  showSignals(b, D);
  showQuote(b);
  if (fit) { chart.timeScale().setVisibleLogicalRange({ from: n - 110, to: n + 8 }); }
  redrawDrawings();

  const sigKey = adv.side + adv.tags.map(t => t.t).join();
  if (lastSig && sigKey !== lastSig && adv.side && 'Notification' in window && Notification.permission === 'granted')
    new Notification('黄金看板', { body: `${adv.side > 0 ? '做多' : '做空'} ${adv.entry.toFixed(2)} · ${adv.tags.map(t => t.t).join(' ')}` });
  lastSig = sigKey;
}

const f2 = v => v == null || isNaN(v) ? '—' : v.toFixed(2);
const hhmm = t => { const d = new Date((t - TZ) * 1000); return d.toTimeString().slice(0, 5); };
const mmddhh = t => { const d = new Date((t - TZ) * 1000); return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${d.toTimeString().slice(0, 5)}`; };

function showAdvice(A, lastBar) {
  el('advTime').textContent = hhmm(lastBar.time);
  const s = el('advSide');
  s.textContent = A.side > 0 ? '做多' : A.side < 0 ? '做空' : '观望';
  s.className = 'side ' + (A.side > 0 ? 'long' : A.side < 0 ? 'short' : 'wait');
  el('adviceCard').style.borderColor = A.side > 0 ? '#f0c4be' : A.side < 0 ? '#bfd9c8' : '#e3ddd3';
  if (A.side) {
    el('advEntry').textContent = f2(A.entry); el('advEntryNote').textContent = A.eN;
    el('advSL').textContent = f2(A.sl); el('advSLNote').textContent = A.sN;
    el('advTP').textContent = f2(A.tp); el('advTPNote').textContent = A.tN;
    el('advRR').textContent = A.rr.toFixed(2); el('advRisk').textContent = `风险 ${A.riskPct.toFixed(2)}%`;
  } else {
    el('advEntry').textContent = '—'; el('advEntryNote').textContent = '等待信号';
    el('advSL').textContent = f2(A.support); el('advSLNote').textContent = '下方支撑';
    el('advTP').textContent = f2(A.resist); el('advTPNote').textContent = '上方阻力';
    el('advRR').textContent = '—'; el('advRisk').textContent = '';
  }
  el('advNotes').innerHTML = A.notes.map(t => `<li>${t}</li>`).join('');
  el('advTags').innerHTML = A.tags.length ? A.tags.map(t => `<span class="tag ${t.d > 0 ? 'bull' : ''}">${t.t}</span>`).join('') : '<span class="muted" style="margin:0">暂无</span>';
}

function showSignals(b, D) {
  const n = b.length - 1, rows = [];
  for (let i = n; i > n - 30 && i >= 0; i--) D.sig[i].forEach(s => rows.push(
    `<div class="sig"><span class="${s.d > 0 ? 'up' : 'down'}">${s.k === '分型' ? (s.d > 0 ? '底分型' : '顶分型') : s.k + (s.d > 0 ? ' · 看多' : ' · 看空')}</span><span class="t">${mmddhh(b[i].time)} · ${f2(s.d > 0 ? b[i].low : b[i].high)}</span></div>`));
  D.mw.forEach(x => rows.unshift(`<div class="sig"><b class="${x.type === 'W' ? 'up' : 'down'}">${x.type === 'M' ? 'M顶' : 'W底'}${x.broke >= 0 ? (x.type === 'M' ? '跌破' : '突破') : '形成中'}</b><span class="t">颈线 ${f2(x.neck)}</span></div>`));
  el('sigList').innerHTML = rows.join('') || '<div class="sig muted">暂无</div>';
}

function showQuote(b) {
  const last = b[b.length - 1].close;
  el('lastPrice').textContent = f2(last);
  const h = S.raw['1h'] ? bars('1h') : null;
  let ref = null;
  if (h && h.length > 24) ref = h[h.length - 25].close;
  if (ref) { const d = last - ref, p = d / ref * 100; const e = el('chg');
    e.textContent = `${d >= 0 ? '+' : ''}${d.toFixed(2)}  ${d >= 0 ? '+' : ''}${p.toFixed(2)}%  24h`; e.className = 'chg ' + (d >= 0 ? 'up' : 'down'); }
  el('srcName').textContent = (offset() ? 'XAU/USD（已校准）' : S.pair) + ' · ' + S.src;
  document.title = `${f2(last)} · 黄金看板`;
}

function showRadar() {
  const tfs = ['15m', '1h', '4h', '1d'];
  el('radarRow').innerHTML = tfs.map(tf => {
    const t = trendOf(bars(tf));
    if (!t) return `<div class="rbox"><div class="tf">${TF_NAME[tf]}</div><div class="dir flat">…</div></div>`;
    const cls = t.dir > 0 ? 'up' : t.dir < 0 ? 'down' : 'flat';
    const col = t.dir > 0 ? C.up : t.dir < 0 ? C.down : '#bbb';
    return `<div class="rbox"><div class="tf">${TF_NAME[tf]}</div><div class="dir ${cls}">${t.dir > 0 ? '▲ 多' : t.dir < 0 ? '▼ 空' : '◆ 震荡'}</div>
      <div class="str"><span style="width:${Math.abs(t.score) / 4 * 100}%;background:${col}"></span></div></div>`;
  }).join('');
  el('radarTime').textContent = new Date().toTimeString().slice(0, 5);
}

/* ---------------- 手动绘图 ---------------- */
const drawKey = () => 'gd_draw_' + S.tf;
function redrawDrawings() {
  S.drawObjs.forEach(o => { try { o.series ? chart.removeSeries(o.series) : candle.removePriceLine(o.line); } catch {} });
  S.drawObjs = [];
  store.get(drawKey(), []).forEach(d => {
    if (d.type === 'hline') S.drawObjs.push({ line: candle.createPriceLine({ price: d.p[0].price, color: '#6a56a8', lineWidth: 1, lineStyle: 0, title: '' }) });
    if (d.type === 'trend') { const s = chart.addLineSeries({ ...lineOpt, color: '#6a56a8', lineWidth: 2 });
      s.setData(d.p.map(p => ({ time: p.time, value: p.price })).sort((x, y) => x.time - y.time)); S.drawObjs.push({ series: s }); }
    if (d.type === 'fib') { const [p0, p1] = d.p; const hi = p0.price, lo = p1.price;
      [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1].forEach(r => S.drawObjs.push({ line: candle.createPriceLine({
        price: hi + (lo - hi) * r, color: r === 0.5 || r === 0.618 ? '#b07a2a' : '#b9aedb', lineWidth: 1, lineStyle: r === 0 || r === 1 ? 0 : 2, title: `${(r * 100).toFixed(1)}%` }) })); }
  });
}
chart.subscribeClick(param => {
  if (!S.drawMode || !param.point) return;
  const b = bars(S.tf); let lg = Math.round(chart.timeScale().coordinateToLogical(param.point.x));
  lg = Math.max(0, Math.min(b.length - 1, lg));
  const price = candle.coordinateToPrice(param.point.y); if (price == null) return;
  S.drawPts.push({ time: b[lg].time, price });
  const need = S.drawMode === 'hline' ? 1 : 2;
  if (S.drawPts.length < need) { el('drawHint').textContent = '再点第二个点'; return; }
  if (S.drawMode === 'trend' && S.drawPts[0].time === S.drawPts[1].time) { S.drawPts = []; el('drawHint').textContent = '两点需在不同K线上，请重画'; return; }
  const list = store.get(drawKey(), []); list.push({ type: S.drawMode, p: S.drawPts }); store.set(drawKey(), list);
  setDraw(null); redrawDrawings();
});
function setDraw(m) {
  S.drawMode = m; S.drawPts = [];
  document.querySelectorAll('[data-draw]').forEach(x => x.classList.toggle('on', x.dataset.draw === m));
  el('drawHint').textContent = m ? { trend: '趋势线：点击两个点', hline: '水平线：点击价格位置', fib: '斐波那契：先点高点，再点低点' }[m] : '';
}
document.querySelectorAll('[data-draw]').forEach(x => x.onclick = () => setDraw(S.drawMode === x.dataset.draw ? null : x.dataset.draw));
el('clearDraw').onclick = () => { store.set(drawKey(), []); setDraw(null); redrawDrawings(); };

/* ---------------- 控件 ---------------- */
document.querySelectorAll('[data-layer]').forEach(x => {
  x.classList.toggle('on', !!S.layers[x.dataset.layer]);
  x.onclick = () => { const k = x.dataset.layer; S.layers[k] = !S.layers[k]; x.classList.toggle('on', S.layers[k]); store.set('gd_layers', S.layers);
    el('radarCard').style.display = S.layers.radar ? '' : 'none'; render(false);
    if (k === 'signals' && S.layers.signals && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission(); };
});
el('radarCard').style.display = S.layers.radar ? '' : 'none';
document.querySelectorAll('[data-tf]').forEach(x => {
  x.classList.toggle('on', x.dataset.tf === S.tf);
  x.onclick = async () => { S.tf = x.dataset.tf; store.set('gd_tf', S.tf); setDraw(null);
    document.querySelectorAll('[data-tf]').forEach(y => y.classList.toggle('on', y === x));
    try { await loadTF(S.tf, 15000); await loadTF(HIGHER[S.tf], 60000); render(true); setStatus(true); } catch (e) { setStatus(false); } };
});
el('btnClear').textContent = '复位';
el('btnClear').onclick = () => { const n = (S.raw[S.tf] || []).length - 1; chart.timeScale().setVisibleLogicalRange({ from: n - 110, to: n + 8 }); };
const zoom = k => { const ts = chart.timeScale(); const bs = ts.options().barSpacing; ts.applyOptions({ barSpacing: Math.max(2, Math.min(40, bs * k)) }); };
el('zoomIn').onclick = () => zoom(1.3); el('zoomOut').onclick = () => zoom(1 / 1.3);
el('calib').checked = S.calib;
el('calib').onchange = e => { S.calib = e.target.checked; store.set('gd_calib', S.calib); render(false); showRadar(); };

function setStatus(ok, msg) {
  const s = el('status'); s.className = 'dot ' + (ok ? 'ok' : 'err');
  s.textContent = ok ? `实时 · ${new Date().toTimeString().slice(0, 8)}` : (msg || '数据源连接失败，稍后重试');
}

/* ---------------- 启动与刷新 ---------------- */
async function refreshMain(fit) {
  try { await Promise.all([loadTF(S.tf), fetchSpot()]); render(fit); setStatus(true); }
  catch (e) { console.error(e); setStatus(false); }
}
async function refreshRadar() {
  for (const tf of ['15m', '1h', '4h', '1d']) { try { await loadTF(tf, 55000); } catch (e) {} }
  showRadar(); render(false);
}
(async () => {
  await refreshMain(true);
  await refreshRadar();
  setInterval(() => refreshMain(false), 15000);
  setInterval(refreshRadar, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshMain(false); });
})();

window.__gd = { S, bars, detect, advise, trendLines };
})();
