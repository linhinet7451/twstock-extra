/* 台股條件篩選與研究工具 V2.0 網頁版 — UI 與資料/外部服務邏輯
 * 技術分數與價位全部由 TWCore（規則引擎）計算；Gemini 只產生文字解讀（規格 #12）。
 * API Key 只儲存在本機瀏覽器，不上傳伺服器。 */
'use strict';
const $ = id => document.getElementById(id);
const state = {
  mode: 'real',            // 'real' | 'demo'（#11, #54 資料隔離）
  realStocks: [],          // 正式＋匯入
  demoStocks: [],
  snapshot: [],            // 官方最新一日快照（僅供查詢參考，不含完整歷史）
  results: { candidates: [], watch: [], custom: [], rev: [], revwatch: [] },
  selected: null,          // 目前選取的分析結果
  selectedStock: null,
  newsByCode: {},          // code -> [{title, source, date, link}]
  newsStatus: {},          // code -> 'loading' | 'ok' | 'error'（區分「查到 0 篇」與「根本沒查成」）
  backendLoading: false,   // 後端資料包載入中（此時鎖查詢，避免命中 IndexedDB 舊資料）
  revenue: null,           // E1 營收資料（revenue.json.gz 的內容）；null＝無營收模式（可選資料，抓不到不影響主流程）
  revstate: null,          // 營收原始狀態（revstate.json.gz）；null＝未載入（可選資料，歷史事件計算用）
  revSeries: null,         // revstate 轉換結果：Map<code, Map<monthIdx, 營收>>；涵蓋率仍在逐日累積
  sumBase: null,           // 掃描摘要列文字（已掃描／符合條件／觀察）
  revHistShown: false,     // 營收模式下歷史表現分頁是否已按鈕產出（整體績效＋個股紀錄）；進出營收模式時重置
  revLoading: false,       // 營收事件名單建立中（進入營收模式同步切換後、建名單完成前）；摘要與營收鈕顯示載入中
  aiByCode: {},            // code -> Gemini 結構化結果（僅記憶體, #239）
  stopFlag: false,
  busy: false,
  failedDates: [],
  scanDone: false,         // 掃描完成後「開始掃描」改顯示「重新掃描」
  pendingPresetMsg: '',    // 套用預設後，掃描起始訊息顯示「已套用…正在重新掃描」
  presetLabel: '',         // 目前套用的選股模式名稱（精簡列／②標題用）
  revArmed: false,         // 已點「營收事件」填入條件、尚未按「執行篩選」（不自動出名單）
  presetCounts: null,
  totalCandidates: 0,    // 符合條件總檔數（截斷前）
  dataError: false,           // 正式資料下載失敗（表頭單一狀態用）
  pendingExec: false,      // 條件已填入、尚未執行：舊名單淡化＋橫幅提示      // 各範例條件組約符合檔數（資料載入後背景計算）
};
const stocksNow = () => state.mode === 'demo' ? state.demoStocks : state.realStocks;

// ---------- 更新紀錄 (#268) ----------
function log(msg) {
  const t = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  const box = $('logBox');
  box.textContent += `[${t}] ${msg}\n`;
  box.scrollTop = box.scrollHeight;
}
function setProgress(pct, msg) { $('progBar').style.width = pct + '%'; if (msg !== undefined) $('progMsg').textContent = msg; }
// 首次進入／同意 modal 開啟一律回到頂部，不沿用瀏覽器捲動還原位置
function scrollTopNow() { try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; } catch (e) {} window.scrollTo(0, 0); }
// 營收事件參數只在已選營收事件（已填入或營收模式）時顯示；設定頁與抽屜共用同一 DOM
function syncRevParams() { const el = $('revParams'); if (el) el.classList.toggle('hidden', !(state.revArmed || revActive())); }
// 無 Gemini Key 時 AI 動作鈕灰階停用外觀（點擊仍顯示前往設定引導，不真的鎖死）
function syncAIButtons() {
  const keyEl = $('inpApiKey'); const has = !!(keyEl && keyEl.value.trim());
  for (const id of ['btnAI', 'btnAIBatch', 'btnTestGemini']) {
    const b = $(id); if (!b) continue;
    b.classList.toggle('ai-no-key', !has);
    b.setAttribute('aria-disabled', has ? 'false' : 'true');
    b.title = has ? '' : '需要 Gemini API Key（選用）才能使用；點按查看設定位置';
  }
}
let toastTimer = 0;
function showToast(msg) {
  const el = $('toast'); if (!el) return;
  el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

// ---------- 帳號與付費方案（Supabase Auth magic link＋licenses 授權表） ----------
// 登入：Email magic link（signInWithOtp）；授權：查 licenses 表自己那列（RLS read-own），
// expires_at > now ＝付費版。publishable key 為公開金鑰，可放前端；後端管理金鑰絕不進前端。
// 前端 isPaid() 只是 UI 顯示層，資料包本身公開，擋的是一般使用者與連結轉傳。
// ?mock=1 時走本機 mock 登入（測試用），正式 UI 不顯示 mock 入口。
// LICENSE-PURE-BEGIN
const LICENSE_CONFIG = {
  supabaseUrl: 'https://poqeoscstzpqhlqsakhf.supabase.co',
  supabasePublishableKey: 'sb_publishable_LyUqU8w7W_B_wbNY8wf2BQ_hunaNEPA',
  siteUrl: 'https://linhinet7451.github.io/twstock-extra/',
  // ?mock=1 測試用授權名單：email 在名單內且未到期＝付費版。
  mockAllowlist: { 'demo-paid@example.com': { expires: '2027-12-31' } },
};
function licenseTodayStr() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function licenseForEmail(email, today) {
  if (!email) return { paid: false, expires: null };
  const entry = LICENSE_CONFIG.mockAllowlist[String(email).trim().toLowerCase()];
  if (!entry) return { paid: false, expires: null };
  return { paid: entry.expires >= (today || licenseTodayStr()), expires: entry.expires };
}
// licenses 表一列 → 授權狀態：expires_at（ISO 時間）晚於 now 才算付費版
function licenseFromRow(row, nowMs) {
  if (!row || !row.expires_at) return { paid: false, expires: null };
  const t = Date.parse(row.expires_at);
  if (isNaN(t)) return { paid: false, expires: null };
  return { paid: t > (nowMs || Date.now()), expires: String(row.expires_at).slice(0, 10) };
}
// 免費版名單顯示範圍：只顯示排行最後 3 檔（排行數字維持真實名次）；總數 ≤3 全顯示
function freeListSlice(list, paid) {
  if (paid || list.length <= 3) return { rows: list, offset: 0, locked: 0 };
  return { rows: list.slice(-3), offset: list.length - 3, locked: list.length - 3 };
}
// LICENSE-PURE-END
const MOCK_SESSION_KEY = 'twstock_mock_session';
const MOCK_MODE = /(?:^|[?&])mock=1(?:&|$)/.test(location.search);
let sbClient = null;      // Supabase client（CDN 載入後建立）
let authUser = null;      // { email } | null（真實 session）
let authLicense = { paid: false, expires: null };
function supabaseClient() {
  if (sbClient) return sbClient;
  if (window.supabase && window.supabase.createClient) {
    sbClient = window.supabase.createClient(LICENSE_CONFIG.supabaseUrl, LICENSE_CONFIG.supabasePublishableKey);
  }
  return sbClient;
}
function mockUser() {
  try { const d = JSON.parse(localStorage.getItem(MOCK_SESSION_KEY) || 'null'); return d && d.email ? { email: d.email } : null; }
  catch (e) { return null; }
}
function currentUser() { return MOCK_MODE ? mockUser() : authUser; }
function isPaid() {
  const u = currentUser(); if (!u) return false;
  return MOCK_MODE ? licenseForEmail(u.email).paid : authLicense.paid;
}
function licenseExpiry() {
  const u = currentUser(); if (!u) return null;
  return MOCK_MODE ? licenseForEmail(u.email).expires : authLicense.expires;
}
// 查自己的授權列（RLS 只允許讀自己 email 那列）
async function fetchLicense(email) {
  const sb = supabaseClient();
  if (!sb || !email) { authLicense = { paid: false, expires: null }; return authLicense; }
  try {
    const { data, error } = await sb.from('licenses').select('email,expires_at').eq('email', email).maybeSingle();
    authLicense = error ? { paid: false, expires: null } : licenseFromRow(data);
  } catch (e) { authLicense = { paid: false, expires: null }; }
  return authLicense;
}
async function applySession(session) {
  const email = session && session.user && session.user.email ? String(session.user.email).toLowerCase() : null;
  const changed = (authUser && authUser.email) !== email;
  authUser = email ? { email } : null;
  if (email) await fetchLicense(email); else authLicense = { paid: false, expires: null };
  if (changed) onAuthChanged(); else syncAccountUI();
}
async function initAuth() {
  if (MOCK_MODE) { const b = $('mockLoginBox'); if (b) b.classList.remove('hidden'); syncAccountUI(); return; }
  const sb = supabaseClient();
  if (!sb) { syncAccountUI(); return; } // CDN 載入失敗：維持免費版，不擋主流程
  // magic link 回跳帶 #access_token=...：supabase-js 預設 detectSessionInUrl 會自動吃掉並建立 session
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_IN' && location.hash.includes('access_token')) {
      history.replaceState(null, '', location.pathname + location.search);
      showToast('登入成功');
    }
    applySession(session);
  });
  try { const { data } = await sb.auth.getSession(); await applySession(data && data.session); }
  catch (e) { syncAccountUI(); }
}
// 寄 magic link 登入信（不需密碼，點信中連結回站即登入）
async function sendMagicLink(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { showToast('請輸入有效的 email'); return false; }
  const sb = supabaseClient();
  if (!sb) { showToast('登入服務載入失敗，請重新整理後再試'); return false; }
  try {
    const { error } = await sb.auth.signInWithOtp({ email: e, options: { emailRedirectTo: LICENSE_CONFIG.siteUrl } });
    if (error) { showToast('寄送失敗：' + error.message); return false; }
  } catch (err) { showToast('寄送失敗，請稍後再試'); return false; }
  showToast(`登入連結已寄到 ${e}，點信中連結即可登入`);
  return true;
}
function loginFormHtml(inputId, btnId) {
  return `<label>Email<input type="email" id="${inputId}" placeholder="you@gmail.com" autocomplete="email"></label>`
    + `<button type="button" class="btn primary" id="${btnId}">寄送登入連結</button>`
    + `<p class="hint">免密碼登入：輸入購買時提供的 Gmail，我們寄一封登入連結到信箱，點連結即登入。購買後提供 Gmail 開通付費版。</p>`;
}
function bindLoginForm(inputId, btnId) {
  const b = $(btnId), inp = $(inputId);
  if (b) b.addEventListener('click', () => sendMagicLink(inp && inp.value));
  if (inp) inp.addEventListener('keydown', e => { if (e.key === 'Enter') sendMagicLink(inp.value); });
}
// 設定頁帳號區＋表頭方案徽章：依登入狀態重繪
function syncAccountUI() {
  const u = currentUser(), paid = isPaid(), exp = licenseExpiry();
  const badge = $('planBadge');
  if (badge) { badge.textContent = paid ? '付費版' : '免費版'; badge.classList.toggle('paid', paid); }
  const box = $('accountBody'); if (!box) return;
  if (!u) {
    box.innerHTML = `<p class="hint">目前為免費版：名單顯示排行最後 3 檔。登入後可查看方案狀態。</p>`
      + loginFormHtml('inpAccountEmail', 'btnAccountLogin');
  } else {
    box.innerHTML = `<div class="account-row"><span class="account-email">${escapeHtml(u.email)}</span>`
      + `<span class="plan-chip${paid ? ' paid' : ''}">${paid ? '付費版' : '免費版'}</span></div>`
      + (paid && exp ? `<p class="hint">授權到期：${exp}</p>` : '')
      + (!paid ? `<p class="hint">尚未開通付費版。購買後提供 Gmail 開通，開通後重新登入即可使用。</p>` : '')
      + `<button type="button" class="btn small" id="btnSignOut">登出</button>`;
  }
  bindLoginForm('inpAccountEmail', 'btnAccountLogin');
  const so = $('btnSignOut'); if (so) so.addEventListener('click', signOut);
  const pu = $('paywallUser');
  if (pu) pu.textContent = u ? `目前登入：${u.email}（${paid ? '付費版' : '免費版'}${paid && exp ? `，授權到期：${exp}` : ''}）` : '';
}
// 付費牆／登入 modal（所有付費功能共用同一顆）
function openPaywall(msg) {
  const m = $('paywallMsg');
  if (m) { m.textContent = msg || ''; m.classList.toggle('hidden', !msg); }
  syncAccountUI();
  const d = $('paywallDialog');
  if (d && d.showModal && !d.open) d.showModal();
}
function mockSignIn(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { showToast('請輸入有效的 email'); return false; }
  try { localStorage.setItem(MOCK_SESSION_KEY, JSON.stringify({ email: e })); } catch (err) { /* 隱私模式寫入失敗時僅本次瀏覽有效 */ }
  const d = $('paywallDialog'); if (d && d.open) d.close();
  onAuthChanged();
  showToast(`已登入：${e}（${isPaid() ? '付費版' : '免費版'}）`);
  return true;
}
async function signOut() {
  if (MOCK_MODE) {
    try { localStorage.removeItem(MOCK_SESSION_KEY); } catch (e) { /* 同上 */ }
    onAuthChanged();
  } else {
    const sb = supabaseClient();
    if (sb) { try { await sb.auth.signOut(); } catch (e) { /* 網路失敗仍清本機狀態 */ } }
    authUser = null; authLicense = { paid: false, expires: null };
    onAuthChanged();
  }
  showToast('已登出，目前為免費版');
}
// 登入狀態改變後：帳號區、名單顯示範圍、歷史明細一起收斂；免費版不得停留在營收檢視
function onAuthChanged() {
  syncAccountUI();
  if (!isPaid() && typeof revView === 'function' && revView()) {
    setListOptions('preset', 'candidates');
    state.revArmed = false; state.revHistShown = false;
    syncModeUI();
  }
  renderList();
  if (state.selected && state.selected._history && !revActive()) renderHistory(state.selected);
  if (state.selected && !revActive()) renderRevHist(state.selected);
}
function initLicenseUI() {
  syncAccountUI();
  initAuth();
  const badge = $('planBadge'); if (badge) badge.addEventListener('click', () => openPaywall(''));
  bindLoginForm('inpLoginEmail', 'btnMagicLink');
  const ml = $('btnMockLogin');
  if (ml) ml.addEventListener('click', () => mockSignIn($('inpMockEmail').value));
  const inp = $('inpMockEmail');
  if (inp) inp.addEventListener('keydown', e => { if (e.key === 'Enter') mockSignIn(inp.value); });
  const cl = $('btnPaywallClose');
  if (cl) cl.addEventListener('click', () => { const d = $('paywallDialog'); if (d && d.open) d.close(); });
  document.addEventListener('click', e => {
    const b = e.target && e.target.closest ? e.target.closest('[data-paywall]') : null;
    if (b) openPaywall(b.getAttribute('data-paywall'));
  });
}
function fmtUpd(iso) { const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); }
function setBusy(b) {
  state.busy = b;
  $('btnScan').disabled = b; $('btnStop').disabled = !b;
  $('btnStop').classList.toggle('hidden', !b); // 停止鈕只在掃描／背景工作進行中顯示
  const cb = $('btnScanCompact'); if (cb) cb.disabled = b;
  const sc = $('btnStopCompact'); if (sc) { sc.classList.toggle('hidden', !b); sc.disabled = !b; } // 精簡列的停止鈕：掃描中才出現（精簡列會藏掉一般掃描列，停止鈕不能跟著消失）
}
function updateScanLabel() { $('btnScan').textContent = state.scanDone ? '↻ 重新執行篩選' : '▶ 執行篩選'; }
function presetKeyNow() {
  const t = +$('inpMinTech').value || 0, e = +$('inpMinEntry').value || 0, h = minHitsNow();
  for (const k in PRESETS) if (PRESETS[k].tech === t && PRESETS[k].entry === e && PRESETS[k].hits === h) return k;
  return '';
}
function minHitsNow() { const el = $('inpMinHits'); const v = el ? parseInt(el.value, 10) : 7; return Number.isFinite(v) ? Math.max(0, Math.min(13, v)) : 7; }
function updateCompactInfo() {
  const c = $('compactInfo'); if (!c) return;
  if (revActive() || state.revArmed) { c.textContent = `營收｜${Math.min(state.results[revView() || 'rev'].length, scanOpts().topN)} 檔`; return; }
  const key = presetKeyNow();
  const name = key === 'strict' ? 'A 組' : key === 'steady' ? 'B 組' : key === 'active' ? 'C 組' : key === 'all' ? '不設門檻' : '自訂';
  c.textContent = `${name}｜${state.results.candidates.length} 檔`;
}

// ---------- 設定保存 (#65；不含 API Key #68) ----------
const SETTING_IDS = ['inpTopN', 'inpMinTech', 'inpMinAmount', 'selPeriod', 'selSort', 'inpMinEntry', 'inpMinHits', 'chkEtf', 'inpModel', 'inpDays', 'inpRevTier', 'inpRevYoy', 'inpRevWindow'];
function saveSettings() {
  const d = {};
  for (const id of SETTING_IDS) { const el = $(id); d[id] = el.type === 'checkbox' ? el.checked : el.value; }
  localStorage.setItem('twstock_settings', JSON.stringify(d));
}
function loadSettings() {
  try {
    const d = JSON.parse(localStorage.getItem('twstock_settings') || '{}');
    for (const id of SETTING_IDS) if (id in d) { const el = $(id); if (el.type === 'checkbox') el.checked = !!d[id]; else el.value = d[id]; }
    // 舊存檔排序名稱對應到白話名稱（行為對應見 core.js scan 排序註記）
    const sortMap = { '技術條件優先': '條件最多', '條件符合度優先': '最接近試算區間' }; // 舊存檔名稱對應
    if (sortMap[$('selSort').value]) $('selSort').value = sortMap[$('selSort').value];
    if (![...$('selSort').options].some(o => o.value === $('selSort').value)) $('selSort').value = '綜合模式';
    return d;
  } catch (e) { return {}; }
}
// ---------- 範例條件組預設（把分數門檻藏在直觀名稱後面） ----------
// 成立項數滑桿 ↔ 雙門檻對照表（映射設計）：
// 滑桿值 = 13 項技術條件中實際成立項數的下限（core scan 的 minHits，真實計數，
// 不是把分數換算成項數）。拉動滑桿時同時依本表填入技術條件分／條件符合度門檻，
// 三個門檻同時成立才進符合條件名單。錨點與既有範例條件組完全一致：
// 7 項＝C 門檻低（50／30，預設）、9 項＝B 門檻中（65／45）、11 項＝A 門檻高（75／60）、
// 不設門檻＝0／0；其餘項數以單調遞增的內插值填入。進階數值欄位可再自行修改
// 技術分／符合度，此時成立項數門檻維持滑桿所示值，條件組名稱改顯示「我的條件」。
const HITS_MAP = {
  0: [0, 0], 1: [8, 5], 2: [15, 8], 3: [22, 12], 4: [30, 16], 5: [38, 20], 6: [44, 25],
  7: [50, 30], 8: [58, 38], 9: [65, 45], 10: [70, 52], 11: [75, 60], 12: [82, 68], 13: [88, 75],
};
const PRESETS = {
  strict: { tech: 75, entry: 60, hits: 11, label: '範例條件組 A（門檻高）', short: 'A 門檻高', sub: '11 項', desc: '範例條件組 A（門檻高，符合的股票較少）：成立至少 11/13 項、技術條件分 ≥ 75、條件符合度 ≥ 60。門檻高只是符合的股票較少，不代表品質較好。點按只把條件填入欄位（可自行修改），按「執行篩選」才產生名單。' },
  steady: { tech: 65, entry: 45, hits: 9, label: '範例條件組 B（門檻中）', short: 'B 門檻中', sub: '9 項', desc: '範例條件組 B（門檻中，符合數量適中）：成立至少 9/13 項、技術條件分 ≥ 65、條件符合度 ≥ 45。點按只把條件填入欄位（可自行修改），按「執行篩選」才產生名單。' },
  active: { tech: 50, entry: 30, hits: 7, label: '範例條件組 C（門檻低）', short: 'C 門檻低', sub: '7 項', desc: '範例條件組 C（門檻低，符合的股票較多）：成立至少 7/13 項、技術條件分 ≥ 50、條件符合度 ≥ 30。點按只把條件填入欄位（可自行修改），按「執行篩選」才產生名單。' },
  all:    { tech: 0,  entry: 0,  hits: 0, label: '不設門檻', short: '不設門檻', sub: '門檻皆不設', desc: '不設門檻：成立項數、技術條件分、條件符合度皆不設下限（仍套用基本檢查）。點按只把條件填入欄位，按「執行篩選」才產生名單。' },
};
function syncHitsUI() {
  const v = minHitsNow();
  const el = $('minHitsVal'); if (el) el.textContent = v === 0 ? '不設門檻' : `${v} / 13 項`;
  const slider = $('inpMinHits'); if (slider && +slider.value !== v) slider.value = v;
}
function syncAmountTierUI() {
  const sel = $('selAmountTier'); if (!sel) return;
  const amt = String(+$('inpMinAmount').value || 0);
  sel.value = ['0', '100', '500', '2000'].includes(amt) ? amt : 'custom';
}
function syncSortChips() {
  const v = $('selSort') ? $('selSort').value : '綜合模式';
  document.querySelectorAll('#sortChips button').forEach(b => b.setAttribute('aria-pressed', b.dataset.sortplain === v ? 'true' : 'false'));
}
// 白話定義（條件區與按鈕說明共用）：事實型措辭，不含推介語意
const SCORE_DEFS = '技術條件分＝13 項技術條件符合的程度；條件符合度＝接近你設定條件的程度。';
// 五顆按鈕（四顆風格預設＋營收事件）是單一互斥群組：任何時刻恰好一顆「使用中」。
// 營收模式（revActive）時四顆預設一律非 active、說明文字改營收定義、摘要改營收脈絡，
// 全部由 markPreset／syncRevButton／refreshSumLine 依目前模式統一渲染（syncModeUI）。
function setPendingExec(v) {
  state.pendingExec = v;
  const b = $('pendingBanner');
  if (b) {
    b.classList.toggle('hidden', !v);
    if (v) {
      const hasOld = !!document.querySelector('#resultBody tr:not(.skeleton-row)');
      b.textContent = hasOld
        ? '尚未執行：條件已填入，下方是舊名單，按「執行篩選」產生新名單。'
        : '尚未執行：條件已填入，按「執行篩選」產生名單。';
    }
  }
  const w = $('listWrap'); if (w) w.classList.toggle('stale', v);
  if (v) { const eh = $('emptyHint'); if (eh) eh.classList.add('hidden'); } // 黃色提示只留這一條
}
function markPreset() {
  syncHitsUI(); syncAmountTierUI(); syncSortChips();
  const active = presetKeyNow();
  state.presetLabel = active ? PRESETS[active].label : '我的條件';
  const rev = revActive();
  document.querySelectorAll('.preset').forEach(b => {
    const p = PRESETS[b.dataset.preset]; if (!p) return; // 營收事件鈕（data-preset="rev"）不是風格預設，由 syncRevButton 管理
    const isA = !rev && !state.revArmed && b.dataset.preset === active; // 營收模式／已填營收條件時預設鈕讓位，維持互斥
    b.classList.toggle('active', isA);
    const cnt = (state.mode === 'real' && state.presetCounts) ? state.presetCounts[b.dataset.preset] : null;
    b.innerHTML = `<span class="p-name">${p.short || p.label}</span><span class="p-sub">${p.sub}${cnt != null ? `・約符合 ${cnt} 檔` : ''}${isA ? '・✓ 使用中' : ''}</span>`;
  });
  const ss = $('settingsSummary');
  if (ss) ss.textContent = `篩選條件設定（目前：${rev || state.revArmed ? '營收事件' : state.presetLabel}）`;
  const guide = $('guideLine');
  if (guide) {
    let txt = rev ? '營收事件模式：條件可調整，按名單下拉查看事件名單。' : state.revArmed ? '營收事件條件已填入（年增門檻／事件窗／分層日可在下方修改），按「執行篩選」才產生名單。' : state.presetLabel === '我的條件' ? '我的條件已預填在下方欄位（可修改），按「執行篩選」查看符合條件的股票。' : `${state.presetLabel}的條件已預填在下方欄位（可修改），按「執行篩選」查看符合條件的股票。`;
    const cnt = active && state.mode === 'real' && state.presetCounts ? state.presetCounts[active] : null;
    if (!rev && !state.revArmed && cnt === 0) {
      txt += active === 'active' || active === 'all'
        ? '此條件組約 0 檔符合，可改選「不設門檻」或放寬下方條件再執行。'
        : '此條件組約 0 檔符合，可改選範例條件組 C（門檻低）再執行。';
    }
    guide.textContent = txt;
  }
  const hint = $('presetHint');
  if (hint) { hint.textContent = rev || state.revArmed ? REV_DEF : ''; hint.classList.toggle('hidden', !(rev || state.revArmed)); } // 說明收斂：按鈕副標＋預估檔數＋引導列已足夠，不再三段重複
  updateCompactInfo(); syncRevParams();
}
// 模式切換的統一收斂點：按鈕 active、說明、摘要、精簡列一次對齊目前模式
function syncModeUI() { markPreset(); syncRevButton(); refreshSumLine(); syncRevSortUI(); }
async function applyPreset(k) {
  const p = PRESETS[k]; if (!p) return;
  state.revArmed = false;
  $('inpFilter').value = ''; // 切換預設時清空名單關鍵字，避免殘留關鍵字把新名單濾成空的、誤以為選不到股票
  if (revView()) { setListOptions('preset', 'candidates'); state.revHistShown = false; } // 離開營收模式（符合條件／觀察任一檢視）：下拉先換回預設模式選項並切回候選名單，markPreset 才能正確渲染預設群組
  $('inpMinTech').value = p.tech; $('inpMinEntry').value = p.entry; $('inpMinHits').value = p.hits;
  saveSettings(); syncModeUI();
  setPendingExec(true);
  log(`已填入「${p.label}」條件（成立至少 ${p.hits}/13 項、技術條件分 ≥ ${p.tech}、條件符合度 ≥ ${p.entry}），尚未執行`);
  setProgress(0, ''); // 尚未執行提示只留黃色橫幅一條
}

