'use strict';
/* =====================================================================
   ملخصاتي — واجهة الطالب + أدوات مشتركة
   (لوحة المدير في admin.js)
   ===================================================================== */

/* =====================================================================
   طبقة العمل بلا إنترنت
   - عند وجود إنترنت: كل شيء يمرّ إلى Supabase كالمعتاد، ثم يُحمَّل محتوى مستوياتك في الخلفية.
   - عند انقطاعه: تُقرأ الدروس والأسئلة من الجهاز وتُصحَّح الاختبارات محلياً، وتُرسَل النتائج لاحقاً.
   - تنتهي الصلاحية بانتهاء الاشتراك أو بعد 30 يوماً بلا اتصال، ويُكشف تراجع ساعة الهاتف.
   ===================================================================== */
const _sb = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);

const OFF = (() => {
  const DB = 'mlk-offline';
  const LOCAL_RPC = ['get_quiz', 'submit_quiz', 'get_exam', 'submit_exam', 'get_contest', 'submit_contest'];
  const REL = { stages: ['stages', 'stage_id'], levels: ['levels', 'level_id'], subjects: ['subjects', 'subject_id'],
    fields: ['fields', 'field_id'], lessons: ['lessons', 'lesson_id'], exams: ['exams', 'exam_id'] };
  const mem = { ident: null, packs: {}, loaded: false, sig: '', T: {}, saveT: 0 };
  let forced = false, syncing = false, stat = '', dbp = null, lastSync = 0, changed = false;
  try { lastSync = Number(localStorage.getItem('mlk_lastsync')) || 0; } catch (e) {}
  // لا تحميل متكرر: يُحمَّل المحتوى مرة واحدة، ثم لا يُفحص إلا عند: انعدام الحزمة، اقتراب انتهاء صلاحيتها (تجديد الاشتراك)،
  // مرور 14 يوماً، أو تغيير رقم content_rev في الإعدادات (حين يضيف المدير محتوى جديداً)
  const due = () => {
    if (!hasPacks()) return true;
    const now = Date.now(), soon = Math.min(...Object.values(mem.packs).map(p => Number(p.valid_until) || 0));
    if (soon - now < 7 * 86400000) return true;
    if (now - lastSync > 14 * 86400000) return true;
    try { const rev = (typeof S !== 'undefined' && S.settings && S.settings.content_rev) || ''; if (rev && localStorage.getItem('mlk_rev') !== String(rev)) return true; } catch (e) {}
    return false;
  };

  /* ---------- تخزين IndexedDB ---------- */
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode), r = fn(t.objectStore('kv'));
      t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  const get = k => tx('readonly', s => s.get(k)).catch(() => undefined);
  const set = (k, v) => tx('readwrite', s => s.put(v, k));
  const del = k => tx('readwrite', s => s.delete(k)).catch(() => {});
  const allKeys = () => tx('readonly', s => s.getAllKeys()).catch(() => []);

  /* ---------- الاتصال ---------- */
  const isOffline = () => forced || !navigator.onLine;
  const isNet = e => !!e && (e.status === 0 || /failed to fetch|networkerror|network request failed|load failed|fetch|timeout|timed out|aborted/i.test(String(e.message || e)));
  async function ping() {
    if (!navigator.onLine) return false;
    const c = new AbortController(), t = setTimeout(() => c.abort(), 4500);
    try { await fetch(CONFIG.SUPABASE_URL + '/auth/v1/health', { mode: 'no-cors', cache: 'no-store', signal: c.signal }); return true; }
    catch (e) { return false; } finally { clearTimeout(t); }
  }
  const race = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

  /* ---------- تحميل الحالة من الجهاز ---------- */
  async function ready() {
    if (mem.loaded) return;
    mem.loaded = true;
    try {
      mem.ident = (await get('ident')) || null;
      for (const k of await allKeys()) if (String(k).startsWith('pack:')) mem.packs[k.slice(5)] = await get(k);
    } catch (e) { console.warn(e); }
  }
  const hasPacks = () => Object.keys(mem.packs).length > 0 && !!mem.ident;
  const localOk = () => hasPacks() && typeof S !== 'undefined' && !!S.user && !S.offlineUser && S.profile?.role !== 'admin' && Object.keys(mem.packs).some(packOk);

  /* ---------- ساعة الجهاز والصلاحية ---------- */
  const clockOk = () => Date.now() >= ((mem.ident && mem.ident.clock_last) || 0) - 5 * 60000;
  function touchClock() {
    if (!mem.ident || !clockOk()) return;
    const n = Date.now();
    if (n > (mem.ident.clock_last || 0) && n - mem.saveT > 30000) { mem.ident.clock_last = n; mem.saveT = n; set('ident', mem.ident).catch(() => {}); }
  }
  const packOk = id => { const p = mem.packs[id]; return !!p && clockOk() && Date.now() < p.valid_until; };
  const levelOk = id => packOk(id);

  /* ---------- جداول محلية مدمجة من الحزم السارية ---------- */
  function build() {
    const alive = Object.keys(mem.packs).filter(packOk);
    const sig = alive.map(id => id + mem.packs[id].version).join('|') + '#' + (mem.ident ? (mem.ident.stamp || 0) + ':' + (mem.ident.outbox || []).length : '');
    if (sig === mem.sig) return mem.T;
    const M = {}, add = (t, rows) => { const m = (M[t] = M[t] || new Map()); (rows || []).forEach(r => m.set(r.id ?? r.key, r)); };
    Object.values(mem.packs).forEach(p => { add('stages', p.body.stages); add('levels', p.body.levels); });
    alive.forEach(id => { const b = mem.packs[id].body;
      ['subjects', 'fields', 'lessons', 'questions', 'exams', 'exam_questions', 'contests', 'contest_questions'].forEach(t => add(t, b[t])); });
    const T = {}; Object.keys(M).forEach(t => { T[t] = [...M[t].values()]; });
    const id = mem.ident;
    if (id) {
      T.subscriptions = id.subs || []; T.profiles = id.profile ? [id.profile] : []; T.payments = id.payments || [];
      T.settings = Object.entries(id.settings || {}).map(([key, value]) => ({ key, value }));
      const ob = (id.outbox || []).map((o, i) => ({ id: 'o' + i, user_id: id.uid, score_pct: o.score_pct, correct: o.correct, total: o.total, created_at: o.at, kind: o.kind, ref: o.ref }));
      T.results = [...(id.results?.results || []), ...ob.filter(o => o.kind === 'lesson').map(o => ({ ...o, lesson_id: o.ref }))];
      T.exam_results = [...(id.results?.exam_results || []), ...ob.filter(o => o.kind === 'exam').map(o => ({ ...o, exam_id: o.ref }))];
      T.contest_results = [...(id.results?.contest_results || []), ...ob.filter(o => o.kind === 'contest').map(o => ({ ...o, contest_id: o.ref }))];
    }
    mem.sig = sig; mem.T = T; return T;
  }

  /* ---------- محرك الاستعلام المحلي ---------- */
  function splitTop(s) {
    const out = []; let d = 0, cur = '';
    for (const ch of s) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && d === 0) { out.push(cur.trim()); cur = ''; } else cur += ch; }
    if (cur.trim()) out.push(cur.trim()); return out;
  }
  function project(row, sel, T) {
    let star = false; const out = {};
    for (const it of splitTop(sel || '*')) {
      if (it === '*') { star = true; continue; }
      const m = it.match(/^(\w+)\(([\s\S]*)\)$/);
      if (m) {
        const [tbl, fk] = REL[m[1]] || [];
        const tr = tbl && row[fk] != null ? (T[tbl] || []).find(x => x.id === row[fk]) : null;
        out[m[1]] = tr ? project(tr, m[2], T) : null;
      } else out[it] = row[it];
    }
    return star ? { ...row, ...out } : out;
  }
  const cmp = (a, b) => a == null ? (b == null ? 0 : 1) : b == null ? -1 : (typeof a === 'number' && typeof b === 'number') ? a - b : String(a).localeCompare(String(b), 'ar');
  function execLocal(table, ops) {
    const T = build(); let rows = (T[table] || []).slice(), sel = '*', single = false, maybe = false, lim = null; const ord = [];
    for (const [k, a] of ops) {
      if (k === 'select') sel = a[0] || '*';
      else if (k === 'eq') rows = rows.filter(r => r[a[0]] == a[1]);
      else if (k === 'neq') rows = rows.filter(r => r[a[0]] != a[1]);
      else if (k === 'in') rows = rows.filter(r => a[1].includes(r[a[0]]));
      else if (k === 'is') rows = rows.filter(r => (r[a[0]] ?? null) === a[1]);
      else if (k === 'order') ord.push([a[0], !(a[1] && a[1].ascending === false)]);
      else if (k === 'limit') lim = a[0];
      else if (k === 'single') single = true;
      else if (k === 'maybeSingle') maybe = true;
      else return { data: null, error: { message: 'غير مدعوم بلا إنترنت' } };
    }
    if (ord.length) rows.sort((x, y) => { for (const [c, asc] of ord) { const r = cmp(x[c], y[c]); if (r) return asc ? r : -r; } return 0; });
    if (lim != null) rows = rows.slice(0, lim);
    const data = rows.map(r => project(r, sel, T));
    if (single) return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { message: 'غير متاح بلا إنترنت أو انتهت صلاحية التحميل — اتصل بالإنترنت مرة واحدة' } };
    if (maybe) return { data: data[0] || null, error: null };
    return { data, error: null };
  }

  /* ---------- التصحيح المحلي ---------- */
  const bySort = (a, b) => (a.sort - b.sort) || String(a.id).localeCompare(String(b.id));
  const r2 = x => Math.round(x * 100) / 100;
  const noAcc = { data: null, error: { message: 'no access — اتصل بالإنترنت لتجديد الصلاحية' } };
  async function queue(item) {
    if (!mem.ident) return;
    (mem.ident.outbox = mem.ident.outbox || []).push({ ...item, at: new Date().toISOString() });
    mem.ident.stamp = (mem.ident.stamp || 0) + 1;
    await set('ident', mem.ident).catch(() => {});
  }
  async function rpcLocal(name, a) {
    const T = build();
    if (name === 'get_quiz' || name === 'get_exam') {
      const quiz = name === 'get_quiz', own = (quiz ? T.lessons : T.exams) || [], id = quiz ? a.p_lesson : a.p_exam;
      if (!own.some(x => x.id === id)) return noAcc;
      const qs = (quiz ? T.questions : T.exam_questions || []).filter(x => (quiz ? x.lesson_id : x.exam_id) === id).sort(bySort);
      return { data: qs.map(({ id, question, options }) => ({ id, question, options })), error: null };
    }
    if (name === 'submit_quiz' || name === 'submit_exam') {
      const quiz = name === 'submit_quiz', id = quiz ? a.p_lesson : a.p_exam, own = (quiz ? T.lessons : T.exams) || [];
      if (!own.some(x => x.id === id)) return noAcc;
      const qs = (quiz ? T.questions : T.exam_questions || []).filter(x => (quiz ? x.lesson_id : x.exam_id) === id).sort(bySort);
      if (!qs.length) return { data: null, error: { message: 'no questions' } };
      let ok = 0; const det = qs.map(q => {
        const v = a.p_answers ? a.p_answers[q.id] : undefined, chosen = v == null ? -1 : Number(v);
        if (chosen === q.correct_index) ok++;
        return { id: q.id, chosen, correct_index: q.correct_index };
      });
      const pct = Math.round(ok * 100 / qs.length);
      await queue({ kind: quiz ? 'lesson' : 'exam', ref: id, score_pct: pct, correct: ok, total: qs.length });
      return { data: { score_pct: pct, correct: ok, total: qs.length, details: det }, error: null };
    }
    if (name === 'get_contest') {
      const c = (T.contests || []).find(x => x.id === a.p_contest); if (!c) return noAcc;
      let qs = (T.contest_questions || []).filter(x => x.contest_id === c.id);
      for (let i = qs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [qs[i], qs[j]] = [qs[j], qs[i]]; }
      if (c.num_questions > 0) qs = qs.slice(0, c.num_questions);
      qs.sort((x, y) => String(x.subject).localeCompare(String(y.subject), 'ar') || (x.sort - y.sort));
      return { data: qs.map(({ id, subject, question, options }) => ({ id, subject, question, options })), error: null };
    }
    if (name === 'submit_contest') {
      const c = (T.contests || []).find(x => x.id === a.p_contest); if (!c) return noAcc;
      const ids = new Set(a.p_ids || []);
      const qs = (T.contest_questions || []).filter(x => x.contest_id === c.id && ids.has(x.id))
        .sort((x, y) => String(x.subject).localeCompare(String(y.subject), 'ar') || (x.sort - y.sort));
      if (!qs.length) return { data: null, error: { message: 'no questions' } };
      let pts = 0, full = 0; const det = qs.map(q => {
        const chosen = ((a.p_answers || {})[q.id] || []).map(Number), corr = q.correct || [];
        const nc = corr.length, nw = (q.options || []).length - nc;
        const hit = chosen.filter(x => corr.includes(x)).length, wrong = chosen.length - hit;
        const perOk = { 1: 1, 2: 0.5, 3: 0.33, 4: 0.25, 5: 0.2 }[nc] || 0, perBad = { 4: 0.25, 3: 0.33, 2: 0.5, 1: 0.5 }[nw] || 0;
        const got = Math.max(0, hit * perOk - wrong * perBad); pts += got; if (hit === nc && wrong === 0) full++;
        return { id: q.id, chosen, correct: corr, got: r2(got) };
      });
      const pct = Math.round(pts * 100 / qs.length);
      await queue({ kind: 'contest', ref: c.id, score_pct: pct, correct: full, total: qs.length });
      return { data: { score_pct: pct, correct: full, total: qs.length, points: r2(pts), avg20: r2(pts / qs.length * 20), details: det }, error: null };
    }
    return { data: null, error: { message: 'تحتاج اتصالاً بالإنترنت' } };
  }

  /* ---------- شريط الحالة ---------- */
  function bar() {
    let b = document.getElementById('offbar');
    if (!isOffline()) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('div'); b.id = 'offbar';
      b.style.cssText = 'position:sticky;top:0;z-index:50;background:#8a5a00;color:#fff;text-align:center;padding:6px 10px;font-size:14px;font-weight:700';
      document.body.prepend(b);
    }
    b.textContent = '📴 بلا إنترنت — تعمل من المحتوى المحمَّل، ونتائجك تُرسَل عند عودة الاتصال';
  }

  /* ---------- المزامنة (عند وجود إنترنت) ---------- */
  const setStat = s => { stat = s; const el = document.getElementById('offstat'); if (el) el.textContent = s; };
  const okRes = async p => { const r = await p; if (r.error) throw r.error; return r.data; };
  async function sync() {
    if (syncing || isOffline() || !S.user || isAdmin()) return;
    syncing = true; lastSync = Date.now(); try { localStorage.setItem('mlk_lastsync', String(lastSync)); const rv = (typeof S !== 'undefined' && S.settings && S.settings.content_rev) || ''; if (rv) localStorage.setItem('mlk_rev', String(rv)); } catch (e) {} setStat('جارٍ تحديث المحتوى للعمل بلا إنترنت…');
    try {
      await ready();
      const uid = S.user.id;
      // 1) إرسال النتائج المعلّقة
      const out = (mem.ident && mem.ident.uid === uid && mem.ident.outbox) || [];
      if (out.length) { try { await okRes(_sb.rpc('sync_results', { p_batch: out })); if (mem.ident) { mem.ident.outbox = []; mem.ident.stamp = (mem.ident.stamp || 0) + 1; } } catch (e) { if (isNet(e)) throw e; console.warn(e); } }
      // 2) بياناتي
      const [subs, payments, r1, r2_, r3] = await Promise.all([
        okRes(_sb.from('subscriptions').select('*').eq('user_id', uid)),
        okRes(_sb.from('payments').select('*, levels(name)').eq('user_id', uid).order('created_at', { ascending: false }).limit(10)),
        okRes(_sb.from('results').select('*, lessons(title)').eq('user_id', uid).order('created_at', { ascending: false }).limit(60)),
        okRes(_sb.from('exam_results').select('*, exams(title)').eq('user_id', uid).order('created_at', { ascending: false }).limit(60)),
        okRes(_sb.from('contest_results').select('*').eq('user_id', uid).order('created_at', { ascending: false }).limit(60))
      ]);
      const now = Date.now();
      let levelIds = [...new Set(subs.filter(s => new Date(s.ends_at).getTime() > now).map(s => s.level_id))];
      if (freeActive()) levelIds = [...new Set([...levelIds, ...(await okRes(_sb.from('levels').select('id').eq('hidden', false))).map(l => l.id)])];
      const prev = mem.ident || {};
      mem.ident = { uid, email: S.user.email || '', profile: S.profile, subs, payments, settings: S.settings,
        results: { results: r1, exam_results: r2_, contest_results: r3 }, outbox: prev.uid === uid ? (prev.outbox || []) : [], clock_last: Math.max(prev.clock_last || 0, now), stamp: (prev.stamp || 0) + 1 };
      await set('ident', mem.ident);
      // 3) محتوى كل مستوى
      let i = 0;
      for (const id of levelIds) {
        i++; setStat(`تحميل المحتوى (${i} من ${levelIds.length})…`);
        const old = mem.packs[id];
        const r = await okRes(_sb.rpc('export_level', { p_level: id, p_version: old ? old.version : null }));
        const vu = Date.parse(r.valid_until), st = Date.parse(r.server_time);
        mem.ident.clock_last = Math.max(mem.ident.clock_last, st);
        if (r.unchanged && old) { old.valid_until = vu; await set('pack:' + id, old); }
        else { mem.packs[id] = { version: r.version, valid_until: vu, saved: st, body: r.body }; await set('pack:' + id, mem.packs[id]); changed = true; }
      }
      for (const id of Object.keys(mem.packs)) if (!levelIds.includes(id)) { delete mem.packs[id]; await del('pack:' + id); }
      mem.ident.stamp++; await set('ident', mem.ident); mem.sig = '';
      // 4) صور الدروس
      const paths = []; Object.values(mem.packs).forEach(p => (p.body.lessons || []).forEach(l => l.image_path && paths.push(l.image_path)));
      const have = new Set((await allKeys()).filter(k => String(k).startsWith('img:')).map(k => k.slice(4)));
      const need = paths.filter(p => !have.has(p)); let done = 0;
      const work = async () => { for (let p; (p = need.shift());) {
        try {
          const { data } = await _sb.storage.from('lesson-images').createSignedUrl(p, 600);
          if (data) { const blob = await (await fetch(data.signedUrl)).blob(); await set('img:' + p, blob); }
        } catch (e) { if (isNet(e)) return; }
        setStat(`تحميل الصور (${++done})…`); } };
      await Promise.all([work(), work(), work()]);
      setStat('✔ جاهز للعمل بلا إنترنت');
      return true;
    } catch (e) {
      console.warn('sync', e);
      setStat(isNet(e) ? 'تعذّر التحديث الآن (لا اتصال)' : 'تعذّر التحديث: ' + (e.message || e));
    } finally { syncing = false; }
  }

  /* ---------- واجهة عامة ---------- */
  async function start() {
    await ready();
    forced = navigator.onLine ? !(await ping()) : false;
    bar();
    addEventListener('offline', bar);
    addEventListener('online', async () => { forced = !(await ping()); bar(); if (!isOffline()) sync(); });
    document.addEventListener('visibilitychange', touchClock); setInterval(touchClock, 60000);
    // تحديث تلقائي: عند العودة إلى التطبيق وكل نصف ساعة أثناء فتحه (بحد أدنى 5 دقائق بين تحديثين)
    const auto = async () => {
      if (document.hidden || syncing || !due()) return;
      if (!navigator.onLine || !S.user || S.offlineUser) return;
      if (forced && !(await ping())) return;
      forced = false; sync().then(refreshIfChanged);
    };
    document.addEventListener('visibilitychange', auto); setInterval(auto, 30 * 60000);
    touchClock();
  }
  async function remember(user, profile) { await ready(); if (!mem.ident || mem.ident.uid !== user.id) { mem.ident = null; mem.packs = {}; mem.sig = ''; } }
  const identUser = () => (mem.ident ? { id: mem.ident.uid, email: mem.ident.email } : null);
  async function wipe() {
    mem.ident = null; mem.packs = {}; mem.sig = ''; mem.T = {};
    for (const k of await allKeys()) await del(k);
  }
  async function img(path) { return get('img:' + path); }
  function packsInfo() {
    return Object.entries(mem.packs).map(([id, p]) => ({ id, name: ((p.body.levels || []).find(l => l.id === id) || {}).name || '', until: p.valid_until, ok: packOk(id) }));
  }

  let soonT = null;
  const soonSync = () => { clearTimeout(soonT); soonT = setTimeout(() => { if (navigator.onLine && !syncing) sync().then(() => { if (/^#\/me/.test(location.hash)) route(); }); }, 4000); };
  const takeChanged = () => { const c = changed; changed = false; return c; };
  return { start, ready, sync, wipe, takeChanged, localOk, soonSync, due, remember, identUser, ident: () => mem.ident, img, bar, packsInfo, levelOk, clockOk, hasPacks,
    isOffline, isNet, setForced: v => { forced = v; bar(); }, status: () => stat, execLocal, rpcLocal, race,
    get forced() { return forced; } };
})();

/* بعد تنزيل محتوى جديد: نحدّث صفحات التصفح فقط (لا الدروس ولا الاختبارات حتى لا نقطع القراءة) */
function refreshIfChanged() { if (OFF.takeChanged() && /^#\/(level|subject|fields|field|models|solved|exams)\//.test(location.hash)) route(); }

/* ---------- غلاف يحلّ محل عميل Supabase ---------- */
const LOCAL_FIRST = new Set(['subjects', 'fields', 'lessons', 'questions', 'exams', 'exam_questions', 'contests', 'contest_questions']);
const RC_TBL = new Set(['stages', 'levels', 'plans', 'settings']);
const LOCAL_ONE = new Set(['levels', 'stages']);   // صف واحد بالمعرّف فقط (القوائم الكاملة تبقى من الخادم)
function QB(table) {
  const ops = []; let memo;
  const isWrite = () => ops.some(([k]) => ['insert', 'update', 'delete', 'upsert'].includes(k));
  const run = async () => {
    await OFF.ready();
    if (OFF.isOffline()) return isWrite() ? { data: null, error: { message: 'هذه العملية تحتاج اتصالاً بالإنترنت' } } : OFF.execLocal(table, ops);
    // المحتوى المحمَّل أولاً: نقرأ من الجهاز إن وُجد المطلوب، وإلا نسأل الخادم
    if (!isWrite() && (LOCAL_FIRST.has(table) || (LOCAL_ONE.has(table) && ops.some(([k]) => k === 'single' || k === 'maybeSingle'))) && OFF.localOk()) {
      const l = OFF.execLocal(table, ops);
      if (!l.error && (Array.isArray(l.data) ? l.data.length : l.data)) return l;
    }
    // اشتراك ساري محلياً: لا حاجة لسؤال الخادم في كل صفحة
    if (table === 'subscriptions' && !isWrite() && OFF.localOk() && ops.some(([k, a]) => k === 'eq' && a[0] === 'level_id')) {
      const l = OFF.execLocal(table, ops);
      if (!l.error && Array.isArray(l.data) && l.data.some(x => Date.parse(x.ends_at) > Date.now())) return l;
    }
    // قوائم قليلة التغيّر (المراحل، المستويات، الأسعار، الإعدادات): تُحفظ 6 ساعات على الجهاز
    const rcKey = (!isWrite() && RC_TBL.has(table) && OFF.localOk()) ? 'mlk_rc:' + table + JSON.stringify(ops) : null;
    if (rcKey) { try { const c = JSON.parse(localStorage.getItem(rcKey) || 'null'); if (c && Date.now() - c.t < 6 * 3600 * 1000) return { data: c.d, error: null }; } catch (e) {} }
    let r;
    try {
      let b = _sb.from(table); for (const [k, a] of ops) b = b[k](...a);
      r = isWrite() ? await b : await OFF.race(Promise.resolve(b), 9000);
    } catch (e) { r = { data: null, error: e }; }
    if (r.error && OFF.isNet(r.error) && !isWrite() && OFF.hasPacks()) { OFF.setForced(true); return OFF.execLocal(table, ops); }
    if (rcKey && !r.error && r.data) { try { localStorage.setItem(rcKey, JSON.stringify({ t: Date.now(), d: r.data })); } catch (e) {} }
    return r;
  };
  const p = new Proxy({}, { get(_, k) {
    if (k === 'then') return (res, rej) => (memo = memo || run()).then(res, rej);
    return (...a) => { ops.push([k, a]); return p; };
  } });
  return p;
}
function RPC(name, args) {
  return { then: (res, rej) => (async () => {
    await OFF.ready();
    const local = ['get_quiz', 'submit_quiz', 'get_exam', 'submit_exam', 'get_contest', 'submit_contest'].includes(name);
    if (OFF.isOffline()) return local ? OFF.rpcLocal(name, args || {}) : { data: null, error: { message: 'هذه العملية تحتاج اتصالاً بالإنترنت' } };
    let r;
    if (local && OFF.localOk()) { const l = await OFF.rpcLocal(name, args || {}); if (!l.error) { OFF.soonSync(); return l; } }
    try { r = await OFF.race(Promise.resolve(_sb.rpc(name, args)), 12000); } catch (e) { r = { data: null, error: e }; }
    if (r.error && OFF.isNet(r.error) && local && OFF.hasPacks()) { OFF.setForced(true); return OFF.rpcLocal(name, args || {}); }
    return r;
  })().then(res, rej) };
}
const sb = new Proxy({ from: QB, rpc: RPC }, { get: (t, k) => (k in t ? t[k] : _sb[k]) });

const $app = document.getElementById('app');
const $nav = document.getElementById('nav');
const S = { user: null, profile: null, settings: {}, recovery: false, after: null };
let deferredInstall = null;

/* ---------- أدوات عامة ---------- */
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isAdmin = () => S.profile?.role === 'admin';

async function q(promise) {           // يرمي الخطأ إن وُجد ويعيد البيانات
  const r = await promise;
  if (r.error) throw r.error;
  return r.data;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 3200);
}
function freeActive() {
  const a = Date.parse(S.settings.free_start || ''), b = Date.parse(S.settings.free_end || ''), n = Date.now();
  return !!S.user && a <= n && n < b;
}
function fmtDate(d) {
  return new Date(d).toLocaleDateString('ar-u-nu-latn', { year: 'numeric', month: 'long', day: 'numeric' });
}
function money(n) {
  return Number(n).toLocaleString('ar-u-nu-latn') + ' ' + (S.settings.currency || '');
}
function durLabel(d) {
  d = Number(d);
  if (d === 30) return 'شهر واحد';
  if (d >= 360) return 'سنة كاملة';
  if (d % 30 === 0) return (d / 30) + ' أشهر';
  return d + ' يوماً';
}
function openModal(html, wide) {
  closeModal();
  const d = document.createElement('div');
  d.className = 'back';
  d.innerHTML = `<div class="box ${wide ? 'wide' : ''}"><button type="button" class="modal-back" style="display:block;width:100%;margin:0 0 12px;padding:11px 14px;background:#1f7a56;color:#fff;border:0;border-radius:10px;font-size:16px;font-weight:700">→ رجوع</button>${html}</div>`;
  d.querySelector('.modal-back').onclick = () => closeModal();
  d.addEventListener('click', e => { if (e.target === d) closeModal(); });
  $('#modal-root').appendChild(d);
  return d.firstElementChild;
}
function closeModal() { $('#modal-root').innerHTML = ''; }

// ضغط الصور قبل الرفع (يوفّر المساحة والبيانات)
async function compress(file, max = 1100, type = 'image/webp', quality = 0.8) {
  const bmp = await createImageBitmap(file);
  const r = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * r); c.height = Math.round(bmp.height * r);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise(res => c.toBlob(res, type, quality));
  if (!blob) throw new Error('تعذّر معالجة الصورة');
  return blob;
}
const extOf = blob => blob.type === 'image/webp' ? 'webp' : blob.type === 'image/png' ? 'png' : 'jpg';

// صورة خاصة عبر رابط مؤقت → blob محلي
async function privateImage(bucket, path, seconds = 120) {
  const cached = async () => { const b = bucket === 'lesson-images' ? await OFF.img(path) : null; return b ? URL.createObjectURL(b) : null; };
  if (OFF.isOffline() || OFF.localOk()) { const u = await cached(); if (u) return u; if (OFF.isOffline()) throw new Error('الصورة غير محمّلة'); }
  try {
    const { data, error } = await sb.storage.from(bucket).createSignedUrl(path, seconds);
    if (error) throw error;
    const blob = await (await fetch(data.signedUrl)).blob();
    return URL.createObjectURL(blob);
  } catch (e) { const u = await cached(); if (u) return u; throw e; }
}

/* ---------- الجلسة والإعدادات ---------- */
async function loadSession() {
  S.user = null; S.profile = null; S.offlineUser = false;
  await OFF.ready();
  if (!OFF.isOffline()) {
    try {
      const { data: { session } } = await _sb.auth.getSession();
      S.user = session?.user || null;
      if (S.user) {
        const r = await _sb.from('profiles').select('*').eq('id', S.user.id).single();
        if (r.error && OFF.isNet(r.error)) throw r.error;
        S.profile = r.data;
      }
      if (S.user || !OFF.ident()) return;
      // لا جلسة والجهاز متصل: لعلها جلسة منتهية فعلاً، فلا نستعمل الهوية المحلية
      return;
    } catch (e) { if (!OFF.isNet(e)) throw e; OFF.setForced(true); S.user = null; S.profile = null; }
  }
  const u = OFF.identUser();
  if (u && OFF.ident().profile) { S.user = u; S.profile = OFF.ident().profile; S.offlineUser = true; }
}
async function loadSettings() {
  const { data } = await sb.from('settings').select('*');
  S.settings = Object.fromEntries((data || []).map(r => [r.key, r.value]));
}
function renderNav() {
  let h = '';
  if (S.user) {
    if (isAdmin()) h += '<a href="#/admin">لوحة المدير</a>';
    if (isTeacher()) h += '<a href="#/teacher">لوحتي</a>';
    else if (isStudent()) h += '<a href="#/homework">واجباتي</a>';
    h += '<a href="#/me">حسابي</a><button id="logout">خروج</button>';
  } else h += '<a href="#/login">دخول</a>';
  $nav.innerHTML = h;
  $('#logout')?.addEventListener('click', async () => {
    try { await OFF.wipe(); await sb.auth.signOut(); } catch (e) {}
    S.user = null; S.profile = null; renderNav(); go('#/');
  });
}
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

/* ---------- حماية المحتوى (علامة مائية + منع النسخ) ---------- */
function setProtected(on) {
  document.body.classList.toggle('protected', on);
  let wm = $('#wm');
  if (on && S.profile && !isAdmin()) {
    if (!wm) { wm = document.createElement('div'); wm.id = 'wm'; document.body.appendChild(wm); }
    const ph0 = String(S.profile.phone || ''); const t = esc(`${S.profile.full_name} ${/[A-Za-z]/.test(ph0) ? '***' + ph0.slice(-3) : ph0}`);
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='280' height='170'><text x='18' y='95' transform='rotate(-25 140 85)' font-size='15' fill='rgba(0,0,0,0.14)' font-family='sans-serif'>${t}</text></svg>`;
    wm.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  } else if (wm) wm.remove();
}
const isProt = () => document.body.classList.contains('protected');
document.addEventListener('contextmenu', e => { if (isProt()) e.preventDefault(); });
document.addEventListener('dragstart', e => { if (isProt()) e.preventDefault(); });
document.addEventListener('copy', e => { if (isProt()) e.preventDefault(); });
document.addEventListener('keydown', e => {
  if (!isProt()) return;
  const k = (e.key || '').toLowerCase();
  if (((e.ctrlKey || e.metaKey) && ['s', 'p', 'u', 'c', 'a'].includes(k)) || k === 'f12' || k === 'printscreen') e.preventDefault();
});
document.addEventListener('keyup', e => {
  if (isProt() && (e.key || '').toLowerCase() === 'printscreen') navigator.clipboard?.writeText(' ').catch(() => {});
});

/* ---------- المسارات ---------- */
const routes = {
  '': pageWelcome, stage: pageStage, level: pageLevel, subject: pageSubject, fields: pageFields, field: pageField, exams: pageExams, exam: pageExam, solved: pageSolved, models: pageModels, solvedexams: pageSolvedExams, contest: pageContest,
  lesson: pageLesson, quiz: pageQuiz, me: pageMe, login: pageAuth, code: pageCode,
  teacher: pageTeacher, tnew: pageTNew, tassign: pageTAssign, tclass: pageTClass, teachers: pageTeachers, homework: pageHomework, hw: pageHw,
  ttnew: pageTTNew, ttest: pageTTest, tplan: pageTPlan, tests: pageTests, take: pageTake, trev: pageTRev, plan: pagePlan,
  admin: (...a) => window.pageAdmin(...a)
};
async function route() {
  const hash = location.hash.slice(1);
  if (hash.startsWith('access_token') || hash.startsWith('error')) return;
  if (S.recovery) return pageRecovery();
  const parts = hash.replace(/^\//, '').split('/');
  const name = parts[0] || '';
  setProtected(name === 'lesson' || name === 'quiz' || name === 'exam' || name === 'contest');
  window.scrollTo(0, 0);
  $app.innerHTML = '<div class="center muted">جارٍ التحميل…</div>';
  try { await (routes[name] || pageWelcome)(...parts.slice(1)); addBackBar(name); }
  catch (e) {
    console.error(e);
    $app.innerHTML = `<div class="notice n-bad">حدث خطأ: ${esc(typeof netMsg === 'function' ? netMsg(e) : (e.message || e))}</div><a class="btn btn-light" href="#/">الرئيسية</a>`;
  }
}
// زر رجوع واضح أعلى كل صفحة داخلية: يعود إلى الصفحة الأعلى مباشرة (آخر رابط في شريط المسار)
function addBackBar(name) {
  if (!name || name === 'welcome' || name === 'quiz' || name === 'exam' || name === 'contest' || name === 'admin') return;
  if (!$app || $app.querySelector('.backbar')) return;
  const links = $app.querySelectorAll('.crumbs a');
  const href = links.length ? links[links.length - 1].getAttribute('href') : '#/';
  if (!href || href === location.hash) return;
  $app.insertAdjacentHTML('afterbegin', `<a class="backbar" href="${href}" style="display:block;margin:0 0 10px;padding:10px 14px;background:#1f7a56;color:#fff;border-radius:10px;text-decoration:none;font-weight:700;text-align:center">→ رجوع</a>`);
}
window.addEventListener('hashchange', route);

/* ---------- الصفحة الرئيسية ---------- */
async function pageWelcome() {
  let tiles = '', title = 'اختر المرحلة الدراسية';
  if (S.settings.home_mode === 'custom') {
    let items = []; try { items = JSON.parse(S.settings.home_items || '[]'); } catch (e) {}
    if (S.settings.home_title) title = S.settings.home_title;
    tiles = items.length
      ? `<div class="grid">${items.map(it => { const [k, id] = String(it.to || '').split(':');
          return `<a class="card tile" href="#/${k === 'level' ? 'level' : 'stage'}/${esc(id)}"><span class="ico">${esc(it.icon || '🎓')}</span>${esc(it.title)}</a>`; }).join('')}</div>`
      : '<div class="notice n-info">لم تُضف عناصر للصفحة الرئيسية بعد.</div>';
  } else {
    const stages = await q(sb.from('stages').select('*').order('sort').order('name'));
    tiles = stages.length
      ? `<div class="grid">${stages.map(s => `<a class="card tile" href="#/stage/${s.id}"><span class="ico">🎓</span>${esc(s.name)}</a>`).join('')}</div>`
      : '<div class="notice n-info">لا توجد مراحل دراسية بعد.</div>';
  }
  $app.innerHTML = `
    <div class="hero"><h1>📚 ملخصاتي</h1><p>دروس ملخصة بصور تعبيرية واختبارات لكل مستوى دراسي</p></div>
    ${freeActive() ? `<div class="notice n-ok">🎁 الوضع المجاني مفعّل: كل المحتوى مفتوح حتى <b>${new Date(S.settings.free_end).toLocaleString('ar-u-nu-latn')}</b></div>` : ''}
    ${isTeacher() ? '<a class="card" href="#/teacher" style="display:block;text-align:center;font-weight:700">👩‍🏫 لوحة المعلم: واجباتي وتلاميذي</a>' : ''}
    ${isStudent() ? '<div style="display:flex;gap:8px;margin:10px 0"><a class="card" href="#/homework" style="flex:1;margin:0;text-align:center;font-weight:700">📝 واجباتي <span id="hwn" class="badge b-red" style="display:none"></span></a><a class="card" href="#/teachers" style="flex:1;margin:0;text-align:center;font-weight:700">👩‍🏫 معلميّ</a></div><div style="display:flex;gap:8px;margin:10px 0"><a class="card" href="#/tests" style="flex:1;margin:0;text-align:center;font-weight:700">📋 اختباراتي <span id="tsn" class="badge b-red" style="display:none"></span></a><a class="card" href="#/plan" style="flex:1;margin:0;text-align:center;font-weight:700">📅 جدول الأسبوع</a></div>' : ''}
    <h2>${esc(title)}</h2>
    ${tiles}
    <div id="inst"></div>`;
  renderInstall();
  hwBadge();
}
function renderInstall() {
  const box = $('#inst'); if (!box) return;
  if (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone) return;
  if (deferredInstall) {
    box.innerHTML = '<div class="card" style="margin-top:18px;text-align:center"><b>ثبّت التطبيق على شاشتك</b><br><button id="doinst" style="margin-top:8px">تثبيت</button></div>';
    $('#doinst').onclick = async () => { deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; box.innerHTML = ''; };
  } else if (/iphone|ipad|ipod/i.test(navigator.userAgent)) {
    box.innerHTML = '<div class="notice n-info" style="margin-top:18px">لتثبيت التطبيق على الآيفون: اضغط زر المشاركة في Safari ثم «إضافة إلى الشاشة الرئيسية».</div>';
  }
}
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; renderInstall(); });

async function pageStage(id) {
  const [st, levels] = await Promise.all([
    q(sb.from('stages').select('*').eq('id', id).single()),
    q(sb.from('levels').select('*').eq('stage_id', id).order('sort').order('name'))
  ]);
  $app.innerHTML = `
    <div class="crumbs"><a href="#/">الرئيسية</a> › ${esc(st.name)}</div>
    <h1>${esc(st.name)}</h1><h2>اختر المستوى</h2>
    ${levels.length
      ? `<div class="grid">${levels.map(l => `<a class="card tile" href="#/level/${l.id}"><span class="ico">📘</span>${esc(l.name)}</a>`).join('')}</div>`
      : '<div class="notice n-info">لا توجد مستويات في هذه المرحلة بعد.</div>'}`;
}

/* ---------- المستوى: الاشتراك أو المواد ---------- */
const subjIcon = n => /إسلام/.test(n) ? '🕌' : /عرب/.test(n) ? '📖' : /رياض/.test(n) ? '🔢' : /مدني/.test(n) ? '🏛️'
  : /تاريخ|جغراف/.test(n) ? '🌍' : /علوم/.test(n) ? '🔬' : /فرنس/.test(n) ? '🇫🇷' : '📘';

async function pageLevel(id) {
  const level = await q(sb.from('levels').select('*, stages(id,name)').eq('id', id).single());
  const crumbs = `<div class="crumbs"><a href="#/">الرئيسية</a> › <a href="#/stage/${level.stages.id}">${esc(level.stages.name)}</a> › ${esc(level.name)}</div>`;

  let sub = null, pastSub = null, payments = [];
  if (S.user) {
    const subs = await q(sb.from('subscriptions').select('*').eq('user_id', S.user.id).eq('level_id', id).order('ends_at', { ascending: false }));
    const now = Date.now();
    sub = subs.find(s => new Date(s.ends_at).getTime() > now) || null;
    pastSub = !sub && subs.length ? subs[0] : null;
    payments = await q(sb.from('payments').select('*').eq('user_id', S.user.id).eq('level_id', id).order('created_at', { ascending: false }).limit(3));
  }

  if (sub || isAdmin() || freeActive()) {
    const subjects = (await q(sb.from('subjects').select('*').eq('level_id', id).order('sort').order('name'))).filter(s => !s.hidden);
    const contests = (await q(sb.from('contests').select('*').eq('level_id', id).order('sort').order('created_at'))).filter(c => !c.hidden);
    let cbest = {};
    if (contests.length && S.user) {
      (await q(sb.from('contest_results').select('contest_id,score_pct').eq('user_id', S.user.id).in('contest_id', contests.map(c => c.id))))
        .forEach(r => { cbest[r.contest_id] = Math.max(cbest[r.contest_id] ?? 0, r.score_pct); });
    }
    let modelSubs = new Set();
    if (subjects.length) {
      try {
        (await q(sb.from('fields').select('id,subject_id,hidden').eq('kind', 'models').in('subject_id', subjects.map(s => s.id))))
          .filter(f => !f.hidden).forEach(f => modelSubs.add(f.subject_id));
      } catch (e) {}
    }
    const modelList = subjects.filter(s => modelSubs.has(s.id));
    $app.innerHTML = `${crumbs}<h1>${esc(level.name)}</h1>
      ${sub ? `<div class="notice n-ok">اشتراكك ساري حتى <b>${fmtDate(sub.ends_at)}</b></div>` : (freeActive() && !isAdmin()) ? `<div class="notice n-ok">🎁 الوضع المجاني: كل المحتوى مفتوح لك حتى <b>${new Date(S.settings.free_end).toLocaleString('ar-u-nu-latn')}</b></div>` : '<div class="notice n-info">عرض المدير</div>'}
      ${(OFF.isOffline() && !OFF.levelOk(id)) ? '<div class="notice n-bad">⚠ انتهت صلاحية التحميل بلا إنترنت (30 يوماً بلا اتصال، أو انتهى الاشتراك، أو ساعة الهاتف غير صحيحة). اتصل بالإنترنت مرة واحدة لتجديدها.</div>' : ''}
      <h2>المواد</h2>
      ${subjects.length
        ? `<div class="grid">${subjects.map(s => `<a class="card tile" href="#/subject/${s.id}"><span class="ico">${subjIcon(s.name)}</span>${esc(s.name)}</a>`).join('')}</div>`
        : '<div class="notice n-info">لا توجد مواد بعد.</div>'}
      <h2>📑 نماذج امتحانات محلولة</h2>
      ${modelList.length
        ? `<div class="grid">${modelList.map(s => `<a class="card tile" href="#/models/${s.id}"><span class="ico">${subjIcon(s.name)}</span>${esc(s.name)}</a>`).join('')}</div>`
        : '<div class="notice n-info">ستُضاف نماذج الامتحانات المحلولة قريباً.</div>'}
      ${contests.length ? `<h2>🏆 امتحانات تجريبية منقّطة على طريقة اللجنة الوطنية للمسابقات</h2><div class="list">${contests.map(c => `
        <a class="row" href="#/contest/${c.id}"><span class="num">⏱</span>
        <span class="grow">${esc(c.title)}<br><small class="muted">${c.duration_min} دقيقة${c.num_questions ? ' · ' + c.num_questions + ' سؤالاً' : ''}${c.description ? ' · ' + esc(c.description) : ''}</small></span>
        ${cbest[c.id] != null ? `<span class="badge b-green">${cbest[c.id]}%</span>` : ''}</a>`).join('')}</div>` : ''}`;
    return;
  }

  const plans = await q(sb.from('plans').select('*').eq('level_id', id).eq('hidden', false).order('price'));
  let html = `${crumbs}<h1>${esc(level.name)}</h1>`;

  if (!S.user) {
    html += `<div class="notice n-info">المحتوى متاح للمشتركين فقط. أنشئ حساباً أو سجّل الدخول ثم اختر الاشتراك المناسب.</div>
      <h2>الاشتراكات المتاحة</h2>${plansView(plans, false)}
      <a class="btn btn-block" href="#/login" id="tologin" style="margin-top:12px">تسجيل الدخول / إنشاء حساب</a>`;
    $app.innerHTML = html;
    $('#tologin').onclick = () => { S.after = '#/level/' + id; };
    return;
  }

  const last = payments[0];
  if (pastSub) html += `<div class="notice n-warn">انتهى اشتراكك السابق بتاريخ ${fmtDate(pastSub.ends_at)}. يمكنك التجديد أدناه.</div>`;
  if (last?.status === 'pending') {
    html += `<div class="notice n-warn">⏳ طلبك (${esc(last.plan_name)}) قيد المراجعة. سيُفعَّل اشتراكك فور موافقة المدير على إيصال الدفع.</div>
             <button class="btn-light btn-block" onclick="route()">تحديث الحالة</button>`;
    $app.innerHTML = html; return;
  }
  if (last?.status === 'rejected') {
    html += `<div class="notice n-bad">تم رفض طلبك الأخير${last.reject_reason ? ': ' + esc(last.reject_reason) : ''}. يمكنك إعادة المحاولة.</div>`;
  }
  html += `<h2>اختر الاشتراك</h2>
    <form id="payform">
      ${plansView(plans, true)}
      <h2>طريقة الدفع</h2>
      <div class="payinfo">${payInfoHtml(S.settings.payment_info || 'تواصل مع المدير لمعرفة طريقة الدفع.')}</div>
      <label class="upzone" for="receipt" id="upzone">
        <span class="up-ic">📤</span>
        <b class="up-t">أرسل صورة الدفع من هنا</b>
        <span class="up-s">اضغط لاختيار صورة إيصال الدفع من هاتفك</span>
        <img id="uppv" alt="" hidden>
      </label>
      <input type="file" id="receipt" accept="image/*" hidden>
      <button class="btn-block" type="submit" style="margin-top:14px">إرسال طلب الاشتراك</button>
    </form>`;
  $app.innerHTML = html;

  $$('.cpbtn').forEach(b => b.onclick = () => copyText(b.dataset.n, b));
  $('#receipt').addEventListener('change', e => {
    const f = e.target.files[0], z = $('#upzone'), pv = $('#uppv');
    if (!f) { z.classList.remove('done'); pv.hidden = true; return; }
    z.classList.add('done'); $('.up-t', z).textContent = '✔ تم اختيار الصورة';
    $('.up-s', z).textContent = 'اضغط مرة أخرى لتغييرها';
    try { pv.src = URL.createObjectURL(f); pv.hidden = false; } catch (_) {}
  });
  $$('.plan input').forEach(i => i.addEventListener('change', () => {
    $$('.plan').forEach(p => p.classList.toggle('sel', p.querySelector('input').checked));
  }));
  $('#payform').addEventListener('submit', async e => {
    e.preventDefault();
    const plan = $('input[name=plan]:checked')?.value;
    const file = $('#receipt').files[0];
    if (!plan) return toast('اختر نوع الاشتراك');
    if (!file) return toast('ارفع صورة الإيصال');
    const btn = e.submitter; btn.disabled = true; btn.textContent = 'جارٍ الإرسال…';
    try {
      const blob = await compress(file, 900, 'image/jpeg', 0.55);
      const path = `${S.user.id}/${Date.now()}.${extOf(blob)}`;
      const up = await sb.storage.from('receipts').upload(path, blob, { contentType: blob.type });
      if (up.error) throw up.error;
      const ins = await sb.from('payments').insert({ user_id: S.user.id, plan_id: plan, receipt_path: path });
      if (ins.error) throw ins.error;
      toast('تم إرسال الطلب ✔'); route();
    } catch (err) { toast('تعذّر الإرسال: ' + (err.message || err)); btn.disabled = false; btn.textContent = 'إرسال طلب الاشتراك'; }
  });
}
function payInfoHtml(t) {
  return esc(t).replace(/\d[\d ]{5,}\d/g, m => {
    const n = m.replace(/ /g, '');
    return `<span class="cpnum" dir="ltr">${m}</span><button type="button" class="cpbtn" data-n="${n}">📋 نسخ</button>`;
  });
}
async function copyText(txt, btn) {
  let ok = false;
  try { await navigator.clipboard.writeText(txt); ok = true; } catch (_) {}
  if (!ok) {
    try { const ta = document.createElement('textarea'); ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); ok = document.execCommand('copy'); ta.remove(); } catch (_) {}
  }
  toast(ok ? 'تم نسخ الرقم ✔' : 'تعذّر النسخ، انسخ الرقم يدويًا');
  if (ok && btn) { const o = btn.textContent; btn.textContent = '✔ تم'; setTimeout(() => btn.textContent = o, 1500); }
}
function plansView(plans, selectable) {
  if (!plans.length) return '<div class="notice n-info">لم يحدد المدير أسعار الاشتراك بعد.</div>';
  return `<div class="plans">${plans.map(p => `
    <label class="plan">${selectable ? `<input type="radio" name="plan" value="${p.id}">` : ''}
      <span><b>${esc(p.name)}</b><br><small class="muted">${durLabel(p.duration_days)}</small></span>
      <span class="price">${money(p.price)}</span></label>`).join('')}</div>`;
}

/* ---------- المادة ← المجالات ← الدروس ---------- */
const fieldIcon = '📂';

async function pageSubject(id) {
  const sj = await q(sb.from('subjects').select('*, levels(id,name)').eq('id', id).single());
  $app.innerHTML = `
    <div class="crumbs"><a href="#/">الرئيسية</a> › <a href="#/level/${sj.levels.id}">${esc(sj.levels.name)}</a> › ${esc(sj.name)}</div>
    <h1>${subjIcon(sj.name)} ${esc(sj.name)}</h1>
    <div class="list">
      <a class="row" href="#/fields/${sj.id}"><span class="num">📂</span><span class="grow"><b>المجالات</b><br><small class="muted">الدروس والملخصات</small></span></a>
      <a class="row" href="#/solved/${sj.id}"><span class="num">✍️</span><span class="grow"><b>تمارين محلولة</b><br><small class="muted">تمارين بحلولها ثم اختبارات عليها</small></span></a>
      <a class="row" href="#/exams/${sj.id}"><span class="num">📝</span><span class="grow"><b>الاختبارات</b><br><small class="muted">اختبارات QCM لقياس مستواك</small></span></a>
    </div>`;
}

async function pageFields(id, kind = 'lessons') {
  const solved = kind !== 'lessons';
  const kindLabel = kind === 'models' ? 'نماذج امتحانات محلولة' : kind === 'solved' ? 'تمارين محلولة' : 'المجالات';
  const sj = await q(sb.from('subjects').select('*, levels(id,name)').eq('id', id).single());
  const [fields, loose] = await Promise.all([
    q(sb.from('fields').select('id,name,hidden,sort').eq('subject_id', id).eq('kind', kind).order('sort').order('name')),
    q(solved ? Promise.resolve({ data: [] }) : sb.from('lessons').select('id,title,hidden,sort').eq('subject_id', id).is('field_id', null).order('sort').order('created_at'))
  ]);
  const vf = fields.filter(f => !f.hidden);
  const vl = loose.filter(l => !l.hidden);
  // عدد الدروس الظاهرة في كل مجال
  const counts = {};
  if (vf.length) {
    const ls = await q(sb.from('lessons').select('id,field_id,hidden').in('field_id', vf.map(f => f.id)));
    ls.filter(l => !l.hidden).forEach(l => { counts[l.field_id] = (counts[l.field_id] || 0) + 1; });
  }
  $app.innerHTML = `
    <div class="crumbs"><a href="#/">الرئيسية</a> › <a href="#/level/${sj.levels.id}">${esc(sj.levels.name)}</a> › <a href="#/subject/${sj.id}">${esc(sj.name)}</a> › ${kindLabel}</div>
    <h1>${subjIcon(sj.name)} ${esc(sj.name)}</h1>
    ${vf.length ? `<h2>${kind === 'models' ? 'اختر النموذج' : 'اختر المجال'}</h2><div class="list">${vf.map(f => `
      <a class="row" href="#/field/${f.id}"><span class="num">${fieldIcon}</span><span class="grow">${esc(f.name)}</span>
      <span class="badge b-gray">${lessonCount(counts[f.id] || 0)}</span></a>`).join('')}</div>` : ''}
    ${vl.length ? `<h2>دروس أخرى</h2>${lessonRows(vl, {})}` : ''}
    ${!vf.length && !vl.length ? '<div class="notice n-info">لا توجد مجالات في هذه المادة بعد.</div>' : ''}
    ${kind === 'solved' ? `<a class="btn btn-block" style="margin-top:14px" href="#/solvedexams/${sj.id}">📝 اختبارات التمارين المحلولة</a>` : ''}`;
}
function pageSolved(id) { return pageFields(id, 'solved'); }
function pageModels(id) { return pageFields(id, 'models'); }

function lessonCount(n) {
  return n === 0 ? 'لا دروس' : n === 1 ? 'درس واحد' : n === 2 ? 'درسان' : n <= 10 ? n + ' دروس' : n + ' درساً';
}

function lessonRows(lessons, best) {
  return `<div class="list">${lessons.map((l, i) => `
    <a class="row" href="#/lesson/${l.id}"><span class="num">${i + 1}</span><span class="grow">${esc(l.title)}</span>
    ${best[l.id] != null ? `<span class="badge b-green">${best[l.id]}%</span>` : ''}</a>`).join('')}</div>`;
}

async function pageField(id) {
  const fd = await q(sb.from('fields').select('*, subjects(id,name,levels(id,name))').eq('id', id).single());
  const lessons = (await q(sb.from('lessons').select('id,title,hidden,sort').eq('field_id', id).order('sort').order('created_at'))).filter(l => !l.hidden);
  let best = {};
  if (lessons.length && S.user) {
    const rs = await q(sb.from('results').select('lesson_id,score_pct').eq('user_id', S.user.id).in('lesson_id', lessons.map(l => l.id)));
    rs.forEach(r => { best[r.lesson_id] = Math.max(best[r.lesson_id] ?? 0, r.score_pct); });
  }
  const sj = fd.subjects;
  $app.innerHTML = `
    <div class="crumbs"><a href="#/">الرئيسية</a> › <a href="#/level/${sj.levels.id}">${esc(sj.levels.name)}</a> › <a href="#/subject/${sj.id}">${esc(sj.name)}</a> › <a href="#/${fd.kind === 'solved' ? 'solved' : fd.kind === 'models' ? 'models' : 'fields'}/${sj.id}">${fd.kind === 'solved' ? 'تمارين محلولة' : fd.kind === 'models' ? 'نماذج امتحانات محلولة' : 'المجالات'}</a> › ${esc(fd.name)}</div>
    <h1>${fieldIcon} ${esc(fd.name)}</h1>
    ${lessons.length ? lessonRows(lessons, best) : '<div class="notice n-info">لا توجد دروس في هذا المجال بعد.</div>'}
    <a class="btn btn-line btn-block" style="margin-top:14px" href="#/${fd.kind === 'solved' ? 'solved' : fd.kind === 'models' ? 'models' : 'fields'}/${sj.id}">الرجوع</a>`;
}

/* ---------- رسومات هندسية مدمجة: سطر [[شكل: المفتاح | تعليق اختياري]] داخل الملخص ---------- */
const GEO = (() => {
  const W = 220, H = 150, f = n => Math.round(n * 10) / 10;
  const L = (x1, y1, x2, y2, o = '') => `<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" ${o}/>`;
  const D = (x1, y1, x2, y2) => L(x1, y1, x2, y2, 'stroke-dasharray="5 4" stroke-width="1.4" opacity=".75"');
  const T = (x, y, s, o = '') => `<text x="${f(x)}" y="${f(y)}" ${/text-anchor/.test(o) ? '' : 'text-anchor="middle"'} ${/font-size/.test(o) ? '' : 'font-size="14"'} font-family="sans-serif" fill="currentColor" stroke="none" ${o}>${s}</text>`;
  const P = (x, y, s) => `<circle cx="${f(x)}" cy="${f(y)}" r="2.6" fill="currentColor" stroke="none"/>` + (s ? T(x, y - 8, s) : '');
  const poly = pts => `<polygon points="${pts.map(p => f(p[0]) + ',' + f(p[1])).join(' ')}" fill="rgba(46,125,90,.12)"/>`;
  const R = (x, y, dx, dy) => `<path d="M${f(x + dx * 11)},${f(y)} L${f(x + dx * 11)},${f(y + dy * 11)} L${f(x)},${f(y + dy * 11)}" fill="none" stroke-width="1.4"/>`;
  const tick = (x1, y1, x2, y2) => { const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, a = Math.atan2(y2 - y1, x2 - x1) + Math.PI / 2; return L(mx - 5 * Math.cos(a), my - 5 * Math.sin(a), mx + 5 * Math.cos(a), my + 5 * Math.sin(a), 'stroke-width="2"'); };
  const arrow = (x, y, a) => `<polygon points="${f(x)},${f(y)} ${f(x - 11 * Math.cos(a - .4))},${f(y - 11 * Math.sin(a - .4))} ${f(x - 11 * Math.cos(a + .4))},${f(y - 11 * Math.sin(a + .4))}" fill="currentColor" stroke="none"/>`;
  const angle = (deg, la, lb) => {
    const ox = deg === 180 ? 110 : deg > 90 ? 95 : 45, oy = 115, r = 90, a = deg * Math.PI / 180, ex = ox + r * Math.cos(a), ey = oy - r * Math.sin(a);
    const ax = deg === 180 ? 20 : 200, ay = oy, rr = 28, ar = deg === 180 ? '' :
      `<path d="M${f(ox + rr)},${oy} A${rr},${rr} 0 0 0 ${f(ox + rr * Math.cos(a))},${f(oy - rr * Math.sin(a))}" fill="none" stroke-width="1.6"/>`;
    const mark = deg === 90 ? R(ox, oy, 1, -1) : ar;
    return L(ox, oy, deg === 180 ? 20 : 200, oy) + L(ox, oy, deg === 180 ? 200 : ex, deg === 180 ? oy : ey) + mark +
      P(ox, oy) + T(ox, oy + 20, 'O') + T(deg === 180 ? 14 : 205, oy + 20, deg === 180 ? 'A' : 'B') + T(deg === 180 ? 206 : ex + (ex > 150 ? 12 : 0), deg === 180 ? oy + 20 : ey - 8, deg === 180 ? 'B' : 'A') +
      (deg === 180 ? '' : T(ox + 52, oy - 10, deg + '°', 'font-size="13"'));
  };
  const S = {
    line: () => L(8, 75, 212, 75) + arrow(8, 75, Math.PI) + arrow(212, 75, 0) + P(70, 75, 'A') + P(150, 75, 'B') + T(110, 110, '(AB)'),
    ray: () => L(40, 75, 205, 75) + arrow(205, 75, 0) + P(40, 75, 'A') + P(120, 75, 'B') + T(110, 110, '[AB)'),
    segment: () => L(40, 75, 180, 75) + P(40, 75, 'A') + P(180, 75, 'B') + T(110, 110, '[AB]'),
    midpoint: () => L(30, 75, 190, 75) + P(30, 75, 'A') + P(110, 75, 'M') + P(190, 75, 'B') + tick(30, 75, 110, 75) + tick(110, 75, 190, 75) + T(110, 110, 'AM = MB'),
    parallel: () => L(15, 50, 205, 50) + L(15, 100, 205, 100) + T(190, 40, '(m₁)') + T(190, 120, '(m₂)') + D(110, 50, 110, 100),
    cross: () => L(30, 110, 190, 40) + L(30, 40, 190, 110) + P(110, 75, '') + T(122, 70, 'O'),
    perp: () => L(15, 105, 205, 105) + L(90, 20, 90, 135) + R(90, 105, 1, -1) + T(110, 98, 'O') + T(200, 120, '(m₁)') + T(72, 32, '(m₂)'),
    angle_acute: () => angle(50), angle_right: () => angle(90), angle_obtuse: () => angle(130), angle_straight: () => angle(180),
    square: () => poly([[60, 20], [160, 20], [160, 120], [60, 120]]) + '<rect x="60" y="20" width="100" height="100" fill="none"/>' + D(60, 20, 160, 120) + D(160, 20, 60, 120) +
      R(60, 20, 1, 1) + R(160, 20, -1, 1) + R(160, 120, -1, -1) + R(60, 120, 1, -1) + T(48, 16, 'A') + T(172, 16, 'B') + T(172, 138, 'C') + T(48, 138, 'D') + T(110, 78, 'O', 'font-size="12"') + T(110, 14, 'a'),
    rectangle: () => poly([[30, 30], [190, 30], [190, 110], [30, 110]]) + D(30, 30, 190, 110) + D(190, 30, 30, 110) + R(30, 30, 1, 1) + R(190, 30, -1, 1) + R(190, 110, -1, -1) + R(30, 110, 1, -1) +
      T(110, 22, 'L') + T(206, 74, 'w') + T(18, 26, 'A') + T(202, 26, 'B') + T(202, 128, 'C') + T(18, 128, 'D'),
    triangle_scalene: () => poly([[30, 120], [190, 120], [80, 25]]) + T(24, 138, 'A') + T(196, 138, 'B') + T(80, 18, 'C'),
    triangle_isosceles: () => poly([[30, 120], [190, 120], [110, 25]]) + tick(30, 120, 110, 25) + tick(190, 120, 110, 25) + T(24, 138, 'B') + T(196, 138, 'C') + T(110, 18, 'A'),
    triangle_equilateral: () => poly([[50, 125], [170, 125], [110, 21]]) + tick(50, 125, 170, 125) + tick(50, 125, 110, 21) + tick(170, 125, 110, 21) + T(44, 142, 'B') + T(176, 142, 'C') + T(110, 14, 'A'),
    triangle_right: () => poly([[50, 125], [190, 125], [50, 25]]) + R(50, 125, 1, -1) + T(44, 142, 'A') + T(196, 142, 'B') + T(44, 18, 'C'),
    triangle_obtuse: () => poly([[30, 125], [190, 125], [70, 62]]) + T(24, 142, 'A') + T(196, 142, 'B') + T(70, 54, 'C') + T(92, 92, '>90°', 'font-size="12"'),
    triangle_h: () => poly([[30, 120], [190, 120], [80, 25]]) + D(80, 25, 80, 120) + R(80, 120, 1, -1) + T(24, 138, 'A') + T(196, 138, 'B') + T(80, 18, 'C') + T(110, 138, 'b (القاعدة)') + T(68, 76, 'h'),
    parallelogram: () => poly([[30, 115], [150, 115], [200, 35], [80, 35]]) + D(80, 35, 80, 115) + R(80, 115, 1, -1) + T(24, 132, 'A') + T(156, 132, 'B') + T(208, 32, 'C') + T(76, 28, 'D') + T(90, 78, 'h') + T(90, 132, 'b'),
    rhombus: () => poly([[30, 75], [110, 20], [190, 75], [110, 130]]) + D(30, 75, 190, 75) + D(110, 20, 110, 130) + R(110, 75, 1, -1) + tick(30, 75, 110, 20) + tick(110, 20, 190, 75) + tick(190, 75, 110, 130) + tick(110, 130, 30, 75) +
      T(20, 72, 'A') + T(110, 14, 'B') + T(202, 72, 'C') + T(110, 146, 'D') + T(124, 70, 'O', 'font-size="12"'),
    trapezoid: () => poly([[20, 120], [200, 120], [150, 35], [70, 35]]) + D(70, 35, 70, 120) + R(70, 120, 1, -1) + T(14, 136, 'A') + T(206, 136, 'B') + T(158, 28, 'C') + T(62, 28, 'D') + T(110, 28, 'b') + T(110, 138, 'B (القاعدة الكبرى)') + T(58, 82, 'h'),
    trapezoid_right: () => poly([[20, 120], [200, 120], [150, 35], [20, 35]]) + R(20, 120, 1, -1) + R(20, 35, 1, 1) + T(14, 136, 'A') + T(206, 136, 'B') + T(158, 28, 'C') + T(14, 28, 'D') + T(85, 28, 'b') + T(110, 138, 'B'),
    circle: () => '<circle cx="110" cy="75" r="55" fill="rgba(46,125,90,.12)"/>' + L(55, 75, 165, 75) + P(110, 75, '') + T(110, 92, 'O') + T(140, 68, 'r') + T(80, 68, 'r') + T(110, 11, 'd = 2 × r', 'font-size="12"'),
    cube: () => D(80, 20, 80, 100) + D(80, 100, 160, 100) + D(40, 135, 80, 100) + poly([[40, 55], [120, 55], [120, 135], [40, 135]]) + L(40, 55, 80, 20) + L(120, 55, 160, 20) + L(80, 20, 160, 20) + L(160, 20, 160, 100) + L(120, 135, 160, 100) + T(80, 150, 'a'),
    cuboid: () => D(80, 15, 80, 95) + D(80, 95, 190, 95) + D(30, 130, 80, 95) + poly([[30, 55], [140, 55], [140, 130], [30, 130]]) + L(30, 55, 80, 15) + L(140, 55, 190, 15) + L(80, 15, 190, 15) + L(190, 15, 190, 95) + L(140, 130, 190, 95) +
      T(85, 148, 'L') + T(176, 120, 'w') + T(18, 95, 'h'),
    cylinder: () => `<ellipse cx="110" cy="35" rx="55" ry="15" fill="rgba(46,125,90,.18)"/>` + L(55, 35, 55, 115) + L(165, 35, 165, 115) + `<path d="M55,115 A55,15 0 0 0 165,115" fill="none"/><path d="M55,115 A55,15 0 0 1 165,115" fill="none" stroke-dasharray="5 4" opacity=".75"/>` +
      D(110, 35, 165, 35) + D(110, 35, 110, 115) + T(140, 28, 'r') + T(122, 78, 'h', 'text-anchor="start"'),
    sphere: () => '<circle cx="110" cy="75" r="60" fill="rgba(46,125,90,.12)"/><ellipse cx="110" cy="75" rx="60" ry="16" fill="none" stroke-dasharray="5 4" opacity=".75"/>' + L(110, 75, 170, 75) + P(110, 75, '') + T(110, 95, 'O') + T(145, 68, 'r')
  };

  const MAP_PTS = [[-17.05,21.34],[-13.0,21.34],[-13.0,23.45],[-12.0,23.45],[-12.0,26.0],[-8.67,27.29],[-8.67,25.0],[-4.83,24.99],[-5.6,16.5],[-5.3,15.4],[-8.0,15.2],[-10.6,15.5],[-11.5,15.6],[-12.2,14.75],[-14.3,16.6],[-16.5,16.07],[-16.3,17.5],[-16.2,19.3],[-16.6,20.3],[-17.05,20.8]];
  const mx = lon => (lon + 17.5) * 15 + 6, my = lat => (27.8 - lat) * 15 + 6;
  const CITY = [['نواكشوط', -15.98, 18.09], ['نواذيبو', -17.03, 20.93], ['أطار', -13.05, 20.52], ['ازويرات', -12.48, 22.73], ['كيفة', -11.4, 16.62], ['النعمة', -7.26, 16.62], ['روصو', -15.8, 16.5], ['تجكجة', -11.43, 18.56]];
  const mapPoly = () => `<polygon points="${MAP_PTS.map(q => f(mx(q[0])) + ',' + f(my(q[1]))).join(' ')}" fill="rgba(46,125,90,.14)"/>`;
  const cities = list => CITY.filter(c => !list || list.includes(c[0])).map(c => P(mx(c[1]), my(c[2]), '').replace(/<text.*$/, '') + (c[1] < -15 ? T(mx(c[1]) + 6, my(c[2]) + 3, c[0], 'font-size="9.5" text-anchor="start"') : T(mx(c[1]), my(c[2]) - 6, c[0], 'font-size="9.5"'))).join('');
  const compass = (x, y) => L(x, y + 14, x, y - 14, 'stroke-width="1.6"') + L(x - 14, y, x + 14, y, 'stroke-width="1.6"') + arrow(x, y - 14, -Math.PI / 2) + T(x, y - 18, 'ش', 'font-size="11"') + T(x, y + 27, 'ج', 'font-size="11"') + T(x + 20, y + 4, 'ق', 'font-size="11"') + T(x - 20, y + 4, 'غ', 'font-size="11"');
  const SZ = { mauritania: [240, 215], mauritania_cities: [240, 215], map_scale: [240, 140], compass: [200, 200], numberline: [260, 90] };
  S.mauritania = () => mapPoly() + compass(210, 40) + T(120, 14, 'موريتانيا', 'font-size="12"');
  S.mauritania_cities = () => mapPoly() + cities() + compass(210, 40) + T(120, 14, 'موريتانيا (رسم تقريبي)', 'font-size="11"');
  S.map_scale = () => L(30, 50, 210, 50, 'stroke-width="2.5"') + P(30, 50, 'A') + P(210, 50, 'B') + T(120, 40, 'على الخريطة: 6 سم', 'font-size="12"') +
    L(30, 70, 30, 90) + L(210, 70, 210, 90) + L(30, 80, 210, 80, 'stroke-dasharray="4 3"') + T(120, 104, 'في الواقع: 600 كم', 'font-size="12"') + T(120, 126, 'السلم = (على الخريطة) ÷ (الحقيقية)', 'font-size="11"');
  S.compass = () => L(100, 30, 100, 170, 'stroke-width="2"') + L(30, 100, 170, 100, 'stroke-width="2"') + arrow(100, 30, -Math.PI / 2) + `<circle cx="100" cy="100" r="62" fill="none" stroke-width="1" opacity=".5"/>` + T(100, 20, 'الشمال (ش)') + T(100, 190, 'الجنوب (ج)') + T(172, 96, 'شرق', 'text-anchor="start"') + T(28, 96, 'غرب', 'text-anchor="end"');
  S.numberline = () => L(15, 45, 245, 45) + arrow(245, 45, 0) + [0, 1, 2, 3, 4].map(i => L(30 + i * 50, 38, 30 + i * 50, 52) + T(30 + i * 50, 70, String(i))).join('') + L(30, 45, 80, 45, 'stroke-width="4" opacity=".5"');
  return (key, cap) => {
    const g = S[key]; if (!g) return '';
    const [vw, vh] = SZ[key] || [W, H];
    return `<figure style="margin:12px 0;text-align:center"><svg viewBox="0 0 ${vw} ${vh}" width="100%" style="max-width:${vw > 230 ? 340 : 300}px;color:var(--green-d)" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" role="img" aria-label="${esc(cap || key)}" direction="ltr">${g()}</svg>${cap ? `<figcaption style="font-size:15px;color:#555">${esc(cap)}</figcaption>` : ''}</figure>`;
  };
})();

/* نص رياضي: الكسر {3/5} أو {أ+ب/ج}، والأس a^2 */
function rich(t) {
  return esc(t)
    .replace(/\{([^{}\/]+)\/([^{}\/]+)\}/g, (m, a, b) => `<span dir="auto" style="display:inline-flex;flex-direction:column;vertical-align:middle;text-align:center;margin:0 3px;font-size:.92em;line-height:1.25"><span style="border-bottom:1.5px solid currentColor;padding:0 4px">${a.trim()}</span><span style="padding:0 4px">${b.trim()}</span></span>`)
    .replace(/\^([0-9a-zA-Z]+)/g, '<sup>$1</sup>')
    /* أرقام لاتينية مفصولة بمسافات (12 000) تبقى بترتيبها الصحيح داخل النص العربي */
    .split(/(<[^>]+>|&#?\w+;)/).map(x => (x.startsWith('<') || x.startsWith('&')) ? x : x.replace(/[\d(][\d\s.,()+\-−×÷=<>%\u00a0]*[\d)%]/g, m => `<span dir="ltr" style="unicode-bidi:isolate;white-space:nowrap">${m.replace(/\s+/g, ' ')}</span>`)).join('');
}
/* نص سؤال: يسمح بسطر رسم [[شكل: key | تعليق]] في بدايته أو نهايته */
function richQ(t) {
  let figs = '';
  const rest = String(t || '').replace(/\[\[\s*(?:شكل|رسم|خريطة)\s*[:：]\s*([a-z_]+)\s*(?:\|\s*(.*?))?\s*\]\]/gi, (m, k, c) => { figs += GEO(k.toLowerCase(), c || ''); return ''; });
  return rich(rest.trim()) + figs;
}

/* سطر معادلة داخل بطاقة القاعدة: التسمية بالعربية يميناً والمعادلة الرياضية متصلة من اليسار إلى اليمين */
function fcLine(x) {
  const AR = /[\u0600-\u06FF]/, nf = t => t.replace(/\{[^{}]*\}/g, ''), i = x.indexOf(' = ');
  if (!AR.test(nf(x))) return `<div class="fc-line" dir="ltr">${rich(x)}</div>`;
  if (i > 0 && AR.test(x.slice(0, i)) && !AR.test(nf(x.slice(i + 3))))
    return `<div class="fc-line" dir="rtl">${rich(x.slice(0, i))} = <span dir="ltr" style="unicode-bidi:isolate">${rich(x.slice(i + 3))}</span></div>`;
  return `<div class="fc-line" dir="rtl">${rich(x)}</div>`;
}
function cellHtml(c) {   // خلية رياضية بلا عربية (كسور، معادلات) تُعرض من اليسار إلى اليمين
  return /[\u0600-\u06FF]/.test(c.replace(/\{[^{}]*\}/g, '')) ? rich(c) : `<span dir="ltr" style="unicode-bidi:isolate">${rich(c)}</span>`;
}
function fmtSummary(t) {
  let out = '', inUl = false, tbl = null, box = null;
  const endTbl = () => {
    if (!tbl) return;
    const rows = tbl.filter(r => !r.every(c => /^:?-{2,}:?$/.test(c)));
    const [h, ...b] = rows;
    out += '<div class="tbl-wrap"><table class="tbl"><thead><tr>' + h.map(c => `<th>${rich(c)}</th>`).join('') + '</tr></thead><tbody>' +
      b.map(r => '<tr>' + r.map(c => `<td>${cellHtml(c)}</td>`).join('') + '</tr>').join('') + '</tbody></table></div>';
    tbl = null;
  };
  const lat = x => (!/[\u0600-\u06FF]/.test(x) && /[A-Za-zÀ-ÿ]/.test(x)) ? ' dir="ltr" style="text-align:left"' : '';
  const endBox = () => { if (box) { out += `<div class="rule">${box.map(x => `<p${lat(x)}>${rich(x)}</p>`).join('')}</div>`; box = null; } };
  for (const raw of String(t || '').split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('|')) {
      if (inUl) { out += '</ul>'; inUl = false; } endBox();
      (tbl = tbl || []).push(l.replace(/^\||\|$/g, '').split('|').map(c => c.trim()));
      continue;
    }
    endTbl();
    if (/^>\s?/.test(l)) { if (inUl) { out += '</ul>'; inUl = false; } (box = box || []).push(l.replace(/^>\s?/, '')); continue; }
    endBox();
    if (/^[-•*]\s/.test(l)) { if (!inUl) { out += '<ul>'; inUl = true; } out += `<li${lat(l)}>${rich(l.slice(2))}</li>`; continue; }
    if (inUl) { out += '</ul>'; inUl = false; }
    if (!l) continue;
    const fm = l.match(/^\[\[\s*(قاعدة|حل)\s*[:：]\s*(.+?)\s*\|\s*(.+?)\s*\]\]$/);
    if (fm) { out += `<div class="fcard"><div class="fc-tag">${fm[1] === 'حل' ? 'الحل ✍' : 'أتذكّر ⬅'}</div><div class="fc-title">${rich(fm[2])}</div>${fm[3].split(';').map(x => x.trim()).filter(Boolean).map(fcLine).join('')}</div>`; continue; }
    const gm = l.match(/^\[\[\s*(?:شكل|رسم|خريطة)\s*[:：]\s*([a-z_]+)\s*(?:\|\s*(.*?))?\s*\]\]$/i);
    if (gm) { out += GEO(gm[1].toLowerCase(), gm[2] || ''); continue; }
    out += l.startsWith('# ') ? `<h3${lat(l)}>${rich(l.slice(2))}</h3>` : `<p${lat(l)}>${rich(l)}</p>`;
  }
  endTbl(); endBox();
  return out + (inUl ? '</ul>' : '');
}

async function pageLesson(id) {
  const ls = await q(sb.from('lessons').select('*, subjects(id,name,level_id), fields(id,name,kind)').eq('id', id).single());
  const backHref = ls.fields ? `#/field/${ls.fields.id}` : `#/fields/${ls.subjects.id}`;
  let img = '';
  if (ls.image_path) {
    try { img = `<img class="lesson-img" draggable="false" alt="" src="${await privateImage('lesson-images', ls.image_path)}">`; }
    catch (e) { console.warn(e); }
  }
  $app.innerHTML = `
    <div class="crumbs"><a href="#/">الرئيسية</a> › <a href="#/level/${ls.subjects.level_id}">المواد</a> › <a href="#/subject/${ls.subjects.id}">${esc(ls.subjects.name)}</a>${ls.fields ? ` › <a href="${backHref}">${esc(ls.fields.name)}</a>` : ''}</div>
    <h1>${esc(ls.title)}</h1>
    ${img}
    <div class="summary">${fmtSummary(ls.summary)}</div>
    ${ls.fields && ls.fields.kind === 'models' ? '' : `<a class="btn btn-block" style="margin-top:16px" href="#/quiz/${ls.id}">📝 اختبر نفسك</a>`}
    <a class="btn btn-line btn-block" style="margin-top:10px" href="${backHref}">الرجوع إلى الدروس</a>`;
}

/* ---------- اختبارات المادة ---------- */
async function pageSolvedExams(id) { return pageExams(id, 'solved'); }
async function pageExams(id, kind = 'normal') {
  const sj = await q(sb.from('subjects').select('*, levels(id,name)').eq('id', id).single());
  const exams = (await q(sb.from('exams').select('id,title,description,hidden,sort').eq('subject_id', id).eq('kind', kind).order('sort').order('created_at'))).filter(e => !e.hidden);
  let best = {};
  if (exams.length && S.user) {
    const rs = await q(sb.from('exam_results').select('exam_id,score_pct').eq('user_id', S.user.id).in('exam_id', exams.map(e => e.id)));
    rs.forEach(r => { best[r.exam_id] = Math.max(best[r.exam_id] ?? 0, r.score_pct); });
  }
  $app.innerHTML = `
    <div class="crumbs"><a href="#/">الرئيسية</a> › <a href="#/level/${sj.levels.id}">${esc(sj.levels.name)}</a> › <a href="#/subject/${sj.id}">${esc(sj.name)}</a> › ${kind === 'solved' ? `<a href="#/solved/${sj.id}">تمارين محلولة</a> › اختبارات التمارين` : 'الاختبارات'}</div>
    <h1>📝 ${kind === 'solved' ? 'اختبارات التمارين المحلولة' : 'اختبارات'} ${esc(sj.name)}</h1>
    ${exams.length ? `<div class="list">${exams.map((e, i) => `
      <a class="row" href="#/exam/${e.id}"><span class="num">${i + 1}</span>
      <span class="grow">${esc(e.title)}${e.description ? `<br><small class="muted">${esc(e.description)}</small>` : ''}</span>
      ${best[e.id] != null ? `<span class="badge b-green">${best[e.id]}%</span>` : ''}</a>`).join('')}</div>`
      : '<div class="notice n-info">لا توجد اختبارات في هذه المادة بعد.</div>'}
    <a class="btn btn-line btn-block" style="margin-top:14px" href="#/${kind === 'solved' ? 'solved' : 'subject'}/${sj.id}">الرجوع</a>`;
}

async function pageExam(id) {
  const ex = await q(sb.from('exams').select('id,title,subject_id,kind').eq('id', id).single());
  return runQuiz({ id, title: ex.title, get: 'get_exam', submit: 'submit_exam', arg: 'p_exam',
    back: `#/${ex.kind === 'solved' ? 'solvedexams' : 'exams'}/${ex.subject_id}`, backText: 'العودة للاختبارات', self: `#/exam/${id}`, head: 'اختبار: ', empty: 'لا توجد أسئلة في هذا الاختبار بعد.' });
}

/* ---------- الامتحانات: خمسة خيارات، قد تكون 1 إلى 5 منها صحيحة، بمؤقت ---------- */
let contestTimer = null;
async function pageContest(id) {
  const c = await q(sb.from('contests').select('*').eq('id', id).single());
  const back = `#/level/${c.level_id}`;
  $app.innerHTML = `<div class="crumbs"><a href="${back}">← العودة للمستوى</a></div>
    <h1>🏆 ${esc(c.title)}</h1>
    <div class="card">${c.description ? esc(c.description) + '<br>' : ''}
      ⏱ المدة: <b>${c.duration_min} دقيقة</b>${c.num_questions ? `<br>عدد الأسئلة: <b>${c.num_questions}</b>` : ''}<br>
      لكل سؤال خمسة خيارات، وقد يكون صحيحاً منها خيار واحد أو أكثر (حتى الخمسة).<br>
      التنقيط بطريقة اللجنة الوطنية للمسابقات: كل خيار صحيح تختاره يُضيف نقطة، وكل خيار خاطئ تختاره يُنقص نقطة، ولا تقل نقطة السؤال عن صفر. المعدل من 20.<br>
      عند انتهاء الوقت يُرسَل الامتحان تلقائياً.</div>
    <button class="btn-block" id="cstart" style="margin-top:12px">ابدأ الامتحان</button>`;
  $('#cstart').onclick = () => startContest(c, back);
}
async function startContest(c, back) {
  const { data: qs, error } = await sb.rpc('get_contest', { p_contest: c.id });
  if (error) return toast('تعذّر التحميل: ' + error.message);
  if (!qs.length) { $app.innerHTML = `<div class="notice n-info">لا توجد أسئلة في هذا الامتحان بعد.</div><a class="btn btn-light" href="${back}">رجوع</a>`; return; }
  const opts = o => (Array.isArray(o) ? o : []);
  let lastSubj = null;
  $app.innerHTML = `
    <div id="ctimer" style="position:sticky;top:0;z-index:5;background:var(--green-d,#1f6b4a);color:#fff;padding:8px 12px;border-radius:10px;text-align:center;font-weight:800;font-size:20px;margin-bottom:10px"></div>
    <h1>${esc(c.title)}</h1>
    <form id="quiz">
      ${qs.map((x, i) => { const hd = x.subject && x.subject !== lastSubj ? `<h2>${esc(x.subject)}</h2>` : ''; lastSubj = x.subject;
        return hd + `<div class="q"><div class="qt">${i + 1}. ${richQ(x.question)}</div>
          ${opts(x.options).map((o, j) => `<label class="opt"><input type="checkbox" name="q${i}" value="${j}"><span>${rich(o)}</span></label>`).join('')}</div>`; }).join('')}
      <button class="btn-block" type="submit">إنهاء الامتحان</button>
    </form>`;
  let done = false, end = Date.now() + c.duration_min * 60000;
  const tick = () => {
    const left = Math.max(0, Math.round((end - Date.now()) / 1000));
    const el = $('#ctimer'); if (!el) { clearInterval(contestTimer); return; }
    el.textContent = '⏱ ' + String(Math.floor(left / 60)).padStart(2, '0') + ':' + String(left % 60).padStart(2, '0');
    if (left <= 60) el.style.background = '#b3261e';
    if (left === 0) { clearInterval(contestTimer); submit(true); }
  };
  clearInterval(contestTimer); contestTimer = setInterval(tick, 1000); tick();
  const submit = async auto => {
    if (done) return;
    if (!auto && !confirm('هل تريد إنهاء الامتحان وإرسال إجاباتك؟')) return;
    done = true; clearInterval(contestTimer);
    const answers = {};
    qs.forEach((x, i) => { answers[x.id] = [...document.querySelectorAll(`input[name=q${i}]:checked`)].map(v => Number(v.value)); });
    const { data, error } = await sb.rpc('submit_contest', { p_contest: c.id, p_ids: qs.map(x => x.id), p_answers: answers });
    if (error) { done = false; toast('تعذّر التصحيح: ' + error.message); return; }
    showContestResult(c, qs, data, opts, back, auto);
  };
  $('#quiz').addEventListener('submit', e => { e.preventDefault(); submit(false); });
}
function showContestResult(c, qs, res, opts, back, auto) {
  const [label, cls] = levelLabel(res.score_pct);
  const det = Object.fromEntries(res.details.map(d => [d.id, d]));
  const on20 = res.avg20 != null ? res.avg20 : Math.round(res.score_pct / 5 * 100) / 100;
  window.scrollTo(0, 0);
  $app.innerHTML = `
    <h1>نتيجة: ${esc(c.title)}</h1>
    ${auto ? '<div class="notice n-info">انتهى الوقت فأُرسل الامتحان تلقائياً.</div>' : ''}
    <div class="score ${cls}"><div class="pct">${res.score_pct}%</div>
      <div style="font-size:22px;font-weight:800">المستوى: ${label}</div>
      <div>العلامة: ${on20} / 20</div>
      <div>النقاط: ${res.points} من ${res.total} · ${res.correct} سؤالاً كاملاً</div>
      <div class="bar"><i style="width:${res.score_pct}%"></i></div></div>
    <a class="btn btn-block" href="#/contest/${c.id}" onclick="route()">إعادة الامتحان</a>
    <a class="btn btn-line btn-block" style="margin-top:10px" href="${back}">العودة للمستوى</a>
    <h2>مراجعة الإجابات</h2>
    ${qs.map((x, i) => { const d = det[x.id] || { chosen: [], correct: [] };
      return `<div class="q"><div class="qt">${i + 1}. ${richQ(x.question)}</div>
        ${opts(x.options).map((o, j) => { const ok = d.correct.includes(j), ch = d.chosen.includes(j);
          const k = ok ? 'ok' : (ch ? 'no' : '');
          return `<div class="opt ${k}">${ok ? '✔' : ch ? '✘' : '○'} <span>${rich(o)}</span>${ok && !ch ? ' <small>(صحيح لم تختره)</small>' : ''}</div>`; }).join('')}</div>`; }).join('')}`;
}

/* ---------- الاختبار QCM ---------- */
const levelLabel = p => p >= 85 ? ['ممتاز', 's-great'] : p >= 70 ? ['جيد', 's-good'] : p >= 50 ? ['متوسط', 's-mid'] : ['ضعيف', 's-low'];

async function pageQuiz(id) {
  const ls = await q(sb.from('lessons').select('id,title').eq('id', id).single());
  return runQuiz({ id, title: ls.title, get: 'get_quiz', submit: 'submit_quiz', arg: 'p_lesson',
    back: `#/lesson/${id}`, backText: 'العودة للدرس', self: `#/quiz/${id}`, head: 'اختبار: ', empty: 'لا يوجد اختبار لهذا الدرس بعد.' });
}

async function runQuiz(c) {
  const id = c.id, ls = { title: c.title };
  const { data: qs, error } = await sb.rpc(c.get, { [c.arg]: id });
  if (error) throw error;
  if (!qs.length) {
    $app.innerHTML = `<h1>${esc(ls.title)}</h1><div class="notice n-info">${c.empty}</div>
      <a class="btn btn-light" href="${c.back}">${c.backText}</a>`;
    return;
  }
  const opts = o => (Array.isArray(o) ? o : []);
  $app.innerHTML = `
    <div class="crumbs"><a href="${c.back}">← ${c.backText}</a></div>
    <h1>${c.head}${esc(ls.title)}</h1>
    <form id="quiz">
      ${qs.map((x, i) => `
        <div class="q"><div class="qt">${i + 1}. ${richQ(x.question)}</div>
          ${opts(x.options).map((o, j) => `<label class="opt"><input type="radio" name="q${i}" value="${j}"><span>${rich(o)}</span></label>`).join('')}
        </div>`).join('')}
      <button class="btn-block" type="submit">إنهاء الاختبار</button>
    </form>`;

  $('#quiz').addEventListener('submit', async e => {
    e.preventDefault();
    const answers = {}; let missing = 0;
    qs.forEach((x, i) => {
      const v = $(`input[name=q${i}]:checked`);
      if (v) answers[x.id] = Number(v.value); else missing++;
    });
    if (missing && !confirm(`لم تُجب عن ${missing} سؤال. هل تريد الإنهاء؟`)) return;
    const btn = e.submitter; btn.disabled = true;
    const { data, error } = await sb.rpc(c.submit, { [c.arg]: id, p_answers: answers });
    if (error) { toast('تعذّر التصحيح: ' + error.message); btn.disabled = false; return; }
    showResult(c, ls, qs, data, opts);
  });
}
function showResult(c, ls, qs, res, opts) {
  const [label, cls] = levelLabel(res.score_pct);
  const det = Object.fromEntries(res.details.map(d => [d.id, d]));
  window.scrollTo(0, 0);
  $app.innerHTML = `
    <h1>نتيجة: ${esc(ls.title)}</h1>
    <div class="score ${cls}"><div class="pct">${res.score_pct}%</div>
      <div style="font-size:22px;font-weight:800">المستوى: ${label}</div>
      <div>${res.correct} من ${res.total} إجابة صحيحة</div>
      <div class="bar"><i style="width:${res.score_pct}%"></i></div></div>
    <a class="btn btn-block" href="${c.self}" onclick="route()">إعادة الاختبار</a>
    <a class="btn btn-line btn-block" style="margin-top:10px" href="${c.back}">${c.backText}</a>
    <h2>مراجعة الإجابات</h2>
    ${qs.map((x, i) => {
      const d = det[x.id];
      return `<div class="q"><div class="qt">${i + 1}. ${richQ(x.question)}</div>
        ${opts(x.options).map((o, j) => {
          const c = j === d.correct_index ? 'ok' : (j === d.chosen ? 'no' : '');
          return `<div class="opt ${c}">${c === 'ok' ? '✔' : c === 'no' ? '✘' : '○'} <span>${rich(o)}</span></div>`;
        }).join('')}</div>`;
    }).join('')}`;
}

/* ---------- حسابي ---------- */
async function pageMe() {
  if (!S.user) { S.after = '#/me'; return go('#/login'); }
  const [subs, pays, rs0, xs] = await Promise.all([
    q(sb.from('subscriptions').select('*, levels(name)').eq('user_id', S.user.id).order('ends_at', { ascending: false })),
    q(sb.from('payments').select('*, levels(name)').eq('user_id', S.user.id).order('created_at', { ascending: false }).limit(10)),
    q(sb.from('results').select('*, lessons(title)').eq('user_id', S.user.id).order('created_at', { ascending: false }).limit(10)),
    q(sb.from('exam_results').select('*, exams(title)').eq('user_id', S.user.id).order('created_at', { ascending: false }).limit(10))
  ]);
  const rs = [...rs0.map(r => ({ ...r, title: r.lessons?.title || 'درس' })), ...xs.map(r => ({ ...r, title: 'اختبار: ' + (r.exams?.title || '') }))]
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 10);
  const now = Date.now();
  const st = { pending: ['قيد المراجعة', 'b-amber'], approved: ['مقبول', 'b-green'], rejected: ['مرفوض', 'b-red'] };
  $app.innerHTML = `
    <h1>حسابي <span class="small muted" style="font-size:12px;font-weight:400">إصدار التطبيق 29</span></h1>
    <div class="card"><b>${esc(S.profile?.full_name)}</b><br><span class="muted">${/[A-Za-z]/.test(S.profile?.phone || '') ? (isTeacher() ? 'رقم الدخول' : 'رقم الطالب') + ': <b dir="ltr" style="user-select:all">' + esc(S.profile.phone) + '</b>' : esc(S.profile?.phone)}${S.profile?.email ? ' · ' + esc(S.profile.email) : ''}</span></div>
    ${isStudent() ? '<div style="display:flex;gap:8px;margin:10px 0"><a class="btn btn-light" style="flex:1;text-align:center" href="#/homework">📝 واجباتي</a><a class="btn btn-light" style="flex:1;text-align:center" href="#/teachers">👩‍🏫 معلميّ</a></div>' : ''}
    ${isTeacher() ? '<a class="btn btn-light btn-block" style="text-align:center;margin:10px 0" href="#/teacher">👩‍🏫 لوحة المعلم</a>' : ''}
    <h2>📴 العمل بلا إنترنت</h2>
    <div class="card" id="offcard"><div id="offstat" class="muted">${esc(OFF.status() || '')}</div>
      <div id="offlist" style="margin:8px 0">${OFF.packsInfo().map(p => `<div>${p.ok ? '✔' : '⚠'} ${esc(p.name || 'مستوى')} — ${p.ok ? 'جاهز حتى ' + fmtDate(new Date(p.until).toISOString()) : 'يحتاج اتصالاً لتجديد الصلاحية'}</div>`).join('') || '<div class="muted">لم يُحمَّل شيء بعد. اتصل بالإنترنت وسيُحمَّل المحتوى تلقائياً.</div>'}</div>
      <button class="btn-line btn-block" id="offsync" ${OFF.isOffline() ? 'disabled' : ''}>🔄 تحديث المحتوى الآن</button></div>
    <h2>اشتراكاتي</h2>
    ${subs.length ? `<div class="list">${subs.map(s => {
      const on = new Date(s.ends_at).getTime() > now;
      return `<a class="row" href="#/level/${s.level_id}"><span class="grow">${esc(s.levels?.name)}<br><small class="muted">حتى ${fmtDate(s.ends_at)}</small></span>
        <span class="badge ${on ? 'b-green' : 'b-gray'}">${on ? 'ساري' : 'منتهٍ'}</span></a>`;
    }).join('')}</div>` : '<div class="notice n-info">لا توجد اشتراكات بعد.</div>'}
    <h2>طلبات الدفع</h2>
    ${pays.length ? `<div class="list">${pays.map(p => `<div class="row"><span class="grow">${esc(p.levels?.name)} — ${esc(p.plan_name)}<br>
      <small class="muted">${fmtDate(p.created_at)}${p.reject_reason ? ' · ' + esc(p.reject_reason) : ''}</small></span>
      <span class="badge ${st[p.status][1]}">${st[p.status][0]}</span></div>`).join('')}</div>` : '<div class="muted">—</div>'}
    <h2>آخر نتائجي</h2>
    ${rs.length ? `<div class="list">${rs.map(r => `<div class="row"><span class="grow">${esc(r.title)}<br><small class="muted">${fmtDate(r.created_at)}</small></span>
      <span class="badge b-green">${r.score_pct}% · ${levelLabel(r.score_pct)[0]}</span></div>`).join('')}</div>` : '<div class="muted">—</div>'}`;
  $('#offsync')?.addEventListener('click', async () => { $('#offsync').disabled = true; await OFF.sync(); route(); });
}

/* ---------- الدخول والتسجيل ---------- */
const PHONE_DOMAIN = 'mulakhasati.app';
function normPhone(v) {
  let d = String(v || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('222')) d = d.slice(3);
  return d;
}
const phoneEmail = d => `u${d}@${PHONE_DOMAIN}`;
const authErr = m => /fetch|network/i.test(m) ? 'تحتاج إنترنت لتسجيل الدخول أول مرة' : /Invalid login/i.test(m) ? 'رقم الهاتف أو كلمة المرور غير صحيحة'
  : /already registered/i.test(m) ? 'رقم الهاتف مسجّل من قبل، سجّل الدخول'
  : /at least 6/i.test(m) ? 'كلمة المرور قصيرة (6 أحرف على الأقل)'
  : /not confirmed/i.test(m) ? 'الحساب غير مفعّل، تواصل مع المدير'
  : /Database error/i.test(m) ? 'تعذّر إنشاء الحساب، تحقّق من البيانات'
  : /rate limit/i.test(m) ? 'محاولات كثيرة، انتظر قليلاً ثم أعد المحاولة' : m;

/* ---------- رقم الطالب: رمز عشوائي يغني عن الهاتف وكلمة المرور ---------- */
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genCode() {
  for (;;) {
    const b = crypto.getRandomValues(new Uint8Array(10));
    const c = [...b].map(x => CODE_ABC[x & 31]).join('');
    if (/[A-Z]/.test(c) && /[2-9]/.test(c)) return c;
  }
}
const fmtCode = c => c.slice(0, 5) + '-' + c.slice(5);
function normCode(v) {
  return String(v || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).toUpperCase().replace(/[^A-Z0-9]/g, '');
}
const codeEmail = c => `u${c.toLowerCase()}@${PHONE_DOMAIN}`;
const isCodeLike = v => /[A-Za-z]/.test(String(v || '')) && !String(v).includes('@');

async function pageAuth(mode = 'login') {
  if (S.user) return go(S.after || '#/');
  const tabs = `<div class="tabs"><a href="#/login" class="${mode === 'login' || mode === 'phone' ? 'on' : ''}">دخول</a>
    <a href="#/login/signup" class="${mode === 'signup' ? 'on' : ''}">حساب جديد</a></div>`;
  if (mode === 'forgot') {
    $app.innerHTML = `<h1>نسيت رقم الطالب؟</h1>
      <div class="notice n-info">تواصل مع المدير وأعطه اسمك، وسيعطيك رقمك من جديد. وإن كان لك حساب برقم هاتف فادخل منه وغيّر كلمة المرور.</div>
      <p><a href="#/login">رجوع</a></p>`;
    return;
  }
  if (mode === 'signup') {
    let role = 'student';
    $app.innerHTML = `<h1>إنشاء حساب</h1>${tabs}
      <form id="af">
        <label>أنا</label>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn-sm" id="rl-s" style="flex:1;padding:12px 6px">👨‍👩‍👧 طالب / ولي أمر</button>
          <button type="button" class="btn-line btn-sm" id="rl-t" style="flex:1;padding:12px 6px">👩‍🏫 معلم</button>
        </div>
        <label id="lnm">اسم الطالب</label><input type="text" id="nm" required autocomplete="name">
        <div id="tf" style="display:none">
          <label>المدرسة</label><input type="text" id="sc" maxlength="120">
          <label>المادة التي تدرّسها</label><input type="text" id="sj" maxlength="80" placeholder="مثال: الرياضيات">
        </div>
        <div class="notice n-info" id="rlnote" style="margin-top:12px">🔒 لا نطلب رقم هاتف ولا بريداً. سيعطيك التطبيق <b>رقم الطالب</b> الخاص بك، تدخل به في أي وقت.</div>
        <button class="btn-block" style="margin-top:14px">إنشاء الحساب</button>
      </form>`;
    const setRole = r => {
      role = r;
      $('#rl-s').className = r === 'student' ? 'btn-sm' : 'btn-line btn-sm';
      $('#rl-t').className = r === 'teacher' ? 'btn-sm' : 'btn-line btn-sm';
      $('#lnm').textContent = r === 'teacher' ? 'اسمك الكامل' : 'اسم الطالب';
      $('#tf').style.display = r === 'teacher' ? 'block' : 'none';
      $('#rlnote').innerHTML = r === 'teacher'
        ? '👩‍🏫 سيُنشأ لك حساب معلم و<b>رقم معلم</b> تعطيه لأولياء الأمور. يُفعَّل الحساب بعد اعتماد المدير.'
        : '🔒 لا نطلب رقم هاتف ولا بريداً. سيعطيك التطبيق <b>رقم الطالب</b> الخاص بك، تدخل به في أي وقت.';
    };
    $('#rl-s').onclick = () => setRole('student');
    $('#rl-t').onclick = () => setRole('teacher');
    $('#af').onsubmit = async e => {
      e.preventDefault();
      const btn = e.submitter; btn.disabled = true;
      const name = $('#nm').value.trim();
      if (name.length < 2) { btn.disabled = false; return toast(role === 'teacher' ? 'اكتب اسمك' : 'اكتب اسم الطالب'); }
      let code, tcode = '', res;
      for (let i = 0; i < 4; i++) {
        code = genCode();
        const data = { full_name: name, phone: fmtCode(code), contact_email: '' };
        if (role === 'teacher') { tcode = genTeacherCode(); Object.assign(data, { role: 'teacher', school: $('#sc').value.trim(), teacher_subject: $('#sj').value.trim(), teacher_code: tcode }); }
        res = await sb.auth.signUp({ email: codeEmail(code), password: code, options: { data } });
        if (!res.error || !/already registered|database error|duplicate/i.test(res.error.message)) break;
      }
      if (res.error) { btn.disabled = false; return toast(authErr(res.error.message)); }
      if (!res.data.session) { btn.disabled = false; return toast('الحساب يحتاج تفعيلاً من المدير'); }
      S.newCode = code; S.newTeacher = tcode || null;
      await loadSession(); renderNav(); go('#/code');
    };
    return;
  }
  if (mode === 'login') {
    $app.innerHTML = `<h1>تسجيل الدخول</h1>${tabs}
      <form id="af">
        <label>رقم الطالب</label><input type="text" id="cd" required dir="ltr" autocomplete="off" autocapitalize="characters" placeholder="XXXXX-XXXXX" style="text-align:center;font-size:20px;letter-spacing:2px">
        <button class="btn-block" style="margin-top:14px">دخول</button>
      </form>
      <p><a href="#/login/forgot">نسيت رقم الطالب؟</a></p>
      <p class="small muted"><a href="#/login/phone">عندي حساب سابق برقم هاتف وكلمة مرور</a></p>`;
    $('#af').onsubmit = async e => {
      e.preventDefault();
      const btn = e.submitter; btn.disabled = true;
      const code = normCode($('#cd').value);
      if (code.length < 8) { btn.disabled = false; return toast('اكتب رقم الطالب كاملاً'); }
      const res = await sb.auth.signInWithPassword({ email: codeEmail(code), password: code });
      if (res.error) { btn.disabled = false; return toast(/Invalid login/i.test(res.error.message) ? 'رقم الطالب غير صحيح، تأكد منه' : authErr(res.error.message)); }
      await loadSession(); renderNav();
      const to = S.after || (S.profile?.role === 'teacher' ? '#/teacher' : '#/'); S.after = null; go(to);
    };
    return;
  }
  // mode === 'phone': الدخول القديم بالهاتف (والمدير بالبريد)
  $app.innerHTML = `<h1>الدخول برقم الهاتف</h1>${tabs}
    <form id="af">
      <label>رقم الهاتف</label><input type="text" id="ph" required autocomplete="username" inputmode="tel" dir="ltr" style="text-align:right">
      <label>كلمة المرور</label><input type="password" id="pw" required minlength="6" autocomplete="current-password">
      <button class="btn-block" style="margin-top:14px">دخول</button>
    </form>
    <p><a href="#/login">رجوع للدخول برقم الطالب</a></p>`;
  $('#af').onsubmit = async e => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true;
    const raw = $('#ph').value.trim(), password = $('#pw').value;
    const isMail = raw.includes('@');
    const d = normPhone(raw);
    if (!isMail && d.length < 8) { btn.disabled = false; return toast('اكتب رقم هاتف صحيحاً'); }
    const res = await sb.auth.signInWithPassword({ email: isMail ? raw : phoneEmail(d), password });
    if (res.error) { btn.disabled = false; return toast(authErr(res.error.message)); }
    await loadSession(); renderNav();
    const to = S.after || (S.profile?.role === 'teacher' ? '#/teacher' : '#/'); S.after = null; go(to);
  };
}
async function pageCode() {
  const code = S.newCode;
  if (!code || !S.user) return go('#/');
  const shown = fmtCode(code), tc = S.newTeacher, lbl = tc ? 'رقم الدخول' : 'رقم الطالب';
  const waMsg = tc ? `السلام عليكم، أدعوكم للانضمام إلى فصلي في تطبيق «ملخصاتي».\nبعد فتح حساب لابنكم، ادخلوا إلى «معلميّ» واكتبوا رقم المعلم: ${tc}\nرابط التطبيق: ${APP_URL}` : '';
  $app.innerHTML = `<h1>🎉 تم إنشاء حسابك</h1>
    <div class="notice n-warn">⚠️ هذا هو <b>${lbl}</b>، وبه تدخل التطبيق. احتفظ به جيداً ولا تعطه لأحد.</div>
    <div class="card" style="text-align:center">
      <div class="muted">${lbl}</div>
      <div id="codeshow" dir="ltr" style="font-size:36px;font-weight:700;letter-spacing:3px;margin:10px 0;user-select:all">${shown}</div>
      <div class="row-btns" style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
        <button id="ccopy" class="btn-light">📋 نسخ</button>
        <button id="cimg" class="btn-light">🖼️ حفظ كصورة</button>
      </div>
    </div>
    ${tc ? `<div class="card" style="text-align:center">
      <div class="muted">رقم المعلم — أعطه لأولياء الأمور ليربطوا أبناءهم بك</div>
      <div dir="ltr" style="font-size:30px;font-weight:700;letter-spacing:3px;margin:8px 0;user-select:all">${tc}</div>
      <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap"><button id="tcopy2" class="btn-light">📋 نسخ</button>
      <a class="btn btn-light" target="_blank" rel="noopener" href="${waLink(waMsg)}">📲 واتساب</a></div>
      <div class="muted small" style="margin-top:8px">⏳ حسابك قيد المراجعة، وسيُفعَّل بعد اعتماد المدير.</div></div>` : ''}
    <p class="small muted">${tc ? 'يمكنك رؤية رقم المعلم دائماً من لوحة المعلم، ورقم الدخول من «حسابي».' : 'يمكنك أيضاً رؤية رقمك دائماً من صفحة «حسابي».'}</p>
    <button id="cdone" class="btn-block">✔ حفظت رقمي، متابعة</button>`;
  $('#ccopy').onclick = () => copyText(shown);
  $('#tcopy2')?.addEventListener('click', () => copyText(tc));
  $('#cimg').onclick = () => {
    const c = document.createElement('canvas'); c.width = 900; c.height = 520;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, 900, 520);
    x.fillStyle = '#1e7b57'; x.fillRect(0, 0, 900, 110);
    x.fillStyle = '#fff'; x.font = 'bold 48px sans-serif'; x.textAlign = 'center'; x.fillText('ملخصاتي', 450, 72);
    x.fillStyle = '#333'; x.font = '34px sans-serif'; x.fillText(lbl + ': ' + (S.profile?.full_name || ''), 450, 200);
    x.fillStyle = '#1e7b57'; x.font = 'bold 96px monospace'; x.fillText(shown, 450, 330);
    x.fillStyle = '#777'; x.font = '26px sans-serif'; x.fillText('احتفظ بهذه الصورة، وبالرقم تدخل التطبيق', 450, 430);
    x.fillText('mulakhasati-app.github.io/mulakhasati', 450, 480);
    c.toBlob(b => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'رقم-الدخول.png'; document.body.appendChild(a); a.click(); a.remove(); toast('تم حفظ الصورة ✔'); });
  };
  $('#cdone').onclick = () => { if (confirm('هل حفظت رقم الدخول؟ لن يظهر لك هذا الإشعار مرة أخرى.')) { S.newCode = null; S.newTeacher = null; go(tc ? '#/teacher' : '#/'); } };
}

/* =====================================================================
   المعلمون والواجبات
   ===================================================================== */
const CODE_T = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genTeacherCode() {
  const b = crypto.getRandomValues(new Uint8Array(5));
  return 'T-' + [...b].map(x => CODE_T[x & 31]).join('');
}
const isTeacher = () => S.profile?.role === 'teacher';
const isStudent = () => S.profile?.role === 'student';
const nl2br = s => esc(s).replace(/\n/g, '<br>');
const fmtDT = d => new Date(d).toLocaleString('ar-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short' });
function dayText(n) { return n <= 1 ? 'غداً' : n === 2 ? 'بعد يومين' : n <= 10 ? `بعد ${n} أيام` : `بعد ${n} يوماً`; }
function dueBadge(due, done) {
  if (!due) return '<span class="badge b-gray">بلا موعد</span>';
  const ms = new Date(due) - Date.now();
  if (done) return `<span class="badge b-gray">الموعد ${fmtDate(due)}</span>`;
  if (ms < 0) return '<span class="badge b-red">⚠️ تأخر</span>';
  if (ms < 864e5) return '<span class="badge b-amber">ينتهي اليوم</span>';
  return `<span class="badge b-green">${dayText(Math.ceil(ms / 864e5))}</span>`;
}
const waLink = msg => 'https://wa.me/?text=' + encodeURIComponent(msg);
const APP_URL = 'https://mulakhasati-app.github.io/mulakhasati/';
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('تم النسخ ✔'); } catch (e) { toast('اضغط مطولاً على الرقم لنسخه'); }
}
function netMsg(e) { return OFF.isNet(e) ? 'تحتاج اتصالاً بالإنترنت لهذه الصفحة' : (e.message || e); }

