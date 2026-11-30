'use strict';

function chatAnswer(record) {
  const sources=record.evidence || [], gaps=record.gaps || [];
  return `<div class="chat-answer"><h4>回答</h4><p data-delta>${esc(record.next_step || '')}</p><h4>取证结果</h4><p>${esc(record.conclusion)}</p>
    <details><summary>依据与来源（${sources.length}）</summary>${sources.map(s=>
      `<p>${esc(s.text)} ${s.url?.startsWith('https://')?`<a href="${esc(s.url)}" target="_blank" rel="noopener">查看原件</a>`:''}</p>`).join('') || '<p>本轮未引用外部材料。</p>'}</details>
    ${gaps.length?`<details><summary>待核事项（${gaps.length}）</summary><ul>${gaps.map(g=>`<li>${esc(g)}</li>`).join('')}</ul></details>`:''}
    </div>`;
}

async function readChatStream(path,material,handle) {
  const res=await fetch(path,jsonOptions('POST',material));
  if (!res.ok) throw Error('回答请求失败（'+res.status+'）');
  const reader=res.body.getReader(),decoder=new TextDecoder();
  let buffer='',final;
  for (;;) {
    const {done,value}=await reader.read();
    buffer+=decoder.decode(value,{stream:!done});
    const lines=buffer.split('\n');buffer=lines.pop();
    for (const line of lines.filter(Boolean)) {
      const event=JSON.parse(line);
      handle(event);
      if (event.type==='done') final=event.value;
    }
    if (done) break;
  }
  if (!final) throw Error('连接中断，可重开项目核对已保存的回答。');
  return final;
}

