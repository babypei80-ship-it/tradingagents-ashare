import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPlanLedger } from '../lib/plan-review.mjs';

const dates = ['2026-11-27','2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04',
  '2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11'];
const event = {id:'entry-1',price:100,at:'2026-11-27T01:32:00.000Z'};
const item = {code:'600001',name:'测试',strategy:'回踩',officialEvent:event,firstOfficial:event};
const source = (prices) => prices.map((close,i) => ({date:dates[i],close,low:close,high:close,amount:5000,volume:500}));
const stock = source([102,100.98,105,101,100,99,100,101,102,103,104]);
const index = source([4000,4040,4080,4070,4060,4050,4040,4030,4020,4010,4000]);
const late = new Date('2026-12-11T16:00:00+08:00');

function inMemory(rows = {}, counter = []) {
  return async (_,code,market) => {
    counter.push([code,market]);
    const key = market === 'sh' && code === '000300' ? 'index' : code;
    return {bars: rows[key] ?? (key === 'index' ? index : stock)};
  };
}

const run = (items, now=late, read=inMemory(), observations=[]) => reviewPlanLedger({vipdoc:'unused'},
  {available:true,date:dates[0],items},{observations},now,read);
const aggregate = (r,g,n=1) => r.groups.find(row => row.group===g && row.days===n);
const horizon = (r,g,n=1) => r.items.find(row => row.group===g).horizons.find(p=>p.days===n);
const near = (actual,expected) => assert.ok(Math.abs(actual-expected)<1e-10,`expected ${actual} ~= ${expected}`);

test('charges research fees and slippage on the correct transaction sides and matches index close-to-close', async () => {
  const calls=[];
  const r=await run([item],late,inMemory({},calls));
  const official=horizon(r,'official');
  // 100 units at 100, plus entry slippage and fee = 10,013.003 total paid.
  const paid=10000*1.001*(1+3/10000);
  const sold=10098*0.999*(1-8/10000);
  near(official.net,sold/paid-1);
  near(official.gross,0.0098);
  near(official.relative,-0.02);
  near(official.drawdown,-0.01);
  near(horizon(r,'official',5).drawdown,99/105-1);
  assert.deepEqual(r.items[0].horizons.map(p=>[p.days,p.date]),[[1,dates[1]],[5,dates[5]],[10,dates[10]]]);
  assert.equal(aggregate(r,'official').measured,1);
  assert.equal(aggregate(r,'extended').relativeCount,1);
  assert.deepEqual(calls,[['600001',undefined],['000300','sh']]);
});

test('does not read uncompleted closes even when future bars are already on disk', async () => {
  const calls=[];
  const before=await run([item],new Date('2026-11-30T14:59:59+08:00'),inMemory({},calls));
  assert.equal(before.asOf,dates[0]);
  assert.equal(horizon(before,'official').status,'pending');
  assert.equal(calls.length,0);
  const after=await run([item],new Date('2026-11-30T15:00:00+08:00'));
  assert.equal(horizon(after,'official').status,'observed');
  assert.equal(horizon(after,'extended',5).status,'pending');
});

test('missing interior date or zero volume keeps the measurement missing, large price break requires review', async () => {
  const gap=await run([item],late,inMemory({'600001':stock.filter(b=>b.date!==dates[3])}));
  assert.equal(horizon(gap,'official',1).status,'observed');
  assert.equal(horizon(gap,'official',5).status,'missing');
  assert.equal(aggregate(gap,'official',5).missing,1);
  const stopped=await run([item],late,inMemory({'600001':stock.map((b,i)=>i===1?{...b,volume:0}:b)}));
  assert.equal(horizon(stopped,'official',1).status,'missing');
  const split=await run([item],late,inMemory({'600001':stock.map((b,i)=>i===1?{...b,close:50,low:50,high:50}:b)}));
  assert.equal(horizon(split,'official').status,'review');
  assert.equal(aggregate(split,'official').measured,0);
});

test('missing index endpoint affects only benchmark denominator, not stock-only returns', async () => {
  const r=await run([item],late,inMemory({index:index.slice(1)}));
  assert.equal(horizon(r,'official').status,'observed');
  assert.equal(horizon(r,'official').relative,null);
  assert.equal(aggregate(r,'official').relativeCount,0);
  assert.equal(aggregate(r,'official').averageRelative,null);
  assert.equal(aggregate(r,'official').sample,1);
  assert.equal(aggregate(r,'official').measured,1);
});

test('both window strategies use the same early observations, with each shadow-only item added once', async () => {
  const early={...event,price:98,at:'2026-11-27T01:33:00.000Z'};
  const later={...event,price:97,at:'2026-11-27T01:39:00.000Z'};
  const r=await run([item,{...item,code:'600002',officialEvent:null,firstOfficial:early,firstShadow:later},
    {...item,code:'600003',officialEvent:null,firstOfficial:null,firstShadow:later}]);
  assert.equal(aggregate(r,'official').sample,1);
  assert.equal(aggregate(r,'five').sample,2);
  assert.equal(aggregate(r,'extended').sample,3);
  assert.equal(aggregate(r,'incremental').sample,1);
  assert.equal(r.items.find(i=>i.group==='incremental').code,'600003');
  assert.equal(r.items.filter(i=>i.code==='600002'&&i.group==='extended').length,1);
  near(r.items.find(i=>i.code==='600002'&&i.group==='extended').entry,98);
});

test('as-of return does not include a paper exit that had not yet occurred', async () => {
  const closed={id:event.id,status:'closed',exitDate:'2026-12-02',exitAt:'2026-12-02T02:00:00.000Z',exitPrice:105};
  const before=await run([item],new Date('2026-12-01T16:00:00+08:00'),inMemory(),[closed]);
  assert.equal(before.items.find(i=>i.group==='official').realizedNet,null);
  const after=await run([item],late,inMemory(),[closed]);
  near(after.items.find(i=>i.group==='official').realizedNet,105*0.999*0.9992/(100*1.001*1.0003)-1);
});
