#!/usr/bin/env node
/* =============================================================================
 * 정가계부 문자 파서(SmsJs) 단위 테스트 — Node 실행
 *   실행: node scripts/test_sms_parser.js
 *
 * src/app.js 의 SmsJs(문자 인식 테스터) 블록과
 * supabase/functions/sms-ingest/index.ts 의 createSmsJs(Edge Function) 블록을
 * 그대로 꺼내 각각 실행하고, 두 구현이 같은 결과를 내는지(패리티)까지 확인한다.
 *
 * 검사 범위
 *   A. 2026-12-28 현대 체크 병원 결제 문자 오매칭(영희 Z워크) 재현 케이스 4종
 *   B. 소유자 감지 — 성(姓)+2글자 닉네임('홍길동 님'), 기존 닉네임 단독·마스킹 우선순위 유지
 *   C. 카드 종류(체크/신용) 추출과 가맹점 '체크인호텔' 오탐 방지
 *   D. 기존 파서 회귀 — 카드사 9종·하나6913·엘지헬로비전(LG 영문 제외)·취소·입금/출금
 *   E. 다중 키워드(쉼표 구분 "의원, 병원") 매칭 — 병원/의원 모두 분류·가계부 변경, 천 단위 쉼표 보호
 *   H. v30 — 현대 Z work/Z워크 서브카드 인식 · work↔워크 정규화 매칭
 *   F. 구조 검사 — 두 구현 블록 동일성 · 구현 간 결과 패리티
 * ============================================================================= */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const APP_PATH = path.join(ROOT, 'src', 'app.js');
const EDGE_PATH = path.join(ROOT, 'supabase', 'functions', 'sms-ingest', 'index.ts');
const appSrc = fs.readFileSync(APP_PATH, 'utf8');
const edgeSrc = fs.readFileSync(EDGE_PATH, 'utf8');

// --- src/app.js 의 SmsJs 블록 -------------------------------------------------
const APP_START = '  var SmsJs = (function () {';
const BLOCK_END = '    return { processText: processText, sha256Hex: sha256Hex, matchRoute: matchRoute, matchCategory: matchCategory };\n  })();';

function extractAppBlock(src) {
  const s = src.indexOf(APP_START);
  const e = src.indexOf(BLOCK_END, s);
  if (s < 0 || e < 0) throw new Error('app.js 에서 SmsJs 블록을 찾지 못했습니다');
  return src.slice(s, e + BLOCK_END.length);
}

// --- sms-ingest/index.ts 의 createSmsJs 블록 ---------------------------------
function extractCreateSmsJs(src) {
  const s = src.indexOf('function createSmsJs(memberNames) {');
  const endMark = '\n  return SmsJs;\n}\n';
  const e = src.indexOf(endMark, s);
  if (s < 0 || e < 0) throw new Error('index.ts 에서 createSmsJs 블록을 찾지 못했습니다');
  return src.slice(s, e + endMark.length);
}

const APP_BLOCK = extractAppBlock(appSrc);
const EDGE_BLOCK = extractCreateSmsJs(edgeSrc);

function makeAppSmsJs(members) {
  const code =
    'function pad2(n){ return n < 10 ? "0" + n : String(n); }\n' +
    'var __members = ' + JSON.stringify(members) + ';\n' +
    'function householdMemberNames(){ return __members; }\n' +
    'function sha256Hex(){ return ""; }\n' +
    APP_BLOCK + '\nreturn SmsJs;';
  return new Function(code)();
}

function makeEdgeSmsJs(members) {
  const code =
    'function sha256Hex(){ return ""; }\n' +
    EDGE_BLOCK + '\nreturn createSmsJs(' + JSON.stringify(members) + ');';
  return new Function(code)();
}

const IMPLS = [
  { name: 'app.js SmsJs', make: makeAppSmsJs },
  { name: 'sms-ingest createSmsJs', make: makeEdgeSmsJs },
];

// --- 결과 요약(패리티 비교용) ------------------------------------------------
function digest(r) {
  const p = r.parsed || {};
  return {
    status: r.status, reason: r.reason || p.reason || null,
    card: r.card ? r.card.name : null, confidence: r.confidence || null,
    channel: p.channel || null, issuer: p.issuer || null, subCard: p.subCard || null, cardKind: p.cardKind || null,
    kind: p.kind || null, amount: p.amount == null ? null : p.amount, date: p.date || null, time: p.time || null,
    merchant: p.merchant || null, cardLast4: p.cardLast4 || null, owner: p.owner || null,
    installment: p.installment || null, canceled: p.canceled === true,
    routeBookId: r.routeBookId || null, categoryId: r.categoryId || null,
    routeKeyword: r.route ? r.route.keyword : null, categoryKeyword: r.category ? r.category.keyword : null,
  };
}

