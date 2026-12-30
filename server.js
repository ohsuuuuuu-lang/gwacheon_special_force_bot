'use strict';
/**
 * 신학 선봉 특전대 - 활동보고 취합 봇 & 대시보드 (Railway)
 *
 *  GET  /                 보고 폼
 *  GET  /dashboard        대시보드 (?date=yyyy-MM-dd&tab=home|week|cum)
 *  GET  /api/config       폼 설정 (명단, 단계, 유형 …)
 *  POST /api/report       보고 제출 → 구글 시트 '보고' 탭
 *  GET  /api/dashboard    대시보드 데이터
 *  GET  /me               내 현황 (개인 페이지)
 *  GET  /api/me           내 현황 데이터 (?name=)
 *  POST /api/report/cancel 방금 낸 보고 취소 (당일, 보고 ID 필요)
 *  GET  /admin/chat-ids   (ADMIN_KEY 필요) 봇에게 말 건 채팅 ID 확인 (관리자 알림 설정용)
 *  GET  /attend           출결 체크 (조장용, 월·수·금)
 *  GET  /attend/dashboard 출결 대시보드 (?date=&tab=home|month|cum)
 *  GET  /api/attend       오늘 출결 현황
 *  POST /api/attend       출결 저장 → 구글 시트 '출결' 탭
 *  GET  /admin/preview    (ADMIN_KEY 필요) 오늘 보낼 메시지 미리보기
 *  GET  /admin/celebrate  (ADMIN_KEY 필요) 월목표 축하 다시 보내기 (?date=, &send=1)
 *  GET  /admin/test-send  (ADMIN_KEY 필요) 텔레그램 연결 테스트
 *
 * 텔레그램 자동 발송: 1분마다 확인 (평일 아침 링크 · 리마인드 · 마감 결과, 주간보고)
 */
require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cron = require('node-cron');
const L = require('./src/logic');
const sheets = require('./src/sheets');

const PORT = process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const THEMES = { '1': 'cream', '2': 'night', '3': 'plaid' };
// 출결 대시보드 분위기 (설정 탭 ATTEND_THEME, 비우면 1)
/** 계절 테마: 설정 탭 SEASON (xmas | newyear | auto, 기본 auto → 12/1~12/25 크리스마스, 그 외는 새해) */
function seasonOf(settings) { return L.seasonOf_(settings, L.fmtKST(new Date(), 'date')); }
const ATT_THEMES = { '1': 'xmas att-gplaid', '2': 'xmas att-evergreen', '3': 'ice', '4': 'forest', '5': 'clean' };

/* ---------- 공통 ---------- */

/** 시트 '설정' 값 + 환경변수(우선) */
function effectiveSettings(s) {
  return Object.assign({}, s, {
    BOT_TOKEN: process.env.BOT_TOKEN || s.BOT_TOKEN || '',
    CHAT_ID: process.env.CHAT_ID || s.CHAT_ID || '',
    FORM_URL: PUBLIC_URL ? PUBLIC_URL + '/' : (s.FORM_URL || ''),
    DASHBOARD_URL: PUBLIC_URL ? PUBLIC_URL + '/dashboard' : (s.DASHBOARD_URL || ''),
    ATTEND_URL: PUBLIC_URL ? PUBLIC_URL + '/attend' : (s.ATTEND_URL || ''),
  });
}

async function getCtx(opts) {
  let data;
  try { data = await sheets.loadAll(opts); }
  catch (err) { alertAdmin('시트 읽기 실패', err.message); throw err; }
  lastSettings = effectiveSettings(data.settings);
  const ctx = L.buildCtx_(Object.assign({}, data, { settings: effectiveSettings(data.settings) }));
  return { ctx, data };
}

