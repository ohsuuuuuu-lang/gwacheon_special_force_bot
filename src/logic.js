'use strict';
/**
 * 집계 · 메시지 로직 (구글 시트/텔레그램과 무관한 순수 함수)
 * 날짜는 모두 'yyyy-MM-dd' 문자열, 시각은 'HH:mm' (한국시간) 으로 다룹니다.
 */
const TZ = 'Asia/Seoul';

/** 한국시간 기준 포맷: 'date' → yyyy-MM-dd, 'hm' → HH:mm, 'full' → yyyy-MM-dd HH:mm:ss */
function fmtKST(d, kind) {
  const p = {};
  new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).forEach(x => { p[x.type] = x.value; });
  const date = p.year + '-' + p.month + '-' + p.day;
  const hm = p.hour + ':' + p.minute;
  return kind === 'date' ? date : kind === 'hm' ? hm : date + ' ' + hm + ':' + p.second;
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

/** 기본 공휴일 (시트 '휴일' 탭에 적은 날짜와 합쳐서 씀). 그 밖의 공휴일은 휴일 탭에 추가 */
const BUILTIN_HOLIDAYS = ['2026-12-25', '2027-01-01'];

function esc_(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function dashBase_(ctx) {
  const s = ctx.settings;
  return s.DASHBOARD_URL || (s.FORM_URL ? s.FORM_URL.replace(/\/?$/, '/') + 'dashboard' : '');
}
function dashLink_(ctx, params) {
  const base = dashBase_(ctx);
  if (!base) return '';
  const q = Object.keys(params).map(k => k + '=' + encodeURIComponent(params[k])).join('&');
  return base + (base.indexOf('?') >= 0 ? '&' : '?') + q;
}

/** 조별로 묶은 이름 목록: "• 1조: 이순영, 정효리" */
function byGroupLines_(ctx, list, fmt) {
  const lines = [];
  ctx.groups.forEach(g => {
    const xs = list.filter(x => x.group === g);
    if (xs.length) lines.push('• ' + esc_(g) + ': ' + xs.map(x => esc_(fmt ? fmt(x) : x.name)).join(', '));
  });
  return lines.join('\n');
}

function msgMorning_(ctx, date) {
  const s = ctx.settings;
  const dash = dashBase_(ctx);
  return [
    '📢 <b>[전체 대원] ' + labelDate_(date) + ' 활동보고</b>',
    '',
    '오늘 활동은 아래 링크로 보고해주세요.',
    '⏰ 마감: <b>' + ctx.deadline + '</b>',
    s.FORM_URL ? '\n✍️ 활동보고 하기: ' + s.FORM_URL : '',
    dash ? '\n📊 활동결과 대시보드: ' + dash : '',
  ].join('\n').trim();
}

function msgRemind_(ctx, date) {
  const home = computeHome_(ctx, date);
  if (!home.notSubmitted.length) return '';
  const left = minutes_(ctx.deadline) - minutes_(ctx.now.hm);
  const leftTxt = left >= 60 ? Math.floor(left / 60) + '시간' + (left % 60 ? ' ' + (left % 60) + '분' : '') : left + '분';
  return [
    '⏰ <b>[전체 대원] 보고 마감 ' + (left > 0 ? leftTxt + ' 전' : '임박') + '</b> (' + labelDate_(date) + ', 마감 ' + ctx.deadline + ')',
    '',
    '아직 보고하지 않은 분 (' + home.notSubmitted.length + '명)',
    byGroupLines_(ctx, home.notSubmitted),
    '',
    ctx.settings.FORM_URL ? '✍️ 활동보고 하기: ' + ctx.settings.FORM_URL : '',
    dashBase_(ctx) ? '\n📊 활동결과 대시보드: ' + dashBase_(ctx) : '',
  ].join('\n').trim();
}

function msgDeadline_(ctx, date) {
  const h = computeHome_(ctx, date);
  const total = ctx.members.length;
  const submitted = total - h.notSubmitted.length;
  const lines = [
    '🔔 <b>' + labelDate_(date) + ' 보고 마감 결과</b>',
    '',
    '제출 ' + submitted + '/' + total + '명 · 총 ' + h.stats.total + '점 · 달성 ' + h.stats.achievers + '명',
    '',
  ];
  if (h.notSubmitted.length) {
    lines.push('❌ <b>미제출 (' + h.notSubmitted.length + '명)</b>', byGroupLines_(ctx, h.notSubmitted), '');
  } else {
    lines.push('✅ 전원 제출 완료!', '');
  }
  const under = h.underTarget.filter(x => x.submitted);
  if (under.length) {
    lines.push('⚠️ <b>미달성 (' + under.length + '명 · 기준 ' + ctx.targetOn(date) + '점)</b>', byGroupLines_(ctx, under), '');
  }
  if (h.top3.length) {
    lines.push('🏆 <b>오늘 TOP3</b>');
    h.top3.forEach((x, i) => lines.push((i + 1) + '. ' + esc_(x.name) + ' ' + x.score + '점' + (countsText_(ctx, x.counts) ? ' — ' + countsText_(ctx, x.counts) : '')));
    lines.push('');
  }
  const link = dashLink_(ctx, { date: date });
  if (link) lines.push('📊 활동결과 대시보드: ' + link);
  return lines.join('\n').trim();
}

/** 주간보고 대상 주의 토요일: 일요일이면 방금 끝난 주, 월요일이면 지난주, 화~토면 이번 주 */
function weeklyTarget_(today) {
  const w = dow_(today);
  const sat = addDays_(weekStart_(today), 5);
  return (w === 1) ? addDays_(sat, -7) : sat;
}

function msgWeekly_(ctx, date) {
  const w = computeWeek_(ctx, date);
  const lines = [
    '📊 <b>주간보고</b> ' + labelDate_(w.days[0].date) + ' ~ ' + labelDate_(w.days[w.days.length - 1].date),
    '',
    '<b>[조별]</b>',
  ];
  w.groupRows.slice().sort((a, b) => b.score - a.score).forEach((g, i) => {
    const detail = w.stages.filter(st => g.counts[st]).map(st => st + ' ' + g.counts[st]).join(' · ');
    lines.push((i + 1) + '위 ' + esc_(g.name) + ' ' + g.score + '점' + (detail ? '  (' + detail + ')' : ''));
  });

  const people = w.personRows.filter(p => p.member);
  const mvp = people.filter(p => p.score > 0).sort((a, b) => b.score - a.score || b.reports - a.reports).slice(0, 3);
  if (mvp.length) {
    lines.push('', '🏅 <b>주간 MVP</b>');
    mvp.forEach((p, i) => lines.push((i + 1) + '. ' + esc_(p.name) + ' ' + p.score + '점 (' + p.reports + '건)'));
  }

  lines.push('', '<b>[개인별]</b>');
  ctx.groups.forEach(g => {
    const xs = people.filter(p => p.group === g);
    if (!xs.length) return;
    lines.push('• ' + esc_(g));
    xs.forEach(p => lines.push('  ' + esc_(p.name) + ' ' + p.score + '점 (' +
      ctx.dailyStages.map(st => st + ' ' + (p.counts[st] || 0)).join(', ') + ')'));
  });

  const missing = people.filter(p => p.submitDays < (p.days != null ? p.days : w.closedDays));
  if (missing.length) {
    lines.push('', '❌ <b>미제출일 있음</b>');
    lines.push(byGroupLines_(ctx, missing, p => p.name + '(' + ((p.days != null ? p.days : w.closedDays) - p.submitDays) + '일)'));
  }
  const mo = computeMonth_(ctx, date);
  if (mo.stages.length) {
    lines.push('', '🎯 <b>' + mo.month + '월 월목표 현황</b>');
    mo.groupRows.forEach(g => lines.push('• ' + esc_(g.name) + ': ' + mo.stages.map(st => st + ' ' + (g.counts[st] || 0) + '건').join(' · ')));
  }
  const link = dashLink_(ctx, { tab: 'week', date: date });
  if (link) lines.push('', '📊 주간현황: ' + link);
  return lines.join('\n').trim();
}


const LEADER_GROUP = '대장'; // 조별 순위·조별 점수에서 제외 (개인 명단에는 포함)

function buildCtx_(data) {
  const s = data.settings;
  const stageScore = new Map(data.stages.map(x => [x.name, x.score]));
  const memberGroup = new Map(data.members.map(m => [m.name, m.group]));
  const startDate = normDate_(s.START_DATE) || '2000-01-01';
  // 출결 누적 시작일(없으면 START_DATE). 이전 단톡방 출결을 누적에 넣을 때 사용
  const attendStartDate = normDate_(s.ATTEND_START_DATE) || '2026-10-19'; // 단톡방 이전 출결 포함
  // 일일목표: 설정 탭 TARGET_SCORE (모든 날짜). 날짜별로 다르게 하려면 TARGET_HISTORY('2026-12-01=6, 2026-12-09=3' — 그 날짜부터 적용)
  const curTarget = Number(s.TARGET_SCORE) || 0;
  const targetHist = String(s.TARGET_HISTORY || '').split(/[,\n]/).map(x => x.split('='))
    .filter(x => normDate_(x[0]) && String(x[1] || '').trim()).map(x => [normDate_(x[0]), Number(x[1]) || 0])
    .sort((a, b) => a[0].localeCompare(b[0]));
  function targetOn(d) {
    if (targetHist.length) {
      let t = curTarget;
      targetHist.forEach(h => { if (h[0] <= d) t = h[1]; });
      return t;
    }
    return curTarget;
  }

  const reports = data.reports
    .filter(r => r.date && r.date >= startDate)
    .map(r => Object.assign({}, r, {
      score: stageScore.has(r.stage) ? stageScore.get(r.stage) : r.score,
      group: memberGroup.get(r.name) || r.group || '미분류',
    }));

  const byDate = new Map();
  reports.forEach(r => {
    if (!byDate.has(r.date)) byDate.set(r.date, new Map());
    const m = byDate.get(r.date);
    const cur = m.get(r.name) || { name: r.name, group: r.group, score: 0, count: 0, onTime: false, counts: {} };
    cur.score += r.score;
    cur.count++;
    cur.counts[r.stage] = (cur.counts[r.stage] || 0) + 1;
    if (!r.late) cur.onTime = true;
    m.set(r.name, cur);
  });

  const groups = [];
  data.members.forEach(m => { if (groups.indexOf(m.group) < 0) groups.push(m.group); });
  reports.forEach(r => { if (groups.indexOf(r.group) < 0) groups.push(r.group); });
  // 1조, 2조, 3조 … 순서 (미분류는 맨 뒤)
  groups.sort((a, b) => (a === '미분류') - (b === '미분류') || a.localeCompare(b, 'ko', { numeric: true }));
  // 명단도 조 순서 → 가나다순으로 정렬 (미제출/미달성/리마인드 등 모든 목록에 적용)
  const members = data.members.slice().sort((x, y) => groups.indexOf(x.group) - groups.indexOf(y.group) || x.name.localeCompare(y.name, 'ko'));

  const empty = new Map();
  const since = new Map(members.map(m => [m.name, m.since || '']));
  return {
    settings: s,
    sinceOf: name => since.get(name) || '',
    target: targetOn((data.now && data.now.date) || todayStr_()),
    targetOn: targetOn,
    deadline: normHM_(s.DEADLINE) || '23:00',
    startDate: startDate,
    members: members,
    memberSet: new Set(members.map(m => m.name)),
    groups: groups,
    stages: data.stages,
    dailyStages: data.stages.filter(x => !x.monthly).map(x => x.name),
    monthlyStages: data.stages.filter(x => x.monthly).map(x => x.name),
    holidays: new Set(BUILTIN_HOLIDAYS.concat(data.holidays || [])),
    reports: reports,
    attend: data.attend || [],
    attendStartDate,
    attendDays: splitList_(s.ATTEND_DAYS || '월,수,금').map(x => WEEKDAYS.indexOf(x.charAt(0))).filter(x => x >= 0),
    attendTime: normHM_(s.ATTEND_TIME) || '09:30',
    attendDeadline: normHM_(s.ATTEND_DEADLINE) || '10:00',
    attendCheckBy: normHM_(s.ATTEND_MID_TIME) || '09:30', // 조장 체크 마감 시각
    now: data.now || { date: todayStr_(), hm: nowHM_() },
    day(date) { return byDate.get(date) || empty; },
  };
}

/** 그 날 집계가 끝났는지 (지난 날짜이거나, 오늘인데 마감이 지남) */
function isClosed_(ctx, date) {
  return date < ctx.now.date || (date === ctx.now.date && ctx.now.hm >= ctx.deadline);
}

/** 연속 미달성 일수 (보고일 월~토만, 휴일·일요일 제외, 집계 시작일 이전 제외) */
function streak_(ctx, name, date) {
  let d = isClosed_(ctx, date) ? date : addDays_(date, -1);
  let n = 0;
  const since = (ctx.sinceOf && ctx.sinceOf(name)) || '';
  for (let i = 0; i < 500 && d >= ctx.startDate && d >= since; i++) {
    if (isWorkday_(d, ctx.holidays)) {
      const x = ctx.day(d).get(name);
      if (x && x.score >= ctx.targetOn(d)) break;
      n++;
    }
    d = addDays_(d, -1);
  }
  return n;
}

/** 찾기를 노방이 아닌 유형(지인·온라인·기타 등)으로 이어 간 연속 보고일 수 (설정: FIND_OK_TYPES, 기본 '노방') */
function findWarn_(ctx, date) {
  const stage = ctx.settings.FIND_WARN_STAGE || '찾기';
  const ok = splitList_(ctx.settings.FIND_OK_TYPES || '노방');
  const types = splitList_(ctx.settings.TYPE_OPTIONS).filter(t => ok.indexOf(t) < 0);
  const hit = new Map(); // name -> Map(date -> Set(types))
  ctx.reports.forEach(r => {
    if (r.stage !== stage || !r.type || r.date > date) return;
    if (!hit.has(r.name)) hit.set(r.name, new Map());
    const m = hit.get(r.name);
    if (!m.has(r.date)) m.set(r.date, new Set());
    m.get(r.date).add(r.type);
  });
  // 그날 노방 찾기를 한 번이라도 했으면 그날은 해당 없음
  hit.forEach(m => m.forEach((ts, d) => { if ([...ts].some(t => ok.indexOf(t) >= 0)) m.delete(d); }));
  // 그날 만남·따기·복음방(찾기 외 일일 단계)을 했으면 그날도 해당 없음
  const other = ctx.dailyStages.filter(x => x !== stage);
  ctx.reports.forEach(r => {
    if (other.indexOf(r.stage) >= 0 && hit.has(r.name)) hit.get(r.name).delete(r.date);
  });
  const out = [];
  ctx.members.forEach(mb => {
    const m = hit.get(mb.name);
    if (!m) return;
    let d = date;
    if (!ctx.day(d).has(mb.name)) d = addDays_(d, -1); // 오늘 아직 보고가 없으면 어제까지 기준 (오늘 만남 등을 했으면 그대로 끊김)
    let n = 0;
    const used = new Set();
    for (let i = 0; i < 60 && d >= ctx.startDate; i++) {
      if (isWorkday_(d, ctx.holidays)) {
        if (!m.has(d)) break;
        n++;
        m.get(d).forEach(t => used.add(t));
      }
      d = addDays_(d, -1);
    }
    if (n >= 2) out.push({ name: mb.name, group: mb.group, days: n, types: types.filter(t => used.has(t)).concat([...used].filter(t => types.indexOf(t) < 0)) });
  });
  return out; // ctx.members 순서(1조부터 가나다순)
}

function sortKo_(a, b) { return a.name.localeCompare(b.name, 'ko'); }

function computeHome_(ctx, date) {
  const day = ctx.day(date);
  const rows = Array.from(day.values());
  const total = rows.reduce((a, r) => a + r.score, 0);
  const workday = isWorkday_(date, ctx.holidays);

  const groupScore = {};
  ctx.groups.forEach(g => { groupScore[g] = 0; });
  rows.forEach(r => { groupScore[r.group] = (groupScore[r.group] || 0) + r.score; });

  const memberDay = ctx.members.map(m => {
    const x = day.get(m.name);
    return { name: m.name, group: m.group, score: x ? x.score : 0, count: x ? x.count : 0, submitted: !!x, counts: dailyCounts_(ctx, x && x.counts) };
  });

  return {
    workday: workday,
    closed: isClosed_(ctx, date),
    stats: {
      active: rows.length,
      total: total,
      avg: rows.length ? Math.round((total / rows.length) * 10) / 10 : 0,
      achievers: rows.filter(r => r.score >= ctx.targetOn(date)).length,
      members: ctx.members.length,
    },
    top3: rows.slice()
      .sort((a, b) => b.score - a.score || b.count - a.count || sortKo_(a, b))
      .slice(0, 3)
      .map(r => ({ name: r.name, group: r.group, score: r.score, count: r.count, counts: dailyCounts_(ctx, r.counts) })),
    groupRank: Object.keys(groupScore)
      .filter(g => g !== LEADER_GROUP && (g !== '미분류' || groupScore[g] > 0))
      .map(g => ({ name: g, score: groupScore[g], max: ctx.members.filter(m => m.group === g).length * ctx.targetOn(date) }))
      .sort((a, b) => b.score - a.score),
    notSubmitted: workday ? memberDay.filter(x => !x.submitted) : [],
    late: rows.filter(r => !r.onTime).map(r => ({ name: r.name, group: r.group })),
    underTarget: workday
      ? memberDay.filter(x => x.score < ctx.targetOn(date))
        .sort((a, b) => ctx.groups.indexOf(a.group) - ctx.groups.indexOf(b.group) || sortKo_(a, b))
      : [],
    findWarn: findWarn_(ctx, date),
    noActivity: ctx.reports.filter(r => r.date === date && r.type === NO_ACTIVITY)
      .map(r => ({ name: r.name, group: r.group, reason: r.reason, time: (r.at || '').slice(11, 16) }))
      .sort((a, b) => ctx.groups.indexOf(a.group) - ctx.groups.indexOf(b.group) || sortKo_(a, b)),
    streaks: ctx.members
      .map(m => ({ name: m.name, group: m.group, days: streak_(ctx, m.name, date) }))
      .filter(x => x.days > 0), // ctx.members 순서 그대로: 1조부터, 조 안에서는 가나다순
  };
}

/** 일일 단계별 건수 (0건 포함) */
function dailyCounts_(ctx, counts) {
  const o = {};
  ctx.dailyStages.forEach(st => { o[st] = (counts && counts[st]) || 0; });
  return o;
}

/** "찾기 0건 · 만남 1건 · 따기 0건 · 복음방 0건" */
function countsText_(ctx, counts) {
  // 1건 이상인 단계만
  return ctx.dailyStages.filter(st => counts && counts[st] > 0).map(st => st + ' ' + counts[st] + '건').join(' · ');
}

/**
 * 월목표 기간: "N월 목표" = N월 1일 ~ 다음 달 개강등록일.
 * 설정 GOAL_CUTOFFS = 개강등록일 목록 (기본: 1/4, 2/12, 3/17, 4/14, 5/17, 6/16).
 *   12월 목표 12/1~1/4, 1월 목표 1/1~2/12, 2월 목표 2/1~3/17 … (앞 기간과 며칠 겹친다)
 * 첫 기간 이전 날짜는 달력 한 달, 마지막 개강등록일 이후는 그 달 1일부터 계속 센다.
 */
const GOAL_CUTOFFS_DEFAULT = '2027-01-04, 2027-02-12, 2027-03-17, 2027-04-14, 2027-05-17, 2027-06-16';
function goalPeriods_(ctx) {
  const raw = (ctx && ctx.settings && ctx.settings.GOAL_CUTOFFS) || GOAL_CUTOFFS_DEFAULT;
  const cuts = splitList_(raw).map(normDate_).filter(Boolean).sort();
  const md = d => Number(d.slice(5, 7)) + '/' + Number(d.slice(8, 10));
  const prevMonth1 = d => { const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)); return m === 1 ? (y - 1) + '-12-01' : y + '-' + pad2_(m - 1) + '-01'; };
  const list = cuts.map(c => { const from = prevMonth1(c); return { from: from, to: c, month: Number(from.slice(5, 7)), custom: true, range: md(from) + '~' + md(c) }; });
  if (cuts.length) { const last = cuts[cuts.length - 1], from = last.slice(0, 8) + '01'; list.push({ from: from, to: '9999-12-31', month: Number(from.slice(5, 7)), custom: true, range: md(from) + '~' }); }
  return list;
}
/** 그 날짜가 들어가는 기간들 (겹치는 날은 2개, 마감이 빠른 순) */
function activeGoalPeriods_(ctx, date) {
  return goalPeriods_(ctx).filter(p => p.from <= date && date <= p.to);
}
function goalPeriod_(ctx, date) {
  const act = activeGoalPeriods_(ctx, date);
  if (act.length) return act[0];
  const from = date.slice(0, 8) + '01';
  let to = from; while (addDays_(to, 1).slice(0, 7) === from.slice(0, 7)) to = addDays_(to, 1);
  const md = d => Number(d.slice(5, 7)) + '/' + Number(d.slice(8, 10));
  return { from: from, to: to, month: Number(date.slice(5, 7)), custom: false, range: md(from) + '~' + md(to) };
}
/** 누적현황 맨 위 결과 표: 가장 최근에 마감된 기간, 없으면 지금 진행 중인 기간 */
function goalResultPeriod_(ctx, date) {
  const done = goalPeriods_(ctx).filter(p => p.to < date);
  if (done.length) return Object.assign({}, done[done.length - 1], { ongoing: false });
  const cur = goalPeriod_(ctx, date);
  return cur.custom ? Object.assign({}, cur, { ongoing: true }) : null;
}

