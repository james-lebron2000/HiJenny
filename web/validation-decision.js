'use strict';

const decisionPositions={product_profile:'目标产品特征',asset_risk:'资产风险',deal_assumptions:'交易假设',next_milestone:'下一开发里程碑'};
const priorityOutcomes={keep:'维持当前资产优先',switch:'优先评估备选资产',hold_both:'两项均暂缓',uncertain:'证据仍不足以排序'};
const decisionActions={negotiate:'继续谈判',adjust:'调整条件',develop:'进入开发',nominate:'批准候选提名',verify:'补充验证',terminate:'终止'};

const decisionContextLabels={project_name:'项目名称',asset:'药物资产',indication:'项目适应症',phase:'项目阶段',
  source_reference:'合作机会来源',nct:'提名登记号',snapshot_id:'候选快照编号',retrieved:'筛选取回时间',rationale:'提名理由',
  team_capability:'团队可投入能力',capability_reference:'能力确认凭据',resource_gap:'资源缺口',
  counterargument:'提名时的反对理由',decision_evidence:'提名时所需证据',rights_needed:'拟取得权益',
  rights_unknown:'待核权益',public_terms:'提名时公开披露的条款',public_reference:'公开披露依据',
  confirmed_terms:'提名时登记的权利方确认条款',confirmation_reference:'权利方确认凭据'};

function decisionReport(data, projectId, decision) {
  const d=decision.after;
  const result=data.results.find(event=>event.event_id===decision.entity_id);
  const plan=result && data.versions.find(event=>event.event_id===result.entity_id);
  const reviews=d.review_ids.map(id=>data.reviews.find(event=>event.event_id===id && event.entity_id===decision.entity_id));
  if (!plan || !reviews.length || reviews.some(review=>!review)) {
    throw new Error('决定引用的记录不完整，请刷新项目后再下载。');
  }
  const record=event=>[event.event_id,event.actor,event.ts].join(' · ');
  const fields=(labels,values)=>labels.map(([key,label])=>label+'：'+values[key]);
  const r=result.after;
  return [
    'HiJenny 内部资产评审记录', '项目：'+projectId,
    '负责人决定 v'+d.version+' · '+decisionActions[d.action],record(decision),
    ...(d.nominated_candidate ? ['获批候选物标识：'+d.nominated_candidate] : []),
    '签署负责人：'+d.signer,'签署凭据位置：'+d.signed_reference,'决定理由：'+d.reason,
    ...(d.asset_context ? ['', '签决登记时的项目与提名背景', ...Object.entries({...decisionContextLabels,...nominationPreferenceLabels})
      .filter(([key])=>d.asset_context[key]).map(([key,label])=>label+'：'+d.asset_context[key])] : []),
    ...(d.priority?['验证后的候选排序：'+priorityOutcomes[d.priority.outcome],'排序判断依据：'+d.priority.basis]:[]),
    '', '冻结方案 v'+plan.after.version,record(plan),
    ...(plan.after.milestone ? ['验证对应里程碑：'+milestoneGuides[plan.after.milestone][0]] : []),
    ...fields(validationFields,plan.after),
    ...clinicalAssessmentLines(plan.after.clinical_assessment),
    ...jointTermLines(plan.after.joint_development),
    ...(plan.after.cash_budget ? [`冻结现金预算：${plan.after.cash_budget.amount} ${plan.after.cash_budget.currency}`] : []),
    ...(plan.after.seller_reply ? ['引用卖方答复：'+sellerReplyCitation(plan.after.seller_reply)] : []),
    '', '验证结果',record(result),'资料截止：'+r.data_cutoff,...fields(resultFields,r),
    ...(r.source_document ? ['结果引用文件：'+validationDocumentCitation(r.source_document)] : []),
    ...comparisonReviewLines(r.clinical_comparison),
    ...actualSpendLines(r),
    '结果初判：'+validationOutcomes[r.outcome],'预定行动：'+r.planned_action,
    '', '签决时引用的复核意见',
    ...reviews.flatMap(review=>[record(review),reviewAssessments[review.after.assessment],
      ...(review.after.comparison_reply ? ['核对的临床澄清答复：'+sellerReplyCitation(review.after.comparison_reply)] : []),
      ...(review.after.reviewed_document ? ['已核对后续文件：'+validationDocumentCitation(review.after.reviewed_document)] : []),
      '核对凭据：'+review.after.reference,'复核理由：'+review.after.reasoning]),
    '', '判断变更',...Object.entries(decisionPositions).flatMap(([key,label])=>
      [label,'决定前：'+d.previous[key],'决定后：'+d.updated[key]]),''
  ].join('\n');
}