async function tg(settings, text, chatId) {
  const chat = chatId || settings.CHAT_ID;
  if (!settings.BOT_TOKEN || !chat) throw new Error('BOT_TOKEN / CHAT_ID 가 설정되지 않았습니다.');
  const res = await fetch('https://api.telegram.org/bot' + settings.BOT_TOKEN + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error('텔레그램 발송 실패: ' + res.status + ' ' + (await res.text()));
}

/* ---------- 관리자 오류 알림 (ADMIN_CHAT_ID: 환경변수 또는 설정 탭) ---------- */
const alerted = new Map(); // 같은 종류 알림은 1시간에 한 번
let lastSettings = {};
async function alertAdmin(kind, detail) {
  console.error('⚠️ [' + kind + '] ' + detail);
  const s = Object.assign({}, lastSettings, { BOT_TOKEN: process.env.BOT_TOKEN || lastSettings.BOT_TOKEN });
  const chat = process.env.ADMIN_CHAT_ID || s.ADMIN_CHAT_ID;
  if (!chat || !s.BOT_TOKEN) return;
  const now = Date.now();
  if (alerted.has(kind) && now - alerted.get(kind) < 60 * 60 * 1000) return;
  alerted.set(kind, now);
  const text = '⚠️ <b>특전대 보고봇 오류</b>\n\n종류: ' + kind + '\n내용: ' + String(detail).replace(/[<>&]/g, '').slice(0, 500) +
    '\n시각: ' + L.fmtKST(new Date(), 'full') + '\n\n(같은 오류는 1시간에 한 번만 알려요)';
  try { await tg(s, text, chat); } catch (e) { console.error('관리자 알림 실패:', e.message); }
}

const celebrated = new Set(); // 같은 보고 중복 제출 시 축하 중복 방지

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

/* ---------- 웹 ---------- */

const app = express();
app.use(express.json({ limit: '50kb' }));
// API 응답은 브라우저가 저장해 두지 않게 (항상 최신)
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(express.text({ type: 'text/plain', limit: '50kb' })); // 예전 폼(text/plain) 호환

const FORM_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const ME_HTML = fs.readFileSync(path.join(__dirname, 'public', 'me.html'), 'utf8');
const ATTEND_HTML = fs.readFileSync(path.join(__dirname, 'public', 'attend.html'), 'utf8');
const DASH_HTML = fs.readFileSync(path.join(__dirname, 'public', 'dashboard.html'), 'utf8');

app.get('/', (req, res) => res.type('html').send(FORM_HTML));
app.get('/attend', (req, res) => res.type('html').send(ATTEND_HTML));

function sendDashboard(mode) {
  return async (req, res) => {
    let theme = 'plaid', settingsCache = {};
    try { const { data } = await getCtx(); settingsCache = data.settings; theme = THEMES[String(data.settings.THEME || '3').trim()] || 'plaid'; } catch (e) { /* 기본 테마 */ }
    const tabs = mode === 'attend' ? ['home', 'month', 'cum'] : ['home', 'week', 'cum'];
    const init = {
      mode,
      date: isDate(req.query.date) ? req.query.date : '',
      tab: tabs.indexOf(req.query.tab) >= 0 ? req.query.tab : 'home',
      theme,
      season: seasonOf(settingsCache),
      attTheme: ATT_THEMES[String(settingsCache.ATTEND_THEME || '1').trim()] || 'xmas att-gplaid',
    };
    res.type('html').send(DASH_HTML
      .replace('__INIT_JSON__', JSON.stringify(init).replace(/</g, '\\u003c'))
      .replace('__THEME__', theme));
  };
}
app.get('/dashboard', sendDashboard('report'));
app.get('/attend/dashboard', sendDashboard('attend'));

app.get('/api/config', async (req, res) => {
  try {
    const { ctx } = await getCtx();
    const today = ctx.now.date;
    res.json({
      ok: true,
      members: ctx.members,
      stages: ctx.stages,
      // 전도단계별 안내 문구: 설정 탭 NOTICE_<단계> (예: NOTICE_만남). 기본은 만남 사진보고 안내
      stageNotices: Object.assign({
        '만남': '📸 반드시 창에 사진보고 해주세요.\n사진보고 미완료시 수치보고가 안됩니다.',
        '따기': '🗣️ 대장님과 반드시 피드백 진행해주시고\n창에 바로 후속 반응 올려주세요.',
        '복음방': '🗣️ 대장님과 반드시 피드백 진행해주시고\n창에 바로 후속 반응 올려주세요.',
      },
        Object.keys(ctx.settings).filter(k => k.indexOf('NOTICE_') === 0)
          .reduce((o, k) => { o[k.slice(7)] = ctx.settings[k]; return o; }, {})),
      types: L.splitList_(ctx.settings.TYPE_OPTIONS).filter(t => t !== L.NO_ACTIVITY).concat([L.NO_ACTIVITY]),
      deadline: ctx.deadline,
      target: ctx.target,
      today,
      todayLabel: L.labelDate_(today),
      workday: L.isWorkday_(today, ctx.holidays),
    });
  } catch (err) {
    console.error('config 오류:', err);
    res.status(500).json({ ok: false, error: '설정을 불러오지 못했습니다.' });
  }
});

app.post('/api/report', async (req, res) => {
  try {
    let b = req.body;
    if (typeof b === 'string') b = JSON.parse(b || '{}');
    const clean = v => String(v == null ? '' : v).trim();
    const name = clean(b.name);
    const prospect = clean(b.prospect).slice(0, 50);
    const contact = clean(b.contact).replace(/\D/g, '');
    const type = clean(b.type);
    const stage = clean(b.stage);
    const next = clean(b.next);
    const content = clean(b.content).slice(0, 2000);

    const { ctx } = await getCtx({ fresh: true });
    const member = ctx.members.filter(m => m.name === name)[0];
    if (!member) throw new Error('명단에 없는 활동자입니다: ' + name);
    const noAct = type === L.NO_ACTIVITY;
    let st;
    if (noAct) {
      // 미활동: 섭외자·전도단계 없이 사유만 (0점, 제출로는 인정)
      if (!content) throw new Error('미활동 사유를 적어 주세요.');
      st = { name: L.NO_ACTIVITY, score: 0, monthly: false };
    } else {
      if (!prospect) throw new Error('섭외자 이름을 입력하세요.');
      if (contact && contact.length !== 4) throw new Error('연락처는 끝 4자리 숫자로 입력하세요.');
      st = ctx.stages.filter(x => x.name === stage)[0];
      if (!st) throw new Error('전도단계를 선택하세요.');
      const types = L.splitList_(ctx.settings.TYPE_OPTIONS);
      if (types.length && types.indexOf(type) < 0) throw new Error('섭외유형을 선택하세요.');
      if (['예', '아니오'].indexOf(next) < 0) throw new Error('다음 만남 여부를 선택하세요.');
      const dup = L.findDuplicate_(ctx, name, stage, prospect, contact, ctx.now.date);
      if (dup) throw new Error('⚠️ 중복 보고예요: ' + prospect + ' 님은 ' + (dup.date === ctx.now.date ? '오늘 ' + (dup.at || '').slice(11, 16) : L.labelDate_(dup.date)) + '에 이미 ' + stage + '로 보고했어요.');
    }

    const now = new Date();
    const date = L.fmtKST(now, 'date');
    const hm = L.fmtKST(now, 'hm');
    const workday = L.isWorkday_(date, ctx.holidays);
    const late = workday && hm >= ctx.deadline;

    const id = crypto.randomBytes(6).toString('hex');
    try {
      await sheets.appendReport([L.fmtKST(now, 'full'), date, name, member.group, noAct ? '' : prospect, noAct ? '' : contact, type, st.name, noAct ? '' : next, content, st.score, late ? 'Y' : '', id]);
    } catch (err) { alertAdmin('보고 저장 실패', err.message); throw new Error('저장하지 못했습니다. 잠시 후 다시 시도해 주세요.'); }

    const after = (await getCtx()).ctx;

    // 월목표 단계(신카접수·수신서작성·센터등록 등)는 즉시 단톡방에 축하 메시지
    if (st.monthly) {
      const key = [date, name, stage, prospect, contact].join('|');
      if (!celebrated.has(key)) {
        celebrated.add(key);
        tg(after.settings, L.msgCelebrate_(after, { name, group: member.group, stage, date }))
          .then(() => console.log('🎉 축하 메시지 발송:', name, stage))
          .catch(e => { celebrated.delete(key); alertAdmin('축하 메시지 발송 실패', e.message); });
      }
    }
    const mine = after.day(date).get(name) || { score: st.score, count: 1 };
    res.json({ ok: true, id, date, score: st.score, todayScore: mine.score, todayCount: mine.count, target: after.target, late, workday });
  } catch (err) {
    console.warn('보고 제출 실패:', err.message);
    res.status(400).json({ ok: false, error: err.message || '제출 실패' });
  }
});

/* ---------- 출결 ---------- */

app.get('/api/attend', async (req, res) => {
  try {
    const { ctx } = await getCtx({ fresh: true });
    res.json(Object.assign({ ok: true, today: ctx.now.date, now: ctx.now.hm }, L.computeAttend_(ctx, ctx.now.date)));
  } catch (err) {
    console.error('attend 오류:', err);
    res.status(500).json({ ok: false, error: '출결 정보를 불러오지 못했습니다.' });
  }
});

app.post('/api/attend', async (req, res) => {
  try {
    let b = req.body;
    if (typeof b === 'string') b = JSON.parse(b || '{}');
    const { ctx } = await getCtx({ fresh: true });
    const date = ctx.now.date;
    if (!L.isAttendDay_(ctx, date)) throw new Error('오늘은 출결 체크일이 아닙니다.');
    const group = String(b.group || '').trim();
    const ms = new Map(ctx.members.filter(m => m.group === group).map(m => [m.name, m]));
    if (!ms.size) throw new Error('조를 선택하세요.');
    const prev = new Map();
    ctx.attend.forEach(r => { if (r.date === date) prev.set(r.name, r); });
    const at = L.fmtKST(new Date(), 'full');
    const rows = [];
    (Array.isArray(b.entries) ? b.entries : []).forEach(e => {
      const name = String(e.name || '').trim();
      const status = String(e.status || '').trim();
      const reason = String(e.reason || '').trim().slice(0, 200);
      if (!ms.has(name) || !status) return;
      if (L.ATTEND_STATUS.indexOf(status) < 0) throw new Error(name + ': 출결 상태가 올바르지 않습니다.');
      if (status === '결석' && !reason) throw new Error(name + '님 결석 사유를 적어 주세요.');
      const p = prev.get(name);
      if (p && p.status === status && (p.reason || '') === (status === '결석' ? reason : '')) return; // 바뀐 것만 기록
      rows.push([date, name, group, status, status === '결석' ? reason : '', at]);
    });
    await sheets.appendAttendance(rows);
    res.json({ ok: true, saved: rows.length });
  } catch (err) {
    console.warn('출결 저장 실패:', err.message);
    res.status(400).json({ ok: false, error: err.message || '저장 실패' });
  }
});

app.post('/api/report/cancel', async (req, res) => {
  try {
    let b = req.body;
    if (typeof b === 'string') b = JSON.parse(b || '{}');
    const id = String(b.id || '').trim();
    if (!/^[0-9a-f]{12}$/.test(id)) throw new Error('취소할 보고를 찾을 수 없습니다.');
    const today = L.fmtKST(new Date(), 'date');
    const { data } = await getCtx({ fresh: true });
    const r = data.reports.filter(x => x.id === id)[0];
    if (!r) throw new Error('이미 취소됐거나 찾을 수 없는 보고입니다.');
    if (r.date !== today) throw new Error('오늘 낸 보고만 취소할 수 있어요. 지난 보고는 관리자에게 말해 주세요.');
    const done = await sheets.cancelReport(id, L.fmtKST(new Date(), 'full'));
    if (!done) throw new Error('이미 취소된 보고입니다.');
    const { ctx } = await getCtx();
    const mine = ctx.day(today).get(r.name) || { score: 0, count: 0 };
    res.json({ ok: true, name: r.name, stage: r.stage, todayScore: mine.score, todayCount: mine.count, target: ctx.target });
  } catch (err) {
    console.warn('보고 취소 실패:', err.message);
    res.status(400).json({ ok: false, error: err.message || '취소 실패' });
  }
});

app.get('/me', (req, res) => res.type('html').send(ME_HTML));
app.get('/api/me', async (req, res) => {
  try {
    const { ctx } = await getCtx();
    const date = isDate(req.query.date) ? req.query.date : ctx.now.date;
    const out = L.computeMe_(ctx, String(req.query.name || '').trim(), date);
    if (!out) return res.status(404).json({ ok: false, error: '명단에 없는 이름입니다.' });
    res.json(Object.assign({ ok: true, formUrl: '/', season: seasonOf(ctx.settings), generatedAt: ctx.now.date + ' ' + ctx.now.hm }, out));
  } catch (err) {
    console.error('me 오류:', err);
    res.status(500).json({ ok: false, error: '불러오지 못했습니다.' });
  }
});

app.get('/api/dashboard', async (req, res) => {
  try {
    const { ctx, data } = await getCtx();
    const date = isDate(req.query.date) ? req.query.date : ctx.now.date;
    const out = req.query.mode === 'attend'
      ? L.computeAttendDashboard_(ctx, isDate(req.query.date) ? req.query.date : L.lastAttendDay_(ctx, ctx.now.date))
      : L.computeDashboard_(ctx, date);
    out.formUrl = PUBLIC_URL ? PUBLIC_URL + '/' : '/';
    out.theme = THEMES[String(data.settings.THEME || '3').trim()] || 'plaid';
    out.season = seasonOf(data.settings);
    out.attTheme = ATT_THEMES[String(data.settings.ATTEND_THEME || '1').trim()] || 'xmas att-gplaid';
    res.json(out);
  } catch (err) {
    console.error('대시보드 오류:', err);
    res.status(500).json({ error: '데이터를 불러오지 못했습니다.' });
  }
});

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY || req.query.key !== ADMIN_KEY) return res.status(403).send('forbidden');
  next();
}