function scanOpts() {
  return {
    topN: Math.max(1, Math.min(9999, +$('inpTopN').value || 10)),
    minTech: +$('inpMinTech').value || 0,
    minAvgAmountM: +$('inpMinAmount').value || 0,
    minEntry: +$('inpMinEntry').value || 0,
    minHits: minHitsNow(),
    includeETF: $('chkEtf').checked,
    periodMode: $('selPeriod').value,
    sortMode: $('selSort').value,
  };
}

// 各範例條件組「約符合 N 檔」：資料載入後背景跑一次全量分析（門檻 0/0，其餘條件同目前設定），
// 再依各組門檻計數；口徑與 scan 候選一致（狀態非條件失效／價格偏離均線、試算比例 ≥1.5）。
function computePresetCounts() {
  const stocks = stocksNow();
  if (!stocks.length || state.mode !== 'real') return;
  try {
    const o = scanOpts();
    const res = TWCore.scan(stocks, { ...o, topN: 9999, minTech: 0, minEntry: 0, minHits: 0 });
    const pool = [...res.allCandidates, ...res.watch];
    const counts = {};
    for (const k in PRESETS) {
      const p = PRESETS[k];
      counts[k] = pool.filter(a => a.hit.length >= p.hits && a.techScore >= p.tech && a.entryScore >= p.entry &&
        a.status !== '條件失效' && a.status !== '價格偏離均線' && a.strat.rr >= 1.5).length;
    }
    state.presetCounts = counts;
    markPreset();
  } catch (e) { /* 預估失敗不影響主流程 */ }
}

// ---------- IndexedDB 持久化（匯入資料） ----------
const idb = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('twstock_ai', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { idb.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  async set(k, v) { if (!idb.db) return false; return new Promise(res => { try { const tx = idb.db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false); } catch (e) { res(false); } }); },
  async get(k) { if (!idb.db) return null; return new Promise(res => { const rq = idb.db.transaction('kv').objectStore('kv').get(k); rq.onsuccess = () => res(rq.result ?? null); rq.onerror = () => res(null); }); },
};
async function persistReal() { try { await idb.set('realStocks', state.realStocks); } catch (e) { log('匯入資料保存失敗（可能超過瀏覽器儲存上限）：' + e.message); } }

// ---------- 資料狀態列 (#31-33) ----------
function refreshStatus() {
  const stocks = stocksNow();
  let latest = '';
  for (const s of stocks) { const d = s.bars.dates.at(-1); if (d && d > latest) latest = d; }
  const ml = $('marketLine');
  if (ml) ml.textContent = stocks.length
    ? `從 ${stocks.length.toLocaleString()} 檔股票中篩出符合你條件的名單，不提供買賣建議`
    : '從全市場股票中篩出符合你條件的名單，不提供買賣建議';
  // B1：表頭只給一行一致狀態（資料模式＋篩選狀態），不再同時出現互相矛盾的訊息
  const modeTxt = state.mode === 'demo' ? '示範資料模式' : '正式資料模式';
  const scanTxt = state.scanDone ? `已篩選 ${state.totalCandidates || state.results.candidates.length} 檔` : '尚未篩選';
  if (!stocks.length && state.mode === 'real' && !backendLoaded && !state.dataError) {
    $('dataStatus').textContent = '資料載入中…'; // 篩選狀態只由下方狀態列呈現一次，不重複
  } else if (state.dataError && state.mode === 'real' && !stocks.length) {
    $('dataStatus').textContent = '資料下載失敗';
  } else {
    $('dataStatus').textContent = `${modeTxt}｜${scanTxt}｜${stocks.length} 檔｜最新資料：${latest || '—'}`;
  }
  let stale = false;
  if (state.mode === 'real' && latest) stale = (Date.now() - new Date(latest).getTime()) / 86400000 >= 5; // #32
  $('staleWarn').classList.toggle('hidden', !stale);
  return latest;
}
// A1：載入／重新下載資料後回到「條件已填入、尚未執行」——清空舊名單與選取，
// 絕不自動執行篩選；使用者按「執行篩選」才產生名單。
function resetToPending(promptMsg) {
  state.results = { candidates: [], watch: [], custom: [], rev: [], revwatch: [] };
  state.selected = null; state.selectedStock = null;
  state.scanDone = false; state.sumBase = null; state.totalCandidates = 0;
  state.revArmed = false; state.revHistShown = false;
  updateScanLabel();
  const rb = $('resultBody');
  if (rb) rb.innerHTML = '<tr class="skeleton-row"><td colspan="18" class="skeleton">條件已填入，尚未執行。按「執行篩選」查看符合條件的股票。</td></tr>';
  const eh = $('emptyHint'); if (eh) eh.classList.add('hidden');
  const sc = $('strategyCard'); if (sc) sc.textContent = '尚未執行篩選；按「執行篩選」產生名單後，再選擇股票查看明細。';
  const td = $('techDetail'); if (td) td.textContent = '尚未選取股票';
  const sl = $('selList'); if (sl && revView()) setListOptions('preset', 'candidates');
  setPendingExec(true);
  const b = $('pendingBanner');
  if (b) b.textContent = promptMsg || '尚未執行：條件已填入，按「執行篩選」產生名單。';
  const sum = $('sumLine'); if (sum) sum.textContent = '';
  const comp = $('sumComp'); if (comp) { comp.classList.add('hidden'); comp.textContent = ''; }
  const srow = $('scanSummary'); if (srow) srow.classList.add('hidden'); // 尚未篩選只在狀態列出現一次
  refreshStatus(); syncModeUI();
}

// ---------- CSV 匯入 (#49-50) ----------
const CSV_ALIAS = { code: ['code', '代號', '股票代號', '證券代號'], name: ['name', '名稱', '股票名稱'], market: ['market', '市場'],
  date: ['date', '日期', '交易日期'], open: ['open', '開盤', '開盤價'], high: ['high', '最高', '最高價'], low: ['low', '最低', '最低價'],
  close: ['close', '收盤', '收盤價'], volume: ['volume', '成交量', '成交股數'], amount: ['amount', '成交金額', '成交值'] };