function partnerStatementRecord(event) {
  const s=event.after;
  return `<article><strong>${esc(s.recipient)}</strong><p>准许披露的措辞 · ${esc(s.wording)}</p><p>用途与限制 · ${esc(s.scope)}</p>
    <p>核对依据 · ${esc(s.source_document?.filename || s.source)} · ${esc(s.locator)}<br>书面披露许可 · ${esc(s.permission_reference)}
    <br>登记 · ${esc(event.actor)} · ${esc(fmtDate(event.ts))}</p></article>`;
}

function partnerDraftPicker(entries) {
  if (!entries.length) return '';
  const recipients=[...new Set(entries.map(e=>e.after.recipient))];
  return `<label>选择审阅稿接收方<select data-draft-recipient><option value="">请选择</option>
    ${recipients.map(r=>`<option value="${esc(r)}">${esc(r)}</option>`).join('')}</select></label><div data-draft-selection></div>`;
}

function partnerDraftText(entries,decisionId,recipient,ids) {
  const available=entries.filter(e=>e.entity_id===decisionId && e.after.recipient===recipient);
  const selected=available.filter(e=>ids.includes(e.event_id));
  if (!recipient || !selected.length || selected.length!==ids.length) throw Error('请勾选此接收方在本版签决下的措辞。');
  return ['合作沟通审阅稿','接收方：'+recipient,'',...selected.flatMap(e=>
    [e.after.wording,'用途与限制：'+e.after.scope,''])].join('\n');
}

