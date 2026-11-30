'use strict';

// These are candidate registry terms. Only terms selected by the reviewer enter a query.
const screenConditions=[
    [/非小细胞肺癌|non.small.cell lung cancer|\bNSCLC\b/i,'non-small cell lung cancer'],
    [/结直肠癌|大肠癌|colorectal cancer/i,'colorectal cancer'],
    [/乳腺癌|breast cancer/i,'breast cancer'],[/黑色素瘤|melanoma/i,'melanoma'],
    [/胰腺癌|pancreatic cancer/i,'pancreatic cancer'],[/多发性骨髓瘤|multiple myeloma/i,'multiple myeloma'],
    [/类风湿(?:性)?关节炎|rheumatoid arthritis/i,'rheumatoid arthritis'],
    [/溃疡性结肠炎|潰瘍性大腸炎|ulcerative colitis/i,'ulcerative colitis'],
    [/克罗恩病|クローン病|crohn['’]?s? disease/i,"Crohn's disease"],
    [/特应性皮炎|atopic dermatitis/i,'atopic dermatitis'],
    [/2\s*型糖尿病|二型糖尿病|type 2 diabetes/i,'type 2 diabetes'],
    [/慢性肾(?:脏)?病|chronic kidney disease/i,'chronic kidney disease'],
    [/阿尔茨海默病|alzheimer['’]?s? disease/i,"Alzheimer's disease"]
  ];

function suggestConditionJoin(description, terms) {
  const diseases=terms.filter(t=>t.field==='condition');
  if (diseases.length!==2) return 'AND';
  const matches=diseases.map(t=>screenConditions.find(([,name])=>name===t.value)?.[0].exec(description));
  if (!matches.every(Boolean)) return 'AND';
  const [first,second]=matches.sort((a,b)=>a.index-b.index);
  const between=description.slice(first.index+first[0].length,second.index).trim();
  return /^(?:或(?:者)?|or|または|もしくは)$/i.test(between)?'OR':'AND';
}

function privateIntentClauses(description, pattern) {
  return [...new Set(description.split(/[，,。；;！？!?\n]/).map(s=>s.trim()).filter(s=>pattern.test(s)))];
}

function suggestScreenTerms(description) {
  const terms=[];
  if (!screenConditions[0][0].test(description) && /肺癌|lung cancer/i.test(description))
    terms.push({field:'condition',value:'lung cancer'});
  for (const [pattern,value] of screenConditions)
    if (pattern.test(description)) terms.push({field:'condition',value});
  for (const [pattern,value] of [[/脑转移|brain metastas(?:es|is)/i,'"brain metastases"'],
    [/肝转移|liver metastas(?:es|is)/i,'"liver metastases"'],[/微卫星稳定|\bMSS\b/i,'"microsatellite stable"'],
    [/错配修复功能完整|\bpMMR\b/i,'"mismatch repair proficient"'],[/EGFR/i,'EGFR'],[/HER2/i,'HER2'],
    [/KRAS/i,'KRAS'],[/BRAF/i,'BRAF'],[/奥希替尼|泰瑞沙|osimertinib/i,'osimertinib']])
    if (pattern.test(description)) terms.push({field:'population_terms',value});
  return terms;
}

function registryAliasLines(groups) {
  return (groups || []).map(g=>g.name+' · '+[...g.aliases].sort().join(' / ')).sort();
}

function registryAliasesHtml(groups) {
  const lines=registryAliasLines(groups);
  return lines.length ? '<details><summary>核对各项干预的登记别名</summary><ul>'+
    lines.map(line=>'<li>'+esc(line)+'</li>').join('')+'</ul></details>' : '';
}

function excerptEditor(label) {
  return `<label>${label}<textarea readonly rows="8"></textarea></label>
    <label>引用到<select><option value="rationale">提名理由</option><option value="counterargument">最强反对理由</option></select></label>
    <button type="button">引用所选原文</button>`;
}

function bindExcerpt(body,status,text,reference) {
  const source=body.querySelector('textarea');
  source.value=text;
  body.querySelector('button').onclick=()=>{
    const excerpt=source.value.slice(source.selectionStart,source.selectionEnd).trim();
    if (!excerpt) {status.textContent='请先在原文中选中要引用的段落。';return;}
    const form=body.closest('article').querySelector('form[data-candidate]');
    const field=form.elements[body.querySelector('select').value];
    const value=[field.value,reference+'：'+excerpt].filter(Boolean).join('\n');
    if (value.length>field.maxLength) {status.textContent='引用将超过字段长度，请缩短所选段落。';return;}
    field.value=value;
    form.closest('details').open=true;
    status.textContent='原文及出处已加入提名草稿。';
  };
}

function comparePrimaryEndpoints(snapshot) {
  const normalize=value=>(value || '').trim().replace(/\s+/g,' ').toLowerCase();
  const registered=snapshot.registered_primary || [];
  const reported=snapshot.outcomes.filter(o=>o.type==='PRIMARY');
  const titles=registered.map(o=>normalize(o.measure));
  const rows=registered.map((entry,index)=>{
    const title=titles[index];
    const matches=reported.filter(o=>title && normalize(o.title)===title);
    let finding;
    if (!title) finding='登记标题缺失';
    else if (!matches.length) finding='待人工配对';
    else if (matches.length>1 || titles.indexOf(title)!==titles.lastIndexOf(title)) finding='同名终点多项，需逐项核对';
    else if (!normalize(entry.timeFrame) || !normalize(matches[0].timeFrame)) finding='观察期限缺失';
    else if (normalize(entry.timeFrame)!==normalize(matches[0].timeFrame)) finding='观察期限措辞不同';
    else finding='标题和观察期限文字一致';
    return {entry,matches,finding};
  });
  for (const outcome of reported) {
    if (!normalize(outcome.title) || !titles.includes(normalize(outcome.title)))
      rows.push({entry:null,matches:[outcome],finding:'结果侧待人工配对'});
  }
  return rows;
}

async function checkTrialEvidence(id,read,previous) {
  const receipts=new Map(previous?.id===id ? previous.receipts : []);
  const failed=[];
  async function obtain(source,fetch) {
    if (!receipts.has(source)) {
      try {
        const value=await fetch();
        receipts.set(source,{value,at:new Date().toISOString()});
      } catch (error) {
        failed.push(source);
        throw error;
      }
    }
    return receipts.get(source).value;
  }
  const sources=await Promise.allSettled(['trials','pubmed'].map(source=>
    obtain(source,async()=>{
      const response=await read('/api/research/search',jsonOptions('POST',{source,query:id}));
      if (!Array.isArray(response?.items)) throw Error('来源响应缺少记录列表');
      return response;
    })));
  const [registry,pubmed]=sources;
  const trial=registry.value?.items.find(item=>item.id===id);
  const lines=[],actions=[];
  let endpointRows=[];
  if (!trial) {
    lines.push(registry.status==='rejected'?'ClinicalTrials.gov 读取失败':'ClinicalTrials.gov 未返回该编号');
    actions.push('重新核对试验登记号和来源。');
  } else {
    lines.push('登记更新 '+(trial.date || '未披露')+' · '+trial.detail);
    const endpoints=trial.comparison?.['登记主要终点'] || [];
    lines.push('登记主要终点 · '+(endpoints.join(' / ') || '未披露'));
    if (trial.has_results) {
      try {
        const results=await obtain('results',async()=>{
          const response=await read('/api/research/trials/'+encodeURIComponent(id)+'/results');
          if (response?.id!==id || !Array.isArray(response.outcomes)) throw Error('登记结果无法匹配');
          return response;
        });
        lines.push('登记结果 · '+results.outcomes.length+' 项终点记录');
        endpointRows=comparePrimaryEndpoints(results);
        if (endpointRows.length) {
          const pending=endpointRows.filter(r=>r.finding!=='标题和观察期限文字一致').length;
          lines.push('当前版本主要终点文字对照 · '+pending+' 行待复核');
          if (pending) actions.push('对照方案版本、结果表和统计计划，核实终点名称或观察期限的差异。');
        } else lines.push('登记与结果中未取到可对照的主要终点。');
        actions.push('核对登记结果的组别、分析分母和观察期限。');
      } catch {lines.push('登记结果详情读取失败');actions.push('重取登记结果，核对原报告。');}
    } else {
      lines.push('当前登记无已发布结果');
      actions.push('向资料持有人索取按组别的实际结果及截止日期。');
    }
  }
  const papers=pubmed.value?.items || [];
  if (pubmed.status==='rejected') {
    lines.push('PubMed 读取失败');actions.push('重试文献检索后核对公开读出。');
  } else {
    lines.push(`PubMed 命中 ${pubmed.value.total} 条，取回 ${papers.length} 条`);
    if (papers.length) actions.push('逐篇核对实际研究人群、终点与同一试验的重复分析。');
    if (papers.some(p=>p.notices?.length)) actions.push('核查出版状态及更正内容，确认受影响的数据。');
  }
  const labels={trials:'试验登记',pubmed:'PubMed',results:'登记结果'};
  for (const [key,receipt] of receipts) lines.push(labels[key]+'取回于 '+receipt.at);
  return {id,receipts,failed,lines,actions,papers,endpointRows,checked:new Date().toISOString()};
}

function candidateEvidenceReview(row,receipts) {
  const trial=receipts.trials?.value.items.find(item=>item.id===row.id);
  const result=receipts.results?.value;
  const papers=receipts.pubmed?.value;
  const citation=(label,receipt)=>label+' · '+row.id+' · '+receipt.at;
  const rationale=[row.title+' · '+row.id];
  const concerns=[],questions=[];
  if (trial) rationale.push(citation('复查登记',receipts.trials)+' · '+trial.detail);
  else concerns.push('本项目尚无匹配该编号的登记复查记录');
  if (interruptedTrial(row)) {
    concerns.push('筛选时登记状态 '+row.status+' · '+(row.why_stopped || '中断原因待查'));
    questions.push('核对中断原因及其与研发资产的关系');
  }
  if (result) {
    const pairs=comparePrimaryEndpoints(result);
    const discrepancies=pairs.filter(r=>r.finding!=='标题和观察期限文字一致');
    rationale.push(citation('登记结果',receipts.results)+' · '+result.outcomes.length+' 项终点记录');
    if (!pairs.length) concerns.push('未取到可配对的主要终点');
    for (const r of discrepancies.slice(0,3)) {
      concerns.push([r.finding,r.entry?.measure || r.matches[0]?.title,r.entry?.timeFrame].filter(Boolean).join(' · '));
    }
    questions.push(discrepancies.length?'取回原始方案和统计计划，复核主要终点差异':'复核目标人群、治疗组别、效应量和分母');
  } else {
    concerns.push('项目尚无该试验的结果明细');
    questions.push(trial?.has_results?'取回已公布的登记结果并核对主要终点':'核查实际读出的可得性、数据截止和资料授权');
  }
  if (papers) {
    rationale.push(citation('PubMed',receipts.pubmed)+' · 命中 '+papers.total+' 条');
    if (papers.items.length) rationale.push('取回 PMID '+papers.items.map(p=>p.id).join(', '));
    for (const paper of papers.items.filter(p=>p.notices?.length)) concerns.push('PMID '+paper.id+' 有出版状态提示');
  } else concerns.push('本项目尚无按登记号检索的 PubMed 回执');
  return {rationale:rationale.join('；'),counterargument:[row.id,...concerns,'需独立确认资产身份及目标地区权益'].join('；'),
    decision_evidence:[row.id,...questions].join('；')};
}

function sharedComparisonPicker(rows) {
  if (rows.length<2) return '';
  const options=rows.map((r,i)=>`<option value="${i}">${esc(r.id)} · ${esc(r.title)}</option>`).join('');
  return `<details class="card" data-shared-compare><summary>用项目已取回的证据比较两项候选试验</summary>
    <label>候选一<select>${options}</select></label><label>候选二<select>${options}</select></label>
    <button type="button">比较项目证据</button>
    ${state.projectPermissions?.edit!==false?'<button type="button" data-complete-pair>补查两个候选的缺失来源并比较</button>':''}
    <div aria-live="polite"></div><details data-appraisal-history><summary>本版候选集的问题评审记录</summary><div aria-live="polite"></div></details></details>`;
}

function applyCandidateReview(form,draft,buyerEvidence) {
  for (const [key,text] of Object.entries(draft)) {
    const field=form.elements[key];
    const inherited=key==='decision_evidence' && buyerEvidence && field.value===buyerEvidence;
    if (field.value.trim() && !inherited) continue;
    const value=inherited ? buyerEvidence+'\n'+text : text;
    if (value.length<=field.maxLength) field.value=value;
  }
}

function bindSharedComparison(panel,snapshot,project,modelSettings) {
  if (!panel) return;
  const [left,right]=panel.querySelectorAll('select');
  right.selectedIndex=1;
  const body=panel.querySelector('div'),button=panel.querySelector('button');
  const complete=panel.querySelector('[data-complete-pair]');
  const runUrl='/api/projects/'+encodeURIComponent(project)+'/candidate-sets/'+encodeURIComponent(snapshot.id)+'/comparison-questions';
  const labels={investigate:'值得继续核查',answered:'现有材料已回答',irrelevant:'与当前决定无关'};
  const history=panel.querySelector('[data-appraisal-history]');
  function appraisalForm(run,q) {
    if (!run || !complete) return '';
    return `<details><summary>评审这条建议</summary><form data-appraise="${esc(q.nct)}" data-run="${esc(run)}">
            <label>对当前决定的价值<select required name="verdict"><option value="">请选择</option>${Object.entries(labels).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label>
            <label>判断理由及材料位置<textarea required maxlength="3000" name="basis"></textarea></label>
            <label>评审人<input required maxlength="120" name="actor"></label><button type="submit">保存评审意见</button><p role="status"></p></form></details>`;
  }
  function bindAppraisals(host) {
    for (const form of host.querySelectorAll('[data-appraise]')) {
      const submission=crypto.randomUUID();
      form.onsubmit=async event=>{
        event.preventDefault();
        const save=form.querySelector('button');
        save.disabled=true;
        try {
          await api(runUrl+'/'+encodeURIComponent(form.dataset.run)+'/reviews',jsonOptions('POST',{
            ...Object.fromEntries(new FormData(form)),nct:form.dataset.appraise,submission_id:submission}));
          form.replaceChildren(document.createTextNode('评审意见已存入本版候选集。'));
          if (history.open) await showHistory();
        } catch(error) {form.querySelector('[role=status]').textContent=error.message;save.disabled=false;}
      };
    }
  }
  const appraisalLink=id=>'#/discovery?'+new URLSearchParams({reviewProject:project,snapshot:snapshot.id,appraisal:id});
  let linkedReview=hashParams().get('appraisal');
  let historyVersion=0;
  async function showHistory() {
    const view=history.querySelector('div'),version=++historyVersion;
    try {
      const queue=await api(runUrl+'/queue');
      if (version!==historyVersion || !view.isConnected) return;
      const pending=queue.pending.map(({question:q,run_id,model,ts})=>`<article><strong>${esc(q.nct)} · 待评审</strong>
        <p>${esc(q.question)}</p><p>模型所引公开摘录 · ${esc(q.quote)}</p>${q.endpoint_quote?`<p>终点原文 · ${esc(q.endpoint_quote)}</p>`:''}
        <small>${esc(model)} · ${esc(fmtDate(ts))}</small>${appraisalForm(run_id,q)}</article>`).join('');
      view.innerHTML=`<p>待评审 ${queue.pending.length} 条 · 已评审 ${queue.reviewed_questions} 条</p>`+pending+queue.reviews.map(e=>{
        const r=e.after,q=r.question;
        return `<article tabindex="-1" data-reviewed-question="${esc(e.event_id)}"><strong>${esc(q.nct)} · ${labels[r.verdict]}</strong><p>${esc(q.question)}</p>
          <p>模型 · ${esc(r.model)} · ${esc(q.quote)}</p>${q.endpoint_quote?`<p>终点原文 · ${esc(q.endpoint_quote)}</p>`:''}
          <p>评审依据 · ${esc(r.basis)}</p><small>${esc(e.actor)} · ${esc(fmtDate(e.ts))}</small> · <a href="${esc(appraisalLink(e.event_id))}" target="_blank" rel="noopener noreferrer">定位本条评审</a>
          ${r.verdict==='investigate' && complete?`<button type="button" data-adopt-appraisal="${esc(e.event_id)}">将已评审问题加入对应候选的提名草稿</button><p role="status"></p>`:''}</article>`;
      }).join('');
      bindAppraisals(view);
      for (const adopt of view.querySelectorAll('[data-adopt-appraisal]')) adopt.onclick=()=>{
        const e=queue.reviews.find(item=>item.event_id===adopt.dataset.adoptAppraisal);
        const q=e.after.question,index=snapshot.items.findIndex(row=>row.id===q.nct);
        const form=panel.parentElement.querySelector(`form[data-candidate="${index}"]`);
        const status=adopt.nextElementSibling;
        if (!form) {status.textContent='当前页面未显示对应候选，请重新打开本版候选集。';return;}
        const field=form.elements.decision_evidence;
        const reference=appraisalLink(e.event_id);
        const citation=[q.nct+' · 已评审待核问题 · '+q.question,'评审人 · '+e.actor,
          '继续核查的依据 · '+e.after.basis,'原问题、模型及引文 · '+reference].join('\n');
        const value=[field.value,citation].filter(Boolean).join('\n');
        if (field.value.includes(citation)) {status.textContent='本条评审已经引用。';return;}
        if (value.length>field.maxLength) {status.textContent='提名草稿空间不足，请整理已有内容。';return;}
        field.value=value;
        form.closest('details').open=true;
        field.focus();status.textContent='已加入该候选的待核问题。';
      };
      if (linkedReview) {
        const record=view.querySelector(`[data-reviewed-question="${CSS.escape(linkedReview)}"]`);
        if (record) record.focus();
        else view.insertAdjacentHTML('afterbegin','<p role="status">本版候选集中找不到指定评审。</p>');
        linkedReview=null;
      }
    } catch(error) {if (version===historyVersion) view.textContent=error.message;}
  }
  history.ontoggle=()=>{if (history.open) showHistory();};
  if (linkedReview) {panel.open=true;history.open=true;}
  const setBusy=value=>{button.disabled=value;if (complete) complete.disabled=value;};
  let generation=0;
  left.onchange=right.onchange=()=>{generation++;body.replaceChildren();setBusy(false);};
  button.onclick=()=>compare(false);
  if (complete) complete.onclick=()=>compare(true);
  async function compare(fillGaps) {
    if (left.value===right.value) {body.textContent='请选择两项不同试验。';return;}
    const version=++generation;
    const indices=[left.value,right.value];
    body.textContent=fillGaps?'正在补查两个候选的缺失来源，并将回执保存到项目…':'正在读取两个候选的项目回执…';
    setBusy(true);
    const failures=[];
    const reads=await Promise.allSettled(indices.map(async i=>{
      const id=snapshot.items[i].id;
      const url='/api/projects/'+encodeURIComponent(project)+'/candidate-sets/'+encodeURIComponent(snapshot.id)+'/trial-checks/'+encodeURIComponent(id);
      if (!fillGaps) return api(url);
      const response=await api(url,jsonOptions('POST',{}));
      for (const failure of response.failed) failures.push([id,failure.source,failure.detail].join(' · '));
      return response.receipts;
    }));
    if (version!==generation || !body.isConnected) return;
    setBusy(false);
    const drafts=reads.map((response,i)=>response.status==='fulfilled'?candidateEvidenceReview(snapshot.items[indices[i]],response.value):null);
    const header=indices.map(i=>{
      const row=snapshot.items[i];
      const link='#/discovery?'+new URLSearchParams({reviewProject:project,snapshot:snapshot.id,check:row.id});
      return `<th><a href="${esc(link)}">${esc(row.id)}</a> · ${esc(row.title)}</th>`;
    }).join('');
    const rows=[['rationale','支持继续核查的证据'],['counterargument','反对理由与未知项'],['decision_evidence','下一项待核问题']];
    body.innerHTML=`<div class="comparison-scroll"><table><thead><tr><th>评审项</th>${header}</tr></thead><tbody>`+
      rows.map(([key,label])=>`<tr><th>${label}</th>${drafts.map(d=>'<td>'+esc(d?d[key]:'项目回执读取失败，请重试')+'</td>').join('')}</tr>`).join('')+
      '</tbody></table></div>'+indices.map((idx,i)=>drafts[i]?`<button type="button" data-compare-adopt="${i}">将 ${esc(snapshot.items[idx].id)} 对照结果填入提名空白项</button>`:'').join('');
    if (failures.length) body.insertAdjacentHTML('beforeend','<p>以下来源仍待补查，可重试：</p><ul>'+failures.map(f=>'<li>'+esc(f)+'</li>').join('')+'</ul>');
    const measurements=reads.map((r,i)=>primaryMeasurementExcerpts(
      r.status==='fulfilled' && r.value.results?.value.id===snapshot.items[indices[i]].id ? r.value.results.value : null));
    for (const [i,entry] of measurements.entries()) {
      if (!entry.excerpts.length && !entry.omitted) continue;
      body.insertAdjacentHTML('beforeend',`<details><summary>${esc(snapshot.items[indices[i]].id)} · 拟供模型核查的主要终点测量表（${entry.excerpts.length}）</summary>
        ${entry.excerpts.map(text=>`<pre>${esc(text)}</pre>`).join('')}
        ${entry.omitted?`<p>另有 ${entry.omitted} 张表超出本轮摘录范围，可在登记结果详情查看。</p>`:''}</details>`);
    }
    modelSettings.then(settings=>{
      const model=settings?.comparison_model || (settings?.available && settings.model);
      if (!model || !body.isConnected || version!==generation || drafts.some(d=>!d)) return;
      body.insertAdjacentHTML('beforeend',`<button type="button" data-model-compare>将两项登记的公开摘录发送至 ${esc(model)}，拟定优先核查问题</button><div data-model-review aria-live="polite"></div>`);
      const ask=body.querySelector('[data-model-compare]'),output=body.querySelector('[data-model-review]');
      ask.onclick=async()=>{
        ask.disabled=true;output.textContent='正在根据公开摘录拟定问题…';
        try {
          const candidates=indices.map((idx,i)=>{
            const row=snapshot.items[idx],receipts=reads[i].value;
            const outcomes=receipts.results?.value.registered_primary || [];
            const registry=receipts.trials?.value.items.find(item=>item.id===row.id);
            const excerpts=[row.title,registry?.detail || row.status,row.why_stopped,
              ...outcomes.slice(0,4).map(o=>[o.measure,o.timeFrame].filter(Boolean).join(' · ')),
              ...(registry?.comparison?.['登记主要终点'] || []).slice(0,4),...(row.conditions || []),...(row.interventions || []).slice(0,3),
              ...(receipts.pubmed?.value.items || []).slice(0,3).map(p=>'PMID '+p.id+' · '+p.title)];
            return {nct:row.id,excerpts:[...new Set([...measurements[i].excerpts,...excerpts.filter(Boolean).map(t=>t.slice(0,1000))])].slice(0,16)};
          });
          const answer=await api(complete?runUrl:'/api/discovery/comparison-questions',jsonOptions('POST',{candidates}));
          if (version!==generation || !output.isConnected) return;
          output.innerHTML=answer.questions.map(q=>`<section><strong>${esc(q.nct)} · 模型建议核查</strong>
            <p>${esc(q.question)}</p><p>模型所引公开摘录 · ${esc(q.quote)}</p>${q.endpoint_quote?`<p>同项试验的终点原文 · ${esc(q.endpoint_quote)}</p>`:''}
            <button type="button" data-question-id="${esc(q.nct)}">引用到本候选的待核问题</button><p role="status"></p>
            ${appraisalForm(answer.run_id,q)}</section>`).join('');
          bindAppraisals(output);
          if (history.open) await showHistory();
          for (const cite of output.querySelectorAll('[data-question-id]')) cite.onclick=()=>{
            const q=answer.questions.find(item=>item.nct===cite.dataset.questionId);
            const idx=indices.find(index=>snapshot.items[index].id===q.nct);
            const form=panel.parentElement.querySelector(`form[data-candidate="${idx}"]`);
            const field=form.elements.decision_evidence;
            const line=[q.nct,answer.model+' 建议核查',q.question,'模型所引公开摘录',q.quote,...(q.endpoint_quote?['同项试验的终点原文',q.endpoint_quote]:[])].join(' · ');
            const value=[field.value,line].filter(Boolean).join('\n');
            if (value.length>field.maxLength) {cite.nextElementSibling.textContent='待核问题空间不足，请整理已有文字。';return;}
            if (!field.value.includes(line)) field.value=value;
            cite.disabled=true;form.closest('details').open=true;
          };
        } catch(error) {output.textContent=error.message;}
        finally {ask.disabled=false;}
      };
    });
    for (const adopt of body.querySelectorAll('[data-compare-adopt]')) adopt.onclick=()=>{
      const i=Number(adopt.dataset.compareAdopt);
      const form=panel.parentElement.querySelector(`form[data-candidate="${indices[i]}"]`);
      applyCandidateReview(form,drafts[i],snapshot.buyer_evidence);
      form.closest('details').open=true;form.elements.asset.focus();
    };
  }
}

function bindSharedTrialCheck(panel,project,snapshotId) {
  const id=panel.dataset.sharedCheck;
  const url='/api/projects/'+encodeURIComponent(project)+'/candidate-sets/'+encodeURIComponent(snapshotId)+'/trial-checks/'+encodeURIComponent(id);
  const body=panel.querySelector('div');
  let busy=false;
  async function show(resume) {
    if (busy) return;
    busy=true;
    body.textContent=resume?'正在补查并保存到项目…':'正在读取项目记录…';
    try {
      const response=resume?await api(url,jsonOptions('POST',{})):await api(url);
      const entries=Object.entries(resume?response.receipts:response);
      const evidence=await checkTrialEvidence(id,async()=>{throw Error('项目尚无该来源记录');},{id,receipts:entries});
      if (!body.isConnected) return;
      const missing={trials:'试验登记',pubmed:'PubMed',results:'登记结果'};
      const lines=evidence.lines.filter(line=>!['ClinicalTrials.gov 读取失败','PubMed 读取失败','登记结果详情读取失败'].includes(line));
      const pending=evidence.failed.map(source=>missing[source]).join('、');
      body.innerHTML=(entries.length?'<ul>'+lines.map(line=>'<li>'+esc(line)+'</li>').join('')+'</ul>':'<p>此快照尚无该试验的项目核查记录。</p>')+
        evidence.papers.map(p=>`<p><a href="${esc(sourceLink(p))}" target="_blank" rel="noopener noreferrer">PMID ${esc(p.id)} · ${esc(p.title)}</a></p>`).join('')+
        (response.failed || []).map(f=>`<p>${esc(f.source)} · ${esc(f.detail)}</p>`).join('')+
        (evidence.failed.length?'<button type="button">执行并保存尚缺的来源核查</button>':'<p>本次快照所需的公开来源已取回。</p>');
      const start=body.querySelector('button');
      if (start) start.onclick=()=>show(true);
      if (entries.length) {
        const route='#/discovery?'+new URLSearchParams({reviewProject:project,snapshot:snapshotId,check:id});
        const summary=[id+' · 项目共享核查',...lines,
          ...(evidence.papers.length?['取回 PMID · '+evidence.papers.map(p=>p.id).join(', ')]:[]),
          pending?'引用时尚缺 · '+pending:'引用时所需公开来源均已取回',route].join('\n');
        body.insertAdjacentHTML('beforeend','<button type="button" data-cite-shared>将当前共享证据引用到提名理由</button><p role="status"></p>');
        body.querySelector('[data-cite-shared]').onclick=()=>{
          const form=panel.closest('article').querySelector('form[data-candidate]');
          const field=form.elements.rationale;
          const value=[field.value,summary].filter(Boolean).join('\n');
          const status=body.querySelector('[role=status]');
          if (field.value.includes(summary)) {status.textContent='此版核查已引用。';return;}
          if (value.length>field.maxLength) {status.textContent='提名理由空间不足，请整理已有文字后再引用。';return;}
          field.value=value;
          form.closest('details').open=true;
          status.textContent='已加入提名理由，保存提名后可在资产总览回看。';
        };
      }
    } catch(error) {body.textContent=error.message;}
    finally {busy=false;}
  }
  panel.ontoggle=()=>{if (panel.open) show(false);};
}

function bindTrialCheck(button,snapshotId,project) {
  const id=button.dataset.checkTrial,panel=button.nextElementSibling;
  const key='hijenny.trial-check.v1.'+JSON.stringify([project || '',snapshotId,id]);
  let saved;
  try {saved=JSON.parse(localStorage.getItem(key));} catch {saved=null;}
  if (saved?.id===id && Array.isArray(saved.receipts)) {
    panel.innerHTML=`<p>本机保存的未完成核查 · ${esc(fmtDate(saved.checked))}</p>
      <button type="button" data-resume-check>继续本机保存的核查</button>
      <button type="button" data-clear-check>清除本机记录</button>`;
    panel.querySelector('[data-resume-check]').onclick=()=>run(saved);
    panel.querySelector('[data-clear-check]').onclick=()=>{
      try {localStorage.removeItem(key);panel.replaceChildren();}
      catch {panel.textContent='浏览器未允许清除本机记录。';}
    };
  }
  async function run(previous) {
    button.disabled=true;panel.textContent='正在核查登记与关联论文…';
    try {
      const evidence=await checkTrialEvidence(id,api,previous);
      const {lines,actions,papers,endpointRows,checked}=evidence;
      if (!panel.isConnected) return;
      panel.innerHTML=`<p><a href="${esc(sourceLink({id}))}" target="_blank" rel="noopener noreferrer">${esc(id)}</a> · 核查于 ${esc(fmtDate(checked))}</p>
        <ul>${lines.map(line=>`<li>${esc(line)}</li>`).join('')}</ul>
        ${endpointRows.length?`<details><summary>逐项对照当前登记与结果中的主要终点</summary>
          <p>按标题配对并核对观察期限文字。确认原始预设终点需查看历史登记和签署方案。</p>
          ${endpointRows.map(({entry,matches,finding})=>`<p><strong>${esc(finding)}</strong><br>登记 · ${esc(entry ? [entry.measure,entry.timeFrame].join(' · ') : '无同名匹配')}<br>
            结果 · ${matches.length ? matches.map(o=>esc([o.title,o.timeFrame].join(' · '))).join('<br>') : '无同名主要终点'}</p>`).join('')}
          <a href="${esc(sourceLink({id,postedResult:true}))}" target="_blank" rel="noopener noreferrer">核对登记结果原件</a></details>`:''}
        ${papers.length?`<details><summary>本次取回的论文</summary>${papers.map(p=>`<p><a href="${esc(sourceLink(p))}" target="_blank" rel="noopener noreferrer">PMID ${esc(p.id)} · ${esc(p.title)}</a></p>${publicationNotices(p)}`).join('')}</details>`:''}
        <p>下一步核查</p><ul>${actions.map(a=>`<li>${esc(a)}</li>`).join('')}</ul>
        <button type="button">把核查依据加入提名草稿</button><p role="status"></p>
        ${evidence.failed.length?'<button type="button" data-retry-source>只重试读取失败的来源</button> <button type="button" data-save-check>保存到本机，稍后继续</button>':''}`;
      const retry=panel.querySelector('[data-retry-source]');
      if (retry) {
        retry.onclick=()=>run(evidence);
        panel.querySelector('[data-save-check]').onclick=()=>{
          const record={id,checked,receipts:[...evidence.receipts]};
          try {
            localStorage.setItem(key,JSON.stringify(record));
            saved=record;
            panel.querySelector('[role=status]').textContent='已保存。可在本浏览器重新打开同一快照继续。';
          } catch {panel.querySelector('[role=status]').textContent='本机存储不可用或空间不足，可在本页继续核查。';}
        };
      } else if (saved) {
        try {
          if (localStorage.getItem(key)===JSON.stringify(saved)) localStorage.removeItem(key);
        } catch {panel.querySelector('[role=status]').textContent='上次保存的本机记录未能清除。';}
      }
      panel.querySelector('button').onclick=()=>{
        const form=panel.closest('article').querySelector('form[data-candidate]');
        const field=form.elements.decision_evidence;
        const issues=endpointRows.filter(r=>r.finding!=='标题和观察期限文字一致').map(({entry,matches,finding})=>
          finding+'（登记：'+(entry?[entry.measure,entry.timeFrame].join(' · '):'无同名匹配')+'；结果：'+
          (matches.map(o=>[o.title,o.timeFrame].join(' · ')).join(' / ') || '无同名匹配')+'）');
        const citation=[id,checked,...lines,...issues,papers.length?'PMID '+papers.map(p=>p.id).join(', '):'',...actions].filter(Boolean).join(' · ');
        const value=[field.value,citation].filter(Boolean).join('\n');
        if (value.length>field.maxLength) {panel.querySelector('[role=status]').textContent='依据超过字段上限，请选取关键内容手工引用。';return;}
        field.value=value;form.closest('details').open=true;panel.querySelector('button').disabled=true;
        panel.querySelector('[role=status]').textContent='已加入提名草稿。';
      };
    } catch (error) {panel.textContent='核查未完成：'+error.message;}
    finally {button.disabled=false;}
  }
  button.onclick=()=>run();
}

function bindTrialPublications(panel) {
  let loaded=false;
  const status=panel.querySelector('[role=status]');
  panel.ontoggle=async()=>{
    if (!panel.open || loaded) return;
    loaded=true;
    const trialId=panel.dataset.trialPapers;
    status.textContent='正在按登记号查找 PubMed 记录…';
    try {
      const data=await api('/api/research/search',jsonOptions('POST',{source:'pubmed',query:trialId}));
      status.textContent=`按 ${trialId} 命中 ${data.total} 条，展示 ${data.items.length} 条。请核对研究组别、分析人群和发表类型。`;
      const list=panel.querySelector('[data-paper-list]');
      list.innerHTML=data.items.map((paper,i)=>`<details><summary>${esc(paper.title)}</summary>
        <p><a href="${esc(sourceLink(paper))}" target="_blank" rel="noopener noreferrer">PMID ${esc(paper.id)}</a> · ${esc(paper.date)} · ${esc(paper.detail)}</p>
        <p>文献类型 · ${esc(paper.publication_types?.join(' / ') || '未提供')}</p>${publicationNotices(paper)}
        ${paper.passages?.length ? `<div data-paper-index="${i}">${excerptEditor('摘要原文（可选中一段引用）')}</div>` : '<p>未取到摘要，需核对原文。</p>'}</details>`).join('');
      for (const body of list.querySelectorAll('[data-paper-index]')) {
        const paper=data.items[Number(body.dataset.paperIndex)];
        const abstract=paper.passages.map(p=>p.label+' · '+p.text).join('\n');
        const reference=[trialId,'PMID '+paper.id,paper.date,...(paper.notices || []),'摘要原文'].filter(Boolean).join(' · ');
        bindExcerpt(body,status,abstract,reference);
      }
    } catch (error) {
      loaded=false;
      status.textContent='文献检索失败，可收起后重试。'+error.message;
    }
  };
}

function bindEligibility(panel, trialId) {
  let loaded=false;
  const body=panel.querySelector('[data-eligibility-body]');
  const status=panel.querySelector('[role=status]');
  panel.ontoggle=async()=>{
    if (!panel.open || loaded) return;
    loaded=true;
    status.textContent='正在读取当前登记版本…';
    try {
      const response=await api('/api/research/search',jsonOptions('POST',{source:'trials',query:trialId}));
      const record=response.items.find(item=>item.id===trialId);
      const criteria=record?.comparison?.['入排标准原文'];
      if (!criteria) {
        status.textContent=record?'当前登记未提供入排标准。':'此编号未返回登记记录。';
        return;
      }
      status.textContent='';
      const date=record.date || '未披露';
      body.innerHTML=`<p>登记更新 · ${esc(date)} · <a href="${esc(sourceLink({id:trialId}))}" target="_blank" rel="noopener noreferrer">打开原登记</a></p>
        ${excerptEditor('入排标准原文（可选中一段引用）')}`;
      bindExcerpt(body,status,criteria,trialId+' · 登记更新 '+date+' · 入排标准原文');
    } catch (error) {
      loaded=false;
      status.textContent='读取失败，可收起后重试。'+error.message;
    }
  };
}

function registryResultLabel(value) {
  return value===true ? '已公布登记结果' : value===false ? '尚无登记结果' : '结果状态未采集';
}

function registrySearchTerm(input, effective) {
  return effective && effective!==input ? `<p>登记库实际干预检索词 · <code>${esc(effective)}</code></p>` : '';
}

function screeningOriginHtml(origin) {
  if (!origin) return '';
  return `<p>发起筛选的归档 · ${esc(origin.asset)} · ${esc(origin.trial)} · ${esc(origin.field)} · ${esc(origin.disclosed)}
    <a href="#/public-events?event=${encodeURIComponent(origin.event_id)}">回看原动态</a></p>`;
}

const nominationFields=[
  ['counterargument','最强反对理由',true],
  ['decision_evidence','最可能改变提名决定的证据',true],
  ['team_capability','团队可投入本次验证的临床或研发能力',false],
  ['capability_reference','能力确认凭据（项目内位置、确认人及日期）',false],
  ['resource_gap','仍待落实的人员、工时、数据或授权',false],
  ['rights_needed','希望取得的地区及权益',true],
  ['rights_unknown','仍待核实的权益或限制',true],
  ['public_terms','已公开披露的权利条款',false],
  ['public_reference','公开披露出处及日期',false],
  ['confirmed_terms','权利方书面确认可谈的范围',false],
  ['confirmation_reference','书面回复的日期及项目内凭据位置',false]
];

function bindFilingHistory(details,asset) {
  let loaded=false;
  details.ontoggle=async()=>{
    if (!details.open || loaded) return;
    loaded=true;
    const panel=details.querySelector('div');
    const record=details.dataset.filingHistory;
    panel.textContent='正在回查同一申报及明确关联的文件…';
    const sections=await Promise.all([['source_record','本申报的已核条款'],['related_sec_record','明确引用本申报的后续披露']].map(async ([field,label])=>{
      const query=new URLSearchParams({asset,exact_asset:'true',source:'SEC',kind:'reviewed',[field]:record});
      const full=`<a href="#/public-events?${esc(query.toString())}">${label}</a>`;
      try {
        const data=await api('/api/public-events?'+query+'&limit=20');
        const rows=data.items.map(row=>`<li>${esc(row.field)} · ${esc(row.value)}<br>
          适用地区 · ${esc(row.region || '该条归档未列明')} · 披露日 ${esc(row.source_date)} ·
          <a href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">${esc(row.record)}</a></li>`);
        return {html:`<section>${full} · 共 ${esc(data.total)} 条，展示 ${rows.length} 条<ul>${rows.join('')}</ul></section>`};
      } catch {return {failed:true,html:`<p>${full} · 读取失败，收起后可重试。</p>`};}
    }));
    if (!panel.isConnected) return;
    panel.innerHTML='<p>按资产和申报编号回查。每项条款保留原件披露的地区范围。</p>'+sections.map(s=>s.html).join('');
    loaded=!sections.some(s=>s.failed);
  };
}

function bindRightsLookup(form) {
  const lookup=form.querySelector('[data-lookup-rights]');
  const region=form.querySelector('[data-rights-region]');
  const panel=form.querySelector('[data-rights-findings]');
  const asset=form.elements.asset;
  const combined=form.querySelector('[data-check-candidate]');
  const summary=form.querySelector('[data-candidate-check]');
  let revision=0;
  function invalidate() {
    revision++;
    panel.replaceChildren();
    summary.replaceChildren();
  }
  asset.addEventListener('input',invalidate);
  region.addEventListener('input',invalidate);
  async function lookupRights() {
    invalidate();
    const version=revision;
    const label=asset.value.trim(), territory=region.value.trim();
    if (!label || !territory) {panel.textContent='请填写拟评估资产及要核查的地区。';return;}
    const query=new URLSearchParams({asset:label,region:territory,source:'SEC',kind:'reviewed',exact_asset:'true'});
    panel.textContent='正在核对已收录的 SEC 披露…';
    try {
      const data=await api('/api/public-events?'+query+'&limit=20');
      if (!panel.isConnected || version!==revision) return;
      panel.innerHTML=`<p>按资产标签与地区字段检索，匹配 ${esc(data.total)} 条，展示 ${data.items.length} 条。
        零条时仍需检查地区别称及覆盖该国的区域协议。<a href="#/public-events?${esc(query.toString())}">查看归档范围</a></p>`+
        data.items.map((row,index)=>`<section><p>${esc(row.field)} · ${esc(row.value)}<br>
          ${esc(row.region)} · ${esc(row.source_date)} · ${esc(row.record)} ·
          <a href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">核对 SEC 原件</a></p>
          <button type="button" data-cite-rights="${index}">引用到已公开条款</button></section>`).join('')+
        '<p role="status"></p>';
      const accessions=new Set(data.items.map(row=>row.related_sec_record || row.record)
        .filter(id=>/^\d{10}-\d{2}-\d{6}$/.test(id)));
      for (const id of accessions) {
        panel.insertAdjacentHTML('beforeend',`<details data-filing-history="${esc(id)}"><summary>回查交易条款及后续披露 · ${esc(id)}</summary><div aria-live="polite"></div></details>`);
        bindFilingHistory(panel.lastElementChild,label);
      }
      for (const button of panel.querySelectorAll('[data-cite-rights]')) {
        button.onclick=()=>{
          const row=data.items[Number(button.dataset.citeRights)];
          const terms=form.elements.public_terms,reference=form.elements.public_reference;
          const message=panel.querySelector('[role=status]');
          if (Boolean(terms.value.trim())!==Boolean(reference.value.trim())) {
            message.textContent='请先补齐草稿中已有条款对应的出处，再追加新披露。';return;
          }
          const claim=[row.asset,row.region,row.field,row.value].join(' · ');
          const cite=[row.source_date,'SEC '+row.record,row.url,'归档 '+row.id].join(' · ');
          if (reference.value.split('\n').includes(cite)) {message.textContent='草稿已引用此项。';return;}
          const updatedTerms=[terms.value,claim].filter(Boolean).join('\n');
          const updatedRef=[reference.value,cite].filter(Boolean).join('\n');
          if (updatedTerms.length>terms.maxLength || updatedRef.length>reference.maxLength) {
            message.textContent='追加后将超过字段长度，请整理草稿再引用。';return;
          }
          terms.value=updatedTerms;reference.value=updatedRef;
          message.textContent='公开条款和出处已加入提名草稿。';
        };
      }
      return data;
    } catch (error) {if (version===revision) panel.textContent='归档读取失败：'+error.message;}
  }
  lookup.onclick=lookupRights;
  combined.onclick=async()=>{
    const id=combined.dataset.checkCandidate;
    if (!asset.value.trim() || !region.value.trim()) {
      summary.textContent='请先填写资产名称与目标地区。';return;
    }
    const rightsRequest=lookupRights(), version=revision;
    combined.disabled=true;
    summary.textContent='正在核查试验登记、关联文献和目标地区权益…';
    try {
      const [rights,evidence]=await Promise.all([rightsRequest,checkTrialEvidence(id,api)]);
      if (!summary.isConnected || revision!==version) return;
      const rightsAction=!rights?'权益归档读取失败，需重新核查。':rights.total
        ? `目标地区命中 ${rights.total} 条已核对的 SEC 披露。请检查下方原件、修订和仍待确认的签约权限。`
        : '当前资产及地区标签未命中已核对的 SEC 条款。请核对资产别名、覆盖该地区的协议及权利方书面说明。';
      summary.innerHTML=`<h4>${esc(asset.value.trim())} · ${esc(region.value.trim())} · 提名前核查</h4>
        <p><a href="${esc(sourceLink({id}))}" target="_blank" rel="noopener noreferrer">${esc(id)}</a> · ${esc(fmtDate(evidence.checked))}</p>
        <ul>${evidence.lines.map(line=>'<li>'+esc(line)+'</li>').join('')}</ul>
        <p>${esc(rightsAction)}</p><ul>${evidence.actions.map(action=>'<li>'+esc(action)+'</li>').join('')}</ul>
        <label>补查资产相关文献的公开名称或检索式<input data-paper-query maxlength="800" value="${esc(asset.value.trim())}"></label>
        <button type="button" data-search-asset-papers>用此检索式查询 PubMed</button>
        <div data-asset-papers aria-live="polite"></div>`;
      const paperQuery=summary.querySelector('[data-paper-query]');
      const search=summary.querySelector('[data-search-asset-papers]');
      const papers=summary.querySelector('[data-asset-papers]');
      let sequence=0;
      paperQuery.oninput=()=>{sequence++;papers.replaceChildren();search.disabled=false;};
      search.onclick=async()=>{
        const query=paperQuery.value.trim(), run=++sequence;
        if (!query) {papers.textContent='请填写公开名称或检索式。';return;}
        papers.textContent='正在补查 PubMed…';search.disabled=true;
        try {
          const response=await api('/api/research/search',jsonOptions('POST',{source:'pubmed',query}));
          if (!papers.isConnected || run!==sequence) return;
          const original=new Set(evidence.papers.map(p=>p.id));
          papers.innerHTML=`<p>资产文献检索式 · ${esc(response.effective_query || query)} · 命中 ${esc(response.total)} 条，展示 ${response.items.length} 条。请核对研究对象与登记编号后再引用为本试验结果。</p>`+
            response.items.map(p=>`<p><a href="${esc(sourceLink(p))}" target="_blank" rel="noopener noreferrer">PMID ${esc(p.id)} · ${esc(p.title)}</a>
              ${original.has(p.id)?' · 同时出现在本次登记号检索结果中':''}<br>
              ${p.registered_trials?.length ? 'PubMed 元数据关联试验 · '+p.registered_trials.map(nct=>
                `<a href="${esc(sourceLink({id:nct}))}" target="_blank" rel="noopener noreferrer">${esc(nct)}</a>`+(nct===id?'（本次候选试验）':'')).join(' / ')
                : 'PubMed 元数据未列 ClinicalTrials.gov 登记号'}</p>${publicationNotices(p)}`).join('');
        } catch (error) {if (run===sequence) papers.textContent='资产文献补查失败：'+error.message;}
        finally {if (run===sequence) search.disabled=false;}
      };
    } catch (error) {if (revision===version) summary.textContent='临床核查未完成：'+error.message;}
    finally {combined.disabled=false;}
  };
}

const nominationPreferenceLabels={alternative_trial:'暂缓候选的试验编号',alternative_asset:'暂缓评估的资产',
  preference_reason:'团队优先评估当前资产的理由',reversal_condition:'会改变优先级的证据'};

function nominationRows(record) {
  if (!record?.nomination) return [];
  return [...nominationFields.map(([key,label])=>[label,record.nomination[key] || '未登记']),
    ...Object.entries(nominationPreferenceLabels).filter(([key])=>record.nomination[key]).map(([key,label])=>[label,record.nomination[key]])];
}

function interruptedTrial(row) {
  return ['SUSPENDED','TERMINATED','WITHDRAWN'].includes(row.status);
}

function screeningQueue(rows) {
  const actions=['核对研究中断原因','复核已公布的登记结果','查找读出或补齐登记资料'];
  return rows.map((row,index)=>{
    const priority=interruptedTrial(row) ? 0 : row.has_results===true ? 1 : 2;
    return {row,index,priority,action:actions[priority]};
  }).sort((a,b)=>a.priority-b.priority || a.index-b.index);
}

function screeningReview(row,postedCount,cohortSize) {
  const posted=row.has_results===true;
  const phase=row.phases?.join(' / ') || '阶段未披露';
  const rationale=`${row.id} · ${phase} · ${registryResultLabel(row.has_results)}。本快照已取回 ${cohortSize} 项试验，其中 ${postedCount} 项标记为已有登记结果。`;
  let counterargument,decision_evidence;
  if (posted) {
    counterargument='结果已登记，仍需核实目标患者、分析分母和对照是否支持所评估资产的临床优势。';
    decision_evidence='复核登记主要终点的组别、效应值、随访和安全性，再与买方最低获益要求对照。';
  } else if (row.has_results===false) {
    counterargument='检索时登记页尚无已公布结果，当前记录无法量化获益与风险。';
    decision_evidence='查找同一登记号的完整临床读出，核对数据截止日、结果分母和严重不良事件。';
  } else {
    counterargument='此快照缺少结果发布状态，公开证据成熟度待核实。';
    decision_evidence='核对当前登记结果页及其首次公布日期，保留该快照与最新记录的差异。';
  }
  if (row.interventions?.length>1) counterargument+=' 登记列有多项干预，需查明各臂的实际用药与疗效归属。';
  if (interruptedTrial(row)) {
    counterargument+=` 登记状态为 ${row.status}。`+
      (row.why_stopped ? '登记所述中断原因：'+row.why_stopped : '停止或暂停原因待核。');
    decision_evidence=row.why_stopped ? '核对登记中断原因的支持文件、涉及组别及对本资产的适用性。' :
      '先取得登记所列中断原因、发生时间及对后续开发的影响，再决定是否继续核查临床读出。';
  }
  return {rationale,counterargument:`${row.id} · ${counterargument}`,decision_evidence:`${row.id} · ${decision_evidence}`};
}

function nominationDrugLabel(drug) {
  const roles={EXPERIMENTAL:'实验组', ACTIVE_COMPARATOR:'阳性对照组', PLACEBO_COMPARATOR:'安慰剂对照组',
    SHAM_COMPARATOR:'模拟对照组', NO_INTERVENTION:'无干预组', OTHER:'其他组'};
  const arms=drug.arms.map(arm=>(roles[arm.type] || '组别性质待核')+(arm.label?'（'+arm.label+'）':''));
  return drug.name+' · '+(arms.join(' / ') || '登记未关联组别');
}

function nominationDrugPicker(row) {
  if (!row.drug_interventions?.length) return '<p>快照中没有可核对组别的药物，请核查登记原文后填写资产名称。</p>';
  return '<label>按登记药物核对组别<select data-registry-drug><option value="">选择一项干预</option>'+
    row.drug_interventions.map((drug,i)=>`<option value="${i}">${esc(nominationDrugLabel(drug))}</option>`).join('')+
    '</select></label><button type="button" data-cite-drug>引用药物与组别</button><p role="status" data-drug-status></p>';
}

function bindNominationDrug(form,row) {
  const button=form.querySelector('[data-cite-drug]');
  if (!button) return;
  button.onclick=()=>{
    const selected=form.querySelector('[data-registry-drug]').value;
    const status=form.querySelector('[data-drug-status]');
    if (selected==='') {status.textContent='请先选择要引用的登记干预。';return;}
    const drug=row.drug_interventions[Number(selected)];
    const citation=row.id+' · 登记干预与关联组别：'+nominationDrugLabel(drug);
    const {asset,rationale}=form.elements;
    const lines=rationale.value.split('\n');
    if (!lines.includes(citation)) {
      const updated=[rationale.value,citation].filter(Boolean).join('\n');
      if (updated.length>rationale.maxLength) {status.textContent='提名理由长度不足以容纳本条引用。';return;}
      rationale.value=updated;
    }
    if (!asset.value.trim() && drug.name.length<=asset.maxLength) asset.value=drug.name;
    status.textContent='已引用登记组别，请核对拟评估的具体资产名称。';
  };
}

function groupScreenedDrugs(rows) {
  const groups=new Map();
  for (const row of rows) {
    for (const drug of row.drug_interventions || []) {
      const key=drug.type+'|'+drug.name.trim().replace(/\s+/g,' ').toLowerCase();
      if (!groups.has(key)) groups.set(key,{name:drug.name,type:drug.type,trials:new Map()});
      const trials=groups.get(key).trials;
      if (!trials.has(row.id)) trials.set(row.id,{row,arms:new Set()});
      for (const arm of drug.arms) trials.get(row.id).arms.add([arm.label,arm.type].filter(Boolean).join(' · '));
    }
  }
  return {groups:[...groups.values()],missing:rows.filter(row=>row.drug_interventions==null).length};
}

function crossTrialAliases(rows) {
  const key=(type,name)=>type+'|'+name.trim().replace(/\s+/g,' ').toLowerCase();
  const primaries=new Map();
  const links=new Map();
  for (const row of rows) {
    for (const drug of row.drug_interventions || []) {
      const primary=key(drug.type,drug.name);
      if (!primaries.has(primary)) primaries.set(primary,new Map());
      const trials=primaries.get(primary);
      if (!trials.has(row.id)) trials.set(row.id,{id:row.id,name:drug.name,arms:new Set()});
      for (const arm of drug.arms) trials.get(row.id).arms.add([arm.label,arm.type].filter(Boolean).join(' · '));
    }
  }
  for (const row of rows) {
    for (const drug of row.drug_interventions || []) {
      const primary=key(drug.type,drug.name);
      for (const alias of drug.aliases || []) {
        const other=key(drug.type,alias);
        if (primary===other || !primaries.has(other)) continue;
        const targets=[...primaries.get(other).values()].filter(t=>t.id!==row.id);
        if (targets.length) links.set(JSON.stringify([row.id,primary,other]),{
          source:primaries.get(primary).get(row.id),alias,targets,type:drug.type
        });
      }
    }
  }
  return [...links.values()];
}

function aliasReview(rows) {
  const links=crossTrialAliases(rows);
  if (!links.length) return '';
  const trial=t=>`<a href="${esc(sourceLink(t))}" target="_blank" rel="noopener noreferrer">${esc(t.id)}</a> · ${esc(t.name)} · ${esc([...t.arms].join(' / ') || '组别未列明')}`;
  return `<details><summary>跨试验登记别名线索（${links.length}）</summary>
    <p>一项干预的登记别名与其他试验同类型干预的主名称一致。请核对制剂、组合成分及组别后判断资产身份。</p>
    ${links.map(link=>`<p>${trial(link.source)} · 登记别名 ${esc(link.alias)}<br>
      对应登记：${link.targets.map(trial).join('<br>')}</p>`).join('')}</details>`;
}

function disclosureCutoff(created) {
  const date=new Date(created);
  if (!created || !Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Taipei'}).format(date);
}

function bindDrugDisclosures(host) {
  for (const button of host.querySelectorAll('[data-drug-disclosures]')) {
    button.onclick=async()=>{
      const asset=button.dataset.drugDisclosures, as_of=button.dataset.cutoff;
      const panel=button.nextElementSibling;
      button.disabled=true;
      panel.textContent='正在核对公开归档…';
      const sections=await Promise.all(['SEC','NMPA','Drugs@FDA','EMA'].map(async source=>{
        const query=new URLSearchParams({asset,source,as_of});
        const archive='#/public-events?'+query;
        try {
          const data=await api('/api/public-events?'+query+'&limit=2');
          const rows=data.items.map(row=>{
            const event='#/public-events?'+new URLSearchParams({event:row.id,as_of});
            const value=typeof row.value==='string' ? ' · '+esc(row.value) : '';
            const original=/^https?:\/\//i.test(row.url || '') ? ` · <a href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">原文</a>` : '';
            return `<li><a href="${esc(event)}">${esc(row.field)} · ${esc(row.source_date)} · ${esc(row.record)}</a>${value}${original}</li>`;
          }).join('');
          return `<section><a href="${esc(archive)}">${esc(source)} · ${data.total} 条匹配归档</a>${rows?'<ul>'+rows+'</ul>':''}</section>`;
        } catch {
          return `<p><a href="${esc(archive)}">${esc(source)} · 读取失败，打开归档重查</a></p>`;
        }
      }));
      if (panel.isConnected) {
        panel.innerHTML=`<p>按名称匹配 · 截至台北日期 ${esc(as_of)} · 每个来源最多预览两条。请核对资产、适应症和地区；零条表示本库未匹配。</p>`+sections.join('');
        button.textContent='重新核对公开披露';
        button.disabled=false;
      }
    };
  }
}

function drugGroupSummary(rows,created) {
  const cutoff=disclosureCutoff(created);
  if (!rows.length) return '';
  const {groups,missing}=groupScreenedDrugs(rows);
  const note=missing ? `<p>${missing} 项试验的快照未收录干预类型，须从登记原文核对。</p>` : '';
  return `<details class="card"><summary>按登记药物或生物制品汇总（${groups.length} 个名称）</summary>
    <p>相同类型和登记名称归在一起。组合名称保留完整；各项试验列出登记组别，供核对试验药和对照药。</p>${note}${aliasReview(rows)}`+
    groups.map(g=>`<details><summary>${esc(g.name)} · ${g.trials.size} 项试验</summary><ul>`+
      [...g.trials.values()].map(({row,arms})=>`<li><a href="${esc(sourceLink(row))}" target="_blank" rel="noopener noreferrer">${esc(row.id)} · ${esc(row.title)}</a>
        · ${esc(row.phases.join(' / ') || '阶段未披露')} · ${esc(registryResultLabel(row.has_results))}
        <p>关联组别 · ${esc([...arms].join(' / ') || '登记未列明')}</p></li>`).join('')+'</ul>'+
      (cutoff ? `<button type="button" class="btn sm" data-drug-disclosures="${esc(g.name)}" data-cutoff="${cutoff}">核对监管与公司披露</button><div aria-live="polite"></div>` : '')+
      '</details>').join('')+'</details>';
}

function screeningComparison(rows) {
  if (!rows.length) return '';
  const postedCount=rows.filter(row=>row.has_results===true).length;
  return `<details class="card"><summary>比较同批试验的证据与待核问题（${rows.length}）</summary>
    <p>优先核对中断原因，其次复核已公布结果，再查找其他读出。组内保留检索顺序。资产价值和权利范围需另行评估。</p>
    <div class="comparison-scroll" tabindex="0"><table><thead><tr><th>试验及阶段</th><th>登记干预与结果</th><th>主要疑点</th><th>可能改变判断的证据</th></tr></thead><tbody>`+
    screeningQueue(rows).map(({row,index:i,action})=>{
      const draft=screeningReview(row,postedCount,rows.length);
      return `<tr><td><strong>${action}</strong><br><a href="${esc(sourceLink(row))}" target="_blank" rel="noopener noreferrer">${esc(row.id)}</a><br>${esc(row.phases?.join(' / ') || '阶段未披露')}</td>
        <td>${esc(row.interventions?.join(' / ') || '干预未披露')}<br>${esc(registryResultLabel(row.has_results))}</td>
        <td>${esc(draft.counterargument)}</td><td>${esc(draft.decision_evidence)}<br><button type="button" class="btn sm" data-adopt-review="${i}">带入提名空白项</button></td></tr>`;
    }).join('')+'</tbody></table></div></details>';
}

function sharedCitationLinks(record) {
  const routes=new Set();
  for (const line of (record.rationale || '').split('\n')) {
    if (!line.startsWith('#/discovery?')) continue;
    const query=new URLSearchParams(line.slice('#/discovery?'.length));
    const project=query.get('reviewProject');
    if (!project || query.get('snapshot')!==record.snapshot_id || query.get('check')!==record.nct) continue;
    routes.add('#/discovery?'+new URLSearchParams({reviewProject:project,snapshot:record.snapshot_id,check:record.nct}));
  }
  return [...routes].map(route=>`<p><a href="${esc(route)}">打开提名引用的项目核查记录</a></p>`).join('');
}

function opportunityOrigin(record) {
  if (record?.kind==='partner') return `<section class="card"><h2>合作资产来源与入选理由</h2>
    <p>${esc(record.asset)} · ${esc(record.phase)}</p><p>项目内来源 · ${esc(record.source_reference)}</p><p>${esc(record.rationale)}</p>
    ${nominationRows(record).filter(([,value])=>value!=='未登记').map(([label,value])=>`<p><strong>${label}</strong> · ${esc(value)}</p>`).join('')}</section>`;
  if (!record || !/^NCT[0-9]{8}$/.test(record.nct)) return '';
  return `<section class="card"><h2>机会来源与入选理由</h2>
    <p>${esc(record.rationale)}</p>${sharedCitationLinks(record)}
    ${record.decision_origin?`<p>转入依据 · ${esc(record.decision_origin.basis)} · <a href="#/overview?${esc(new URLSearchParams({project:record.decision_origin.project_id,decision:record.decision_origin.decision_id}).toString())}">回看来源签决 v${esc(record.decision_origin.version)}</a></p>`:''}
    ${nominationRows(record).map(([label,value])=>`<p><strong>${label}</strong> · ${esc(value)}</p>`).join('')}<a href="${esc(sourceLink({id:record.nct}))}" target="_blank" rel="noopener noreferrer">${esc(record.nct)} · ${esc(record.trial_title)}</a>
    <p>登记申办方 ${esc(record.sponsor || '未披露')} · 登记更新 ${esc(record.updated || '未提供')} · 检索于 ${esc(fmtDate(record.retrieved))}</p>
    <p>筛选条件 · ${esc([record.criteria?.condition,record.criteria?.intervention,record.criteria?.population_terms,record.criteria?.phase,record.criteria?.sponsor,record.criteria?.country,record.criteria?.results && registryResultLabel(record.criteria.results==='Yes')].filter(Boolean).join(' / '))}</p>
    ${screeningOriginHtml(record.screening_origin)}
    ${registrySearchTerm(record.criteria?.intervention,record.registry_intervention)}
    ${record.countries?.length ? `<p>登记研究中心所在国家或地区 · ${esc(record.countries.join(' / '))}</p>` : ''}
    ${record.has_results!=null ? `<p>${registryResultLabel(record.has_results)} · 首次公布日期 ${esc(record.results_posted || '未提供')}</p>` : ''}
    ${registryAliasesHtml(record.intervention_aliases)}
    <small>筛选快照 ${esc(record.snapshot_id)}</small></section>`;
}

const opportunityFields = {title:'登记标题', sponsor:'申办方', conditions:'适应症', phases:'阶段', countries:'研究中心所在国家或地区',
  interventions:'登记干预', status:'试验状态', why_stopped:'登记中断原因', updated:'登记更新日'};

function opportunityChanges(before, after) {
  const oldRows = new Map(before.items.map(row => [row.id,row]));
  const newRows = new Map(after.items.map(row => [row.id,row]));
  const format = value => Array.isArray(value) ? [...value].sort().join(' / ') : String(value || '');
  const changes = [];
  for (const [id, row] of newRows) {
    const old = oldRows.get(id);
    if (!old) { changes.push({id, kind:'本次新见', title:row.title}); continue; }
    const fields = [];
    for (const [key,label] of Object.entries(opportunityFields)) {
      if (key === 'countries' && !Object.hasOwn(old,key)) continue;
      if (key==='why_stopped' && (old[key]==null || row[key]==null)) continue;
      const previous = format(old[key]), current = format(row[key]);
      if (previous !== current) fields.push({label, previous, current});
    }
    if (old.has_results!=null && row.has_results!=null && old.has_results!==row.has_results) {
      fields.push({label:'登记结果',previous:registryResultLabel(old.has_results),current:registryResultLabel(row.has_results)});
    }
    if (Object.hasOwn(old,'results_posted') && Object.hasOwn(row,'results_posted') && old.results_posted!==row.results_posted) {
      fields.push({label:'结果首次公布日期',previous:old.results_posted,current:row.results_posted});
    }
    if (Object.hasOwn(old,'intervention_aliases') && Object.hasOwn(row,'intervention_aliases')) {
      const previous=registryAliasLines(old.intervention_aliases), current=registryAliasLines(row.intervention_aliases);
      if (JSON.stringify(previous)!==JSON.stringify(current)) {
        fields.push({label:'登记干预别名',previous:previous.join('；'),current:current.join('；')});
      }
    }
    if (fields.length) changes.push({id, kind:'登记字段变化', title:row.title, fields});
  }
  for (const [id,row] of oldRows) {
    if (!newRows.has(id)) changes.push({id, kind:'本次未见', title:row.title});
  }
  return changes;
}

function bindProjectScreening(button,projectId,selected) {
  if (!button) return;
  button.onclick=async()=>{
    button.disabled=true;
    const panel=button.nextElementSibling;
    try {
      const snapshot=await api('/api/projects/'+encodeURIComponent(projectId)+'/screening-snapshot');
      if (!panel.isConnected) return;
      panel.innerHTML=`<p>登记库命中 ${esc(snapshot.total ?? '未记录')} 条，本次保存 ${snapshot.items.length} 条 · ${esc(fmtDate(snapshot.created))}${snapshot.more_available?' · 尚有后续分页':''}</p>`+
        drugGroupSummary(snapshot.items,snapshot.created)+'<ol>'+snapshot.items.map(row=>`<li>${row.id===selected?'<strong>提名来源</strong> · ':''}<a href="${esc(sourceLink(row))}" target="_blank" rel="noopener noreferrer">${esc(row.id)} · ${esc(row.title)}</a>
          <p>${esc([row.sponsor,...row.phases,row.status,registryResultLabel(row.has_results)].filter(Boolean).join(' · '))}</p>
          <p>登记干预 · ${esc(row.interventions.join(' / ') || '未披露')}</p></li>`).join('')+
        '</ol><button data-download-screening class="btn sm" type="button">下载这批候选记录</button>';
      bindDrugDisclosures(panel);
      panel.querySelector('[data-download-screening]').onclick=()=>downloadOpportunityReport(snapshot,null,[]);
      button.hidden=true;
    } catch (error) {
      panel.textContent='读取失败：'+error.message;
      button.disabled=false;
    }
  };
}

function opportunityTopic(criteria) {
  return [criteria.condition, criteria.intervention, criteria.population_terms].filter(Boolean).join(' · ');
}

function downloadOpportunityReport(snapshot, baseline, changes) {
  const criteria=snapshot.criteria;
  const lines=['HiJenny 候选试验筛选报告', opportunityTopic(criteria), '',
    '来源 ClinicalTrials.gov', '快照编号 '+snapshot.id, '检索时间 '+snapshot.created,
    '数据库命中 '+(snapshot.total ?? '未记录')+' 条，本快照取回 '+snapshot.items.length+' 条'];
  const origin=snapshot.screening_origin;
  if (origin) lines.push('发起筛选的归档 · '+origin.asset+' · '+origin.trial+' · '+origin.field+' · '+origin.disclosed,
    'HiJenny 动态编号 '+origin.event_id, sourceLink({id:origin.trial}));
  if (snapshot.buyer_rights) lines.push('买方目标权益（内部） · '+snapshot.buyer_rights);
  if (snapshot.buyer_evidence) lines.push('买方待核证据（内部） · '+snapshot.buyer_evidence);
  if (snapshot.pages) lines.push('已取页数 '+snapshot.pages);
  for (const [key,label] of Object.entries({condition:'适应症',intervention:'输入的干预名称',population_terms:'目标人群全文检索词',phase:'阶段',
    sponsor:'主要申办方',country:'研究中心所在地',results:'登记结果'})) {
    if (criteria[key]) lines.push(label+' · '+(key==='results'?registryResultLabel(criteria.results==='Yes'):criteria[key]));
  }
  if (criteria.intervention) lines.push('登记库实际干预检索词 · '+(snapshot.registry_intervention ?? criteria.intervention));
  if (snapshot.recheckedFrom) {
    lines.push('', '候选集复查', '对照快照 '+snapshot.recheckedFrom);
    if (!baseline) lines.push('本浏览器缺少对照快照，无法计算差异。');
    else {
      lines.push('上次检索 '+baseline.created+'，取回 '+baseline.items.length+' 条。按试验编号对照已取回的记录。');
      if (!changes.length) lines.push('两次取回的候选记录和已核对字段一致。');
      for (const change of changes) {
        lines.push('', change.kind+' · '+change.id+' · '+change.title, sourceLink({id:change.id}));
        for (const field of change.fields || []) lines.push(field.label+' · '+(field.previous || '未披露')+' → '+(field.current || '未披露'));
      }
      if (changes.some(change=>change.kind==='本次未见')) lines.push('排序或本次取回范围可能影响可见记录，撤回状态须核对原登记。');
    }
  }
  const {groups,missing}=groupScreenedDrugs(snapshot.items);
  lines.push('', '按类型及登记名称汇总的药物或生物制品', '干预类型未收录的试验数 '+missing);
  for (const g of groups) {
    lines.push(g.name+' · '+g.type+' · '+g.trials.size+' 项试验');
    for (const {row,arms} of g.trials.values()) lines.push(row.id+' · 关联组别 '+([...arms].join(' / ') || '登记未列明'));
  }
  for (const link of crossTrialAliases(snapshot.items)) {
    lines.push('跨试验别名线索 · '+link.type+' · '+link.source.id+' · '+link.source.name+' · 登记别名 '+link.alias);
    for (const target of link.targets) lines.push('对应登记 · '+target.id+' · '+target.name+' · '+([...target.arms].join(' / ') || '组别未列明'));
  }
  if (snapshot.items.length) {
    lines.push('', '建议核查顺序（同类保留检索顺序）');
    for (const {row,action} of screeningQueue(snapshot.items)) lines.push(row.id+' · '+action);
  }
  lines.push('', '候选试验（'+snapshot.items.length+' 条）');
  for (const row of snapshot.items) {
    lines.push('', row.id+' · '+row.title, sourceLink(row));
    for (const [key,label] of Object.entries(opportunityFields)) {
      if (key==='title') continue;
      const value=row[key];
      lines.push(label+' · '+(value==null?'此版未采集':(Array.isArray(value)?value.join(' / '):value) || '未披露'));
    }
    if (row.intervention_aliases) lines.push('登记干预别名 · '+(registryAliasLines(row.intervention_aliases).join('；') || '未披露'));
    lines.push(registryResultLabel(row.has_results));
    if (row.results_posted) lines.push('结果首次公布日期 '+row.results_posted);
    if (row.retrieved) lines.push('本条取回时间 '+row.retrieved);
  }
  const url=URL.createObjectURL(new Blob([lines.join('\n')],{type:'text/plain;charset=utf-8'}));
  const link=document.createElement('a');
  link.href=url; link.download='HiJenny-候选试验-'+snapshot.id+'.txt'; link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function renderDiscovery() {
  const prefix = 'hijenny.opportunity.';
  const history = () => Object.keys(localStorage).filter(k=>k.startsWith(prefix))
    .map(k=>JSON.parse(localStorage.getItem(k))).sort((a,b)=>b.created.localeCompare(a.created));
  const requested = hashParams().get('snapshot');
  const sharedProject=hashParams().get('reviewProject');
  const decisionProject=hashParams().get('decisionProject'),decisionId=hashParams().get('decision');
  const trigger=hashParams().get('event');
  const buyerStart=hashParams().get('start')==='buyer';
  let startingOrigin=null;
  const snapshots = history();
  let decisionHandoff=null;
  let sharedOriginal=null;
  let snapshot = sharedProject || decisionProject ? null : requested ? snapshots.find(row => row.id === requested) : (trigger || buyerStart) ? null : snapshots[0];
  setView(`<section class="research-home" id="opportunities"><h1>筛选候选资产与潜在伙伴</h1>
    <details class="card"><summary>从一句话拟定检索条件</summary>
      <label>想寻找怎样的资产？<textarea id="screen-intent" maxlength="2000" placeholder="例如：想找奥希替尼治疗后伴脑转移的 EGFR 突变非小细胞肺癌资产，了解中国权益。"></textarea></label>
      <button type="button" id="suggest-terms">使用本地词表</button>
      <button type="button" id="model-terms" hidden></button>
      <div id="suggested-terms" aria-live="polite"></div></details>
    <div id="screen-start"></div><form id="screen-form" class="card"><label>适应症（英文）<input name="condition" maxlength="200" placeholder="例如 melanoma"></label>
    <label>药物或干预名称<input name="intervention" maxlength="200" placeholder="例如 依达方、泰瑞沙或 pembrolizumab"></label>
    <small>适应症和干预名称至少填写一项。</small>
    <label>目标人群关键词（登记全文，可选）<input name="population_terms" maxlength="500" placeholder='例如 EGFR AND "brain metastases"'></label>
    <small>可检索标志物、既往治疗和转移部位。命中后仍需核对入排标准及实际分析人群。</small>
    <label>登记的临床阶段<select name="phase">${['','EARLY_PHASE1','PHASE1','PHASE2','PHASE3','PHASE4'].map(v=>option(v,'',v || '全部阶段')).join('')}</select></label>
    <label>研究中心所在国家或地区（可选）<input name="country" maxlength="120" list="site-countries" placeholder="例如 Japan"></label>
    <datalist id="site-countries">${['China','United States','Japan','Germany','France','United Kingdom','Canada','Australia'].map(c=>`<option value="${c}"></option>`).join('')}</datalist>
    <label>登记结果<select name="results"><option value="">全部</option><option value="Yes">已公布登记结果</option><option value="No">尚无登记结果</option></select></label>
    <label>主要申办方（可选）<input name="sponsor" maxlength="200" placeholder="英文机构名"></label>
    <small>筛选词将发送至 ClinicalTrials.gov。登记申办方与候选干预的交易权属需分别核实。</small>
    <label>买方目标权益（内部，可选）<textarea data-buyer-rights maxlength="3000" placeholder="例如：中国开发与注册权，商业化权益待议"></textarea></label>
    <label>买方待核证据（内部，可选）<textarea data-buyer-evidence maxlength="3000" placeholder="例如：确认目标人群是否已有可复核的人体数据"></textarea></label>
    <small>随本浏览器候选快照、项目共享及候选集报告保存。登记库只接收上方公开检索条件。</small>
    <button class="btn primary" type="submit">筛选并保存快照</button></form>
    <details class="card"><summary>项目成员共享的候选集</summary>
      <label>选择复核项目<select id="review-project"><option value="">请选择</option>${state.projects.map(p=>option(p.project_id,sharedProject,p.name)).join('')}</select></label>
      <div id="review-sets" aria-live="polite"></div></details>
    <label>已保存的候选集<select id="screen-history"></select></label>
    <p id="screen-status" role="status"></p><div id="screen-results"></div></section>`);
  const root=$('#opportunities'), form=$('#screen-form',root), select=$('#screen-history',root);
  const results=$('#screen-results',root), status=$('#screen-status',root);
  const suggestions=$('#suggested-terms',root);
  const intent=$('#screen-intent',root);
  const modelButton=$('#model-terms',root);
  let suggestionVersion=0;
  const modelSettings=api('/api/llm-status').then(settings=>{
    if (root.isConnected && settings.available) {
      modelButton.textContent='发送描述至 '+settings.model+' 拟定检索词';
      modelButton.hidden=false;
    }
    return settings;
  }).catch(()=>null);
  modelButton.onclick=async()=>{
    const description=intent.value.trim();
    if (!description) {suggestions.textContent='请填写资产描述。';return;}
    const version=++suggestionVersion;
    suggestions.textContent='正在拟定候选检索词…';
    try {
      const response=await api('/api/discovery/propose-terms',jsonOptions('POST',{description}));
      if (version===suggestionVersion) showTerms(response.terms);
    } catch (error) {if (version===suggestionVersion) suggestions.textContent=error.message;}
  };
  intent.oninput=()=>{suggestionVersion++;suggestions.replaceChildren();};
  $('#suggest-terms',root).onclick=()=>{suggestionVersion++;showTerms(suggestScreenTerms(intent.value));};
  if (buyerStart) {
    intent.closest('details').open=true;
    intent.value=state.buyerIntentDraft;
    state.buyerIntentDraft='';
    if (intent.value) showTerms(suggestScreenTerms(intent.value));
    else intent.focus();
  }
  function showTerms(terms) {
    const rights=privateIntentClauses(intent.value,/权益|再许可|选择权|(?:开发|注册|商业化|转让|许可)权|\b(?:rights|licen[cs]ing rights|sublicen[cs]e)\b|開発権|販売権|導入権/i);
    const evidence=privateIntentClauses(intent.value,/人体数据|human data|ヒト.*データ/i);
    if (!terms.length && !rights.length && !evidence.length) {
      suggestions.textContent='未识别适应症或人群词，请在下方直接填写公开检索条件。';
      return;
    }
    const joins=['condition','population_terms'].filter(field=>terms.filter(term=>term.field===field).length>1)
      .map(field=>`<label>${field==='condition'?'适应症':'人群关键词'}的组合方式<select data-join="${field}">
        <option value="AND">全部符合（AND）</option><option value="OR" ${field==='condition' && suggestConditionJoin(intent.value,terms)==='OR'?'selected':''}>任一符合（OR）</option></select></label>`).join('');
    suggestions.innerHTML='<p>选择要检索的词。若有排除条件，请在提交前核对检索式；目标权益与研究站点分别评估。</p>'+joins+
      terms.map(({field,value},i)=>`<label><input type="checkbox" data-term="${i}"> ${field==='condition'?'适应症':'登记全文'} · ${esc(value)}</label>`).join('')+
      rights.map((clause,i)=>`<label><input type="checkbox" data-private-rights="${i}"> 买方目标权益（不加入登记检索式）· ${esc(clause)}</label>`).join('')+
      evidence.map((clause,i)=>`<label><input type="checkbox" data-private-evidence="${i}"> 买方待核证据 · ${esc(clause)}</label>`).join('')+
      (evidence.length?'<p>人体数据需回查实际结果和分析人群。仅凭这项要求无法指定试验阶段或登记结果状态。</p>':'')+
      '<button type="button" data-apply-terms>加入当前筛选条件</button><p role="status"></p>';
    suggestions.querySelector('[data-apply-terms]').onclick=()=>{
      const selected=[...suggestions.querySelectorAll('[data-term]:checked')].map(box=>terms[Number(box.dataset.term)]);
      const message=suggestions.querySelector('[role=status]');
      const selectedRights=[...suggestions.querySelectorAll('[data-private-rights]:checked')].map(box=>rights[Number(box.dataset.privateRights)]);
      const selectedEvidence=[...suggestions.querySelectorAll('[data-private-evidence]:checked')].map(box=>evidence[Number(box.dataset.privateEvidence)]);
      if (!selected.length && !selectedRights.length && !selectedEvidence.length) {message.textContent='请先选择要采用的项目。';return;}
      const edits=[];
      for (const field of ['condition','population_terms']) {
        const input=form.elements[field];
        const values=selected.filter(term=>term.field===field).map(term=>term.value);
        if (!values.length) continue;
        const join=suggestions.querySelector(`[data-join="${field}"]`)?.value || 'AND';
        const group=values.join(' '+join+' ');
        const value=input.value.trim() ? '('+input.value.trim()+') AND ('+group+')' : group;
        if (value.length>input.maxLength) {message.textContent='合并后超过字段长度，请在筛选表单中调整。';return;}
        edits.push([input,value]);
      }
      for (const [selector,clauses] of [['[data-buyer-rights]',selectedRights],['[data-buyer-evidence]',selectedEvidence]]) {
        if (!clauses.length) continue;
        const input=form.querySelector(selector);
        const value=[...new Set([...input.value.split('\n'),...clauses].filter(Boolean))].join('\n');
        if (value.length>input.maxLength) {message.textContent='买方要求超过字段长度，请在下方调整。';return;}
        edits.push([input,value]);
      }
      for (const [input,value] of edits) input.value=value;
      suggestions.replaceChildren();
      status.textContent='检索条件已填入。核对人群逻辑和已有筛选项后即可检索。';
      form.elements.condition.focus();
    };
  }
  const reviewProject=$('#review-project',root), sharedList=$('#review-sets',root);
  const setsUrl=project=>'/api/projects/'+encodeURIComponent(project)+'/candidate-sets';
  const sharedLink=(project,id)=>'#/discovery?'+new URLSearchParams({reviewProject:project,snapshot:id});
  async function refreshSets() {
    const project=reviewProject.value;
    sharedList.replaceChildren();
    if (!project) return;
    try {
      const sets=await api(setsUrl(project));
      if (reviewProject.value!==project) return;
      sharedList.innerHTML=sets.length ? sets.map(s=>`<p><a href="${esc(sharedLink(project,s.snapshot_id))}">${esc(s.topic)} · ${esc(fmtDate(s.created))}</a></p>`).join('') : '项目暂无共享候选集。';
    } catch (error) {if (reviewProject.value===project) sharedList.textContent=error.message;}
  }
  reviewProject.onchange=refreshSets;
  if (sharedProject) refreshSets();
  let busy=false;
  function lock(value) {
    busy=value;
    for (const el of root.querySelectorAll('button, select, input, textarea')) el.disabled=value;
  }
  function paint() {
    select.innerHTML='<option value="">选择快照</option>'+history().map(s=>option(s.id,snapshot?.id,
      opportunityTopic(s.criteria)+' · '+s.items.length+' 条 · '+fmtDate(s.created))).join('');
    form.querySelector('[data-buyer-rights]').value=snapshot?.buyer_rights || '';
    form.querySelector('[data-buyer-evidence]').value=snapshot?.buyer_evidence || '';
    if (!snapshot) { results.replaceChildren(); return; }
    form.elements.intervention.value='';
    form.elements.population_terms.value='';
    form.elements.country.value='';
    form.elements.results.value='';
    for (const [key,value] of Object.entries(snapshot.criteria)) form.elements[key].value=value;
    const parent = snapshot.parent && history().find(row=>row.id===snapshot.parent);
    const baseline = snapshot.recheckedFrom && (history().find(row => row.id === snapshot.recheckedFrom) ||
      (sharedOriginal?.id===snapshot.recheckedFrom ? sharedOriginal : null));
    const changes = baseline ? opportunityChanges(baseline, snapshot) : [];
    results.innerHTML=`<h2>${esc(opportunityTopic(snapshot.criteria))} · 候选试验</h2>
      <p>筛选时数据库命中 ${esc(snapshot.total)} 条；本快照保存 ${snapshot.items.length} 条。检索时间 ${esc(fmtDate(snapshot.created))}。</p>
      ${snapshot.buyer_rights?`<p>本版买方目标权益 · ${esc(snapshot.buyer_rights)}</p>`:''}
      ${snapshot.buyer_evidence?`<p>本版买方待核证据 · ${esc(snapshot.buyer_evidence)}</p>`:''}
      ${screeningOriginHtml(snapshot.screening_origin)}
      ${registrySearchTerm(snapshot.criteria.intervention,snapshot.registry_intervention)}
      ${parent?`<p><a href="#/discovery?snapshot=${encodeURIComponent(parent.id)}">打开上一版候选快照</a></p>`:''}
      ${state.projects.length && state.projectPermissions?.edit!==false ? '<button type="button" class="btn" id="share-set">将本版共享到所选项目</button>' : ''}
      <button type="button" class="btn" id="screen-export">下载候选集报告</button>
      <button type="button" class="btn" id="screen-recheck">按原条件重新检索并比较</button>
      ${baseline ? `<section class="card"><h3>与上次候选集比较</h3><p>上次检索 ${esc(fmtDate(baseline.created))}，取回 ${baseline.items.length} 条；本次取回 ${snapshot.items.length} 条。按试验编号匹配。排序和检索范围会影响出现的记录，“本次未见”不能证明登记撤回。</p>
      ${changes.length ? changes.map(change=>`<details><summary>${esc(change.kind)} · ${esc(change.id)} · ${esc(change.title)}</summary>
        <a href="${esc(sourceLink({id:change.id}))}" target="_blank" rel="noopener noreferrer">查看试验登记</a>
        ${(change.fields || []).map(f=>`<p>${esc(f.label)}：${esc(f.previous || '未披露')} → ${esc(f.current || '未披露')}</p>`).join('')}</details>`).join('') : '<p>两次取回的候选记录和登记字段一致。</p>'}</section>` : ''}
      ${drugGroupSummary(snapshot.items,snapshot.created)}
      ${screeningComparison(snapshot.items)}
      ${sharedOriginal?.id===snapshot.id?sharedComparisonPicker(snapshot.items):''}
      ${snapshot.items.map((r,i)=>`<article class="card"><h3><a href="${esc(sourceLink(r))}" target="_blank" rel="noopener noreferrer">${esc(r.title)}</a></h3>
      <p>${esc([r.id,r.sponsor,r.phases.join(' / '),r.status].filter(Boolean).join(' · '))}</p>
      <p>研究中心所在国家或地区 · ${esc(r.countries?.join(' / ') || (r.countries?'登记未提供':'旧版快照未采集'))}</p>
      <p>登记适应症 · ${esc(r.conditions?.join(' / ') || '未披露')}</p>
      <p>登记干预 · ${esc(r.interventions.join(' / ') || '未披露')}</p>
      ${registryAliasesHtml(r.intervention_aliases)}
      <button type="button" class="btn" data-check-trial="${esc(r.id)}">核查登记与论文证据</button><div aria-live="polite"></div>
      ${sharedOriginal?.id===snapshot.id?`<details data-shared-check="${esc(r.id)}"><summary>项目成员共享的试验核查</summary><div aria-live="polite"></div></details>`:''}
      <details data-trial-papers="${esc(r.id)}"><summary>按登记号查找关联论文</summary><p role="status"></p><div data-paper-list></div></details>
      <details data-eligibility="${esc(r.id)}"><summary>核对当前登记的入排标准</summary><div data-eligibility-body></div><p role="status"></p></details>
      <p>${registryResultLabel(r.has_results)}${r.results_posted?' · 首次公布 '+esc(r.results_posted):''}</p>
      ${r.has_results===true ? `<a href="${esc(sourceLink({id:r.id,postedResult:true}))}" target="_blank" rel="noopener noreferrer">核对登记结果原文</a>
      <button type="button" class="btn" data-load-results="${esc(r.id)}">查看公布终点与安全性</button><section class="trial-posted" aria-live="polite"></section>` : ''}
      <button type="button" class="btn" data-watch-trial="${esc(r.id)}">关注试验里程碑</button>
      <details><summary>将候选资产转入尽调</summary><form data-candidate="${i}">
      ${snapshot.items.length>1?`<details data-alternative><summary>记录相对另一候选的取舍（可选）</summary>
        <label>暂缓候选的试验编号<select name="alternative_trial"><option value="">选择同批试验</option>
        </select></label>
        <label>暂缓评估的资产<input name="alternative_asset" maxlength="200"></label>
        <label>团队优先评估当前资产的理由<textarea name="preference_reason" maxlength="1500"></textarea></label>
        <label>会改变优先级的证据<textarea name="reversal_condition" maxlength="1500"></textarea></label></details>`:''}
      ${nominationDrugPicker(r)}
      <label>拟评估的具体资产<input name="asset" maxlength="200" required></label>
      <label>提名理由及证据依据<textarea required maxlength="3000" name="rationale"></textarea></label>
      <details><summary>核查目标地区的公开权益披露</summary>
        <label>归档地区名称<input data-rights-region maxlength="120" placeholder="例如 墨西哥"></label>
        <button type="button" data-check-candidate="${esc(r.id)}">联合核查临床证据与地区权益</button>
        <div data-candidate-check aria-live="polite"></div>
        <button type="button" data-lookup-rights>按本资产和地区核查 SEC 披露</button>
        <div data-rights-findings aria-live="polite"></div></details>
      ${nominationFields.map(([key,label,required])=>`<label>${label}${required?'':'（可选）'}<textarea name="${key}" maxlength="${key.endsWith('reference')?1000:3000}" ${required?'required':''}></textarea></label>`).join('')}
      <button type="submit" class="btn">建立或打开尽调项目</button></form></details></article>`).join('') ||
      '<p>没有匹配记录。可放宽阶段或申办方筛选。</p>'}
      ${snapshot.cursor?'<button type="button" class="btn" id="screen-next">继续取下一页并保存新版</button>':''}`;
    for (const candidate of results.querySelectorAll('form[data-candidate]')) {
      candidate.elements.rights_needed.value=snapshot.buyer_rights || '';
      candidate.elements.decision_evidence.value=snapshot.buyer_evidence || '';
      const selected=snapshot.items[Number(candidate.dataset.candidate)];
      const alternative=candidate.querySelector('[data-alternative]');
      if (alternative) alternative.ontoggle=()=>{
        const select=candidate.elements.alternative_trial;
        if (alternative.open && select.options.length===1) for (const row of snapshot.items) {
          if (row.id!==selected.id) select.add(new Option(row.id+' · '+row.title,row.id));
        }
      };
      if (snapshot.agent_draft?.trial===selected.id && hashParams().get('draft')===selected.id) {
        const fields=snapshot.agent_draft.fields;
        for (const key of ['asset','rationale','decision_evidence','counterargument','rights_unknown','public_terms','public_reference']) {
          if (fields[key]) candidate.elements[key].value=fields[key];
        }
        candidate.closest('details').open=true;
        candidate.scrollIntoView({block:'start'});
      }
      bindNominationDrug(candidate,selected);
      bindRightsLookup(candidate);
    }
    for (const button of results.querySelectorAll('[data-check-trial]')) bindTrialCheck(button,snapshot.id,sharedProject);
    bindSharedComparison(results.querySelector('[data-shared-compare]'),snapshot,sharedProject,modelSettings);
    for (const panel of results.querySelectorAll('[data-shared-check]')) bindSharedTrialCheck(panel,sharedProject,snapshot.id);
    for (const panel of results.querySelectorAll('[data-trial-papers]')) bindTrialPublications(panel);
    for (const panel of results.querySelectorAll('[data-eligibility]')) bindEligibility(panel,panel.dataset.eligibility);
    bindTrialResultButtons(results);
    bindDrugDisclosures(results);
    const share=$('#share-set',root);
    if (share) share.onclick=async()=>{
      const project=reviewProject.value;
      if (!project) {
        reviewProject.closest('details').open=true;reviewProject.focus();
        status.textContent='请先选择有权查看本次筛选条件的项目。';return;
      }
      const selected=snapshot;
      share.disabled=true;
      try {
        await api(setsUrl(project),jsonOptions('POST',selected));
        if (!root.isConnected || snapshot!==selected) return;
        status.innerHTML=`已共享。<a href="${esc(sharedLink(project,selected.id))}">打开项目候选集</a>`;
        await refreshSets();
      } catch (error) {status.textContent=error.message;}
      finally {share.disabled=false;}
    };
    $('#screen-export',root).onclick=()=>downloadOpportunityReport(snapshot,baseline,changes);
    $('#screen-recheck',root).onclick=()=>retrieve(snapshot, true);
    const more=$('#screen-next',root);
    if (more) more.onclick=()=>retrieve(snapshot);
  }
  async function retrieve(previous, recheck=false) {
    if (busy) return;
    const criteria=previous?.criteria || Object.fromEntries(new FormData(form));
    lock(true); status.textContent='正在读取登记数据…';
    try {
      const snapshots = new Map(history().map(row => [row.id,row]));
      let depth = previous?.pages || 1;
      if (previous && !previous.pages) {
        for (let ancestor=previous; snapshots.has(ancestor.parent); ancestor=snapshots.get(ancestor.parent)) depth++;
      }
      const byId = new Map((!recheck && previous ? previous.items : []).map(row => [row.id,row]));
      let cursor = recheck ? '' : previous?.cursor || '';
      let pages = recheck || !previous ? 0 : depth;
      let total = recheck ? null : previous?.total;
      // Older snapshots sent the original text directly. Replay that exact input too.
      let registryTerm = previous ? previous.registry_intervention ?? criteria.intervention ?? '' : null;
      let retrieved;
      const seen = new Set();
      do {
        if (seen.has(cursor)) throw Error('登记库重复返回同一分页标记，请稍后重试。');
        seen.add(cursor);
        const requestCriteria = registryTerm===null ? criteria : {...criteria,intervention:registryTerm};
        const data = await api('/api/discovery/screen',jsonOptions('POST',{
          criteria:requestCriteria,cursor,literal_intervention:registryTerm!==null
        }));
        registryTerm=data.registry_intervention ?? requestCriteria.intervention ?? '';
        for (const row of data.items) byId.set(row.id,{...row,retrieved:data.retrieved});
        total = data.total ?? total;
        retrieved = data.retrieved;
        cursor = data.cursor;
        pages++;
      } while (recheck && cursor && pages < depth);
      const next={id:crypto.randomUUID(),criteria,screening_origin:previous ? previous.screening_origin : startingOrigin,registry_intervention:registryTerm,created:retrieved,total,cursor,pages,
        items:[...byId.values()],parent:previous?.id || null,recheckedFrom:recheck ? previous.id : null};
      const buyerRights=previous ? previous.buyer_rights : form.querySelector('[data-buyer-rights]').value.trim();
      if (buyerRights) next.buyer_rights=buyerRights;
      const buyerEvidence=previous ? previous.buyer_evidence : form.querySelector('[data-buyer-evidence]').value.trim();
      if (buyerEvidence) next.buyer_evidence=buyerEvidence;
      localStorage.setItem(prefix+next.id,JSON.stringify(next));
      startingOrigin=null; $('#screen-start',root).replaceChildren();
      snapshot=next;window.history.replaceState(null,'','#/discovery?snapshot='+encodeURIComponent(next.id));paint();status.textContent='候选集已保存在本浏览器。';
    } catch (err) {status.textContent='筛选未保存：'+err.message;}
    finally {lock(false);}
  }
  form.onsubmit=e=>{
    e.preventDefault();
    if (!form.elements.condition.value.trim() && !form.elements.intervention.value.trim()) {
      status.textContent='请填写适应症或药物／干预名称。';form.elements.intervention.focus();return;
    }
    retrieve(null);
  };
  select.onchange=()=>{
    startingOrigin=null; $('#screen-start',root).replaceChildren();
    snapshot=history().find(s=>s.id===select.value);
    window.history.replaceState(null,'','#/discovery'+(snapshot?'?snapshot='+encodeURIComponent(snapshot.id):''));
    paint();status.textContent='';
  };
  results.addEventListener('click',async event=>{
    const adopt=event.target.closest('[data-adopt-review]');
    if (adopt && !busy) {
      const index=Number(adopt.dataset.adoptReview);
      const candidate=results.querySelector(`form[data-candidate="${index}"]`);
      const rows=snapshot.items;
      const draft=screeningReview(rows[index],rows.filter(row=>row.has_results===true).length,rows.length);
      applyCandidateReview(candidate,draft,snapshot.buyer_evidence);
      candidate.closest('details').open=true;
      candidate.elements.asset.focus();
      return;
    }
    const button=event.target.closest('[data-watch-trial]');
    if (!button || busy) return;
    const id=button.dataset.watchTrial;
    const origin={snapshot:snapshot.id,condition:opportunityTopic(snapshot.criteria),created:snapshot.created};
    lock(true);
    status.textContent='正在核对登记编号和里程碑日期…';
    try {
      const item=await lookupWatchedTrial(id);
      await followTrial(item,new Date().toISOString(),origin);
      if (root.isConnected) nav('watch');
    } catch (err) {status.textContent='关注未保存：'+err.message;}
    finally {lock(false);}
  });
  results.onsubmit=async e=>{
    e.preventDefault();
    const candidate=e.target.closest('form[data-candidate]');
    if (!candidate || busy) return;
    const entry=snapshot.items[Number(candidate.dataset.candidate)];
    const formData=new FormData(candidate);
    const nomination=Object.fromEntries(nominationFields.map(([key])=>[key,formData.get(key).trim()]));
    for (const [terms,reference] of [['public_terms','public_reference'],['confirmed_terms','confirmation_reference'],['team_capability','capability_reference']]) {
      if (Boolean(nomination[terms])!==Boolean(nomination[reference])) {
        status.textContent=terms==='team_capability'?'请同时填写团队可投入能力和对应确认凭据。':'请同时填写权利条款和对应凭据位置。';
        candidate.elements[nomination[terms]?reference:terms].focus();
        return;
      }
    }
    const comparison=Object.fromEntries(Object.keys(nominationPreferenceLabels).map(key=>[key,(formData.get(key) || '').trim()]));
    if (Object.values(comparison).some(Boolean)) {
      const missing=Object.keys(comparison).find(key=>!comparison[key]);
      if (missing) {
        candidate.querySelector('[data-alternative]').open=true;
        status.textContent='请补充'+nominationPreferenceLabels[missing]+'，以便保存本次取舍。';
        candidate.elements[missing].focus();return;
      }
      Object.assign(nomination,comparison);
    }
    const screened_set={created:snapshot.created,total:snapshot.total,pages:snapshot.pages,
      more_available:Boolean(snapshot.cursor || snapshot.more_available),items:snapshot.items};
    if (snapshot.buyer_rights) screened_set.buyer_rights=snapshot.buyer_rights;
    if (snapshot.buyer_evidence) screened_set.buyer_evidence=snapshot.buyer_evidence;
    const origin=decisionHandoff?.snapshot.id===snapshot.id && decisionHandoff.nct===entry.id
      ? {decision_origin:{project_id:decisionProject,decision_id:decisionId}} : {};
    const values={...origin,screened_set,asset:formData.get('asset'),rationale:formData.get('rationale'),nomination};
    lock(true);
    try {
      const res=await api('/api/discovery/projects',jsonOptions('POST',{...values,snapshot_id:snapshot.id,screening_origin:snapshot.screening_origin,
        criteria:snapshot.criteria,registry_intervention:snapshot.registry_intervention ?? snapshot.criteria.intervention,nct:entry.id,trial_title:entry.title,has_results:entry.has_results ?? null,results_posted:entry.results_posted || '',countries:entry.countries || [],intervention_aliases:entry.intervention_aliases || [],sponsor:entry.sponsor,
        phase:entry.phases.join(' / '),updated:entry.updated,retrieved:entry.retrieved || snapshot.created}));
      if (!root.isConnected) return;
      window.history.pushState(null,'','#/overview?project='+encodeURIComponent(res.project.project_id));
      location.reload();
    } catch (err) {status.textContent='项目未打开：'+err.message;}
    finally {lock(false);}
  };
  paint();
  if (trigger && !requested) {
    lock(true);
    status.textContent='正在核对发起筛选的公开归档…';
    api('/api/public-events?event_id='+encodeURIComponent(trigger)).then(data=>{
      if (!root.isConnected) return;
      const row=data.items[0];
      if (!row || row.id!==trigger || row.source!=='ClinicalTrials.gov' || !row.asset) throw Error('找不到指定的试验归档。');
      startingOrigin={event_id:row.id,trial:row.record,asset:row.asset,field:row.field,disclosed:row.source_date};
      form.elements.intervention.value=row.asset;
      $('#screen-start',root).innerHTML=screeningOriginHtml(startingOrigin);
      status.textContent='可调整药物或登记条件后执行筛选。';
    }).catch(err=>{if (root.isConnected) status.textContent=err.message;})
      .finally(()=>{if (root.isConnected) lock(false);});
  }
  if (decisionProject && decisionId) {
    lock(true);status.textContent='正在核对签决与提名时的快照…';
    api('/api/projects/'+encodeURIComponent(decisionProject)+'/decisions/'+encodeURIComponent(decisionId)+'/alternative').then(data=>{
      if (!root.isConnected) return;
      decisionHandoff=data;snapshot=data.snapshot;paint();
      const index=snapshot.items.findIndex(row=>row.id===data.nct);
      const candidate=results.querySelector(`form[data-candidate="${index}"]`);
      candidate.elements.asset.value=data.asset;
      candidate.elements.rationale.value='来源项目 '+decisionProject+' · 决定 v'+data.version+' · '+data.decision_id+
        '\n优先评估 '+data.asset+'（'+data.nct+'） · '+data.basis;
      candidate.closest('details').open=true;
      candidate.scrollIntoView({block:'start'});
      status.textContent='已打开备选资产的提名草稿。请核对本资产的权益、反对理由与验证问题后提交。';
    }).catch(error=>{if (root.isConnected) status.textContent=error.message;})
      .finally(()=>{if (root.isConnected) lock(false);});
  } else if (sharedProject && requested) {
    lock(true);status.textContent='正在读取项目候选集…';
    api(setsUrl(sharedProject)+'/'+encodeURIComponent(requested)).then(data=>{
      if (!root.isConnected) return;
      sharedOriginal=data;snapshot=data;paint();status.textContent='已打开项目共享版本。';
      const trial=hashParams().get('check');
      if (trial) {
        const panel=results.querySelector(`[data-shared-check="${CSS.escape(trial)}"]`);
        if (panel) {panel.open=true;panel.scrollIntoView({block:'start'});}
        else status.textContent='此共享快照中找不到所引用的试验。';
      }
    }).catch(error=>{if (root.isConnected) status.textContent=error.message;})
      .finally(()=>{if (root.isConnected) lock(false);});
  } else if (requested && !snapshot) status.textContent='当前浏览器找不到此候选集快照。';
}
