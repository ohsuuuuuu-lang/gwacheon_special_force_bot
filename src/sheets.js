'use strict';
/**
 * 구글 시트 읽기/쓰기 (서비스 계정)
 *
 * 시트 구성은 기존 Apps Script 버전과 똑같습니다:
 *   설정 / 명단 / 전도단계 / 휴일 / 보고
 *   (+ 발송기록: 텔레그램 중복 발송 방지용 숨김 탭, 출결: 조장 출결 체크 — 둘 다 없으면 자동 생성)
 */
const { google } = require('googleapis');
const { normDate_ } = require('./logic');

const SHEET = {
  SETTINGS: '설정',
  MEMBERS: '명단',
  STAGES: '전도단계',
  HOLIDAYS: '휴일',
  REPORTS: '보고',
  SENT: '발송기록',
  ATTEND: '출결',
};
const ATTEND_HEADERS = ['날짜', '이름', '조', '상태', '사유', '기록시각'];
const REPORT_COLS = 14; // 제출시각 ~ 지각 (A:L) + ID (M) + 취소시각 (N)

const SHEET_ID = process.env.GOOGLE_SHEET_ID;

let clientPromise = null;
function client() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const json = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
      if (!json) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON 환경변수가 없습니다.');
      if (!SHEET_ID) throw new Error('GOOGLE_SHEET_ID 환경변수가 없습니다.');
      const auth = new google.auth.GoogleAuth({
        credentials: JSON.parse(json),
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
      });
      return google.sheets({ version: 'v4', auth: await auth.getClient() });
    })().catch(err => { clientPromise = null; throw err; });
  }
  return clientPromise;
}

const q = name => "'" + name + "'";
const str = v => String(v == null ? '' : v).trim();

/* ---------- 읽기 (짧은 캐시) ---------- */

let cache = null; // { at, data }
const CACHE_MS = 15 * 1000;

function invalidate() { cache = null; }

async function ensureSheets(sheets) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties.title' });
  const titles = meta.data.sheets.map(s => s.properties.title);
  const need = [
    { title: SHEET.SENT, hidden: true, header: ['발송키', '발송시각'] },
    { title: SHEET.ATTEND, hidden: false, header: ATTEND_HEADERS },
  ].filter(x => titles.indexOf(x.title) < 0);
  if (need.length) await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { requests: need.map(x => ({ addSheet: { properties: { title: x.title, hidden: x.hidden } } })) },
  });
  // 보고 탭 M·N 머리글 (보고 ID, 취소시각)
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!M1:N1', valueInputOption: 'RAW',
    requestBody: { values: [['ID', '취소']] },
  });
  for (const x of need) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: q(x.title) + '!A1', valueInputOption: 'RAW',
      requestBody: { values: [x.header] },
    });
  }
}

let sentSheetReady = false;

/** 모든 시트를 한 번에 읽어서 logic.buildCtx_ 가 쓰는 형태로 돌려줍니다. */
async function loadAll({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const sheets = await client();
  if (!sentSheetReady) { await ensureSheets(sheets); sentSheetReady = true; }

  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: SHEET_ID,
    ranges: [
      q(SHEET.SETTINGS) + '!A:C',
      q(SHEET.MEMBERS) + '!A:D',
      q(SHEET.STAGES) + '!A:C',
      q(SHEET.HOLIDAYS) + '!A:A',
      q(SHEET.REPORTS) + '!A:N',
      q(SHEET.SENT) + '!A:A',
      q(SHEET.ATTEND) + '!A:F',
    ],
    valueRenderOption: 'FORMATTED_VALUE',
  });
  const [setV, memV, stV, holV, repV, sentV, attV] = res.data.valueRanges.map(r => (r.values || []).slice(1));

  const settings = {};
  setV.forEach(r => { if (str(r[0])) settings[str(r[0])] = str(r[1]); });

  const members = memV
    .filter(r => str(r[0]) && str(r[2]).toUpperCase() !== 'FALSE')
    .map(r => ({ name: str(r[0]), group: str(r[1]) || '미분류', since: normDate_(r[3]) || '' }));

  const stages = stV.filter(r => str(r[0])).map(r => {
    const score = Number(r[1]) || 0;
    const kind = str(r[2]);
    return { name: str(r[0]), score, monthly: kind === '월' || (!kind && score === 0) };
  });

  const holidays = holV.map(r => normDate_(r[0])).filter(Boolean);

  const reports = repV.filter(r => str(r[2]) && !str(r[13])).map(r => ({
    id: str(r[12]),
    at: str(r[0]),
    date: normDate_(r[1]) || normDate_(r[0]),
    name: str(r[2]),
    group: str(r[3]),
    prospect: str(r[4]),
    reason: str(r[6]) === '미활동' ? str(r[9]) : '',
    contact: str(r[5]),
    type: str(r[6]),
    stage: str(r[7]),
    score: Number(r[10]) || 0,
    late: str(r[11]).toUpperCase() === 'Y',
  }));

  const sent = new Set(sentV.map(r => str(r[0])).filter(Boolean));

  // 출결: 같은 날짜·이름이 여러 줄이면 아래(나중) 줄이 최종
  const attend = (attV || []).filter(r => normDate_(r[0]) && str(r[1])).map(r => ({
    date: normDate_(r[0]),
    name: str(r[1]),
    group: str(r[2]),
    status: str(r[3]),
    reason: str(r[4]),
    at: str(r[5]),
  }));

  const data = { settings, members, stages, holidays, reports, sent, attend };
  cache = { at: Date.now(), data };
  return data;
}