/* ---------- لوحة المعلم ---------- */
async function pageTeacher() {
  if (!S.user) { S.after = '#/teacher'; return go('#/login'); }
  if (!isTeacher()) { $app.innerHTML = '<div class="notice n-bad">هذه الصفحة لحسابات المعلمين فقط.</div>'; return; }
  const p = S.profile, ok = p.teacher_status === 'approved';
  const waMsg = `السلام عليكم، أدعوكم للانضمام إلى فصلي في تطبيق «ملخصاتي».\nبعد فتح حساب لابنكم، ادخلوا إلى «معلميّ» واكتبوا رقم المعلم: ${p.teacher_code}\nرابط التطبيق: ${APP_URL}`;
  let list = [], tl = [];
  if (ok) { list = await q(sb.rpc('teacher_assignments')); try { tl = await q(sb.rpc('teacher_tests')); } catch (e) {} }
  $app.innerHTML = `
    <h1>👩‍🏫 لوحة المعلم</h1>
    <div class="card"><b>${esc(p.full_name)}</b><br><span class="muted">${esc([p.school, p.teacher_subject].filter(Boolean).join(' · ') || '—')}</span></div>
    ${p.teacher_status === 'pending' ? '<div class="notice n-warn">⏳ حسابك قيد المراجعة. سيُفعَّل بعد اعتماد المدير، وحينها يستطيع أولياء الأمور الانضمام وتستطيع إرسال الواجبات.</div>' : ''}
    ${p.teacher_status === 'blocked' ? '<div class="notice n-bad">تم إيقاف حساب المعلم. تواصل مع المدير.</div>' : ''}
    <div class="card" style="text-align:center">
      <div class="muted">رقم المعلم — أعطه لأولياء الأمور ليربطوا أبناءهم بك</div>
      <div dir="ltr" style="font-size:34px;font-weight:700;letter-spacing:3px;margin:8px 0;user-select:all">${esc(p.teacher_code || '')}</div>
      <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
        <button class="btn-light" id="tcopy">📋 نسخ</button>
        <a class="btn btn-light" target="_blank" rel="noopener" href="${waLink(waMsg)}">📲 إرسال عبر واتساب</a></div>
    </div>
    ${ok ? `<div style="display:flex;gap:10px;margin:14px 0">
      <a class="btn" style="flex:1;text-align:center" href="#/tnew">➕ واجب جديد</a>
      <a class="btn btn-light" style="flex:1;text-align:center" href="#/tclass">👥 تلاميذي</a></div>
    <div style="display:flex;gap:10px;margin:0 0 14px">
      <a class="btn" style="flex:1;text-align:center" href="#/ttnew">📝 اختبار / تمرين</a>
      <a class="btn btn-light" style="flex:1;text-align:center" href="#/tplan">📅 جدول الأسبوع</a></div>
    ${tl.length ? `<h2>الاختبارات والتمارين</h2><div class="list">${tl.map(t => { const k = testStatus(t); return `
      <a class="row" href="#/ttest/${t.id}"><span style="font-size:20px">${kindIcon(t.kind)}</span><span class="grow" style="flex:1"><b>${esc(t.title)}</b><br>
        <small class="muted">${k === 'upcoming' ? 'يبدأ ' + fmtDT(t.opens_at) : k === 'open' ? '🟢 مفتوح حتى ' + fmtDT(t.closes_at) : '🔒 انتهى ' + fmtDate(t.closes_at)} · ${t.q_count} سؤالاً</small></span>
        <span class="badge ${k === 'closed' ? 'b-gray' : 'b-amber'}">${t.submitted_count} / ${t.member_count}</span></a>`; }).join('')}</div>` : ''}
    <h2>الواجبات المرسلة</h2>
    ${list.length ? `<div class="list">${list.map(a => `
      <a class="row" href="#/tassign/${a.id}"><span class="grow"><b>${esc(a.title)}</b><br>
        <small class="muted">أُرسل ${fmtDate(a.created_at)}${a.due_at ? ' · الموعد ' + fmtDT(a.due_at) : ''}</small></span>
        <span class="badge ${a.total_count && a.done_count >= a.total_count ? 'b-green' : 'b-amber'}">${a.done_count} / ${a.total_count}</span></a>`).join('')}</div>`
      : '<div class="notice n-info">لم ترسل واجباً بعد. اضغط «واجب جديد» للبدء.</div>'}` : ''}`;
  $('#tcopy').onclick = () => copyText(p.teacher_code);
}