/** 월목표 현황 (신카접수·수신서작성·센터등록 등). calendar=true 면 달력 기준 한 달 */
function computeMonth_(ctx, date, calendar, period) {
  const per = period || (calendar ? { from: date.slice(0, 8) + '01', to: date.slice(0, 8) + '31', month: Number(date.slice(5, 7)) } : goalPeriod_(ctx, date));
  const from = per.from;
  const to = per.to;
  const stages = ctx.monthlyStages;
  const reports = ctx.reports.filter(r => r.date >= from && r.date <= to && stages.indexOf(r.stage) >= 0);
  const groupRows = ctx.groups.map(g => ({ name: g, counts: {}, total: 0 }));
  const people = {};
  reports.forEach(r => {
    let g = groupRows.filter(x => x.name === r.group)[0];
    if (!g) { g = { name: r.group, counts: {}, total: 0 }; groupRows.push(g); }
    g.counts[r.stage] = (g.counts[r.stage] || 0) + 1; g.total++;
    const p = people[r.name] || (people[r.name] = { name: r.name, group: r.group, counts: {}, total: 0 });
    p.counts[r.stage] = (p.counts[r.stage] || 0) + 1; p.total++;
  });
  return {
    month: per.month,
    from: from, to: to, range: per.range || '', ongoing: !!per.ongoing,
    stages: stages,
    groupRows: groupRows.filter(g => g.name !== LEADER_GROUP && (g.name !== '미분류' || g.total > 0)),
    personRows: Object.keys(people).map(k => people[k]).sort(goalPersonOrder_(ctx, stages)),
  };
}

