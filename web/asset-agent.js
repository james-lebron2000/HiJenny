'use strict';

function assetAgentPanel() {
  return `<section class="agent-room">
    <form id="asset-agent" class="agent-composer">
      <fieldset class="agent-modes"><legend>调查目标</legend>
        <label><input type="radio" name="mode" value="asset" checked>评估一个资产</label>
        <label><input type="radio" name="mode" value="buyer">寻找引进机会</label></fieldset>
      <label for="agent-prompt" data-prompt-label>你想评估哪个药物？</label>
      <textarea id="agent-prompt" name="asset" required rows="2" maxlength="200" placeholder="输入公开药名，例如 NX-13"></textarea>
      <div class="agent-actions"><button class="btn primary" type="submit">开始调查</button>
      <button type="button" class="btn" data-agent-example>用 NX-13 试一次</button></div>
    </form>
    <aside class="agent-history"><h2>本标签页的调查</h2><div data-agent-history></div></aside>
    <section class="agent-session" hidden><h2 data-agent-title></h2>
    <ol data-agent-steps aria-label="执行进度"></ol><div data-agent-brief aria-live="polite"></div></section></section>`;
}

function primaryAnalysisSummary(measure) {
  const groups=new Map((measure.groups || []).map(g=>[g.id,g.title]));
  return (measure.analyses || []).filter(a=>a.paramValue!=null || a.pValue!=null).map(a=>{
    const arms=(a.groupIds || []).map(id=>groups.get(id) || id).join(' / ');
    const parts=[arms,a.paramType,a.paramValue,a.ciLowerLimit!=null && a.ciUpperLimit!=null
      ? `${a.ciPctValue || ''}% CI [${a.ciLowerLimit}, ${a.ciUpperLimit}]`.replace(/^% /,'') : '',a.pValue!=null?'P = '+a.pValue:''];
    return parts.filter(x=>x!=null && x!=='').join(' · ');
  });
}

async function buildAssetBrief(asset,read,progress=()=>{}) {
  async function observe(key,request) {
    progress(key,'查询中');
    try {
      const response=await request;
      progress(key,'已取回 '+response.items.length+' 条');
      return response;
    } catch (error) {progress(key,'来源读取失败');throw error;}
  }
  const params=new URLSearchParams({asset,source:'SEC',kind:'reviewed',exact_asset:'true',limit:'12'});
  const [screen,disclosures]=await Promise.allSettled([
    observe('screen',read('/api/discovery/screen',jsonOptions('POST',{criteria:{intervention:asset}}))),
    observe('rights',read('/api/public-events?'+params))
  ]);
  const rows=screen.value?.items || [];
  const priority=screeningQueue(rows).slice(0,2);
  progress('evidence',priority.length?'核查中':'无候选可核查');
  const trials=await Promise.all(priority.map(async ({row})=>{
    const evidence=await checkTrialEvidence(row.id,read);
    const primary=(evidence.receipts.get('results')?.value?.outcomes || []).filter(m=>m.type==='PRIMARY');
    const draft=candidateEvidenceReview(row,Object.fromEntries(evidence.receipts));
    return {row,evidence,primary,draft};
  }));
  if (trials.length) progress('evidence',trials.some(t=>t.evidence.failed.length)?'部分来源待复核':'已核查 '+trials.length+' 项试验');
  return {asset,screen:screen.value,disclosures:disclosures.value,trials};
}