const parserCache = new Map();
function parserFor(impl, members) {
  const key = impl.name + '|' + JSON.stringify(members);
  if (!parserCache.has(key)) parserCache.set(key, impl.make(members));
  return parserCache.get(key);
}

let pass = 0, fail = 0;
const failures = [];
function check(label, cond, detail) {
  if (cond) { pass += 1; }
  else { fail += 1; failures.push(label + (detail ? ' — ' + detail : '')); console.log('FAIL ' + label + (detail ? ' — ' + detail : '')); }
}

const RECORDS = [];

// ---------------------------------------------------------------------------
// 공통 데이터
// ---------------------------------------------------------------------------
const MEMBERS = ['길동', '영희'];
const RECV_HOSPITAL = new Date('2026-12-28T00:59:00Z'); // 2026-12-28 09:59 KST
const RECV_CANON = new Date('2026-12-19T05:32:00Z');    // 2026-12-19 14:32 KST
const RECV_1222 = new Date('2026-12-22T03:00:00Z');     // 2026-12-22 12:00 KST

// 병원 결제 문자 (현대 체크 승인 — 실제 오매칭 재현 원문)
const HOSPITAL = '홍길동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원';
// 현대 네이버 승인 (닉네임만 있는 가구에서 '홍길동 님' 소유자 감지 재현)
const HYUNDAI_NAVER = '홍길동 님, 현대 네이버 승인 \n100,000원 일시불, 12/16 16:09 \n가맹점명';

// brief/테스트 카드 모양: cardType 'check'/'credit'
function c(name, issuer, kind) { return { name: name, issuer: issuer, cardType: kind, active: true }; }
// 앱 store.cards 실제 모양: type 'debit'(체크카드)/'credit'
function ac(name, issuer, type) { return { name: name, issuer: issuer, type: type, active: true }; }

/**
 * 한 케이스를 두 구현(app.js / Edge Function)에서 각각 실행하고 expect 를 확인한다.
 */
function runCase(label, opts, expect) {
  const members = opts.members || MEMBERS;
  const receivedAt = opts.receivedAt || RECV_HOSPITAL;
  const cards = opts.cards || [];
  const perImpl = {};
  IMPLS.forEach(function (impl) {
    const parser = parserFor(impl, members);
    let r;
    try {
      r = parser.processText(opts.text, [], cards, receivedAt, opts.ownerHint || '', opts.routes || [], opts.categoryRules || []);
    } catch (e) {
      check('[' + impl.name + '] ' + label + ' — 예외 없이 실행', false, String(e && e.stack || e));
      return;
    }
    const d = digest(r);
    perImpl[impl.name] = d;
    const errs = [];
    Object.keys(expect).forEach(function (k) {
      if (Array.isArray(expect[k])) {
        if (expect[k].indexOf(d[k]) < 0) errs.push(k + ': expected one of ' + JSON.stringify(expect[k]) + ', got ' + JSON.stringify(d[k]));
      } else if (d[k] !== expect[k]) {
        errs.push(k + ': expected ' + JSON.stringify(expect[k]) + ', got ' + JSON.stringify(d[k]));
      }
    });
    check('[' + impl.name + '] ' + label, errs.length === 0, errs.join('; ') + (errs.length ? ' | ' + JSON.stringify(d) : ''));
  });
  RECORDS.push({ label: label, d: perImpl });
}

// ===========================================================================
// A. 재현 케이스 4종 (brief)
// ===========================================================================
runCase('A1  병원 현대 체크 → [영희 Z워크(credit), 현대체크(check)] 에서 현대체크', {
  text: HOSPITAL,
  cards: [c('영희 Z워크', '현대', 'credit'), c('현대체크', '현대', 'check')],
}, { status: 'ok', card: '현대체크', confidence: 'high', owner: '길동', cardKind: 'check', issuer: '현대', amount: 151300, merchant: '행복내과의원', date: '2026-12-28', time: '09:59' });

runCase('A2  병원 현대 체크 → [영희 Z워크(credit), 길동현대체크(check)] 에서 길동현대체크', {
  text: HOSPITAL,
  cards: [c('영희 Z워크', '현대', 'credit'), c('길동현대체크', '현대', 'check')],
}, { status: 'ok', card: '길동현대체크', confidence: 'high', owner: '길동', cardKind: 'check' });

runCase('A3  병원 현대 체크 → [영희 현대체크(check), 길동현대체크(check)] 에서 길동현대체크', {
  text: HOSPITAL,
  cards: [c('영희 현대체크', '현대', 'check'), c('길동현대체크', '현대', 'check')],
}, { status: 'ok', card: '길동현대체크', confidence: 'high', owner: '길동', cardKind: 'check' });

