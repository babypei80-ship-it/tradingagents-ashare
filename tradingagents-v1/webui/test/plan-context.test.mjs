import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { enrichTradePlans } from '../lib/plan-context.mjs';
import { tradingDayOffset } from '../lib/calendar.mjs';

test('cards use the same published batch, aligned returns, and verified positive valuation denominators', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ta-plan-context-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const config = {screenerDir:join(root, 'ranks'), vipdoc:join(root, 'vipdoc'), investRoot:root};
  const day = '2026-12-01', runId = 'b'.repeat(32);
  const generatedAt = day + 'T18:00:00+08:00', stem = day + '/runs/' + runId, path = stem + '/top20.json';
  const weights = {trend:.25,momentum:.25,quality:.25,value:.25,flow:0};
  const stocks = ['300613','000333','002948'].map((code,i) => ({code,key:'XSHE:'+code,name:code,rank:i+1,
    listDate:'2015-01-01',close:80,changePct:1,turnoverCny:120000000,pe:20,pb:2,marketCap:20000000000,
    total:70-i,scores:weights,missing:[]}));
  const plans = { dataDate:day, generatedAt, items:stocks.map(r => ({code:r.code, name:r.name, strategy:'突破', entryCap:84})) };
  const write = async (dir, path, content) => {
    const dest = join(dir,path);
    await mkdir(dirname(dest), {recursive:true});
    await writeFile(dest,typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  };
  await write(config.screenerDir,'latest.json',{dataDate:day, generatedAt, status:'success', path});
  await write(config.screenerDir,path,{dataDate:day,generatedAt,status:'success',weights,disclaimer:'研究',rows:stocks});
  await write(config.screenerDir,stem+'/run.json',{dataDate:day,generatedAt,success:true,fixture:false,reportPeriod:'20260930'});
  await write(config.screenerDir,day+'/raw/'+runId+'/financial.csv',
    '股票代码,所处行业,最新公告日期,每股收益,每股经营现金流量\n300613,半导体,2026-10-28,3,-2\n000333,半导体,2026-10-26,-3,2\n002948,银行Ⅱ,2026-12-02,1,8');
  await write(config.investRoot,'watchlist/holdings.csv','代码,名称,股数,加入日期\n000333,示例股,100,2026-11-30\n002948,未持有,0,2026-11-30');
  const dates = [day];
  while (dates.length<61) dates.unshift(tradingDayOffset(dates[0],-1));
  for (const stock of stocks) {
    const buf=Buffer.alloc(32*dates.length);
    dates.forEach((d,i) => {
      const offset=i*32, price=1000+(i%5)*6+i;
      buf.writeUInt32LE(Number(d.replaceAll('-','')),offset);
      for (const field of [4,8,12,16]) buf.writeUInt32LE(price,offset+field);
      buf.writeFloatLE(100000,offset+20); buf.writeUInt32LE(100,offset+24);
    });
    await write(config.vipdoc,'sz/lday/sz'+stock.code+'.day',buf);
  }
  const freeze = {version:1,runId,reportDate:'2026-09-30',source:'gpcw20260930.dat',fields:[308,314],
    capturedAt:'2026-12-01T18:10:00+08:00',rows:{'300613':[80000,261028],'000333':[-1000,261026]}};
  await write(config.screenerDir, stem+'/financial-context.json',freeze);
  const result=await enrichTradePlans(config,plans);
  assert.deepEqual(result.contextSummary.industryCounts,{'半导体':2});
  const [good, loss, unavailable]=result.items.map(i=>i.research);
  assert.deepEqual([good.annualizedPe, good.ttmPe, good.cashFlowPerShare, good.industryPlanCount],[20,25,-2,2]);
  assert.equal(good.relatedHolding.code,'000333');
  assert.equal(good.relatedHolding.correlation,1);
  assert.equal(loss.annualizedPe,null);
  assert.equal(loss.ttmPe,null);
  assert.equal(unavailable.industry,null);
  assert.equal(unavailable.eps,null);
  assert.deepEqual(plans.items.map(i=>i.research), [undefined,undefined,undefined]);
  await write(config.screenerDir, stem+'/financial-context.json',{...freeze,capturedAt:'2026-12-02T18:10:00+08:00'});
  assert.equal((await enrichTradePlans(config,plans)).items[0].research.ttmPe,null);
});