function agentBriefHtml(brief) {
  const {asset,screen,disclosures,trials}=brief;
  const disclosureItems=disclosures?.items || [];
  const clinical=trials.map(({row,evidence,primary,draft})=>{
    const endpoints=primary.slice(0,3).map(m=>{
      const estimates=primaryAnalysisSummary(m);
      return `<li>${esc(m.title)} · ${esc(m.timeFrame || '观察窗待核')}
        <ul>${estimates.length?estimates.slice(0,4).map(v=>`<li>${esc(v)}</li>`).join(''):'<li>未提取到可引用的组间估计。</li>'}</ul></li>`;
    }).join('');
    return `<article><h4><a href="${esc(sourceLink(row))}" target="_blank" rel="noopener">${esc(row.id)}</a> · ${esc(row.title)}</h4>
      <p>${esc((row.conditions || []).join(' / '))} · ${esc((row.phases || []).join(' / '))} · ${esc(row.status)} · 申办方 ${esc(row.sponsor || '未披露')}</p>
      <p>反对理由 · ${esc(draft.counterargument)}</p>${endpoints?`<ul>${endpoints}</ul>`:''}
      <p>下一项核查 · ${esc(draft.decision_evidence)}</p>
      <p>${esc(evidence.lines.find(l=>l.startsWith('PubMed')) || '')}
      ${evidence.failed.length?' · 读取失败：'+esc(evidence.failed.join(' / ')):''}</p>
      ${evidence.papers.slice(0,3).map(p=>`<p><a target="_blank" rel="noopener" href="${esc(sourceLink(p))}">${esc(p.title)}</a></p>`).join('')}<button type="button" data-agent-adopt="${esc(row.id)}">用这份初评建立提名草稿</button></article>`;
  }).join('');
  return `<h3>${esc(asset)} · 公开证据初评</h3>
    <p>${screen?`本页取回 ${esc(screen.items.length)} 项登记，优先核查其中 ${trials.length} 项。先查研究中断，再查已公布结果。请核对资产在各试验中的组别。`:'试验登记读取失败，可重新运行。'}</p>
    <div data-agent-model aria-live="polite"></div>
    ${clinical || (screen?'<p>本次药名检索未命中试验，可用公开别名重试。</p>':'')}
    <h4>已披露的权益线索</h4>
    ${disclosureItems.map(d=>`<p>${esc(d.region || '地区待核')} · ${esc(d.field)} · ${esc(d.value)}
      <a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.source_date)} · SEC 原件</a></p>`).join('') ||
      (disclosures?'<p>精确资产标签未命中已归档的 SEC 条款。现行权属待查。</p>':'<p>权益归档读取失败，当前权属待查。</p>')}
    <p>交易判断 · ${disclosureItems.length?'先核对披露所涉地区、后续协议和现行签约权限，再讨论报价。':'进入报价前，先取得拟授权地区的权利链和签约方书面说明。'}</p>`;
}

function openAgentNomination(brief,trial) {
  const {row,evidence,primary,draft}=trial;
  const {screen}=brief;
  const id=crypto.randomUUID();
  const fields={...draft,rights_unknown:'需取得现行协议、历次修订及书面确认，核对拟交易地区的实际授权主体。'};
  const drugs=(row.drug_interventions || []).filter(d=>d.arms.some(a=>a.type==='EXPERIMENTAL'));
  const normalized=brief.asset.toLowerCase();
  const matches=drugs.filter(d=>[d.name,...(d.aliases || [])].some(name=>{
    const value=name.trim().toLowerCase();
    return value===normalized || (value.startsWith(normalized) && /^\s+\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|g|ml)\b/i.test(value.slice(normalized.length)));
  }));
  if (matches.length) fields.asset=brief.asset;
  if (trial.modelQuestion) fields.decision_evidence+='\n模型建议核查：'+trial.modelQuestion.question+' · 登记原文：'+trial.modelQuestion.quote;
  const citations=[sourceLink(row)];
  for (const m of primary) {
    for (const est of primaryAnalysisSummary(m)) {
      const line=m.title+' · '+m.timeFrame+' · '+est;
      if ([draft.rationale,...citations,line].join('\n').length<2900) citations.push(line);
    }
  }
  if (primary.length) citations.push(sourceLink({id:row.id,postedResult:true}));
  fields.rationale=[draft.rationale,...citations].join('\n');
  if (fields.asset?.toLowerCase()===brief.asset.toLowerCase()) {
    let terms=[],sources=[];
    for (const d of brief.disclosures?.items || []) {
      const claim=[d.asset,d.region,d.field,d.value].join(' · '), cite=[d.source_date,d.record,d.url].join(' · ');
      if ([...terms,claim].join('\n').length>3000 || [...sources,cite].join('\n').length>1000) break;
      terms.push(claim);sources.push(cite);
    }
    if (terms.length) {fields.public_terms=terms.join('\n');fields.public_reference=sources.join('\n');}
  }
  const snapshot={id,criteria:{intervention:brief.asset},created:screen.retrieved || evidence.checked,
    items:screen.items,total:screen.total,cursor:screen.cursor,pages:1,registry_intervention:screen.registry_intervention,
    agent_draft:{trial:row.id,fields}};
  localStorage.setItem('hijenny.opportunity.'+id,JSON.stringify(snapshot));
  location.hash='#/discovery?snapshot='+encodeURIComponent(id)+'&draft='+encodeURIComponent(row.id);
}

