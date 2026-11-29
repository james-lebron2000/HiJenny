const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const tasks=runInNewContext(readFileSync(join(__dirname,'../web/validation-plan.js'),'utf8')+'\ndecisionTasks');
test('track outstanding receipts independently of newer plans and signed decisions',()=>{
  const data={versions:[],results:[],reviews:[],decisions:[]};
  assert.equal(tasks(data)[0].target,'plan');
  data.versions=[{event_id:'p2',after:{version:2,owner:'editor',question:'Q'}}];
  data.results=[{event_id:'r1',entity_id:'p1',actor:'editor',after:{plan_version:1,data_cutoff:'2026-11-30'}}];
  assert.equal(tasks(data).map(t=>t.target).join(','),'version,result');
  data.reviews=[{entity_id:'r1',event_id:'review1'}];
  assert.equal(tasks(data)[1].target,'decision');
  data.decisions=[{entity_id:'r1',after:{review_ids:['review1']}}];
  assert.equal(tasks(data).length,1);
  data.reviews.push({entity_id:'r1',event_id:'review2'});
  assert.match(tasks(data)[1].label,/新增复核/);
});