app.get('/admin/preview', requireAdmin, async (req, res) => {
  const { ctx } = await getCtx({ fresh: true });
  const d = isDate(req.query.date) ? req.query.date : ctx.now.date;
  const parts = [
    '[아침]\n' + L.msgMorning_(ctx, d),
    '[리마인드]\n' + (L.msgRemind_(ctx, d) || '(전원 제출 → 발송 안 함)'),
    '[마감]\n' + L.msgDeadline_(ctx, d),
    '[주간보고]\n' + L.msgWeekly_(ctx, L.weeklyTarget_(d)),
    '[출결 링크]\n' + L.msgAttendLink_(ctx, d),
    '[출결 결과]\n' + L.msgAttendClose_(ctx, d),
    '[월간 결산]\n' + L.msgMonthly_(ctx, d.slice(0, 7)),
  ];
  res.type('text/plain').send(parts.join('\n\n────────────\n\n').replace(/<\/?b>/g, ''));
});

app.get('/admin/test-send', requireAdmin, async (req, res) => {
  try {
    const { ctx } = await getCtx();
    await tg(ctx.settings, '✅ 특전대 보고봇(Railway) 연결 테스트입니다.');
    res.send('sent');
  } catch (err) { res.status(500).send(err.message); }
});

// 지난 월목표 보고 축하 다시 보내기: ?date=YYYY-MM-DD (기본 오늘), &send=1 이면 발송 (없으면 미리보기)
app.get('/admin/celebrate', requireAdmin, async (req, res) => {
  try {
    const { ctx, data } = await getCtx({ fresh: true });
    // ?month=2026-12 이면 그 달 전체, 아니면 ?date= (기본 오늘)
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : '';
    const date = isDate(req.query.date) ? req.query.date : ctx.now.date;
    const monthly = new Set(ctx.monthlyStages);
    const targets = [];
    ctx.reports.forEach((r, idx) => {
      if (monthly.has(r.stage) && (month ? r.date.slice(0, 7) === month : r.date === date)) targets.push(Object.assign({ idx }, r));
    });
    const seen = {};
    const out = [];
    for (const r of targets) {
      const base = 'celebrate_' + r.date + '_' + r.name + '_' + r.stage;
      seen[base] = (seen[base] || 0);
      const key = base + '_' + seen[base]++;
      const text = L.msgCelebrate_(ctx, { name: r.name, group: r.group, stage: r.stage, date: r.date, upto: r.idx });
      if (data.sent.has(key)) { out.push('[이미 보냄] ' + r.name + ' ' + r.stage); continue; }
      if (req.query.send === '1') {
        await tg(ctx.settings, text);
        await sheets.markSent(key, L.fmtKST(new Date(), 'full'));
        out.push('[발송 완료] ' + r.name + ' ' + r.stage);
      } else {
        out.push('[미리보기]\n' + text);
      }
    }
    res.type('text/plain; charset=utf-8').send(out.length ? out.join('\n\n') : (month || date) + ' 에 월목표 단계 보고가 없습니다.');
  } catch (err) { res.status(500).send(err.message); }
});