runCase('A4  현대 네이버 → [길동 네이버(credit), 영희 네이버(credit)] 에서 길동 네이버', {
  text: HYUNDAI_NAVER,
  cards: [c('길동 네이버', '현대', 'credit'), c('영희 네이버', '현대', 'credit')],
}, { status: 'ok', card: '길동 네이버', confidence: 'high', owner: '길동', cardKind: null, issuer: '현대', subCard: '네이버', amount: 100000, merchant: '가맹점명' });

// 앱 store.cards 실제 모양(type: 'debit' = 체크카드) 으로도 같은 결과여야 한다.
runCase('A1-appshape  같은 문자 · 앱 카드(type debit) [영희 Z워크(credit), 현대체크(debit)] → 현대체크', {
  text: HOSPITAL,
  cards: [ac('영희 Z워크', '현대', 'credit'), ac('현대체크', '현대', 'debit')],
}, { status: 'ok', card: '현대체크', confidence: 'high', owner: '길동', cardKind: 'check' });

runCase('A2-appshape  같은 문자 · 앱 카드(type debit) [영희 Z워크(credit), 길동현대체크(debit)] → 길동현대체크', {
  text: HOSPITAL,
  cards: [ac('영희 Z워크', '현대', 'credit'), ac('길동현대체크', '현대', 'debit')],
}, { status: 'ok', card: '길동현대체크', confidence: 'high', owner: '길동', cardKind: 'check' });

runCase('A5  이름에 체크가 없어도 type debit 인 카드를 체크 승인 문맥에서 선택', {
  text: 'OOO 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
  cards: [ac('영희 Z워크', '현대', 'credit'), ac('길동 생활비', '현대', 'debit')],
}, { status: 'ok', card: '길동 생활비', confidence: 'high', owner: null, cardKind: 'check' });

runCase('A6  신용 문맥이면 체크카드 대신 신용카드로 좁힘', {
  text: 'OOO 님, 현대 신용 승인 \n10,000원 일시불, 12/19 14:32 \n가맹점명',
  cards: [c('영희 Z워크', '현대', 'credit'), c('현대체크', '현대', 'check')],
}, { status: 'ok', card: '영희 Z워크', confidence: 'high', owner: null, cardKind: 'credit' });

// ===========================================================================
// B. 소유자 감지 회귀 — 기존 plain·masked 우선순위 유지, 성 붙은 이름 보완
// ===========================================================================
runCase('B1  닉네임 단독(길동 님) plain 일치 유지', {
  text: '길동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
}, { status: 'ok', owner: '길동', cardKind: 'check' });

runCase('B2  김영희 님 → 영희 (성 붙은 2글자 닉네임)', {
  text: '김영희 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
}, { status: 'ok', owner: '영희', cardKind: 'check' });

runCase('B3  홍길동 고객님 → 길동 (고객님 호칭)', {
  text: '홍길동 고객님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
}, { status: 'ok', owner: '길동' });

runCase('B4  줄 맨 앞 님 없는 성+이름 (홍길동 줄) → 길동', {
  text: '홍길동\n현대카드 승인 10,000원 일시불 12/28 09:59 스타벅스',
}, { status: 'ok', owner: '길동' });

runCase('B5  문장 맨 앞 님 없는 성+이름 (홍길동 + 공백) → 길동', {
  text: '홍길동 현대카드 승인 10,000원 일시불 12/28 09:59 스타벅스',
}, { status: 'ok', owner: '길동' });

runCase('B5-fp  줄 맨 앞이라도 흔한 성이 아닌 3글자 단어(미영희)는 소유자로 오탐하지 않음', {
  text: '미영희 카페\n현대카드 승인 홍길동 10,000원 일시불 12/28 09:59',
}, { status: 'ok', owner: null });

runCase('B6  가맹점 속 우연한 3글자(미영희) — 줄 앞이 아니면 오탐 없음', {
  text: '현대카드 승인 홍길동 10,000원 일시불 12/28 09:59 미영희 카페',
}, { status: 'ok', owner: null });

runCase('B7  마스킹 이름(홍*동) — 풀네임이 등록된 가구면 기존처럼 마스킹 우선 감지', {
  members: ['홍길동', '김영희'],
  text: '홍*동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
}, { status: 'ok', owner: '홍길동' });

runCase('B7-2  마스킹 이름(홍*동) — 2글자 닉네임 가구에서는 성+이름 규칙이 끼어들지 않음', {
  members: ['길동', '영희'],
  text: '홍*동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
}, { status: 'ok', owner: null, cardKind: 'check' });

runCase('B8  마스킹 이름이 있으면 성+이름(김영희 님)보다 마스킹 판별 우선 유지', {
  members: ['홍길동', '김영희'],
  text: '홍*동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n김영희 님',
}, { status: 'ok', owner: '홍길동' });