function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(x => x.trim());
  if (lines.length < 2) throw new Error('CSV 內容不足');
  const head = lines[0].split(',').map(h => h.trim());
  const idx = {};
  for (const [key, aliases] of Object.entries(CSV_ALIAS)) { idx[key] = head.findIndex(h => aliases.includes(h)); }
  if (idx.code < 0 || idx.date < 0 || idx.close < 0) throw new Error('CSV 需至少包含 代號、日期、收盤 欄位');
  const byCode = new Map();
  for (let li = 1; li < lines.length; li++) {
    const c = lines[li].split(',');
    const code = String(c[idx.code]).trim().padStart(4, '0');
    const get = (k, def = 0) => idx[k] >= 0 && c[idx[k]] !== '' ? parseFloat(String(c[idx[k]]).replace(/,/g, '')) : def;
    const row = { date: String(c[idx.date]).trim().replace(/\//g, '-'), open: get('open'), high: get('high'), low: get('low'), close: get('close'), volume: get('volume'), amount: get('amount') };
    if (!row.date || !(row.close > 0)) continue;
    if (!byCode.has(code)) byCode.set(code, { code, name: idx.name >= 0 ? String(c[idx.name]).trim() : code, market: idx.market >= 0 ? String(c[idx.market]).trim().toUpperCase() : 'TWSE', rows: [] });
    byCode.get(code).rows.push(row);
  }
  const stocks = [];
  for (const s of byCode.values()) {
    s.rows.sort((a, b) => a.date < b.date ? -1 : 1);
    stocks.push({ code: s.code, name: s.name, market: s.market.includes('TP') || s.market.includes('櫃') ? 'TPEX' : 'TWSE', isDemo: false,
      bars: { dates: s.rows.map(r => r.date), open: s.rows.map(r => r.open || r.close), high: s.rows.map(r => r.high || r.close), low: s.rows.map(r => r.low || r.close), close: s.rows.map(r => r.close), volume: s.rows.map(r => r.volume), amount: s.rows.map(r => r.amount) } });
  }
  return stocks;
}

// ---------- 後端資料包自動載入（GitHub Actions 排程更新 → 靜態檔案） ----------
// 資料來源（2026-11-15 起）：主要來源為專用資料 repo（linhinet7451/twstock-ai-data）的 Pages，
// 主要來源失敗時自動改用本站 data/ 的凍結舊副本。manifest、掃描包、完整歷史三種抓取
// 一律走 fetchDataJson / fetchDataGzip 單一入口；某來源成功後記住它，本次工作階段沿用。
// 每個來源內先重試（首次＋2 次，退避 0.8s／2s）：fetch 拋錯、HTTP 非 200、gzip 解壓或
// JSON 解析失敗都算一次失敗，吃掉下載中途瞬斷這類暫時故障；來源 3 次都失敗才換下一個來源。
const DATA_BASES = [
  'https://linhinet7451.github.io/twstock-ai-data/data/',
  'data/',
];
let dataBaseIdx = 0;
const DATA_RETRY_DELAYS = [800, 2000];
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
async function withDataBase(fn, signal) {
  let lastErr = null;
  for (let i = dataBaseIdx; i < DATA_BASES.length; i++) {
    for (let attempt = 0; attempt <= DATA_RETRY_DELAYS.length; attempt++) {
      if (signal && signal.aborted) throw new Error('資料下載已取消');
      try {
        const r = await fn(DATA_BASES[i]);
        dataBaseIdx = i;
        return r;
      } catch (e) {
        if (signal && signal.aborted) throw e; // 使用者切示範／換資料來源：立刻停，不重試、不換來源
        lastErr = e;
        if (e && /DecompressionStream/.test(e.message || '')) throw e; // 瀏覽器不支援解壓：重試或換來源都沒用
        if (e && e.status === 404) break; // 404 是確定性結果（如查無代號的歷史檔）：不重試，直接換來源，查無提示才不會遲到數秒
        if (attempt < DATA_RETRY_DELAYS.length) await sleepMs(DATA_RETRY_DELAYS[attempt]);
      }
    }
  }
  throw lastErr || new Error('資料來源無回應');
}
async function fetchDataJson(path, signal) {
  return withDataBase(async base => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000); // 單次嘗試逾時，避免連線卡死無限等待
    const onAbort = () => ctrl.abort();
    if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      const resp = await fetch(base + path, { cache: 'no-store', signal: ctrl.signal });
      if (!resp.ok) { const e = new Error('HTTP ' + resp.status + ' ' + base + path); e.status = resp.status; throw e; }
      return await resp.json();
    } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); }
  }, signal);
}
async function fetchDataGzip(path, onProgress, signal) {
  return withDataBase(base => fetchGzipJson(base + path, onProgress, signal), signal);
}
async function fetchDataGzipBytes(path, onProgress, signal) {
  return withDataBase(base => fetchGzipJsonBytes(base + path, onProgress, signal), signal);
}
async function fetchGzipJson(url, onProgress, signal) {
  return (await fetchGzipJsonBytes(url, onProgress, signal)).json;
}
// 下載 gzip 並回傳 {json, buffer}（buffer 供 IndexedDB 快取原封存入）。
// 逾時改「無活動逾時」：連續 20 秒沒收到任何位元組才中止——舊版固定總逾時 20 秒，
// 16.6MB 掃描包在慢速 4G 必被砍掉重來、進度永遠卡在低百分比（2026-12-14 實機回報）。
async function fetchGzipJsonBytes(url, onProgress, signal) {
  const ctrl = new AbortController();
  let timer = null;
  const armTimer = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), 20000); };
  const onAbort = () => ctrl.abort();
  if (signal) { if (signal.aborted) ctrl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  try {
    armTimer();
    const resp = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    if (!resp.ok) { const e = new Error('HTTP ' + resp.status + ' ' + url); e.status = resp.status; throw e; }
    if (typeof DecompressionStream === 'undefined' || !resp.body) {
      throw new Error('瀏覽器不支援 gzip 解壓（DecompressionStream），請更新瀏覽器');
    }
    const total = +resp.headers.get('Content-Length') || 0;
    const reader = resp.body.getReader();
    const chunks = []; let loaded = 0, lastShown = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      armTimer(); // 有進度就不算卡死
      chunks.push(value); loaded += value.byteLength;
      if (onProgress) {
        const pct = total ? Math.floor(loaded / total * 100) : Math.floor(loaded / 262144);
        if (pct !== lastShown) { lastShown = pct; onProgress(loaded, total); }
      }
    }
    const buffer = await new Blob(chunks).arrayBuffer();
    const json = await gunzipJson(buffer);
    return { json, buffer };
  } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); }
}
async function gunzipJson(buffer) {
  const pipe = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(pipe).text());
}
// ---------- E1 營收事件（月營收年增 > 20% 公布後 20 個交易日內） ----------
// revenue.json.gz 是可選資料：與後端主資料平行加載，抓不到（404／失敗）就靜默維持
// 無營收模式，絕不可讓主載入失敗或跳錯誤提示。標記皆為事實陳述（營收月份＋年增率）。
const REV_DEF = '營收事件：月營收年增超過你設定的門檻（範例 20%），公布後你設定的交易日窗內（範例 20 日）。歷史統計見「歷史表現」分頁；過去績效不代表未來。';
function revYoyPct() { const el = $('inpRevYoy'); let v = el ? parseFloat(el.value) : 20; if (!Number.isFinite(v)) v = 20; return Math.max(0, Math.min(200, v)); }
function revWindowDays() { const el = $('inpRevWindow'); let v = el ? parseInt(el.value, 10) : 20; if (!Number.isFinite(v)) v = 20; return Math.max(1, Math.min(20, v)); }
// 事件分層日：使用者可在「篩選條件設定」自訂（1–19，預設 10，持久化於 twstock_settings）。
// age <= 分層日為營收事件、分層日 < age <= 20 為營收事件（後段）；年增門檻 > 20% 與事件窗
// 20 日是 E1 驗證標準、鎖定不給改，故只有分層日開放自訂。
function revTierDays() {
  const el = $('inpRevTier');
  let v = el ? parseInt(el.value, 10) : 10;
  if (!Number.isFinite(v)) v = 10;
  return Math.max(1, Math.min(19, v));
}
// 營收名單排序：Excel 式多重排序鍵——可疊加、可逐一取消。revSortKeys 為有序陣列，
// 元素 ⊆ {tech, entry, yoy, fresh}、不重複、最多 4；順序即加入順序（先加的先排：
// 主鍵 → 次鍵 → …，同 Excel 的 Sort by / Then by）。[]＝預設：沿用 buildRevList 的
// 新鮮度原序不重排，與改版前完全相同。只影響營收檢視的顯示順序：state.results 的
// 分層與內容不動，預設模式名單的排序（篩選條件設定的 sortMode）不在此範圍、不受影響。
// 持久化鍵 twstock_rev_sort_keys（JSON 陣列字串）；舊單選鍵 twstock_rev_sort 於新鍵
// 不存在時一次性遷移：tech→[tech]、entry→[entry]、yoy→[yoy]、fresh→[]、
// both→[tech, entry]，遷移後寫入新鍵。讀取一律清洗（非法值／重複剔除），不 throw。
const REV_SORT_DEFS = [['tech', '技術分'], ['entry', '條件符合度'], ['yoy', '年增'], ['fresh', '事件新鮮度']];
const REV_SORT_VALID = REV_SORT_DEFS.map(d => d[0]);
const REV_SORT_LABEL = {};
REV_SORT_DEFS.forEach(d => { REV_SORT_LABEL[d[0]] = d[1]; });
let revSortKeysCache = null; // null＝尚未自 localStorage 讀取
function sanitizeRevSortKeys(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const k of v) if (REV_SORT_VALID.includes(k) && !out.includes(k)) out.push(k);
  return out.slice(0, 4);
}
function persistRevSortKeys(keys) {
  try { localStorage.setItem('twstock_rev_sort_keys', JSON.stringify(keys)); } catch (e) { /* 寫入失敗（如隱私模式）時僅本次瀏覽有效 */ }
}
function revSortKeys() {
  if (revSortKeysCache) return revSortKeysCache;
  let keys = [];
  try {
    const raw = localStorage.getItem('twstock_rev_sort_keys');
    if (raw != null) keys = sanitizeRevSortKeys(JSON.parse(raw));
    else {
      const old = localStorage.getItem('twstock_rev_sort');
      if (old != null) { // 舊單選鍵遷移（僅在新鍵不存在時發生一次）
        const mig = { tech: ['tech'], entry: ['entry'], yoy: ['yoy'], fresh: [], both: ['tech', 'entry'] };
        keys = Object.prototype.hasOwnProperty.call(mig, old) ? [...mig[old]] : [];
        persistRevSortKeys(keys);
      }
    }
  } catch (e) { keys = []; } // 解析失敗（非法 JSON 等）→ 回退預設，不中斷頁面
  revSortKeysCache = keys;
  return revSortKeysCache;
}
function setRevSortKeys(keys) {
  revSortKeysCache = sanitizeRevSortKeys(keys);
  persistRevSortKeys(revSortKeysCache);
  renderList(); // 即時重排目前名單，不需重掃；renderList 內含 syncRevSortUI 與標頭更新
}
// 檢視標頭的排序說明（跟著目前鍵列走；無鍵時的文字與改版前完全相同）
function revSortText() {
  const keys = revSortKeys();
  if (!keys.length) return '事件新到舊、年增高到低';
  return keys.map(k => REV_SORT_LABEL[k]).join(' → ') + '（皆高到低）';
}
// 單鍵比較（沿用既有語意）：tech/entry/yoy 降冪；fresh 年齡小到大、同 age 再 yoy 大到小。
function cmpRevKey(k, a, b) {
  if (k === 'tech') return b.techScore - a.techScore;
  if (k === 'entry') return b.entryScore - a.entryScore;
  if (k === 'yoy') return (b._rev ? b._rev.yoy : -Infinity) - (a._rev ? a._rev.yoy : -Infinity);
  if (k === 'fresh') {
    const d = (a._rev ? a._rev.age : 0) - (b._rev ? b._rev.age : 0);
    if (d) return d;
    return (b._rev ? b._rev.yoy : 0) - (a._rev ? a._rev.yoy : 0);
  }
  return 0;
}
// 多鍵比較：依鍵列順序逐鍵比，全平手時最終 tie-break 沿用既有 age 小到大、yoy 大到小、代號小到大。
function cmpRevSort(a, b) {
  for (const k of revSortKeys()) {
    const d = cmpRevKey(k, a, b);
    if (d) return d;
  }
  let d = (a._rev ? a._rev.age : 0) - (b._rev ? b._rev.age : 0);
  if (d) return d;
  d = (b._rev ? b._rev.yoy : 0) - (a._rev ? a._rev.yoy : 0);
  if (d) return d;
  return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
}
// 排序 UI 只在營收模式顯示（預設模式隱藏）：chips 依鍵列順序編號（× 可逐一移除）、
// 加入下拉只列未啟用的鍵（4 鍵全啟用時隱藏）、有鍵時才顯示「清除」。
function syncRevSortUI() {
  const box = $('revSortBox'); if (!box) return;
  const keys = revSortKeys();
  box.classList.toggle('hidden', !revActive());
  const chips = $('revSortChips');
  if (chips) chips.innerHTML = keys.map((k, i) =>
    `<span class="rev-sort-chip">${i + 1} ${REV_SORT_LABEL[k]}<button type="button" class="rev-sort-x" data-revkey="${k}" aria-label="移除排序：${REV_SORT_LABEL[k]}">×</button></span>`).join('');
  const add = $('selRevSortAdd');
  if (add) {
    const unused = REV_SORT_VALID.filter(k => !keys.includes(k));
    add.innerHTML = '<option value="">＋加入排序</option>' + unused.map(k => `<option value="${k}">${REV_SORT_LABEL[k]}</option>`).join('');
    add.value = '';
    add.classList.toggle('hidden', !unused.length);
  }
  const clear = $('btnRevSortClear');
  if (clear) clear.classList.toggle('hidden', !keys.length);
}
// 檢視標頭的分層定義（跟著分層日設定值走）：E1 全集（age <= 20）依新鮮度拆兩層
const revRecDef = () => `營收事件：月營收年增 > ${revYoyPct()}%（你設定的門檻），事件後 ${revTierDays()} 個交易日內；歷史統計：2017–2022 正報酬率 49.5% 對基準 45.1%，近一年站內資料（2025-12-11～2026-12-11，7,540 次事件）正報酬率 41.1%、平均報酬 +0.44%、中位數 −2.00%，同期間全市場基準正報酬率 40.0%（歷史表現分頁即時重算）；過去績效不代表未來`;
const revWatchDef = () => `營收事件（後段）：月營收年增 > ${revYoyPct()}%（你設定的門檻），事件後 ${revTierDays() + 1}–${revWindowDays()} 個交易日；過去績效不代表未來`;
const HIST_STANDBY = '還沒算過。按上面的按鈕查看過去訊號後的統計。';
// 目前檢視是否為營收檢視（rev＝營收事件／revwatch＝營收事件（後段）），是回傳其 value、否則回傳 ''
function revView() {
  const v = $('selList') ? $('selList').value : '';
  return v === 'rev' || v === 'revwatch' ? v : '';
}
// 營收模式的唯一判定：正式模式＋營收資料已載入＋目前檢視為營收事件或營收事件（後段）（兩檢視共用同一模式）
function revActive() {
  return state.mode === 'real' && !!state.revenue && !!revView();
}
function revInfo(code) {
  if (state.mode !== 'real' || !state.revenue || !state.revenue.stocks) return null;
  return state.revenue.stocks[code] || null;
}
function revIsEvent(info) { return !!info && info.age != null && info.age <= 20; }
// info.m 是營收所屬月（如 2026-10）；月營收於次月公布，標籤同時寫明公布月避免誤讀為當月營收
function revMonthText(m) {
  const mm = parseInt(String(m).slice(5), 10);
  if (!mm) return '';
  return `${mm}月營收（${mm === 12 ? 1 : mm + 1}月公布）`;
}
function revBadgeHtml(a) {
  if (!a || a.isDemo) return '';
  // 兩套徹底分離：營收標籤只在營收檢視（符合條件／觀察）內渲染（那是事件名單本體資訊）；
  // 主名單（符合條件／觀察／查詢）的列不顯示營收標籤，個股層級改由展開欄位與策略卡呈現。
  if (!revView()) return '';
  const info = revInfo(a.code);
  if (!revIsEvent(info)) return '';
  return ` <span class="badge b-rev">${revMonthText(info.m)} ${fmtYoyCap(info.yoy)}</span>`;
}
function refreshSumLine() {
  const el = $('sumLine'); if (!el) return;
  const srow = $('scanSummary');
  if (revActive()) { // 營收模式：摘要切換為營收脈絡（符合條件／觀察雙計數），不殘留預設掃描的數字
    if (srow) srow.classList.remove('hidden');
    if (state.revLoading) { el.textContent = '營收事件｜載入中…'; refreshCompLine(); return; } // 建名單期間只顯示過渡文字，不先跳定版數字
    const d = state.backendLatest || (state.revenue && state.revenue.latestDate) || '—';
    el.textContent = `營收事件 ${state.results.rev.length} 檔、觀察 ${state.results.revwatch.length} 檔｜最新行情 ${d}`;
    refreshCompLine();
    return;
  }
  if (state.sumBase == null) { el.textContent = ''; if (srow) srow.classList.add('hidden'); return; }
  if (srow) srow.classList.remove('hidden');
  el.textContent = state.sumBase; // 預設模式：已掃描／符合條件／觀察（不含營收事件計數，兩套分離）
  refreshCompLine();
}
// 掃描後現況一行（預設模式專屬）：符合條件名單的狀態組成，避免「範例條件組 C（門檻低） 10 檔全是價格略高於試算區間」
// 這種名稱與內容落差讓使用者誤讀；營收模式不套用（其摘要已是營收脈絡）。
function refreshCompLine() {
  const el = $('sumComp'); if (!el) return;
  const list = state.results.candidates;
  if (revActive() || !state.scanDone || !list.length) { el.classList.add('hidden'); el.textContent = ''; return; }
  const counts = {};
  for (const a of list) counts[a.status] = (counts[a.status] || 0) + 1;
  el.classList.remove('hidden');
  if (counts['價格略高於試算區間'] === list.length) {
    el.textContent = `顯示的 ${list.length} 檔現價目前皆略高於各自的試算區間上緣（範例值）。`;
    el.classList.remove('warn-line');
  } else {
    const order = ['價格接近試算區間', '價格略高於試算區間', '高於試算上緣', '價格偏離均線', '條件失效'];
    el.textContent = `顯示的 ${list.length} 檔：` + order.filter(s => counts[s]).map(s => `${s} ${counts[s]}`).join('、');
    el.classList.remove('warn-line');
  }
}
// 主名單第一層的營收數據（純文字、非標籤造型）：有營收資料的股票都在名稱欄下方
// 以小字顯示「M月營收 ±XX.X%」，不分是否達標事件，與其他數據欄同級。
// 營收檢視（符合條件／觀察）用狀態欄的事件標籤呈現同一資訊，故營收檢視不重複顯示此行。
function revTextHtml(a) {
  if (!a || a.isDemo) return '';
  if (revView()) return '';
  const info = revInfo(a.code);
  if (!info) return '';
  return `<div class="rev-sub">${revMonthText(info.m)} ${fmtYoyCap(info.yoy)}</div>`;
}
function loadRevenue(signal) {
  return fetchDataGzip('revenue.json.gz', null, signal).then(d => {
    if (signal && signal.aborted) return null; // 已切示範模式：背景結果不套用、不動畫面
    state.revenue = (d && d.stocks && typeof d.stocks === 'object') ? d : null;
    syncRevOption();
    if (state.revenue) {
      log(`營收資料載入：${Object.keys(state.revenue.stocks).length} 檔有月營收年增率（最新營收月 ${state.revenue.latestRevMonth || '—'}）`);
      refreshSumLine();
      buildRevList();
      if (state.scanDone) renderList();
      else if (state.selected) renderStrategyCard(state.selected);
    }
    return state.revenue;
  }).catch(() => { if (signal && signal.aborted) return null; state.revenue = null; syncRevOption(); return null; });
}
// ---------- 營收事件歷史（revstate 原始月營收序列） ----------
// revstate.json.gz 是後端狀態檔（同域 Pages 有發佈）：每檔近 26 個月的 (月份, 營收) 序列。
// 與 revenue.json.gz 一樣是可選資料：平行加載、抓不到就靜默無歷史功能。
// 涵蓋率仍在逐日累積（每日 +300 檔），用到它的功能都要能處理「這檔還沒有營收歷史」。
// 事件定義與後端 compute_revenue_payload／研究端 E1 逐字一致：
//   monthIdx = 年*12+(月-1)；M 月營收自 M+1 月 15 日起可用；YoY = 當月/去年同月 - 1
//   （去年同月缺漏或 <= 0 則不可計算）；事件 = YoY > 20%；事件日 = 該股 bars 中
//   第一個 >= 可用日的交易日；事件後 20 日報酬以事件日收盤持有起點、20 個交易日後收盤計，扣 0.5% 成本。
function loadRevstate(signal) {
  return fetchDataGzip('revstate.json.gz', null, signal).then(d => {
    if (signal && signal.aborted) return null;
    if (!d || !d.stocks || typeof d.stocks !== 'object') { state.revstate = null; state.revSeries = null; return null; }
    const map = new Map();
    for (const [code, pairs] of Object.entries(d.stocks)) {
      if (!Array.isArray(pairs)) continue;
      const s = new Map();
      for (const p of pairs) if (Array.isArray(p) && p.length >= 2) s.set(+p[0], +p[1]);
      if (s.size) map.set(code, s);
    }
    state.revstate = d; state.revSeries = map;
    state._revStatsKey = null; // 涵蓋範圍變了，整體歷史統計要重算
    log(`營收歷史資料載入：${map.size} 檔有月營收序列（涵蓋率累積中）`);
    if (revView()) updateRevLine();
    // revstate 剛到：若營收模式的歷史績效已按鈕產出且人正停在分頁，重算刷新（涵蓋已變）；未產出前不自動呈現
    if (revActive() && state.revHistShown && $('tabHistory').classList.contains('active')) renderRevStats($('historyResult'));
    if ($('tabHistory').classList.contains('active')) maybeRenderRevHist();
    return d;
  }).catch(() => { if (signal && signal.aborted) return null; state.revstate = null; state.revSeries = null; return null; });
}
const revMonthLabel = idx => `${Math.floor(idx / 12)}-${String(idx % 12 + 1).padStart(2, '0')}`;
function revAvailDate(idx) { // M 月營收的可用日：次月 15 日（ISO 字串）
  const n = idx + 1;
  return `${Math.floor(n / 12)}-${String(n % 12 + 1).padStart(2, '0')}-15`;
}
function revYoyRatio(series, idx) {
  const v = series.get(idx), p = series.get(idx - 12);
  if (v == null || p == null || !(p > 0)) return null;
  return v / p - 1;
}
// 以營收序列＋某檔 bars 算出全部歷史事件（新到舊）：
// [{m, yoy(%), event(事件日), ret(事件後 20 日報酬 %，已扣 0.5% 成本；無 20 日後收盤時為 null)}]
function stockRevEvents(series, bars) {
  if (!series || !bars || !bars.dates || !bars.dates.length) return [];
  const dates = bars.dates, closes = bars.close, out = [];
  const idxs = [...series.keys()].sort((a, b) => b - a);
  for (const idx of idxs) {
    const yoy = revYoyRatio(series, idx);
    if (yoy == null || yoy <= 0.20) continue;
    const avail = revAvailDate(idx);
    let lo = 0, hi = dates.length; // 二元搜尋：第一個 >= avail 的交易日
    while (lo < hi) { const mid = (lo + hi) >> 1; if (dates[mid] < avail) lo = mid + 1; else hi = mid; }
    if (lo >= dates.length) continue;
    const ret = (lo + 20 < dates.length && closes[lo] > 0)
      ? (closes[lo + 20] / closes[lo] - 1) * 100 - 0.5 : null;
    out.push({ m: revMonthLabel(idx), yoy: yoy * 100, event: dates[lo], ret });
  }
  return out;
}
function revStatsOf(rets) { // 平均／中位數／勝率（報酬 > 0 算勝）；空集合回傳 null 欄位
  const xs = rets.filter(r => r != null);
  if (!xs.length) return { n: 0, avg: null, med: null, win: null };
  const sorted = xs.slice().sort((a, b) => a - b);
  const med = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return { n: xs.length, avg: xs.reduce((s, r) => s + r, 0) / xs.length, med, win: xs.filter(r => r > 0).length / xs.length * 100 };
}
// ---------- 營收事件整體歷史統計（歷史表現分頁的「營收事件歷史表現」） ----------
// 以 revstate＋掃描資料包 bars 即時計算近一年可計算的全部事件（事件日落在最近一年、
// 且有 20 日後收盤者），並同列同期間全市場隨機持有起點基準（掃描包內每股每日持有起點、
// 持有 20 日的報酬），口徑與研究端一致（報酬皆扣 0.5% 成本）。數字一律即時計算、不寫死。
function computeRevStats() {
  const stocks = state.realStocks;
  if (!state.revSeries || !stocks.length) return null;
  let latest = '';
  for (const s of stocks) { const d = s.bars.dates.at(-1); if (d && d > latest) latest = d; }
  if (!latest) return null;
  const endD = new Date(latest + 'T00:00:00Z'); endD.setUTCFullYear(endD.getUTCFullYear() - 1);
  const winStart = endD.toISOString().slice(0, 10);
  const byCode = new Map(stocks.map(s => [s.code, s]));
  const evRets = [];
  let covered = 0;
  for (const [code, series] of state.revSeries) {
    const stock = byCode.get(code);
    if (!stock) continue;
    covered++;
    for (const e of stockRevEvents(series, stock.bars)) {
      if (e.event >= winStart && e.ret != null) evRets.push(e.ret);
    }
  }
  const baseRets = [];
  for (const s of stocks) {
    const { dates, close } = s.bars;
    for (let i = 0; i + 20 < dates.length; i++) {
      if (dates[i] < winStart || !(close[i] > 0)) continue;
      baseRets.push((close[i + 20] / close[i] - 1) * 100 - 0.5);
    }
  }
  return { winStart, latest, covered, total: stocks.length, ev: revStatsOf(evRets), base: revStatsOf(baseRets) };
}
// 營收事件訊號的歷史績效：與其他模式一致，由歷史表現分頁的既有按鈕觸發後才計算，
// 產出寫入 #historyResult（與「歷史統計總覽」同一張卡、同一套 bt-* 樣式）。
// 數字仍由 computeRevStats 即時計算、口徑不變；切換分頁不再自動渲染。
function renderRevStats(el) {
  if (!el) return;
  const head = '<div class="bt-title">營收事件歷史表現</div>';
  if (!state.revSeries) { el.innerHTML = head + '<div>營收歷史資料尚未載入，無法計算。</div>'; return; }
  const key = `${state.backendUpdatedAt || ''}|${state.realStocks.length}|${state.revSeries ? state.revSeries.size : 0}`;
  if (state._revStatsKey === key && state._revStatsHtml) { el.innerHTML = state._revStatsHtml; return; }
  const r = computeRevStats();
  if (!r) { el.innerHTML = head + '<div>營收歷史資料尚未載入，無法計算。</div>'; return; }
  const pct = (v, d = 2) => v == null ? '—' : fmtSign(v, d) + '%';
  const cmpCard = (name, s, cap) =>
    `<div class="bt-cmp-card"><div class="bt-cmp-name">${name}</div><div class="bt-cmp-num${s.n < 10 ? ' small-sample' : ''}">${s.win == null ? '—' : fmt(s.win, 1) + '%'} <span class="bt-sample">共 ${s.n.toLocaleString()} 筆</span></div><div class="bt-cmp-cap">${cap}${s.n < 10 ? '・樣本不足' : ''}</div></div>`;
  state._revStatsHtml = head +
    `<div class="bt-stats"><div class="bt-stat"><span class="bt-stat-label">統計期間</span><span class="bt-stat-num range">${r.winStart} ～ ${r.latest}</span></div>` +
    `<div class="bt-stat"><span class="bt-stat-label">涵蓋股票</span><span class="bt-stat-num">${r.covered}<span class="bt-unit">檔</span></span></div>` +
    `<div class="bt-stat"><span class="bt-stat-label">事件總數</span><span class="bt-stat-num">${r.ev.n}<span class="bt-unit">次</span></span></div></div>` +
    `<div class="bt-sec"><div class="bt-sec-title">事件後 20 日表現<span class="bt-sec-note">近一年站內資料計算・大字為勝率</span></div>` +
    (r.ev.n
      ? `<div class="bt-cmp">${cmpCard('營收事件', r.ev, `平均報酬 ${pct(r.ev.avg)}｜中位數 ${pct(r.ev.med)}`)}${cmpCard('隨機持有起點（同期間全市場）', r.base, `平均報酬 ${pct(r.base.avg)}｜中位數 ${pct(r.base.med)}｜共 ${r.base.n.toLocaleString()} 筆`)}</div>`
      : '<div>這段期間沒有可計算的事件（涵蓋股票的事件日都還沒有 20 日後收盤）。</div>') +
    `<div class="rs-note">涵蓋股票 ${r.covered} 檔（營收資料逐日補齊中，站內共 ${r.total} 檔）；隨機持有起點基準為全市場每股每日持有起點、持有 20 日。報酬皆已扣交易成本約 0.5%；這是簡單統計，不是實際交易的回測。</div></div>`;
  state._revStatsKey = key;
  el.innerHTML = state._revStatsHtml;
}
// 個股營收事件紀錄的呈現把關：預設模式照舊（選股／進分頁即呈現）；營收模式改為
// 按鈕驅動——未按鈕產出（revHistShown=false）前不呈現，與其他模式的待機流程一致。
function maybeRenderRevHist() {
  if (!state.selected) return;
  if (revActive() && !state.revHistShown) return;
  renderRevHist(state.selected);
}
function hideRevHist() {
  const el = $('revHistResult'); if (!el) return;
  el.classList.add('hidden'); el.innerHTML = '';
}
// 進入營收模式時，歷史表現分頁回到與其他模式相同的待機狀態
function resetRevHistView() {
  state.revHistShown = false;
  const hr = $('historyResult'); if (hr) hr.textContent = HIST_STANDBY;
  hideRevHist();
}
// ---------- 個股營收事件紀錄（歷史表現分頁） ----------
// 該股有 revstate 資料時才出現：用近 26 個月營收序列＋完整歷史 bars 列出過去事件
// （營收月、年增、事件日、事件後 20 日報酬）與摘要；無事件／未涵蓋各有一行事實說明。
async function renderRevHist(a) {
  const el = $('revHistResult'); if (!el) return;
  if (!a || a.isDemo || state.mode !== 'real' || !state.revSeries) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  if (!isPaid()) {
    el.innerHTML = '<div class="bt-title">營收事件紀錄</div><div class="locked-note">🔒 營收事件紀錄為付費版功能。<button type="button" class="btn small primary" data-paywall="營收事件為付費版功能。">登入／升級</button></div>';
    return;
  }
  const series = state.revSeries.get(a.code);
  if (!series) {
    el.innerHTML = '<div class="bt-title">營收事件紀錄</div><div class="rh-note">這檔股票的月營收資料尚未補齊（營收資料逐日累積涵蓋中），暫時無法列出事件紀錄。</div>';
    return;
  }
  const stock0 = state.selectedStock && state.selectedStock.code === a.code ? state.selectedStock
    : (state.realStocks.find(s => s.code === a.code) || { code: a.code, isDemo: false });
  const full = await ensureFullHistory(stock0);
  if (state.selected !== a) return; // 計算期間已換股
  const events = stockRevEvents(series, full.bars);
  const st = revStatsOf(events.map(e => e.ret));
  let html = '<div class="bt-title">營收事件紀錄</div>';
  if (!events.length) {
    html += '<div>過去沒有營收事件紀錄（近 26 個月月營收年增未曾超過 20%，或事件日不在歷史行情範圍內）。</div>';
  } else {
    if (st.n) html += `<div class="bt-stats"><div class="bt-stat"><span class="bt-stat-label">事件次數</span><span class="bt-stat-num">${st.n}</span></div>` +
      `<div class="bt-stat"><span class="bt-stat-label">20 日平均報酬</span><span class="bt-stat-num rate">${fmtSign(st.avg)}<span class="bt-unit">%</span></span></div>` +
      `<div class="bt-stat"><span class="bt-stat-label">勝率</span><span class="bt-stat-num rate${st.n < 10 ? ' small-sample' : ''}">${fmt(st.win, 1)}<span class="bt-unit">%</span></span></div></div>`;
    if (st.n < 10) html += '<div class="rh-note">樣本不足：事件次數少於 10 次。</div>';
    const lines = events.map(e =>
      `${e.m} 營收年增 ${fmtSign(e.yoy, 1)}%｜事件日 ${e.event}｜事件後 20 日報酬 ${e.ret == null ? '—（尚無 20 日後收盤）' : fmtSign(e.ret) + '%'}`).join('\n');
    html += `<details class="bt-detail"><summary>逐筆事件紀錄（報酬已扣 0.5% 成本）</summary><div class="bt-detail-text">${escapeHtml(lines)}</div></details>`;
  }
  el.innerHTML = html;
}
// 「營收事件」檢視：名單定義與後端／研究端 E1 完全一致——revenue 資料中 age <= 20 的
// 全部股票，不套用任何預設門檻、技術分或價格位置分。排序為事件新鮮度（age 小到大）、同 age 以 yoy 大到小。
// 每列的狀態/分數與主名單同口徑：已在掃描（符合條件/觀察）或查詢結果中的股票直接複用該分析
// 物件（同股同值，可逐欄比對）；其餘股票以掃描引擎相同路徑即時計算
// （filterBars → trimBars(360) → analyze，週期參數同 scanOpts）。
function revEventEntries() {
  if (!state.revenue || !state.revenue.stocks) return [];
  return Object.entries(state.revenue.stocks)
    .filter(([, v]) => v && v.age != null && v.age <= revWindowDays() && v.yoy > revYoyPct())
    .map(([code, v]) => ({ code, m: v.m, yoy: v.yoy, event: v.event, age: v.age }));
}
// onProgress(done, total)：進入營收模式時傳入，讓建名單比照掃描有真實進度回饋；
// 背景呼叫（loadRevenue）不傳，行為與原本相同。每處理 8 檔讓出一次主執行緒讓進度條能重繪
// （比照 runScan 的分段讓出，不是假延遲）。
async function buildRevList(onProgress) {
  const entries = revEventEntries();
  state.revTotal = entries.length;
  const out = [];
  if (state.mode === 'real') {
    const scanned = new Map(); // code -> 已計算的分析（符合條件→觀察→查詢，先到者優先）
    for (const a of [...state.results.candidates, ...state.results.watch, ...state.results.custom]) {
      if (a && a.code && !a.isDemo && !scanned.has(a.code)) scanned.set(a.code, a);
    }
    let done = 0;
    for (const e of entries) {
      const revNote = `營收事件：${revMonthText(e.m)}年增 ${fmtYoyCap(e.yoy)}（事件日 ${e.event} 起第 ${e.age + 1} 個交易日）`;
      const hit = scanned.get(e.code);
      if (hit) { // 複用主名單的分析物件：淺拷貝後掛 _rev 並在原因欄附加事件說明，不污染原物件
        const a = { ...hit };
        a._rev = { m: e.m, yoy: e.yoy, event: e.event, age: e.age };
        a.reason = hit.reason ? `${hit.reason}；${revNote}` : revNote;
        out.push(a);
      } else {
        let stock = state.realStocks.find(s => s.code === e.code);
        if (!stock) stock = await ensureFullHistory({ code: e.code, isDemo: false });
        if (stock && stock.bars) {
          const filtered = (typeof TWCore.filterBars === 'function') ? { ...stock, bars: TWCore.filterBars(stock.bars) } : stock;
          if (filtered.bars.close.length >= 125) { // 卡片需足夠歷史計算（與掃描/查詢一致）；事件定義本身不受此限，未列入者在計數行註明
            const bars360 = (typeof TWCore.trimBars === 'function') ? TWCore.trimBars(filtered.bars, 360) : filtered.bars; // 與 TWCore.scan 相同的計算窗口
            let a = null;
            try { a = TWCore.analyze({ ...filtered, bars: bars360 }, $('selPeriod').value); } catch (err) { a = null; }
            if (a) {
              a._rev = { m: e.m, yoy: e.yoy, event: e.event, age: e.age };
              a.reason = revNote;
              out.push(a);
            }
          }
        }
      }
      done++;
      if (onProgress) {
        onProgress(done, entries.length);
        if (done % 8 === 0) await new Promise(r => setTimeout(r, 0)); // 讓進度條有機會重繪
      }
    }
    out.sort((x, y) => (x._rev.age - y._rev.age) || (y._rev.yoy - x._rev.yoy));
  }
  // 分層：age <= 分層日（設定值，預設 10）為營收事件、其後至 20 日為營收事件（後段）（E1 全集
  // 不變）；out 已全域排序，兩份子名單各自維持 age 小到大、同 age 以 yoy 大到小。
  const tier = revTierDays();
  state.results.rev = out.filter(a => a._rev && a._rev.age <= tier);
  state.results.revwatch = out.filter(a => a._rev && a._rev.age > tier);
  updateRevLine();
  if (revView()) renderList();
  return out;
}
// 營收檢視（符合條件／觀察）的標頭：僅在營收檢視＋正式模式＋營收資料已載入時出現。
// 標頭固定一行該層的定義與排序說明（事實文案）；名單為該層完整集合再套用關鍵字搜尋、
// 「只看價格接近試算區間」與排序，計數隨篩選後檔數變動（displayed 由 renderList 傳入篩選後檔數）；
// 營收名單另比照其他名單套用「顯示檔數」上限（僅渲染層截斷），rendered 為實際渲染檔數，
// 被截斷時在計數最後接「顯示前 N 檔」。
function updateRevLine(displayed, rendered) {
  const el = $('revLine'); if (!el) return;
  const view = revView();
  const isRev = !!view && !!state.revenue && state.mode === 'real';
  el.classList.toggle('hidden', !isRev);
  if (!isRev) return;
  const def = view === 'revwatch' ? revWatchDef() : revRecDef();
  if (state.revLoading) { el.textContent = def + `・排序：${revSortText()}｜名單載入中…`; return; }
  const total = state.revTotal != null ? state.revTotal : revEventEntries().length;
  const cardableAll = state.results.rev.length + state.results.revwatch.length;
  const cardable = state.results[view].length;
  const shown = displayed != null ? displayed : cardable;
  const capped = rendered != null && rendered < shown;
  const filterWhy = $('inpFilter').value.trim() ? '搜尋後' : '只看價格接近試算區間後';
  let countTxt;
  if (shown < cardable) {
    countTxt = capped ? `共 ${cardable} 檔，${filterWhy} ${shown} 檔，顯示前 ${rendered} 檔`
                      : `共 ${cardable} 檔，${filterWhy}顯示 ${shown} 檔`;
  } else {
    countTxt = capped ? `目前 ${cardable} 檔，顯示前 ${rendered} 檔` : `目前 ${cardable} 檔`;
  }
  el.textContent = def + `・排序：${revSortText()}｜` + countTxt +
    (total > cardableAll ? `（另 ${total - cardableAll} 檔歷史不足 125 日，無法產生卡片）` : '');
}
// 名單下拉改為模式專屬（兩套系統不在同一下拉混列）：預設模式只有候選／觀察／查詢
// 三項，營收模式只有營收事件／營收事件（後段）兩項；營收檢視只能由「營收事件」按鈕進入，
// 進入後在營收模式內以下拉切換符合條件／觀察。選項集合的切換點：enterRevMode（進營收）、
// applyPreset／runScan（離營收）、syncRevOption（營收資料變得不可用時收斂回預設）。
const LIST_OPTIONS = {
  preset: [['candidates', '符合條件'], ['watch', '接近條件'], ['custom', '個股查詢結果']],
  rev: [['rev', '營收事件'], ['revwatch', '營收事件（後段）']],
};
function setListOptions(mode, value) {
  const sel = $('selList'); if (!sel) return;
  const opts = LIST_OPTIONS[mode] || LIST_OPTIONS.preset;
  const keep = opts.some(([v]) => v === sel.value) ? sel.value : '';
  sel.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
  sel.value = value && opts.some(([v]) => v === value) ? value : (keep || opts[0][0]);
}
function syncRevOption() {
  const sel = $('selList'); if (!sel) return;
  const show = !!state.revenue && state.mode === 'real';
  if (!show) {
    // 營收不可用（示範模式／未載入／載入失敗）：下拉收斂回預設三項；
    // 正停在營收檢視時一併切回候選名單，避免 selList 指向不存在的選項。
    if (revView()) { setListOptions('preset', 'candidates'); state.revHistShown = false; }
    else setListOptions('preset'); // 已是預設檢視：重建同組選項並保留目前值
    updateRevLine();
  }
  // 營收可用時不在此更動選項集合：目前是哪個模式就維持該模式的選項，
  // 避免在預設模式把營收選項塞回下拉（模式轉換點才負責切換集合）。
  syncRevButton();
}
// 「營收事件」按鈕：與四顆風格預設完全同級的按鈕元件（同 .btn.preset 樣式、同尺寸、
// 同 active 呈現），排進同一組按鈕列做第五顆；僅營收資料已載入且正式模式時出現。
// 點按直接切到營收事件檢視——名單就是 E1 集合本體依新鮮度分層（age <= 分層日，
// 設定值預設 10），不套用任何風格預設門檻（忠實度紅線）；「不套用風格門檻」的
// 說明放在檢視標頭行。營收事件（後段）（分層日後至 20 日）在營收模式內由名單下拉切換
// （下拉此時只有營收事件／營收事件（後段）兩項），與符合條件共用同一顆按鈕的 active 狀態。
// 點按即進入營收模式：五顆按鈕互斥、說明與摘要同步切換（見 syncModeUI）。
function ensureRevButton() {
  let btn = $('btnRevPreset');
  if (btn) return btn;
  const row = $('presetRow');
  if (!row) return null;
  btn = document.createElement('button');
  btn.id = 'btnRevPreset'; btn.type = 'button';
  btn.dataset.preset = 'rev';
  btn.className = 'btn small preset hidden';
  btn.innerHTML = '<span class="p-name">營收事件</span><span class="p-sub">填入條件</span>';
  btn.addEventListener('click', () => {
    if (!state.revenue || state.mode !== 'real') return;
    if (!isPaid()) { openPaywall('營收事件為付費版功能。'); return; }
    if (state.busy) return noteBusy();
    if (revActive()) return; // 已在營收模式：名單已產生，不重複動作
    // 與範例條件組一致：只填入條件、不自動產生名單，按「執行篩選」才出名單（合規＋流程一致）
    state.revArmed = true;
    if (window.innerWidth > 768) { const det = document.querySelector('.b-set'); if (det) det.open = true; }
    syncModeUI();
    setPendingExec(true);
    setProgress(0, '');
    log('已填入營收事件條件，尚未執行');
  });
  row.appendChild(btn);
  return btn;
}
// 進入營收模式（營收鈕與 selList 切到營收檢視共用同一條路徑；target 為試算上緣檢視，
// 營收鈕固定進 'rev' 營收事件，selList 則進使用者選的符合條件／觀察檢視）：
// 同步段（任何 await 之前）就把模式 UI 原子切換——檢視切換、按鈕互斥收斂、
// 說明改營收定義、摘要改「載入中」、已建立的名單先即時呈現（不殘留預設名單）；
// 之後才以掃描式進度回饋重建名單，完成後摘要定版。任何時間點畫面不得雙亮。
async function enterRevMode(target) {
  if (!isPaid()) { openPaywall('營收事件為付費版功能。'); return; }
  state.revArmed = false; setPendingExec(false);
  $('inpFilter').value = ''; // 進入營收模式時清空名單關鍵字（同 applyPreset，避免殘留關鍵字造成空名單）
  setListOptions('rev', target === 'revwatch' ? 'revwatch' : 'rev'); // 下拉同步換成營收模式專屬選項（只有符合條件／觀察兩項）
  resetRevHistView(); // 歷史表現分頁回到待機（按鈕驅動，與其他模式一致）
  state.revLoading = true;
  syncModeUI(); // 互斥收斂：預設鈕全取消 active、營收鈕 active、說明改營收定義、摘要改載入中
  renderList(); // 先呈現先前已建立的事件名單（背景通常已建好），不等建名單完成
  const wasBusy = state.busy;
  if (!wasBusy) setBusy(true);
  try { await runRevBuild(); }
  finally { if (!wasBusy) setBusy(false); }
  if (window.innerWidth <= 900) setMobileTab('list');
}
// 以進度回饋重建營收名單（符合條件＋觀察兩份一起建，比照 runScan 的 setProgress 步驟，
// 皆為真實工作進度）：載入營收資料 → 逐檔整理名單 → 完成訊息；結束後摘要與標頭定版。
// 完成列與摘要列同口徑：營收脈絡雙計數，不得殘留預設掃描的符合條件／觀察數字。
async function runRevBuild() {
  state.revLoading = true;
  syncModeUI();
  setProgress(5, '載入營收資料…');
  try {
    await buildRevList((d, t) => setProgress(5 + Math.round(d / Math.max(1, t) * 90), `整理營收事件名單 ${d}/${t}…`));
    const d = state.backendLatest || (state.revenue && state.revenue.latestDate) || '—';
    setProgress(100, `篩選完成：營收事件 ${state.results.rev.length} 檔、觀察 ${state.results.revwatch.length} 檔（最新日期 ${d}）`);
    log(`營收事件名單已更新：符合條件 ${state.results.rev.length} 檔、觀察 ${state.results.revwatch.length} 檔`);
  } finally {
    state.revLoading = false;
    state.scanDone = true; state.totalCandidates = state.results.rev.length + state.results.revwatch.length;
    renderList(); refreshStatus();
    syncModeUI(); // 摘要定版「營收事件 X 檔、觀察 Y 檔｜最新行情 DATE」、營收鈕回「✓ 使用中」
  }
}
function syncRevButton() {
  const btn = ensureRevButton(); if (!btn) return;
  // B5：按鈕永遠可見；示範模式／營收資料未載入時停用並註明原因，不再消失
  const usable = !!state.revenue && state.mode === 'real';
  btn.classList.remove('hidden');
  btn.disabled = !usable;
  btn.setAttribute('aria-disabled', usable ? 'false' : 'true');
  const row = $('presetRow'); if (row) row.classList.add('has-rev');
  const active = usable && (!!revView() || state.revArmed);
  btn.classList.toggle('active', active);
  const sub = state.mode === 'demo' ? '示範模式不支援營收事件'
    : !state.revenue ? '營收資料載入中'
    : state.revLoading ? '載入中…'
    : !isPaid() ? '付費版功能'
    : revView() ? (revTierDays() !== 10 ? '✓ 使用中（分層自訂）' : '✓ 使用中')
    : state.revArmed ? '已填入，按執行篩選' : '填入條件';
  btn.innerHTML = `<span class="p-name">營收事件</span><span class="p-sub">${sub}</span>`;
  updateCompactInfo();
}
function rowsToStock(code, name, market, rows) {
  return { code, name, market, isDemo: false, bars: {
    dates: rows.map(r => r[0]), open: rows.map(r => r[1]), high: rows.map(r => r[2]),
    low: rows.map(r => r[3]), close: rows.map(r => r[4]), volume: rows.map(r => r[5]), amount: rows.map(r => r[6]) } };
}
let backendLoaded = false;
// 背景正式資料下載的世代序號＋中止控制器：切示範資料／匯入 CSV 時立刻中止下載，
// 舊世代的進度回呼與完成結果一律不套用——篩選完成後進度條不再被背景下載推動，
// 示範模式也不會被下載完成切回正式模式（根因：舊版下載完成無條件 mode='real'＋resetToPending）。
let backendGen = 0, backendAbort = null;
function cancelBackendLoad() {
  backendGen++;
  if (backendAbort) { try { backendAbort.abort(); } catch (e) {} backendAbort = null; }
  state.backendLoading = false;
  const q = $('btnQuery'); if (q) q.disabled = false;
}
// 掃描包 IndexedDB 快取：存壓縮原檔（16.6MB）而非解析後物件（約 50MB），
// 二訪先用快取立刻可篩，背景比對 manifest，有新版才下載（盤後資料一天只變一次）。
const SCAN_CACHE_KEY = 'scanBundleV1';
async function readScanCache() {
  try {
    const c = await Promise.race([idb.get(SCAN_CACHE_KEY), sleepMs(3000).then(() => null)]);
    if (!c || !c.buffer || !c.updatedAt) return null;
    const bundle = await gunzipJson(c.buffer);
    if (!bundle || !Array.isArray(bundle.stocks) || !bundle.stocks.length) return null;
    return { meta: c, bundle };
  } catch (e) { return null; }
}
function applyBundle(bundle, man) {
  const backendStocks = bundle.stocks.map(s => rowsToStock(s.c, s.n, s.m, s.r));
  const csvOnly = state.realStocks.filter(s => !backendStocks.some(b => b.code === s.code));
  state.realStocks = backendStocks.concat(csvOnly);
  state.mode = 'real'; backendLoaded = true; state.dataError = false;
  const fb = $('loadFallback'); if (fb) fb.classList.add('hidden');
  state.backendUpdatedAt = man.updatedAt; state.backendLatest = man.latestDate;
  return backendStocks.length;
}
async function loadBackendData(autoScanAfter, forceRefresh) {
  const statusEl = $('backendStatus');
  const gen = ++backendGen;
  const ctrl = new AbortController(); backendAbort = ctrl;
  const stale = () => gen !== backendGen || ctrl.signal.aborted;
  state.backendLoading = true;
  $('btnQuery').disabled = true; // 載入完成前鎖查詢，避免命中 IndexedDB 還原的舊資料
  let cacheApplied = false;
  try {
    loadRevenue(ctrl.signal); // 平行加載營收資料（不 await：它是可選資料，成敗不影響主載入）
    loadRevstate(ctrl.signal); // 平行加載營收歷史序列（同上，可選資料）
    // 1) 快取先行：有快取立刻套用可篩，不等網路
    const cached = await readScanCache();
    if (stale()) return false;
    if (cached && state.mode !== 'demo') {
      const n = applyBundle(cached.bundle, cached.meta);
      cacheApplied = true;
      state.backendLoading = false; $('btnQuery').disabled = false;
      statusEl.textContent = `資料：${cached.meta.scanStocks || n} 檔可掃描｜最新行情 ${cached.meta.latestDate}（本機快取，背景檢查更新中…）`;
      log(`已載入本機快取資料：${n} 檔，最新 ${cached.meta.latestDate}`);
      resetToPending('尚未執行：資料已載入，條件已填入，按「執行篩選」產生名單。');
      setProgress(100, '資料已載入（本機快取），條件已填入，按「執行篩選」產生名單');
      setTimeout(computePresetCounts, 50);
    } else {
      statusEl.textContent = '資料：下載中…';
      setProgress(5, '資料下載中…');
    }
    // 2) 比對線上版本；同版且非強制更新就不用下載 16.6MB
    let man;
    try {
      man = await fetchDataJson('manifest.json', ctrl.signal);
    } catch (e) {
      if (cacheApplied) { // 離線／網路失敗但快取可用：維持快取，不報錯
        statusEl.textContent = `資料：${cached.meta.scanStocks || ''} 檔可掃描｜最新行情 ${cached.meta.latestDate}（本機快取，暫無法檢查更新）`;
        return true;
      }
      throw e;
    }
    if (stale()) return cacheApplied;
    if (!man || !man.scanFile) throw new Error('manifest 格式不正確');
    if (cacheApplied && !forceRefresh && TWCore.scanCacheFresh(cached.meta, man)) {
      statusEl.textContent = `資料：${man.scanStocks} 檔可掃描（共 ${man.stockCount} 檔含完整歷史）｜最新行情 ${man.latestDate}｜更新於 ${fmtUpd(man.updatedAt)}（已是最新，本機快取）`;
      return true;
    }
    // 3) 下載新版（首次無快取時擋在進度條；有快取時背景下載、不擋篩選）
    if (!cacheApplied) setProgress(15, '資料下載中…');
    const { json: bundle, buffer } = await fetchDataGzipBytes(man.scanFile, (loaded, total) => {
      if (stale() || state.mode === 'demo') return;
      const txt = TWCore.downloadProgressText(loaded, total);
      if (cacheApplied && state.scanDone) { statusEl.textContent = '背景下載新版資料中… ' + txt.replace('資料下載中… ', ''); return; }
      const pct = total > 0 ? 15 + Math.round(loaded / total * 70) : 50;
      setProgress(pct, (cacheApplied ? '背景更新資料：' : '') + txt);
    }, ctrl.signal);
    if (stale() || state.mode === 'demo') return cacheApplied;
    // 存快取（失敗不影響使用：下次再下載即可）
    idb.set(SCAN_CACHE_KEY, { updatedAt: man.updatedAt, latestDate: man.latestDate, scanBytes: man.scanBytes || buffer.byteLength, scanStocks: man.scanStocks, stockCount: man.stockCount, buffer, savedAt: Date.now() })
      .then(ok => log(ok ? '掃描包已存入本機快取，下次開啟免下載' : '掃描包快取存入失敗（儲存空間不足？），不影響本次使用'));
    if (cacheApplied && state.scanDone) {
      // 使用者已用舊版篩選：不打斷名單，新版下次開啟生效（或按重新下載）
      statusEl.textContent = `新版資料已下載（最新行情 ${man.latestDate}），下次開啟生效；或按「重新下載資料」立即套用。`;
      log(`新版資料已存快取：最新 ${man.latestDate}（本次名單維持舊版）`);
      return true;
    }
    const n = applyBundle(bundle, man);
    statusEl.textContent = `資料：${man.scanStocks} 檔可掃描（共 ${man.stockCount} 檔含完整歷史）｜最新行情 ${man.latestDate}｜更新於 ${fmtUpd(man.updatedAt)}（每日盤後由後端排程自動更新）`;
    log(`資料載入完成：${n} 檔，最新 ${man.latestDate}`);
    // A1：資料載入／重新下載只填入條件、回到待執行狀態，絕不自動執行篩選
    resetToPending('尚未執行：資料已載入，條件已填入，按「執行篩選」產生名單。');
    setProgress(100, '資料下載完成，條件已填入，按「執行篩選」產生名單');
    setTimeout(computePresetCounts, 50); // 背景計算各條件組約符合檔數，不擋主流程
    return true;
  } catch (e) {
    if (stale()) return cacheApplied; // 已取消（切示範等）：靜默結束
    if (cacheApplied) { // 背景更新失敗但快取可用
      statusEl.textContent = `資料：最新行情 ${state.backendLatest}（本機快取，新版下載失敗，稍後再試）`;
      log('背景更新失敗，維持快取：' + e.message);
      return true;
    }
    state.dataError = true;
    statusEl.textContent = '資料下載失敗（網路或伺服器問題），尚未載入。';
    if (state.mode === 'demo') {
      const fb0 = $('loadFallback'); if (fb0) fb0.classList.add('hidden');
      refreshStatus();
    } else {
      setProgress(0, '資料下載失敗，請檢查網路後按「重新下載資料」，或先看示範資料');
      const fb = $('loadFallback'); if (fb) fb.classList.remove('hidden');
      if (!state.realStocks.length) {
        $('sumLine').textContent = '';
        const srow = $('scanSummary'); if (srow) srow.classList.add('hidden');
        const rb = $('resultBody');
        if (rb) rb.innerHTML = '<tr><td colspan="18" class="skeleton">資料下載失敗，名單無法產生。請按上方「重新下載資料」，或先看示範資料／匯入 CSV。</td></tr>';
      }
      refreshStatus();
    }
    log('資料載入失敗：' + e.message);
    return false;
  } finally {
    if (gen === backendGen) { // 舊世代結束不清除新一輪下載的狀態
      state.backendLoading = false;
      $('btnQuery').disabled = false;
      if (backendAbort === ctrl) backendAbort = null;
    }
  }
}
const fullHistoryCache = {};
async function ensureFullHistory(stock) {
  if (!stock || stock.isDemo) return stock;
  if (fullHistoryCache[stock.code]) return fullHistoryCache[stock.code];
  try {
    const data = await fetchDataGzip(`history/${stock.code}.json.gz`);
    const full = rowsToStock(data.code, data.name, data.market, data.rows);
    fullHistoryCache[stock.code] = full;
    const idx = state.realStocks.findIndex(s => s.code === stock.code);
    if (idx >= 0) state.realStocks[idx] = full;
    log(`已載入 ${stock.code} 完整歷史：${full.bars.close.length} 筆（10 年）`);
    return full;
  } catch (e) { return stock; } // 無完整歷史檔時用既有資料
}

