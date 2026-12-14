import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const core = require('../js/core.js');
const demo = require('../js/demo.js');

let pass = 0, fail = 0;
function ok(cond, label) { if (cond) { pass++; } else { fail++; console.log('FAIL:', label); } }

// tick
ok(core.tickSize(5) === 0.01 && core.tickSize(30) === 0.05 && core.tickSize(80) === 0.1 && core.tickSize(300) === 0.5 && core.tickSize(800) === 1 && core.tickSize(2000) === 5, 'tick sizes');
ok(core.roundTick(100.3) === 100.5, 'roundTick 100.3 -> 100.5');

// demo stocks 分析與掃描
const stocks = demo.generateDemoStocks();
ok(stocks.length === 18, 'demo 18 檔');
ok(stocks.every(s => s.bars.close.length === 300), 'demo 300 日');
for (const s of stocks) {
  const a = core.analyze(s, '自動判斷');
  ok(a !== null, `analyze ${s.code}`);
  if (!a) continue;
  ok(a.techScore >= 0 && a.techScore <= 100, `score range ${s.code}`);
  ok(a.strat.stop < a.strat.entryLow && a.strat.entryLow <= a.strat.entryHigh && a.strat.entryMid <= a.strat.target1 && a.strat.target1 < a.strat.target2, `price order ${s.code}`);
  ok(a.entryScore >= 0 && a.entryScore <= 100, `entry range ${s.code}`);
  const sum = a.hit.reduce((x, h) => x + h.pts, 0);
  ok(sum === a.techScore, `score sum ${s.code}`);
}
const res = core.scan(stocks, { topN: 10, minTech: 65, minAvgAmountM: 10, minEntry: 45, includeETF: false });
ok(res.candidates.length <= 10, 'topN cap');
ok(res.candidates.every(a => a.techScore >= 65 && a.entryScore >= 45 && a.strat.rr >= 1.5), 'candidate thresholds strict');
ok(res.candidates.every(a => a.status !== '條件失效' && a.status !== '價格偏離均線'), 'candidate status');
const codes = new Set([...res.candidates, ...res.watch].map(a => a.code));
ok(codes.size === res.candidates.length + res.watch.length, 'no duplicate across lists');
console.log('scan stats:', JSON.stringify(res.stats), 'candidates:', res.candidates.map(a => a.code + ':' + a.techScore + '/' + a.entryScore).join(', '), 'watch:', res.watch.length);

// #145 眾數日期：多數同日、少數超前時，多數仍被掃描，少數被資料品質排除
function mixedDateStock(code, endDate) {
  const end = new Date(endDate + 'T00:00:00Z');
  const dates = [], open = [], high = [], low = [], close = [], volume = [], amount = [];
  for (let i = 129; i >= 0; i--) {
    const d = new Date(end); d.setUTCDate(d.getUTCDate() - i);
    dates.push(d.toISOString().slice(0, 10));
    open.push(100); high.push(101); low.push(99); close.push(100); volume.push(1000000); amount.push(100000000);
  }
  return { code, name: '混合日期' + code, market: 'TWSE', bars: { dates, open, high, low, close, volume, amount } };
}
const mixed = [
  mixedDateStock('1111', '2026-11-12'), mixedDateStock('2222', '2026-11-12'),
  mixedDateStock('3333', '2026-11-12'), mixedDateStock('4444', '2026-11-13'),
];
const mixedRes = core.scan(mixed, { topN: 10, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: false });
ok(mixedRes.latestDate === '2026-11-12', 'mode date is majority date');
ok(mixedRes.stats.scanned === 3, 'mode date scans majority stocks');
ok(mixedRes.stats.qualityBad === 1, 'mode date excludes minority ahead stock');