runCase('B9  닉네임 단독(plain)이 있으면 성+이름보다 plain 유지', {
  text: '영희 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n홍길동 님',
}, { status: 'ok', owner: '영희' });

runCase('B10  성+이름이 여러 명이면 먼저 나온 사람 (김영희 님 … 홍길동 님 → 영희)', {
  text: '김영희 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n홍길동 님',
}, { status: 'ok', owner: '영희' });

runCase('B11  OOO 님처럼 모르는 이름은 성+이름 규칙이 오탐하지 않음', {
  text: 'OOO 님, 현대 체크 승인 \n10,000원 일시불, 11/30 17:26 \n가맹점명',
}, { status: 'ok', owner: null, cardKind: 'check' });

// ===========================================================================
// C. 카드 종류(체크/신용) 추출 · 가맹점 '체크인호텔' 오탐 방지
// ===========================================================================
runCase('C1  가맹점 체크인호텔(신한카드) → cardKind null(체크 승인 아님)', {
  text: '[신한카드] 승인 홍*동 15,000원 일시불 12/19 14:32 체크인호텔',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '신한', cardKind: null, amount: 15000 });

runCase('C2  가맹점 체크인호텔(현대카드) → cardKind null(체크 승인 아님)', {
  text: '현대카드 승인 홍길동 15,000원 일시불 12/19 14:32 체크인호텔',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '현대', cardKind: null, amount: 15000 });

runCase('C3  현대 체크인호텔 승인 → 체크카드로 오탐하지 않음 (기존처럼 unknown_issuer)', {
  text: '홍길동 님, 현대 체크인호텔 승인 \n10,000원 일시불, 12/19 14:32 \n가맹점명',
  receivedAt: RECV_CANON,
  cards: [c('영희 Z워크', '현대', 'credit'), c('현대체크', '현대', 'check')],
}, { status: 'parse_failed', reason: 'unknown_issuer', cardKind: null });

runCase('C4  KB국민체크(5678) 출금 문자 → cardKind check · 발급사 KB국민', {
  text: 'KB국민체크(5678)\n홍*동님\n12/26 09:10\n8,500원\nGS25역삼점 출금',
  receivedAt: RECV_HOSPITAL,
}, { status: 'ok', issuer: 'KB국민', cardKind: 'check', amount: 8500 });