app.get('/admin/chat-ids', requireAdmin, async (req, res) => {
  try {
    const token = process.env.BOT_TOKEN || lastSettings.BOT_TOKEN;
    const r = await (await fetch('https://api.telegram.org/bot' + token + '/getUpdates')).json();
    const chats = new Map();
    (r.result || []).forEach(u => { const m = u.message || u.my_chat_member || u.channel_post; if (m && m.chat) chats.set(m.chat.id, m.chat); });
    const lines = Array.from(chats.values()).map(c => c.id + '  ' + (c.type === 'private' ? '[개인] ' + [c.first_name, c.last_name].filter(Boolean).join(' ') + (c.username ? ' @' + c.username : '') : '[' + c.type + '] ' + (c.title || '')));
    res.type('text/plain; charset=utf-8').send(lines.length ? lines.join('\n') + '\n\n개인 채팅의 숫자를 ADMIN_CHAT_ID 로 넣으세요.' :
      '최근 메시지가 없습니다. 텔레그램에서 봇과 1:1 대화를 열고 아무 말이나 보낸 뒤 새로고침 하세요.');
  } catch (err) { res.status(500).send(err.message); }
});

app.get('/admin/test-alert', requireAdmin, async (req, res) => {
  alerted.delete('테스트');
  await alertAdmin('테스트', '관리자 알림이 잘 오는지 확인하는 메시지입니다.');
  res.send(process.env.ADMIN_CHAT_ID || lastSettings.ADMIN_CHAT_ID ? 'sent' : 'ADMIN_CHAT_ID 가 없습니다.');
});