function bindChatProjects(room,restore) {
  const log=room.querySelector('[data-chat-log]'),side=room.querySelector('[data-projects]');
  const summary=room.querySelector('[data-chat-summary]'),status=room.querySelector('[data-chat-status]');
  const draft=room.querySelector('[name=asset]');
  let project=hashParams().get('chat') || '',records=[],projects=[],busy=false,selectedTurn=null;
  const base=()=>'/api/projects/'+encodeURIComponent(project)+'/conversation';
  const href=id=>'#/home?'+new URLSearchParams({lang:'zh',chat:project,...(id?{turn:id}:{})});
  function writeLocation() {window.history.replaceState(null,'',project?href():'#/home?lang=zh');}
  function toggle(value) {
    busy=value;draft.disabled=value;
    for (const b of room.querySelectorAll('[data-chat-new], [data-chat-project], [data-agent-example], [type=submit]')) b.disabled=value;
  }
  function list() {
    side.innerHTML=projects.map(p=>`<button type="button" data-chat-project="${esc(p.project_id)}" aria-current="${p.project_id===project}">${esc(p.name)}</button>`).join('');
  }
  function renderSummary() {
    const answered=records.filter(t=>t.answer);
    const links=answered.map(t=>`<li><a href="${esc(href(t.id))}">${esc(t.question.message)}</a> · ${esc(t.answer.conclusion.slice(0,200))}</li>`).join('');
    const latest=answered.at(-1);
    const sources=new Map();
    for (const t of answered) for (const source of t.answer.evidence || []) {
      if (!source.url) continue;
      const ids=sources.get(source.url) || new Set();ids.add(t.id);sources.set(source.url,ids);
    }
    const gaps=new Map();
    for (const t of answered) for (const gap of t.answer.gaps || []) gaps.set(gap,t.id);
    summary.innerHTML=project?`<summary>项目汇总 · ${answered.length} 条完整回答</summary>
      ${latest?`<h4>最近判断</h4><p>${esc(latest.answer.next_step)} <a href="${esc(href(latest.id))}">回看本轮</a></p>`:''}
      <h4>已讨论的结论</h4><ol>${links}</ol>
       ${sources.size?`<details><summary>引用来源（${sources.size}）</summary><ul>${[...sources].map(([url,ids])=>`<li><a href="${esc(url)}" target="_blank" rel="noopener">${esc(new URL(url).hostname)}</a> · ${[...ids].map(id=>`<a href="${esc(href(id))}">引用轮次 ${answered.findIndex(t=>t.id===id)+1}</a>`).join('、')}</li>`).join('')}</ul></details>`:''}
      ${gaps.size?`<h4>历轮提出的待核事项</h4><ul>${[...gaps].map(([g,id])=>`<li>${esc(g)} <a href="${esc(href(id))}">回看原回答</a></li>`).join('')}</ul>`:''}`:'';
    summary.hidden=!project;
  }
  function turnHtml(t) {
    return `<article data-chat-turn="${esc(t.id)}"><p><strong>你　</strong>${esc(t.question.message)}</p><small>${esc(fmtDate(t.at))} · <a href="${esc(href(t.id))}">本轮链接</a></small>
      <div data-chat-response>${t.answer?chatAnswer(t.answer):(t.material?`<button type="button" data-resume-turn="${esc(t.id)}">恢复本轮回答</button>`:'<p>问题已保存，尚未收到取证结果。</p>')}</div></article>`;
  }
  async function load(id,focus) {
    const data=id?await api('/api/projects/'+encodeURIComponent(id)+'/conversation'):{turns:[]};
    project=id;records=data.turns;log.innerHTML=records.map(turnHtml).join('');
    room.querySelector('.agent-session').hidden=true;
    restore(records);
    list();renderSummary();
    if (focus) log.querySelector('[data-chat-turn="'+CSS.escape(focus)+'"]')?.scrollIntoView({block:'center'});
    else log.scrollTop=log.scrollHeight;
  }
  const ready=(async()=>{
    toggle(true);
    try {
      const data=await api('/api/projects');
      projects=data.projects.filter(p=>p.meta?.chat_workspace || p.project_id===project || data.permissions?.create===false);
      await load(project,hashParams().get('turn'));
    } catch(e){status.textContent='项目读取失败：'+e.message;}
    finally {toggle(false);}
  })();
  side.onclick=async e=>{
    const b=e.target.closest('[data-chat-project]');if (!b || busy) return;
    toggle(true);
    try {await load(b.dataset.chatProject);writeLocation();status.textContent='';}
    catch(error){status.textContent=error.message;}finally{toggle(false);}
  };
  room.querySelector('[data-chat-new]').onclick=async()=>{
    if (busy) return;
    await load('');writeLocation();status.textContent='发送第一条消息即可建立新项目。';draft.value='';draft.focus();
  };
  log.addEventListener('click',async e=>{
    const retry=e.target.closest('[data-resume-turn]');if (!retry || busy) return;
    const t=records.find(item=>item.id===retry.dataset.resumeTurn);
    if (!t?.material) return;
    toggle(true);
    try {
      const holder=retry.closest('[data-chat-response]');
      await readChatStream(base()+'/'+t.id+'/stream',t.material,event=>{
        if (event.type==='delta') holder.querySelector('[data-delta]').append(document.createTextNode(event.value));
        else holder.innerHTML=chatAnswer(event.value);
      });
      await load(project,t.id);
    } catch(error){status.textContent=error.message;}finally{toggle(false);}
  });
  return {ready,
    async start(message) {
      if (busy) throw Error('上一轮仍在处理。');
      toggle(true);
      try {
        if (!project) {
          const data=await api('/api/projects',jsonOptions('POST',{name:message.slice(0,65),meta:{chat_workspace:true}}));
          project=data.project.project_id;projects.unshift(data.project);list();writeLocation();
        }
        selectedTurn=crypto.randomUUID();
        await api(base(),jsonOptions('POST',{turn_id:selectedTurn,message}));
        status.textContent='问题已保存，正在整理依据…';
      } catch(error){toggle(false);throw error;}
    },
    async finish(message,material,container) {
      const id=selectedTurn;
      const response=document.createElement('div');
      const article=document.createElement('div');
      article.innerHTML=turnHtml({id,question:{message},at:new Date().toISOString()});
      const wrapper=article.firstElementChild;
      container?.remove();log.append(wrapper);
      wrapper.querySelector('[data-chat-response]').replaceChildren(response);
      try {
        const answer=await readChatStream(base()+'/'+id+'/stream',material,event=>{
          if (event.type==='delta') response.querySelector('[data-delta]').append(document.createTextNode(event.value));
          else response.innerHTML=chatAnswer(event.value);
          log.scrollTop=log.scrollHeight;
        });
        records.push({id,question:{message},material,answer});renderSummary();status.textContent='已保存到项目。';
      } catch(error){status.textContent=error.message;throw error;}
      finally {toggle(false);}
    }};
}
