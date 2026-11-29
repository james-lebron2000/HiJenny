'use strict';

const validationFields=[
  ['question','会改变开发或交易决定的问题'],['materials','所需资料及授权状态'],
  ['owner','验证负责人'],['criteria','判定标准、分析范围及缺失数据处理'],
  ['cost','预计费用、币种及预算状态'],['deadline','执行期限与起算条件'],
  ['favorable','有利结果触发的行动'],['unfavorable','不利结果触发的行动'],
  ['inconclusive','无法判定时的行动']
];

function bindValidationPlan(section,projectId,opportunity) {
  const url='/api/projects/'+encodeURIComponent(projectId)+'/validation-plans';
  const host=section.querySelector('div');
  let loaded=false;
  async function load(draft) {
    try {
      const data=await api(url);
      if (!host.isConnected) return;
      loaded=true;
      const latest=data.versions[0]?.after || {};
      const history=data.versions.map(v=>`<details><summary>版本 ${v.after.version} · ${esc(v.actor)} · ${esc(fmtDate(v.ts))}</summary>
        <dl>${validationFields.map(([key,label])=>`<dt>${label}</dt><dd>${esc(v.after[key])}</dd>`).join('')}</dl></details>`).join('');
      host.innerHTML=(history || '<p>本项目尚无冻结的验证方案。</p>')+
        (data.can_edit ? `<form><h3>${latest.version?'修订验证方案':'拟定首项验证'}</h3>
        ${draft?'<p>方案已更新。下方保留了您的草稿，请展开上方最新版核对后提交。</p>':''}
        ${validationFields.map(([key,label])=>`<label>${label}<textarea required maxlength="3000" name="${key}">${esc((draft || latest)[key] || '')}</textarea></label>`).join('')}
        <label>登记人<input name="actor" required maxlength="120" value="${esc(data.gateway_user || draft?.actor || '')}" ${data.gateway_user?'readonly':''}></label>
        <button class="btn" type="submit">冻结为版本 ${(latest.version || 0)+1}</button><p role="status"></p></form>` : '');
      const form=host.querySelector('form');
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