/** 월목표 개인 순서: 센터등록 많은 순 → 수신서작성 → 신카접수 → 대장·1조·2조… → 이름 */
function goalPersonOrder_(ctx, stages) {
  const pick = re => stages.filter(st => re.test(st))[0];
  const keys = [pick(/센터/), pick(/수신/), pick(/신카/)].filter(Boolean);
  const gi = g => g === LEADER_GROUP ? -1 : (ctx.groups.indexOf(g) < 0 ? 99 : ctx.groups.indexOf(g));
  return (a, b) => {
    for (const k of keys) { const d = (b.counts[k] || 0) - (a.counts[k] || 0); if (d) return d; }
    return gi(a.group) - gi(b.group) || sortKo_(a, b);
  };
}

function blankAgg_(stages) {
  const counts = {};
  stages.forEach(s => { counts[s] = 0; });
  return { counts: counts, score: 0, reports: 0 };
}

function addToAgg_(agg, r) {
  if (agg.counts.hasOwnProperty(r.stage)) agg.counts[r.stage]++;
  agg.score += r.score;
  agg.reports++;
}

/** reports 를 조별/개인별로 집계. dates = 제출일/달성일 계산 대상 날짜 목록 */
function aggregate_(ctx, reports, dates) {
  const stages = ctx.stages.map(s => s.name);
  const groupAgg = {};
  ctx.groups.forEach(g => { groupAgg[g] = blankAgg_(stages); });
  const personAgg = {};
  ctx.members.forEach(m => { personAgg[m.name] = Object.assign(blankAgg_(stages), { group: m.group, member: true }); });

  reports.forEach(r => {
    if (!groupAgg[r.group]) groupAgg[r.group] = blankAgg_(stages);
    addToAgg_(groupAgg[r.group], r);
    if (!personAgg[r.name]) personAgg[r.name] = Object.assign(blankAgg_(stages), { group: r.group, member: false });
    addToAgg_(personAgg[r.name], r);
  });

  const personRows = Object.keys(personAgg).map(name => {
    const p = personAgg[name];
    let submitDays = 0, achieveDays = 0;
    const since = (ctx.sinceOf && ctx.sinceOf(name)) || '';
    const myDates = since ? dates.filter(d => d >= since) : dates; // 시작일 이전 날은 세지 않음
    myDates.forEach(d => {
      const x = ctx.day(d).get(name);
      if (x) submitDays++;
      if (x && x.score >= ctx.targetOn(d)) achieveDays++;
    });
    return Object.assign({ name: name, submitDays: submitDays, achieveDays: achieveDays, days: myDates.length }, p);
  });
  personRows.sort((a, b) => {
    const ga = ctx.groups.indexOf(a.group), gb = ctx.groups.indexOf(b.group);
    return ga - gb || sortKo_(a, b);
  });

  const groupRows = Object.keys(groupAgg)
    .filter(g => g !== LEADER_GROUP && (g !== '미분류' || groupAgg[g].reports > 0))
    .map(g => Object.assign({ name: g }, groupAgg[g]));

  return { stages: stages, groupRows: groupRows, personRows: personRows };
}

