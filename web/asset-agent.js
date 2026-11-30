'use strict';

function assetAgentPanel() {
  return `<section class="card"><h2>让 Agent 先评估一个药物资产</h2>
    <form id="asset-agent"><label>药物名称<input name="asset" required maxlength="200" placeholder="例如 NX-13"></label>
    <button class="btn primary">自动检索并起草评估</button>
    <button type="button" data-agent-example>用 NX-13 试一次</button></form>
    <div data-agent-brief aria-live="polite"></div></section>`;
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

async function buildAssetBrief(asset,read) {
  const params=new URLSearchParams({asset,source:'SEC',kind:'reviewed',exact_asset:'true',limit:'12'});
  const [screen,disclosures]=await Promise.allSettled([
    read('/api/discovery/screen',jsonOptions('POST',{criteria:{intervention:asset}})),
    read('/api/public-events?'+params)
  ]);
  const rows=screen.value?.items || [];
  const priority=screeningQueue(rows).slice(0,2);
  const trials=await Promise.all(priority.map(async ({row})=>{
    const evidence=await checkTrialEvidence(row.id,read);
    const primary=(evidence.receipts.get('results')?.value?.outcomes || []).filter(m=>m.type==='PRIMARY');
    const draft=candidateEvidenceReview(row,Object.fromEntries(evidence.receipts));
    return {row,evidence,primary,draft};
  }));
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
    if (!panel.isConnected) return;
    for (const trial of brief.trials) trial.modelQuestion=answer.questions.find(q=>q.nct===trial.row.id);
    panel.innerHTML='<h4>模型建议优先追问</h4>'+answer.questions.map(q=>
      `<p><strong>${esc(q.nct)}</strong> · ${esc(q.question)}<br>所引摘录 · ${esc(q.quote)}</p>`).join('');
  } catch {if (panel.isConnected) panel.textContent='本次模型提问未取得结果。下方仍可核对已取回的公开资料。';}
}

function bindAssetAgent(form) {
  const output=form.parentElement.querySelector('[data-agent-brief]');
  form.querySelector('[data-agent-example]').onclick=()=>{form.elements.asset.value='NX-13';form.requestSubmit();};
  form.onsubmit=async event=>{
    event.preventDefault();
    const asset=form.elements.asset.value.trim();
    if (!asset) return;
    const controls=Array.from(form.elements);
    controls.forEach(el=>el.disabled=true);
    output.textContent='正在核查试验登记、主要终点、关联论文和权益披露…';
    try {
      const brief=await buildAssetBrief(asset,api);
      if (output.isConnected) {
        output.innerHTML=agentBriefHtml(brief);
        void enrichAgentBrief(brief,output);
        for (const button of output.querySelectorAll('[data-agent-adopt]')) button.onclick=()=>{
          try {openAgentNomination(brief,brief.trials.find(t=>t.row.id===button.dataset.agentAdopt));}
          catch (error) {output.insertAdjacentText('beforeend','草稿保存失败：'+error.message);}
        };
      }
    } catch (error) {output.textContent='评估未完成：'+error.message;}
    finally {controls.forEach(el=>el.disabled=false);}
  };
}
