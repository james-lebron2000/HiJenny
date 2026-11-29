'use strict';

const validationFields=[
  ['question','会改变开发或交易决定的问题'],['materials','所需资料及授权状态'],
  ['owner','验证负责人'],['criteria','判定标准、分析范围及缺失数据处理'],
  ['cost','预计费用、币种及预算状态'],['deadline','执行期限与起算条件'],
  ['favorable','有利结果触发的行动'],['unfavorable','不利结果触发的行动'],
  ['inconclusive','无法判定时的行动']
];

const validationOutcomes={favorable:'有利',unfavorable:'不利',inconclusive:'无法判定'};
const resultFields=[['observations','观察结果、分析分母与判定依据'],['source','原始数据或报告的位置及版本'],
  ['permission_basis','本项目获准使用资料的依据'],['deviations','方案偏差与缺失情况']];

const reviewAssessments={agree:'同意初判',disagree:'对初判有异议',insufficient:'依据不足'};
function sellerReplyCitation(reply) {
  const r=reply.after;
  return [reply.entity_id,'答复 v'+r.revision,reply.event_id,reply.ts,reply.actor,
    r.document_id,r.filename,r.locator,r.note].join(' · ');
}

function validationDocumentCitation(doc) {
  return `${doc.filename} · v${doc.version} · ${doc.document_id} · SHA-256 ${doc.sha256}`;
}

function resultReviewLine(review,data) {
  const cited=review.after.comparison_reply;
  const later=cited && (data?.seller_replies || []).reduce((latest,reply)=>
    reply.entity_id===cited.entity_id && reply.after.revision>latest.after.revision?reply:latest,cited);
  const route=later && '#/followup?'+new URLSearchParams({project:data.projectId,question:later.entity_id});
  const update=later && later.event_id!==cited.event_id ?
    `<p data-clarification-update><strong>本次复核引用的答复已有新版</strong><br>最新答复 · ${esc(sellerReplyCitation(later))}<br>
    <a href="${esc(route)}">对照该临床问题的历次答复</a></p>`:'';

  return `<p data-review-id="${esc(review.event_id)}"><strong>${reviewAssessments[review.after.assessment]}</strong> · ${esc(review.actor)} · ${esc(fmtDate(review.ts))}<br>
    ${review.after.comparison_reply?`核对的临床澄清答复 · ${esc(sellerReplyCitation(review.after.comparison_reply))}<br>`:''}${review.after.reviewed_document?`已核对后续文件 · ${esc(validationDocumentCitation(review.after.reviewed_document))}<br>`:''}核对凭据 · ${esc(review.after.reference)}<br>复核理由 · ${esc(review.after.reasoning)}</p>${update}`;
}

function sourceRevisions(result, documents=[]) {
  const sourceId=result.after.source_document?.document_id;
  if (!sourceId) return [];
  const successors=new Map(documents.filter(doc=>doc.supersedes).map(doc=>[doc.supersedes,doc]));
  const seen=new Set([sourceId]), revisions=[];
  let doc=successors.get(sourceId);
  while (doc && !seen.has(doc.document_id)) {
    revisions.push(doc);
    seen.add(doc.document_id);
    doc=successors.get(doc.document_id);
  }
  return revisions;
}

function sourceVersionLinks(result, documents=[]) {
  const original=documents.find(doc=>doc.document_id===result.after.source_document?.document_id);
  if (!original) return '';
  const revisions=sourceRevisions(result,documents);
  const link=(doc,label)=>doc.file_url ? `<a href="${esc(doc.file_url)}" target="_blank" rel="noopener">${esc(label)}</a>` : esc(label);
  return `<dt>打开文件比对</dt><dd>${link(original,'回执引用原件')} ${revisions.map(doc=>link(doc,`后续文件：${doc.filename} · v${doc.version}`)).join(' · ')}</dd>`;
}

