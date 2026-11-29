'use strict';

const economicOutcomes=['有利','不利','无法判定'];

function validationEconomicsEditor() {
  return `<details data-economics><summary>测算首项验证的投入上限</summary>
    <p>比较立即投资与先验证再决定。各结果下填写继续投资的净现值；放弃的增量价值按零计。所有金额使用同一估值日和单位。</p>
    <label>币种及金额单位<input data-unit placeholder="例如：人民币万元" maxlength="40"></label>
    <label>估值日<input data-asof type="date"></label>
    <label>概率与估值的假设依据<input data-basis maxlength="450"></label>
    <label><input type="checkbox" data-compare> 比较一组备选交易条款</label>
    <div data-alternative hidden><label>备选条款与可行性依据<input data-terms maxlength="240" placeholder="例如：降低首付，改按开发里程碑付款"></label>
    <p>仅纳入现在即可选择且验证后仍可选择的条款。各情形按同一权益范围和估值日核算，计入付款及开发义务的影响。</p></div>
    ${economicOutcomes.map(label=>`<fieldset data-scenario><legend>${label}</legend>
      <label>发生概率（%）<input data-prob inputmode="decimal"></label>
      <label>该结果下继续投资的净现值<input data-value inputmode="decimal"></label>
      <label data-alternative hidden>采用备选条款的净现值<input data-alt-value inputmode="decimal"></label></fieldset>`).join('')}
    <label>验证费用及延迟代价合计<input data-expense inputmode="decimal"></label>
    <button class="btn" type="button" data-calculate>计算投入上限</button>
    <pre data-estimate aria-live="polite"></pre>
    <button class="btn" type="button" data-adopt disabled>将本次测算追加到方案费用栏</button></details>`;
}

function bindValidationEconomics(form) {
  const editor=form.querySelector('[data-economics]');
  const field=selector=>editor.querySelector(selector).value.trim();
  const preview=editor.querySelector('[data-estimate]');
  const adopt=editor.querySelector('[data-adopt]');
  let snapshot='';
  const reset=()=>{snapshot=''; preview.textContent=''; adopt.disabled=true;};
  editor.oninput=reset;
  const compare=editor.querySelector('[data-compare]');
  compare.onchange=()=>{
    for (const element of editor.querySelectorAll('[data-alternative]')) element.hidden=!compare.checked;
    reset();
  };
  editor.querySelector('[data-calculate]').onclick=()=>{
    reset();
    try {
      const unit=field('[data-unit]'), date=field('[data-asof]'), basis=field('[data-basis]');
      if (!unit || !date || !basis) throw Error('请填写金额单位、估值日与假设依据。');
      function number(input) {
        const raw=input.value.trim();
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(Number(raw)) || Math.abs(Number(raw))>1e12)
          throw Error('请输入有效数字，绝对值上限为一万亿。');
        return Number(raw);
      }
      const terms=field('[data-terms]');
      if (compare.checked && !terms) throw Error('请填写备选条款与可行性依据。');
      const labels=compare.checked ? ['退出','原条件投资','备选条款'] : ['退出','原条件投资'];
      const scenarios=[...editor.querySelectorAll('[data-scenario]')].map(row=>({
        p:number(row.querySelector('[data-prob]')),
        values:[0,number(row.querySelector('[data-value]')),
          ...(compare.checked ? [number(row.querySelector('[data-alt-value]'))] : [])]
      }));
      const expense=number(editor.querySelector('[data-expense]'));
      if (expense<0) throw Error('验证费用及延迟代价须大于或等于零。');
      if (scenarios.some(s=>s.p<0 || s.p>100) || Math.abs(scenarios.reduce((sum,s)=>sum+s.p,0)-100)>1e-9)
        throw Error('三种互斥结果的概率须在 0 至 100 之间，合计 100%。');
      const expected=labels.map((_,index)=>scenarios.reduce((sum,s)=>sum+s.p/100*s.values[index],0));
      const immediate=Math.max(...expected);
      const informed=scenarios.reduce((sum,s)=>sum+s.p/100*Math.max(...s.values),0);
      const ceiling=Math.max(0,informed-immediate);
      const fmt=n=>Number(n.toFixed(4)).toString();
      function describe(values) {
        const best=Math.max(...values);
        const preferred=labels.filter((_,i)=>Math.abs(values[i]-best)<=Number.EPSILON*Math.max(1,Math.abs(best))*4);
        return values.map((v,i)=>labels[i]+' '+fmt(v)).join('，')+'；最优行动：'+preferred.join(' / ');
      }
      snapshot=[`验证投入测算（${date}，${unit}）`,`假设依据：${basis}`,
        ...(compare.checked ? ['备选条款及可行性依据：'+terms] : []),
        ...scenarios.map((s,i)=>`${economicOutcomes[i]}：概率 ${s.p}%，${describe(s.values)}`),
        `立即决定：${describe(expected)}；当前最优：${fmt(immediate)}`,
        `先验证再决定（扣费前）：${fmt(informed)}；验证总成本上限：${fmt(ceiling)}`,
        `费用及延迟代价：${expense}；相对当前最优的净增益：${fmt(ceiling-expense)}`].join('\n');
      preview.textContent=snapshot;
      adopt.disabled=false;
    } catch(error) {preview.textContent=error.message;}
  };
  adopt.onclick=()=>{
    const cost=form.elements.cost;
    if (cost.value.includes(snapshot)) return;
    const combined=[cost.value,snapshot].filter(Boolean).join('\n\n');
    if (combined.length>cost.maxLength) {
      preview.textContent=snapshot+'\n费用栏空间不足，请缩短已有内容后再追加。';
      return;
    }
    cost.value=combined;
    adopt.disabled=true;
    preview.textContent=snapshot+'\n已追加到费用栏，冻结方案后保存。';
  };
}
