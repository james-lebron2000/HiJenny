'use strict';

const decisionPositions={product_profile:'目标产品特征',asset_risk:'资产风险',deal_assumptions:'交易假设',next_milestone:'下一开发里程碑'};
const decisionActions={negotiate:'继续谈判',adjust:'调整条件',develop:'进入开发',verify:'补充验证',terminate:'终止'};

function validationDecisionHtml(data) {
  const reviewed=data.results.filter(r=>data.reviews.some(v=>v.entity_id===r.event_id));
  const latest=data.decisions[0]?.after;
  const history=data.decisions.map(e=>{
    const d=e.after;
    return `<details><summary>决定 v${d.version} · ${decisionActions[d.action]} · ${esc(d.signer)}</summary>
      <p>签署凭据 · ${esc(d.signed_reference)}<br>登记 · ${esc(e.actor)} · ${esc(fmtDate(e.ts))}<br>决定理由 · ${esc(d.reason)}</p>
      <p>结果编号 · ${esc(e.entity_id)}</p>
      ${data.reviews.filter(r=>d.review_ids.includes(r.event_id)).map(resultReviewLine).join('')}
      <dl>${Object.entries(decisionPositions).map(([key,label])=>`<dt>${label}</dt><dd>决定前 · ${esc(d.previous[key])}<br>决定后 · ${esc(d.updated[key])}</dd>`).join('')}</dl></details>`;
  }).join('');
  const form=data.can_edit && reviewed.length ? `<form data-decision-editor>
    <p>按负责人已签署的原件登记决定。请核对所选回执的全部复核意见。</p>
    <label>结果回执<select required name="result_id"><option value="">请选择</option>${reviewed.map(e=>`<option value="${esc(e.event_id)}">方案 v${e.after.plan_version} · ${esc(e.after.data_cutoff)} · ${esc(e.actor)} · ${esc(e.event_id)}</option>`).join('')}</select></label>
    <div data-decision-reviews></div>
    <label>负责人决定<select required name="action"><option value="">请选择</option>${Object.entries(decisionActions).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label>
    ${[['reason','决定理由及对复核意见的处理'],['signer','签署负责人'],['signed_reference','已签文件位置及版本'],['actor','登记人']].map(([k,v])=>`<label>${v}<input required name="${k}" maxlength="${k==='actor'?120:3000}" value="${esc(k==='actor'?data.gateway_user || '':'')}" ${k==='actor' && data.gateway_user?'readonly':''}></label>`).join('')}
    ${Object.entries(decisionPositions).map(([k,v])=>`<label>${v} · 决定前<textarea required maxlength="3000" name="before_${k}" ${latest?'readonly':''}>${esc(latest?.updated[k] || '')}</textarea></label>
    <label>${v} · 决定后<textarea required maxlength="3000" name="after_${k}">${esc(latest?.updated[k] || '')}</textarea></label>`).join('')}
    <button class="btn" type="submit">登记已签决定</button><p role="status"></p></form>` : '';
  return `<details data-decisions><summary>负责人决定与开发计划（${data.decisions.length}）</summary>${history}${form || (!reviewed.length?'<p>登记结果并完成独立复核后可记录决定。</p>':'')}</details>`;
}

function bindDecisionEditor(host,data,projectId,onChange) {
  const form=host.querySelector('[data-decision-editor]');
  if (!form) return;
  const selectedReviews=()=>data.reviews.filter(r=>r.entity_id===form.elements.result_id.value);
  form.elements.result_id.onchange=()=>{
    const result=data.results.find(r=>r.event_id===form.elements.result_id.value);
    form.querySelector('[data-decision-reviews]').innerHTML=result ?
      `<p>观察结果 · ${esc(result.after.observations)}<br>原始凭据 · ${esc(result.after.source)}<br>初判 · ${validationOutcomes[result.after.outcome]}</p>`+selectedReviews().map(resultReviewLine).join('') : '';
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    const {result_id,reason,signer,signed_reference,actor,action}=Object.fromEntries(new FormData(form));
    const position=prefix=>Object.fromEntries(Object.keys(decisionPositions).map(k=>[k,form.elements[prefix+k].value]));
    const button=form.querySelector('button');button.disabled=true;
    try {
      const receipt=await api('/api/projects/'+encodeURIComponent(projectId)+'/validation-results/'+encodeURIComponent(result_id)+'/decisions',
        jsonOptions('POST',{reason,signer,signed_reference,actor,action,expected_version:data.decisions[0]?.after.version || 0,
          review_ids:selectedReviews().map(r=>r.event_id),previous:position('before_'),updated:position('after_')}));
      data.decisions.unshift(receipt);
      const box=form.closest('details');box.outerHTML=validationDecisionHtml(data);
      host.querySelector('[data-decision-editor]').closest('details').open=true;
      onChange();
      bindDecisionEditor(host,data,projectId,onChange);
    } catch (error) {form.querySelector('[role=status]').textContent=error.message;button.disabled=false;}
  };
}