function validationResultHtml(event,data) {
  const reviews=data.reviews.filter(review=>review.entity_id===event.event_id);
  const editor=data.can_edit && (!data.gateway_user || data.gateway_user.toLowerCase()!==event.actor.toLowerCase());
  const revisions=sourceRevisions(event,data.documents);
  const replies=(data.seller_replies || []).filter(reply=>reply.entity_id===data.comparison_questions?.[event.event_id]);
  const form=editor ? `<details><summary>登记独立复核意见</summary><form data-review-result="${esc(event.event_id)}">
    <label>复核结论<select name="assessment" required><option value="">请选择</option>${Object.entries(reviewAssessments).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></label>
    ${replies.length?`<label>本次复核引用的卖方澄清答复<select name="comparison_reply_id"><option value="">未引用</option>${replies.map(reply=>`<option value="${esc(reply.event_id)}">${esc(sellerReplyCitation(reply))}</option>`).join('')}</select></label>`:''}
    ${revisions.length?`<label>本次已核对的后续文件<select name="revision_id"><option value="">未引用后续文件</option>${revisions.map(doc=>`<option value="${esc(doc.document_id)}">${esc(doc.filename)} · v${esc(doc.version)}</option>`).join('')}</select></label>`:''}
    <label>核对的原始凭据及版本<textarea required name="reference" maxlength="3000"></textarea></label>
    <label>对照冻结标准的判断与理由<textarea required name="reasoning" maxlength="3000"></textarea></label>
    <label>复核人<input required name="actor" maxlength="120" value="${esc(data.gateway_user || '')}" ${data.gateway_user?'readonly':''}></label>
    <button class="btn" type="submit">保存复核意见</button><p role="status"></p></form></details>` : '';
  const r=event.after;
  return `<article data-result-record="${esc(event.event_id)}"><h4>结果回执 · ${validationOutcomes[r.outcome]} · <span data-review-state>${reviews.length?'已有复核意见':'待独立复核'}</span></h4>
    <p>登记人 ${esc(event.actor)} · ${esc(fmtDate(event.ts))} · 资料截止 ${esc(r.data_cutoff)}</p>
    <dl>${resultFields.map(([key,label])=>`<dt>${label}</dt><dd>${esc(r[key])}</dd>`).join('')}
    ${r.source_document?`<dt>结果引用文件</dt><dd>${esc(validationDocumentCitation(r.source_document))}</dd>`:''}
    ${comparisonReviewLines(r.clinical_comparison).map(line=>`<dd>${esc(line)}</dd>`).join('')}
    ${actualSpendLines(r).map(line=>`<dd>${esc(line)}</dd>`).join('')}
    ${sourceVersionLinks(event,data.documents)}
    <dt>冻结方案预定的行动</dt><dd>${esc(r.planned_action)}</dd></dl><div data-review-list>${reviews.map(review=>resultReviewLine(review,data)).join('')}</div>${data.can_edit && ['different','uncertain'].includes(r.clinical_comparison?.alignment)?
      `<button type="button" class="btn" data-comparison-question="${esc(event.event_id)}">根据本次差异准备卖方问题</button><p role="status"></p>`:''}${form}</article>`;
}

function cashEditor(label, value={}, actual=false) {
  const currencies=['CNY','USD','EUR'];
  return `<fieldset><legend>${label}（选填，仅计本项验证的直接现金支出）</legend>
    <label>金额（基本货币单位）<input type="number" min="0" step="0.01" name="cash_amount" value="${esc(value.amount ?? '')}"></label>
    <label>币种<select name="cash_currency">${currencies.map(c=>`<option ${c===value.currency?'selected':''}>${c}</option>`).join('')}</select></label>
    ${actual?'<label>费用凭据位置及版本<input name="cash_reference" maxlength="3000"></label>':''}</fieldset>`;
}

function cashPayload(form, key) {
  const {cash_amount,cash_currency,cash_reference,...fields}=Object.fromEntries(new FormData(form));
  if (cash_amount || cash_reference) {
    fields[key]={amount:cash_amount,currency:cash_currency};
    if (key==='actual_spend') fields[key].reference=cash_reference;
  }
  return fields;
}

const clinicalAssessmentLabels={population:'目标人群与分析集',treatment:'待评估治疗及剂量',comparator:'对照或参照依据',
  endpoint:'主要终点、效应量与单位',timepoint:'观察时点或时间窗',decision_rule:'预定门槛、方向及不确定性处理',reference:'方案或统计分析计划的位置与版本'};

function clinicalAssessmentEditor(assessment) {
  return `<label><input type="checkbox" data-clinical-toggle ${assessment?'checked':''}> 指定本次临床验证的主要比较</label>
    <fieldset data-clinical-fields ${assessment?'':'hidden disabled'}><legend>结果揭晓前锁定的临床问题</legend>
    ${Object.entries(clinicalAssessmentLabels).map(([key,label])=>
      `<label>${label}<input required maxlength="3000" name="clinical_${key}" value="${esc(assessment?.[key] || '')}"></label>`).join('')}</fieldset>`;
}