// 歷史訊號（訊號＝目前所選風格的完整符合條件條件，逐日計次＋波數；執行依訊號日狀態分組：
// 價格接近試算區間/高於試算上緣→訊號日持有；價格略高於試算區間→5 日內回到價格位置區上緣才計入，沒等到不算績效）
// 獨立重算（b29 式逐日 slice+trim+analyze，與 production 的 analyzeWindow 不同實作，互為對照）
function historyRef(stock, opts = {}) {
  const o = Object.assign({ minTech: 65, minEntry: 45, minAvgAmountM: 10, horizons: [5, 10, 20], periodMode: '自動判斷', costRate: 0.004, slippage: 0.001, waitDays: 5 }, opts);
  const b = stock.bars, n = b.close.length;
  const grp = () => { const g = {}; for (const h of o.horizons) g[h] = { count: 0, up: 0, sum: 0, t: 0, s: 0, list: [] }; return g; };
  const D = grp(), W = grp();
  const res = { waves: 0, days: 0, signalDays: [], directDays: 0, directDates: [], waitSignalDays: 0, waitDates: [], waitFilled: 0, filledDates: [], entries: [] };
  const refWaves = [];
  let refWave = null;
  const analyzeAt = (end) => {
    const sub = core.trimBars({ dates: b.dates.slice(0, end + 1), open: b.open.slice(0, end + 1), high: b.high.slice(0, end + 1), low: b.low.slice(0, end + 1), close: b.close.slice(0, end + 1), volume: b.volume.slice(0, end + 1), amount: (b.amount || []).slice(0, end + 1) }, 360);
    try { return core.analyze({ code: stock.code, name: stock.name, market: stock.market, bars: sub }, o.periodMode); } catch (e) { return null; }
  };
  const rec = (G, idx, strat) => { for (const h of o.horizons) { if (idx + h >= n) continue; const r = (b.close[idx + h] / b.close[idx] - 1) - o.costRate - o.slippage; const g = G[h]; g.count++; g.sum += r * 100; g.list.push(r * 100); if (r > 0) g.up++; let t = false, s = false; for (let j = idx + 1; j <= idx + h; j++) { if (b.high[j] >= strat.target1) t = true; if (b.low[j] <= strat.stop) s = true; } if (t) g.t++; if (s) g.s++; } };
  let prevOk = false;
  for (let end = 125; end < n; end++) {
    const a = analyzeAt(end);
    const priceOk = !!a && a.strat.stop > 0 && a.strat.stop < a.strat.entryLow && a.strat.entryLow < a.strat.target1;
    const okDay = !!a && a.techScore >= o.minTech && a.entryScore >= o.minEntry && a.avgAmount20M != null && a.avgAmount20M >= o.minAvgAmountM && a.status !== '條件失效' && a.status !== '價格偏離均線' && a.strat.rr >= 1.5 && priceOk;
    if (okDay) {
      res.days++; res.signalDays.push(b.dates[end]);
      if (!prevOk) { res.waves++; refWave = { days: 0, direct: 0, waitFilled: 0, unfilled: 0, fills: [], firstSigIdx: -1 }; refWaves.push(refWave); }
      refWave.days++; if (refWave.firstSigIdx < 0) refWave.firstSigIdx = end;
      if (a.status === '價格略高於試算區間') {
        res.waitSignalDays++; res.waitDates.push(b.dates[end]);
        let buy = -1; for (let j = end + 1; j <= Math.min(end + o.waitDays, n - 1); j++) if (b.close[j] <= a.strat.entryHigh) { buy = j; break; }
        if (buy >= 0) { res.waitFilled++; res.filledDates.push(b.dates[buy]); refWave.waitFilled++; refWave.fills.push({ idx: buy, sigIdx: end, group: 'wait' }); const ba = analyzeAt(buy); rec(W, buy, (ba && ba.strat) || a.strat); }
        else refWave.unfilled++;
      } else { res.directDays++; res.directDates.push(b.dates[end]); refWave.direct++; refWave.fills.push({ idx: end, sigIdx: end, group: 'direct' }); rec(D, end, a.strat); }
    }
    prevOk = okDay;
  }
  const medianOf = arr => { if (!arr.length) return 0; const s = arr.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  res.entries = refWaves.map((w, wi) => {
    const base = { wave: wi + 1, days: w.days, direct: w.direct, waitFilled: w.waitFilled, unfilled: w.unfilled };
    const retsAt = idx => { const r = {}; for (const h of o.horizons) r[h] = idx + h < n ? ((b.close[idx + h] / b.close[idx] - 1) - o.costRate - o.slippage) * 100 : null; return r; };
    if (w.fills.length) {
      let best = w.fills[0]; for (const f of w.fills) if (f.idx < best.idx || (f.idx === best.idx && f.sigIdx < best.sigIdx)) best = f;
      return Object.assign(base, { filled: true, group: best.group, idx: best.idx, date: b.dates[best.idx], sigIdx: best.sigIdx, sigDate: b.dates[best.sigIdx], price: b.close[best.idx], rets: retsAt(best.idx) });
    }
    const r = {}; for (const h of o.horizons) r[h] = null;
    return Object.assign(base, { filled: false, group: 'wait', idx: w.firstSigIdx, date: b.dates[w.firstSigIdx], sigIdx: w.firstSigIdx, sigDate: b.dates[w.firstSigIdx], price: b.close[w.firstSigIdx], rets: r });
  });
  const fin = g => { const o2 = {}; for (const h of o.horizons) { const x = g[h]; o2[h] = { count: x.count, upRatio: x.count ? x.up / x.count * 100 : 0, avgRet: x.count ? x.sum / x.count : 0, medRet: medianOf(x.list), targetHit: x.count ? x.t / x.count * 100 : 0, stopHit: x.count ? x.s / x.count * 100 : 0 }; } return o2; };
  res.direct = fin(D); res.wait = fin(W);
  res.fillRate = res.waitSignalDays ? res.waitFilled / res.waitSignalDays * 100 : 0;
  return res;
}
let medianEvenSeen = false;
function cmpHist(actual, ref, horizons, label) {
  ok(actual.days === ref.days && actual.waves === ref.waves, `${label}: days/waves match ref (${actual.days}/${ref.days}, ${actual.waves}/${ref.waves})`);
  ok(JSON.stringify(actual.signalDays) === JSON.stringify(ref.signalDays), `${label}: signalDays match ref`);
  ok(actual.direct.days === ref.directDays && JSON.stringify(actual.direct.dates) === JSON.stringify(ref.directDates)
    && actual.wait.signalDays === ref.waitSignalDays && JSON.stringify(actual.wait.dates) === JSON.stringify(ref.waitDates)
    && actual.wait.filled === ref.waitFilled && JSON.stringify(actual.wait.filledDates) === JSON.stringify(ref.filledDates)
    && Math.abs(actual.wait.fillRate - ref.fillRate) < 1e-9, `${label}: group counts/fillRate match ref`);
  for (const g of [ref.direct, ref.wait]) for (const hh of horizons) if (g[hh].count >= 2 && g[hh].count % 2 === 0) medianEvenSeen = true;
  const statOk = (g, r) => horizons.every(hh => { const x = g[hh], y = r[hh]; return x.count === y.count && Math.abs(x.upRatio - y.upRatio) < 1e-9 && Math.abs(x.avgRet - y.avgRet) < 1e-9 && Math.abs(x.medRet - y.medRet) < 1e-9 && Math.abs(x.targetHit - y.targetHit) < 1e-9 && Math.abs(x.stopHit - y.stopHit) < 1e-9; });
  ok(statOk(actual.direct, ref.direct) && statOk(actual.wait, ref.wait), `${label}: per-group horizon stats (incl. medRet) match ref`);
  const entOk = Array.isArray(actual.entries) && actual.entries.length === ref.entries.length && actual.entries.every((e, i) => {
    const r = ref.entries[i];
    return e.wave === r.wave && e.days === r.days && e.direct === r.direct && e.waitFilled === r.waitFilled && e.unfilled === r.unfilled
      && e.filled === r.filled && e.group === r.group && e.idx === r.idx && e.date === r.date && e.sigIdx === r.sigIdx && e.price === r.price
      && horizons.every(hh => (e.rets[hh] === null && r.rets[hh] === null) || (e.rets[hh] !== null && r.rets[hh] !== null && Math.abs(e.rets[hh] - r.rets[hh]) < 1e-9));
  });
  ok(entOk, `${label}: entries (wave rep + splits) match ref`);
  ok(actual.entries.length === actual.waves, `${label}: entries length equals waves`);
}
function synthStock(closes, amountPerDay) {
  const n = closes.length, end = new Date('2026-11-13T00:00:00Z'), dates = [], open = [], high = [], low = [], volume = [], amount = [];
  for (let i = 0; i < n; i++) { const d = new Date(end); d.setUTCDate(d.getUTCDate() - (n - 1 - i)); dates.push(d.toISOString().slice(0, 10)); }
  closes.forEach((c, i) => { open.push(i ? closes[i - 1] : c); high.push(+(c + 0.02).toFixed(2)); low.push(+(c - 0.02).toFixed(2)); volume.push(3000000); amount.push(amountPerDay); });
  return { code: '9999', name: '合成測試', market: 'TWSE', bars: { dates, open, high, low, close: closes, volume, amount } };
}

// (a) 回傳形狀（逐日＋波數＋兩組＋中位數＋entries）
{
  const h = core.historyStats(stocks[0], { horizons: [5, 10, 20] });
  ok([5, 10, 20].every(k => h.direct[k] && typeof h.direct[k].count === 'number' && h.wait[k] && typeof h.wait[k].count === 'number'), 'history grouped stats shape');
  ok([5, 10, 20].every(k => typeof h.direct[k].medRet === 'number' && typeof h.wait[k].medRet === 'number'), 'history medRet present in both groups');
  ok(typeof h.days === 'number' && typeof h.waves === 'number' && Array.isArray(h.signalDays) && h.signalDays.length === h.days
    && h.direct.days + h.wait.signalDays === h.days && typeof h.wait.fillRate === 'number', 'history waves/days/groups accounting');
  ok(Array.isArray(h.entries) && h.entries.length === h.waves && h.entries.every((e, i) => e.wave === i + 1
    && e.direct + e.waitFilled + e.unfilled === e.days && typeof e.idx === 'number' && typeof e.price === 'number'
    && [5, 10, 20].every(k => k in e.rets)), 'history entries: one per wave, splits sum to wave days');
  ok(h.entries.reduce((s, e) => s + e.days, 0) === h.days && h.entries.reduce((s, e) => s + e.direct, 0) === h.direct.days
    && h.entries.reduce((s, e) => s + e.waitFilled, 0) === h.wait.filled, 'history entries splits aggregate to totals');
  const hDef = core.historyStats(stocks[0]);
  ok([5, 10, 20].every(k => hDef.direct[k] && typeof hDef.direct[k].count === 'number'), 'history stats default opts shape');
}

// (b) 與獨立重算逐項對照（多檔 × 兩預設 × 不同天數組/週期模式）
cmpHist(core.historyStats(stocks[0], { minTech: 65, minEntry: 45, horizons: [5, 10, 20] }), historyRef(stocks[0], { minTech: 65, minEntry: 45, horizons: [5, 10, 20] }), [5, 10, 20], '9001 穩健');
cmpHist(core.historyStats(stocks[0], { minTech: 50, minEntry: 30, horizons: [5, 10, 20] }), historyRef(stocks[0], { minTech: 50, minEntry: 30, horizons: [5, 10, 20] }), [5, 10, 20], '9001 積極');
cmpHist(core.historyStats(stocks[4], { minTech: 65, minEntry: 45, horizons: [10, 20, 40] }), historyRef(stocks[4], { minTech: 65, minEntry: 45, horizons: [10, 20, 40] }), [10, 20, 40], '9005 穩健 中線天數');
cmpHist(core.historyStats(stocks[8], { minTech: 50, minEntry: 30, horizons: [5, 10, 20] }), historyRef(stocks[8], { minTech: 50, minEntry: 30, horizons: [5, 10, 20] }), [5, 10, 20], '9009 積極');
cmpHist(core.historyStats(stocks[4], { minTech: 65, minEntry: 45, horizons: [5, 10, 20], periodMode: '中線' }), historyRef(stocks[4], { minTech: 65, minEntry: 45, horizons: [5, 10, 20], periodMode: '中線' }), [5, 10, 20], '9005 穩健 指定中線');
ok(medianEvenSeen, 'median even-count case exercised in ref comparisons (two-middle average)');

// (f) aggregateBars 週/月合成已知答案
{
  // 2026-01-28(三)～01-30(五) 同一 ISO 週（週一 01-26）且同月；02-02(一)～02-03 另一週、另一月
  const kb = {
    dates: ['2026-01-28', '2026-01-29', '2026-01-30', '2026-02-02', '2026-02-03'],
    open: [10, 11, 12, 13, 14], high: [12, 13, 14, 15, 16], low: [9, 10, 11, 12, 13],
    close: [11, 12, 13, 14, 15], volume: [100, 200, 300, 400, 500], amount: [1000, 2000, 3000, 4000, 5000],
  };
  const wk = core.aggregateBars(kb, 'week');
  ok(wk.close.length === 2, 'aggregateBars week: 2 groups');
  ok(wk.open[0] === 10 && wk.high[0] === 14 && wk.low[0] === 9 && wk.close[0] === 13 && wk.volume[0] === 600 && wk.amount[0] === 6000, 'aggregateBars week g1 OHLCV/amount');
  ok(wk.open[1] === 13 && wk.high[1] === 16 && wk.low[1] === 12 && wk.close[1] === 15 && wk.volume[1] === 900, 'aggregateBars week g2 OHLCV');
  ok(wk.startDates[0] === '2026-01-28' && wk.endDates[0] === '2026-01-30' && wk.fromIdx[0] === 0 && wk.toIdx[0] === 2
    && wk.startDates[1] === '2026-02-02' && wk.endDates[1] === '2026-02-03' && wk.fromIdx[1] === 3 && wk.toIdx[1] === 4, 'aggregateBars week ranges');
  const mo = core.aggregateBars(kb, 'month');
  ok(mo.close.length === 2 && mo.open[0] === 10 && mo.close[0] === 13 && mo.volume[0] === 600 && mo.open[1] === 13 && mo.close[1] === 15 && mo.volume[1] === 900
    && mo.fromIdx[1] === 3 && mo.toIdx[1] === 4, 'aggregateBars month groups match calendar months');
  const db = stocks[0].bars;
  const wkD = core.aggregateBars(db, 'week');
  ok(wkD.close.length < db.close.length && wkD.close.at(-1) === db.close.at(-1)
    && wkD.volume.reduce((s, v) => s + v, 0) === db.volume.reduce((s, v) => s + v, 0), 'aggregateBars demo week: volume preserved, last close preserved');
  ok(wkD.fromIdx[0] === 0 && wkD.toIdx.at(-1) === db.close.length - 1
    && wkD.fromIdx.every((f, i) => i === 0 || f === wkD.toIdx[i - 1] + 1), 'aggregateBars ranges tile the daily index space');
  const empty = core.aggregateBars({ dates: [], open: [], high: [], low: [], close: [], volume: [] }, 'week');
  ok(empty.close.length === 0 && empty.amount === null, 'aggregateBars empty input tolerated');
}

// (c) 回到區間組語意釘版：9005 穩健的每個價格略高於試算區間的訊號日，成交日＝其後 5 日內第一個收盤 ≤ 訊號日 entryHigh
{
  const s = stocks[4], b = s.bars, n = b.close.length;
  const expBuys = [];
  let waitSeen = 0;
  for (let end = 125; end < n; end++) {
    const sub = core.trimBars({ dates: b.dates.slice(0, end + 1), open: b.open.slice(0, end + 1), high: b.high.slice(0, end + 1), low: b.low.slice(0, end + 1), close: b.close.slice(0, end + 1), volume: b.volume.slice(0, end + 1), amount: (b.amount || []).slice(0, end + 1) }, 360);
    let a = null; try { a = core.analyze({ code: s.code, name: s.name, market: s.market, bars: sub }, '自動判斷'); } catch (e) { }
    const priceOk = !!a && a.strat.stop > 0 && a.strat.stop < a.strat.entryLow && a.strat.entryLow < a.strat.target1;
    const okDay = !!a && a.techScore >= 65 && a.entryScore >= 45 && a.avgAmount20M != null && a.avgAmount20M >= 10 && a.status !== '條件失效' && a.status !== '價格偏離均線' && a.strat.rr >= 1.5 && priceOk;
    if (okDay && a.status === '價格略高於試算區間') {
      waitSeen++;
      let buy = -1; for (let j = end + 1; j <= Math.min(end + 5, n - 1); j++) if (b.close[j] <= a.strat.entryHigh) { buy = j; break; }
      if (buy >= 0) expBuys.push(b.dates[buy]);
    }
  }
  const h = core.historyStats(s, { minTech: 65, minEntry: 45, horizons: [5, 10, 20] });
  ok(waitSeen > 0 && h.wait.signalDays === waitSeen, '9005 wait signal days found and counted');
  ok(JSON.stringify(h.wait.filledDates) === JSON.stringify(expBuys), '9005 filled dates = first close <= entryHigh within 5 days');
  ok(h.wait.filled < h.wait.signalDays && h.wait.fillRate > 0 && h.wait.fillRate < 100, '9005 has both filled and unfilled wait signals (partial fill rate)');
}

// (d) 零訊號與門檻單調性
{
  const closes = []; for (let i = 0; i < 300; i++) closes.push(+(200 - i * 0.1).toFixed(2));
  const hz0 = core.historyStats(synthStock(closes, 300000000), { horizons: [5, 10, 20] });
  ok(hz0.days === 0 && hz0.waves === 0 && hz0.direct.days === 0 && hz0.wait.signalDays === 0 && hz0.wait.fillRate === 0, 'downtrend: zero signals in both groups');
  ok([5, 10, 20].every(k => hz0.direct[k].count === 0 && hz0.wait[k].count === 0), 'zero-signal horizons stay zeroed (no NaN rows)');
  const short = synthStock(closes.slice(0, 100), 300000000);
  ok(core.historyStats(short, { horizons: [5] }).days === 0, 'history shorter than 126 days: zero signals');
  const s5 = stocks[4];
  const dAll = core.historyStats(s5, { minTech: 0, minEntry: 0, horizons: [5] }).days;
  const dAct = core.historyStats(s5, { minTech: 50, minEntry: 30, horizons: [5] }).days;
  const dSte = core.historyStats(s5, { minTech: 65, minEntry: 45, horizons: [5] }).days;
  const dStr = core.historyStats(s5, { minTech: 75, minEntry: 60, horizons: [5] }).days;
  ok(dAll >= dAct && dAct >= dSte && dSte >= dStr && dAll > dStr, 'signal days monotone in preset thresholds');
  const hAct = core.historyStats(s5, { minTech: 50, minEntry: 30, horizons: [5] });
  ok(hAct.waves <= hAct.days && hAct.waves > 0, 'waves <= days under daily counting');
}

// (e) horizons 依傳入參數回傳對應 key（兩組皆然）
{
  const hz = core.historyStats(stocks[0], { horizons: [20, 60, 120] });
  ok([20, 60, 120].every(k => hz.direct[k] && typeof hz.direct[k].count === 'number' && hz.wait[k] && typeof hz.wait[k].avgRet === 'number'), 'history horizons keys follow opts in both groups');
}

// filterBars：移除 close<=0 的無計入佔位列，各陣列同步過濾
ok(typeof core.filterBars === 'function', 'filterBars exported');
{
  const fb = core.filterBars({
    dates: ['2026-01-01', '2026-01-02', '2026-01-03'], open: [10, 0, 12], high: [11, 0, 13],
    low: [9, 0, 11], close: [10, 0, 12], volume: [100, 0, 120], amount: [1000, 0, 1440],
  });
  ok(fb.close.length === 2 && fb.close[0] === 10 && fb.close[1] === 12, 'filterBars removes zero-close rows');
  ok([fb.dates, fb.open, fb.high, fb.low, fb.close, fb.volume, fb.amount].every(a => a.length === 2), 'filterBars keeps all arrays same length');
  ok(fb.dates[1] === '2026-01-03' && fb.amount[1] === 1440, 'filterBars keeps surviving rows aligned');
  const noAmt = core.filterBars({ dates: ['2026-01-01', '2026-01-02'], open: [10, 0], high: [11, 0], low: [9, 0], close: [10, 0], volume: [100, 0] });
  ok(noAmt.close.length === 1 && noAmt.volume.length === 1, 'filterBars tolerates missing amount');
  const clean = { dates: ['2026-01-01'], open: [10], high: [11], low: [9], close: [10], volume: [100] };
  ok(core.filterBars(clean).close.length === 1, 'filterBars leaves clean bars intact');
}

// 零價佔位列污染：近 60 日含零列的股票，掃描結果不得出現 stop<=0
function cloneBarsOf(s) { return JSON.parse(JSON.stringify(s.bars)); }
function zeroOut(b, idxs) { for (const i of idxs) { b.open[i] = 0; b.high[i] = 0; b.low[i] = 0; b.close[i] = 0; b.volume[i] = 0; b.amount[i] = 0; } }
{
  const zb = cloneBarsOf(stocks[0]);
  const idxs = []; for (let k = 0; k < 10; k++) idxs.push(zb.close.length - 60 + k * 6);
  zeroOut(zb, idxs);
  ok(core.filterBars(zb).close.length === zb.close.length - 10, 'zero rows in last 60d are filtered');
  const zRes = core.scan([{ code: '8888', name: '零列測試', market: 'TWSE', bars: zb }], { topN: 10, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: false });
  ok(zRes.candidates.length + zRes.watch.length === 1, 'zero-row stock still scanned after filtering');
  ok([...zRes.candidates, ...zRes.watch].every(a => a.strat.stop > 0), 'no stop<=0 in candidates/watch after zero-row filtering');
}

// 大量零列使濾後 <125 列 → 計入 historyShort
{
  const hb = cloneBarsOf(stocks[0]);
  const idxs = []; for (let i = 100; i < hb.close.length; i++) idxs.push(i);
  zeroOut(hb, idxs);
  ok(core.filterBars(hb).close.length === 100, 'heavy zero rows leave 100 bars');
  const sRes = core.scan([{ code: '6666', name: '短歷史測試', market: 'TWSE', bars: hb }], { topN: 10, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: false });
  ok(sRes.stats.historyShort === 1 && sRes.stats.scanned === 0, 'filtered-short stock counted as historyShort');
}

// analyze 的 vlag 為布林值，且定義與 target1/收盤一致
{
  const va = core.analyze(stocks[0], '自動判斷');
  ok(typeof va.vlag === 'boolean', 'analyze vlag is boolean');
  ok(va.vlag === (va.strat.target1 > va.close * 1.5), 'analyze vlag matches target1 > close*1.5');
}

// 觀察名單 reason 依卡關原因分流：價格偏離均線 → 價格偏離試算區間較遠；價格位置分不足 → 未達門檻；兩者文字不同且非舊模板
function spikeStock() {
  const n = 200, end = new Date('2026-11-12T00:00:00Z'), dates = [], closes = [];
  for (let i = n - 1; i >= 0; i--) { const d = new Date(end); d.setUTCDate(d.getUTCDate() - i); dates.push(d.toISOString().slice(0, 10)); }
  for (let i = 0; i < n - 1; i++) closes.push(+(100 + i * 0.35).toFixed(2));
  closes.push(+(closes[n - 2] * 1.15).toFixed(2)); // 末日大漲，收盤遠離價格位置區
  const open = [], high = [], low = [], volume = [], amount = [];
  closes.forEach((c, i) => { const o = i ? closes[i - 1] : c; open.push(o); high.push(Math.max(o, c) * 1.005); low.push(Math.min(o, c) * 0.995); const v = i === n - 1 ? 8000000 : 2000000; volume.push(v); amount.push(v * c); });
  return { code: '7777', name: '急漲測試', market: 'TWSE', bars: { dates, open, high, low, close: closes, volume, amount } };
}
{
  const sa = core.analyze(spikeStock(), '自動判斷');
  ok(sa !== null && sa.status === '價格偏離均線', 'spike stock status is 價格偏離均線');
  ok(sa.techScore >= 65, 'spike stock tech score is high');
  const wRes = core.scan([spikeStock()], { topN: 10, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: false });
  ok(wRes.watch.length === 1 && wRes.candidates.length === 0, 'spike stock lands in watch only');
  ok(wRes.watch[0].reason.includes('價格偏離試算區間較遠'), 'watch reason for 價格偏離均線 mentions 價格偏離試算區間較遠');
  ok(wRes.watch[0].reason.startsWith('成立 '), 'watch reason hits only, no scores');
  const wRes2 = core.scan([spikeStock()], { topN: 10, minTech: 0, minAvgAmountM: 0, minEntry: 99, includeETF: false });
  ok(wRes2.watch.length === 1 && wRes2.watch[0].reason.includes('未達 99'), 'watch reason for low entryScore mentions threshold');
  ok(wRes2.watch[0].reason !== wRes.watch[0].reason, 'watch reasons differ by blocking cause');
}

// UX 修正包 3：字串／結構斷言（index/app/css 靜態檢查）
{
  const fs = require('fs');
  const idx = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  ok(idx.includes('id="inpMinTech" min="0" max="100" value="50"') && idx.includes('id="inpMinEntry" min="0" max="100" value="30"'), 'default preset C thresholds 50/30 prefilled');
  ok(idx.includes('範例條件組 C（門檻低）的條件已預填'), 'guide line defaults to C');
  ok(app.includes('twstock_preset_default_c_v1'), 'one-time migration to default C');
  ok(app.includes('約 0 檔符合，可改選範例條件組 C（門檻低）'), 'zero-estimate guide suggests C');
  ok(app.includes('顯示前 ${state.results.candidates.length} 檔'), 'count wording shows truncation');
  ok(css.includes('scroll-margin-top:170px'), 'anchor scroll-margin-top');
  ok(app.includes("`${name}｜${state.results.candidates.length} 檔`"), 'compact title short format');
  ok(idx.includes('查全市場個股') && idx.includes('在名單內篩選'), 'two search boxes labeled distinctly');
  ok(css.includes('width:44px;height:44px;min-width:44px;min-height:44px'), 'info button 44x44');
  ok(!idx.includes('資料載入中，尚未篩選') && !idx.includes('>資料下載中…</div>'), 'single loading line');
  ok(!idx.includes('<details open class="block b-data">') && idx.includes('Gemini AI 新聞摘要（選用，自備 Key）'), 'advanced sections collapsed, Gemini optional');
  ok(css.includes('.status-plain{color:var(--muted);background:none'), 'A9 status neutral grey plain');
  ok(app.includes('detailSummaryText') && app.includes('價格位於試算區間內'), 'detail two-dimension summary');
  ok(app.includes('ATR（波動大小）') && app.includes('計入率（實際計入統計的比例）') && app.includes('訊號波次<small>'), 'plain subtitles for jargon');
  ok(app.includes("r > 0 ? '#ff5252' : '#35c759'") && idx.includes('▲（紅）'), 'Taiwan red-up green-down markers');
  ok(!app.includes('news.google.com/rss') && app.includes('本站不直接載入新聞內容'), 'news external links only, no RSS fetch');
  ok(idx.includes('目前免費，收費方案公布時更新'), 'refund annotation');
  ok(app.includes('尚未執行：條件已填入，下方是舊名單'), 'single pending banner');
  ok(idx.includes('data-mtab="list"') && css.includes('body[data-mtab="detail"]') && app.includes('function setMobileTab'), 'mobile four-tab layout');
  ok(app.includes("setMobileTab('detail')"), 'card click to detail tab');
  // 版面重構（mock IA）：底部四分頁／條件抽屜／成立項數滑桿／白話排序／試算／新手導覽
  ok(idx.includes('id="tabBar"') && idx.includes('data-anchor="settings"') && idx.includes('>名單</button>') || idx.includes('名單</button>'), 'bottom tab bar present');
  ok(['名單', '個股', '試算', '設定'].every(t => idx.includes(t)), 'four tabs labeled');
  ok(idx.includes('id="btnOpenDrawer"') && idx.includes('調整條件') && idx.includes('id="condDrawer"'), 'condition drawer');
  ok(idx.includes('id="inpMinHits" min="0" max="13" step="1" value="7"') && idx.includes('至少成立幾項條件'), 'hits slider default 7/13');
  ok(idx.includes('7 項・C 門檻低') && idx.includes('9 項・B 門檻中') && idx.includes('11 項・A 門檻高'), 'slider marks factual preset labels');
  ok(!idx.includes('嚴格') && !idx.includes('寬鬆'), 'no quality-implying slider labels');
  ok(app.includes('HITS_MAP') && app.includes('7: [50, 30]') && app.includes('9: [65, 45]') && app.includes('11: [75, 60]'), 'hits map anchors match presets');
  ok(idx.includes('id="selAmountTier"') && idx.includes('value="100">1 億元') && idx.includes('value="500">5 億元') && idx.includes('value="2000">20 億元'), 'amount tiers');
  ok(idx.includes('包含 ETF') && idx.includes('id="chkEtf" class="switch"'), 'ETF toggle');
  ok(idx.includes('條件最多') && idx.includes('最接近試算區間') && idx.includes('營收成長最多'), 'A4 plain sort options');
  ok(!idx.includes('id="onbDialog"') && idx.includes('id="consentDialog"') && idx.includes('選一組條件') && idx.includes('看哪些股票符合你的條件、為什麼') && idx.includes('用風險試算估區間') && idx.includes('id="chkConsent"'), 'D1 single consent+onboarding modal');
  ok(idx.includes('id="btnReplayOnb"') && idx.includes('重看新手導覽'), 'onboarding replay in settings');
  ok(idx.includes('試算前先想好：最多能接受多少跌幅？') && idx.includes('起點價（元）') && idx.includes('已帶入現價，可修改') && idx.includes('下限幅度') && idx.includes('上緣幅度'), 'D4 risk trial labels');
  ok(idx.includes('data-qty="1000"') && idx.includes('零股 100 股') && idx.includes('data-riskpreset="5,10"') && idx.includes('data-riskpreset="8,16"') && idx.includes('帶入個股試算區間'), 'A2 risk qty and example presets');
  ok(idx.includes('匯出 Excel') && idx.includes('匯入 CSV') && idx.includes('檢查資料完整性') && idx.includes('補抓個股歷史') && idx.includes('Gemini AI 新聞摘要（選用，自備 Key）') && idx.includes('我的條件組'), 'settings page tools');
  ok(app.includes("setPendingExec(true)") && app.includes('絕不自動掃描'), 'slider fill-then-execute, no auto scan');
  ok(css.includes('.tabbar{position:fixed') && css.includes('body[data-mtab="settings"]'), 'tabbar and settings view CSS');
}

// 成立項數門檻（minHits）與白話排序
{
  const all = core.scan(stocks, { topN: 9999, minTech: 0, minAvgAmountM: 0, minEntry: 0, minHits: 0, includeETF: true });
  const pool = [...all.allCandidates, ...all.watch];
  ok(pool.every(a => a.hitCount === a.hit.length), 'hitCount matches hit array');
  const h7 = core.scan(stocks, { topN: 9999, minTech: 50, minAvgAmountM: 10, minEntry: 30, minHits: 7, includeETF: false });
  ok(h7.allCandidates.every(a => a.hit.length >= 7 && a.techScore >= 50 && a.entryScore >= 30), 'minHits 7 gate on candidates');
  const h13 = core.scan(stocks, { topN: 9999, minTech: 0, minAvgAmountM: 0, minEntry: 0, minHits: 13, includeETF: true });
  ok(h13.allCandidates.every(a => a.hit.length >= 13), 'minHits 13 gate');
  ok(h13.stats.hitLow >= 0 && typeof h13.stats.hitLow === 'number', 'hitLow stat present');
  const watchHit = h13.watch.filter(a => a.hit.length < 13);
  ok(watchHit.every(a => a.reason.includes('成立條件') && a.reason.includes('未達 13 項')), 'watch reason names hits shortfall');
  const byHits = core.scan(stocks, { topN: 9999, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: true, sortMode: '條件最多' });
  const hc = byHits.allCandidates.map(a => a.hit.length);
  ok(hc.every((v, i) => i === 0 || hc[i - 1] >= v), 'sort 條件最多 descending hit count');
  const byNear = core.scan(stocks, { topN: 9999, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: true, sortMode: '最接近試算區間' });
  const dp = byNear.allCandidates.map(a => a.strat.distPct);
  ok(dp.every((v, i) => i === 0 || dp[i - 1] <= v), 'A4 sort 最接近試算區間 ascending distance');
  const legacy = core.scan(stocks, { topN: 9999, minTech: 0, minAvgAmountM: 0, minEntry: 0, includeETF: true, sortMode: '技術條件優先' });
  ok(JSON.stringify(legacy.allCandidates.map(a => a.code)) === JSON.stringify(byHits.allCandidates.map(a => a.code)), 'legacy sort name maps to 條件最多');
  // 成交額級距單位：avgAmount20M 為百萬元，1 億 = 100
  const amt = core.scan(stocks, { topN: 9999, minTech: 0, minAvgAmountM: 100, minEntry: 0, includeETF: true });
  ok([...amt.allCandidates, ...amt.watch].every(a => a.avgAmount20M >= 100), 'amount tier 1億 = 100M gate');
  // ETF 判定
  ok(core.isETF('0050') === true && core.isETF('2330') === false, 'isETF code prefix');
}

// 修整包 A–D 靜態斷言
{
  const fs = require('fs');
  const idx = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  const coreSrc = fs.readFileSync(new URL('../js/core.js', import.meta.url), 'utf8');
  const banned = ['推薦','進場','追價','買進','賣出','目標價','合理價','停損','回檔','強勢','直接買','買之前','突破','參考價','支撐'];
  ok(banned.every(w => !idx.includes(w) && !app.includes(w) && !coreSrc.includes(w) && !css.includes(w)), 'semantic banned words zero in user surfaces');
  ok(app.includes('resetToPending') && !app.includes('runScan();});') && !app.includes('loadBackendData(true)'), 'A1 no auto scan on demo/reload');
  ok(app.includes('依 ATR 推算的範例值') && app.includes("按「計算試算價位」才計算"), 'A2 fill only no auto calc');
  ok(coreSrc.includes("'高於試算上緣'") && coreSrc.includes('近期低點=') && coreSrc.includes('試算下限：依 ATR 推算'), 'A3/A5 core wording');
  ok(idx.includes('查看過去訊號後的統計') && !idx.includes('後來漲還是跌'), 'A6 history button');
  ok(css.includes('.bt-sample{font-size:22px') && app.includes('樣本不足') && css.includes('.small-sample'), 'A7 same size + small sample');
  const condBlock = idx.slice(idx.indexOf('id="condBlock"'), idx.indexOf('我的條件組'));
  ok(!condBlock.includes('49.5%') && !condBlock.includes('正報酬率'), 'A8 no perf stats in drawer block');
  ok(app.includes('示範資料模式') && app.includes('尚未篩選') && app.includes('已篩選 ${state.totalCandidates'), 'B1 single header status');
  ok(idx.includes('需要 Gemini API Key（選用）') && app.includes('showAIGuidance'), 'B2 AI guidance');
  ok(app.includes('window.scrollY > 8') && css.includes('.topbar.compact'), 'B3 sticky collapse on scroll start');
  ok(app.includes('示範模式不支援營收事件') && app.includes('btn.disabled = !usable'), 'B5 rev button visible disabled in demo');
  ok(app.includes('下限幅度需介於 0–100%') && app.includes('field-error') && css.includes('input.field-error'), 'B6 per-field validation');
  ok(idx.includes('data-preset="all">不設門檻') && app.includes("label: '不設門檻'"), 'C1 不設門檻');
  ok(idx.includes('<th>成立項數') && app.includes('成立 ${a.hit.length}/13 項<button') && !idx.includes('<th>技術條件分'), 'C2 list hits only');
  ok(!app.includes('concl-card') && app.includes('標題列＋一句摘要'), 'C3 detail dedupe');
  ok(app.includes('我的條件已預填') && !app.includes('我的條件的條件'), 'C4 guide wording');
  ok(idx.includes('<th>試算上緣一</th>') && app.includes('試算上緣二（進階）'), 'C5 target2 advanced only');
  ok((idx.match(/kl-legend/g) || []).length === 1 && !idx.includes('color-legend'), 'C7 single kline legend');
  ok(app.includes("showToast(`已儲存『${name}』`)") && idx.includes('id="toast"'), 'D2 save toast');
  ok(idx.includes('接近區間 <span') && css.includes('mask-image:linear-gradient'), 'D3 sort chips short + gradient');
  ok(!idx.includes('data-tab="tabLog"') && idx.includes('<summary>更新紀錄</summary>'), 'D5 log in advanced tools');
  ok(css.includes('input,select{min-height:44px}') && css.includes('.etf-row input.switch'), 'D6 touch targets 44 (ETF row 44, switch normal size)');
  const a0 = core.analyze(stocks[0], '自動判斷');
  ok(a0.strat.basis.includes('近期低點=') && a0.strat.invalid.startsWith('試算下限：依 ATR 推算'), 'A5 basis/invalid runtime');
}

// 修正包 20261214-1 靜態斷言
{
  const fs = require('fs');
  const idx = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const manifest = fs.readFileSync(new URL('../manifest.webmanifest', import.meta.url), 'utf8');
  const wfPath = ['../.github/workflows/pages.yml','../workflow-deploy.yml.txt'].map(p=>new URL(p, import.meta.url)).find(u=>fs.existsSync(u));
  const wf = wfPath ? fs.readFileSync(wfPath, 'utf8') : '';
  const V = '?v=20261214-4';
  ok(['css/style.css', 'js/core.js', 'js/demo.js', 'js/app.js', 'manifest.webmanifest'].every(f => idx.includes(f + V)), 'G1 cache-busting version on all assets');
  ok(manifest.includes('./index.html' + V) && !manifest.includes('icons'), 'G1 manifest start_url versioned, no icons');
  ok(readme.includes('每次部署都必須把版本字串換成新值'), 'G1 README bump rule');
  ok(app.includes('function cancelBackendLoad') && app.includes('cancelBackendLoad(); state.mode = \'demo\''), 'demo entry cancels background formal download');
  ok(app.includes('backendGen') && app.includes('stale()') && app.includes("state.mode === 'demo') return"), 'stale download progress/result never applied');
  ok(app.includes("'資料下載中…'") && app.includes('資料下載完成，條件已填入') && app.includes('篩選完成：'), 'download vs scan-complete progress states separated');
  ok(css.includes('label.cond-row.etf-row{flex-direction:row;justify-content:space-between') && css.includes('.etf-row input.switch,.etf-row .switch{width:51px'), 'ETF label left switch right normal size');
  ok(!idx.includes('<span id="sumLine">尚未篩選</span>') && idx.includes('summary-row hidden') && !app.includes('資料載入中…｜尚未篩選'), 'header no duplicate 尚未篩選');
  ok(app.includes('function scrollTopNow') && app.includes("history.scrollRestoration = 'manual'") && app.includes('scrollTopNow(); d.showModal()'), 'first entry / consent open scrolls top');
  ok(idx.includes('class="consent-box"') && css.includes('.consent-box{width:44px;height:44px') && css.includes('input[type=checkbox]{width:24px;height:24px') && css.includes(':focus-visible{outline:2px solid #7cc4ff;outline-offset:2px;border-radius:0}'), 'consent 44 hit area, 24 box, square focus ring');
  ok(app.includes('function syncAIButtons') && app.includes("'btnAI', 'btnAIBatch', 'btnTestGemini'") && css.includes('.btn.ai-no-key{opacity:.45;filter:grayscale'), 'no Gemini key greys AI buttons');
  ok(idx.includes('id="revParams" class="hidden"') && app.includes('function syncRevParams') && app.includes('state.revArmed || revActive()'), 'rev params only when rev selected');
  ok(idx.includes('title="依現價和試算區間的距離排序"') && idx.includes('ⓘ'), 'near-interval sort tooltip');
  ok(readme.includes('FinMind') && readme.includes('TWSE／TPEx') && readme.includes('twstock-ai-data') && readme.includes('15:37') && readme.includes('17:37') && readme.includes('延遲數小時') && readme.includes('示範資料') && readme.includes('CSV'), 'README data policy');
  ok(!wf || (wf.includes('node tests/core.test.mjs') && wf.indexOf('node tests/core.test.mjs') < wf.indexOf('upload-pages-artifact')), 'workflow test step before deploy');
}


// 付費牆＋Supabase magic-link 登入（20261214-3）
{
  const fs = require('fs');
  const idx = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  // 純邏輯抽出實測（LICENSE-PURE 區段）
  const pure = app.slice(app.indexOf('// LICENSE-PURE-BEGIN'), app.indexOf('// LICENSE-PURE-END'));
  const lic = new Function(pure + '; return { LICENSE_CONFIG, licenseForEmail, licenseFromRow, freeListSlice };')();
  ok(lic.LICENSE_CONFIG.supabaseUrl === 'https://poqeoscstzpqhlqsakhf.supabase.co' && lic.LICENSE_CONFIG.supabasePublishableKey.startsWith('sb_publishable_') && !app.includes('service_role'), 'PW supabase url + publishable key only, no service_role');
  ok(lic.LICENSE_CONFIG.siteUrl === 'https://linhinet7451.github.io/twstock-extra/', 'PW magic-link redirect site url');
  ok(lic.licenseFromRow({ expires_at: '2027-12-31T00:00:00Z' }, Date.parse('2026-12-14')).paid === true && lic.licenseFromRow({ expires_at: '2027-12-31T00:00:00Z' }).expires === '2027-12-31', 'PW license row future expiry paid');
  ok(lic.licenseFromRow({ expires_at: '2026-01-01T00:00:00Z' }, Date.parse('2026-12-14')).paid === false, 'PW license row expired not paid');
  ok(lic.licenseFromRow(null).paid === false && lic.licenseFromRow({}).paid === false && lic.licenseFromRow({ expires_at: 'bad' }).paid === false, 'PW license row missing/bad free');
  ok(lic.licenseForEmail('demo-paid@example.com', '2026-12-14').paid === true && lic.licenseForEmail('demo-paid@example.com', '2026-12-14').expires === '2027-12-31', 'PW allowlisted email paid with expiry');
  ok(lic.licenseForEmail('DEMO-PAID@example.com ', '2026-12-14').paid === true, 'PW email normalized');
  ok(lic.licenseForEmail('demo-paid@example.com', '2028-01-01').paid === false, 'PW expired license not paid');
  ok(lic.licenseForEmail('someone@example.com', '2026-12-14').paid === false && lic.licenseForEmail(null).paid === false && lic.licenseForEmail('').paid === false, 'PW non-allowlist / no user free');
  const ten = [1,2,3,4,5,6,7,8,9,10];
  const sl = lic.freeListSlice(ten, false);
  ok(sl.rows.join() === '8,9,10' && sl.offset === 7 && sl.locked === 7, 'PW free list last 3 with true rank offset');
  ok(lic.freeListSlice([1,2,3], false).rows.length === 3 && lic.freeListSlice([1,2], false).locked === 0, 'PW free list <=3 all visible');
  ok(lic.freeListSlice(ten, true).rows.length === 10 && lic.freeListSlice(ten, true).locked === 0, 'PW paid full list');
  // UI 表面與 gate 存在
  ok(idx.includes('id="paywallDialog"') && idx.includes('id="inpLoginEmail"') && idx.includes('id="btnMagicLink"') && idx.includes('寄送登入連結') && idx.includes('購買後提供 Gmail 開通'), 'PW paywall magic-link form + purchase guidance');
  ok(idx.includes('mock-login hidden') && idx.includes('id="mockLoginBox"') && app.includes('MOCK_MODE') && app.includes('mock=1'), 'PW mock login hidden behind ?mock=1');
  ok(idx.includes('@supabase/supabase-js@2') && app.includes('signInWithOtp') && app.includes('emailRedirectTo: LICENSE_CONFIG.siteUrl'), 'PW supabase-js CDN + OTP magic link');
  ok(app.includes("sb.from('licenses')") && app.includes('maybeSingle()') && app.includes('onAuthStateChange') && app.includes('getSession()') && app.includes('sb.auth.signOut()'), 'PW licenses query + session restore + logout');
  ok(!idx.includes('即將開放') && !app.includes('即將開放') && !idx.includes('btnGoogle'), 'PW no coming-soon / google button copy');
  ok(idx.includes('id="accountBody"') && idx.includes('帳號與方案') && idx.includes('id="planBadge"') && idx.includes('id="lockedBanner"'), 'PW account section + header badge + locked banner');
  ok(app.includes('function currentUser()') && app.includes('function isPaid()') && app.includes('function licenseExpiry()') && app.includes('twstock_mock_session'), 'PW license abstraction functions');
  ok(app.includes('付費版看完整名單（共 ${list.length} 檔）') && app.includes('rankOffset + i + 1'), 'PW locked banner copy + true rank numbers');
  ok(app.includes("openPaywall('營收事件為付費版功能。')") && app.includes("'付費版功能'"), 'PW rev gate + button sublabel');
  ok(app.includes("openPaywall('Excel 匯出為付費版功能。')"), 'PW export gate');
  ok(app.includes('免費版可儲存 1 組我的條件組；付費版不限組數'), 'PW condition-set limit gate');
  ok(app.includes('持有期間比較表與完整統計明細為付費版功能') && app.includes('營收事件紀錄為付費版功能'), 'PW history detail gates');
  ok(app.includes('授權到期：') && app.includes('btnSignOut') && app.includes('寄送登入連結') && app.includes('購買後提供 Gmail 開通'), 'PW account expiry + sign out + magic link');
  ok(css.includes('.locked-banner{') && css.includes('.plan-badge.paid{') && css.includes('.btn-google{'), 'PW styles');
  ok(!app.includes('最佳') && !idx.includes('最佳') && !app.includes('最強') && !idx.includes('最強'), 'PW no superlative wording');
}

// 資料包快取／下載進度（2026-12-14 載入加速）
ok(core.scanCacheFresh({updatedAt:'2026-12-12T02:53:26Z',scanBytes:16596153},{updatedAt:'2026-12-12T02:53:26Z',scanBytes:16596153}) === true, 'cache fresh same version');
ok(core.scanCacheFresh({updatedAt:'a',scanBytes:1},{updatedAt:'b',scanBytes:1}) === false, 'cache stale different updatedAt');
ok(core.scanCacheFresh({updatedAt:'a',scanBytes:1},{updatedAt:'a',scanBytes:2}) === false, 'cache stale different bytes');
ok(core.scanCacheFresh(null,{updatedAt:'a'}) === false && core.scanCacheFresh({updatedAt:'a'},null) === false, 'cache fresh null guards');
ok(core.downloadProgressText(9000000,16596153).includes('54%') && core.downloadProgressText(9000000,16596153).includes('MB'), 'progress text pct+MB');
ok(core.downloadProgressText(1048576,0).includes('已下載 1.0 MB') && !core.downloadProgressText(1048576,0).includes('%'), 'progress text no total no fake pct');
{
  const fs = await import('fs');
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  ok(app.includes("SCAN_CACHE_KEY = 'scanBundleV1'") && app.includes('readScanCache') && app.includes('scanCacheFresh'), 'app IDB scan cache wired');
  ok(app.includes('armTimer') && !app.includes("setTimeout(() => ctrl.abort(), 20000); // 單次嘗試逾時（16MB"), 'app inactivity timeout not fixed total');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