/* ---------- واجب جديد ---------- */
async function pageTNew() {
  if (!S.user) { S.after = '#/tnew'; return go('#/login'); }
  if (!isTeacher() || S.profile.teacher_status !== 'approved') return go('#/teacher');
  $app.innerHTML = `
    <div class="crumbs"><a href="#/teacher">لوحة المعلم</a> › واجب جديد</div>
    <h1>➕ واجب جديد</h1>
    <form id="af">
      <label>عنوان الواجب</label><input type="text" id="ti" required maxlength="120" placeholder="مثال: حفظ جدول الضرب">
      <label>التعليمات</label><textarea id="bd" maxlength="4000" placeholder="اكتب ما المطلوب من التلميذ بوضوح"></textarea>
      <label>موعد التسليم (اختياري)</label>
      <input type="datetime-local" id="du" style="width:100%;font:inherit;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:#fff">
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
        <button type="button" class="btn-line btn-sm" data-d="1">غداً</button>
        <button type="button" class="btn-line btn-sm" data-d="3">بعد 3 أيام</button>
        <button type="button" class="btn-line btn-sm" data-d="7">بعد أسبوع</button>
        <button type="button" class="btn-line btn-sm" data-d="0">بلا موعد</button></div>
      <button class="btn-block" style="margin-top:16px">إرسال الواجب لتلاميذي</button>
    </form>`;
  $$('[data-d]').forEach(b => b.onclick = () => {
    const n = +b.dataset.d;
    if (!n) { $('#du').value = ''; return; }
    const d = new Date(Date.now() + n * 864e5); d.setHours(20, 0, 0, 0);
    const z = new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
    $('#du').value = z;
  });
  $('#af').onsubmit = async e => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true;
    const title = $('#ti').value.trim(); if (!title) { btn.disabled = false; return toast('اكتب عنوان الواجب'); }
    const du = $('#du').value;
    const r = await sb.from('assignments').insert({ teacher_id: S.user.id, title, body: $('#bd').value.trim(), due_at: du ? new Date(du).toISOString() : null });
    if (r.error) { btn.disabled = false; return toast('تعذّر الإرسال: ' + netMsg(r.error)); }
    toast('تم إرسال الواجب ✔'); go('#/teacher');
  };
}