function downloadDecisionText(content,name) {
  const url=URL.createObjectURL(new Blob([content],{type:'text/plain;charset=utf-8'}));
  const link=document.createElement('a');
  link.href=url;link.download=name;link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function partnerStatementPanel(event,data) {
  const entries=(data.partner_statements || []).filter(x=>x.entity_id===event.event_id);
  const result=data.results.find(r=>r.event_id===event.entity_id);
  return `<details data-partner-statements><summary>对外授权 · 伙伴披露措辞</summary>
    <div data-statement-list>${entries.map(partnerStatementRecord).join('')}</div>
    <div data-partner-draft="${esc(event.event_id)}">${partnerDraftPicker(entries)}</div>
    ${data.can_edit && result?`<form data-partner-statement="${esc(event.event_id)}"><p>核对本版结果 · ${esc(result.after.observations)}<br>
    原始依据 · ${esc(result.after.source_document?.filename || result.after.source)}</p>
    ${[['recipient','获准接收的合作方'],['wording','获准披露的准确措辞'],['scope','允许的用途、期限和限制'],['locator','支持该措辞的原文位置'],['permission_reference','披露许可文件、版本及位置']].map(([k,v])=>`<label>${v}<textarea name="${k}" required maxlength="3000"></textarea></label>`).join('')}
    <label>登记人<input name="actor" required maxlength="120" value="${esc(data.gateway_user || '')}" ${data.gateway_user?'readonly':''}></label>
    <button type="submit">保存披露措辞至项目</button><p role="status"></p></form>`:''}</details>`;
}

function validationDecisionHtml(data) {
  const reviewed=data.results.filter(r=>data.reviews.some(v=>v.entity_id===r.event_id));
  const latest=data.decisions[0]?.after;
  const history=data.decisions.map(e=>{
    const d=e.after;
    return `<details data-signed-decision="${esc(e.event_id)}"><summary>决定 v${d.version} · ${decisionActions[d.action]} · ${esc(d.signer)}</summary>
      <p>签署凭据 · ${esc(d.signed_reference)}<br>登记 · ${esc(e.actor)} · ${esc(fmtDate(e.ts))}<br>决定理由 · ${esc(d.reason)}</p>
      ${d.priority?`<p>验证后的候选排序 · ${esc(priorityOutcomes[d.priority.outcome])}<br>排序判断依据 · ${esc(d.priority.basis)}</p>`:''}
      ${d===latest && d.priority?.outcome==='switch'?`<a href="#/discovery?${esc(new URLSearchParams({decisionProject:data.projectId,decision:e.event_id}).toString())}">按此决定打开备选资产尽调草稿</a>`:''}
      ${d.nominated_candidate?`<p>获批候选物标识 · ${esc(d.nominated_candidate)}</p>`:''}
      <p>结果编号 · ${esc(e.entity_id)}</p>
      ${data.reviews.filter(r=>d.review_ids.includes(r.event_id)).map(review=>resultReviewLine(review,data)).join('')}
      <dl>${Object.entries(decisionPositions).map(([key,label])=>`<dt>${label}</dt><dd>决定前 · ${esc(d.previous[key])}<br>决定后 · ${esc(d.updated[key])}</dd>`).join('')}</dl><button type="button" class="btn" data-decision-report="${esc(e.event_id)}">下载本版内部评审记录</button><p role="status"></p>${partnerStatementPanel(e,data)}</details>`;
  }).join('');
  const form=data.can_edit && reviewed.length ? `<form data-decision-editor>
    <p>按负责人已签署的原件登记决定。请核对所选回执的全部复核意见。</p>
    <label>结果回执<select required name="result_id"><option value="">请选择</option>${reviewed.map(e=>`<option value="${esc(e.event_id)}">方案 v${e.after.plan_version} · ${esc(e.after.data_cutoff)} · ${esc(e.actor)} · ${esc(e.event_id)}</option>`).join('')}</select></label>
    <div data-decision-reviews></div>
    ${data.alternative?`<fieldset><legend>核对提名时的排序条件</legend><p>备选资产 · ${esc(data.alternative.alternative_asset)}（${esc(data.alternative.alternative_trial)}）<br>改变优先级的条件 · ${esc(data.alternative.reversal_condition)}</p>
      <label>已签文件中的候选排序<select name="priority_outcome"><option value="">原件未记录排序</option>
      ${Object.entries(priorityOutcomes).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label>
      <label>与预设条件对应的结果、凭据及理由<textarea name="priority_basis" maxlength="3000"></textarea></label></fieldset>`:''}
    <label>负责人决定<select required name="action"><option value="">请选择</option>${Object.entries(decisionActions).map(([k,v])=>`<option value="${k}" ${k==='nominate'?'disabled hidden':''}>${v}</option>`).join('')}</select></label><div data-candidate-id></div>
    ${[['reason','决定理由及对复核意见的处理'],['signer','签署负责人'],['signed_reference','已签文件位置及版本'],['actor','登记人']].map(([k,v])=>`<label>${v}<input required name="${k}" maxlength="${k==='actor'?120:3000}" value="${esc(k==='actor'?data.gateway_user || '':'')}" ${k==='actor' && data.gateway_user?'readonly':''}></label>`).join('')}
    ${Object.entries(decisionPositions).map(([k,v])=>`<label>${v} · 决定前<textarea required maxlength="3000" name="before_${k}" ${latest?'readonly':''}>${esc(latest?.updated[k] || '')}</textarea></label>
    <label>${v} · 决定后<textarea required maxlength="3000" name="after_${k}">${esc(latest?.updated[k] || '')}</textarea></label>`).join('')}
    <button class="btn" type="submit">登记已签决定</button><p role="status"></p></form>` : '';
  return `<details data-decisions><summary>负责人决定与开发计划（${data.decisions.length}）</summary>${history}${form || (!reviewed.length?'<p>登记结果并完成独立复核后可记录决定。</p>':'')}</details>`;
}

function bindDecisionEditor(host,data,projectId,onChange) {
  for (const box of host.querySelectorAll('[data-partner-draft]')) {
    const decisionId=box.dataset.partnerDraft;
    box.onchange=e=>{
      if (!e.target.matches('[data-draft-recipient]')) return;
      const recipient=e.target.value,selection=box.querySelector('[data-draft-selection]');
      const entries=data.partner_statements.filter(s=>s.entity_id===decisionId && s.after.recipient===recipient);
      selection.innerHTML=entries.map(s=>`<label><input type="checkbox" value="${esc(s.event_id)}"> ${esc(s.after.wording)}<br>${esc(s.after.scope)}</label>`).join('')+
        (entries.length?'<button type="button" data-download-partner>下载所选措辞审阅稿</button><p role="status"></p>':'');
    };
    box.onclick=e=>{
      if (!e.target.closest('[data-download-partner]')) return;
      const recipient=box.querySelector('[data-draft-recipient]').value;
      const ids=[...box.querySelectorAll('input:checked')].map(el=>el.value);
      try {
        const text=partnerDraftText(data.partner_statements,decisionId,recipient,ids);
        downloadDecisionText(text,'HiJenny-合作沟通审阅稿.txt');
        box.querySelector('[role=status]').textContent='审阅稿已生成。';
      } catch(error) {box.querySelector('[role=status]').textContent=error.message;}
    };
  }
  for (const entry of host.querySelectorAll('[data-partner-statement]')) {
    let submission=crypto.randomUUID();
    entry.onsubmit=async event=>{
      event.preventDefault();
      const submit=entry.querySelector('button');submit.disabled=true;
      try {
        const saved=await api('/api/projects/'+encodeURIComponent(projectId)+'/decisions/'+encodeURIComponent(entry.dataset.partnerStatement)+'/partner-statements',
          jsonOptions('POST',{...Object.fromEntries(new FormData(entry)),submission_id:submission}));
        data.partner_statements ||= [];
        if (!data.partner_statements.some(x=>x.event_id===saved.event_id)) {
          data.partner_statements.unshift(saved);
          entry.parentElement.querySelector('[data-statement-list]').insertAdjacentHTML('afterbegin',partnerStatementRecord(saved));
          entry.parentElement.querySelector('[data-partner-draft]').innerHTML=partnerDraftPicker(data.partner_statements.filter(x=>x.entity_id===saved.entity_id));
        }
        entry.reset();submission=crypto.randomUUID();
        entry.querySelector('[role=status]').textContent='已存入项目，供内部核对。';
      } catch(error) {entry.querySelector('[role=status]').textContent=error.message;}
      finally {submit.disabled=false;}
    };
  }
  for (const button of host.querySelectorAll('[data-decision-report]')) {
    button.onclick=()=>{
      try {
        const event=data.decisions.find(item=>item.event_id===button.dataset.decisionReport);
        const report=decisionReport(data,projectId,event);
        downloadDecisionText(report,'HiJenny-内部评审-v'+event.after.version+'-'+event.event_id+'.txt');
      } catch (error) {
        button.nextElementSibling.textContent=error.message;
      }
    };
  }
  const form=host.querySelector('[data-decision-editor]');
  if (!form) return;
  const selectedReviews=()=>data.reviews.filter(r=>r.entity_id===form.elements.result_id.value);
  form.elements.action.onchange=()=>{
    const holder=form.querySelector('[data-candidate-id]');
    if (form.elements.action.value!=='nominate') holder.replaceChildren();
    else if (!holder.firstElementChild) holder.innerHTML='<label>已签文件中的候选物标识<input required maxlength="3000" name="nominated_candidate"></label>';
  };
  form.elements.result_id.onchange=()=>{
    const result=data.results.find(r=>r.event_id===form.elements.result_id.value);
    const canNominate=result && data.versions.some(p=>p.event_id===result.entity_id && p.after.milestone==='preclinical');
    const option=form.elements.action.querySelector('[value=nominate]');
    option.disabled=option.hidden=!canNominate;
    if (!canNominate && form.elements.action.value==='nominate') form.elements.action.value='';
    form.elements.action.onchange();
    form.querySelector('[data-decision-reviews]').innerHTML=result ?
      `<p>观察结果 · ${esc(result.after.observations)}<br>原始凭据 · ${esc(result.after.source)}<br>初判 · ${validationOutcomes[result.after.outcome]}</p>${comparisonReviewLines(result.after.clinical_comparison).map(line=>`<p>${esc(line)}</p>`).join('')}`+selectedReviews().map(review=>resultReviewLine(review,data)).join('') : '';
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    const {result_id,reason,signer,signed_reference,actor,action}=Object.fromEntries(new FormData(form));
    const outcome=form.elements.priority_outcome?.value,basis=form.elements.priority_basis?.value.trim();
    if (Boolean(outcome)!==Boolean(basis)) {
      form.querySelector('[role=status]').textContent='请同时填写已签排序结论及其判断依据。';return;
    }
    const position=prefix=>Object.fromEntries(Object.keys(decisionPositions).map(k=>[k,form.elements[prefix+k].value]));
    const button=form.querySelector('button');button.disabled=true;
    try {
      const receipt=await api('/api/projects/'+encodeURIComponent(projectId)+'/validation-results/'+encodeURIComponent(result_id)+'/decisions',
        jsonOptions('POST',{reason,signer,signed_reference,actor,action,expected_version:data.decisions[0]?.after.version || 0,
          ...(action==='nominate'?{nominated_candidate:form.elements.nominated_candidate.value}:{}),
          ...(outcome?{priority:{outcome,basis}}:{}),review_ids:selectedReviews().map(r=>r.event_id),previous:position('before_'),updated:position('after_')}));
      data.decisions.unshift(receipt);
      const box=form.closest('details');box.outerHTML=validationDecisionHtml(data);
      host.querySelector('[data-decision-editor]').closest('details').open=true;
      onChange();
      bindDecisionEditor(host,data,projectId,onChange);
    } catch (error) {form.querySelector('[role=status]').textContent=error.message;button.disabled=false;}
  };
}