function computeWeek_(ctx, date) {
  const mon = weekStart_(date);
  const days = [0, 1, 2, 3, 4, 5].map(i => {
    const d = addDays_(mon, i);
    return { date: d, label: labelDate_(d), workday: isWorkday_(d, ctx.holidays), closed: isClosed_(ctx, d) };
  });
  const fri = days[days.length - 1].date; // 주의 마지막 보고일(토)
  const targetDays = days.filter(d => d.workday && d.closed && d.date >= ctx.startDate).map(d => d.date);
  const reports = ctx.reports.filter(r => r.date >= mon && r.date <= fri);
  const agg = aggregate_(ctx, reports, targetDays);

  // 개인별 요일 그리드
  const grid = ctx.members.map(m => ({
    name: m.name,
    group: m.group,
    cells: days.map(d => {
      if (!d.workday) return { s: 'off' };
      const x = ctx.day(d.date).get(m.name);
      if (x) return { s: x.score >= ctx.targetOn(d.date) ? 'ok' : 'under', score: x.score, late: !x.onTime };
      if (!d.closed || d.date < ctx.startDate) return { s: 'wait' };
      return { s: 'miss' };
    }),
  }));

  return Object.assign(agg, { days: days, closedDays: targetDays.length, grid: grid });
}

function computeCumulative_(ctx) {
  const dates = [];
  let d = ctx.startDate < '2000-01-02' ? (ctx.reports.reduce((m, r) => (r.date < m ? r.date : m), ctx.now.date)) : ctx.startDate;
  const from = d;
  for (let i = 0; i < 2000 && d <= ctx.now.date; i++) {
    if (isWorkday_(d, ctx.holidays) && isClosed_(ctx, d)) dates.push(d);
    d = addDays_(d, 1);
  }
  const agg = aggregate_(ctx, ctx.reports, dates);
  return Object.assign(agg, { from: from, to: ctx.now.date, closedDays: dates.length });
}