/* ---------- نتائج واجب ---------- */
async function pageTAssign(id) {
  if (!S.user) { S.after = '#/tassign/' + id; return go('#/login'); }
  if (!isTeacher()) return go('#/');
  const [a, rows] = await Promise.all([
    q(sb.from('assignments').select('*').eq('id', id).single()),
    q(sb.rpc('assignment_results', { p_assignment: id }))
  ]);
  const done = rows.filter(r => r.done), late = done.filter(r => r.late).length;
  const total = rows.length, pct = total ? Math.round(done.length * 100 / total) : 0;
  const overdue = a.due_at && new Date(a.due_at) < Date.now();
  $app.innerHTML = `
    <div class="crumbs"><a href="#/teacher">لوحة المعلم</a> › نتائج الواجب</div>
    <h1>${esc(a.title)}</h1>
    <div class="card"><div class="muted">${a.due_at ? 'الموعد: ' + fmtDT(a.due_at) : 'بلا موعد'}</div>
      ${a.body ? `<div style="margin-top:8px">${nl2br(a.body)}</div>` : ''}</div>
    <div style="display:flex;gap:8px;margin:12px 0">
      <div class="card" style="flex:1;text-align:center;margin:0"><div style="font-size:26px;font-weight:800">${done.length}<small class="muted" style="font-size:14px"> / ${total}</small></div><div class="muted small">أنجزوا</div></div>
      <div class="card" style="flex:1;text-align:center;margin:0"><div style="font-size:26px;font-weight:800">${pct}%</div><div class="muted small">نسبة الإنجاز</div></div>
      <div class="card" style="flex:1;text-align:center;margin:0"><div style="font-size:26px;font-weight:800">${late}</div><div class="muted small">سلّموا متأخرين</div></div></div>
    <div style="height:10px;background:var(--line);border-radius:6px;overflow:hidden"><div style="height:100%;width:${pct}%;background:var(--green)"></div></div>
    <h2>التلاميذ</h2>
    ${rows.length ? `<div class="list">${rows.map(r => `
      <div class="row"><span class="grow"><b>${esc(r.full_name || 'تلميذ')}</b>
        ${r.done ? `<br><small class="muted">سلّم ${fmtDT(r.done_at)}</small>` : ''}
        ${r.note ? `<br><small>💬 ${esc(r.note)}</small>` : ''}</span>
        ${r.done ? (r.late ? '<span class="badge b-amber">متأخر</span>' : '<span class="badge b-green">✅ أنجز</span>')
                 : (overdue ? '<span class="badge b-red">لم يسلّم</span>' : '<span class="badge b-gray">⏳ لم ينجز</span>')}</div>`).join('')}</div>`
      : '<div class="notice n-info">لا يوجد تلاميذ في فصلك بعد. أعطِ رقم المعلم لأولياء الأمور.</div>'}
    <button class="btn-red btn-block" id="delas" style="margin-top:18px">🗑️ حذف هذا الواجب</button>`;
  $('#delas').onclick = async () => {
    if (!confirm('حذف الواجب ونتائجه نهائياً؟')) return;
    const r = await sb.from('assignments').delete().eq('id', id);
    if (r.error) return toast('تعذّر الحذف'); toast('تم الحذف'); go('#/teacher');
  };
}