// ---------- 更新最新資料（後端線路） ----------
// 官方 TWSE/TPEx OpenAPI 皆未提供 Access-Control-Allow-Origin 標頭（2026-11-12 實測），
// 瀏覽器直連必被 CORS 阻擋，且舊版快照下載後未併入資料集、按下等於沒作用。
// 改走穩定線路：後端（GitHub Actions）每日盤後自動更新 data/ 資料包，本鈕負責檢查並取回最新一版；取回後只填入條件，不自動執行篩選。
async function updateToLatest() {
  if (state.busy) return noteBusy();
  setBusy(true); setProgress(10, '檢查最新資料…');
  try {
    const man = await fetchDataJson('manifest.json');
    if (!man || !man.scanFile) throw new Error('資料清單格式不正確');
    const isNewer = !state.backendUpdatedAt || man.updatedAt !== state.backendUpdatedAt;
    const okLoad = await loadBackendData(false, true);
    if (!okLoad) throw new Error('資料載入失敗');
    setProgress(100, (isNewer
      ? `已更新到最新資料：行情 ${man.latestDate}、${man.scanStocks} 檔可掃描（更新於 ${fmtUpd(man.updatedAt)}）`
      : `目前已是最新資料：行情 ${man.latestDate}、${man.scanStocks} 檔（每日盤後自動更新，有新版時按此鈕即可取得）`) + '。條件已填入，按「執行篩選」產生名單。');
  } catch (e) {
    log('更新失敗：' + e.message);
    setProgress(0, '更新失敗：' + e.message);
  } finally { setBusy(false); refreshStatus(); }
}
async function fetchStockHistoryTWSE(code, months) {
  // 逐月抓 TWSE STOCK_DAY；瀏覽器直連可能受 CORS 限制，失敗即回傳 null 並紀錄
  const rows = [];
  const now = new Date();
  for (let m = 0; m < months; m++) {
    if (state.stopFlag) break;
    const d = new Date(now.getFullYear(), now.getMonth() - m, 1);
    const yyyymm = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}01`;
    try {
      const j = await (await fetch(`https://www.twse.com.tw/exchangeReport/STOCK_DAY?response=json&date=${yyyymm}&stockNo=${code}`)).json();
      if (j && j.data) for (const r of j.data) {
        const [yy, mm, dd] = r[0].split('/').map(Number);
        const num = s => parseFloat(String(s).replace(/,/g, '')) || 0;
        rows.push({ date: `${yy + 1911}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`, volume: num(r[1]), amount: num(r[2]), open: num(r[3]), high: num(r[4]), low: num(r[5]), close: num(r[6]) });
      }
    } catch (e) { /* 該月失敗略過 */ }
    setProgress(Math.round((m + 1) / months * 100), `補抓 ${code} 官方歷史 ${m + 1}/${months} 個月…`);
  }
  rows.sort((a, b) => a.date < b.date ? -1 : 1);
  return rows.length ? rows : null;
}

// ---------- 全市場掃描 (#74-80) ----------
async function runScan() {
  if (state.busy) return noteBusy();
  state.revArmed = false; setPendingExec(false);
  const stocks = stocksNow();
  if (!stocks.length) { alert('目前沒有可掃描的資料，請先載入示範資料、匯入 CSV，或查詢個股補抓歷史。'); return; }
  setBusy(true); state.stopFlag = false;
  const apMsg = state.pendingPresetMsg; state.pendingPresetMsg = '';
  setProgress(0, apMsg || '掃描中…');
  // 分段執行以更新進度並允許停止：TWCore.scan 為同步全量計算，這裡先做逐檔預檢統計進度，實際計分仍由 TWCore.scan 一次完成（規則一致）
  const total = stocks.length;
  for (let i = 0; i < total; i += 40) {
    if (state.stopFlag) { setProgress(0, '已停止'); setBusy(false); log('掃描被使用者停止'); return; }
    setProgress(Math.round(i / total * 90), apMsg || `掃描中 ${Math.min(i + 40, total)}/${total} 檔…`);
    await new Promise(r => setTimeout(r, 0));
  }
  try {
    const res = TWCore.scan(stocks, scanOpts());
    state.lastStats = res.stats;
    state.totalCandidates = res.allCandidates.length;
    state.results.candidates = res.allCandidates.slice(0, scanOpts().topN);
    state.results.watch = res.watch;
    // 頂端統計改一句摘要：已掃描＝實際計分檔數、符合條件＝實際符合條件（topN 截斷後）、觀察＝接近條件名單
    // 有排除時同句補人話說明（保持一行）：未納入的 ETF 與資料不全檔數
    const exclParts = [];
    if (res.stats.typeExcluded) exclParts.push(`ETF ${res.stats.typeExcluded} 檔`);
    if (res.stats.qualityBad + res.stats.historyShort) exclParts.push(`資料不全 ${res.stats.qualityBad + res.stats.historyShort} 檔`);
    const candTxt = state.totalCandidates > state.results.candidates.length
      ? `符合 ${state.totalCandidates} 檔，顯示前 ${state.results.candidates.length} 檔`
      : `符合條件 ${state.results.candidates.length} 檔`;
    state.sumBase = `已掃描 ${res.stats.scanned} 檔｜${candTxt}｜觀察 ${res.watch.length} 檔` +
      (exclParts.length ? `（未納入：${exclParts.join('、')}）` : '');
    refreshSumLine();
    state.scanDone = true; updateScanLabel(); updateCompactInfo(); refreshStatus();
    log(`掃描完成｜掃描 ${res.stats.scanned} 檔，排除統計：代號類型 ${res.stats.typeExcluded}、歷史不足 ${res.stats.historyShort}、資料品質 ${res.stats.qualityBad}、成交額不足 ${res.stats.amountLow}、技術分不足 ${res.stats.techLow}、成立項數不足 ${res.stats.hitLow || 0}、策略失敗 ${res.stats.stratFail}、價格位置未達 ${res.stats.entryFail}`);
    if (!res.allCandidates.length && res.stats.scanned > 0) {
      // 符合條件 0 檔：指名下一檔較寬的預設，讓使用者知道下一步點哪顆
      const order = ['strict', 'steady', 'active', 'all'];
      const curKey = Object.keys(PRESETS).find(k => PRESETS[k].label === state.presetLabel);
      if (curKey && curKey !== 'all') setProgress(100, `「${state.presetLabel}」今天沒有符合的股票，可試試「${PRESETS[order[order.indexOf(curKey) + 1]].label}」`);
      else if (curKey === 'all') setProgress(100, '今天沒有符合的股票；盤勢偏弱時這是正常現象，系統不會為了湊數放寬標準。');
      else setProgress(100, '目前門檻下今天沒有符合的股票，可點上方範例條件組放寬條件。');
    } else {
      setProgress(100, `篩選完成：${state.totalCandidates > state.results.candidates.length ? `符合 ${state.totalCandidates} 檔，顯示前 ${state.results.candidates.length} 檔` : `符合條件 ${state.results.candidates.length} 檔`}、觀察 ${res.watch.length} 檔（最新日期 ${res.latestDate}）`);
    }
    setListOptions('preset', 'candidates'); // 下拉收斂回預設模式選項（涵蓋由營收模式經更新資料等路徑觸發掃描的情況）
    state.revHistShown = false; // 預設掃描即離開營收模式
    syncModeUI(); // 按鈕群組／說明／摘要回到預設脈絡（避免殘留營收模式的 active 與文案）
    renderList();
    if (window.innerWidth <= 768) setMobileTab('list');
  } catch (e) { log('掃描失敗：' + e.message); setProgress(0, '掃描失敗'); }
  finally { setBusy(false); }
}
// 主掃描鈕依目前模式行為：預設模式跑全市場掃描；營收模式以進度回饋重建營收事件名單
// （不跑預設掃描、不把畫面帶回預設脈絡，維持模式自洽）。
async function onScanButton() {
  if (state.revArmed && !revActive()) { // 已填營收條件：按執行篩選才產生營收名單
    if (state.busy) return noteBusy();
    await enterRevMode('rev');
    return;
  }
  if (!revActive()) { runScan(); return; }
  if (state.busy) return noteBusy();
  setBusy(true);
  try { await runRevBuild(); }
  finally { setBusy(false); }
}
function noteBusy() { alert('已有背景工作執行中，請先等待或按「停止」。'); }