function clinicalAssessmentLines(assessment) {
  return assessment?Object.entries(clinicalAssessmentLabels).map(([key,label])=>label+'：'+assessment[key]):[];
}

const jointTermLabels={buyer_role:'我方交付与责任人',partner_role:'合作方名称、交付与责任人',
  cost_share:'费用分担与超支审批',result_rights:'验证结果的使用和披露权益',
  decision_authority:'谁有权决定继续投入、暂停或退出',reference:'条款依据、版本和位置'};
const jointTermStatus={proposed:'我方拟议',confirmed:'双方书面确认'};

function jointTermsEditor(terms) {
  return `<label><input type="checkbox" data-joint-toggle ${terms?'checked':''}> 本次验证涉及联合开发分工</label>
    <fieldset data-joint-fields ${terms?'':'hidden disabled'}><legend>本里程碑的合作安排</legend>
      <label>条款状态<select required name="joint_status"><option value="">请选择</option>${Object.entries(jointTermStatus).map(([key,label])=>
        `<option value="${key}" ${terms?.status===key?'selected':''}>${label}</option>`).join('')}</select></label>
      ${Object.entries(jointTermLabels).map(([key,label])=>
        `<label>${label}<input required maxlength="3000" name="joint_${key}" value="${esc(terms?.[key] || '')}"></label>`).join('')}</fieldset>`;
}

function jointTermLines(terms) {
  return terms?['联合开发条款状态：'+jointTermStatus[terms.status],
    ...Object.entries(jointTermLabels).map(([key,label])=>label+'：'+terms[key])]:[];
}

function actualSpendLines(r) {
  if (!r.actual_spend) return [];
  const spend=r.actual_spend;
  return [`实际直接支出：${spend.amount} ${spend.currency}`, '费用凭据：'+spend.reference,
    r.cash_variance===undefined?'缺少同币种冻结预算，差额未计算。':`实际减冻结预算：${r.cash_variance} ${spend.currency}`];
}

const comparisonAlignment={matched:'符合预定比较',different:'与预定比较有差异',uncertain:'资料不足以核对'};

function comparisonReviewLines(review) {
  return review?['实际结果与预定比较：'+comparisonAlignment[review.alignment],'比较判断依据：'+review.basis]:[];
}

function comparisonReviewEditor(assessment) {
  if (!assessment) return '';
  return `<fieldset><legend>核对本版冻结的临床比较</legend>
    ${clinicalAssessmentLines(assessment).map(line=>`<p>${esc(line)}</p>`).join('')}
    <label>实际报告的人群、治疗、对照、终点及时间窗是否符合预定比较？<select name="comparison_alignment" required>
      <option value="">请选择</option>${Object.entries(comparisonAlignment).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></label>
    <label>引述结果原文位置，说明一致之处、差异或缺失项<textarea required maxlength="3000" name="comparison_basis"></textarea></label></fieldset>`;
}

function resultEntry(plan,data) {
  const rows=data.results.filter(e=>e.entity_id===plan.event_id);
  return `<section><h4>本版验证结果</h4><div data-result-list>${rows.map(r=>validationResultHtml(r,data)).join('')}</div>`+
    (data.can_edit ? `<details><summary>登记本版观察结果</summary><form data-result-plan="${esc(plan.event_id)}">
    <label>资料截止日<input required type="date" name="data_cutoff"></label>
    ${data.documents?.length ? `<label>关联项目文件版本（可选）<select name="document_id"><option value="">仅使用下方原始资料位置</option>
      ${data.documents.map(doc=>`<option value="${esc(doc.document_id)}">${esc(doc.filename)} · v${esc(doc.version)} · ${esc(doc.document_id)}${doc.is_latest?'':' · 历史版本'}</option>`).join('')}</select></label>` : ''}
    ${resultFields.map(([key,label])=>`<label>${label}<textarea name="${key}" maxlength="3000" required></textarea></label>`).join('')}
    ${comparisonReviewEditor(plan.after.clinical_assessment)}
    ${cashEditor('实际支出',{currency:plan.after.cash_budget?.currency},true)}
    <label>登记人的初判<select name="outcome" required><option value="">请选择</option>${Object.entries(validationOutcomes).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></label>
    <p data-planned-action></p><label>登记人<input required maxlength="120" name="actor" value="${esc(data.gateway_user || '')}" ${data.gateway_user?'readonly':''}></label>
    <button class="btn" type="submit">保存结果回执</button><p role="status"></p></form></details>` : '')+'</section>';
}

