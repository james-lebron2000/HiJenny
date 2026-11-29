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

test('decision export follows frozen links and rejects missing reviews',()=>{
  const scripts=['validation-plan.js','validation-decision.js'].map(file=>
    readFileSync(join(__dirname,'../web',file),'utf8')).join('\n');
  const exportDecision=runInNewContext(scripts+'\ndecisionReport');
  const event=(id,parent,after)=>({event_id:id,entity_id:parent,actor:'reviewer',ts:'2026-11-30',after});
  const data={
    versions:[event('new-plan','asset',{version:2,question:'later question'}),event('plan','asset',{version:1,question:'original question'})],
    results:[event('result','plan',{observations:'original observation'})],
    reviews:[event('later','result',{reasoning:'later dissent'}),event('first','result',{reasoning:'original review'})]
  };
  const decision=event('decision','result',{review_ids:['first'],previous:{},updated:{}});
  const report=exportDecision(data,'project1',decision);
  for(const included of ['project1','original question','original observation','original review']) assert.ok(report.includes(included));
  assert.doesNotMatch(report,/later question|later dissent/);
  data.reviews[1].entity_id='unrelated';
  assert.throws(()=>exportDecision(data,'project1',decision),/记录不完整/);
});

test('milestone guidance leaves ambiguous or missing stage for the project team',()=>{
  const stage=runInNewContext(readFileSync(join(__dirname,'../web/validation-plan.js'),'utf8')+'\nmilestoneStage');
  for (const [input,expected] of [['临床前','preclinical'],['Early_Phase1','early'],['Phase 2','poc'],['PHASE3','pivotal'],['PHASE4','marketed'],['PHASE1 / PHASE2',''],['NA',''],['','']]) {
    assert.equal(stage(input),expected);
  }
});

test('surface independent concerns before signing and direct editors to the nomination rights gap',()=>{
  const data={versions:[],results:[],reviews:[],decisions:[],can_edit:true};
  const opportunity={nomination:{counterargument:'Missing subset',rights_unknown:'Check option term'}};
  assert.equal(tasks(data,opportunity)[0].detail,'Check option term');
  data.can_edit=false;
  assert.equal(tasks(data,opportunity)[0].target,'plan');
  data.versions=[{event_id:'p',after:{version:1}}];
  data.results=[{entity_id:'p',event_id:'r',after:{plan_version:1}}];
  data.reviews=[{entity_id:'r',actor:'Reviewer',after:{assessment:'insufficient',reasoning:'Missing denominator'}}];
  const action=tasks(data,opportunity)[0];
  assert.equal(action.target,'decision');
  assert.match(action.detail,/Reviewer · Missing denominator/);
});

test('partner draft rejects a wording from a different decision or recipient',()=>{
  const draft=runInNewContext(readFileSync(join(__dirname,'../web/validation-decision.js'),'utf8')+'\npartnerDraftText');
  const row=(id,decision,recipient)=>({event_id:id,entity_id:decision,after:{recipient,wording:id,scope:'NDA'}});
  const rows=[row('one','v1','A'),row('two','v2','A'),row('three','v1','B')];
  for (const ids of [[],['one','two'],['three'],['missing']]) assert.throws(()=>draft(rows,'v1','A',ids));
  assert.match(draft(rows,'v1','A',['one']),/one\n用途与限制：NDA/);
});
