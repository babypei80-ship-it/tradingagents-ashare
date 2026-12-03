import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { marketMoment } from '../lib/calendar.mjs';
import { assessPlanQuote, createPlanLedger } from '../lib/plan-ledger.mjs';

const validOn = '2026-12-02', evening = '2026-12-01T20:20:00+08:00';
const first = { code: '600001', name: '示例一', rank: 1, score: 88, state: 'planned', strategy: '趋势回踩',
  reason: '回踩成立', signalClose: 10, stop: 9.2, target: 11.6, entryCap: 10.5, atr14: 0.4 };
const second = {...first, code:'000002', name:'示例二', rank:2};
const plans = {status:'ready', generatedAt:'2026-12-01T20:05:26.400000+08:00', dataDate:'2026-12-01', validOn,
  items:[first, second, {...first,code:'000003',rank:3,state:'watch',strategy:null},
    {...first,code:'000004',rank:4,state:'unavailable',strategy:null}]};
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'plan-ledger-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  let stamp = new Date(evening);
  const now = () => stamp;
  const ledger = createPlanLedger(dir,now);
  function cycle(time, prices={}, opts={}) {
    stamp = new Date(time.includes('T') ? time : validOn + 'T' + time + '+08:00');
    const rows = new Map(Object.entries(prices).map(([code, overrides]) => [code, {
      code,date:validOn,dataTime:stamp.toISOString(),price:10.1, open:10, prevClose:10,
      source:'tdx-tq',volume:200, tradeTime:time.replaceAll(':',''), ...overrides }]));
    ledger.observe({plans,stamp,clock:marketMoment(stamp),rows,fresh:r => r.fresh!==false, ...opts});
  }
  return {dir,ledger,cycle,now};
}

test('prearchives every candidate and can reconstruct a prior offline interval after restart', t => {
  const {dir,ledger,cycle,now}=fixture(t);
  cycle(evening);
  assert.equal(ledger.read().summary.candidates,4);
  assert.equal(ledger.read().summary.planned,2);
  assert.deepEqual(ledger.activity(validOn).map(i=>i.code),['600001','000002']);
  assert.equal(ledger.read().items[0].official,'pending');
  cycle('09:45:00');
  const recovered=createPlanLedger(dir,now).read(validOn);
  assert.equal(recovered.summary.unobserved,2);
  assert.equal(recovered.summary.submitted,0);
  assert.equal(recovered.items[0].score,88);
  assert.equal(recovered.items[0].strategy,'趋势回踩');
});

test('records durable notification separately from an eligible sample and never emits a late opening event', t => {
  const {ledger,cycle}=fixture(t);
  cycle(evening);
  const at='2026-12-02T01:30:10.000Z';
  const event={kind:'entry',id:'signal-xyz',at,price:10.1,code:'600001',date:validOn,delivery:'failed',batchId:'xyz'};
  cycle('09:30:10',{'600001':{},'000002':{price:10.8}},{events:[event]});
  cycle('09:34:59',{'600001':{price:10.8},'000002':{price:10.7}});
  cycle('09:35:00',{'600001':{price:10.4},'000002':{price:10.4}},{events:[{...event,delivery:'submitted'}]});
  const state=ledger.read();
  assert.equal(state.summary.officialTriggered,1);
  assert.equal(state.summary.qualifiedSeen,1);
  assert.equal(state.summary.shadowOnly,1);
  assert.equal(state.summary.reentered,1);
  assert.equal(state.summary.submitted,1);
  assert.equal(state.items[0].officialEvent.id,'signal-xyz');
  assert.equal(state.items[0].officialEvent.batchId,'xyz');
  assert.match(state.items[0].shadowLabel,/再次入带/);
  assert.equal(state.items[1].firstOfficial,null);
  assert.equal(state.items[1].firstShadow.at,'2026-12-02T01:35:00.000Z');
  cycle('09:45:00',{'600001':{price:10.1},'000002':{price:10.1}});
  assert.equal(ledger.read().summary.shadowPollSlots,1);
});

test('stale prices, missing references and open rejection cannot be promoted to shadow buys', t => {
  const {ledger,cycle}=fixture(t);
  cycle(evening);
  cycle('09:30:22',{'600001':{open:10.7},'000002':{fresh:false}});
  cycle('09:36:00',{'600001':{open:10.7},'000002':{prevClose:null}});
  cycle('10:00:00');
  const r=ledger.read();
  assert.equal(r.summary.openRejected,1);
  assert.equal(r.summary.quoteMissing,1);
  assert.equal(r.summary.shadowOnly,0);
  assert.match(r.items[0].officialLabel,/高于开盘上限/);
  assert.equal(assessPlanQuote(first,{open:10,prevClose:10,price:10.4,upperLimit:10.4}).inside,false);
});

test('classifies boundary delivery and avoids repeated or out-of-order observations and re-entry claims', t => {
  const {ledger,cycle}=fixture(t);
  cycle(evening);
  cycle('09:35:04',{'600001':{tradeTime:'093459'}});
  assert.match(ledger.read().items[0].shadowLabel,/始于原窗口/);
  cycle('09:35:13',{'600001':{tradeTime:'093459',price:10.8}});
  cycle('09:35:15',{'600001':{tradeTime:'093458',price:10.8}});
  cycle('09:35:20',{'600001':{price:10}});
  assert.equal(ledger.read().items[0].reentry,null);
  assert.equal(ledger.read().summary.officialTriggered,0);
  assert.equal(ledger.read().summary.shadowPollSlots,2);
});

test('keeps distinct preopen publications and refuses a release after the open or wrong valid date', t => {
  const {dir,ledger,cycle}=fixture(t);
  cycle(evening);
  const latest={...plans,generatedAt:'2026-12-01T20:12:00+08:00', items:[second]};
  cycle(evening,{}, {plans:latest});
  cycle('10:00:00',{}, {plans:{...latest,generatedAt:validOn+'T09:40:00+08:00'}});
  cycle('10:00:00',{}, {plans:{...latest,validOn:'2026-12-03'}});
  assert.equal(readdirSync(join(dir,'plan-ledger')).length,2);
  assert.equal(ledger.read(validOn).items[0].code,'000002');
  assert.equal(ledger.read('2026-12-03').available,false);
});

test('recovers a committed event with matching original batch, without manufacturing quote coverage', t => {
  const {ledger,cycle}=fixture(t);
  const event={kind:'entry',id:'original',code:'600001',price:10.1,at:'2026-12-02T01:32:00.000Z',
    date:validOn,delivery:'submitted',source:'tdx-tq',tradeTime:93200};
  cycle('10:00:00',{}, {events:[event],observations:[{id:'original',generatedAt:'2026-12-01T19:00:00+08:00'}]});
  assert.equal(ledger.read().summary.officialTriggered,0);
  cycle('10:00:01',{}, {events:[event],observations:[{id:'original',generatedAt:plans.generatedAt}]});
  const r=ledger.read();
  assert.equal(r.summary.officialTriggered,1);
  assert.equal(r.summary.officialPollSlots,0);
  assert.equal(r.items[0].firstOfficial.provenance,'trade-event');
});