const milestoneGuides={
  preclinical:['临床前 · 候选提名','现有转化证据是否足以支持候选提名？','核对目标人群、可重复的支持证据和可开发性；列出候选提名必须满足的条件。'],
  early:['早期人体 · 剂量与人群选择','现有人体证据能否支持选定剂量和人群进入概念验证？','核对暴露、耐受性、剂量选择依据及样本量，列出仍可能改变人群选择的不确定性。'],
  poc:['概念验证 · 后续开发投入','在拟引进适应症和治疗线次中，获益与风险是否支持投入下一阶段？','核对分析分母、对照适用性、随访与主要偏差，预先写明足以改变投入决定的最低获益和可接受风险。'],
  pivotal:['确证阶段 · 注册与区域开发','现有证据是否支持目标地区的注册路径，哪些差距会改变引进条件？','逐项核对目标地区、人群、关键终点、安全性及监管沟通凭据，指定必须补齐的证据。'],
  marketed:['上市后 · 区域授权','已获批的地区、适应症和可授权益能否支持拟议交易？','核对批准文件、标签、权利链和上市后义务，分别列出已确认的权利及影响交易的缺口。']
};

function milestoneStage(phase) {
  const normalized=String(phase || '').trim().toUpperCase().replace(/\s+/g,'');
  return {PRECLINICAL:'preclinical','PRE-CLINICAL':'preclinical','临床前':'preclinical',EARLY_PHASE1:'early',PHASE1:'early',
    PHASE2:'poc',PHASE3:'pivotal',PHASE4:'marketed'}[normalized] || '';
}

function nominationResources(nomination) {
  if (!nomination) return '';
  const confirmed=nomination.team_capability && nomination.capability_reference;
  return `<details><summary>核对提名时的团队资源</summary>
    <p>可投入能力 · ${esc(confirmed ? nomination.team_capability : '尚无带凭据的能力记录')}</p>
    ${confirmed ? `<p>确认凭据 · ${esc(nomination.capability_reference)}</p>` : ''}
    <p>待落实资源 · ${esc(nomination.resource_gap || '未登记，请复核本次验证所需人员和授权')}</p></details>`;
}

function milestoneEditor(phase, selected) {
  const suggested=milestoneStage(phase);
  return `<details><summary>按资产成熟度拟定下一里程碑</summary>
    <p>阶段记录 · ${esc(phase || '未登记')}。${suggested?'可参考「'+milestoneGuides[suggested][0]+'」。':''}请按拟交易的适应症和地区选择，再补充项目判定阈值。</p>
    <label>拟评估的里程碑<select data-milestone name="milestone"><option value="">请选择</option>${Object.entries(milestoneGuides).map(([key,[label]])=>
      `<option value="${key}" ${key===selected?'selected':''}>${label}</option>`).join('')}</select></label>
    <p data-milestone-preview></p><button type="button" data-apply-milestone>将建议填入空白项</button></details>`;
}

