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

test('group registered drugs across trials while preserving combinations, separate types, and arm roles',()=>{
  const group=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\ngroupScreenedDrugs');
  const entry=(name,arm,type='DRUG')=>({name,type,arms:[{label:arm,type:arm}]});
  const {groups,missing}=group([
    {id:'a',drug_interventions:[entry('A','EXPERIMENTAL'),entry('A','ACTIVE_COMPARATOR'),entry('A + B','EXPERIMENTAL')]},
    {id:'b',drug_interventions:[entry(' a ','ACTIVE_COMPARATOR'),entry('A','EXPERIMENTAL','BIOLOGICAL')]},
    {id:'c',interventions:['A']},{id:'d',drug_interventions:[]}
  ]);
  assert.equal(groups.length,3);
  assert.equal(missing,1);
  assert.equal(groups[0].trials.size,2);
  assert.equal(groups[0].trials.get('a').arms.size,2);
});

test('local intent suggestions preserve prior treatment and separate commercial territory from trial site',()=>{
  const suggest=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\nsuggestScreenTerms');
  const terms=JSON.parse(JSON.stringify(suggest('希望取得中国权益，找 EGFR 突变非小细胞肺癌，奥希替尼后进展伴脑转移')));
  assert.deepEqual(terms,[{field:'condition',value:'non-small cell lung cancer'},
    {field:'population_terms',value:'"brain metastases"'},{field:'population_terms',value:'EGFR'},
    {field:'population_terms',value:'osimertinib'}]);
  assert.equal(suggest('中国独家选择权').length,0);
});

test('only a direct alternative between the two recognized indications suggests OR',()=>{
  const select=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+
    '\n(text=>suggestConditionJoin(text,suggestScreenTerms(text)))');
  assert.equal(select("Crohn’s disease or ulcerative colitis"),'OR');
  assert.equal(select('溃疡性结肠炎与克罗恩病，中国或日本权益'),'AND');
  assert.equal(select('溃疡性结肠炎或克罗恩病及黑色素瘤'),'AND');
});

test('review order retains nomination indices and the registry reason even for interrupted trials with posted results',()=>{
  const queue=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\nscreeningQueue');
  const rows=[{}, {has_results:true}, {status:'WITHDRAWN',has_results:true,why_stopped:'Funding ended'}, {has_results:true}];
  assert.equal(queue(rows).map(item=>item.index).join(','),'2,1,3,0');
  assert.match(review(rows[2],3,4).counterargument,/Funding ended/);
});

test('typed explicit aliases link to other trial primary names without inferring transitive or split combinations',()=>{
  const lookup=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\ncrossTrialAliases');
  const row=(id,name,aliases,type='DRUG')=>({id,drug_interventions:[{name,type,aliases,arms:[{label:id,type:'EXPERIMENTAL'}]}]});
  const links=lookup([row('1','A',['Code B','code b','C + D']),row('2','CODE  B',['E']),
    row('3','E',[]),row('4','C',[]),row('5','CODE B',[],'BIOLOGICAL'),{id:'6'}]);
  assert.deepEqual(Array.from(links,l=>[l.source.id,l.targets.map(t=>t.id).join(',')]),[['1','2'],['2','3']]);
});

test('trial evidence check keeps partial results and follows posted results independently of PubMed failure',async()=>{
  const check=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\ncheckTrialEvidence',{jsonOptions:(_,body)=>body});
  const calls=[];
  const result=await check('NCT00000001',async(path,body)=>{
    calls.push(body?.source || path);
    if (body?.source==='pubmed') throw Error('offline');
    if (body?.source==='trials') return {items:[{id:'NCT00000001',has_results:true,detail:'COMPLETED'}]};
    return {id:'NCT00000001',outcomes:[{}]};
  });
  assert.equal(calls.length,3);
  assert.ok(result.lines.includes('登记结果 · 1 项终点记录'));
  assert.ok(result.lines.includes('PubMed 读取失败'));
  assert.ok(!result.lines.some(line=>line.includes('命中 0')));
  const retry=await check(result.id,async(path,body)=>{
    assert.equal(body.source,'pubmed');
    return {items:[],total:0};
  },result);
  assert.equal(retry.failed.length,0);
  assert.equal(retry.receipts.get('results'),result.receipts.get('results'));
  assert.equal(retry.receipts.get('trials'),result.receipts.get('trials'));
});

test('compare current primary outcomes without treating secondary, missing or ambiguous matches as concordant',()=>{
  const compare=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\ncomparePrimaryEndpoints');
  const protocol=(measure,timeFrame)=>({measure,timeFrame});
  const result=(title,timeFrame,type='PRIMARY')=>({title,timeFrame,type});
  const rows=compare({registered_primary:[protocol(' PFS','1 year'),protocol('OS','12 months'),protocol('QoL','wk 4'),protocol('AE',''),protocol('AE','')],
    outcomes:[result('pfs','1 YEAR'),result('OS','52 weeks'),result('QoL','wk 4','SECONDARY'),result('AE','wk 4'),result('Other','day 2')]});
  assert.equal(rows.map(r=>r.finding).join('/'),'标题和观察期限文字一致/观察期限措辞不同/待人工配对/同名终点多项，需逐项核对/同名终点多项，需逐项核对/结果侧待人工配对');
});

test('nomination preserves all linked arms and explicitly flags unknown group roles',()=>{
  const label=runInNewContext(readFileSync(join(__dirname,'../web/discovery.js'),'utf8')+'\nnominationDrugLabel');
  assert.equal(label({name:'Background drug',arms:[{type:'EXPERIMENTAL',label:'A'},
    {type:'PLACEBO_COMPARATOR',label:'B'},{type:'',label:'C'}]}),
    'Background drug · 实验组（A） / 安慰剂对照组（B） / 组别性质待核（C）');
  assert.equal(label({name:'Drug',arms:[]}), 'Drug · 登记未关联组别');
});