async function enrichAgentBrief(brief,output) {
  if (brief.trials.length!==2) return;
  const panel=output.querySelector('[data-agent-model]');
  panel.textContent='正在用公开原文生成重点尽调问题…';
  try {
    const candidates=brief.trials.map(({row,evidence,primary})=>{
      const excerpts=[...primary.flatMap(m=>[m.title,...primaryAnalysisSummary(m).map(s=>m.title+' · '+s)]),
        row.title,row.why_stopped,...(row.conditions || []),...(row.interventions || []),
        ...evidence.papers.slice(0,3).map(p=>p.title)];
      return {nct:row.id,excerpts:[...new Set(excerpts.filter(Boolean).map(t=>t.slice(0,1000)))].slice(0,16)};
    });
    const answer=await api('/api/discovery/comparison-questions',jsonOptions('POST',{candidates}));

    for (const trial of brief.trials) trial.modelQuestion=answer.questions.find(q=>q.nct===trial.row.id);
    panel.innerHTML=agentQuestionsHtml(answer.questions);
    return true;
  } catch {panel.textContent='模型暂未返回问题，可继续审核原文。';return false;}
}

function agentQuestionsHtml(questions) {
  return '<h4>模型建议优先追问</h4>'+questions.map(q=>
      `<p><strong>${esc(q.nct)}</strong> · ${esc(q.question)}<br>所引摘录 · ${esc(q.quote)}</p>`).join('');
}