/* ---------- تلاميذ المعلم ومقاييس مستواهم ---------- */
function levelTag(r) {
  if (!r.total) return { k: 'none', t: '— لا واجبات بعد', c: 'b-gray', i: '⚪' };
  const rate = r.done / r.total;
  if (rate >= 0.8) return { k: 'good', t: 'ملتزم', c: 'b-green', i: '🟢' };
  if (rate >= 0.5) return { k: 'mid', t: 'متوسط', c: 'b-amber', i: '🟡' };
  return { k: 'low', t: 'يحتاج متابعة', c: 'b-red', i: '🔴' };
}
function trendOf(r) {
  if (r.total < 4 || !r.recent_total) return '';
  const all = r.done / r.total, rec = r.recent_done / r.recent_total;
  return rec > all + 0.15 ? '↗️ يتحسن' : rec < all - 0.15 ? '↘️ يتراجع' : '➡️ ثابت';
}
async function pageTClass() {
  if (!S.user) { S.after = '#/tclass'; return go('#/login'); }
  if (!isTeacher()) return go('#/');
  const rows = await q(sb.rpc('teacher_class'));
  const tags = rows.map(levelTag), cnt = k => tags.filter(t => t.k === k).length;
  $app.innerHTML = `
    <div class="crumbs"><a href="#/teacher">لوحة المعلم</a> › تلاميذي</div>
    <h1>👥 تلاميذي <span class="muted" style="font-size:15px;font-weight:400">(${rows.length})</span></h1>
    ${rows.length ? `
    <div style="display:flex;gap:8px;margin:10px 0">
      <div class="card" style="flex:1;text-align:center;margin:0">🟢 <b>${cnt('good')}</b><div class="muted small">ملتزم</div></div>
      <div class="card" style="flex:1;text-align:center;margin:0">🟡 <b>${cnt('mid')}</b><div class="muted small">متوسط</div></div>
      <div class="card" style="flex:1;text-align:center;margin:0">🔴 <b>${cnt('low')}</b><div class="muted small">يحتاج متابعة</div></div></div>
    <div class="list">${rows.map((r, i) => { const t = tags[i], pct = r.total ? Math.round(r.done * 100 / r.total) : 0; return `
      <div class="card" style="margin:0"><div style="display:flex;align-items:center;gap:8px"><span style="font-size:20px">${t.i}</span>
        <b class="grow" style="flex:1">${esc(r.full_name || 'تلميذ')}</b><span class="badge ${t.c}">${t.t}</span></div>
        ${r.total ? `<div style="height:8px;background:var(--line);border-radius:5px;overflow:hidden;margin:10px 0 6px"><div style="height:100%;width:${pct}%;background:var(--green)"></div></div>
        <div class="muted small">أنجز ${r.done} من ${r.total} (${pct}%)${r.late ? ' · متأخر ' + r.late : ''}${trendOf(r) ? ' · ' + trendOf(r) : ''}</div>` : ''}
        <div style="margin-top:8px"><button class="btn-red btn-sm" data-rm="${r.student_id}">إزالة من فصلي</button></div></div>`; }).join('')}</div>
    <div class="notice n-info" style="margin-top:14px">🟢 أنجز 80% فأكثر · 🟡 من 50% إلى 79% · 🔴 أقل من 50%. الاتجاه يقارن آخر 3 واجبات بالمتوسط العام.</div>`
    : '<div class="notice n-info">لا يوجد تلاميذ بعد. أعطِ رقم المعلم لأولياء الأمور من لوحتك.</div>'}`;
  $$('[data-rm]').forEach(b => b.onclick = async () => {
    if (!confirm('إزالة هذا التلميذ من فصلك؟')) return;
    const r = await sb.from('class_members').delete().eq('teacher_id', S.user.id).eq('student_id', b.dataset.rm);
    if (r.error) return toast('تعذّرت الإزالة'); toast('تمت الإزالة'); route();
  });
}

