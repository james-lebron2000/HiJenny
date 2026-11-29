const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const review = runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\nscreeningReview');

test('screening draft distinguishes unreported, unknown, and posted results in a retrieved cohort',()=>{
  const trial={id:'NCT00000001',phases:['PHASE2'],interventions:['Drug A','Drug B']};
  for (const [has_results,expected] of [[true,'分析分母'],[false,'尚无已公布结果'],[null,'缺少结果发布状态']]) {
    const result=review({...trial,has_results},1,3);
    assert.ok(result.counterargument.includes(expected));
    assert.ok(result.counterargument.includes('各臂'));
    assert.ok(result.rationale.includes('已取回 3 项试验，其中 1 项'));
    assert.ok(result.decision_evidence.includes(trial.id));
  }
  const stopped=review({...trial,status:'TERMINATED',has_results:true},1,3);
  assert.ok(stopped.decision_evidence.includes('中断原因'));
});