// ---------- 名單呈現 (#148-161) ----------
const periodLabel = p => ({ '短線': '統計持有 3～15 日', '中線': '統計持有 3～8 週', '中長線': '統計持有 3～8 週', '長線': '統計持有 1～6 個月' }[p] || p || '—');
const fmt = (x, d = 2) => x == null || isNaN(x) ? '—' : Number(x).toFixed(d);
const fmtSign = (x, d = 2) => x == null || isNaN(x) ? '—' : (x > 0 ? '+' : '') + Number(x).toFixed(d);
// 價位相對收盤的距離%（試算下限／試算上緣旁標示用）：回傳「（±X.X%）」，資料不足回空字串
const distTxt = (price, base) => (price == null || !base) ? '' : `（${fmtSign((price / base - 1) * 100, 1)}%）`;
// 極端年增封頂顯示：|YoY| > 999% 時顯示 ±999%↑↓（基期過小灌出的數字避免誤導）；
// 只套用在名單層級的顯示，個股明細與事件紀錄保留真實值。
function fmtYoyCap(yoy) {
  if (yoy == null || isNaN(yoy)) return '—';
  if (yoy > 999) return '+999%↑';
  if (yoy < -999) return '-999%↓';
  return fmtSign(yoy, 1) + '%';
}
// 名單／結論卡的一句依據（依狀態決定性產生，一行、規則一致）：
// 先講狀態對使用者的意思，再帶技術面強弱與命中數，不用術語堆疊。
function basisText(a) {
  const s = a.strat, hits = a.hit ? a.hit.length : 0;
  switch (a.status) {
    case '價格接近試算區間': return `價格位於試算區間（範例）內，成立 ${hits}/13 項`;
    case '價格略高於試算區間': return `目前價格高於試算區間（範例），成立 ${hits}/13 項`;
    case '高於試算上緣': return `價格高於試算區間上緣，成立 ${hits}/13 項`;
    case '價格偏離均線': return `現價高於試算區間上緣 ${fmt(s.distPct, 1)}%，價格偏離均線，成立 ${hits}/13 項`;
    case '條件失效': return `價格低於試算區間下緣，篩選條件失效，成立 ${hits}/13 項`;
    default: return `成立 ${hits}/13 項`;
  }
}
function conclusionText(a) {
  const s = a.strat, hits = a.hit ? a.hit.length : 0;
  switch (a.status) {
    case '價格接近試算區間': return `價格位於試算區間（範例）內，成立 ${hits}/13 項技術條件。`;
    case '價格略高於試算區間': return `成立 ${hits}/13 項技術條件；現價 ${fmt(a.close)} 高於試算區間（範例）上緣。`;
    case '高於試算上緣': return `價格高於試算區間上緣，成立 ${hits}/13 項技術條件。`;
    case '價格偏離均線': return `現價高於試算區間上緣 ${fmt(s.distPct, 1)}%，價格偏離均線，成立 ${hits}/13 項技術條件。`;
    case '條件失效': return '價格低於試算區間下緣，篩選條件失效。';
    default: return `成立 ${hits}/13 項技術條件。`;
  }
}
function currentList() {
  const kind = $('selList').value;
  let list = state.results[kind] || [];
  const q = $('inpFilter').value.trim();
  if (q) list = list.filter(a => a.code.includes(q) || a.name.includes(q));
  // 「只看價格接近試算區間」對所有名單都生效（含營收檢視）：套用順序為關鍵字搜尋 → chkNear
  // 篩選 → 排序，與其他篩選同層次、可疊加。
  if ($('chkNear').checked) {
    list = list.filter(a => a.status === '價格接近試算區間');
  }
  // 營收檢視的排序：篩選後再排序（可疊加）。排序鍵列為空＝state 陣列本身的新鮮度
  // 順序（buildRevList 已排好），不重排以維持改版前完全相同的順序；有鍵時排副本，
  // 不動 state.results 本體，清掉所有鍵即恢復原順序。
  if ((kind === 'rev' || kind === 'revwatch') && revSortKeys().length) {
    list = [...list].sort(cmpRevSort);
  } else if (kind !== 'rev' && kind !== 'revwatch') {
    const mode = $('selSort') ? $('selSort').value : '綜合模式';
    if (mode === '條件最多') list = [...list].sort((x, y) => y.hit.length - x.hit.length || y.techScore - x.techScore || y.entryScore - x.entryScore);
    else if (mode === '最接近試算區間') list = [...list].sort((x, y) => x.strat.distPct - y.strat.distPct || y.entryScore - x.entryScore || y.techScore - x.techScore);
    else if (mode === '營收成長最多') {
      const yoy = a => { const i = revInfo(a.code); return i && i.yoy != null ? i.yoy : -Infinity; };
      list = [...list].sort((x, y) => (yoy(y) - yoy(x)) || y.techScore - x.techScore);
    }
  }
  return list;
}
const CARD_KEY = [1, 2, 5, 7, 8, 13]; // 簡單模式卡片：收合只顯示代號、名稱、收盤、漲跌幅、成立項數、試算區間（範例）；其餘欄位收進「展開詳細」
// A9：價格狀態一律中性灰色純文字，不用彩色膠囊
const statusBadgeCls = () => 'status-plain';
function renderList() {
  if (!revActive()) state.revHistShown = false; // 已離開營收模式 → 營收歷史產出狀態不殘留
  updateRevLine();
  syncRevButton();
  syncRevSortUI();
  const fullList = currentList();
  // 營收名單比照其他名單套用「顯示檔數」上限（scanOpts().topN，沿用篩選條件設定同一欄位）：
  // 只在渲染層取「篩選＋排序後」的前 topN 檔；篩選、排序與選取邏輯永遠作用在完整集合
  // （fullList），state.results 與 currentList 本身不截斷。topN >= 總數時 list 即 fullList。
  let list = fullList;
  const listKind = $('selList').value;
  const isRevKind = listKind === 'rev' || listKind === 'revwatch';
  if (isRevKind) {
    const topN = scanOpts().topN;
    if (fullList.length > topN) list = fullList.slice(0, topN);
  }
  // 付費牆（顯示層）：免費版名單只顯示排行最後 3 檔、排行維持真實名次；
  // 營收事件整體為付費版功能，免費版不顯示名單（正常流程在營收鈕就擋下，這裡是登出後的收斂保險）。
  const paidNow = isPaid();
  let displayRows = list, rankOffset = 0;
  const lockedBanner = $('lockedBanner');
  if (!paidNow && isRevKind) {
    displayRows = [];
    if (lockedBanner) {
      lockedBanner.innerHTML = '🔒 營收事件為付費版功能<button type="button" class="btn small primary" data-paywall="營收事件為付費版功能。">登入／升級</button>';
      lockedBanner.classList.remove('hidden');
    }
  } else if (!paidNow) {
    const sl = freeListSlice(list, false);
    displayRows = sl.rows; rankOffset = sl.offset;
    if (lockedBanner) {
      if (sl.locked > 0) {
        lockedBanner.innerHTML = `🔒 付費版看完整名單（共 ${list.length} 檔）・目前顯示排行第 ${rankOffset + 1}–${list.length} 檔<button type="button" class="btn small primary" data-paywall="免費版名單顯示排行最後 3 檔；付費版顯示完整名單。">登入／升級</button>`;
        lockedBanner.classList.remove('hidden');
      } else lockedBanner.classList.add('hidden');
    }
  } else if (lockedBanner) lockedBanner.classList.add('hidden');
  const body = $('resultBody');
  body.innerHTML = '';
  displayRows.forEach((a, i) => {
    const tr = document.createElement('tr');
    if (state.selected && state.selected.code === a.code) tr.className = 'selected';
    const cells = [
      ['排行', rankOffset + i + 1], ['代號', a.code], ['名稱', `<span class="rank-m">排行 ${rankOffset + i + 1}</span>${a.name}${revTextHtml(a)}<div class="basis-sub">${escapeHtml(basisText(a))}</div>`], ['市場', a.market], ['最新日期', a.date],
      ['收盤', fmt(a.close)], ['當日漲跌', `<span class="${a.change > 0 ? 'up' : a.change < 0 ? 'down' : ''}">${a.change > 0 ? '▲ ' : a.change < 0 ? '▼ ' : ''}${fmtSign(a.change)}</span>`],
      ['漲跌幅', `<span class="${a.changePct > 0 ? 'up' : a.changePct < 0 ? 'down' : ''}">${a.changePct > 0 ? '▲ ' : a.changePct < 0 ? '▼ ' : ''}${fmtSign(a.changePct)}%</span>`],
      ['成立', `成立 ${a.hit.length}/13 項<button type="button" class="info-btn" data-explain title="技術條件分 ${a.techScore}/100；條件符合度 ${a.entryScore}/100（個股明細查看）" aria-label="技術條件分與條件符合度說明">ⓘ</button>`],
      ['與試算區間差距%', fmtSign(a.strat.distPct) + '%'], ['狀態', `<span class="${statusBadgeCls(a.status)}">${a.status}</span>${revBadgeHtml(a)}`], ['統計期間', periodLabel(a.period)], ['價格位置類型', a.type],
      ['試算區間（範例）', `${fmt(a.strat.entryLow)}～${fmt(a.strat.entryHigh)}`], ['試算下限', `${fmt(a.strat.stop)}${distTxt(a.strat.stop, a.close)}`],
      ['試算上緣一', `${fmt(a.strat.target1)}${distTxt(a.strat.target1, a.close)}${a.vlag ? '<div class="vlag">波段大漲後回落，試算上緣僅供參考</div>' : ''}`],
      ['試算比例（上緣／下限幅度比）', '1 : ' + fmt(a.strat.rr)], ['符合／接近原因', a.reason],
    ];
    tr.innerHTML = cells.map(([label, v], ci) => `<td data-label="${label}" class="${ci === 17 ? 'reason ' : ''}${CARD_KEY.includes(ci) ? 'k' : 'x'}">${v}</td>`).join('');
    const bs = document.createElement('td'); // 手機卡第一層依據行（全寬、排在卡片最上方；桌面隱藏，桌面版依據在名稱欄下方）
    // 注意：只能 append 在列尾——插進中間會位移桌面表格 nth-child 欄位規則
    bs.className = 'basisrow';
    bs.textContent = `排行 ${rankOffset + i + 1}・${basisText(a)}`; // 手機卡也標真實排行（免費版只顯示最後 3 檔時名次不重編）
    tr.appendChild(bs);
    const lv = document.createElement('td'); // 手機卡第一層一小列：試算下限・試算上緣一（桌面隱藏，表格已有專欄）
    lv.className = 'lvrow';
    lv.innerHTML = `<span class="stop-txt">試算下限 ${fmt(a.strat.stop)}${distTxt(a.strat.stop, a.close)}</span>・<span class="target-txt">試算上緣一 ${fmt(a.strat.target1)}${distTxt(a.strat.target1, a.close)}</span>`;
    tr.appendChild(lv);
    const tg = document.createElement('td');
    tg.className = 'tg'; tg.textContent = '▾ 展開詳細';
    tg.addEventListener('click', ev => {
      ev.stopPropagation(); ev.preventDefault();
      const y0 = window.scrollY;
      const open = tr.classList.toggle('open');
      tg.textContent = open ? '▴ 收合詳細' : '▾ 展開詳細';
      // 原地展開：抵銷瀏覽器 scroll anchoring／黏性列造成的位移，scrollY 維持不變
      requestAnimationFrame(() => { if (Math.abs(window.scrollY - y0) > 2) window.scrollTo(0, y0); });
    });
    tr.appendChild(tg);
    tr.addEventListener('click', () => selectAnalysis(a, true));
    body.appendChild(tr);
  });
  const empty = $('emptyHint');
  if (!list.length && !state.scanDone && !revView()) {
    empty.classList.add('hidden'); // 尚未執行時只留引導列／黃色橫幅，不再疊第二條提示
  } else if (!list.length) {
    empty.classList.remove('hidden');
    const st = state.lastStats;
    if (revView()) {
      // 營收檢視的空狀態要講清楚「這一層沒有、另一層有幾檔」，不得看起來像壞掉或掃描失敗
      if (state.revLoading) empty.textContent = '營收事件名單載入中…';
      else if (!state.revenue) empty.textContent = '營收資料尚未載入。';
      else if ($('inpFilter').value.trim()) empty.textContent = '沒有符合搜尋的股票，請清除搜尋再試。';
      else if ((state.results[revView()] || []).length > 0) {
        // 本層名單非空、卻被「只看價格接近試算區間」篩到空（關鍵字已在上一支處理）：講清楚是
        // 篩選結果，不要丟分層或門檻那套。本層本身 0 檔時不走這支，維持原本分層文案。
        empty.textContent = '這份名單裡目前沒有「價格接近試算區間」的股票（已開啟只看價格接近試算區間），取消勾選即可看全部。';
      }
      else if (revView() === 'rev') {
        const w = state.results.revwatch.length;
        const tier = revTierDays();
        empty.textContent = w > 0
          ? `目前沒有 ${tier} 個交易日內的營收事件；${tier + 1}–20 日的事件在營收事件（後段）（${w} 檔），用上方名單下拉切換即可看。`
          : '目前沒有股票在營收事件窗內（月營收年增 > 20%，公布後 20 個交易日）。';
      } else {
        const r = state.results.rev.length;
        const tier = revTierDays();
        empty.textContent = r > 0
          ? `目前沒有 ${tier + 1}–20 個交易日的營收事件；${tier} 個交易日內的事件在營收事件（${r} 檔），用上方名單下拉切換即可看。`
          : '目前沒有股票在營收事件窗內（月營收年增 > 20%，公布後 20 個交易日）。';
      }
    } else if ((state.results[$('selList').value] || []).length > 0) {
      // 原名單有股票、是關鍵字搜尋或「只看價格接近試算區間」篩選濾到空：講清楚是篩選結果，
      // 不要丟「門檻過高、去改設定」那套（那會讓使用者誤以為自己設定錯或資料壞掉）
      const q = $('inpFilter').value.trim();
      empty.textContent = q
        ? `這份名單裡沒有符合「${q}」的股票，可改用下方「個股查詢」直接分析這檔股票。`
        : '這份名單裡目前沒有「價格接近試算區間」的股票（已開啟只看價格接近試算區間），取消勾選即可看全部。';
    } else if (st && st.scanned === 0 && st.qualityBad > 0 && st.qualityBad >= st.typeExcluded && st.qualityBad >= st.historyShort) {
      empty.textContent = '多數股票的資料日期不一致，今天的更新未完成，請稍後再試或等待今晚自動更新修復。';
    } else if (st && st.scanned === 0 && st.typeExcluded > 0) {
      empty.textContent = `目前這批資料的 ${st.typeExcluded} 檔全是代號 00 開頭的 ETF／ETN，而你沒有開啟「包含 ETF」，所以實際掃描 0 檔、名單為空。開啟「包含 ETF」後重新掃描就會有結果；一般股票（代號 1101 起）會隨後端回補進度陸續加入（回補依代號順序進行中）。`;
    } else {
      empty.textContent = '目前名單是空的。可能原因：門檻過高、資料不足或最新日期不一致。可到「篩選條件設定」改點「範例條件組 C（門檻低）」或「不設門檻」、放寬成交額、開啟包含 ETF，或先補齊歷史資料。系統不會為了湊數放寬標準。';
      if (state.presetLabel !== '範例條件組 C（門檻低）') { // 門檻空時給一顆直接行動鈕，少繞一圈去設定區找預設
        const swBtn = document.createElement('button');
        swBtn.type = 'button'; swBtn.className = 'btn small'; swBtn.style.marginLeft = '8px';
        swBtn.textContent = '改用範例條件組 C（門檻低）';
        swBtn.addEventListener('click', () => applyPreset('active'));
        empty.appendChild(swBtn);
      }
    }
  } else empty.classList.add('hidden');
  if (revView()) updateRevLine(fullList.length, list.length); // 營收標頭計數：篩選後檔數＋實際渲染檔數（顯示檔數截斷）
  updateCompactInfo();
  if (displayRows.length && (!state.selected || !displayRows.some(a => a.code === state.selected.code))) selectAnalysis(displayRows[0], false);
  else if (displayRows.length && state.selected) selectAnalysis(state.selected, false);
  else if (!list.length && state.selected && !state.results.custom.some(a => a.code === state.selected.code)) {
    // 名單被篩到空：明細區標示未選取，不留舊股票明細造成誤讀（個股查詢結果除外）
    state.selected = null; state.selectedStock = null;
    $('strategyCard').textContent = '目前未選取股票（名單為空）';
    $('techDetail').textContent = '尚未選取股票';
    const cv = $('chart'); if (cv) { const c2 = cv.getContext('2d'); c2.clearRect(0, 0, cv.width, cv.height); }
  }
}

// ---------- 選股詳細：走勢圖＋策略摘要 (#175, #181-210) ----------
function selectAnalysis(a, scroll) {
const sameStock = state.selected && state.selected.code === a.code;
state.selected = a;
if (!sameStock) { const re = $('inpRiskEntry'); if (re && a.close > 0) re.value = Number(a.close).toFixed(2); }
{ const rl = $('riskStockLine'); if (rl) rl.textContent = `目前選取：${a.code} ${a.name}｜現價 ${fmt(a.close)}（${a.date} 收盤，盤後）。`; }
{ const ro = $('riskCalcOut'); if (ro && !sameStock) ro.textContent = '起點價已帶入現價；確認參數後按「計算試算價位」。'; }
const stock = stocksNow().find(s => s.code === a.code) || state.realStocks.find(s => s.code === a.code) || state.demoStocks.find(s => s.code === a.code);
state.selectedStock = stock;
document.querySelectorAll('#resultBody tr').forEach(tr => {
tr.classList.toggle('selected', tr.children[1] && tr.children[1].textContent === a.code);
});
drawChart(a);
renderStrategyCard(a);
if ($('tabStrategy').classList.contains('active')) maybeCardHistory(a); // 背景補算歷史統計，算完自動補進策略卡
renderTech(a);
if (state.aiByCode[a.code]) renderAI(a.code); else showAIGuidance();
if (revActive()) {
  // 營收模式：歷史分頁只呈現營收事件訊號的績效（不混入預設條件的個股回測）；
  // 未按鈕產出前維持與其他模式相同的待機提示，產出後換股跟著更新整體績效與事件紀錄。
  if (state.revHistShown) {
    renderRevStats($('historyResult'));
    if ($('tabHistory').classList.contains('active')) renderRevHist(a);
  } else { $('historyResult').textContent = HIST_STANDBY; hideRevHist(); }
} else {
  if (a._history) renderHistory(a); else $('historyResult').textContent = HIST_STANDBY;
  if ($('tabHistory').classList.contains('active')) renderRevHist(a); // 停在歷史表現分頁時換股 → 營收事件紀錄跟著換
}
if ($('tabKline').classList.contains('active')) openKline(); // 停在 K 線回顧時換股 → 直接換成新股的圖
renderNews(a.code); // 新聞只給外部搜尋連結，不直連抓取（無 CORS 錯誤）
// 手機：點卡片／查詢後切到明細分頁（≤768px）；769–900px 維持捲動到明細
if (scroll && window.innerWidth <= 900) setMobileTab('detail');
else if (scroll && window.innerWidth <= 900) {
  const tabs = $('strategyCard'), bar = document.querySelector('.action-bar');
  const y = tabs.getBoundingClientRect().top + window.scrollY - ((bar ? bar.offsetHeight : 0) + 8);
  window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
}
}
function drawChart(a) {
const cv = $('chart');
const dpr = window.devicePixelRatio || 1;
const W = cv.clientWidth || 320, H = 260;
cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + 'px';
const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
ctx.fillStyle = '#10223b'; ctx.fillRect(0, 0, W, H);
ctx.fillStyle = '#9db8d8'; ctx.font = '12px sans-serif';
ctx.fillText(W <= 520 ? '收盤價格走勢（元）' : '收盤價格走勢（元）｜最近最多 100 個交易日', 8, 16);
const stock = state.selectedStock;
if (!stock) { ctx.fillText('請先選擇有歷史行情的股票', 8, 40); return;}
const n = Math.min(100, stock.bars.close.length);
const closes = stock.bars.close.slice(-n), dates = stock.bars.dates.slice(-n);
const s = a.strat;
// 刻度以股價本身的區間為主（±18% 留白），避免遠處的試算下限／試算上緣把價格線壓扁、上方留大片空白
let lo = Math.min(...closes), hi = Math.max(...closes);
const pad = (hi - lo) * 0.18 || 1; lo -= pad; hi += pad;
const X = i => 38 + (W - 48) * i / (n - 1), Y = v => 24 + (H - 52) * (1 - (v - lo) / (hi - lo));
ctx.strokeStyle = '#24497c'; ctx.fillStyle = '#9db8d8'; ctx.font = '11px sans-serif';
for (let g = 0; g < 5; g++) { const v = lo + (hi - lo) * g / 4, y = Y(v); ctx.beginPath(); ctx.moveTo(38, y); ctx.lineTo(W - 10, y); ctx.stroke(); ctx.fillText(v.toFixed(1), 2, y + 4);}
// x 軸標籤：手機只留 3 個短日期（MM-DD），避免擠疊與右緣切字
const xCount = W <= 520 ? 3 : 5;
for (let g = 0; g < xCount; g++) { const i = Math.round((n - 1) * g / (xCount - 1)); const label = dates[i].slice(5); const tw = ctx.measureText(label).width; ctx.fillText(label, Math.max(38, Math.min(X(i) - tw / 2, W - 10 - tw)), H - 6);}
const lines = [[s.entryLow, '#38bdf8', '試算下緣'], [s.entryHigh, '#38bdf8', '試算上緣'], [s.stop, '#ffd54f', '試算下限'], [s.target1, '#ff8a80', '試算上緣一']]; // 試算上緣二只在進階說明（C5）
// 手機：價位標籤改放圖上方圖例列，圖內不再疊字
const lg = $('chartLegend');
if (lg) {
  if (W <= 520) { lg.classList.remove('hidden'); lg.innerHTML = lines.map(([v, color, name]) => `<span class="lg-item" style="color:${color}"><span class="lg-sw"></span>${name} ${v.toFixed(1)}</span>`).join(''); }
  else { lg.classList.add('hidden'); lg.innerHTML = ''; }
}
ctx.setLineDash([5, 4]);
// 先決定每條價位線的 y：範圍內用實際位置；超出範圍在邊緣畫短線，同側多條逐條錯開
let stubTop = 0, stubBot = 0;
const jobs = lines.map(([v, color, name]) => {
  const inR = v >= lo && v <= hi;
  const yLine = inR ? Y(v) : (v > hi ? 28 + (stubTop++) * 7 : H - 34 - (stubBot++) * 7);
  return { v, color, name, yLine, y: yLine };
});
for (const j of jobs) { ctx.strokeStyle = j.color; ctx.beginPath(); ctx.moveTo(38, j.yLine); ctx.lineTo(W - 10, j.yLine); ctx.stroke(); }
ctx.setLineDash([]);
ctx.strokeStyle = closes.at(-1) >= closes[0] ? '#ff5252' : '#35c759'; // 台股慣例：紅漲綠跌 ctx.lineWidth = 1.8; ctx.beginPath();
closes.forEach((v, i) => i? ctx.lineTo(X(i), Y(v)): ctx.moveTo(X(i), Y(v))); ctx.stroke(); ctx.lineWidth = 1;
// 標籤防重疊布局：全部標籤右對齊畫布右緣，y 強制最小間距 13px 並夾回圖表區，被推離原位的加引導線指回價位線
jobs.sort((a, b) => a.y - b.y);
for (let i = 1; i < jobs.length; i++) if (jobs[i].y < jobs[i - 1].y + 13) jobs[i].y = jobs[i - 1].y + 13;
const overBot = jobs[jobs.length - 1].y - (H - 28);
if (overBot > 0) for (const j of jobs) j.y -= overBot;
if (jobs[0].y < 26) { const sh = 26 - jobs[0].y; for (const j of jobs) j.y += sh; }
ctx.textAlign = 'right';
for (const j of (W <= 520 ? [] : jobs)) {
  const text = `${j.name} ${j.v.toFixed(1)}`;
  const tw = ctx.measureText(text).width;
  if (Math.abs(j.y - j.yLine) > 3) { // 被推離原位才畫引導線指回價位線
    ctx.strokeStyle = j.color; ctx.setLineDash([2, 2]);
    ctx.beginPath(); ctx.moveTo(W - 14 - tw, j.y); ctx.lineTo(W - 10, j.yLine); ctx.stroke(); ctx.setLineDash([]);
  }
  ctx.fillStyle = '#10223b'; // 標籤底襯：遮掉穿過文字的虛線/價格線，字才看得清
  ctx.fillRect(Math.max(2, W - 15 - tw), j.y - 6, tw + 5, 14);
  ctx.fillStyle = j.color;
  ctx.fillText(text, W - 12, j.y + 4);
}
ctx.textAlign = 'left';
const lx = X(n - 1), ly = Y(closes.at(-1));
ctx.fillStyle = '#ffd54f'; ctx.beginPath(); ctx.arc(lx - 2, ly, 4, 0, 7); ctx.fill();
// 最新收盤標籤：在候選位置中挑第一個與所有價位標籤基線相距 ≥12px 的，都不行就挑最遠的
const labelBase = W <= 520 ? [] : jobs.map(j => j.y + 4);
let closeY = ly - 8, closeScore = labelBase.length ? Math.min(...labelBase.map(b => Math.abs(b - closeY))) : 99;
for (const cand of [ly - 8, ly + 16, ly - 22, ly + 28]) {
  const d = Math.min(...labelBase.map(b => Math.abs(b - cand)));
  if (d >= 12) { closeY = cand; closeScore = d; break; }
  if (d > closeScore) { closeY = cand; closeScore = d; }
}
const closeText = closes.at(-1).toFixed(2);
if (closeScore >= 8) { // 找不到乾淨位置就不畫：硬擠只會疊字，收盤價在下方策略卡有大字呈現
  ctx.fillStyle = '#10223b';
  const ctw = ctx.measureText(closeText).width;
  const cx = Math.max(38, Math.min(lx - 44, W - 12 - ctw));
  ctx.fillRect(cx - 2, closeY - 10, ctw + 4, 13);
  ctx.fillStyle = '#ffd54f';
  ctx.fillText(closeText, cx, closeY);
}
}
// ---------- 策略卡補充資訊：為何入選／為何未符合條件／歷史統計 ----------
// 入選主因：命中訊號中加分最高的前 3 項（同分者依訊號定義順序）；候選＝目前符合條件或觀察名單成員。
function topHitNames(a, n = 3) { return a.hit.slice().sort((x, y) => y.pts - x.pts).slice(0, n); }
function inCurrentLists(a) {
  return state.results.candidates.some(x => x.code === a.code) || state.results.watch.some(x => x.code === a.code);
}
// 未符合條件主因：五個固定類別擇一，附實際數字對目前所選預設的門檻。
// 優先序（多因並存時）：資料不足 → 技術分不足 → 成交額不足 → 試算比例不足 → 距離過遠。
// 「距離過遠」含位置不合：狀態價格偏離均線／條件失效，或條件符合度未達門檻（其主要扣分來自距離）。
// 五類都不成立時回傳 null（例如通過條件但不在目前名單範圍，如符合條件名額已滿）。
function whyOut(a) {
  const o = scanOpts(), s = a.strat;
  if (!s || !(s.stop > 0) || !(s.target1 > s.entryLow) || a.avgAmount20M == null)
    return { cat: '資料不足', detail: '試算價位或成交額資料不足，無法完成判斷' };
  if (a.techScore < o.minTech) return { cat: '技術分不足', detail: `技術分 ${a.techScore}，未達 ${o.minTech}` };
  if (a.avgAmount20M < o.minAvgAmountM) return { cat: '成交額不足', detail: `近 20 日均成交額 ${fmt(a.avgAmount20M, 1)} 百萬元，未達 ${o.minAvgAmountM} 百萬元` };
  if (s.rr < 1.5) return { cat: '試算比例不足', detail: `試算比例（上緣／下限幅度比）1：${fmt(s.rr)}，未達 1.5` };
  if (s.status === '價格偏離均線') return { cat: '距離過遠', detail: `收盤距價格位置區上緣 ${fmt(s.distPct, 1)}%，狀態「價格偏離均線」` };
  if (s.status === '條件失效') return { cat: '距離過遠', detail: '狀態「條件失效」，股價已跌出價格位置區' };
  if (a.entryScore < o.minEntry) return { cat: '距離過遠', detail: `條件符合度 ${a.entryScore}，未達 ${o.minEntry}（距價格位置區 ${fmt(s.distPct, 1)}%）` };
  return null;
}
function whyLineHtml(a) {
  if (inCurrentLists(a)) {
    const top = topHitNames(a);
    return `<div class="sc-why">符合條件的主因：共命中 ${a.hit.length}／13 項訊號${top.length ? `，主要成立：${escapeHtml(top.map(h => `${h.name}（+${h.pts}）`).join('、'))}` : ''}</div>`;
  }
  const w = whyOut(a);
  return w ? `<div class="sc-why">為何未符合條件：${w.cat}（${escapeHtml(w.detail)}）</div>` : '';
}
// 卡片歷史統計：與「歷史表現」分頁同一份 historyStats（同預設條件、同口徑），
// 試算上緣一/二觸及比例為兩種價格位置方式（訊號日持有＋回到區間）在最長持有天數下以筆數加權合併；
// 狀態為價格略高於試算區間者加列回到區間組的整體計入率與平均等待天數（此股過去訊號的整體統計，非單一訊號數字）。
function cardHistoryHtml(a) {
  const h = a._history;
  if (!h || !h.days || a._historySig !== histCtx(a).sig) return '';
  const hs = a._historyHorizons || [5, 10, 20];
  const hh = hs.includes(a._selHorizon) ? a._selHorizon : hs[hs.length - 1];
  let cnt = 0, t1 = 0;
  for (const g of ['direct', 'wait']) { const s = h[g][hh]; if (s && s.count) { cnt += s.count; t1 += s.targetHit * s.count; } }
  if (!cnt) return '';
  let line = `歷史統計（${(a._historyCond || {}).name || '目前'}條件・此股過去訊號的整體統計）：持有滿 ${hh} 天，試算上緣一曾觸及 ${fmt(t1 / cnt, 1)}%（共 ${cnt} 筆${cnt < 10 ? '，樣本不足' : ''}）`;
  if (a.status === '價格略高於試算區間' && h.wait.signalDays) line += `\n價格略高於試算區間組整體統計：歷史計入率（實際計入統計的比例）${fmt(h.wait.fillRate, 1)}%、平均 ${fmt(h.wait.avgWaitDays, 1)} 天後回到區間內`;
  if (h.days < 10) line += '\n（樣本不足：訊號出現次數少於 10 次）';
  return `<div class="sc-hist">${escapeHtml(line)}</div>`;
}
// 選到股票後在背景補算歷史統計（完整歷史＋calcHistory，與歷史表現/K線回顧共用快取），
// 算完若仍停在同一檔就重繪策略卡補上歷史統計行；失敗或換股就靜默放棄。
async function maybeCardHistory(a) {
  if (!a || a._histBusy) return;
  const ctx = histCtx(a);
  if (a._history && a._historySig === ctx.sig) return;
  const stock0 = state.selectedStock;
  if (!stock0 || stock0.code !== a.code) return;
  a._histBusy = true;
  try {
    const full = await ensureFullHistory(stock0);
    if (state.selected !== a) return;
    state.selectedStock = full;
    if (calcHistory(a, ctx) && state.selected === a) renderStrategyCard(a);
  } catch (e) { /* 背景補算失敗不影響主流程 */ }
  finally { a._histBusy = false; }
}
// 明細頂部兩維事實摘要：技術條件分對門檻＋價格對試算區間位置（皆由實際值計算，無單一判定燈號）
function detailSummaryText(a) {
  const o = scanOpts();
  const techPart = `成立 ${a.hit.length}/13 項（門檻 ${o.minHits} 項）；技術條件分 ${a.techScore}，${a.techScore >= o.minTech ? '達到' : '未達'}門檻 ${o.minTech}`;
  const s = a.strat;
  const posPart = a.close < s.entryLow
    ? `價格低於試算區間下緣（${fmt(s.entryLow)}）`
    : a.close > s.entryHigh
      ? `價格高於試算區間上緣（${fmt(s.entryHigh)}）`
      : '價格位於試算區間內';
  return `${techPart}；${posPart}`;
}
function renderStrategyCard(a) {
const s = a.strat, demo = a.isDemo ? '虛構示範資料｜勿用於投資' : '';
const ri = a.isDemo ? null : revInfo(a.code);
// C3：標題列＋一句摘要，其餘數字只在下方欄位出現一次，不再重複摘要框／膠囊
$('strategyCard').innerHTML =
`${demo ? `<div class="sc-demo">${demo}</div>` : ''}<div class="sc-title">${a.code} ${a.name}｜成立 ${a.hit.length}/13 項<button type="button" class="info-btn" data-explain title="技術條件分 ${a.techScore}/100；條件符合度 ${a.entryScore}/100，計算說明點此" aria-label="分數說明">ⓘ</button></div>
<div class="detail-summary">${escapeHtml(conclusionText(a))}</div>
<div class="kv-grid">
<div><span>收盤（${a.date}，盤後）</span><b>${fmt(a.close)}（${fmtSign(a.changePct)}%）</b></div>
<div><span>價格位置狀態</span><b><span class="${statusBadgeCls(s.status)}">${s.status}</span></b></div>
<div><span>試算區間（範例）</span><b class="entry-txt">${fmt(s.entryLow)} ～ ${fmt(s.entryHigh)}</b></div>
<div><span>試算下限</span><b class="stop-txt">${fmt(s.stop)}${distTxt(s.stop, a.close)}</b></div>
<div><span>試算上緣一<button type="button" class="info-btn" data-explain title="試算上緣二（進階）${fmt(s.target2)}${distTxt(s.target2, a.close)}，以 3 倍風險估算" aria-label="試算上緣二進階說明">ⓘ</button></span><b class="target-txt">${fmt(s.target1)}${distTxt(s.target1, a.close)}</b></div>${a.vlag ? '\n<div class="vlag-note">波段大漲後回落，試算上緣僅供參考</div>' : ''}${ri ? `\n<div><span>最新月營收（${ri.m}）</span><b>年增 ${fmtSign(ri.yoy, 1)}%</b></div>` : ''}
<div><span>與試算區間差距</span><b>${fmt(s.distPct)}%</b></div>
<div><span>試算比例<span class="kv-sub">上緣幅度約為下限幅度的倍數</span></span><b>1 : ${fmt(s.rr)}</b></div>
<div><span>持有天數統計期間</span><b>${s.holding}</b></div>
<div><span>價格位置類型</span><b>${s.type}</b></div>
</div>${whyLineHtml(a)}${cardHistoryHtml(a)}
<details class="tech-sub"><summary>進階說明</summary><div class="ts-body">技術條件分 ${a.techScore}/100｜條件符合度 ${a.entryScore}/100
試算上緣二（進階）${fmt(s.target2)}${distTxt(s.target2, a.close)}
計算依據：${s.basis}｜試算上緣一以 1.8 倍風險估算，非預測
區間定義：${s.trigger}
${s.invalid}
指標快覽：RSI（熱度）${fmt(a.ind.rsi14.at(-1), 1)}｜K／D（隨機指標）${fmt(a.ind.k.at(-1), 1)}／${fmt(a.ind.d.at(-1), 1)}｜量比（成交量相對均量）${fmt(a.volRatio)}｜ATR（波動大小）${fmt(a.ind.atr14.at(-1))}</div></details>`;
}
function renderTech(a) {
const ind = a.ind, p = a.strat.parts;
const row = (k, v) => `${k}：${v == null || (typeof v === 'number' && isNaN(v))? '—': typeof v === 'number'? fmt(v): v}`;
const sub = (title, body) => `<details class="tech-sub"><summary>${title}</summary><div class="ts-body">${body}</div></details>`;
// 預設只顯示摘要：命中 N／13 項＋主要成立訊號（命中且加分最高的前 5 項，同分依訊號定義順序）；
// 完整 13 項（成立與未成立）與拆解／均線指標各自收合，點開才看
const top = topHitNames(a, 5);
const allSignals = [...a.hit.map(h => `${h.name} +${h.pts}（成立）`), ...a.miss.map(h => `${h.name}（未成立，${h.pts} 分）`)].join('、');
$('techDetail').innerHTML =
`<div class="tech-legend">MA＝均線（平均成本）・RSI＝熱度（70 以上偏熱）・ATR＝波動大小・乖離＝離均線遠近</div>` +
`<div class="tech-head">技術分 ${a.techScore} / 100<button type="button" class="info-btn" data-explain title="條件符合度：價格與試算區間距離等因素的綜合符合程度，分數越高越接近這組條件">ⓘ</button>｜條件符合度 ${a.entryScore} / 100<button type="button" class="info-btn" data-explain title="條件符合度：價格與試算區間距離等因素的綜合符合程度，分數越高越接近這組條件">ⓘ</button></div>` +
`<div class="tech-sum">命中 ${a.hit.length}／13 項${top.length ? `｜主要成立：${escapeHtml(top.map(h => `${h.name} +${h.pts}`).join('、'))}` : '｜目前沒有成立的訊號'}</div>` +
sub('全部 13 項訊號', escapeHtml(allSignals || '無')) +
sub('條件符合度拆解', `基礎 ${p.base}｜距離扣分 ${fmt(p.distPenalty, 1)}｜技術加分 +${fmt(p.techBonus, 1)}｜成交量加分 +${fmt(p.volBonus, 1)}｜試算比例加分 +${fmt(p.rrBonus, 1)}｜波動扣分 ${fmt(p.atrPenalty, 1)} → ${a.entryScore} 分`) +
sub('均線與指標', `${row('MA5', ind.ma5.at(-1))}｜${row('MA10', ind.ma10.at(-1))}｜${row('MA20', ind.ma20.at(-1))}｜${row('MA60', ind.ma60.at(-1))}｜${row('MA120', ind.ma120.at(-1))}
${row('MACD', ind.macd.at(-1))}｜${row('訊號線', ind.macdSignal.at(-1))}｜${row('RSI14', ind.rsi14.at(-1))}｜${row('K', ind.k.at(-1))}｜${row('D', ind.d.at(-1))}
${row('布林上緣', ind.bollUpper.at(-1))}｜${row('布林下緣', ind.bollLower.at(-1))}｜${row('ATR14（波動大小）', ind.atr14.at(-1))}
${row('ADX', ind.adx.at(-1))}｜${row('+DI', ind.plusDi.at(-1))}｜${row('-DI', ind.minusDi.at(-1))}｜${row('MFI14', ind.mfi14.at(-1))}
${row('量比', ind.volRatio)}｜${row('近20日均成交額(百萬元)', ind.avgAmount20M)}｜${row('前20日最高', ind.prev20High)}`);
}

