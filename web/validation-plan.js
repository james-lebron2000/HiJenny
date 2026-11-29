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
function resultReviewLine(review) {
  return `<p data-review-id="${esc(review.event_id)}"><strong>${reviewAssessments[review.after.assessment]}</strong> · ${esc(review.actor)} · ${esc(fmtDate(review.ts))}<br>
    核对凭据 · ${esc(review.after.reference)}<br>复核理由 · ${esc(review.after.reasoning)}</p>`;
}

function validationResultHtml(event,data) {
  const reviews=data.reviews.filter(review=>review.entity_id===event.event_id);
  const editor=data.can_edit && (!data.gateway_user || data.gateway_user.toLowerCase()!==event.actor.toLowerCase());
  const form=editor ? `<details><summary>登记独立复核意见</summary><form data-review-result="${esc(event.event_id)}">
    <label>复核结论<select name="assessment" required><option value="">请选择</option>${Object.entries(reviewAssessments).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></label>
    <label>核对的原始凭据及版本<textarea required name="reference" maxlength="3000"></textarea></label>
    <label>对照冻结标准的判断与理由<textarea required name="reasoning" maxlength="3000"></textarea></label>
    <label>复核人<input required name="actor" maxlength="120" value="${esc(data.gateway_user || '')}" ${data.gateway_user?'readonly':''}></label>
    <button class="btn" type="submit">保存复核意见</button><p role="status"></p></form></details>` : '';
  const r=event.after;
  return `<article><h4>结果回执 · ${validationOutcomes[r.outcome]} · <span data-review-state>${reviews.length?'已有复核意见':'待独立复核'}</span></h4>
    <p>登记人 ${esc(event.actor)} · ${esc(fmtDate(event.ts))} · 资料截止 ${esc(r.data_cutoff)}</p>
    <dl>${resultFields.map(([key,label])=>`<dt>${label}</dt><dd>${esc(r[key])}</dd>`).join('')}
    <dt>冻结方案预定的行动</dt><dd>${esc(r.planned_action)}</dd></dl><div data-review-list>${reviews.map(resultReviewLine).join('')}</div>${form}</article>`;
}

function resultEntry(plan,data) {
  const rows=data.results.filter(e=>e.entity_id===plan.event_id);
  return `<section><h4>本版验证结果</h4><div data-result-list>${rows.map(r=>validationResultHtml(r,data)).join('')}</div>`+
    (data.can_edit ? `<details><summary>登记本版观察结果</summary><form data-result-plan="${esc(plan.event_id)}">
    <label>资料截止日<input required type="date" name="data_cutoff"></label>
    ${resultFields.map(([key,label])=>`<label>${label}<textarea name="${key}" maxlength="3000" required></textarea></label>`).join('')}
    <label>登记人的初判<select name="outcome" required><option value="">请选择</option>${Object.entries(validationOutcomes).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}</select></label>
    <p data-planned-action></p><label>登记人<input required maxlength="120" name="actor" value="${esc(data.gateway_user || '')}" ${data.gateway_user?'readonly':''}></label>
    <button class="btn" type="submit">保存结果回执</button><p role="status"></p></form></details>` : '')+'</section>';
}

function bindValidationPlan(section,projectId,opportunity) {
  const url='/api/projects/'+encodeURIComponent(projectId)+'/validation-plans';
  const host=section.querySelector('div');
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
      if (!list.querySelector(`[data-review-id="${CSS.escape(review.event_id)}"]`)) list.insertAdjacentHTML('afterbegin',resultReviewLine(review));
      article.querySelector('[data-review-state]').textContent='已有复核意见';
      form.reset();
      form.querySelector('[role=status]').textContent='意见已登记。刷新项目后可登记负责人决定。';
    } catch (error) {form.querySelector('[role=status]').textContent=error.message;}
    finally {button.disabled=false;}
  });
  let loaded=false;
  async function load(draft) {
    try {
      const data=await api(url);
      if (!host.isConnected) return;
      loaded=true;
      const latest=data.versions[0]?.after || {};
      const history=data.versions.map(v=>`<details><summary>版本 ${v.after.version} · ${esc(v.actor)} · ${esc(fmtDate(v.ts))}</summary>
        <dl>${validationFields.map(([key,label])=>`<dt>${label}</dt><dd>${esc(v.after[key])}</dd>`).join('')}</dl>${resultEntry(v,data)}</details>`).join('');
      host.innerHTML=(history || '<p>本项目尚无冻结的验证方案。</p>')+validationDecisionHtml(data)+
        (data.can_edit ? `<form data-plan-editor><h3>${latest.version?'修订验证方案':'拟定首项验证'}</h3>
        ${draft?'<p>方案已更新。下方保留了您的草稿，请展开上方最新版核对后提交。</p>':''}
        ${validationFields.map(([key,label])=>`<label>${label}<textarea required maxlength="3000" name="${key}">${esc((draft || latest)[key] || '')}</textarea></label>`).join('')}
        <label>登记人<input name="actor" required maxlength="120" value="${esc(data.gateway_user || draft?.actor || '')}" ${data.gateway_user?'readonly':''}></label>
        <button class="btn" type="submit">冻结为版本 ${(latest.version || 0)+1}</button><p role="status"></p></form>` : '');
      bindDecisionEditor(host,data,projectId);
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
            const event=await api(url+'/'+encodeURIComponent(plan.event_id)+'/results',jsonOptions('POST',
              {...Object.fromEntries(new FormData(entry)),submission_id:submission}));
            entry.closest('section').querySelector('[data-result-list]').insertAdjacentHTML('afterbegin',validationResultHtml(event,data));
            submission=crypto.randomUUID();
            entry.reset();entry.elements.outcome.onchange();
            entry.querySelector('[role=status]').textContent='结果已保存，等待独立复核。';
          } catch (error) {entry.querySelector('[role=status]').textContent=error.message;}
          finally {button.disabled=false;}
        };
      }
      const form=host.querySelector('[data-plan-editor]');
      if (!form) return;
      if (!draft && !latest.version && opportunity?.nomination) {
        form.elements.materials.value=opportunity.nomination.decision_evidence || '';
      }
      form.onsubmit=async event=>{
        event.preventDefault();
        const fields=Object.fromEntries(new FormData(form));
        const button=form.querySelector('button');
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
      host.textContent='读取失败，请重新展开以重试。'+error.message;
    }
  }
  section.ontoggle=()=>{
    if (section.open && !loaded) {loaded=true;host.textContent='正在读取验证方案…';load();}
  };
}