/* ---------- 출결 (월·수·금, 조장 체크) ---------- */

const ATTEND_STATUS = ['출석', '지각', '결석'];

function isAttendDay_(ctx, date) {
  return isWorkday_(date, ctx.holidays) && ctx.attendDays.indexOf(dow_(date)) >= 0;
}

/** 그 날 이름 → 최종 출결 기록 */
function attendOf_(ctx, date) {
  const m = new Map();
  ctx.attend.forEach(r => { if (r.date === date && ATTEND_STATUS.indexOf(r.status) >= 0) m.set(r.name, r); });
  return m;
}

function computeAttend_(ctx, date) {
  const rec = attendOf_(ctx, date);
  const counts = { 출석: 0, 지각: 0, 결석: 0, 미체크: 0 };
  const groups = [];
  ctx.groups.forEach(g => {
    const ms = ctx.members.filter(m => m.group === g);
    if (!ms.length) return;
    const rows = ms.map(m => {
      const r = rec.get(m.name);
      const status = r ? r.status : '';
      counts[status || '미체크']++;
      return { name: m.name, group: g, status: status, reason: r ? r.reason : '', at: r ? r.at : '' };
    });
    groups.push({ name: g, rows: rows, checked: rows.filter(x => x.status).length, total: rows.length });
  });
  const all = [].concat.apply([], groups.map(g => g.rows));
  return {
    date: date,
    label: labelDate_(date),
    isDay: isAttendDay_(ctx, date),
    days: ctx.attendDays.map(d => WEEKDAYS[d]),
    time: ctx.attendTime,
    deadline: ctx.attendCheckBy,
    counts: counts,
    groups: groups,
    late: all.filter(x => x.status === '지각'),
    absent: all.filter(x => x.status === '결석'),
    unchecked: all.filter(x => !x.status),
    uncheckedGroups: groups.filter(g => g.checked < g.total).map(g => g.name),
  };
}

/** 누적 출결 (출결일 기준, 오늘 포함) */
function computeAttendCum_(ctx, from, to) {
  const dates = [];
  let d = ctx.attendStartDate < '2000-01-02' ? (ctx.attend.reduce((m, r) => (r.date < m ? r.date : m), ctx.now.date)) : ctx.attendStartDate;
  if (from && from > d) d = from;
  to = to && to < ctx.now.date ? to : ctx.now.date;
  for (let i = 0; i < 2000 && d <= to; i++) {
    if (isAttendDay_(ctx, d) && attendOf_(ctx, d).size > 0) dates.push(d); // 기록 없는 날은 출결일 수에서 제외
    d = addDays_(d, 1);
  }
  const per = new Map(ctx.members.map(m => [m.name, { name: m.name, group: m.group, 출석: 0, 지각: 0, 결석: 0 }]));
  dates.forEach(dt => attendOf_(ctx, dt).forEach((r, name) => { const p = per.get(name); if (p) p[r.status]++; }));
  const rows = Array.from(per.values()).map(p => {
    const n = p.출석 + p.지각 + p.결석;
    return Object.assign(p, { checked: n, rate: n ? Math.round((p.출석 + p.지각) / n * 100) : null });
  });
  return { days: dates.length, rows: rows };
}

/** 날짜 이전(포함)의 가장 가까운 출결일 */
function lastAttendDay_(ctx, date) {
  let d = date;
  for (let i = 0; i < 30; i++) { if (isAttendDay_(ctx, d)) return d; d = addDays_(d, -1); }
  return date;
}

/** 연속 지각 / 연속 결석 (출결일 기준, 2회 이상). 그날 아직 체크 전이면 직전 출결일부터 */
function computeAttendStreaks_(ctx, date) {
  const days = [];
  let d = date;
  for (let i = 0; i < 400 && d >= ctx.attendStartDate && days.length < 60; i++) {
    if (isAttendDay_(ctx, d)) days.push(d);
    d = addDays_(d, -1);
  }
  const recs = days.map(x => attendOf_(ctx, x));
  const out = { late: [], absent: [] };
  ctx.members.forEach(m => {
    let i = 0;
    if (days[0] === date && !recs[0].has(m.name)) i = 1;
    const first = recs[i] && recs[i].get(m.name);
    if (!first || (first.status !== '지각' && first.status !== '결석')) return;
    const st = first.status, ds = [];
    for (; i < days.length; i++) {
      const r = recs[i].get(m.name);
      if (!r || r.status !== st) break;
      ds.push({ date: days[i], label: labelDate_(days[i]), reason: r.reason });
    }
    if (ds.length >= 2) out[st === '지각' ? 'late' : 'absent'].push({ name: m.name, group: m.group, days: ds.length, dates: ds });
  });
  return out;
}

/** 잦은 결석/지각: 출결 시작일~날짜 사이 2회 이상 (연속 아니어도), 많은 순 */
function computeFrequentAbsent_(ctx, date, status) {
  status = status || '결석';
  const dates = [];
  for (let d = ctx.attendStartDate < '2000-01-02' ? date : ctx.attendStartDate, i = 0; d <= date && i < 2000; d = addDays_(d, 1), i++) {
    if (isAttendDay_(ctx, d)) dates.push(d);
  }
  const recs = dates.map(x => attendOf_(ctx, x));
  return ctx.members.map(m => {
    const ds = [];
    dates.forEach((x, i) => { const r = recs[i].get(m.name); if (r && r.status === status) ds.push({ date: x, label: labelDate_(x), reason: r.reason }); });
    return { name: m.name, group: m.group, days: ds.length, dates: ds };
  }).filter(x => x.days >= 2).sort((a, b) => b.days - a.days);
}