// ---------- 個股查詢 (#162-174) ----------
async function queryStock() {
setPendingExec(false);
if (state.busy) return noteBusy();
if (state.mode === 'real' && state.backendLoading) { setProgress(0, '資料下載中，請稍候再查詢'); return; }
const q = $('inpQuery').value.trim();
const qe0 = $('queryError'); if (qe0) { qe0.textContent = ''; qe0.classList.add('hidden'); }
if (!q) { alert('請輸入股票代號或名稱'); return;}
let pool = stocksNow();
let found = pool.filter(s => s.code === q.padStart(4, '0') || s.code === q);
if (!found.length) found = pool.filter(s => s.name.includes(q));
if (found.length > 1) {
const pick = prompt('找到多檔符合，請輸入要查詢的代號：\n' + found.map(s => `${s.code} ${s.name}`).join('\n'));
if (!pick) return;
found = found.filter(s => s.code === pick.trim().padStart(4, '0'));
}
if (!found.length && backendLoaded) {
setProgress(30, `查詢「${q}」中…`); // 補抓完整歷史需要一點時間，先給即時回饋，不要讓畫面像沒反應
const qe1 = $('queryError'); if (qe1) { qe1.textContent = `查詢「${q}」中…`; qe1.classList.remove('hidden'); }
const full = await ensureFullHistory({ code: q.padStart(4, '0'), isDemo: false });
if (full && full.bars && full.bars.close.length) found = [full];
}
if (!found.length) {
// 查無此代號/名稱：紅字明講查無並清掉舊明細，避免把上一檔明細誤認成查詢結果。
const isCode = /^\d{1,6}$/.test(q);
const msg = isCode ? `查無代號 ${q}，請確認是否為上市／上櫃代號` : `查無「${q}」，請確認代號或名稱是否正確`;
const qe = $('queryError'); if (qe) { qe.textContent = msg; qe.classList.remove('hidden'); }
if (window.innerWidth <= 900) setMobileTab('detail'); // 查無錯誤留在個股頁的查詢列可見
// 查無時清掉舊明細，避免把上一檔明細誤認成查詢結果（名單本身不動）
state.selected = null; state.selectedStock = null;
$('strategyCard').textContent = `查無「${q}」，目前未選取股票`;
$('techDetail').textContent = '尚未選取股票';
{ const cv = $('chart'); if (cv) { const c2 = cv.getContext('2d'); c2.clearRect(0, 0, cv.width, cv.height); } const ro = $('riskCalcOut'); if (ro) ro.textContent = ''; }
setProgress(0, msg);
log(`個股查詢：${msg}`);
return;
}
const foundStock = found[0];
const stock = (typeof TWCore.filterBars === 'function') ? { ...foundStock, bars: TWCore.filterBars(foundStock.bars) } : foundStock;
if (stock.bars.close.length < 125) { alert(`「${stock.code} ${stock.name}」歷史行情僅 ${stock.bars.close.length} 日，不足 125 日，無法完成技術分析。`); return;}
let a = null;
try { a = TWCore.analyze(stock, $('selPeriod').value);} catch (e) {}
if (!a) { alert('試算價位無法計算（資料不足或 ATR 異常）'); return;}
a.reason = '個股查詢結果（不列入每日符合條件排行）';
state.results.custom = [a];
if (!revView()) { $('selList').value = 'custom'; renderList(); } // 營收模式：下拉只有營收檢視（無 custom 選項），不硬塞；個股明細照常由 selectAnalysis 呈現，名單維持營收檢視
selectAnalysis(a, true);
switchTab('tabStrategy');
setProgress(100, `已載入 ${a.code} ${a.name}｜技術分 ${a.techScore}/100｜條件符合度 ${a.entryScore}/100 — 明細在下方`);
renderNews(a.code); // 新聞只列外部搜尋連結
}

// ---------- 新聞 (#211-220) ----------
// 新聞只提供外部搜尋連結（Google／Yahoo／鉅亨／MoneyDJ，新分頁開啟），
// 不直連抓取新聞來源，避免跨網域（CORS）錯誤與假裝查無。
function newsLinksHtml(a) {
const q = encodeURIComponent(`${a.code} ${a.name} 股票`);
const links = [
['Google 新聞', `https://news.google.com/search?q=${q}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`],
['Yahoo 股市', `https://tw.stock.yahoo.com/quote/${a.code}.${a.market === 'TPEX' ? 'TWO' : 'TW'}`],
['鉅亨網', `https://www.cnyes.com/search/news?keyword=${encodeURIComponent(a.code)}`],
['MoneyDJ', `https://www.moneydj.com/z/zc/zca/zca_${a.code}.djhtm`],
];
return '外部新聞搜尋（新分頁開啟）：' + links.map(([t, u]) => `<a target="_blank" rel="noopener" href="${u}">${t}</a>`).join('｜');
}
function newsTarget(code) {
if (state.selected && state.selected.code === code) return state.selected;
const stock = stocksNow().find(s => s.code === code) || state.realStocks.find(s => s.code === code) || state.demoStocks.find(s => s.code === code);
return stock ? { code: stock.code, name: stock.name, market: stock.market } : { code, name: code, market: 'TWSE' };
}
function renderNews(code) {
const a = newsTarget(code);
const links = newsLinksHtml(a);
$('newsList').innerHTML = `本站不直接載入新聞內容，請用外部搜尋查看「${escapeHtml(a.code)} ${escapeHtml(a.name)}」的新聞：\n${links}`;
}
function escapeHtml(s) { return String(s?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c])); }