/* ---------- 쓰기 ---------- */

/* ---------- 줄 추가: 항상 A열부터 (values.append 의 표 자동 감지가 열을 밀어내는 문제 방지) ---------- */
let sheetIds = null;
async function sheetIdOf(sheets, title) {
  if (!sheetIds || sheetIds[title] == null) {
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID, fields: 'sheets.properties(sheetId,title)' });
    sheetIds = {};
    meta.data.sheets.forEach(x => { sheetIds[x.properties.title] = x.properties.sheetId; });
  }
  if (sheetIds[title] == null) throw new Error('시트 탭이 없습니다: ' + title);
  return sheetIds[title];
}
async function appendRowsA(title, rows) {
  const sheets = await client();
  const sheetId = await sheetIdOf(sheets, title);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: { requests: [{ appendCells: {
      sheetId, fields: 'userEnteredValue',
      rows: rows.map(r => ({ values: r.map(v => (typeof v === 'number' && isFinite(v))
        ? { userEnteredValue: { numberValue: v } }
        : { userEnteredValue: { stringValue: String(v == null ? '' : v) } }) })),
    } }] },
  });
}

/** 열이 오른쪽으로 밀려 저장된 줄(A칸이 비어 있음)을 A열부터 다시 맞춥니다. 고친 줄 수를 돌려줌 */
async function repairShiftedRows(title) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(title) + '!A:AD' });
  const rows = res.data.values || [];
  const data = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (str(r[0])) continue;
    const k = r.findIndex(v => str(v));
    if (k <= 0) continue;
    const fixed = r.slice(k);
    while (fixed.length < 30) fixed.push('');
    data.push({ range: q(title) + '!A' + (i + 1) + ':AD' + (i + 1), values: [fixed] });
  }
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
    invalidate();
  }
  return data.length;
}

async function appendReport(row) {
  await appendRowsA(SHEET.REPORTS, [row.slice(0, REPORT_COLS)]);
  // 방금 쓴 줄을 캐시에 바로 넣어 둡니다 (시트를 곧바로 다시 읽으면 가끔 새 줄이 늦게 보여서)
  if (cache) {
    cache.data.reports.push({ id: str(row[12]), at: str(row[0]), date: str(row[1]), name: str(row[2]), group: str(row[3]), prospect: str(row[4]), contact: str(row[5]), reason: str(row[6]) === '미활동' ? str(row[9]) : '',
      type: str(row[6]), stage: str(row[7]), score: Number(row[10]) || 0, late: str(row[11]).toUpperCase() === 'Y' });
    cache.at = Date.now();
  }
}

async function markSent(key, at) {
  await appendRowsA(SHEET.SENT, [[key, at]]);
  if (cache) cache.data.sent.add(key);
}

async function appendAttendance(rows) {
  if (!rows.length) return;
  await appendRowsA(SHEET.ATTEND, rows);
  if (cache) {
    rows.forEach(r => cache.data.attend.push({ date: str(r[0]), name: str(r[1]), group: str(r[2]), status: str(r[3]), reason: str(r[4]), at: str(r[5]) }));
    cache.at = Date.now();
  }
}

/** 보고 취소: ID 로 줄을 찾아 N칸(취소)에 시각 기록. 돌려주는 값: { date, name, stage } 또는 null */
async function cancelReport(id, at) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!A:N' });
  const rows = res.data.values || [];
  for (let i = rows.length - 1; i >= 1; i--) {
    const r = rows[i];
    if (str(r[12]) !== id) continue;
    if (str(r[13])) return null;
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!N' + (i + 1), valueInputOption: 'RAW',
      requestBody: { values: [[at]] },
    });
    if (cache) { cache.data.reports = cache.data.reports.filter(x => x.id !== id); cache.at = Date.now(); }
    return { date: normDate_(r[1]) || normDate_(r[0]), name: str(r[2]), stage: str(r[7]) };
  }
  return null;
}

/** 진단용: 보고 탭 마지막 n줄 원본 */
async function rawReportTail(n) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!A:N' });
  const rows = res.data.values || [];
  return { total: rows.length, header: rows[0], tail: rows.slice(-n).map((r, i) => ({ row: rows.length - n + i + 1, r })) };
}

/** 보고 ID 로 줄을 찾아 섭외자(E칸) 이름을 바꿉니다. 바꾼 줄 번호 또는 null */
async function renameProspect(id, from, to) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!A:N' });
  const rows = res.data.values || [];
  for (let i = 1; i < rows.length; i++) {
    if (str(rows[i][12]) !== id || str(rows[i][4]) !== from) continue;
    await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!E' + (i + 1), valueInputOption: 'RAW', requestBody: { values: [[to]] } });
    invalidate();
    return i + 1;
  }
  return null;
}