function decisionTasks(data,opportunity) {
  const tasks=[];
  const latest=data.versions[0];
  if (!latest) {
    const nomination=opportunity?.nomination;
    if (data.can_edit && nomination?.rights_unknown && !data.nomination_followups?.['nomination:rights']) {
      tasks.push({label:'核查提名时待确认的权益',target:'rights',detail:nomination.rights_unknown});
    }
    tasks.push({label:'拟定首项验证方案',target:'plan',detail:nomination?.counterargument
      ? '提名时的最强反对理由 · '+nomination.counterargument
      : '先确定关键问题、判定标准及三种结果的行动。'});
    return tasks;
  }
  if (!data.results.some(r=>r.entity_id===latest.event_id)) {
    tasks.push({label:'登记最新方案的结果',target:'version',id:latest.event_id,
      detail:`v${latest.after.version} · ${latest.after.question} · 负责人 ${latest.after.owner}`});
  }
  for (const result of data.results) {
    const id=result.event_id;
    const reviews=data.reviews.filter(r=>r.entity_id===id);
    const decision=data.decisions.find(d=>d.entity_id===id);
    const detail=`方案 v${result.after.plan_version} · 资料截止 ${result.after.data_cutoff} · ${result.actor}`;
    const revisions=sourceRevisions(result,data.documents);
    const newest=revisions.at(-1);
    if (newest && !reviews.some(r=>r.after?.reviewed_document?.document_id===newest.document_id)) {
      tasks.push({label:'查看引用资料的后续版本',target:'result',id,
        detail:`${detail} · ${result.after.source_document.filename} → ${newest.filename}（v${newest.version}）`});
    }
    if (!reviews.length) tasks.push({label:'待独立复核',target:'result',id,detail});
    else if (!decision) {
      const concerns=reviews.filter(r=>['disagree','insufficient'].includes(r.after?.assessment));
      tasks.push({label:concerns.length?'处理独立复核提出的异议或证据缺口':'核对复核意见与负责人决定',
        target:'decision',id,detail:[detail,...concerns.map(r=>r.actor+' · '+r.after.reasoning)].join('；')});
    }
    else if (reviews.some(r=>!decision.after.review_ids.includes(r.event_id))) {
      tasks.push({label:'已登记决定后有新增复核意见',target:'decision',id,detail});
    }
  }
  return tasks;
}

function nominationFollowupLinks(data,projectId) {
  return Object.entries(data.nomination_followups || {}).map(([key,item])=>{
    const title=key==='nomination:rights'?'权益核查':'首项验证资料';
    const reply=data.seller_replies.find(e=>e.event_id===item.latest_reply_id && e.entity_id===item.question_id);
    const route='#/followup?'+new URLSearchParams({project:projectId,question:item.question_id});
    return `<p><a href="${esc(route)}">${title} · ${esc(bdStages[item.stage] || item.stage)}</a>`+
      (reply?`<br>本轮最近答复 · ${esc(reply.after.filename)} · ${esc(reply.after.locator)}`:'')+'</p>';
  }).join('');
}

function sellerReplyChanges(data,projectId) {
  const newest=new Map();
  for (const reply of data.seller_replies) {
    const prior=newest.get(reply.entity_id);
    if (!prior || reply.after.revision>prior.after.revision) newest.set(reply.entity_id,reply);
  }
  function source(reply) {
    const r=reply.after;
    const doc=data.documents.find(d=>d.document_id===r.document_id);
    const filename=doc?.file_url ? `<a href="${esc(doc.file_url)}" target="_blank" rel="noopener">${esc(r.filename)}</a>` : esc(r.filename);
    return `答复 v${esc(r.revision)} · ${filename} · ${esc(r.locator)}<br>${esc(r.note)}`;
  }
  return data.versions.map(plan=>{
    const cited=plan.after.seller_reply;
    const current=cited && newest.get(cited.entity_id);
    if (!current || current.after.revision<=cited.after.revision) return '';
    const results=new Set(data.results.filter(r=>r.entity_id===plan.event_id).map(r=>r.event_id));
    const decisions=data.decisions.filter(d=>results.has(d.entity_id));
    const route='#/followup?'+new URLSearchParams({project:projectId,question:cited.entity_id});
    return `<details data-reply-change><summary>方案 v${esc(plan.after.version)} 引用的卖方问题有后续答复</summary>
      <dl><dt>冻结方案引用</dt><dd>${source(cited)}</dd><dt>同一问题的最新答复</dt><dd>${source(current)}</dd></dl>
      ${decisions.length?'<p>沿用该方案的签决 · '+decisions.map(d=>'v'+esc(d.after.version)+' '+esc(decisionActions[d.after.action])).join('、')+'</p>':''}
      <a href="${esc(route)}">查看该问题的完整往来</a> · <button type="button" data-next="version" data-record="${esc(plan.event_id)}">核对冻结方案及结果</button></details>`;
  }).join('');
}