/** 이번 달 출결표 (사람 × 출결일) */
function computeAttendMonth_(ctx, date) {
  const month = date.slice(0, 7);
  const dates = [];
  let d = month + '-01';
  while (d.slice(0, 7) === month && d <= ctx.now.date) { if (isAttendDay_(ctx, d) && d >= ctx.attendStartDate) dates.push(d); d = addDays_(d, 1); }
  // 기록이 하나도 없는 출결일은 표에서 뺌 (오늘은 체크 전이어도 표시)
  const kept = dates.filter(x => x === ctx.now.date || attendOf_(ctx, x).size > 0);
  dates.length = 0; kept.forEach(x => dates.push(x));
  const recs = dates.map(x => attendOf_(ctx, x));
  return {
    month: Number(month.slice(5)),
    dates: dates.map(x => ({ date: x, label: labelDate_(x) })),
    rows: ctx.members.map(m => ({ name: m.name, group: m.group, cells: recs.map(r => (r.get(m.name) || {}).status || '') })),
    // 결석 사유 (날짜순, 같은 날은 명단 순)
    absences: dates.reduce((out, x, i) => out.concat(ctx.members
      .filter(m => (recs[i].get(m.name) || {}).status === '결석')
      .map(m => ({ date: x, label: labelDate_(x), name: m.name, group: m.group, reason: recs[i].get(m.name).reason || '' }))), []),
  };
}

function msgAttendLink_(ctx, date) {
  const url = ctx.settings.ATTEND_URL || '';
  return [
    '📋 <b>[조장님] ' + labelDate_(date) + ' 출결 체크</b>',
    '',
    '조장님들, 출석 기준 <b>' + ctx.attendTime + '</b> 입니다.',
    '조원 출결(출석·지각·결석)을 <b>' + ctx.attendCheckBy + '</b>까지 체크해 주세요.',
    '결석은 사유를 꼭 적어 주세요 🙏',
    url ? '\n✅ 출결 체크하기: ' + url : '',
    url ? '\n📊 출결 대시보드: ' + url.replace(/\/?$/, '/') + 'dashboard' : '',
  ].join('\n').trim();
}

/** 09:50 출결 독촉: 아직 다 체크하지 않은 조만 (모두 끝났으면 보내지 않음) */
function msgAttendNudge_(ctx, date) {
  const a = computeAttend_(ctx, date);
  const left = a.groups.filter(g => g.checked < g.total);
  if (!left.length) return '';
  const lines = ['⏰ <b>[조장님] 출결 체크가 아직 끝나지 않았어요</b>', '', '체크가 남은 조 (결과 ' + ctx.attendDeadline + ')'];
  left.forEach(g => lines.push('• <b>' + esc_(g.name) + ' 조장님</b> (' + (g.total - g.checked) + '명 남음)'));
  if (ctx.settings.ATTEND_URL) lines.push('', '👉 ' + ctx.settings.ATTEND_URL);
  return lines.join('\n');
}

function msgAttendClose_(ctx, date, interim) { // interim: 09:30 중간 결과
  const a = computeAttend_(ctx, date);
  const c = a.counts;
  const lines = ['📋 <b>' + labelDate_(date) + (interim ? ' 출결 중간 결과' : ' 출결 결과') + '</b>', '',
    '출석 ' + c.출석 + ' · 지각 ' + c.지각 + ' · 결석 ' + c.결석 + (c.미체크 ? ' · 미체크 ' + c.미체크 : '')];
  if (a.late.length) lines.push('', '⏰ 지각: ' + a.late.map(x => esc_(x.name)).join(', '));
  if (a.absent.length) lines.push('', '🙅 결석: ' + a.absent.map(x => esc_(x.name)).join(', '));
  if (a.uncheckedGroups.length) {
    lines.push('', '❗ <b>출결 미체크</b>');
    a.groups.filter(g => g.checked < g.total).forEach(g =>
      lines.push('• ' + esc_(g.name) + ' 조장님: ' + g.rows.filter(x => !x.status).map(x => esc_(x.name)).join(', ')));
    if (ctx.settings.ATTEND_URL) lines.push('', '👉 체크: ' + ctx.settings.ATTEND_URL);
  }
  if (interim) lines.push('', '※ 최종 결과는 ' + ctx.attendDeadline + '에 올라와요');
  if (ctx.settings.ATTEND_URL) lines.push('', '📊 출결 대시보드: ' + ctx.settings.ATTEND_URL + '/dashboard');
  return lines.join('\n');
}

function computeAttendDashboard_(ctx, date) {
  return {
    mode: 'attend',
    date: date,
    label: labelDate_(date),
    today: ctx.now.date,
    days: ctx.attendDays.map(d => WEEKDAYS[d]),
    attendDays: ctx.attendDays,
    attend: computeAttend_(ctx, date),
    streaks: computeAttendStreaks_(ctx, date),
    frequentAbsent: computeFrequentAbsent_(ctx, date),
    frequentLate: computeFrequentAbsent_(ctx, date, '지각'),
    month: computeAttendMonth_(ctx, date),
    cum: computeAttendCum_(ctx),
    generatedAt: ctx.now.date + ' ' + ctx.now.hm,
  };
}

/* ---------- 내 현황 (개인 페이지) ---------- */

/** 같은 활동자가 같은 섭외자를 같은 단계로 이미 보고했는지. 있으면 그 보고, 없으면 null
 *  만남·복음방처럼 여러 번 가능한 단계는 설정 DUP_OK_STAGES (기본 '만남,복음방') — 그 외 단계는 모두 중복을 막습니다.
 *  연락처가 둘 다 적혀 있고 다르면 다른 사람으로 봅니다. */
function findDuplicate_(ctx, name, stage, prospect, contact, date) {
  // 만남·복음방 등은 다른 날이면 여러 번 가능, 같은 날 같은 사람은 중복으로 막음
  const okStages = splitList_(ctx.settings.DUP_OK_STAGES || '만남,복음방');
  const sameDayOnly = okStages.indexOf(stage) >= 0;
  if (sameDayOnly && !date) return null;
  const norm = v => String(v || '').replace(/\s+/g, '');
  const p = norm(prospect);
  if (!p) return null;
  return ctx.reports.filter(r => r.name === name && r.stage === stage && norm(r.prospect) === p &&
    (!sameDayOnly || r.date === date) &&
    !(contact && r.contact && String(r.contact) !== String(contact)))[0] || null;
}