function bindAssetAgent(form) {
  const room=form.closest('.agent-room'),session=room.querySelector('.agent-session');
  const output=session.querySelector('[data-agent-brief]'),history=room.querySelector('[data-agent-history]');
  const labels={screen:'查试验登记',rights:'查权益披露',evidence:'复核终点与论文',model:'提炼尽调问题'};
  const storageKey='hijenny.asset-investigations.v1';
  let runs=[];
  function readRuns() {
    try {const saved=JSON.parse(sessionStorage.getItem(storageKey) || '[]');return Array.isArray(saved)?saved:[];}
    catch {return [];}
  }
  runs=readRuns();
  function save() {
    try {sessionStorage.setItem(storageKey,JSON.stringify(runs));}
    catch {history.insertAdjacentText('beforeend',' 本次记录仅保留在当前页面。');}
  }
  function list() {
    history.innerHTML=runs.map((r,i)=>`<button type="button" data-run="${i}">${esc(r.asset)}<small>${esc(fmtDate(r.at))}</small></button>`).join('') || '<p>尚无已完成的调查</p>';
  }
  function show(run) {
    session.hidden=false;
    session.querySelector('[data-agent-title]').textContent=run.asset+' · 调查记录';
    session.querySelector('[data-agent-steps]').innerHTML=Object.entries(labels).map(([key,label])=>
      `<li><span>${label}</span><strong>${esc(run.steps[key] || '待执行')}</strong></li>`).join('');
  }
  function displayBrief(brief) {
    output.innerHTML=agentBriefHtml(brief);
    output.insertAdjacentHTML('afterbegin',`<section class="agent-followups"><h3>继续追问</h3>
      <div class="agent-actions"><button class="btn" data-focus="risk">什么证据可能推翻判断？</button>
      <button class="btn" data-focus="rights">报价前还要确认什么权益？</button></div>
      <div data-answer aria-live="polite"></div></section>`);
    const reply=output.querySelector('[data-answer]');
    for (const button of output.querySelectorAll('[data-focus]')) button.onclick=()=>{
      const rights=brief.disclosures?.items || [];
      const findings=button.dataset.focus==='risk'?brief.trials.map(t=>
        `<li>${esc(t.draft.counterargument)}<br>复核重点 · ${esc(t.draft.decision_evidence)} <a href="${esc(sourceLink(t.row))}" target="_blank" rel="noopener">试验登记</a></li>`):
        rights.map(d=>`<li>${esc(d.region)} · ${esc(d.value)} <a href="${esc(d.url)}" target="_blank" rel="noopener">披露原件</a></li>`);
      reply.innerHTML=`<h4>${esc(button.textContent)}</h4>`+(findings.length?`<ul>${findings.join('')}</ul>`:'<p>本次调查缺少可引用的对应记录。</p>')+
        (button.dataset.focus==='rights'?'<p>请核实现行权利人、授权地区及再许可所需的同意文件。</p>':'');
    };
    const questions=brief.trials.map(t=>t.modelQuestion).filter(Boolean);
    if (questions.length) output.querySelector('[data-agent-model]').innerHTML=agentQuestionsHtml(questions);
    for (const button of output.querySelectorAll('[data-agent-adopt]')) button.onclick=()=>{
      try {openAgentNomination(brief,brief.trials.find(t=>t.row.id===button.dataset.agentAdopt));}
      catch (error) {output.insertAdjacentText('beforeend','草稿保存失败：'+error.message);}
    };
  }
  list();
  history.onclick=e=>{
    const button=e.target.closest('[data-run]');
    if (!button || form.elements.asset.disabled) return;
    const run=runs[Number(button.dataset.run)];
    show(run);displayBrief(run.brief);
  };
  const prompt=form.elements.asset;
  form.onchange=()=>{
    const buyer=form.elements.mode.value==='buyer';
    prompt.maxLength=buyer?2000:200;
    prompt.placeholder=buyer?'描述适应症、目标人群或想取得的权益':'输入公开药名，例如 NX-13';
    form.querySelector('[data-prompt-label]').textContent=buyer?'你希望寻找怎样的引进机会？':'你想评估哪个药物？';
  };
  form.querySelector('[data-agent-example]').onclick=()=>{
    form.elements.mode.value='asset';form.onchange();prompt.value='NX-13';form.requestSubmit();
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    const asset=prompt.value.trim();
    if (!asset) return;
    if (form.elements.mode.value==='buyer') {
      state.buyerIntentDraft=asset;location.hash='#/discovery?start=buyer';return;
    }
    if (asset.length>200) {prompt.setCustomValidity('公开药名最多 200 字');prompt.reportValidity();prompt.setCustomValidity('');return;}
    const run={asset,at:new Date().toISOString(),steps:{}};
    const controls=[...form.elements,...history.querySelectorAll('button')];
    controls.forEach(el=>el.disabled=true);
    output.replaceChildren();show(run);
    const progress=(key,value)=>{run.steps[key]=value;show(run);};
    try {
      run.brief=await buildAssetBrief(asset,api,progress);
      displayBrief(run.brief);
      if (run.brief.trials.length===2) {
        progress('model','正在生成');
        progress('model',await enrichAgentBrief(run.brief,output)?'已生成':'模型未返回');
      } else progress('model','不足两项候选');
      for (const trial of run.brief.trials) {
        const {lines,failed,papers,checked}=trial.evidence;
        trial.evidence={lines,failed,papers:papers.slice(0,3),checked};
        trial.primary=trial.primary.map(({title,timeFrame,analyses,groups})=>({title,timeFrame,analyses,groups}));
      }
      const merged=new Map([...runs,...readRuns(),run].map(item=>[item.at,item]));
      runs=[...merged.values()].sort((a,b)=>b.at.localeCompare(a.at)).slice(0,6);
      list();save();
    } catch (error) {output.textContent='评估未完成：'+error.message;}
    finally {controls.forEach(el=>el.disabled=false);}
  };
}