/* ---------- ولي الأمر: معلميّ ---------- */
async function pageTeachers() {
  if (!S.user) { S.after = '#/teachers'; return go('#/login'); }
  if (!isStudent()) return go(isTeacher() ? '#/teacher' : '#/');
  const mine = await q(sb.rpc('my_teachers'));
  try { localStorage.setItem('mlk_hasteacher', mine.length ? '1' : '0'); } catch (e) {}
  $app.innerHTML = `
    <h1>👩‍🏫 معلميّ</h1>
    <div class="card"><b>الانضمام إلى معلم</b>
      <div class="muted small" style="margin:4px 0 8px">اكتب رقم المعلم الذي أعطاك إياه المعلم، فتصلك واجباته داخل التطبيق.</div>
      <input type="text" id="tc" dir="ltr" placeholder="T-XXXXX" autocapitalize="characters" autocomplete="off" style="text-align:center;font-size:20px;letter-spacing:2px">
      <button class="btn-block" id="tfind" style="margin-top:10px">بحث</button>
      <div id="tprev"></div></div>
    <h2>معلميّ الحاليون</h2>
    ${mine.length ? `<div class="list">${mine.map(t => `
      <div class="row"><span class="grow"><b>${esc(t.full_name)}</b><br><small class="muted">${esc([t.school, t.subject].filter(Boolean).join(' · ') || '—')}</small></span>
        <button class="btn-red btn-sm" data-lv="${t.teacher_id}">مغادرة</button></div>`).join('')}</div>`
      : '<div class="muted">لم تنضم إلى معلم بعد.</div>'}
    ${mine.length ? '<a class="btn btn-block" style="margin-top:14px;text-align:center" href="#/homework">📝 واجباتي</a>' : ''}`;
  $('#tfind').onclick = async () => {
    const code = $('#tc').value.trim(); if (!code) return toast('اكتب رقم المعلم');
    $('#tfind').disabled = true;
    const r = await sb.rpc('teacher_preview', { p_code: code });
    $('#tfind').disabled = false;
    if (r.error || !r.data?.length) { $('#tprev').innerHTML = `<div class="notice n-bad">${esc(r.error ? netMsg(r.error) : 'لا يوجد معلم بهذا الرقم')}</div>`; return; }
    const t = r.data[0];
    $('#tprev').innerHTML = `<div class="notice n-ok" style="margin-top:10px">المعلم: <b>${esc(t.full_name)}</b><br>${esc([t.school, t.subject].filter(Boolean).join(' · '))}</div>
      <button class="btn-block" id="tjoin">✅ نعم، انضم إلى فصله</button>`;
    $('#tjoin').onclick = async () => {
      $('#tjoin').disabled = true;
      const j = await sb.rpc('join_teacher', { p_code: code });
      if (j.error) { $('#tjoin').disabled = false; return toast(netMsg(j.error)); }
      try { localStorage.setItem('mlk_hasteacher', '1'); sessionStorage.removeItem('mlk_hwn'); } catch (e) {}
      toast('تم الانضمام ✔'); route();
    };
  };
  $$('[data-lv]').forEach(b => b.onclick = async () => {
    if (!confirm('مغادرة فصل هذا المعلم؟ لن تصلك واجباته بعد ذلك.')) return;
    const r = await sb.from('class_members').delete().eq('teacher_id', b.dataset.lv).eq('student_id', S.user.id);
    if (r.error) return toast('تعذّرت المغادرة'); try { sessionStorage.removeItem('mlk_hwn'); } catch (e) {} toast('تمت المغادرة'); route();
  });
}

/* ---------- الطالب: واجباتي ---------- */
async function pageHomework() {
  if (!S.user) { S.after = '#/homework'; return go('#/login'); }
  if (!isStudent()) return go(isTeacher() ? '#/teacher' : '#/');
  const list = await q(sb.rpc('my_assignments'));
  const pend = list.filter(a => !a.done), dn = list.filter(a => a.done);
  try { sessionStorage.setItem('mlk_hwn', String(pend.length)); } catch (e) {}
  const row = a => `<a class="row" href="#/hw/${a.id}"><span class="grow"><b>${esc(a.title)}</b><br>
    <small class="muted">${esc(a.teacher_name)}${a.subject ? ' · ' + esc(a.subject) : ''}</small></span>
    ${a.done ? '<span class="badge b-green">✅ أنجزت</span>' : dueBadge(a.due_at, false)}</a>`;
  $app.innerHTML = `
    <h1>📝 واجباتي</h1>${studentTabs('homework')}
    ${!list.length ? `<div class="notice n-info">لا توجد واجبات حالياً. إن كان لك معلم فاربط حسابك به من «معلميّ».</div><a class="btn btn-block" style="text-align:center" href="#/teachers">👩‍🏫 معلميّ</a>` : ''}
    ${pend.length ? `<h2>المطلوبة (${pend.length})</h2><div class="list">${pend.map(row).join('')}</div>` : (list.length ? '<div class="notice n-ok">🎉 أنجزت كل واجباتك!</div>' : '')}
    ${dn.length ? `<h2>المنجزة</h2><div class="list">${dn.map(row).join('')}</div>` : ''}
    ${list.length ? '<p style="margin-top:14px"><a href="#/teachers">👩‍🏫 معلميّ</a></p>' : ''}`;
}
async function pageHw(id) {
  if (!S.user) { S.after = '#/hw/' + id; return go('#/login'); }
  if (!isStudent()) return go('#/');
  const list = await q(sb.rpc('my_assignments'));
  const a = list.find(x => x.id === id);
  if (!a) { $app.innerHTML = '<div class="notice n-bad">هذا الواجب غير متاح.</div><a class="btn btn-light" href="#/homework">رجوع</a>'; return; }
  $app.innerHTML = `
    <div class="crumbs"><a href="#/homework">واجباتي</a> › ${esc(a.title)}</div>
    <h1>${esc(a.title)}</h1>
    <div class="card"><div class="muted">${esc(a.teacher_name)}${a.subject ? ' · ' + esc(a.subject) : ''}</div>
      <div style="margin:8px 0">${a.body ? nl2br(a.body) : '<span class="muted">لا تعليمات إضافية.</span>'}</div>
      <div>${a.due_at ? 'الموعد: <b>' + fmtDT(a.due_at) + '</b> ' : ''}${dueBadge(a.due_at, a.done)}</div></div>
    ${a.done ? `<div class="notice n-ok">✅ سلّمت هذا الواجب في ${fmtDT(a.done_at)}</div>` : ''}
    <label>ملاحظة للمعلم (اختياري)</label>
    <textarea id="nt" maxlength="1000" style="min-height:80px" placeholder="مثال: أنجزت التمارين 1 و2 و3">${esc(a.note)}</textarea>
    <button class="btn-block" id="hdo" style="margin-top:12px">${a.done ? '💾 تحديث الملاحظة' : '✅ أنجزت الواجب'}</button>
    ${a.done ? '<button class="btn-line btn-block" id="hundo" style="margin-top:8px">↩️ إلغاء الإنجاز</button>' : ''}`;
  $('#hdo').onclick = async () => {
    $('#hdo').disabled = true;
    const r = await sb.rpc('submit_assignment', { p_assignment: id, p_note: $('#nt').value.trim() });
    if (r.error) { $('#hdo').disabled = false; return toast(netMsg(r.error)); }
    try { sessionStorage.removeItem('mlk_hwn'); } catch (e) {}
    toast('تم تسليم الواجب ✔'); go('#/homework');
  };
  $('#hundo')?.addEventListener('click', async () => {
    const r = await sb.rpc('undo_assignment', { p_assignment: id });
    if (r.error) return toast(netMsg(r.error));
    try { sessionStorage.removeItem('mlk_hwn'); } catch (e) {} toast('أُلغي الإنجاز'); route();
  });
}
// شارة عدد الواجبات المطلوبة في الصفحة الرئيسية (مخزّنة مؤقتاً لتخفيف الطلبات)
async function hwBadge() {
  const el = $('#hwn'); if (!el || OFF.isOffline()) return;
  try {
    if (localStorage.getItem('mlk_hasteacher') !== '1') return;
    let n = sessionStorage.getItem('mlk_hwn');
    if (n === null) { const l = await q(sb.rpc('my_assignments')); n = String(l.filter(a => !a.done).length); sessionStorage.setItem('mlk_hwn', n); }
    if (+n > 0) { el.textContent = n; el.style.display = 'inline-block'; }
    const el2 = $('#tsn');
    if (el2) {
      let m = sessionStorage.getItem('mlk_tsn');
      if (m === null) { const l = await q(sb.rpc('my_tests')); m = String(l.filter(a => a.status === 'open' && !a.submitted).length); sessionStorage.setItem('mlk_tsn', m); }
      if (+m > 0) { el2.textContent = m; el2.style.display = 'inline-block'; }
    }
  } catch (e) {}
}

/* =====================================================================
   الاختبارات والتمارين + الجدول الأسبوعي
   ===================================================================== */
const DAYS_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
const PKINDS = { lesson: ['📖', 'درس'], memo: ['🧠', 'محفوظات'], exercise: ['✏️', 'تمرين'], test: ['📝', 'اختبار'], other: ['📌', 'أخرى'] };
const OLET = ['أ', 'ب', 'ج', 'د', 'هـ'];
const p2 = n => String(n).padStart(2, '0');
const dkey = d => { const x = new Date(d); return x.getFullYear() + '-' + p2(x.getMonth() + 1) + '-' + p2(x.getDate()); };
const parseD = s => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const weekStart = d => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); return addDays(x, -x.getDay()); };
const dShort = d => d.toLocaleDateString('ar-u-nu-latn', { day: 'numeric', month: 'long' });
const mmss = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return (h ? h + ':' + p2(m) : m) + ':' + p2(s % 60); };
const testStatus = t => { const n = Date.now(); return n < new Date(t.opens_at) ? 'upcoming' : n < new Date(t.closes_at) ? 'open' : 'closed'; };
const kindName = k => k === 'exercise' ? 'تمرين' : 'اختبار';
const kindIcon = k => k === 'exercise' ? '✏️' : '📝';
const dropSess = k => { try { sessionStorage.removeItem(k); } catch (e) {} };