function computeMe_(ctx, name, date) {
  const m = ctx.members.filter(x => x.name === name)[0];
  if (!m) return null;
  const ds = ctx.dailyStages;
  const mine = ctx.reports.filter(r => r.name === name);

  // 오늘
  const todayRows = mine.filter(r => r.date === date);
  const tc = {};
  todayRows.forEach(r => { tc[r.stage] = (tc[r.stage] || 0) + 1; });
  const todayScore = todayRows.reduce((a, r) => a + r.score, 0);

  // 이번 주 (월~토) + 순위
  const mon = weekStart_(date), fri = addDays_(mon, 5);
  const weekAgg = aggregate_(ctx, ctx.reports.filter(r => r.date >= mon && r.date <= fri), []);
  const ranked = weekAgg.personRows.filter(p => p.member).sort((a, b) => b.score - a.score);
  const me = ranked.filter(p => p.name === name)[0];
  const rank = me && me.score > 0 ? ranked.filter(p => p.score > me.score).length + 1 : null;
  const days = [0, 1, 2, 3, 4, 5].map(i => {
    const d = addDays_(mon, i);
    const x = ctx.day(d).get(name);
    const workday = isWorkday_(d, ctx.holidays);
    return { date: d, label: labelDate_(d), workday: workday, score: x ? x.score : 0, submitted: !!x,
      state: !workday ? 'off' : x ? (x.score >= ctx.targetOn(d) ? 'ok' : 'under') : (d > date || (d === date && !isClosed_(ctx, d)) ? 'wait' : 'miss') };
  });

  // 이번 달
  const mFrom = date.slice(0, 8) + '01', mTo = date.slice(0, 8) + '31';
  const monthRows = mine.filter(r => r.date >= mFrom && r.date <= mTo);
  const gp = goalPeriod_(ctx, date), gc = {};
  mine.filter(r => r.date >= gp.from && r.date <= gp.to).forEach(r => { gc[r.stage] = (gc[r.stage] || 0) + 1; });
  const mc = {};
  monthRows.forEach(r => { mc[r.stage] = (mc[r.stage] || 0) + 1; });
  const workdays = [];
  for (let d = mFrom; d <= date && d.slice(0, 7) === date.slice(0, 7); d = addDays_(d, 1)) {
    if (isWorkday_(d, ctx.holidays) && isClosed_(ctx, d) && d >= ctx.startDate) workdays.push(d);
  }
  const submitDays = workdays.filter(d => ctx.day(d).has(name)).length;
  const achieveDays = workdays.filter(d => { const x = ctx.day(d).get(name); return x && x.score >= ctx.targetOn(d); }).length;

  // 출결 (이번 달)
  const att = computeAttendCum_(ctx, mFrom, mTo).rows.filter(p => p.name === name)[0] || { 출석: 0, 지각: 0, 결석: 0, rate: null };
  const freqLate = computeFrequentAbsent_(ctx, date, '지각').filter(x => x.name === name)[0];
  const freqAbs = computeFrequentAbsent_(ctx, date, '결석').filter(x => x.name === name)[0];
  const todayAtt = attendOf_(ctx, date).get(name);

  // 알림
  const warn = [];
  const under = streak_(ctx, name, date);
  if (under >= 2 && todayScore < ctx.targetOn(date)) warn.push('🕯️ ' + under + '일 연속 미달성이에요. 오늘은 ' + ctx.targetOn(date) + '점 꼭 채워봐요!');
  const fw = findWarn_(ctx, date).filter(x => x.name === name)[0];
  if (fw) warn.push('🚶 ' + fw.days + '일째 ' + fw.types.join('·') + ' 찾기만 했어요. 노방찾기를 시도해 주세요!');
  if (freqLate) warn.push('⏰ 잦은 지각: 지금까지 지각 ' + freqLate.days + '회예요.');
  if (freqAbs) warn.push('🙅 잦은 결석: 지금까지 결석 ' + freqAbs.days + '회예요.');

  return {
    name: name, group: m.group, date: date, label: labelDate_(date), target: ctx.targetOn(date), deadline: ctx.deadline,
    workday: isWorkday_(date, ctx.holidays), dailyStages: ds, monthlyStages: ctx.monthlyStages,
    today: {
      score: todayScore, counts: tc,
      reports: todayRows.slice().sort((a, b) => (a.at || '').localeCompare(b.at || '')).map(r => ({ id: r.id, time: (r.at || '').slice(11, 16), stage: r.stage, type: r.type, score: r.score })),
    },
    week: { from: labelDate_(mon), to: labelDate_(fri), score: me ? me.score : 0, counts: me ? me.counts : {}, rank: rank, people: ranked.length, days: days },
    month: { month: Number(date.slice(5, 7)), score: monthRows.reduce((a, r) => a + r.score, 0), counts: mc, goalMonth: gp.month, goalRange: gp.range, goalCounts: gc, workdays: workdays.length, submitDays: submitDays, achieveDays: achieveDays },
    attend: { counts: { 출석: att.출석, 지각: att.지각, 결석: att.결석 }, rate: att.rate, today: todayAtt ? todayAtt.status : '', isDay: isAttendDay_(ctx, date) },
    warnings: warn,
  };
}

/* ---------- 월간 결산 (매월 1일) ---------- */