app.get('/health', (req, res) => res.send('ok'));

/* ---------- 텔레그램 자동 발송 ---------- */

const sentLocal = new Set();
let ticking = false;

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const { ctx, data } = await getCtx({ fresh: true });
    const s = ctx.settings;
    const today = ctx.now.date;
    const hm = ctx.now.hm;
    const jobs = [];

    if (L.isWorkday_(today, ctx.holidays)) {
      jobs.push(['morning', s.MORNING_TIME, () => L.msgMorning_(ctx, today)]);
      L.splitList_(s.REMIND_TIMES).forEach((t, i) => jobs.push(['remind' + i, t, () => L.msgRemind_(ctx, today)]));
      jobs.push(['deadline', ctx.deadline, () => L.msgDeadline_(ctx, today)]);
    }
    if (L.isAttendDay_(ctx, today)) {
      jobs.push(['attend_link', s.ATTEND_LINK_TIME || '09:20', () => L.msgAttendLink_(ctx, today)]);
      jobs.push(['attend_close', ctx.attendDeadline, () => L.msgAttendClose_(ctx, today)]);
    }
    if (today.slice(8) === '01') {
      const prev = L.addDays_(today, -1).slice(0, 7);
      jobs.push(['monthly', s.MONTHLY_TIME || '09:00', () => L.msgMonthly_(ctx, prev)]);
    }
    const wd = L.WEEKDAYS.indexOf(String(s.WEEKLY_DAY || '일').trim().charAt(0));
    if (L.dow_(today) === (wd < 0 ? 0 : wd)) {
      jobs.push(['weekly', s.WEEKLY_TIME || '09:00', () => L.msgWeekly_(ctx, L.weeklyTarget_(today))]);
    }

    for (const [key, time, build] of jobs) {
      const at = L.normHM_(time);
      if (!at || hm < at) continue;
      const sk = today + '_' + key;
      if (data.sent.has(sk) || sentLocal.has(sk)) continue;
      sentLocal.add(sk);
      // 서버가 멈춰 있다가 늦게 깨어난 경우 10분 넘게 지난 작업은 보내지 않음
      if (L.minutes_(hm) - L.minutes_(at) > 10) { await sheets.markSent(sk, L.fmtKST(new Date(), 'full') + ' (건너뜀)'); continue; }
      const text = build();
      if (text) {
        try { await tg(s, text); } catch (err) { sentLocal.delete(sk); alertAdmin(key + ' 발송 실패', err.message); continue; }
        console.log('📨 발송: ' + sk);
      }
      await sheets.markSent(sk, L.fmtKST(new Date(), 'full'));
    }
  } catch (err) {
    alertAdmin('자동 발송 오류', err.message);
  } finally {
    ticking = false;
  }
}

