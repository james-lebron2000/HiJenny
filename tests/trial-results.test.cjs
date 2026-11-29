const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const source = readFileSync(join(__dirname,'../web/trial-results.js'),'utf8');
const {measureRows,safetySummary,registryValue} = runInNewContext(source+'\n({measureRows,safetySummary,registryValue})');

test('keep outcome-specific denominator scopes and original numeric precision',()=>{
  const denom = value=>[{units:'Participants',counts:[{groupId:'OG01',value}]}];
  const m={groups:[{id:'OG01',title:'Arm'}],unitOfMeasure:'%',denoms:denom('23'),
    classes:[{title:'Subset',denoms:denom('11'),categories:[{title:'Day 8',denoms:denom('8'),
      measurements:[{groupId:'OG01',value:'0.00',lowerLimit:'0',upperLimit:'N/A'}]}]}]};
  const {rows,denoms}=measureRows(m);
  assert.equal(denoms.length,3);
  assert.equal(denoms[2][0],'Subset / Day 8');
  assert.equal(denoms[2][2],'8');
  assert.equal(rows[0][1],'OG01 · Arm');
  assert.equal(rows[0][2],'0.00');
  assert.equal(rows[0][5],'0');
  assert.equal(rows[0][6],'N/A');
});

test('unreported safety counts remain missing while reported zero is displayed',()=>{
  const rows=safetySummary({eventGroups:[{id:'EG0',title:'Arm',seriousNumAffected:0,seriousNumAtRisk:3}]});
  assert.equal(rows.length,1);
  assert.equal(registryValue(rows[0][2]),'0');
  assert.equal(registryValue(undefined),'未提供');
});

test('selected outcome comparison retains analysis context, missing fields and grouped values',()=>{
  const fields=runInNewContext(source+'\ncomparisonFields');
  const outcome={title:'Response',timeFrame:'Week 8',populationDescription:'Evaluable',
    paramType:'Number',unitOfMeasure:'Participants',groups:[{id:'A',title:'Arm A',description:'Assigned treatment'}],
    classes:[{categories:[{measurements:[{groupId:'A',value:'0'}]}]}]};
  const byLabel=new Map(fields(outcome));
  assert.equal(byLabel.get('评价时间'),'Week 8');
  assert.equal(byLabel.get('分析人群'),'Evaluable');
  assert.equal(byLabel.get('组别定义'),'A · Arm A · Assigned treatment');
  assert.equal(byLabel.get('测量结果')[1][2],'0');
  assert.equal(byLabel.get('分析分母').length,1);
  assert.equal(byLabel.get('离散量或区间类型'),undefined);
});

test('highlight archived interval revisions only for uniquely comparable estimates',()=>{
  const changes=runInNewContext(source+'\narchivedEstimateChanges');
  const measure={title:'Change',timeFrame:'Week 12',groups:[{id:'A',title:'Dose'},{id:'B',title:'Control'}],
    analyses:[{groupIds:['A','B'],paramType:'LS mean difference',ciUpperLimit:'0.97',paramValue:'-0.18'}]};
  const updated=structuredClone(measure);
  updated.analyses[0].ciUpperLimit='1.04';
  assert.deepEqual(Array.from(changes([measure],[updated])[0]).slice(-3),['区间上限','0.97','1.04']);
  assert.equal(changes([measure],[]).length,0);
  assert.equal(changes([measure,measure],[updated]).length,0);
  updated.groups[0].title='Other dose';
  assert.equal(changes([measure],[updated]).length,0);
});

test('NX-13 archived primary measurement table retains every arm, period, statistic and denominator',()=>{
  const build=runInNewContext(source+'\nprimaryMeasurementExcerpts');
  const archive=readFileSync(join(__dirname,'../data/public/events/2026-11.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const event=archive.find(row=>row.id==='636a20680aafc0ae11e3325e81a1757041956371531c3f3400536712c23769d0');
  const measure={...event.value.primary_outcomes[0],type:'PRIMARY'};
  const snapshot={id:event.record,outcomes:[measure]};
  const {excerpts,omitted}=build(snapshot);
  assert.equal(omitted,0);
  for (const term of ['Week 12','ITT','LEAST_SQUARES_MEAN','Standard Error','0.41','-2.29','-1.98','-2.11','33','15','score on a scale']) assert.ok(excerpts[0].includes(term),term);
  const large=build({...snapshot,outcomes:[{...measure,populationDescription:'x'.repeat(3000)}]});
  assert.equal(large.omitted,1);
  assert.equal(large.excerpts.length,0);
});