runCase('C5  현대체크 승인(카드 생략형) → cardKind check', {
  text: '현대체크 승인 10,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '현대', cardKind: 'check', amount: 10000, merchant: '스타벅스' });

runCase('C6  현대 체크카드 승인 → cardKind check', {
  text: 'OOO 님, 현대 체크카드 승인 \n8,000원 일시불, 11/30 18:00 \n가맹점명',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '현대', cardKind: 'check', amount: 8000 });

runCase('C7  신한카드 신용카드 승인 → cardKind credit', {
  text: '신한카드 신용카드 승인 홍길동 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '신한', cardKind: 'credit', amount: 15000 });

runCase('C8  [현대체크] 대괄호 표기 → cardKind check', {
  text: '[현대체크] 승인 10,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { cardKind: 'check' });

// ===========================================================================
// D. 기존 파서 회귀 (카드사 9종 · 하나6913 · 엘지헬로비전 · 취소 · 입금/출금)
// ===========================================================================
runCase('D1  신한(웹발신·카드번호 괄호)', {
  text: '[Web발신]\n신한카드(1234)승인 홍*동 15,000원 일시불 12/19 14:32 (주)스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '신한', cardLast4: '1234', amount: 15000, merchant: '스타벅스', date: '2026-12-19', time: '14:32', kind: 'expense', channel: 'card', cardKind: null });

runCase('D2  삼성(승인 이름+카드번호 마스킹)', {
  text: '[삼성카드] 12/19 14:32 15,000원 일시불 승인 홍길동 1234* 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '삼성', cardLast4: '1234', amount: 15000, merchant: '스타벅스', date: '2026-12-19', time: '14:32', kind: 'expense', channel: 'card' });

runCase('D3  현대(이름+님)', {
  text: '현대카드 승인 홍길동님 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '현대', amount: 15000, merchant: '스타벅스' });

runCase('D4  KB국민', {
  text: 'KB국민카드 승인 홍길동 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: 'KB국민', amount: 15000, merchant: '스타벅스' });

runCase('D5  롯데', {
  text: '롯데카드 승인 홍길동 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '롯데', amount: 15000, merchant: '스타벅스' });

runCase('D6  NH농협', {
  text: '[NH농협카드] 승인 홍길동 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: 'NH농협', amount: 15000, merchant: '스타벅스' });

runCase('D7  하나', {
  text: '하나카드 승인 홍길동 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '하나', amount: 15000, merchant: '스타벅스' });

runCase('D8  우리', {
  text: '우리카드 승인 홍길동 15,000원 일시불 12/19 14:32 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '우리', amount: 15000, merchant: '스타벅스' });

runCase('D9  네이버페이(금액 뒤 결제·승인)', {
  text: '[네이버페이] 12/19 14:32 15,000원 결제 승인 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '네이버페이', amount: 15000, merchant: '스타벅스' });

runCase('D10 네이버페이(가맹점이 시간 앞)', {
  text: '네이버페이 15,000원 결제 스타벅스 12/19 14:32',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '네이버페이', amount: 15000, merchant: '스타벅스' });

runCase('D11 하나6913 복지카드(총·잔여 꼬리 금액 제외)', {
  text: '[Web발신]\n하나6913승인 홍*동 92,700원 11/20 12:18 비움주식회사 총3,490,125원 잔여9,875원',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '하나', cardLast4: '6913', amount: 92700, merchant: '비움주식회사', date: '2026-11-20', time: '12:18', kind: 'expense' });

runCase('D12 현대 네이버(서브카드 네이버 · 누적 제외)', {
  text: 'OOO 님, 현대 네이버 승인 \n100,000원 일시불, 12/16 16:09 \n가맹점명 \n누적500,000원',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '현대', subCard: '네이버', amount: 100000, merchant: '가맹점명', cardKind: null });

runCase('D13 현대 체크(카드 생략형)', {
  text: 'OOO 님, 현대 체크 승인 \n10,000원 일시불, 11/30 17:26 \n가맹점명',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '현대', amount: 10000, merchant: '가맹점명', cardKind: 'check' });

runCase('D14 신한 대괄호 옛 형식', {
  text: '[신한카드] 승인 홍*동 15,000원 일시불 12/19 14:32 (주)스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'ok', issuer: '신한', amount: 15000, merchant: '스타벅스' });

runCase('D15 롯데 엘지헬로비전(실제 문자)', {
  text: '[Web발신]\n경동도시가스\n46,510원(1건) 승인\n홍*동 엘지헬로비전(7*1*)\n12/21',
  receivedAt: RECV_1222,
  members: ['홍길동', '김영희'],
}, { status: 'ok', issuer: '롯데', subCard: '엘지헬로비전', amount: 46510, merchant: '경동도시가스', owner: '홍길동' });

runCase('D16 엘지헬로비전 취소 변형 → canceled', {
  text: '[Web발신]\n경동도시가스\n46,510원(1건) 취소\n홍*동 엘지헬로비전(7*1*)\n12/21',
  receivedAt: RECV_1222,
  members: ['홍길동', '김영희'],
}, { status: 'canceled', issuer: '롯데', subCard: '엘지헬로비전', merchant: '경동도시가스', canceled: true });

runCase('D17 엘지헬로비전 공백 변형', {
  text: '[Web발신]\n이마트\n32,000원 승인\n홍*동 엘지 헬로비전 (7*1*)\n12/19',
  receivedAt: RECV_1222,
  members: ['홍길동', '김영희'],
}, { status: 'ok', issuer: '롯데', subCard: '엘지헬로비전', amount: 32000, merchant: '이마트' });

runCase('D18 영문 LG헬로비전은 롯데 제휴카드로 보지 않음(unknown_issuer)', {
  text: '[Web발신]\n스타벅스 강남점\n6,300원(1건) 승인\n홍*동 LG헬로비전(7*1*)\n12/20 09:15',
  receivedAt: RECV_1222,
  members: ['홍길동', '김영희'],
}, { status: 'parse_failed', reason: 'unknown_issuer' });

runCase('D19 승인취소 문자 → canceled', {
  text: '[신한카드] 승인취소 홍길동 12/19 14:32 15,000원 일시불 스타벅스',
  receivedAt: RECV_CANON,
}, { status: 'canceled', canceled: true, issuer: '신한', amount: 15000 });

runCase('D20 은행 입금 → income · 카드 없음', {
  text: '[신한은행] 12/19 14:32 입금 300,000원 김철수',
  receivedAt: RECV_CANON,
}, { status: 'ok', channel: 'bank', issuer: '신한은행', kind: 'income', amount: 300000, merchant: '김철수', card: null });

runCase('D21 은행 출금 → expense', {
  text: '[신한은행] 12/19 14:32 출금 50,000원 김철수 이체',
  receivedAt: RECV_CANON,
}, { status: 'ok', channel: 'bank', issuer: '신한은행', kind: 'expense', amount: 50000, merchant: '김철수', card: null });

// ===========================================================================
// E. 다중 키워드(쉼표 구분) — "의원, 병원" 한 줄로 저장된 규칙도 병원/의원에 모두 매칭
//   · 규칙 저장 시에는 키워드별 행으로 펼쳐지지만, 예전에 저장·이관된 규칙은 쉼표가 든 한 줄로 남아 있다.
//   · 숫자 사이의 쉼표("7,890원 일시불")는 다중 키워드 구분자가 아니라 금액 천 단위 쉼표로 보호한다.
// ===========================================================================
const MW_ROUTES = [{ id: 'rt_clinic', keyword: '의원, 병원', bookId: 'book_clinic', bookName: '병원가계부', priority: 90, active: true }];
const MW_CATS = [{ id: 'ct_clinic', keyword: '의원, 병원', categoryId: 'cat_clinic', categoryName: '의료·건강 · 병원', priority: 90, active: true }];
const SMS_PHARM = '홍길동 님, 현대 체크 승인 \n12,000원 일시불, 12/28 10:05 \n새봄약국';
const SMS_OTT = '홍길동 님, 현대 체크 승인 \n7,890원 일시불, 12/28 10:10 \n온라인정기구독';
const SMS_OTHER = '홍길동 님, 현대 체크 승인 \n15,700원 일시불, 12/28 10:20 \n행복편의점';

runCase('E1  "의원, 병원" → ...병원 가맹점 매칭(가계부 이동 + 분류)', {
  text: '홍길동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n새봄이비인후과병원',
  routes: MW_ROUTES, categoryRules: MW_CATS,
}, { status: 'ok', merchant: '새봄이비인후과병원', routeBookId: 'book_clinic', categoryId: 'cat_clinic', routeKeyword: '의원, 병원', categoryKeyword: '의원, 병원' });

runCase('E2  "의원, 병원" → ...의원 가맹점 매칭(가계부 이동 + 분류)', {
  text: '홍길동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n행복내과의원',
  routes: MW_ROUTES, categoryRules: MW_CATS,
}, { status: 'ok', merchant: '행복내과의원', routeBookId: 'book_clinic', categoryId: 'cat_clinic' });

runCase('E3  전각 쉼표·모점·앞뒤 공백 변형("의원，병원", "의원 、 병원")도 매칭', {
  text: '홍길동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n새봄이비인후과병원',
  routes: [{ id: 'r3', keyword: '의원，병원', bookId: 'book_clinic', bookName: '병원가계부', priority: 90, active: true }],
  categoryRules: [{ id: 'c3', keyword: ' 의원 、  병원 ', categoryId: 'cat_clinic', categoryName: '의료·건강 · 병원', priority: 90, active: true }],
}, { status: 'ok', routeBookId: 'book_clinic', categoryId: 'cat_clinic' });

runCase('E4  "의원, 병원"은 관련 없는 가맹점(편의점)에 매칭되지 않음', {
  text: SMS_OTHER, routes: MW_ROUTES, categoryRules: MW_CATS,
}, { status: 'ok', merchant: '행복편의점', routeBookId: null, categoryId: null });

const OTT_ROUTES = [{ id: 'rt_ott', keyword: '7,890원 일시불', bookId: 'book_ott', bookName: '구독가계부', priority: 100, active: true }];
const OTT_CATS = [{ id: 'ct_ott', keyword: '7,890원 일시불', categoryId: 'cat_ott', categoryName: '문화·여가 · 구독·OTT', priority: 100, active: true }];

runCase('E5  숫자 천 단위 쉼표 보호 — "7,890원 일시불" 규칙은 그 문구에 매칭', {
  text: SMS_OTT, routes: OTT_ROUTES, categoryRules: OTT_CATS,
}, { status: 'ok', routeBookId: 'book_ott', categoryId: 'cat_ott' });

runCase('E6  숫자 천 단위 쉼표 보호 — "7,890원 일시불" 규칙이 숫자 7만 있는 다른 문자(15,700원)에 오탐하지 않음', {
  text: SMS_OTHER, routes: OTT_ROUTES, categoryRules: OTT_CATS,
}, { status: 'ok', amount: 15700, routeBookId: null, categoryId: null });

runCase('E7  여러 규칙이면 우선순위가 높은 규칙이 먼저 매칭(약국 80 > 의원, 병원 90)', {
  text: SMS_PHARM,
  routes: MW_ROUTES.concat([{ id: 'rt_pharm', keyword: '약국', bookId: 'book_pharm', bookName: '약국가계부', priority: 80, active: true }]),
  categoryRules: MW_CATS.concat([{ id: 'ct_pharm', keyword: '약국', categoryId: 'cat_pharm', categoryName: '의료·건강 · 약국', priority: 80, active: true }]),
}, { status: 'ok', routeBookId: 'book_pharm', categoryId: 'cat_pharm', routeKeyword: '약국' });

runCase('E8  꺼진 다중 키워드 규칙은 매칭되지 않음', {
  text: '홍길동 님, 현대 체크 승인 \n151,300원 일시불, 12/28 9:59 \n새봄이비인후과병원',
  routes: [{ id: 'rt_off', keyword: '의원, 병원', bookId: 'book_clinic', bookName: '병원가계부', priority: 90, active: false }],
  categoryRules: MW_CATS,
}, { status: 'ok', routeBookId: null, categoryId: 'cat_clinic' });

// ===========================================================================
// G. v28 — 성(姓) 붙은 3글자 소유자 이름과 2글자 카드 이름 매칭
//   재현: '이은호 님, 현대 네이버 승인' 에 카드 [은호네이버, 소이네이버] 가 있으면
//         기존에는 ownerKey '이은호' 가 '은호네이버'.indexOf('이은호') 로 실패해
//         가나다순으로 '소이네이버' 가 잘못 선택됐다.
// ===========================================================================
const RECV_V28 = new Date('2026-12-30T01:23:00Z'); // 2026-12-30 10:23 KST
const V28_TEXT = '이은호 님, 현대 네이버 승인 \n111원 일시불, 12/30 10:23 \n테스트\n누적694,412원';
const V28_SOI_TEXT = '김소이 님, 현대 네이버 승인 \n111원 일시불, 12/30 10:23 \n테스트\n누적694,412원';
const V28_CARDS = [c('은호네이버', '현대', 'credit'), c('소이네이버', '현대', 'credit')];

runCase('G1  이은호 님 · 구성원 [이은호, 김소이] → 은호네이버', {
  members: ['이은호', '김소이'], text: V28_TEXT, cards: V28_CARDS, receivedAt: RECV_V28,
}, { status: 'ok', card: '은호네이버', confidence: 'high', owner: '이은호', amount: 111, date: '2026-12-30', time: '10:23', merchant: '테스트' });

runCase('G2  이은호 님 · 구성원 [은호, 소이] → 은호네이버', {
  members: ['은호', '소이'], text: V28_TEXT, cards: V28_CARDS, receivedAt: RECV_V28,
}, { status: 'ok', card: '은호네이버', confidence: 'high', owner: '은호', amount: 111 });

runCase('G3  이은호 님 · 구성원 [은호, 소이] · ownerHint 이은호 → 은호네이버', {
  members: ['은호', '소이'], text: V28_TEXT, cards: V28_CARDS, receivedAt: RECV_V28, ownerHint: '이은호',
}, { status: 'ok', card: '은호네이버', confidence: 'high', owner: '이은호', amount: 111 });

runCase('G3-2  이은호 님 · 구성원 [이은호, 김소이] · ownerHint 이은호 → 은호네이버', {
  members: ['이은호', '김소이'], text: V28_TEXT, cards: V28_CARDS, receivedAt: RECV_V28, ownerHint: '이은호',
}, { status: 'ok', card: '은호네이버', confidence: 'high', owner: '이은호' });

runCase('G4  김소이 님 · 구성원 [이은호, 김소이] → 소이네이버', {
  members: ['이은호', '김소이'], text: V28_SOI_TEXT, cards: V28_CARDS, receivedAt: RECV_V28,
}, { status: 'ok', card: '소이네이버', confidence: 'high', owner: '김소이', amount: 111 });

runCase('G4-2  김소이 님 · 구성원 [은호, 소이] → 소이네이버', {
  members: ['은호', '소이'], text: V28_SOI_TEXT, cards: V28_CARDS, receivedAt: RECV_V28,
}, { status: 'ok', card: '소이네이버', confidence: 'high', owner: '소이' });

runCase('G5  흔한 성이 아닌 3글자 힌트(미은호)는 성을 떼지 않아 은호네이버로 오매칭하지 않음', {
  members: ['은호', '소이'], text: V28_TEXT, cards: V28_CARDS, receivedAt: RECV_V28, ownerHint: '미은호',
}, { status: 'ok', card: '소이네이버', confidence: 'medium', owner: '미은호' });

runCase('G6  기존 전체 ownerKey 포함 매칭 유지 — 카드 이름이 이은호네이버면 그대로 일치', {
  members: ['이은호', '김소이'], text: V28_TEXT, receivedAt: RECV_V28,
  cards: [c('이은호네이버', '현대', 'credit'), c('소이네이버', '현대', 'credit')],
}, { status: 'ok', card: '이은호네이버', confidence: 'high', owner: '이은호' });

// ===========================================================================
// H. v30 — 현대 Z work/Z워크 서브카드 인식 · work↔워크 정규화
//   재현: '이소이 님, 현대 Z work 승인' 문자가 SUB_CARD_SRC 에 'Z work' 가 없어 unknown_issuer 로 실패.
//         카드 이름은 한글 '소이 Z워크' 이므로 normalizeSubCard 가 work→워크 로 맞춘다.
// ===========================================================================
const RECV_V30 = new Date('2027-01-01T08:04:00Z'); // 2027-01-01 17:04 KST
const V30_TEXT = '이소이 님, 현대 Z work 승인 \n29,800원 일시불, 1/1 17:04 \n쿠팡페이주식회사 \n누적2,155,952원';
const V30_CARDS = [c('소이 Z워크', '현대', 'credit'), c('소이네이버', '현대', 'credit')];

runCase('H1  현대 Z work 승인 → issuer 현대 · subCard z워크 · 카드 소이 Z워크', {
  members: ['이은호', '이소이'], text: V30_TEXT, cards: V30_CARDS, receivedAt: RECV_V30,
}, { status: 'ok', reason: null, issuer: '현대', subCard: 'z워크', amount: 29800, date: '2027-01-01', time: '17:04', merchant: '쿠팡페이주식회사', owner: '이소이', canceled: false, card: '소이 Z워크' });

runCase('H2  현대 Z work 승인 · 구성원 [은호, 소이] → owner 소이 · 카드 소이 Z워크', {
  members: ['은호', '소이'], text: V30_TEXT, cards: V30_CARDS, receivedAt: RECV_V30,
}, { status: 'ok', issuer: '현대', subCard: 'z워크', owner: '소이', amount: 29800, card: '소이 Z워크' });

runCase('H3  현대 Z워크 승인(한글) → 같은 서브카드 z워크', {
  members: ['이은호', '이소이'], text: '이소이 님, 현대 Z워크 승인 \n29,800원 일시불, 1/1 17:04 \n쿠팡페이주식회사', cards: V30_CARDS, receivedAt: RECV_V30,
}, { status: 'ok', issuer: '현대', subCard: 'z워크', owner: '이소이', card: '소이 Z워크' });

runCase('H4  현대 Zwork 승인(붙여쓰기) → 같은 서브카드 z워크', {
  members: ['이은호', '이소이'], text: '이소이 님, 현대 Zwork 승인 \n29,800원 일시불, 1/1 17:04 \n쿠팡페이주식회사', receivedAt: RECV_V30,
}, { status: 'ok', issuer: '현대', subCard: 'z워크', amount: 29800, owner: '이소이', card: null });

runCase('H5  회귀 — 현대 네이버페이 승인 → subCard 네이버 · 카드 소이네이버', {
  members: ['이은호', '이소이'], text: '이소이 님, 현대 네이버페이 승인 \n10,000원 일시불, 1/1 17:04 \n가맹점명', cards: V30_CARDS, receivedAt: RECV_V30,
}, { status: 'ok', issuer: '현대', subCard: '네이버', amount: 10000, owner: '이소이', card: '소이네이버' });

runCase('H6  회귀 — 현대 에너지 승인 → subCard 에너지 유지', {
  members: ['이은호', '이소이'], text: '이소이 님, 현대 에너지 승인 \n10,000원 일시불, 1/1 17:04 \n가맹점', receivedAt: RECV_V30,
}, { status: 'ok', issuer: '현대', subCard: '에너지', amount: 10000, owner: '이소이' });

runCase('H7  회귀 — 이은호 님, 현대카드 1234 승인 → subCard 없음 · 카드번호 매칭', {
  members: ['이은호', '이소이'], text: '이은호 님, 현대카드 1234 승인 \n15,000원 일시불, 1/1 14:32 \n스타벅스', receivedAt: RECV_V30,
  cards: [{ name: '은호현대', issuer: '현대', last4: '1234', active: true }],
}, { status: 'ok', issuer: '현대', subCard: null, cardLast4: '1234', amount: 15000, owner: '이은호', card: '은호현대', confidence: 'high' });

// ===========================================================================
// F. 구조 검사 — 두 구현 블록 동일성 · 구현 간 결과 패리티
// ===========================================================================
check('E1 app.js SmsJs 블록과 index.ts createSmsJs 안의 SmsJs 블록이 완전히 동일', APP_BLOCK === extractAppBlock(EDGE_BLOCK),
  'app=' + APP_BLOCK.length + ' edge=' + extractAppBlock(EDGE_BLOCK).length);

RECORDS.forEach(function (rec) {
  const a = rec.d['app.js SmsJs'], b = rec.d['sms-ingest createSmsJs'];
  if (!a || !b) { check('E2 패리티 ' + rec.label, false, '한쪽 결과 없음'); return; }
  check('E2 패리티 ' + rec.label, JSON.stringify(a) === JSON.stringify(b), 'app=' + JSON.stringify(a) + ' edge=' + JSON.stringify(b));
});

console.log('');
console.log('PASS ' + pass + ' · FAIL ' + fail + ' (케이스 ' + RECORDS.length + '건 × 구현 2개 + 구조 ' + (1 + RECORDS.length) + ')');
if (fail) {
  console.log('\n실패 목록:');
  failures.forEach(function (f) { console.log(' - ' + f); });
  process.exit(1);
}