if (process.env.SCHEDULER !== 'off') {
  cron.schedule('* * * * *', tick, { timezone: L.TZ });
  console.log('⏰ 텔레그램 자동 발송 스케줄러 시작 (1분 간격)');
}

/** 12/10 조 재편성 (4개 조 + 대장). 한 번만 실행 */
async function regroup1210() {
  const KEY = 'regroup_2026_12_10';
  const data = await sheets.loadAll({ fresh: true });
  if (data.sent.has(KEY)) return;
  const G = { '대장': ['서은주'], '1조': ['이순영', '공명승', '정효리', '최순주', '홍연우'], '2조': ['황윤희', '김경화', '박선하', '홍미연', '양섬김'],
    '3조': ['최서인', '김동진', '조혜리', '강성은'], '4조': ['노재선', '도은정', '정경아', '황민서'] };
  const map = {};
  Object.keys(G).forEach(g => G[g].forEach(n => { map[n] = g; }));
  const n = await sheets.updateMembers(map, ['이진주', '서수민']);
  await sheets.markSent(KEY, new Date().toISOString());
  console.log('👥 조 재편성: 명단 ' + n + '칸 변경');
}

/** 단톡방 이전 출결 기록(data/attend_history.tsv)을 출결 탭에 한 번만 넣습니다.
 *  이미 같은 날짜·이름 기록이 있으면 건너뜀(봇으로 체크한 기록 우선). */