function bindValidationPlan(section,projectId,opportunity,projectPhase) {
  const url='/api/projects/'+encodeURIComponent(projectId)+'/validation-plans';
  const host=section.querySelector('div');
  const summary=section.parentElement.querySelector('#decision-next');
  let state;
  function displayProgress() {
    const latest=state.decisions[0]?.after;
    const tasks=decisionTasks(state,opportunity);
    summary.innerHTML='<h2>项目决策进度</h2>'+
      (latest?`<p>最近登记的决定 · v${latest.version} · ${decisionActions[latest.action]}<br>下一里程碑 · ${esc(latest.updated.next_milestone)}</p><button type="button" data-next="decision">查看决定记录</button>`:'')+
      (latest?.priority?`<p>候选排序 · ${esc(priorityOutcomes[latest.priority.outcome])} · ${esc(latest.priority.basis)}</p>`:'')+
      nominationFollowupLinks(state,projectId)+sellerReplyChanges(state,projectId)+
      tasks.map(t=>`<p><button type="button" data-next="${t.target}" data-record="${esc(t.id || '')}">${t.label}</button> · ${esc(t.detail)}</p>`).join('');
  }
  summary.onclick=e=>{
    const button=e.target.closest('[data-next]');
    if (!button) return;
    if (button.dataset.next==='rights') {
      const prepare=section.parentElement.querySelector('#nomination-questions');
      if (prepare) {prepare.scrollIntoView({block:'start'});prepare.click();}
      return;
    }
    section.open=true;
    const id=button.dataset.record;
    const kind=button.dataset.next;
    let dest=host.querySelector('[data-plan-editor]') || host;
    if (kind==='version') dest=host.querySelector(`[data-plan-version="${CSS.escape(id)}"]`);
    if (kind==='result') dest=host.querySelector(`[data-result-record="${CSS.escape(id)}"]`);
    if (kind==='decision') {
      dest=host.querySelector('[data-decisions]');
      const picker=dest.querySelector('[name=result_id]');
      if (id && picker) {picker.value=id;picker.dispatchEvent(new Event('change'));}
      if (id && !picker) dest=host.querySelector(`[data-result-record="${CSS.escape(id)}"]`);
    }
    for (let node=dest;node && node!==section;node=node.parentElement) if (node.tagName==='DETAILS') node.open=true;
    dest?.scrollIntoView({block:'start'});
  };
  host.addEventListener('click',async event=>{
    const button=event.target.closest('[data-comparison-question]');
    if (!button) return;
    button.disabled=true;
    const status=button.nextElementSibling;
    try {
      const project=encodeURIComponent(projectId);
      const question=await api('/api/projects/'+project+'/validation-results/'+encodeURIComponent(button.dataset.comparisonQuestion)+'/comparison-question',jsonOptions('POST',{}));
      status.innerHTML=`<a href="#/followup?project=${project}&question=${encodeURIComponent(question.question_id)}">${esc(question.question)}</a>`;
    } catch (error) {status.textContent=error.message;}
    finally {button.disabled=false;}
  });
  host.addEventListener('submit',async event=>{
    const form=event.target.closest('form[data-review-result]');
    if (!form) return;
    event.preventDefault();
    const button=form.querySelector('button');
    button.disabled=true;
    try {
      const review=await api('/api/projects/'+encodeURIComponent(projectId)+'/validation-results/'+encodeURIComponent(form.dataset.reviewResult)+'/reviews',
        jsonOptions('POST',Object.fromEntries(new FormData(form))));
      const article=form.closest('article');
      const list=article.querySelector('[data-review-list]');
      if (!list.querySelector(`[data-review-id="${CSS.escape(review.event_id)}"]`)) list.insertAdjacentHTML('afterbegin',resultReviewLine(review,state));
      article.querySelector('[data-review-state]').textContent='已有复核意见';
      if (!state.reviews.some(r=>r.event_id===review.event_id)) state.reviews.unshift(review);
      const picker=host.querySelector('[data-decision-editor] [name=result_id]');
      if (!picker) {
        host.querySelector('[data-decisions]').outerHTML=validationDecisionHtml(state);
        bindDecisionEditor(host,state,projectId,displayProgress);
      } else if (![...picker.options].some(o=>o.value===review.entity_id)) {
        const r=state.results.find(r=>r.event_id===review.entity_id);
        picker.add(new Option(`方案 v${r.after.plan_version} · ${r.after.data_cutoff} · ${r.actor} · ${r.event_id}`,r.event_id));
      }
      if (picker?.value===review.entity_id) picker.dispatchEvent(new Event('change'));
      displayProgress();
      form.reset();
      form.querySelector('[role=status]').textContent='意见已登记。';
    } catch (error) {form.querySelector('[role=status]').textContent=error.message;}
    finally {button.disabled=false;}
  });
  let loaded=false;
  async function load(draft) {
    try {
      const data=await api(url);
      if (!host.isConnected) return;
      loaded=true;
      data.projectId=projectId;
      data.alternative=opportunity?.nomination?.alternative_trial ? opportunity.nomination : null;
      state=data;
      const latest=data.versions[0]?.after || {};
      const history=data.versions.map(v=>`<details data-plan-version="${esc(v.event_id)}"><summary>版本 ${v.after.version} · ${esc(v.actor)} · ${esc(fmtDate(v.ts))}</summary>
        ${v.after.milestone ? `<p>本次验证对应里程碑 · ${esc(milestoneGuides[v.after.milestone][0])}</p>` : ''}${v.after.cash_budget ? `<p>冻结现金预算 · ${esc(v.after.cash_budget.amount)} ${esc(v.after.cash_budget.currency)}</p>` : ''}<dl>${validationFields.map(([key,label])=>`<dt>${label}</dt><dd>${esc(v.after[key])}</dd>`).join('')}</dl>${[...clinicalAssessmentLines(v.after.clinical_assessment),...jointTermLines(v.after.joint_development)].map(line=>`<p>${esc(line)}</p>`).join('')}${v.after.seller_reply?`<p>引用卖方答复 · ${esc(sellerReplyCitation(v.after.seller_reply))}</p>`:''}${resultEntry(v,data)}</details>`).join('');
      host.innerHTML=(history || '<p>本项目尚无冻结的验证方案。</p>')+validationDecisionHtml(data)+
        (data.can_edit ? `<form data-plan-editor><h3>${latest.version?'修订验证方案':'拟定首项验证'}</h3>
        ${data.seller_replies?.length ? `<label>引用本项目卖方答复（可选）<select name="reply_id"><option value="">不引用</option>
          ${data.seller_replies.map(reply=>`<option value="${esc(reply.event_id)}" ${(draft ? draft.reply_id : latest.seller_reply?.event_id)===reply.event_id?'selected':''}>${esc(reply.after.filename)} · ${esc(reply.after.locator)} · v${esc(reply.after.revision)} · ${esc(reply.event_id)}</option>`).join('')}</select></label>
          <p data-reply-preview></p>` : ''}
        ${nominationResources(opportunity?.nomination)}
        ${opportunity?.nomination?.reversal_condition?`<p>提名时暂缓的资产 · ${esc(opportunity.nomination.alternative_asset)}（${esc(opportunity.nomination.alternative_trial)}）<br>团队认为会改变排序的证据 · ${esc(opportunity.nomination.reversal_condition)}</p>`:''}
        ${milestoneEditor(projectPhase || opportunity?.phase,(draft || latest).milestone)}
        ${validationEconomicsEditor()}
        ${cashEditor('冻结现金预算',(draft || latest).cash_budget)}
        ${clinicalAssessmentEditor((draft || latest).clinical_assessment)}
        ${jointTermsEditor((draft || latest).joint_development)}
        ${draft?'<p>方案已更新。下方保留了您的草稿，请展开上方最新版核对后提交。</p>':''}
        ${validationFields.map(([key,label])=>`<label>${label}<textarea required maxlength="3000" name="${key}">${esc((draft || latest)[key] || '')}</textarea></label>`).join('')}
        <label>登记人<input name="actor" required maxlength="120" value="${esc(data.gateway_user || draft?.actor || '')}" ${data.gateway_user?'readonly':''}></label>
        <button class="btn" type="submit">冻结为版本 ${(latest.version || 0)+1}</button><p role="status"></p></form>` : '');
      displayProgress();
      bindDecisionEditor(host,data,projectId,displayProgress);
      const linked=hashParams().get('decision');
      if (linked) {
        const signed=host.querySelector(`[data-signed-decision="${CSS.escape(linked)}"]`);
        if (signed) {
          section.open=true;signed.closest('[data-decisions]').open=true;signed.open=true;
          signed.scrollIntoView({block:'start'});
        }
      }
      for (const entry of host.querySelectorAll('[data-result-plan]')) {
        const plan=data.versions.find(v=>v.event_id===entry.dataset.resultPlan);
        let submission=crypto.randomUUID();
        entry.elements.outcome.onchange=()=>{
          entry.querySelector('[data-planned-action]').textContent=plan.after[entry.elements.outcome.value] || '';
        };
        entry.onsubmit=async e=>{
          e.preventDefault();
          const button=entry.querySelector('button');
          button.disabled=true;
          try {
            const {comparison_alignment,comparison_basis,...receipt}=cashPayload(entry,'actual_spend');
            if (comparison_alignment) receipt.clinical_comparison={alignment:comparison_alignment,basis:comparison_basis};
            const event=await api(url+'/'+encodeURIComponent(plan.event_id)+'/results',jsonOptions('POST',
              {...receipt,submission_id:submission}));
            entry.closest('section').querySelector('[data-result-list]').insertAdjacentHTML('afterbegin',validationResultHtml(event,data));
            data.results.unshift(event);
            displayProgress();
            submission=crypto.randomUUID();
            entry.reset();entry.elements.outcome.onchange();
            entry.querySelector('[role=status]').textContent='结果已保存，等待独立复核。';
          } catch (error) {entry.querySelector('[role=status]').textContent=error.message;}
          finally {button.disabled=false;}
        };
      }
      const form=host.querySelector('[data-plan-editor]');
      if (!form) return;
      const jointToggle=form.querySelector('[data-joint-toggle]'),jointFields=form.querySelector('[data-joint-fields]');
      jointToggle.onchange=()=>{jointFields.hidden=jointFields.disabled=!jointToggle.checked;};
      const clinicalToggle=form.querySelector('[data-clinical-toggle]'),clinicalFields=form.querySelector('[data-clinical-fields]');
      clinicalToggle.onchange=()=>{clinicalFields.hidden=clinicalFields.disabled=!clinicalToggle.checked;};
      bindValidationEconomics(form);
      if (!draft && !latest.version && opportunity?.nomination) {
        form.elements.materials.value=opportunity.nomination.decision_evidence || '';
      }
      const replyPicker=form.elements.reply_id;
      if (replyPicker) {
        replyPicker.onchange=()=>{
          const reply=data.seller_replies.find(event=>event.event_id===replyPicker.value);
          form.querySelector('[data-reply-preview]').textContent=reply?sellerReplyCitation(reply):'';
        };
        replyPicker.onchange();
      }
      const stage=form.querySelector('[data-milestone]');
      const apply=form.querySelector('[data-apply-milestone]');
      const preview=form.querySelector('[data-milestone-preview]');
      function showMilestone() {
        const guide=milestoneGuides[stage.value];
        preview.textContent=guide ? guide.slice(1).join(' ') : '';
        apply.disabled=!guide;
      }
      stage.onchange=showMilestone;
      showMilestone();
      apply.onclick=()=>{
        const [,question,criteria]=milestoneGuides[stage.value];
        const filled=[];
        for (const [key,value] of Object.entries({question,criteria})) {
          if (!form.elements[key].value.trim()) {
            form.elements[key].value=value;
            filled.push(validationFields.find(([field])=>field===key)[1]);
          }
        }
        form.querySelector('[role=status]').textContent=filled.length ? '已填入：'+filled.join('、') : '问题和判定标准均已有内容，可参照上方建议修订。';
      };
      form.onsubmit=async event=>{
        event.preventDefault();
        const fields=cashPayload(form,'cash_budget');
        if (clinicalToggle.checked) {
          fields.clinical_assessment={};
          for (const key of Object.keys(clinicalAssessmentLabels)) {
            fields.clinical_assessment[key]=fields['clinical_'+key];
            delete fields['clinical_'+key];
          }
        }
        if (jointToggle.checked) {
          fields.joint_development={};
          for (const key of ['status',...Object.keys(jointTermLabels)]) {
            fields.joint_development[key]=fields['joint_'+key];
            delete fields['joint_'+key];
          }
        }
        if (!fields.milestone) delete fields.milestone;
        const button=form.querySelector('[type=submit]');
        button.disabled=true;
        try {
          await api(url,jsonOptions('POST',{...fields,expected_version:latest.version || 0}));
          await load();
        } catch (error) {
          if (error.status===409) await load(fields);
          else form.querySelector('[role=status]').textContent=error.message;
        } finally {button.disabled=false;}
      };
    } catch (error) {
      loaded=false;
      summary.textContent='决策进度暂时无法读取。展开下方验证记录可重试。';
      host.textContent='读取失败，请重新展开以重试。'+error.message;
    }
  }
  loaded=true;
  load();
  section.ontoggle=()=>{
    if (section.open && !loaded) {loaded=true;host.textContent='正在读取验证方案…';load();}
  };
}