/* ---------- محلل الأسئلة من نص ملصوق ---------- */
const OPT_IDX = { 'أ': 0, 'ا': 0, 'إ': 0, 'a': 0, 'ب': 1, 'b': 1, 'ج': 2, 'c': 2, 'د': 3, 'd': 3, 'ه': 4, 'هـ': 4, 'e': 4 };
function parseQuestions(text) {
  const RQ = /^\s*(?:(?:سؤال|س)\s*\d*\s*[:.\-)ـ]|\d+\s*[.)\-ـ:])\s*(.*)$/;
  const RO = /^\s*(هـ|[أاإبجدهabcdeABCDE])\s*[).\-:ـ]\s*(.*)$/;
  const RA = /^\s*(?:الجواب الصحيح|الإجابة الصحيحة|الجواب|الإجابة|الاجابة|الحل|answer)\s*[:：\-]\s*(.*)$/i;
  const RE = /^\s*(?:الشرح|شرح|التعليل|تعليل|التوضيح|توضيح)\s*[:：\-]\s*(.*)$/;
  const list = []; let cur = null, field = '';
  const start = t => { cur = { q: t, options: [], ans: null, explain: '' }; list.push(cur); field = 'q'; };
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const ln = raw.trim(); if (!ln) continue; let m;
    if ((m = ln.match(RA))) { if (cur) { cur.ans = m[1].trim(); field = 'ans'; } continue; }
    if ((m = ln.match(RE))) { if (cur) { cur.explain = m[1].trim(); field = 'explain'; } continue; }
    if (cur && (m = ln.match(RO))) { cur.options.push(m[2].trim()); field = 'opt'; continue; }
    if ((m = ln.match(RQ))) { start(m[1].trim()); continue; }
    if (!cur || field === 'ans' || (field === 'explain' && cur.ans !== null)) { start(ln); continue; }
    if (field === 'opt') cur.options[cur.options.length - 1] += ' ' + ln;
    else if (field === 'explain') cur.explain += ' ' + ln;
    else cur.q += ' ' + ln;
  }
  const qs = [], errs = [];
  list.forEach((c, i) => {
    const n = i + 1, a = (c.ans || '').trim();
    let idx = -1;
    if (a) {
      const first = a.split(/[\s).\-:]/)[0];
      if (first && OPT_IDX[first.toLowerCase()] !== undefined) idx = OPT_IDX[first.toLowerCase()];
      else if (/^[1-5]$/.test(first)) idx = +first - 1;
      else idx = c.options.findIndex(o => o === a);
    }
    if (!c.q) errs.push(`السؤال ${n}: نص السؤال فارغ`);
    else if (c.options.length < 2) errs.push(`السؤال ${n}: يلزم خياران على الأقل`);
    else if (c.options.length > 5) errs.push(`السؤال ${n}: الحد الأقصى 5 خيارات`);
    else if (idx < 0 || idx >= c.options.length) errs.push(`السؤال ${n}: لم أفهم «الجواب»، اكتب مثلاً «الجواب: ب»`);
    else qs.push({ q: c.q, options: c.options, correct: idx, explain: c.explain });
  });
  return { qs, errs };
}

/* ---------- المعلم: إنشاء اختبار ---------- */
async function pageTTNew() {
  if (!S.user) { S.after = '#/ttnew'; return go('#/login'); }
  if (!isTeacher() || S.profile.teacher_status !== 'approved') return go('#/teacher');
  const D = { kind: 'exam', title: '', ins: '', dur: '', qs: [] };
  try { Object.assign(D, JSON.parse(localStorage.getItem('mlk_tdraft') || '{}')); } catch (e) {}
  if (!Array.isArray(D.qs)) D.qs = [];
  let openMode = 'now', closeMin = 1440, editing = false, nOpt = 4;
  const save = () => {
    D.title = $('#tt').value; D.ins = $('#ti').value; D.dur = $('#td').value;
    try { localStorage.setItem('mlk_tdraft', JSON.stringify(D)); } catch (e) {}
  };
  $app.innerHTML = `
    <div class="crumbs"><a href="#/teacher">لوحة المعلم</a> › اختبار جديد</div>
    <h1>📝 اختبار / تمرين جديد</h1>
    <div class="card">
      <div style="display:flex;gap:8px"><button type="button" class="btn-sm" id="kx" style="flex:1">📝 اختبار</button><button type="button" class="btn-sm" id="ke" style="flex:1">✏️ تمرين</button></div>
      <label>العنوان</label><input type="text" id="tt" maxlength="120" placeholder="مثال: اختبار الفصل الأول في الحساب">
      <label>تعليمات للتلاميذ (اختياري)</label><textarea id="ti" maxlength="2000" style="min-height:70px"></textarea>
      <label>مدة الحل بالدقائق <small class="muted">(فارغة = حتى وقت الإغلاق)</small></label>
      <input type="number" id="td" min="1" max="300" inputmode="numeric" placeholder="مثال: 30">
      <label>يفتح</label>
      <div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn-sm" data-o="now">الآن</button><button type="button" class="btn-sm" data-o="at">في وقت محدد</button></div>
      <input type="datetime-local" id="to" style="display:none;margin-top:8px;width:100%;font:inherit;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:#fff">
      <label>يغلق <small class="muted">(بعدها تظهر النتائج والحل)</small></label>
      <div style="display:flex;gap:6px;flex-wrap:wrap" id="cmins">
        <button type="button" class="btn-sm" data-c="60">بعد ساعة</button><button type="button" class="btn-sm" data-c="180">3 ساعات</button>
        <button type="button" class="btn-sm" data-c="1440">يوم</button><button type="button" class="btn-sm" data-c="4320">3 أيام</button>
        <button type="button" class="btn-sm" data-c="10080">أسبوع</button><button type="button" class="btn-sm" data-c="at">وقت محدد</button></div>
      <input type="datetime-local" id="tc" style="display:none;margin-top:8px;width:100%;font:inherit;padding:11px 12px;border:1px solid var(--line);border-radius:10px;background:#fff">
    </div>
    <h2>الأسئلة (<span id="qn">0</span>)</h2>
    <div id="ql"></div>
    <div class="card" style="margin-top:10px">
      <div style="display:flex;gap:8px;margin-bottom:10px"><button type="button" class="btn-sm" id="m1" style="flex:1">✍️ سؤالاً سؤالاً</button><button type="button" class="btn-sm" id="m2" style="flex:1">📋 لصق عدة أسئلة</button></div>
      <div id="p1">
        <textarea id="mq" style="min-height:70px" placeholder="نص السؤال"></textarea>
        <div id="mo"></div>
        <button type="button" class="btn-line btn-sm" id="mmore">＋ خيار آخر</button>
        <input type="text" id="mx" maxlength="1000" placeholder="شرح الإجابة (اختياري، يظهر بعد انتهاء الوقت)" style="margin-top:8px">
        <button type="button" class="btn-block" id="madd" style="margin-top:10px">إضافة السؤال</button>
        <div class="muted small" style="margin-top:6px">اضغط الدائرة بجانب الخيار الصحيح.</div>
      </div>
      <div id="p2" style="display:none">
        <textarea id="pt" style="min-height:190px;direction:rtl" placeholder="س: ما عاصمة موريتانيا؟&#10;أ) نواكشوط&#10;ب) نواذيبو&#10;ج) أطار&#10;الجواب: أ&#10;شرح: نواكشوط هي العاصمة&#10;&#10;س: السؤال الثاني؟&#10;أ) ...&#10;ب) ...&#10;الجواب: ب"></textarea>
        <button type="button" class="btn-block" id="pgo" style="margin-top:10px">تحويل إلى أسئلة</button>
        <div id="perr"></div>
        <div class="muted small" style="margin-top:6px">اكتب أسئلتك في ملاحظات هاتفك بهذا الشكل ثم الصقها هنا دفعة واحدة. بين السؤال والآخر سطر فارغ.</div>
      </div>
    </div>
    <button class="btn-block" id="pub" style="margin-top:16px">🚀 نشر لتلاميذي</button>
    <div class="notice n-info" style="margin-top:12px">🔒 الحل يبقى مخفياً عن التلاميذ وأولياء الأمور حتى ينتهي وقت الاختبار، ثم يظهر لهم مع درجتهم، وتظهر لك النتائج مرتبة.</div>`;
  const setSeg = (btns, on) => btns.forEach(([el, k]) => { el.className = 'btn-sm' + (k === on ? '' : ' btn-line'); });
  const refreshSeg = () => {
    setSeg([[$('#kx'), 'exam'], [$('#ke'), 'exercise']], D.kind);
    $$('[data-o]').forEach(b => b.className = 'btn-sm' + (b.dataset.o === openMode ? '' : ' btn-line'));
    $('#to').style.display = openMode === 'at' ? 'block' : 'none';
    $$('[data-c]').forEach(b => b.className = 'btn-sm' + ((b.dataset.c === 'at' ? closeMin === 'at' : +b.dataset.c === closeMin) ? '' : ' btn-line'));
    $('#tc').style.display = closeMin === 'at' ? 'block' : 'none';
  };
  $('#tt').value = D.title; $('#ti').value = D.ins; $('#td').value = D.dur;
  $('#kx').onclick = () => { D.kind = 'exam'; refreshSeg(); save(); };
  $('#ke').onclick = () => { D.kind = 'exercise'; refreshSeg(); save(); };
  $$('[data-o]').forEach(b => b.onclick = () => { openMode = b.dataset.o; refreshSeg(); });
  $$('[data-c]').forEach(b => b.onclick = () => { closeMin = b.dataset.c === 'at' ? 'at' : +b.dataset.c; refreshSeg(); });
  ['#tt', '#ti', '#td'].forEach(s => $(s).addEventListener('input', save));
  const lt = d => new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  $('#to').value = lt(new Date(Date.now() + 36e5)); $('#tc').value = lt(new Date(Date.now() + 864e5));
  refreshSeg();

  const optRows = () => {
    const keep = $$('.oi').map(i => i.value), ck = document.querySelector('input[name=mc]:checked')?.value;
    $('#mo').innerHTML = Array.from({ length: nOpt }, (_, i) => `<div class="opt"><input type="radio" name="mc" value="${i}" ${ck == i ? 'checked' : ''}><input type="text" class="oi" maxlength="300" placeholder="الخيار ${OLET[i]}" value="${esc(keep[i] || '')}"></div>`).join('');
    $('#mmore').style.display = nOpt >= 5 ? 'none' : '';
  };
  optRows();
  $('#mmore').onclick = () => { nOpt = Math.min(5, nOpt + 1); optRows(); };
  const mode = m => { $('#p1').style.display = m === 1 ? '' : 'none'; $('#p2').style.display = m === 2 ? '' : 'none'; setSeg([[$('#m1'), 1], [$('#m2'), 2]], m); };
  $('#m1').onclick = () => mode(1); $('#m2').onclick = () => mode(2); mode(1);

  const renderQs = () => {
    $('#qn').textContent = D.qs.length;
    $('#ql').innerHTML = D.qs.length ? D.qs.map((x, i) => `
      <div class="card" style="margin:0 0 8px"><div style="display:flex;gap:8px;align-items:flex-start"><b style="flex:1">${i + 1}. ${esc(x.q)}</b>
        <button class="btn-line btn-sm" data-ed="${i}">✏️</button><button class="btn-red btn-sm" data-dl="${i}">🗑️</button></div>
        ${x.options.map((o, j) => `<div style="padding:3px 0;${j === x.correct ? 'color:var(--green-d);font-weight:700' : ''}">${j === x.correct ? '✅' : '▫️'} ${OLET[j]}) ${esc(o)}</div>`).join('')}
        ${x.explain ? `<div class="muted small">💡 ${esc(x.explain)}</div>` : ''}</div>`).join('')
      : '<div class="notice n-info">لم تضف أسئلة بعد.</div>';
    $$('[data-dl]').forEach(b => b.onclick = () => { D.qs.splice(+b.dataset.dl, 1); save(); renderQs(); });
    $$('[data-ed]').forEach(b => b.onclick = () => {
      const x = D.qs.splice(+b.dataset.ed, 1)[0]; save(); renderQs(); mode(1);
      nOpt = Math.max(2, x.options.length); $('#mq').value = x.q; $('#mx').value = x.explain || '';
      optRows(); $$('.oi').forEach((i, k) => i.value = x.options[k] || '');
      const r = document.querySelector(`input[name=mc][value="${x.correct}"]`); if (r) r.checked = true;
      $('#mq').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };
  renderQs();
  $('#madd').onclick = () => {
    const qt = $('#mq').value.trim(), ck = document.querySelector('input[name=mc]:checked');
    if (!qt) return toast('اكتب نص السؤال');
    const vals = $$('.oi').map(i => i.value.trim());
    if (!ck) return toast('حدّد الإجابة الصحيحة بالدائرة');
    if (!vals[+ck.value]) return toast('الخيار الصحيح فارغ');
    const options = [], map = {}; vals.forEach((v, i) => { if (v) { map[i] = options.length; options.push(v); } });
    if (options.length < 2) return toast('اكتب خيارين على الأقل');
    D.qs.push({ q: qt, options, correct: map[+ck.value], explain: $('#mx').value.trim() });
    if (D.qs.length > 60) { D.qs.pop(); return toast('الحد الأقصى 60 سؤالاً'); }
    save(); renderQs(); $('#mq').value = ''; $('#mx').value = ''; $$('.oi').forEach(i => i.value = ''); ck.checked = false; toast('أُضيف السؤال ✔');
  };
  $('#pgo').onclick = () => {
    const { qs, errs } = parseQuestions($('#pt').value);
    if (qs.length) { D.qs.push(...qs); if (D.qs.length > 60) D.qs.length = 60; save(); renderQs(); }
    $('#perr').innerHTML = (qs.length ? `<div class="notice n-ok" style="margin-top:10px">✔ أُضيف ${qs.length} سؤالاً</div>` : '') +
      (errs.length ? `<div class="notice n-warn" style="margin-top:10px">لم يُضَف:<br>${errs.map(esc).join('<br>')}</div>` : '') +
      (!qs.length && !errs.length ? '<div class="notice n-warn" style="margin-top:10px">لم أجد أسئلة في النص.</div>' : '');
    if (qs.length && !errs.length) $('#pt').value = '';
  };
  $('#pub').onclick = async () => {
    save();
    const title = D.title.trim(); if (!title) return toast('اكتب عنوان الاختبار');
    if (!D.qs.length) return toast('أضف سؤالاً واحداً على الأقل');
    const body = { p_kind: D.kind, p_title: title, p_instructions: D.ins.trim(), p_duration: D.dur ? +D.dur : null, p_questions: D.qs, p_opens: null, p_closes: null, p_close_in_min: null };
    if (openMode === 'at') { if (!$('#to').value) return toast('حدّد وقت الفتح'); body.p_opens = new Date($('#to').value).toISOString(); }
    if (closeMin === 'at') { if (!$('#tc').value) return toast('حدّد وقت الإغلاق'); body.p_closes = new Date($('#tc').value).toISOString(); } else body.p_close_in_min = closeMin;
    if (body.p_opens && body.p_closes && body.p_closes <= body.p_opens) return toast('وقت الإغلاق يجب أن يكون بعد الفتح');
    if (D.dur && closeMin !== 'at' && closeMin < +D.dur) return toast('مدة الحل أطول من نافذة الاختبار');
    if (!confirm(`نشر ${kindName(D.kind)} «${title}» بـ ${D.qs.length} سؤالاً؟\nلا يمكن تعديل الأسئلة بعد النشر.`)) return;
    $('#pub').disabled = true;
    const r = await sb.rpc('create_test', body);
    if (r.error) { $('#pub').disabled = false; return toast('تعذّر النشر: ' + netMsg(r.error)); }
    try { localStorage.removeItem('mlk_tdraft'); } catch (e) {}
    toast('تم النشر ✔'); go('#/ttest/' + r.data);
  };
}

/* ---------- المعلم: نتائج اختبار ---------- */
async function pageTTest(id) {
  if (!S.user) { S.after = '#/ttest/' + id; return go('#/login'); }
  if (!isTeacher()) return go('#/');
  const [r, tq] = await Promise.all([q(sb.rpc('test_results', { p_test: id })), q(sb.rpc('teacher_test_questions', { p_test: id }))]);
  const st = r.students || [], closed = r.closed, st0 = testStatus(r);
  const fin = st.filter(s => s.score !== null && s.score !== undefined);
  const sub = st.filter(s => s.state === 'done' || s.state === 'timeout').length;
  const pc = s => r.q_count ? Math.round(s.score * 100 / r.q_count) : 0;
  const medal = k => k === 1 ? '🥇' : k === 2 ? '🥈' : k === 3 ? '🥉' : k;
  const avg = fin.length ? Math.round(fin.reduce((a, s) => a + pc(s), 0) / fin.length) : 0;
  const stBadge = s => s.state === 'done' ? '<span class="badge b-green">سلّم</span>' : s.state === 'timeout' ? '<span class="badge b-amber">انتهى وقته</span>' : s.state === 'working' ? '<span class="badge b-amber">يحل الآن</span>' : '<span class="badge b-gray">لم يبدأ</span>';
  const textRes = () => `📊 نتائج ${kindName(r.kind)} «${r.title}»\n` + fin.map(s => `${s.rank <= 3 ? ['', '🥇', '🥈', '🥉'][s.rank] : s.rank + '.'} ${s.full_name}: ${s.score}/${r.q_count} (${pc(s)}%)`).join('\n') + `\n\nالمتوسط العام: ${avg}%`;
  $app.innerHTML = `
    <div class="crumbs"><a href="#/teacher">لوحة المعلم</a> › ${kindName(r.kind)}</div>
    <h1>${kindIcon(r.kind)} ${esc(r.title)}</h1>
    <div class="card"><div class="muted">${r.q_count} سؤالاً${r.duration_min ? ' · مدة الحل ' + r.duration_min + ' دقيقة' : ''}</div>
      <div>${st0 === 'upcoming' ? '⏳ يبدأ ' + fmtDT(r.opens_at) : closed ? '🔒 انتهى ' + fmtDT(r.closes_at) : '🟢 مفتوح حتى ' + fmtDT(r.closes_at)}</div>
      ${r.instructions ? `<div style="margin-top:8px">${nl2br(r.instructions)}</div>` : ''}</div>
    ${!closed ? `
      <div class="notice n-info">🔒 النتائج والترتيب تظهر لك بعد انتهاء الوقت، والحل مخفي عن التلاميذ حتى ذلك الحين.<br>سلّم حتى الآن: <b>${sub}</b> من ${st.length}.</div>
      <div style="display:flex;gap:8px;margin:10px 0"><button class="btn-light" style="flex:1" id="tclose">⏹️ إنهاء الآن</button><button class="btn-light" style="flex:1" id="text">⏱️ تمديد ساعة</button></div>
      ${st.length ? `<div class="list">${st.map(s => `<div class="row"><b class="grow" style="flex:1">${esc(s.full_name || 'تلميذ')}</b>${stBadge(s)}</div>`).join('')}</div>` : '<div class="notice n-info">لا يوجد تلاميذ في فصلك بعد.</div>'}`
    : `
      <div style="display:flex;gap:8px;margin:12px 0">
        <div class="card" style="flex:1;text-align:center;margin:0"><div style="font-size:26px;font-weight:800">${avg}%</div><div class="muted small">المتوسط</div></div>
        <div class="card" style="flex:1;text-align:center;margin:0"><div style="font-size:26px;font-weight:800">${fin.length ? Math.max(...fin.map(pc)) : 0}%</div><div class="muted small">الأعلى</div></div>
        <div class="card" style="flex:1;text-align:center;margin:0"><div style="font-size:26px;font-weight:800">${sub}<small class="muted" style="font-size:14px"> / ${st.length}</small></div><div class="muted small">شاركوا</div></div></div>
      <h2>🏆 الترتيب</h2>
      ${st.length ? `<div class="list">${st.map(s => s.score === null || s.score === undefined ? `
        <div class="row" style="opacity:.75"><span style="min-width:30px;text-align:center">—</span><b class="grow" style="flex:1">${esc(s.full_name || 'تلميذ')}</b><span class="badge b-red">لم يحلّ</span></div>` : `
        <div class="row"><span style="min-width:30px;text-align:center;font-size:${s.rank <= 3 ? 22 : 16}px;font-weight:800">${medal(s.rank)}</span>
          <span class="grow" style="flex:1"><b>${esc(s.full_name || 'تلميذ')}</b><br><small class="muted">${s.secs != null ? '⏱ ' + mmss(s.secs) : 'انتهى وقته دون تسليم'}</small></span>
          <span class="badge ${pc(s) >= 80 ? 'b-green' : pc(s) >= 50 ? 'b-amber' : 'b-red'}">${s.score}/${r.q_count} · ${pc(s)}%</span></div>`).join('')}</div>
      <button class="btn-light btn-block" id="tcopy" style="margin-top:10px">📋 نسخ النتائج لإرسالها</button>` : '<div class="notice n-info">لا يوجد تلاميذ في فصلك.</div>'}
      <h2>📊 تحليل الأسئلة</h2>
      <div class="list">${(r.questions || []).map(x => { const p = x.attempts ? Math.round(x.right * 100 / x.attempts) : 0; return `
        <div class="card" style="margin:0"><div>${x.pos}. ${esc(x.q)}</div>
          <div style="height:8px;background:var(--line);border-radius:5px;overflow:hidden;margin:8px 0 4px"><div style="height:100%;width:${p}%;background:${p >= 70 ? 'var(--green)' : p >= 40 ? 'var(--amber)' : 'var(--red)'}"></div></div>
          <div class="muted small">أجاب ${x.right} من ${x.attempts} بشكل صحيح (${p}%)${x.attempts && p < 40 ? ' · ⚠️ سؤال صعب، يستحق إعادة الشرح' : ''}</div></div>`; }).join('')}</div>`}
    <details style="margin-top:16px"><summary style="cursor:pointer;font-weight:700">🔑 الأسئلة والإجابات الصحيحة (لك وحدك)</summary>
      ${tq.map(x => `<div class="card" style="margin:8px 0 0"><b>${x.pos}. ${esc(x.q)}</b>${x.options.map((o, j) => `<div style="padding:2px 0;${j === x.correct ? 'color:var(--green-d);font-weight:700' : ''}">${j === x.correct ? '✅' : '▫️'} ${OLET[j]}) ${esc(o)}</div>`).join('')}${x.explain ? `<div class="muted small">💡 ${esc(x.explain)}</div>` : ''}</div>`).join('')}</details>
    <button class="btn-red btn-block" id="tdel" style="margin-top:18px">🗑️ حذف هذا ${kindName(r.kind)} ونتائجه</button>`;
  $('#tcopy')?.addEventListener('click', () => copyText(textRes()));
  $('#tclose')?.addEventListener('click', async () => {
    if (!confirm('إنهاء الاختبار الآن؟ سيتوقف التلاميذ عن الحل وتظهر النتائج.')) return;
    const x = await sb.rpc('set_test_close', { p_test: id, p_closes: new Date().toISOString() });
    if (x.error) return toast(netMsg(x.error)); toast('تم الإنهاء'); route();
  });
  $('#text')?.addEventListener('click', async () => {
    const x = await sb.rpc('set_test_close', { p_test: id, p_closes: new Date(new Date(r.closes_at).getTime() + 36e5).toISOString() });
    if (x.error) return toast(netMsg(x.error)); toast('تم التمديد ساعة'); route();
  });
  $('#tdel').onclick = async () => {
    if (!confirm('حذف نهائي للأسئلة والنتائج؟')) return;
    const x = await sb.from('tests').delete().eq('id', id);
    if (x.error) return toast('تعذّر الحذف'); toast('تم الحذف'); go('#/teacher');
  };
}

/* ---------- المعلم: الجدول الأسبوعي ---------- */
async function pageTPlan(d) {
  if (!S.user) { S.after = '#/tplan'; return go('#/login'); }
  if (!isTeacher() || S.profile.teacher_status !== 'approved') return go('#/teacher');
  const ws = weekStart(d ? parseD(d) : new Date()), we = addDays(ws, 6);
  let items = await q(sb.rpc('teacher_plan', { p_from: dkey(ws), p_to: dkey(we) }));
  let openDay = null, kind = 'lesson', subj = S.profile.teacher_subject || '';
  const today = dkey(new Date());
  const waText = () => `📅 جدول الأسبوع (${dShort(ws)} – ${dShort(we)})\n${S.profile.full_name}${subj ? ' · ' + subj : ''}\n` +
    Array.from({ length: 7 }, (_, i) => { const k = dkey(addDays(ws, i)), it = items.filter(x => x.on_date === k); return it.length ? `\n▪️ ${DAYS_AR[i]}\n` + it.map(x => `${PKINDS[x.kind][0]} ${PKINDS[x.kind][1]}${x.subject ? ' (' + x.subject + ')' : ''}: ${x.title}${x.note ? ' — ' + x.note : ''}`).join('\n') : ''; }).join('');
  const render = () => {
    $app.innerHTML = `
      <div class="crumbs"><a href="#/teacher">لوحة المعلم</a> › جدول الأسبوع</div>
      <h1>📅 جدول الأسبوع</h1>
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
        <a class="btn btn-light btn-sm" href="#/tplan/${dkey(addDays(ws, -7))}">→ السابق</a>
        <b style="flex:1;text-align:center">${dShort(ws)} – ${dShort(we)}</b>
        <a class="btn btn-light btn-sm" href="#/tplan/${dkey(addDays(ws, 7))}">التالي ←</a></div>
      <div class="muted small" style="text-align:center;margin-bottom:8px">يراه التلاميذ وأولياء الأمور في تطبيقهم ضمن «الجدول».</div>
      ${Array.from({ length: 7 }, (_, i) => {
        const dt = addDays(ws, i), k = dkey(dt), it = items.filter(x => x.on_date === k);
        return `<div class="card" style="margin:0 0 8px;${k === today ? 'border-color:var(--green)' : ''}">
          <div style="display:flex;align-items:center"><b style="flex:1">${DAYS_AR[i]} <span class="muted" style="font-weight:400">${dShort(dt)}</span>${k === today ? ' <span class="badge b-green">اليوم</span>' : ''}</b>
            <button class="btn-light btn-sm" data-add="${k}">${openDay === k ? '✕' : '＋ إضافة'}</button></div>
          ${it.map(x => `<div style="display:flex;gap:8px;padding:7px 0;border-top:1px dashed var(--line)"><span>${PKINDS[x.kind][0]}</span>
            <span style="flex:1"><b>${esc(x.title)}</b>${x.subject ? ' <span class="muted">· ' + esc(x.subject) + '</span>' : ''}<br><small class="muted">${PKINDS[x.kind][1]}</small>${x.note ? '<br><small>' + esc(x.note) + '</small>' : ''}</span>
            <button class="btn-red btn-sm" data-del="${x.id}">✕</button></div>`).join('')}
          ${openDay === k ? `<div style="border-top:1px solid var(--line);margin-top:8px;padding-top:8px">
            <div style="display:flex;gap:5px;flex-wrap:wrap">${Object.entries(PKINDS).map(([kk, v]) => `<button type="button" class="btn-sm ${kk === kind ? '' : 'btn-line'}" data-k="${kk}">${v[0]} ${v[1]}</button>`).join('')}</div>
            <input type="text" id="psub" maxlength="60" placeholder="المادة (اختياري)" value="${esc(subj)}" style="margin-top:8px">
            <input type="text" id="ptit" maxlength="150" placeholder="${kind === 'memo' ? 'مثال: سورة الملك من الآية 1 إلى 10' : kind === 'lesson' ? 'مثال: درس الكسور العشرية' : 'العنوان'}" style="margin-top:8px">
            <textarea id="pnote" maxlength="500" style="min-height:50px;margin-top:8px" placeholder="ملاحظة (اختياري): الصفحة، المطلوب…"></textarea>
            <button class="btn-block" id="psave" style="margin-top:8px">حفظ</button></div>` : ''}</div>`; }).join('')}
      <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <button class="btn-light" style="flex:1" id="pcopy">📋 نسخ هذا الأسبوع إلى التالي</button>
        <a class="btn btn-light" style="flex:1" target="_blank" rel="noopener" id="pwa" href="${waLink(waText())}">📲 إرسال عبر واتساب</a></div>`;
    $$('[data-add]').forEach(b => b.onclick = () => { openDay = openDay === b.dataset.add ? null : b.dataset.add; render(); });
    $$('[data-k]').forEach(b => b.onclick = () => { kind = b.dataset.k; subj = $('#psub').value; const t = $('#ptit').value, n = $('#pnote').value; render(); $('#ptit').value = t; $('#pnote').value = n; });
    $$('[data-del]').forEach(b => b.onclick = async () => {
      if (!confirm('حذف هذا البند؟')) return;
      const x = await sb.from('plan_items').delete().eq('id', b.dataset.del);
      if (x.error) return toast('تعذّر الحذف'); items = items.filter(i => i.id !== b.dataset.del); render();
    });
    $('#psave')?.addEventListener('click', async () => {
      const title = $('#ptit').value.trim(); if (!title) return toast('اكتب العنوان');
      subj = $('#psub').value.trim();
      $('#psave').disabled = true;
      const x = await sb.from('plan_items').insert({ teacher_id: S.user.id, on_date: openDay, kind, subject: subj, title, note: $('#pnote').value.trim() });
      if (x.error) { $('#psave').disabled = false; return toast('تعذّر الحفظ: ' + netMsg(x.error)); }
      toast('أُضيف ✔'); items = await q(sb.rpc('teacher_plan', { p_from: dkey(ws), p_to: dkey(we) })); render(); $('#ptit')?.focus();
    });
    $('#pcopy').onclick = async () => {
      if (!items.length) return toast('لا يوجد شيء لنسخه');
      if (!confirm('نسخ بنود هذا الأسبوع إلى الأسبوع التالي؟')) return;
      const x = await sb.rpc('copy_plan_week', { p_from: dkey(ws) });
      if (x.error) return toast(netMsg(x.error)); toast('تم النسخ ✔'); go('#/tplan/' + dkey(addDays(ws, 7)));
    };
  };
  render();
}

/* ---------- الطالب: تبويبات ---------- */
function studentTabs(a) {
  return `<div style="display:flex;gap:6px;margin:0 0 14px">${[['homework', '📝 الواجبات'], ['tests', '📋 الاختبارات'], ['plan', '📅 الجدول']].map(([h, t]) =>
    `<a class="btn ${a === h ? '' : 'btn-light'}" style="flex:1;padding:9px 4px;font-size:15px" href="#/${h}">${t}</a>`).join('')}</div>`;
}

/* ---------- الطالب: قائمة الاختبارات ---------- */
async function pageTests() {
  if (!S.user) { S.after = '#/tests'; return go('#/login'); }
  if (!isStudent()) return go(isTeacher() ? '#/teacher' : '#/');
  const list = await q(sb.rpc('my_tests'));
  const open = list.filter(t => t.status === 'open' && !t.submitted), wait = list.filter(t => t.status === 'open' && t.submitted),
    up = list.filter(t => t.status === 'upcoming'), cl = list.filter(t => t.status === 'closed');
  try { sessionStorage.setItem('mlk_tsn', String(open.length)); } catch (e) {}
  const meta = t => `${esc(t.teacher_name)}${t.subject ? ' · ' + esc(t.subject) : ''} · ${t.q_count} سؤالاً${t.duration_min ? ' · ' + t.duration_min + ' دقيقة' : ''}`;
  const row = (t, href, badge) => `<a class="row" href="${href}"><span style="font-size:20px">${kindIcon(t.kind)}</span><span class="grow" style="flex:1"><b>${esc(t.title)}</b><br><small class="muted">${meta(t)}</small></span>${badge}</a>`;
  $app.innerHTML = `
    <h1>📋 الاختبارات والتمارين</h1>${studentTabs('tests')}
    ${!list.length ? `<div class="notice n-info">لا توجد اختبارات حالياً. تظهر هنا اختبارات معلميك عند نشرها.</div><a class="btn btn-block" style="text-align:center" href="#/teachers">👩‍🏫 معلميّ</a>` : ''}
    ${open.length ? `<h2>🟢 مفتوحة الآن</h2><div class="list">${open.map(t => row(t, '#/take/' + t.id, `<span class="badge b-green">${t.started ? 'تابع' : 'ابدأ'}</span>`)).join('')}</div>
      <div class="muted small" style="margin-top:6px">تنتهي: ${open.map(t => esc(t.title) + ' ← ' + fmtDT(t.closes_at)).join(' · ')}</div>` : ''}
    ${wait.length ? `<h2>✅ سلّمت وتنتظر النتيجة</h2><div class="list">${wait.map(t => row(t, '#/tests', `<span class="badge b-gray">تظهر ${fmtDT(t.closes_at)}</span>`)).join('')}</div>` : ''}
    ${up.length ? `<h2>⏳ قادمة</h2><div class="list">${up.map(t => row(t, '#/tests', `<span class="badge b-amber">${fmtDT(t.opens_at)}</span>`)).join('')}</div>` : ''}
    ${cl.length ? `<h2>🔒 منتهية</h2><div class="list">${cl.map(t => row(t, '#/trev/' + t.id, t.started ? `<span class="badge ${t.q_count && t.score / t.q_count >= .5 ? 'b-green' : 'b-red'}">${t.score}/${t.q_count}</span>` : '<span class="badge b-gray">لم تحلّ</span>')).join('')}</div>` : ''}`;
}

/* ---------- الطالب: حل اختبار ---------- */
async function pageTake(id) {
  if (!S.user) { S.after = '#/take/' + id; return go('#/login'); }
  if (!isStudent()) return go('#/');
  if (OFF.isOffline()) { $app.innerHTML = '<div class="notice n-warn">تحتاج اتصالاً بالإنترنت لحل الاختبار.</div><a class="btn btn-light" href="#/tests">رجوع</a>'; return; }
  let t;
  try { t = await q(sb.rpc('test_start', { p_test: id })); }
  catch (e) { $app.innerHTML = `<div class="crumbs"><a href="#/tests">الاختبارات</a></div><div class="notice n-warn">${esc(netMsg(e))}</div>`; return; }
  const n = t.questions.length, ans = Array.from({ length: n }, (_, i) => (Array.isArray(t.answers) && Number.isInteger(t.answers[i])) ? t.answers[i] : null);
  let left0 = new Date(t.deadline) - new Date(t.now); const t0 = performance.now();
  let finished = false, tmr = null, sv = null;
  $app.innerHTML = `
    <div class="crumbs"><a href="#/tests">الاختبارات</a> › ${esc(t.title)}</div>
    <div id="tbar" style="position:sticky;top:58px;z-index:9;background:#fff;border:1px solid var(--line);border-radius:12px;padding:8px 14px;display:flex;align-items:center;justify-content:space-between;box-shadow:0 2px 6px rgba(0,0,0,.06)">
      <b id="tprog">0 / ${n}</b><b id="tmr" dir="ltr" style="font-size:20px">--:--</b></div>
    ${t.instructions ? `<div class="card" style="margin-top:10px">${nl2br(t.instructions)}</div>` : ''}
    <div id="tqs">${t.questions.map((x, i) => `
      <div class="card" style="margin-top:10px"><b>${i + 1}. ${esc(x.q)}</b>
        ${x.options.map((o, j) => `<label class="opt"><input type="radio" name="q${i}" value="${j}" ${ans[i] === j ? 'checked' : ''}><span>${OLET[j]}) ${esc(o)}</span></label>`).join('')}</div>`).join('')}</div>
    <button class="btn-block" id="tsub" style="margin:16px 0">✅ تسليم الإجابات</button>`;
  const prog = () => { $('#tprog').textContent = ans.filter(x => x !== null).length + ' / ' + n; };
  prog();
  const persist = () => { clearTimeout(sv); sv = setTimeout(() => sb.rpc('test_save', { p_test: id, p_answers: ans }).then(() => {}, () => {}), 700); };
  $$('#tqs input').forEach(inp => inp.onchange = () => { ans[+inp.name.slice(1)] = +inp.value; prog(); persist(); });
  const finish = async auto => {
    if (finished) return;
    const miss = ans.filter(x => x === null).length;
    if (!auto && !confirm(miss ? `بقيت ${miss} أسئلة بلا إجابة. هل تسلّم الآن؟` : 'تسليم الإجابات الآن؟ لا يمكن التعديل بعد التسليم.')) return;
    finished = true; clearInterval(tmr); clearTimeout(sv); $('#tsub').disabled = true;
    const send = async () => {
      const r = await sb.rpc('test_submit', { p_test: id, p_answers: ans });
      if (r.error) {
        $app.innerHTML = `<div class="notice n-bad">تعذّر التسليم: ${esc(netMsg(r.error))}</div><button class="btn-block" id="tretry">🔁 أعد المحاولة</button>`;
        $('#tretry').onclick = send; return;
      }
      dropSess('mlk_tsn');
      $app.innerHTML = `<div class="card" style="text-align:center"><div style="font-size:46px">✅</div><h2 style="margin:6px 0">${auto ? 'انتهى الوقت وسُلّمت إجاباتك' : 'تم تسليم إجاباتك'}</h2>
        <div class="muted">🔒 تظهر النتيجة والحل بعد انتهاء وقت الاختبار (${fmtDT(t.closes_at || t.deadline)}).</div></div>
        <a class="btn btn-block" style="text-align:center;margin-top:12px" href="#/tests">رجوع إلى الاختبارات</a>`;
    };
    await send();
  };
  $('#tsub').onclick = () => finish(false);
  const tick = () => {
    if (!location.hash.startsWith('#/take/' + id)) { clearInterval(tmr); return; }
    const left = left0 - (performance.now() - t0), el = $('#tmr'); if (!el) return clearInterval(tmr);
    el.textContent = mmss(left / 1000); el.style.color = left < 60000 ? 'var(--red)' : '';
    if (left <= 0) finish(true);
  };
  tmr = setInterval(tick, 1000); tick();
}

/* ---------- الطالب: مراجعة بعد الانتهاء ---------- */
async function pageTRev(id) {
  if (!S.user) { S.after = '#/trev/' + id; return go('#/login'); }
  if (!isStudent()) return go('#/');
  let r;
  try { r = await q(sb.rpc('test_review', { p_test: id })); }
  catch (e) { $app.innerHTML = `<div class="crumbs"><a href="#/tests">الاختبارات</a></div><div class="notice n-warn">${esc(netMsg(e))}</div>`; return; }
  const pct = r.total ? Math.round(r.score * 100 / r.total) : 0;
  $app.innerHTML = `
    <div class="crumbs"><a href="#/tests">الاختبارات</a> › ${esc(r.title)}</div>
    <h1>${kindIcon(r.kind)} ${esc(r.title)}</h1>
    <div class="card" style="text-align:center">${r.attempted ? `<div style="font-size:34px;font-weight:800">${r.score} / ${r.total}</div><div><span class="badge ${pct >= 80 ? 'b-green' : pct >= 50 ? 'b-amber' : 'b-red'}">${pct}%</span></div>` : '<div class="muted">لم تشارك في هذا الاختبار</div>'}</div>
    ${r.questions.map(x => { const mine = Number.isInteger(x.mine) ? x.mine : null, ok = mine === x.correct; return `
      <div class="card" style="margin-top:10px"><b>${x.pos}. ${esc(x.q)}</b> ${r.attempted ? (ok ? '✅' : mine === null ? '⚪' : '❌') : ''}
        ${x.options.map((o, j) => `<div class="opt ${j === x.correct ? 'ok' : j === mine ? 'no' : ''}" style="cursor:default"><span>${j === x.correct ? '✔' : j === mine ? '✖' : '▫️'} ${OLET[j]}) ${esc(o)}</span></div>`).join('')}
        ${x.explain ? `<div class="notice n-info" style="margin-top:6px">💡 ${esc(x.explain)}</div>` : ''}</div>`; }).join('')}`;
}

/* ---------- الطالب: الجدول الأسبوعي ---------- */
async function pagePlan(d) {
  if (!S.user) { S.after = '#/plan'; return go('#/login'); }
  if (!isStudent()) return go(isTeacher() ? '#/tplan' : '#/');
  const ws = weekStart(d ? parseD(d) : new Date()), we = addDays(ws, 6), today = dkey(new Date());
  const rows = await q(sb.rpc('my_plan', { p_from: dkey(ws), p_to: dkey(we) }));
  $app.innerHTML = `
    <h1>📅 جدول الأسبوع</h1>${studentTabs('plan')}
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">
      <a class="btn btn-light btn-sm" href="#/plan/${dkey(addDays(ws, -7))}">→ السابق</a>
      <b style="flex:1;text-align:center">${dShort(ws)} – ${dShort(we)}</b>
      <a class="btn btn-light btn-sm" href="#/plan/${dkey(addDays(ws, 7))}">التالي ←</a></div>
    ${dkey(weekStart(new Date())) !== dkey(ws) ? '<div style="text-align:center;margin-bottom:8px"><a href="#/plan">↩︎ العودة إلى هذا الأسبوع</a></div>' : ''}
    ${!rows.length ? '<div class="notice n-info">لم يضع معلموك جدولاً لهذا الأسبوع. إن لم تربط حسابك بمعلم فاربطه من «معلميّ».</div>' : ''}
    ${Array.from({ length: 7 }, (_, i) => {
      const dt = addDays(ws, i), k = dkey(dt), it = rows.filter(x => x.on_date === k);
      return `<div class="card" style="margin:0 0 8px;${k === today ? 'border-color:var(--green);background:var(--green-l)' : it.length ? '' : 'opacity:.65'}">
        <b>${DAYS_AR[i]} <span class="muted" style="font-weight:400">${dShort(dt)}</span>${k === today ? ' <span class="badge b-green">اليوم</span>' : ''}</b>
        ${it.length ? it.map(x => `<div style="display:flex;gap:8px;padding:7px 0;border-top:1px dashed var(--line)"><span>${PKINDS[x.kind][0]}</span>
          <span style="flex:1"><b>${esc(x.title)}</b>${x.item_subject ? ' <span class="muted">· ' + esc(x.item_subject) + '</span>' : ''}<br><small class="muted">${PKINDS[x.kind][1]} · ${esc(x.teacher_name)}</small>${x.note ? '<br><small>' + esc(x.note) + '</small>' : ''}</span></div>`).join('') : '<div class="muted small">—</div>'}</div>`; }).join('')}`;
}

async function pageRecovery() {
  $app.innerHTML = `<h1>كلمة مرور جديدة</h1><form id="af">
    <label>كلمة المرور الجديدة</label><input type="password" id="pw" required minlength="6" autocomplete="new-password">
    <button class="btn-block" style="margin-top:14px">حفظ</button></form>`;
  $('#af').onsubmit = async e => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: $('#pw').value });
    if (error) return toast(authErr(error.message));
    S.recovery = false; toast('تم تغيير كلمة المرور'); await loadSession(); renderNav(); go('#/');
  };
}