async function importAttendHistory() {
  const KEY = 'import_attend_history_v1';
  const file = path.join(__dirname, 'data', 'attend_history.tsv');
  if (!fs.existsSync(file)) return;
  const data = await sheets.loadAll({ fresh: true });
  if (data.sent.has(KEY)) return;
  const have = new Set(data.attend.map(a => a.date + '|' + a.name));
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => l.split('\t'))
    .filter(r => r.length >= 6 && !have.has(r[0] + '|' + r[1]));
  if (rows.length) await sheets.appendAttendance(rows);
  await sheets.markSent(KEY, new Date().toISOString());
  console.log('📥 이전 출결 기록 ' + rows.length + '줄 추가');
}

app.listen(PORT, () => {
  console.log('✅ 서버 시작: 포트 ' + PORT + (PUBLIC_URL ? ' · ' + PUBLIC_URL : ''));
  // 진단: 보고 탭 마지막 줄들과 오늘 집계
  setTimeout(async () => {
    try {
      for (const tab of [sheets.SHEET.REPORTS, sheets.SHEET.ATTEND, sheets.SHEET.SENT]) {
        const n = await sheets.repairShiftedRows(tab);
        if (n) console.log('🛠️ ' + tab + ' 탭: 열이 밀린 줄 ' + n + '개를 A열부터 바로잡음');
      }
    } catch (e) { console.log('🛠️ 시작 점검 실패', e.message); }
    try { // 12/10 요청: 리마인드 21:00, 22:00 (한 번만)
      const d = await sheets.loadAll({ fresh: true });
      if (!d.sent.has('remind_times_2200')) {
        await sheets.setSetting('REMIND_TIMES', '21:00, 22:00');
        await sheets.markSent('remind_times_2200', new Date().toISOString());
        console.log('⚙️ REMIND_TIMES → 21:00, 22:00');
      }
    } catch (e) { console.log('⚙️ 설정 변경 실패', e.message); }
    try { // 12/11 요청: 서은주·김동진·최서인 12월 수신서작성 보고 취소 (한 번만)
      const d = await sheets.loadAll({ fresh: true });
      if (!d.sent.has('cancel_susin_1211')) {
        const who = ['서은주', '김동진', '최서인'];
        const xs = d.reports.filter(r => r.stage === '수신서작성' && who.indexOf(r.name) >= 0 && r.date.slice(0, 7) === '2026-12' && r.id);
        for (const r of xs) await sheets.cancelReport(r.id, '수신서작성 정리(12/11)');
        await sheets.markSent('cancel_susin_1211', new Date().toISOString());
        console.log('🧹 수신서작성 취소: ' + xs.map(r => r.name + ' ' + r.date).join(', '));
      }
    } catch (e) { console.log('🧹 수신서작성 취소 실패', e.message); }
    try { // 남은 수신서작성(ID 없는 줄) 취소
      const d = await sheets.loadAll({ fresh: true });
      if (!d.sent.has('cancel_susin_1211b')) {
        const xs = await sheets.cancelReportsWhere(['서은주', '김동진', '최서인'], '수신서작성', '2026-12', '수신서작성 정리(12/11)');
        await sheets.markSent('cancel_susin_1211b', new Date().toISOString());
        console.log('🧹 수신서작성 추가 취소: ' + xs.map(x => x.name + ' ' + x.date + ' (' + x.row + '행)').join(', '));
      }
    } catch (e) { console.log('🧹 수신서작성 추가 취소 실패', e.message); }
    try {
      const d0 = await sheets.loadAll({ fresh: true });
      if (!d0.sent.has('dedupe_sinka_1228')) {
        const x = await sheets.cancelDuplicateReports([
          { name: '홍연우', date: '2026-12-09', stage: '신카접수' },
          { name: '서은주', date: '2026-12-10', stage: '신카접수' },
          { name: '황민서', date: '2026-12-11', stage: '신카접수' },
        ], '중복 신카접수 정리(12/28)');
        await sheets.markSent('dedupe_sinka_1228', new Date().toISOString());
        console.log('🧹 중복 신카접수 취소: ' + (x.done.map(r => r.name + ' ' + r.date + ' ' + r.prospect + ' (' + r.row + '행)').join(', ') || '없음') +
          (x.skipped.length ? ' / 건너뜀: ' + x.skipped.map(r => r.name + ' ' + r.date + ' ' + r.why).join(', ') : ''));
      }
    } catch (e) { console.log('🧹 중복 신카접수 취소 실패', e.message); }
    try {
      const d1 = await sheets.loadAll({ fresh: true });
      if (!d1.sent.has('cancel_center_choi_1228')) {
        const xs = await sheets.cancelReportsWhere(['최서인'], '센터등록', '2026-12', '센터등록 정리(12/28)');
        await sheets.markSent('cancel_center_choi_1228', new Date().toISOString());
        console.log('🧹 최서인 센터등록 취소: ' + (xs.map(x => x.name + ' ' + x.date + ' (' + x.row + '행)').join(', ') || '없음'));
      }
    } catch (e) { console.log('🧹 최서인 센터등록 취소 실패', e.message); }
    try {
      const d2 = await sheets.loadAll({ fresh: true });
      if (!d2.sent.has('member_since_1230')) {
        const xs = await sheets.setMemberSince(['김계영', '김세아', '서인애', '이진주', '조아란'], '2026-12-30');
        await sheets.markSent('member_since_1230', new Date().toISOString());
        console.log('🗓️ 새 인원 시작일(12/30) 기록: ' + (xs.join(', ') || '없음'));
      }
    } catch (e) { console.log('🗓️ 새 인원 시작일 기록 실패', e.message); }
    try {
      const d3 = await sheets.loadAll({ fresh: true });
      if (!d3.sent.has('member_since_ahn_1216')) {
        const xs = await sheets.setMemberSince(['안도은'], '2026-12-16');
        await sheets.markSent('member_since_ahn_1216', new Date().toISOString());
        console.log('🗓️ 안도은 시작일(12/16) 기록: ' + (xs.join(', ') || '없음'));
      }
    } catch (e) { console.log('🗓️ 안도은 시작일 기록 실패', e.message); }
    try { await regroup1210(); } catch (e) { console.log('👥 조 재편성 실패', e.message); }
    try {
      const d = await sheets.loadAll({ fresh: true });
      const by = {};
      d.members.forEach(m => { (by[m.group] = by[m.group] || []).push(m.name); });
      console.log('🎨 테마: ' + seasonOf(d.settings) + ' (SEASON=' + (d.settings.SEASON || '없음') + ')');
      console.log('👥 현재 명단: ' + Object.keys(by).sort().map(g => g + '(' + by[g].length + ') ' + by[g].join(',')).join(' / '));
    } catch (e) { /* 진단용 */ }
    try { await importAttendHistory(); } catch (e) { console.log('📥 이전 출결 가져오기 실패', e.message); }
  }, 3000);
});

module.exports = { app, tick };