/** 명단 탭 조 일괄 변경. groups: {이름: 조}, off: [명단에서 뺄 이름(C열 FALSE)]. 바뀐 줄 수를 돌려줌 */
async function updateMembers(groups, off) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.MEMBERS) + '!A:C' });
  const rows = res.data.values || [];
  const data = [];
  for (let i = 1; i < rows.length; i++) {
    const name = str(rows[i][0]);
    if (groups[name] && str(rows[i][1]) !== groups[name]) data.push({ range: q(SHEET.MEMBERS) + '!B' + (i + 1), values: [[groups[name]]] });
    if (off.indexOf(name) >= 0 && str(rows[i][2]).toUpperCase() !== 'FALSE') data.push({ range: q(SHEET.MEMBERS) + '!C' + (i + 1), values: [['FALSE']] });
  }
  if (data.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  cache = null;
  return data.length;
}

/** 설정 탭 값 바꾸기 (A열 키 → B열 값). 키가 없으면 맨 아래에 추가 */
async function setSetting(key, value) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.SETTINGS) + '!A:A' });
  const rows = res.data.values || [];
  const i = rows.findIndex(r => str(r[0]) === key);
  if (i >= 0) {
    await sheets.spreadsheets.values.update({ spreadsheetId: SHEET_ID, range: q(SHEET.SETTINGS) + '!B' + (i + 1), valueInputOption: 'RAW', requestBody: { values: [[value]] } });
  } else {
    await appendRowsA(SHEET.SETTINGS, [[key, value]]);
  }
  cache = null;
}

/** 이름·단계·월이 맞는 보고 줄을 모두 취소 (N칸 기록). 취소한 줄 [{row,name,date}] */
async function cancelReportsWhere(names, stage, month, mark) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!A:N' });
  const rows = res.data.values || [];
  const data = [], out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const date = normDate_(r[1]) || normDate_(r[0]) || '';
    if (names.indexOf(str(r[2])) < 0 || str(r[7]) !== stage || date.slice(0, 7) !== month || str(r[13])) continue;
    data.push({ range: q(SHEET.REPORTS) + '!N' + (i + 1), values: [[mark]] });
    out.push({ row: i + 1, name: str(r[2]), date });
  }
  if (data.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  cache = null;
  return out;
}

/**
 * 같은 날 같은 사람·같은 단계 보고가 2건 이상이면 마지막 1건만 취소 (N열 표시).
 * 섭외자 이름이 다르면 진짜 다른 보고일 수 있으니 건드리지 않고 skipped 로 돌려준다.
 */
async function cancelDuplicateReports(targets, mark) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.REPORTS) + '!A:N' });
  const rows = res.data.values || [];
  const data = [], done = [], skipped = [];
  targets.forEach(t => {
    const hit = [];
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const date = normDate_(r[1]) || normDate_(r[0]) || '';
      if (str(r[2]) === t.name && str(r[7]) === t.stage && date === t.date && !str(r[13])) hit.push({ row: i + 1, prospect: str(r[4]) });
    }
    if (hit.length < 2) { skipped.push(Object.assign({ why: hit.length + '건' }, t)); return; }
    const last = hit[hit.length - 1];
    if (hit.some(h => h.prospect !== last.prospect)) { skipped.push(Object.assign({ why: '섭외자 다름: ' + hit.map(h => h.prospect).join('/') }, t)); return; }
    data.push({ range: q(SHEET.REPORTS) + '!N' + last.row, values: [[mark]] });
    done.push(Object.assign({ row: last.row, prospect: last.prospect }, t));
  });
  if (data.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  cache = null;
  return { done, skipped };
}

/** 명단 D열(시작일)에 날짜 기록. 시작일 이전 날은 미제출·연속 미달성으로 세지 않는다. 이미 값이 있으면 그대로 둔다. */
async function setMemberSince(names, date) {
  const sheets = await client();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: q(SHEET.MEMBERS) + '!A:D' });
  const rows = res.data.values || [];
  const data = [], out = [];
  if (!str((rows[0] || [])[3])) data.push({ range: q(SHEET.MEMBERS) + '!D1', values: [['시작일']] });
  for (let i = 1; i < rows.length; i++) {
    const name = str(rows[i][0]);
    if (names.indexOf(name) >= 0 && !str(rows[i][3])) { data.push({ range: q(SHEET.MEMBERS) + '!D' + (i + 1), values: [[date]] }); out.push(name); }
  }
  if (data.length) await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_ID, requestBody: { valueInputOption: 'RAW', data } });
  cache = null;
  return out;
}

module.exports = { setMemberSince, cancelDuplicateReports, cancelReportsWhere, setSetting, updateMembers, renameProspect, repairShiftedRows, SHEET, rawReportTail, loadAll, appendReport, appendAttendance, cancelReport, markSent, invalidate };