// ---------- Gemini (#221-239) ----------
function geminiPayload(a) {
const news = (state.newsByCode[a.code] || []).map(n => ({ title: n.title, source: n.source, date: n.date}));
return { code: a.code, name: a.name, market: a.market, date: a.date, close: a.close, techScore: a.techScore, entryScore: a.entryScore,
ma5: a.ind.ma5.at(-1), ma20: a.ind.ma20.at(-1), ma60: a.ind.ma60.at(-1), rsi: a.ind.rsi14.at(-1), macd: a.ind.macd.at(-1),
adx: a.ind.adx.at(-1), mfi: a.ind.mfi14.at(-1), volRatio: a.volRatio, signals: a.hit.map(h => h.name),
entry: [a.strat.entryLow, a.strat.entryHigh], stop: a.strat.stop, target1: a.strat.target1, target2: a.strat.target2, rr: a.strat.rr, news};
}
async function callGemini(a) {
const key = $('inpApiKey').value.trim(), model = $('inpModel').value.trim() || 'gemini-2.5-flash';
if (!key) throw new Error('請先輸入 Gemini API Key');
const prompt = `你是公開資訊整理助理。只能根據下列 JSON 資料整理事實（財報、營收、新聞、技術條件成立與否），禁止捏造股價、新聞、財報、EPS、估值或來源，禁止改寫其中任何價位，禁止多空判斷、禁止買賣或持有建議、禁止預測漲跌；沒有提供的財務/產業資料必須明說缺乏。
請只回傳 JSON（不要 markdown），欄位：techConclusion（技術條件摘要）、entryAnalysis（價格位置事實）、exitAnalysis（試算區間事實）、newsTheme（新聞／題材）、risks（風險）、periodView（週期事實）、dataLimits（資料限制）。
資料：${JSON.stringify(geminiPayload(a))}`;
let lastErr = null;
for (let attempt = 0; attempt < 3; attempt++) {
const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
method: 'POST', headers: { 'Content-Type': 'application/json'},
body: JSON.stringify({ contents: [{ parts: [{ text: prompt}]}], generationConfig: { temperature: 0.2, responseMimeType: 'application/json'}}),
});
if (!resp.ok) { const err = new Error('Gemini HTTP ' + resp.status); err.status = resp.status; throw err;}
try {
const j = await resp.json();
const text = j.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '{}';
return JSON.parse(text);
} catch (e) { lastErr = e;}
}
throw lastErr || new Error('Gemini 回應解析失敗');
}
function showAIGuidance() {
  const el = $('aiResult'); if (!el) return;
  if (!$('inpApiKey').value.trim()) {
    el.innerHTML = '需要 Gemini API Key（選用）才能整理公開資訊；沒有 Key 不影響篩選、試算與其他功能。<br><button type="button" class="btn small" id="btnGoGeminiKey" style="margin-top:8px">前往設定</button>';
    const gk = $('btnGoGeminiKey'); if (gk) gk.addEventListener('click', gotoGeminiSettings);
  } else if (!state.selected) {
    el.textContent = '請先在名單或個股頁選取一檔股票，再整理公開資訊。';
  } else if (!state.aiByCode[state.selected.code]) {
    el.textContent = '尚未整理；AI 只整理既有公開數據事實，不做多空判斷。';
  }
}
function renderAI(code) {
const r = state.aiByCode[code]; if (!r) return;
const sec = (t, v) => `\n【${t}】\n${v || '（無）'}\n`;
$('aiResult').textContent = 'AI 整理公開資訊。\n' + sec('技術條件摘要', r.techConclusion) + '\n' + sec('價格位置事實', r.entryAnalysis) + '\n' + sec('試算區間事實', r.exitAnalysis) + '\n' + sec('新聞／題材', r.newsTheme) + '\n' + sec('風險', r.risks) + '\n' + sec('週期事實', r.periodView) + '\n' + sec('資料限制', r.dataLimits);
}
async function runAI(batch) {
if (state.busy) return noteBusy();
const list = batch? (state.results.candidates.length? state.results.candidates: currentList()): (state.selected? [state.selected]: []);
if (!list.length) { alert('沒有可分析的股票'); return;}
if (!$('inpApiKey').value.trim()) { showAIGuidance(); log('Gemini 未執行：尚未輸入 API Key'); return; }
if (batch &&!confirm(`批次分析將對 ${list.length} 檔股票分別呼叫 Gemini API，可能產生費用。確定開始？`)) return;
setBusy(true); state.stopFlag = false;
let okCount = 0, lastErr = '';
try {
for (let i = 0; i < list.length; i++) {
if (state.stopFlag) { log('批次 AI 已停止'); break;}
setProgress(Math.round(i / list.length * 100), `Gemini 分析 ${list[i].code}（${i + 1}/${list.length}）…`);
try { state.aiByCode[list[i].code] = await callGemini(list[i]); okCount++; log(`Gemini 完成 ${list[i].code}`);}
catch (e) {
lastErr = e.message;
log(`Gemini 失敗 ${list[i].code}：${e.message}`);
if (batch && [400, 401, 403, 429].includes(e.status)) { log('遇到 ' + e.status + '，依規則停止後續批次呼叫'); break;}
if (!batch) alert(e.message);
}
}
// 成功提示只在真的成功時出現；全部失敗就顯示真實錯誤，不再跳「資訊摘要完成」
if (okCount) setProgress(100, batch ? `資訊摘要完成（成功 ${okCount}/${list.length} 檔）` : '資訊摘要完成');
else if (lastErr) setProgress(0, `資訊摘要失敗：${lastErr}`);
if (state.selected && state.aiByCode[state.selected.code]) renderAI(state.selected.code);
} finally { setBusy(false);}
}
// 「前往設定 Key」：展開 Gemini 設定區塊、捲到眼前並聚焦 Key 輸入框
function gotoGeminiSettings() {
if (window.innerWidth <= 900) setMobileTab('settings');
const d = document.querySelector('.b-gem');
if (d) { d.open = true; d.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
const k = $('inpApiKey');
if (k) setTimeout(() => { try { k.focus({ preventScroll: true }); } catch (e) { k.focus(); } }, 400);
}
async function testGemini() {
const key = $('inpApiKey').value.trim(), model = $('inpModel').value.trim();
if (!key) { alert('請先輸入 Gemini API Key'); setProgress(0, '請先輸入 Gemini API Key'); log('Gemini 測試未執行：尚未輸入 API Key'); return;}
try {
const j = await (await fetch('https://generativelanguage.googleapis.com/v1beta/models?key=' + encodeURIComponent(key))).json();
const models = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent'));
const okModel = models.some(m => m.name === 'models/' + model || m.name === model);
alert(`連線成功。可用文字生成模型 ${models.length} 個。\n目前模型「${model}」：${okModel? '可用': '不在清單中，請確認名稱'}`);
log(`Gemini 測試：可用模型 ${models.length} 個（${models.slice(0, 8).map(m => m.name.replace('models/', '')).join(', ')}…），目前模型 ${okModel? '可用': '未確認'}`);
} catch (e) { alert('Gemini 連線失敗：' + e.message); log('Gemini 測試失敗：' + e.message);}
}

// ---------- 歷史表現 (#240-250) ----------
const HISTORY_HORIZONS = { '短線': [5, 10, 20], '中線': [10, 20, 40], '長線': [20, 60, 120] };
function currentCondName() {
const key = presetKeyNow();
return key ? PRESETS[key].label : '自訂門檻';
}
// 統計假設／成本／成交規則的說明文字（「統計說明」摺疊與完整統計明細共用同一份，口徑一致）
function historyHeadFoot(a) {
const c = a._historyCond || { name: '範例條件組 C（門檻低）', tech: 50, entry: 30, period: (a.strat && a.strat.period) || a.period || '短線' };
const head = `算法：翻這檔股票的完整歷史，每次達到『${c.name}』符合條件條件（技術 ≥${c.tech}、價格位置 ≥${c.entry}、狀態非條件失效、試算比例 ≥1.5）的那天，照當天狀態模擬持有（持有天數統計期間 ${periodLabel(c.period)}，報酬已先扣交易成本約 0.5%）：\n狀態是價格接近試算區間或高於試算上緣，以當天收盤為持有起點；狀態是價格略高於試算區間，5 天內收盤回到試算區間上緣才計入，未回到區間內不計入。連續達標的日子合併算一波。`;
const foot = '「▲（紅）報酬為正／▼（綠）報酬為負」指扣掉成本後報酬大於／小於 0（台股慣例紅漲綠跌，形狀為主）；「曾漲到試算上緣／曾跌到試算下限」指持有期間盤中有碰到（回到區間組以實際持有起點日與當天價位起算）。這是簡單統計，不是實際交易的回測；出現次數少於 10 次時標示樣本不足。';
return { head, foot };
}
function renderHistoryText(a) {
const h = a._history;
const hs = a._historyHorizons || [5, 10, 20];
const { head, foot } = historyHeadFoot(a);
if (!h.days) return head + '\n過去沒有達到過這套條件的紀錄（條件太嚴或歷史不足），可換較寬的條件組再看。\n' + foot;
const rows = g => hs.filter(k => h[g][k] && h[g][k].count > 0).map(k => `持有 ${k} 天｜▲ 報酬為正 ${fmt(h[g][k].upRatio, 1)}%｜平均 ${fmtSign(h[g][k].avgRet)}%｜中位數 ${fmtSign(h[g][k].medRet)}%｜曾漲到試算上緣 ${fmt(h[g][k].targetHit, 1)}%｜曾跌到試算下限 ${fmt(h[g][k].stopHit, 1)}%`);
let s = head + `\n出現 ${h.waves} 波・共 ${h.days} 個價格位置日`;
if (h.direct.days) { s += `\n訊號日持有（狀態：價格接近試算區間・高於試算上緣）｜共 ${h.direct.days} 個價格位置日`; const r = rows('direct'); if (r.length) s += '\n' + r.join('\n'); }
if (h.wait.signalDays) { s += `\n回到區間內才計入（狀態：價格略高於試算區間）｜共 ${h.wait.signalDays} 個訊號日，其中 ${h.wait.filled} 個回到區間內，計入率（實際計入統計的比例）${fmt(h.wait.fillRate, 1)}%`; const r = rows('wait'); if (r.length) s += '\n' + r.join('\n'); }
return s + '\n' + foot;
}
// 卡片式總覽：數字全取自同一份 historyStats 輸出；完整文字明細收進摺疊區（renderHistoryText 原樣）
// selH（a._selHorizon）為比較卡與 K 線標記上色共用的持有天數；a._btMetric 為比較表的
// 報酬指標（avg 平均／med 中位數）。兩者都存在該檔分析物件上，換股或換預設重算時重設。
function renderHistory(a) {
const el = $('historyResult');
const h = a._history;
if (!h.days) { el.textContent = '過去沒有達到過這套條件的紀錄（條件太嚴或歷史不足），可換較寬的條件組再看。'; return; }
const hs = a._historyHorizons || [5, 10, 20];
const lastH = hs[hs.length - 1];
const selH = hs.includes(a._selHorizon) ? a._selHorizon : lastH;
const metric = a._btMetric === 'med' ? 'med' : 'avg';
// 計入率＝實際計入的筆數（訊號日持有日數＋回到區間內計入數）／全部訊號日；無回到區間組時恆為 100%
const fillRate = (h.direct.days + h.wait.filled) / h.days * 100;
const cntOf = g => (h[g][selH] && h[g][selH].count) ? h[g][selH].count : 0;
// A7：百分比與樣本數同字級並列；少於 10 筆百分比灰色＋標「樣本不足」
const bigPct = g => { const cnt = cntOf(g); return cnt ? `${fmt(h[g][selH].upRatio, 1)}% <span class="bt-sample">共 ${cnt} 筆</span>` : '—'; };
const numCls = g => cntOf(g) && cntOf(g) < 10 ? 'bt-cmp-num small-sample' : 'bt-cmp-num';
let cmp = '';
const cmpCap = g => `${selH} 日正報酬比例${cntOf(g) && cntOf(g) < 10 ? '・樣本不足' : ''}`;
if (h.direct.days) cmp += `<div class="bt-cmp-card"><div class="bt-cmp-name">訊號日持有</div><div class="${numCls('direct')}">${bigPct('direct')}</div><div class="bt-cmp-cap">${cmpCap('direct')}</div></div>`;
if (h.wait.signalDays) cmp += h.wait.filled
? `<div class="bt-cmp-card"><div class="bt-cmp-name">價格略高於試算區間</div><div class="${numCls('wait')}">${bigPct('wait')}</div><div class="bt-cmp-cap">${cmpCap('wait')}</div></div>`
: `<div class="bt-cmp-card"><div class="bt-cmp-name">價格略高於試算區間</div><div class="bt-cmp-num">—</div><div class="bt-cmp-cap">無計入</div></div>`;
const cmpCls = (h.direct.days ? 1 : 0) + (h.wait.signalDays ? 1 : 0) === 1 ? 'bt-cmp one' : 'bt-cmp';
const chips = hs.map(k => `<button type="button" class="bt-chip${k === selH ? ' active' : ''}" data-h="${k}">${k} 天</button>`).join('');
const cell = (g, k) => { const s = h[g][k]; if (!s || !s.count) return '<td>—</td>'; const v = metric === 'med' ? s.medRet : s.avgRet; const cls = v > 0 ? 'bt-pos' : v < 0 ? 'bt-neg' : ''; return `<td class="${cls}">${fmtSign(v)}%</td>`; };
const rowsHtml = hs.map(k => `<tr><td class="bt-l">${k} 天</td>${cell('direct', k)}${cell('wait', k)}</tr>`).join('');
const paidHist = isPaid(); // 免費版：彙總數字照常，逐期比較表與完整明細為付費版功能
el.innerHTML =
`<div class="bt-title">歷史統計總覽</div>`
+ (h.waves < 10 ? `<div class="bt-small-note">樣本不足：訊號波次僅 ${h.waves} 波，少於 10 次——下面的百分比請保守看待。</div>` : '')
+ `<div class="bt-stats"><div class="bt-stat"><span class="bt-stat-label">訊號波次<small>條件成立的波段次數</small></span><span class="bt-stat-num">${h.waves}</span></div>`
+ `<div class="bt-stat"><span class="bt-stat-label">價格位置日<small>條件成立的交易日數</small></span><span class="bt-stat-num">${h.days}</span></div>`
+ `<div class="bt-stat"><span class="bt-stat-label">計入率<small>實際計入統計的比例</small></span><span class="bt-stat-num rate${h.waves < 10 ? ' small-sample' : ''}">${fmt(fillRate, 1)}<span class="bt-unit">%</span></span></div></div>`
+ `<div class="bt-sec"><div class="bt-sec-title">不同價格位置方式比較</div><div class="bt-chips">${chips}</div><div class="${cmpCls}">${cmp}</div></div>`
+ (paidHist
  ? `<div class="bt-sec"><div class="bt-sec-title">持有期間比較<span class="bt-sec-note bt-toggle" id="btMetricToggle" title="點一下切換平均／中位數">${metric === 'med' ? '中位數' : '平均'}報酬率 ⇄</span></div>`
    + `<table class="bt-table"><thead><tr><th class="bt-l">持有</th><th>訊號日持有</th><th>價格略高於試算區間</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`
  : `<div class="locked-note">🔒 持有期間比較表與完整統計明細為付費版功能；上方為免費版可看的彙總數字。<button type="button" class="btn small primary" data-paywall="歷史統計明細為付費版功能；免費版顯示彙總數字。">登入／升級</button></div>`)
+ `<details class="bt-detail"><summary>統計說明</summary><div class="bt-detail-text bt-explain-text"></div></details>`
+ (paidHist ? `<details class="bt-detail"><summary>完整統計明細</summary><div class="bt-detail-text"></div></details>` : '');
{ const hf = historyHeadFoot(a); el.querySelector('.bt-explain-text').textContent = hf.head + '\n' + hf.foot; }
{ const dt = el.querySelector('.bt-detail-text:not(.bt-explain-text)'); if (dt) dt.textContent = renderHistoryText(a); }
el.querySelectorAll('.bt-chip').forEach(btn => btn.addEventListener('click', () => {
  a._selHorizon = +btn.dataset.h;
  renderHistory(a);
  if (klState.a === a) drawKline(); // K 線標記上色跟著 selH 走
}));
const tg = el.querySelector('#btMetricToggle');
if (tg) tg.addEventListener('click', () => { a._btMetric = metric === 'med' ? 'avg' : 'med'; renderHistory(a); });
}
// 本次歷史統計的條件上下文（預設門檻＋週期＋天數組＋簽名）；runHistory 與 K 線回顧共用
function histCtx(a) {
const o = scanOpts();
const condName = currentCondName();
const period = (a.strat && a.strat.period) || a.period || '短線';
const horizons = HISTORY_HORIZONS[period] || [5, 10, 20];
// 記下本次計算用的條件；門檻或週期變了就重算，避免拿舊條件的結果誤讀
const sig = [condName, o.minTech, o.minEntry, o.minAvgAmountM, period, o.periodMode].join('|');
return { o, condName, period, horizons, sig };
}
// 以 ctx 條件計算 a 的歷史統計（呼叫端先 ensureFullHistory）；成功回 true
function calcHistory(a, ctx) {
try {
a._history = TWCore.historyStats(state.selectedStock, { minTech: ctx.o.minTech, minEntry: ctx.o.minEntry, minAvgAmountM: ctx.o.minAvgAmountM, horizons: ctx.horizons, periodMode: ctx.o.periodMode });
a._historyCond = { name: ctx.condName, tech: ctx.o.minTech, entry: ctx.o.minEntry, period: ctx.period };
a._historyHorizons = ctx.horizons; a._historySig = ctx.sig;
a._selHorizon = ctx.horizons[ctx.horizons.length - 1]; // 換預設重算 → 比較天數重設為最長
return true;
} catch (e) { log('歷史統計失敗：' + e.message); return false; }
}
// 營收模式的歷史按鈕：產出營收事件訊號的整體歷史績效（即時計算、口徑不變），
// 下方接著呈現目前選取股的營收事件紀錄；不混入預設條件的個股回測。
async function runRevHistory() {
if (state.busy) return noteBusy();
setBusy(true);
$('historyResult').textContent = '計算中…';
setProgress(40, '計算營收事件歷史統計…');
await new Promise(r => setTimeout(r, 30));
try {
  renderRevStats($('historyResult'));
  state.revHistShown = true;
  if (state.selected) await renderRevHist(state.selected);
  setProgress(100, '歷史統計完成');
  log('營收事件歷史統計完成（近一年站內資料，事件後 20 日報酬，皆扣 0.5% 成本）');
} finally { setBusy(false); }
}
async function runHistory() {
if (revActive()) return runRevHistory(); // 營收模式改走營收事件訊號的歷史績效
if (!state.selected ||!state.selectedStock) { alert('請先選取股票'); return;}
if (state.busy) return noteBusy();
const a = state.selected;
const ctx = histCtx(a);
if (a._history && a._historySig === ctx.sig) { renderHistory(a); return;}
setBusy(true); setProgress(15, '載入完整 10 年歷史…');
$('historyResult').textContent = '計算中…（會翻最長 10 年歷史，稍等一下）';
state.selectedStock = await ensureFullHistory(state.selectedStock);
setProgress(40, '計算中…（會翻最長 10 年歷史，稍等一下）');
await new Promise(r => setTimeout(r, 30));
if (calcHistory(a, ctx)) { renderHistory(a); renderRevHist(a); setProgress(100, '歷史統計完成'); log(`歷史訊號統計完成 ${a.code}（${state.selectedStock.bars.close.length} 筆日線，條件：${ctx.condName} 技術≥${ctx.o.minTech} 價格位置≥${ctx.o.minEntry}，週期 ${ctx.period}）`);}
setBusy(false);
}

// ---------- K 線回顧（完整歷史 K 線＋每波價格位置標記） ----------
// 標記取自與回測總覽同一份 historyStats 的 entries（每波一筆代表紀錄）；上色天數與
// 回測總覽比較卡共用 a._selHorizon。只在分頁打開時計算與繪製。
const klState = { a: null, stock: null, unit: 'D', range: window.innerWidth <= 900 ? 6 : 12, start: 0, count: 0, total: 0, agg: null, byBar: new Map(), markers: [], slotW: 0, plotL: 0 };
let klRaf = 0;
function klSelH(a) { const hs = a._historyHorizons || [5, 10, 20]; return hs.includes(a._selHorizon) ? a._selHorizon : hs[hs.length - 1]; }
async function openKline() {
const info = $('klineInfo');
if (!state.selected || !state.selectedStock) { info.textContent = '請先選取股票。'; return; }
const a = state.selected;
const ctx = histCtx(a);
state.selectedStock = await ensureFullHistory(state.selectedStock);
if (!a._history || a._historySig !== ctx.sig) {
  info.textContent = '計算中…（會翻最長 10 年歷史，稍等一下）';
  await new Promise(r => setTimeout(r, 30));
  if (!calcHistory(a, ctx)) { info.textContent = '歷史統計計算失敗，請看更新紀錄。'; return; }
  log(`K 線回顧：已計算 ${a.code} 歷史訊號（條件：${ctx.condName}，週期 ${ctx.period}）`);
}
klState.a = a; klState.stock = state.selectedStock;
if (window.innerWidth <= 900 && !klState.rangeTouched) klState.range = 6; // 手機預設 6 個月，蠟燭不擠
$('klineNote').style.display = a._history.days ? 'none' : 'block';
buildKlineAgg(); klSyncChips(); drawKline();
info.textContent = '點圖上的標記看那一波的條件明細；點其他位置看那根 K 線的開高低收。';
}
function buildKlineAgg() {
const b = klState.stock.bars, n = b.close.length;
let agg;
if (klState.unit === 'D') {
  const idx = b.close.map((_, i) => i);
  agg = { dates: b.dates, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, startDates: b.dates, endDates: b.dates, fromIdx: idx, toIdx: idx };
} else agg = TWCore.aggregateBars(b, klState.unit === 'W' ? 'week' : 'month');
klState.agg = agg; klState.total = agg.close.length;
// 日線索引 → 合成根索引（entries 的代表價格位置日對位）
const map = new Int32Array(n);
for (let g = 0; g < agg.close.length; g++) for (let i = agg.fromIdx[g]; i <= agg.toIdx[g]; i++) map[i] = g;
klState.byBar = new Map();
for (const e of (klState.a._history.entries || [])) {
  const g = map[e.idx]; if (g === undefined) continue;
  if (!klState.byBar.has(g)) klState.byBar.set(g, []);
  klState.byBar.get(g).push(e);
}
// 可視根數：範圍（月）換算截止日，視窗結尾對齊最後一根
let count = klState.total;
if (klState.range > 0 && klState.total) {
  const endD = new Date(agg.endDates[klState.total - 1] + 'T00:00:00Z');
  endD.setUTCMonth(endD.getUTCMonth() - klState.range);
  const cut = endD.toISOString().slice(0, 10);
  let lo = 0; while (lo < klState.total && agg.endDates[lo] < cut) lo++;
  count = klState.total - lo;
}
klState.count = count; klState.start = klState.total - count;
}
function drawKline() {
const cv = $('klineChart'); if (!cv || !klState.agg || !klState.total) return;
const agg = klState.agg, total = klState.total, count = Math.min(klState.count, total);
if (!count) return;
const start = Math.max(0, Math.min(klState.start, total - count));
klState.start = start;
const dpr = window.devicePixelRatio || 1;
const W = cv.clientWidth || 320, H = 330;
cv.width = W * dpr; cv.height = H * dpr; cv.style.height = H + 'px';
const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
ctx.fillStyle = '#10223b'; ctx.fillRect(0, 0, W, H);
const plotL = 4, plotR = W - 46, plotW = plotR - plotL;
const priceTop = 20, priceBot = H - 62, volTop = H - 52, volBot = H - 18;
let lo = Infinity, hi = -Infinity, vmax = 0;
for (let g = start; g < start + count; g++) { if (agg.low[g] < lo) lo = agg.low[g]; if (agg.high[g] > hi) hi = agg.high[g]; if (agg.volume[g] > vmax) vmax = agg.volume[g]; }
const pad = (hi - lo) * 0.07 || 1; lo -= pad; hi += pad;
const Y = v => priceTop + (priceBot - priceTop) * (1 - (v - lo) / (hi - lo));
const slotW = plotW / count; klState.slotW = slotW; klState.plotL = plotL;
const X = g => plotL + slotW * (g - start + 0.5);
ctx.font = '11px sans-serif';
for (let gi = 0; gi < 5; gi++) { const v = lo + (hi - lo) * gi / 4, y = Y(v); ctx.strokeStyle = '#24497c'; ctx.beginPath(); ctx.moveTo(plotL, y); ctx.lineTo(plotR, y); ctx.stroke(); ctx.fillStyle = '#9db8d8'; ctx.fillText(v.toFixed(1), plotR + 5, y + 4); }
ctx.fillStyle = '#9db8d8';
const xCount = W <= 520 ? 3 : 4;
for (let gi = 0; gi < xCount; gi++) { const g = start + Math.round((count - 1) * gi / (xCount - 1)); const label = klState.unit === 'M' ? agg.endDates[g].slice(0, 7) : W <= 520 ? agg.endDates[g].slice(5) : agg.endDates[g]; const tw = ctx.measureText(label).width; ctx.fillText(label, Math.max(plotL, Math.min(X(g) - tw / 2, plotR - tw)), H - 4); }
const bodyW = Math.max(1, Math.min(9, slotW * 0.62));
for (let g = start; g < start + count; g++) {
  const up = agg.close[g] >= agg.open[g];
  ctx.fillStyle = up ? 'rgba(255,82,82,0.55)' : 'rgba(53,199,89,0.55)'; // 台股慣例：紅漲綠跌
  const vh = vmax ? agg.volume[g] / vmax * (volBot - volTop) : 0;
  ctx.fillRect(X(g) - bodyW / 2, volBot - vh, bodyW, vh);
}
for (let g = start; g < start + count; g++) {
  const up = agg.close[g] >= agg.open[g], col = up ? '#ff5252' : '#35c759', x = X(g);
  ctx.strokeStyle = col; ctx.fillStyle = col;
  ctx.beginPath(); ctx.moveTo(x, Y(agg.high[g])); ctx.lineTo(x, Y(agg.low[g])); ctx.stroke();
  const y1 = Y(Math.max(agg.open[g], agg.close[g])), y2 = Y(Math.min(agg.open[g], agg.close[g]));
  ctx.fillRect(x - bodyW / 2, y1, bodyW, Math.max(1, y2 - y1));
}
// 標記：實心＝已計入（顏色依 selH 該筆報酬），空心灰＝整波未計入
klState.markers = [];
const selH = klSelH(klState.a);
const klLegendH = $('klineLegendH'); if (klLegendH) klLegendH.textContent = selH; // 圖例天數跟著比較天數走
for (let g = start; g < start + count; g++) {
  const list = klState.byBar.get(g); if (!list) continue;
  list.forEach((e, k) => {
    const x = X(g), y = Math.max(12, Y(agg.high[g]) - 10 - k * 13);
    if (!e.filled) { ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fillStyle = '#10223b'; ctx.fill(); ctx.strokeStyle = '#9db8d8'; ctx.lineWidth = 1.6; ctx.stroke(); ctx.lineWidth = 1; }
    else { // 形狀為主：▲ 報酬為正、▼ 報酬為負；顏色輔助
      const r = e.rets[selH];
      ctx.fillStyle = r == null || r === 0 ? '#7d94b5' : r > 0 ? '#ff5252' : '#35c759'; // ▲紅＝報酬為正、▼綠＝報酬為負
      ctx.beginPath();
      if (r != null && r < 0) { ctx.moveTo(x - 6, y - 5); ctx.lineTo(x + 6, y - 5); ctx.lineTo(x, y + 6); }
      else { ctx.moveTo(x - 6, y + 5); ctx.lineTo(x + 6, y + 5); ctx.lineTo(x, y - 6); }
      ctx.closePath(); ctx.fill();
    }
    klState.markers.push({ x, y, e });
  });
}
}
function klineTap(x, y) {
const info = $('klineInfo'), a = klState.a; if (!a) return;
let best = null, bd = 24; // 標記命中範圍放大：點在標記約 24px 內就吸附最近標記（手指點小圓點本來就不準）
for (const m of klState.markers) { const d = Math.hypot(m.x - x, m.y - y); if (d < bd) { bd = d; best = m; } }
const selH = klSelH(a);
if (best) {
  const e = best.e;
  const split = `價格位置日 ${e.days} 天（訊號日持有 ${e.direct}・回到區間內計入 ${e.waitFilled}・未計入 ${e.unfilled}）`;
  if (e.filled) { const r = e.rets[selH]; info.textContent = `第 ${e.wave} 波｜${split}\n${e.date} ${e.group === 'direct' ? '訊號日持有' : '回到區間內計入'}｜持有起點 ${fmt(e.price)}｜持有 ${selH} 天 ${r == null ? '—（資料不足）' : fmtSign(r) + '%'}`; }
  else info.textContent = `第 ${e.wave} 波｜${split}\n${e.sigDate} 價格略高於試算區間的訊號，其後 5 個交易日內收盤未回到試算區間內（未計入）`;
  return;
}
const agg = klState.agg;
let g = klState.start + Math.floor((x - klState.plotL) / klState.slotW);
g = Math.max(klState.start, Math.min(klState.start + klState.count - 1, g));
const when = klState.unit === 'D' ? agg.dates[g] : `${agg.startDates[g]} ～ ${agg.endDates[g]}`;
info.textContent = `${when}｜開 ${fmt(agg.open[g])} 高 ${fmt(agg.high[g])} 低 ${fmt(agg.low[g])} 收 ${fmt(agg.close[g])}`;
}
function klSyncChips() {
document.querySelectorAll('#klineRange button').forEach(b => b.classList.toggle('active', +b.dataset.range === klState.range));
document.querySelectorAll('#klineUnit button').forEach(b => b.classList.toggle('active', b.dataset.unit === klState.unit));
}

// ---------- Excel 匯出 (#251-262) ----------
function exportExcel() {
if (!isPaid()) { openPaywall('Excel 匯出為付費版功能。'); return; }
const date = (refreshStatus() || new Date().toISOString().slice(0, 10));
const fname = `twstock-${String(date).replace(/-/g, '')}.xlsx`; // 固定英文檔名＋日期：手機下載才認得出、開得了（舊版下載成無名檔案）
const rec = state.results.candidates, watch = state.results.watch;
if (!rec.length &&!watch.length) { alert('目前沒有可匯出的符合條件或觀察名單'); return;}
if (!window.XLSX) { // CDN 未載入時退回 CSV（Excel 可開啟）
const rows = [['代號', '名稱', '市場', '日期', '收盤', '技術分', '條件符合度', '狀態', '週期', '價格位置類型', '試算區間（範例）', '試算下限', '試算上緣1', '試算上緣2', '試算比例', '原因'],
...rec.map(a => [a.code, a.name, a.market, a.date, a.close, a.techScore, a.entryScore, a.status, a.period, a.type, `${a.strat.entryLow}~${a.strat.entryHigh}`, a.strat.stop, a.strat.target1, a.strat.target2, a.strat.rr, a.reason])];
const csv = '\uFEFF' + rows.map(r => r.map(x => `"${String(x?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
download(new Blob([csv], { type: 'text/csv'}), fname.replace('.xlsx', '.csv'));
log('Excel 套件未載入，已改匯出 CSV'); setProgress(100, '已匯出 CSV（Excel 套件未載入，改存 CSV）'); return;
}
const wb = XLSX.utils.book_new();
const head = ['代號', '名稱', '市場', '最新日期', '收盤', '當日漲跌', '漲跌幅%', '技術分', '條件符合度', '與試算區間差距%', '狀態', '週期', '價格位置類型', '試算下緣', '試算上緣', '試算下限', '試算上緣1', '試算上緣2', '試算比例', '條件明細', '原因'];
const toRow = a => [a.code, a.name, a.market, a.date, a.close, a.change, +a.changePct.toFixed(2), a.techScore, a.entryScore, +a.strat.distPct.toFixed(2), a.status, a.period, a.type, a.strat.entryLow, a.strat.entryHigh, a.strat.stop, a.strat.target1, a.strat.target2, +a.strat.rr.toFixed(2), a.strat.trigger, a.reason];
const sheet = (name, rows) => { const ws = XLSX.utils.aoa_to_sheet(rows); ws['!cols'] = rows[0].map(() => ({ wch: 14})); XLSX.utils.book_append_sheet(wb, ws, name);};
sheet('選股排行', [head,...rec.map(toRow)]);
if (watch.length) sheet('接近條件', [head,...watch.map(toRow)]);
const all = [...rec,...watch];
sheet('指標明細', [['代號', '名稱', 'MA5', 'MA20', 'MA60', 'RSI', 'MACD', '訊號線', 'K', 'D', '量比', 'ADX', 'MFI', 'ATR', '成立訊號', '未成立訊號'],
...all.map(a => [a.code, a.name,...[a.ind.ma5, a.ind.ma20, a.ind.ma60, a.ind.rsi14, a.ind.macd, a.ind.macdSignal, a.ind.k, a.ind.d].map(s => s? +s.at(-1).toFixed(2): ''), +(a.volRatio || 0).toFixed(2), +a.ind.adx.at(-1).toFixed(2), +a.ind.mfi14.at(-1).toFixed(2), +a.ind.atr14.at(-1).toFixed(2), a.hit.map(h => h.name).join('、'), a.miss.map(h => h.name).join('、')])]);
const newsRows = [['代號', '名稱', '日期', '新聞標題', '媒體來源', '連結']];
for (const a of all) for (const n of (state.newsByCode[a.code] || [])) newsRows.push([a.code, a.name, n.date, n.title, n.source, n.link]);
sheet('新聞索引', newsRows);
sheet('公開資訊摘要', [['代號', '名稱', '技術條件摘要', '價格位置說明', '試算區間說明', '新聞趨勢', '風險', '週期理由', '資料限制'],
...all.map(a => { const r = state.aiByCode[a.code] || {}; return [a.code, a.name, r.techConclusion || '', r.entryAnalysis || '', r.exitAnalysis || '', r.newsTheme || '', r.risks || '', r.periodView || '', r.dataLimits || ''];})]);
sheet('使用說明', [['項目', '內容'], ['產生時間', new Date().toLocaleString('zh-TW')], ['行情日期', date], ['資料模式', state.mode === 'demo'? '離線示範（虛構）': '正式／匯入'], ['符合條件檔數', rec.length], ['資料來源', 'TWSE／TPEx 公開行情、CSV 匯入或示範資料'], ['使用限制', '盤後研究用途，非即時行情，不保證預測，不提供自動下單']]);
XLSX.writeFile(wb, fname);
log('已匯出 Excel：' + fname);
setProgress(100, `已匯出 Excel：${fname}`);
}
function download(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);}

// ---------- 完整性統計 (#45-48) ----------
function showIntegrity() {
  try {
    const stocks = stocksNow();
    if (!stocks.length) { setProgress(0, '目前沒有資料可檢查，請先載入資料或示範資料'); return; }
    const by = {};
    for (const s of stocks) { const m = s.market; by[m] = by[m] || { count: 0, rows: 0, min: '9999', max: '' }; by[m].count++; by[m].rows += s.bars.close.length; const f = s.bars.dates[0], l = s.bars.dates[s.bars.dates.length - 1]; if (f < by[m].min) by[m].min = f; if (l > by[m].max) by[m].max = l; }
    let bad = 0;
    for (const s of stocks) { const b = s.bars; for (let i = 0; i < b.close.length; i++) { if (!(b.high[i] >= b.low[i] && b.close[i] > 0 && b.volume[i] >= 0)) bad++; } }
    const etf = stocks.filter(s => TWCore.isETF(s.code)).length;
    $('integrityBody').innerHTML = `目前模式：${state.mode === 'demo' ? '示範' : '正式／匯入'}<br>` +
      Object.entries(by).map(([m, v]) => `${m}：${v.count} 檔、${v.rows.toLocaleString()} 筆日線、${v.min} ～ ${v.max}`).join('<br>') +
      `<br>ETF 粗估數量（代號 00 開頭）：${etf}<br>異常 OHLCV 筆數：${bad}<br>先前下載失敗市場日期數：${state.failedDates.length}`;
    $('integrityDialog').showModal();
    log('已開啟完整性統計');
  } catch (e) { setProgress(0, '完整性檢查失敗：' + e.message); log('完整性檢查失敗：' + e.message); }
}

// ---------- 底部四分頁（≤900px）：名單／個股／試算／設定 ----------
// 只切 body[data-mtab] 與 CSS 顯示，不重建 DOM：選取股、試算輸入、篩選條件全保留。
// 舊分頁名 query 對應到個股頁（查詢列在個股頁上方），risk 對應試算頁。
function setMobileTab(tab) {
  if (tab === 'query') tab = 'detail';
  if (!['list', 'detail', 'risk', 'settings'].includes(tab)) tab = 'list';
  document.body.dataset.mtab = tab;
  document.querySelectorAll('#tabBar button').forEach(b => {
    const on = b.dataset.anchor === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  // 分頁由隱藏轉可見後重繪圖表（隱藏時 canvas 寬度為 0）
  if (tab === 'detail' && state.selected) {
    requestAnimationFrame(() => {
      drawChart(state.selected);
      if ($('tabKline').classList.contains('active') && klState.a) drawKline();
    });
  }
  if (window.innerWidth <= 900) window.scrollTo(0, 0);
}
// ---------- 條件抽屜「調整條件」 ----------
// 抽屜與設定頁共用同一份條件區塊 DOM（搬移節點，狀態與事件不重建）；
// 改條件只填入欄位並標示尚未執行，不自動掃描。
let drawerOpen = false;
function openDrawer() {
  const block = $('condBlock'), body = $('drawerBody');
  if (!block || !body) return;
  block.open = true;
  body.appendChild(block);
  $('condDrawer').classList.remove('hidden');
  drawerOpen = true;
}
function closeDrawer() {
  const block = $('condBlock'), panel = $('settingsPanel');
  if (block && panel && block.parentElement !== panel) panel.insertBefore(block, panel.firstChild);
  $('condDrawer').classList.add('hidden');
  drawerOpen = false;
}
// ---------- 分頁切換 ----------
// 主要分頁三鈕（策略／歷史表現／K線回顧）＋「更多」收納其餘分頁；更多內的分頁被選中時
// 「更多」鈕本身呈現使用中狀態，讓使用者知道目前分頁在哪一組。
const MORE_TABS = ['tabTech', 'tabNews', 'tabAI']; // 更新紀錄已移入進階工具（D5）
function switchTab(id) {
document.querySelectorAll('.tab-page').forEach(p => p.classList.toggle('active', p.id === id));
document.querySelectorAll('button[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === id));
const mt = $('btnMoreTabs'); if (mt) mt.classList.toggle('active', MORE_TABS.includes(id));
if (id === 'tabStrategy' && state.selected) drawChart(state.selected);
if (id === 'tabKline') openKline();
if (id === 'tabHistory') maybeRenderRevHist(); // 個股事件紀錄：預設模式照舊自動呈現；營收模式僅在已按鈕產出後呈現（不自動渲染整體統計）
if (id === 'tabNews' && state.selected) renderNews(state.selected.code);
if (id === 'tabAI') { if (state.selected && state.aiByCode[state.selected.code]) renderAI(state.selected.code); else showAIGuidance(); }
}

// ---------- 事件綁定與init ----------
function init() {
scrollTopNow(); // 首次進入回到頂部
const savedSettings = loadSettings();
// 一次性遷移：新預設改範例條件組 C（門檻低），舊存檔的 B 門檻不蓋掉新預設；遷移後使用者自選照常保存
if (!localStorage.getItem('twstock_preset_default_c_v1')) {
  $('inpMinTech').value = 50; $('inpMinEntry').value = 30; $('inpMinHits').value = 7;
  localStorage.setItem('twstock_preset_default_c_v1', '1');
  saveSettings();
} else if (!('inpMinHits' in savedSettings)) {
  // 舊存檔沒有成立項數：依既有雙門檻對應錨點推導（50/30→7、65/45→9、75/60→11、0/0→0），
  // 對不上錨點的自訂門檻用最接近的對照表項數，不擅自改使用者的雙門檻。
  const t = +$('inpMinTech').value || 0, e = +$('inpMinEntry').value || 0;
  let best = 7, bestD = Infinity;
  for (const h in HITS_MAP) { const d = Math.abs(HITS_MAP[h][0] - t) + Math.abs(HITS_MAP[h][1] - e); if (d < bestD) { bestD = d; best = +h; } }
  $('inpMinHits').value = best;
  saveSettings();
}
SETTING_IDS.forEach(id => $(id).addEventListener('change', saveSettings));
$('inpTopN').addEventListener('change', () => { if (revView()) renderList(); }); // 顯示檔數：預設模式於下次掃描套用（原行為）；營收檢視即時重繪套用渲染層上限
document.querySelectorAll('.preset').forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));
['inpMinTech', 'inpMinEntry'].forEach(id => $(id).addEventListener('change', () => { markPreset(); setPendingExec(true); }));
// 成立項數滑桿：填入對照表雙門檻＋標示尚未執行，絕不自動掃描
$('inpMinHits').addEventListener('input', () => {
  const h = minHitsNow();
  $('inpMinTech').value = HITS_MAP[h][0]; $('inpMinEntry').value = HITS_MAP[h][1];
  syncHitsUI(); markPreset(); setPendingExec(true); setProgress(0, '');
});
$('inpMinHits').addEventListener('change', saveSettings);
// 成交額級距（不限／1億／5億／20億；單位換算：1 億 = 100 百萬元，與 core avgAmount20M 同單位）
$('selAmountTier').addEventListener('change', () => {
  const v = $('selAmountTier').value;
  if (v !== 'custom') { $('inpMinAmount').value = v; saveSettings(); setPendingExec(true); setProgress(0, ''); }
});
$('inpMinAmount').addEventListener('change', () => { syncAmountTierUI(); setPendingExec(true); });
$('chkEtf').addEventListener('change', () => { setPendingExec(true); setProgress(0, ''); });
// 白話排序 chips：即時重排目前名單（不重掃）；下次執行篩選依同一模式排序
document.querySelectorAll('#sortChips button').forEach(b => b.addEventListener('click', () => {
  $('selSort').value = b.dataset.sortplain;
  saveSettings(); syncSortChips(); renderList();
}));
$('selSort').addEventListener('change', () => { syncSortChips(); renderList(); });
// 條件抽屜
$('btnOpenDrawer').addEventListener('click', openDrawer);
$('btnDrawerClose').addEventListener('click', closeDrawer);
$('condDrawer').addEventListener('click', e => { if (e.target === $('condDrawer')) closeDrawer(); });
$('btnScanDrawer').addEventListener('click', () => { closeDrawer(); if (window.innerWidth <= 900) setMobileTab('list'); onScanButton(); });
markPreset();
document.querySelectorAll('[data-days]').forEach(b => b.addEventListener('click', () => { $('inpDays').value = b.dataset.days; saveSettings();}));
$('btnIntegrity').addEventListener('click', showIntegrity);
$('btnDemo').addEventListener('click', () => { cancelBackendLoad(); state.mode = 'demo'; state.dataError = false; if (!state.demoStocks.length) state.demoStocks = TWDemo.generateDemoStocks(); const fb = $('loadFallback'); if (fb) fb.classList.add('hidden'); resetToPending('尚未執行：示範資料已載入，條件已填入，按「執行篩選」產生名單。'); syncRevOption(); setProgress(0, '示範資料已載入，條件已填入，按「執行篩選」產生名單'); log('已載入離線示範資料（虛構），尚未執行篩選'); });
$('btnReal').addEventListener('click', async () => {
// 切回正式：重新下載後端資料；只填入條件回到待執行，不自動執行篩選
state.mode = 'real'; refreshStatus(); log('已切回正式資料模式，重新下載資料…');
const okLoad = await loadBackendData(false);
if (!okLoad && state.realStocks.length) resetToPending('尚未執行：正式資料已就緒，條件已填入，按「執行篩選」產生名單。');
});
$('fileCsv').addEventListener('change', async e => {
const f = e.target.files[0]; if (!f) return;
try {
const stocks = parseCSV(await f.text());
cancelBackendLoad(); // 匯入 CSV 後背景正式下載不再覆寫
const map = new Map(state.realStocks.map(s => [s.code, s]));
for (const s of stocks) map.set(s.code, s);
state.realStocks = [...map.values()]; state.mode = 'real';
await persistReal(); state.dataError = false;
resetToPending('尚未執行：CSV 資料已匯入，條件已填入，按「執行篩選」產生名單。');
log(`CSV 匯入完成：${stocks.length} 檔，尚未執行篩選`); setProgress(100, `CSV 匯入完成：${stocks.length} 檔，條件已填入，按「執行篩選」產生名單`);
} catch (err) { alert('CSV 匯入失敗：' + err.message); log('CSV 匯入失敗：' + err.message);}
e.target.value = '';
});
$('btnScan').addEventListener('click', onScanButton);
$('btnScanCompact').addEventListener('click', onScanButton);
{ // B3：一開始捲動就收合黏性列（手機操作列精簡、桌面表頭精簡），高度 ≤60px
const barEl = document.querySelector('.action-bar'), topEl = document.querySelector('.topbar');
const onScroll = () => { const sc = window.scrollY > 8; barEl.classList.toggle('compact', sc); if (topEl) topEl.classList.toggle('compact', sc); document.body.classList.toggle('scrolled', sc); };
window.addEventListener('scroll', onScroll, { passive: true }); onScroll();
}
$('btnStop').addEventListener('click', () => { state.stopFlag = true;});
$('btnStopCompact').addEventListener('click', () => { state.stopFlag = true;});
function openExplain() {
$('explainBody').innerHTML = '<table><tr><th>項目</th><th>加分</th><th>成立條件</th></tr>' +
[['MA多頭排列', 10, 'MA5＞MA20＞MA60'], ['均線黃金交叉', 8, 'MA5 上穿 MA20'], ['MACD翻多', 10, 'MACD 上穿訊號線'], ['RSI偏多', 8, 'RSI14 介於 50～75'], ['KD黃金交叉', 6, 'K 上穿 D'], ['布林偏多', 6, '收盤＞MA20 且 ≤ 布林上緣 102%'], ['成交量放大', 10, '量比 ≥ 1.5'], ['OBV偏多', 6, 'OBV 高於前20日最高'], ['ADX趨勢強度', 6, 'ADX ≥ 25 且 +DI＞-DI'], ['高於前20日高點', 10, '收盤高於前20日最高價'], ['Supertrend翻多', 8, 'Supertrend 多頭狀態'], ['一目均衡表偏多', 6, '收盤高於雲層且轉換線＞基準線'], ['MFI偏多', 6, 'MFI14 ≥ 50']]
.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td><td>${r[2]}</td></tr>`).join('') + '</table>';
$('explainDialog').showModal();
}
$('btnExplain').addEventListener('click', openExplain);
document.addEventListener('click', e => { if (e.target && e.target.closest && e.target.closest('[data-explain]')) openExplain(); });
$('selList').addEventListener('change', async () => {
  if (revView()) await enterRevMode($('selList').value); // 與營收鈕同一條路徑：同步先原子切換 UI，再以進度回饋重建名單（符合條件／觀察皆然）
  else { state.revHistShown = false; renderList(); syncModeUI(); } // 檢視切換即模式切換：按鈕 active／說明／摘要一併收斂
});
$('selRevSortAdd').addEventListener('change', () => {
  const v = $('selRevSortAdd').value;
  if (v) setRevSortKeys([...revSortKeys(), v]); // 追加至尾端＝次要排序鍵（Excel 的 Then by）
});
$('btnRevSortClear').addEventListener('click', () => setRevSortKeys([]));
$('revSortChips').addEventListener('click', e => {
  const btn = e.target && e.target.closest ? e.target.closest('[data-revkey]') : null;
  if (btn) setRevSortKeys(revSortKeys().filter(k => k !== btn.getAttribute('data-revkey'))); // 移除後序號由 syncRevSortUI 依新鍵列重編
});
$('inpFilter').addEventListener('input', renderList);
$('chkNear').addEventListener('change', renderList);
ensureRevButton(); syncRevButton(); initLicenseUI();
// 表頭排序（數值欄位以數值排序 #151-152）
document.querySelectorAll('#resultTable thead th').forEach((th, ci) => th.addEventListener('click', () => sortByColumn(ci)));
$('btnQuery').addEventListener('click', queryStock);
$('inpQuery').addEventListener('keydown', e => { if (e.key === 'Enter') queryStock();});
$('btnNews').addEventListener('click', () => { if (state.selected) renderNews(state.selected.code);});
$('btnTestGemini').addEventListener('click', testGemini);
$('btnAI').addEventListener('click', () => runAI(false));
showAIGuidance(); syncAIButtons();
$('inpApiKey').addEventListener('input', syncAIButtons);
$('btnAIBatch').addEventListener('click', () => runAI(true));
$('btnHistory').addEventListener('click', runHistory);
document.querySelectorAll('#klineRange button').forEach(b => b.addEventListener('click', () => { klState.range = +b.dataset.range; klState.rangeTouched = true; klSyncChips(); if (klState.a) { buildKlineAgg(); drawKline(); } }));
document.querySelectorAll('#klineUnit button').forEach(b => b.addEventListener('click', () => { klState.unit = b.dataset.unit; klSyncChips(); if (klState.a) { buildKlineAgg(); drawKline(); } }));
{ const cv = $('klineChart');
let drag = null;
cv.addEventListener('pointerdown', ev => { drag = { x0: ev.clientX, start0: klState.start, moved: false }; });
cv.addEventListener('pointermove', ev => {
  if (!drag) return;
  const dx = ev.clientX - drag.x0;
  if (Math.abs(dx) > 4) drag.moved = true;
  if (drag.moved && klState.slotW > 0 && klState.count < klState.total) {
    const ns = Math.max(0, Math.min(klState.total - klState.count, drag.start0 - Math.round(dx / klState.slotW)));
    if (ns !== klState.start) { klState.start = ns; if (!klRaf) klRaf = requestAnimationFrame(() => { klRaf = 0; drawKline(); }); }
  }
});
cv.addEventListener('pointerup', ev => { if (!drag) return; const wasDrag = drag.moved; drag = null; if (!wasDrag && klState.a) { const r = cv.getBoundingClientRect(); klineTap(ev.clientX - r.left, ev.clientY - r.top); } });
cv.addEventListener('pointercancel', () => { drag = null; });
}
$('btnExport').addEventListener('click', exportExcel);
{ const rf = $('btnRefetchHist'); if (rf) rf.addEventListener('click', async () => {
  if (!state.selectedStock) { setProgress(0, '請先在名單或個股頁選取一檔股票，再補抓歷史'); return; }
  const code = state.selectedStock.code;
  setProgress(30, `補抓 ${code} 完整歷史中…`);
  const full = await ensureFullHistory(state.selectedStock);
  if (full && full.bars && full.bars.close.length) {
    state.selectedStock = full;
    setProgress(100, `已補抓 ${code} 歷史：共 ${full.bars.close.length} 筆日線`);
    log(`補抓個股歷史完成：${code}，${full.bars.close.length} 筆`);
  } else setProgress(0, `補抓 ${code} 歷史失敗，請稍後再試`);
}); }
document.querySelectorAll('button[data-tab]').forEach(b => b.addEventListener('click', () => {
  switchTab(b.dataset.tab);
  if (b.closest('#moreTabs')) { // 從「更多」選了分頁後收合更多列（目前分頁由「更多」鈕的使用中狀態標示）
    $('moreTabs').classList.add('hidden');
    const mt = $('btnMoreTabs'); mt.setAttribute('aria-expanded', 'false'); mt.textContent = '更多 ▾';
  }
}));
$('btnMoreTabs').addEventListener('click', () => {
  const box = $('moreTabs');
  const open = box.classList.toggle('hidden') === false;
  const mt = $('btnMoreTabs');
  mt.setAttribute('aria-expanded', open ? 'true' : 'false');
  mt.textContent = open ? '更多 ▴' : '更多 ▾';
});
window.addEventListener('resize', () => { if (state.selected) drawChart(state.selected); if ($('tabKline').classList.contains('active') && klState.a) drawKline(); });
$('btnReloadData').addEventListener('click', updateToLatest);
{ const r = $('btnRetryData'); if (r) r.addEventListener('click', async () => { const ok = await loadBackendData(false); if (!ok) setProgress(0, '資料下載失敗，請檢查網路後再試，或先看示範資料'); }); }
{ const d2 = $('btnDemo2'); if (d2) d2.addEventListener('click', () => $('btnDemo').click()); }
{ const f2 = $('fileCsv2'); if (f2) f2.addEventListener('change', e => { const f = $('fileCsv'); if (f && e.target.files[0]) { const dt = new DataTransfer(); dt.items.add(e.target.files[0]); f.files = dt.files; f.dispatchEvent(new Event('change')); } }); }
// 底部四分頁：≤900px 切頁；桌面版捲動到對應區塊
document.querySelectorAll('#tabBar button').forEach(b => b.addEventListener('click', () => {
  const tab = b.dataset.anchor;
  if (window.innerWidth <= 900) { setMobileTab(tab); return; }
  const target = { list: $('listWrap'), detail: $('detailTabs'), risk: $('riskCalc'), settings: $('settingsPanel') }[tab];
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}));
$('btnClearQuery').addEventListener('click', () => { $('inpQuery').value = ''; state.results.custom = []; $('selList').value = revView() ? 'rev' : 'candidates'; renderList(); syncModeUI(); $('inpQuery').focus(); }); // 清除查詢：營收模式回營收事件檢視、預設模式回候選檢視（下拉選項為模式專屬，值須落在目前選項集合內），按鈕／說明／摘要同步收斂
$('inpRevTier').addEventListener('change', async () => {
  // 分層日自訂：夾限 1–19 後存檔（SETTING_IDS 的 change 保存會先跑一次，這裡夾限後再存定版）
  const el = $('inpRevTier');
  let v = parseInt(el.value, 10);
  if (!Number.isFinite(v)) v = 10;
  el.value = Math.max(1, Math.min(19, v));
  saveSettings();
  if (revActive()) {
    // 營收模式：分層界線變了 → 即時重建符合條件／觀察兩份名單並重繪（比照 enterRevMode 的建名單段）
    state.revLoading = true;
    syncModeUI();
    renderList();
    const wasBusy = state.busy;
    if (!wasBusy) setBusy(true);
    try { await runRevBuild(); }
    finally { if (!wasBusy) setBusy(false); }
  } else {
    syncRevButton(); // 預設模式：只存設定並更新營收鈕副標（分層自訂標記），不打斷目前畫面
  }
});
idb.open().then(async () => { const saved = await idb.get('realStocks'); if (Array.isArray(saved) && saved.length) { state.realStocks = saved; log(`已還原先前匯入資料 ${saved.length} 檔`);} refreshStatus(); loadBackendData(false); }).catch(() => { refreshStatus(); loadBackendData(false); });
refreshStatus();
setProgress(5, '資料下載中…');
log('台股條件篩選與研究工具 V2.0（網頁版）啟動，資料下載中。');
}
const SORT_GETTERS = [a => 0, a => a.code, a => a.name, a => a.market, a => a.date, a => a.close, a => a.change, a => a.changePct, a => a.hit.length, a => a.strat.distPct, a => a.status, a => a.period, a => a.type, a => a.strat.entryLow, a => a.strat.stop, a => a.strat.target1, a => a.strat.rr, a => a.reason];
let sortAsc = false;
function sortByColumn(ci) {
const kind = $('selList').value, list = state.results[kind]; if (!list) return;
const get = SORT_GETTERS[ci]; sortAsc =!sortAsc;
list.sort((x, y) => { const vx = get(x), vy = get(y); const c = (typeof vx === 'number' && typeof vy === 'number')? vx - vy: String(vx).localeCompare(String(vy), 'zh-Hant'); return sortAsc? c: -c;});
renderList(); // renderList 依新順序重新編號排行（#152）
}
document.addEventListener('DOMContentLoaded', init);

// 風險試算：依使用者參數計算下限／上緣價位與金額變化，事實陳述、無價格建議。
function markRiskField(id, bad) {
  const el = $(id); if (!el) return;
  el.classList.toggle('field-error', !!bad);
  if (bad) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
}
function calcRisk() {
  const out = $('riskCalcOut'); if (!out) return;
  const entry = parseFloat($('inpRiskEntry').value);
  const qty = parseFloat($('inpRiskQty') ? $('inpRiskQty').value : 1000);
  const down = parseFloat($('inpRiskDown').value), up = parseFloat($('inpRiskUp').value);
  // B6：逐欄驗證，訊息指名欄位、錯誤欄位紅框
  const errs = [];
  const badEntry = !Number.isFinite(entry) || entry <= 0;
  const badQty = !Number.isFinite(qty) || qty <= 0;
  const badDown = !Number.isFinite(down) || down < 0 || down > 100;
  const badUp = !Number.isFinite(up) || up < 0 || up > 1000;
  markRiskField('inpRiskEntry', badEntry); markRiskField('inpRiskQty', badQty);
  markRiskField('inpRiskDown', badDown); markRiskField('inpRiskUp', badUp);
  if (badEntry) errs.push('起點價需大於 0 元');
  if (badQty) errs.push('股數需大於 0');
  if (badDown) errs.push('下限幅度需介於 0–100%');
  if (badUp) errs.push('上緣幅度需介於 0–1000%');
  if (errs.length) { out.innerHTML = `<div class="field-error-msg">${errs.join('；')}。</div>`; return; }
  const lo = entry * (1 - down / 100), hi = entry * (1 + up / 100);
  const baseAmt = entry * qty, loDiff = (lo - entry) * qty, hiDiff = (hi - entry) * qty;
  const money = v => Math.round(Math.abs(v)).toLocaleString('zh-TW');
  const ratio = down > 0 ? (up / down) : null;
  out.innerHTML =
    `<div>依你的參數試算（起點價 ${entry.toFixed(2)} 元 × ${qty.toLocaleString('zh-TW')} 股，金額約 ${money(baseAmt)} 元）：</div>` +
    `<div class="ro-grid">` +
    `<div class="ro"><small>下限價（−${down}%）</small><b>${lo.toFixed(2)}</b><div>金額變化約 <span class="down">▼ −${money(loDiff)} 元</span></div></div>` +
    `<div class="ro"><small>上緣價（+${up}%）</small><b>${hi.toFixed(2)}</b><div>金額變化約 <span class="up">▲ +${money(hiDiff)} 元</span></div></div>` +
    `</div>` +
    (ratio != null ? `<div>上緣幅度約為下限幅度的 ${ratio.toFixed(1)} 倍（${up}% ÷ ${down}%）。</div>` : '') +
    `<div class="hint">未計手續費與證交稅；試算結果不是價格建議。</div>`;
}
function openOnboarding() {
  // D1：同意＋導覽同一 modal；重看時預先勾選、可直接關閉
  const d = $('consentDialog'), chk = $('chkConsent'), btn = $('btnConsent');
  if (chk) chk.checked = true;
  if (btn) { btn.disabled = false; btn.textContent = '我了解，開始使用'; }
  scrollTopNow();
  if (d && d.showModal && !d.open) d.showModal();
}

// ---------- 合規改版新增：我的條件組 / 風險試算 / 同意頁 / 條款 ----------
const MYCOND_KEY = 'twstock_my_conditions';
function myConds() { try { return JSON.parse(localStorage.getItem(MYCOND_KEY) || '{}'); } catch (e) { return {}; } }
function refreshMyCondUI() {
  const sel = $('selMyCond'); if (!sel) return;
  const names = Object.keys(myConds());
  sel.innerHTML = names.length ? names.map(n => `<option value="${n}">${n}</option>`).join('') : '<option value="">（尚無）</option>';
}
function currentCond() {
  return { tech: $('inpMinTech').value, entry: $('inpMinEntry').value, hits: $('inpMinHits').value, amount: $('inpMinAmount').value,
    topN: $('inpTopN').value, etf: $('chkEtf').checked, sort: $('selSort').value, period: $('selPeriod').value,
    revYoy: $('inpRevYoy') ? $('inpRevYoy').value : 20, revWindow: $('inpRevWindow') ? $('inpRevWindow').value : 20,
    revTier: $('inpRevTier').value };
}
function applyCond(c) {
  $('inpMinTech').value = c.tech; $('inpMinEntry').value = c.entry; $('inpMinAmount').value = c.amount;
  if (c.hits != null) $('inpMinHits').value = c.hits;
  $('inpTopN').value = c.topN; $('chkEtf').checked = !!c.etf; $('selSort').value = c.sort; $('selPeriod').value = c.period;
  if ($('inpRevYoy') && c.revYoy != null) $('inpRevYoy').value = c.revYoy;
  if ($('inpRevWindow') && c.revWindow != null) $('inpRevWindow').value = c.revWindow;
  $('inpRevTier').value = c.revTier;
  saveSettings(); syncModeUI();
  setPendingExec(true);
  setProgress(0, '');
}
const TERMS_TEXT = {
  terms: ['服務條款（草稿，待律師審閱）', '本服務為使用者自訂條件的股票篩選與研究工具。名單為使用者設定條件的篩選結果，不構成投資分析意見或推介建議。歷史統計與過去績效不代表未來。使用者應自行判斷投資決策並承擔風險。付費方案之功能、期間與價格以購買頁面標示為準。'],
  privacy: ['隱私政策（草稿，待律師審閱）', '本工具的篩選條件與偏好保存在你的瀏覽器（localStorage/IndexedDB）。Gemini API Key 只儲存在本機瀏覽器，不上傳伺服器。付費帳號與付款資料由金流服務商處理，本站僅保存訂閱狀態所需的最小資料。'],
  refund: ['退款政策（草稿，待律師審閱）', '目前免費，收費方案公布時更新。線上數位內容於付款後立即開通。依通訊交易解除權合理例外情事適用準則，經你同意開通後不適用七日解除權；若因本站技術問題無法使用，請聯繫客服協助處理或退款。'],
};
function showTerms(kind) {
  const t = TERMS_TEXT[kind]; if (!t) return;
  $('termsTitle').textContent = t[0]; $('termsBody').textContent = t[1];
  const d = $('termsDialog'); if (d && d.showModal) d.showModal();
}
document.addEventListener('DOMContentLoaded', () => {
  refreshMyCondUI();
  const save = $('btnCondSave');
  if (save) save.addEventListener('click', () => {
    const name = ($('inpCondName').value || '').trim();
    if (!name) { setProgress(0, '請先輸入條件組名稱'); return; }
    const all = myConds();
    if (!isPaid() && !(name in all) && Object.keys(all).length >= 1) { openPaywall('免費版可儲存 1 組我的條件組；付費版不限組數。'); return; }
    all[name] = currentCond();
    localStorage.setItem(MYCOND_KEY, JSON.stringify(all));
    refreshMyCondUI(); $('selMyCond').value = name;
    setProgress(0, `已儲存『${name}』`); showToast(`已儲存『${name}』`);
  });
  const apply = $('btnCondApply');
  if (apply) apply.addEventListener('click', () => {
    const c = myConds()[$('selMyCond').value];
    if (c) { applyCond(c); showToast(`已填入『${$('selMyCond').value}』，按「執行篩選」產生名單`); }
  });
  const del = $('btnCondDelete');
  if (del) del.addEventListener('click', () => {
    const all = myConds(); delete all[$('selMyCond').value];
    localStorage.setItem(MYCOND_KEY, JSON.stringify(all)); refreshMyCondUI();
  });
  const rc = $('btnRiskCalc');
  if (rc) rc.addEventListener('click', calcRisk);
  ['inpRiskEntry', 'inpRiskQty', 'inpRiskDown', 'inpRiskUp'].forEach(id => { const el = $(id); if (el) el.addEventListener('input', calcRisk); });
  document.querySelectorAll('[data-qty]').forEach(b => b.addEventListener('click', () => { $('inpRiskQty').value = b.dataset.qty; calcRisk(); }));
  document.querySelectorAll('[data-riskpreset]').forEach(b => b.addEventListener('click', () => {
    const [d, u] = b.dataset.riskpreset.split(',');
    $('inpRiskDown').value = d; $('inpRiskUp').value = u; calcRisk();
  }));
  { const rb = $('btnRiskRef'); if (rb) rb.addEventListener('click', () => {
    const a = state.selected, entry = parseFloat($('inpRiskEntry').value);
    const out = $('riskCalcOut');
    if (!a || !Number.isFinite(entry) || entry <= 0) { markRiskField('inpRiskEntry', true); if (out) out.innerHTML = '<div class="field-error-msg">起點價需大於 0 元；請先選取股票並確認起點價，再帶入個股試算區間。</div>'; return; }
    // A2：只填入欄位、不自動計算；幅度依 ATR 推算的範例值（試算下限／試算上緣一換算）
    $('inpRiskDown').value = Math.max(0, (1 - a.strat.stop / entry) * 100).toFixed(1);
    $('inpRiskUp').value = Math.max(0, (a.strat.target1 / entry - 1) * 100).toFixed(1);
    markRiskField('inpRiskDown', false); markRiskField('inpRiskUp', false);
    if (out) out.textContent = '已帶入個股試算區間：下限／上緣幅度為依 ATR 推算的範例值，可修改；按「計算試算價位」才計算。';
  }); }
  for (const [id, kind] of [['btnTerms', 'terms'], ['btnPrivacy', 'privacy'], ['btnRefund', 'refund']]) {
    const b = $(id); if (b) b.addEventListener('click', () => showTerms(kind));
  }
  { const rp = $('btnReplayOnb'); if (rp) rp.addEventListener('click', openOnboarding); }
  // D1：首次造訪只開一個 modal（3 步驟＋免責＋勾選＋單一確認）
  { const d = $('consentDialog'), chk = $('chkConsent'), btn = $('btnConsent');
    if (d && chk && btn) {
      chk.addEventListener('change', () => { btn.disabled = !chk.checked; });
      btn.addEventListener('click', () => {
        localStorage.setItem('twstock_consent_v1', '1');
        localStorage.setItem('twstock_onb_v1', '1');
        if (d.open) d.close();
      });
      if (!localStorage.getItem('twstock_consent_v1') && d.showModal) { scrollTopNow(); d.showModal(); }
    } }
});