/* ---------- إصلاح عرض الأرقام: 10 000 كانت تظهر 000 10 في النص العربي ----------
   كل رقمين فأكثر تفصل بينهما مسافة يُلفّان في عنصر من اليسار إلى اليمين، في كل أنحاء التطبيق */
(function fixNumbers() {
  const RX = /\d+(?:[ \u00a0]\d+)+(?:\.\d+)?/g, SKIP = /^(SCRIPT|STYLE|TEXTAREA|INPUT|SELECT|OPTION|SVG|CODE)$/;
  const walk = root => {
    if (!root) return;
    if (root.nodeType === 3) return wrap(root);
    if (root.nodeType !== 1 || SKIP.test(root.nodeName.toUpperCase())) return;
    if (root.closest && root.closest('[dir=ltr]')) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), list = [];
    for (let n; (n = w.nextNode());) list.push(n);
    list.forEach(wrap);
  };
  const wrap = t => {
    const p = t.parentNode; if (!p || SKIP.test(p.nodeName.toUpperCase()) || (p.closest && p.closest('[dir=ltr]'))) return;
    const s = t.data; RX.lastIndex = 0; if (!RX.test(s)) return; RX.lastIndex = 0;
    const f = document.createDocumentFragment(); let i = 0, m;
    while ((m = RX.exec(s))) {
      if (m.index > i) f.appendChild(document.createTextNode(s.slice(i, m.index)));
      const sp = document.createElement('span'); sp.dir = 'ltr'; sp.style.unicodeBidi = 'isolate'; sp.textContent = m[0]; f.appendChild(sp); i = m.index + m[0].length;
    }
    if (i < s.length) f.appendChild(document.createTextNode(s.slice(i)));
    p.replaceChild(f, t);
  };
  new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(walk))).observe(document.body, { childList: true, subtree: true });
  walk(document.body);
})();

/* ---------- التشغيل ---------- */
sb.auth.onAuthStateChange(ev => {
  if (ev === 'PASSWORD_RECOVERY') { S.recovery = true; route(); }
});
(async function init() {
  try {
    await OFF.start();
    await Promise.all([loadSession(), loadSettings()]);
    renderNav();
    await route();
    if (S.user && !S.offlineUser && !OFF.isOffline() && OFF.due()) setTimeout(() => OFF.sync().then(() => { if (/^#\/me/.test(location.hash)) route(); else refreshIfChanged(); }), 1500);
  } catch (e) {
    $app.innerHTML = `<div class="notice n-bad">تعذّر الاتصال بالخادم. تأكد من ملف config.js ومن اتصال الإنترنت.<br><small>${esc(e.message || e)}</small></div>`;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