function msgMonthly_(ctx, month) { // month = 'yyyy-MM' (결산할 달)
  const from = month + '-01', to = month + '-31';
  const mm = Number(month.slice(5));
  const dates = [];
  for (let d = from; d.slice(0, 7) === month; d = addDays_(d, 1)) if (isWorkday_(d, ctx.holidays) && d >= ctx.startDate && d <= ctx.now.date) dates.push(d);
  const agg = aggregate_(ctx, ctx.reports.filter(r => r.date >= from && r.date <= to), dates);
  const people = agg.personRows.filter(p => p.member);
  const lines = ['📊 <b>' + mm + '월 결산</b> (보고일 ' + dates.length + '일)', ''];

  lines.push('<b>[조별 점수]</b>');
  agg.groupRows.slice().sort((a, b) => b.score - a.score).forEach((g, i) => lines.push((i + 1) + '위 ' + esc_(g.name) + ' ' + g.score + '점'));

  const mvp = people.filter(p => p.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
  if (mvp.length) {
    lines.push('', '🏅 <b>' + mm + '월 MVP</b>');
    mvp.forEach((p, i) => lines.push(['🥇', '🥈', '🥉'][i] + ' ' + esc_(p.name) + ' ' + p.score + '점'));
  }

  const mo = computeMonth_(ctx, from, true);
  if (mo.stages.length) {
    lines.push('', '🎯 <b>월목표</b>');
    mo.stages.forEach(st => {
      const who = mo.personRows.filter(p => p.counts[st]);
      lines.push('• ' + esc_(st) + ' ' + who.reduce((a, p) => a + p.counts[st], 0) + '건' +
        (who.length ? ' — ' + who.map(p => esc_(p.name) + (p.counts[st] > 1 ? ' ' + p.counts[st] : '')).join(', ') : ''));
    });
  }

  const full = people.filter(p => dates.length && p.submitDays === dates.length);
  if (full.length) lines.push('', '📝 <b>보고 개근</b> (' + full.length + '명)', byGroupLines_(ctx, full));

  const att = computeAttendCum_(ctx, from, to);
  if (att.days) {
    const perfect = att.rows.filter(p => p.checked === att.days && p.결석 === 0 && p.지각 === 0);
    lines.push('', '📋 <b>출결</b> (출결일 ' + att.days + '일)');
    if (perfect.length) lines.push('🌟 개근: ' + perfect.map(p => esc_(p.name)).join(', '));
    const tot = att.rows.reduce((a, p) => ({ 출석: a.출석 + p.출석, 지각: a.지각 + p.지각, 결석: a.결석 + p.결석 }), { 출석: 0, 지각: 0, 결석: 0 });
    lines.push('출석 ' + tot.출석 + ' · 지각 ' + tot.지각 + ' · 결석 ' + tot.결석);
  }

  lines.push('', '모두 수고 많으셨습니다 🙏');
  const link = dashLink_(ctx, { date: dates[dates.length - 1] || from, tab: 'cum' });
  if (link) lines.push('', '📊 누적현황: ' + link);
  return lines.join('\n');
}

function computeDashboard_(ctx, date) {
  return {
    date: date,
    label: labelDate_(date),
    today: ctx.now.date,
    target: ctx.targetOn(date),
    deadline: ctx.deadline,
    formUrl: ctx.settings.FORM_URL || '',
    dailyStages: ctx.dailyStages,
    stageTable: ctx.stages,
    home: computeHome_(ctx, date),
    month: computeMonth_(ctx, date),
    monthNext: (function () { const act = activeGoalPeriods_(ctx, date); return act.length > 1 ? computeMonth_(ctx, date, false, act[1]) : null; })(),
    monthPrev: (function () { const p = goalResultPeriod_(ctx, date); return p ? computeMonth_(ctx, date, false, p) : null; })(),
    week: computeWeek_(ctx, date),
    cum: computeCumulative_(ctx),
    generatedAt: ctx.now.date + ' ' + ctx.now.hm,
  };
}


function splitList_(s) {
  return String(s || '').split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
}

function pad2_(n) { return ('0' + n).slice(-2); }

function normDate_(v) {
  if (v instanceof Date) return fmtKST(v, 'date');
  const m = String(v || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  return m ? m[1] + '-' + pad2_(m[2]) + '-' + pad2_(m[3]) : '';
}

function normHM_(v) {
  if (v instanceof Date) return fmtKST(v, 'hm');
  const str = String(v || '');
  const m = str.match(/(\d{1,2}):(\d{2})/);
  if (!m) return '';
  let h = Number(m[1]);
  if (/오후|PM/i.test(str) && h < 12) h += 12;
  if (/오전|AM/i.test(str) && h === 12) h = 0;
  return pad2_(h) + ':' + m[2];
}

function minutes_(hm) { const p = hm.split(':'); return Number(p[0]) * 60 + Number(p[1]); }

function todayStr_() { return fmtKST(new Date(), 'date'); }
function nowHM_() { return fmtKST(new Date(), 'hm'); }

// 'yyyy-MM-dd' 문자열 날짜 계산 (UTC 정오 기준이라 시간대 영향 없음)
function s2d_(s) { return new Date(s + 'T12:00:00Z'); }
function d2s_(d) { return d.toISOString().slice(0, 10); }
function addDays_(s, n) { const d = s2d_(s); d.setUTCDate(d.getUTCDate() + n); return d2s_(d); }
function dow_(s) { return s2d_(s).getUTCDay(); }
function weekStart_(s) { const w = dow_(s); return addDays_(s, w === 0 ? -6 : 1 - w); }
// 보고일: 월~금, 그리고 토요일은 SAT_START 부터 (그 전 토요일은 집계 안 함)
const SAT_START = '2026-12-09';
const NO_ACTIVITY = '미활동'; // 섭외유형 '미활동': 전도단계 대신 사유를 적고 0점으로 제출
function isWorkday_(s, holidays) { const w = dow_(s); return (w >= 1 && w <= 5 || (w === 6 && s >= SAT_START)) && !(holidays && holidays.has(s)); }
function labelDate_(s) { const d = s2d_(s); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '(' + WEEKDAYS[d.getUTCDay()] + ')'; }

/** 월목표 단계(신카접수·수신서작성·센터등록 등) 제출 즉시 축하 메시지 */
/** 계절 테마: SEASON 설정(xmas|newyear) 또는 auto → 12/1~12/25 크리스마스, 그 외 새해 */
function seasonOf_(settings, date) {
  const v = String((settings && settings.SEASON) || 'auto').trim().toLowerCase();
  if (v === 'xmas' || v === 'newyear') return v;
  const md = String(date || '').slice(5);
  return md >= '12-01' && md <= '12-25' ? 'xmas' : 'newyear';
}

function msgCelebrate_(ctx, r) {
  const icon = /수신서/.test(r.stage) ? '📜' : /센터/.test(r.stage) ? '⛪' : /신카/.test(r.stage) ? '💌' : '🌟';
  const gp = goalPeriod_(ctx, r.date);
  const inP = x => x.date >= gp.from && x.date <= gp.to;
  // r.upto 가 있으면 그 보고까지만 센다 (지난 보고 축하를 다시 보낼 때 "몇 건째"가 맞도록)
  const pool = ctx.reports.slice(0, r.upto != null ? r.upto + 1 : ctx.reports.length);
  const teamCount = pool.filter(x => x.stage === r.stage && inP(x)).length;
  const mineCount = pool.filter(x => x.stage === r.stage && x.name === r.name && inP(x)).length;
  const lines = [
    seasonOf_(ctx.settings, r.date) === 'xmas' ? '🎉🎄 <b>축하합니다!</b> 🎄🎉' : '🎉🎍 <b>축하합니다!</b> 🎍🎉',
    '',
    icon + ' ' + esc_(r.group) + ' <b>' + esc_(r.name) + '</b>님 <b>' + esc_(r.stage) + '</b> 완료!',
    '',
    '✨ ' + gp.month + '월 특전대 ' + esc_(r.stage) + ' ' + teamCount + '건째' + (mineCount > 1 ? ' (' + esc_(r.name) + '님 ' + mineCount + '번째)' : ''),
    '모두 함께 축하해 주세요 👏👏',
  ];
  return lines.join('\n');
}

module.exports = {
  seasonOf_, goalPeriod_, goalPeriods_, activeGoalPeriods_, goalResultPeriod_,
  NO_ACTIVITY,
  findDuplicate_,
  TZ, WEEKDAYS, fmtKST,
  buildCtx_, computeDashboard_, computeHome_, computeWeek_, computeMonth_,
  msgMorning_, msgRemind_, msgDeadline_, msgWeekly_, msgCelebrate_, msgMonthly_, computeMe_, msgAttendLink_, msgAttendNudge_, msgAttendClose_, computeAttend_, computeAttendDashboard_, lastAttendDay_, isAttendDay_, ATTEND_STATUS, weeklyTarget_,
  isWorkday_, dow_, addDays_, labelDate_, normDate_, normHM_, minutes_, splitList_,
  todayStr_, nowHM_,
};
