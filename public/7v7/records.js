const archiveKey='seven-runs-v1'
let rows=[],persisted=true
try{rows=JSON.parse(localStorage.getItem(archiveKey)||'[]').filter(r=>typeof r.name==='string'&&Array.isArray(r.loss))}catch{persisted=false}
const fresh=()=>({passes:0,ok:0,shots:0,longest:0,far:0,loss:Array(10).fill(0)})
let stats=fresh(),chain=[],received=-10,second=false,shotInfo={},caption='',clip=[],playing=null,scenario='',lastSpecial=false
function format(s){return Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0')}
function rank(a,b){return b.clear-a.clear||a.tries-b.tries||a.seconds-b.seconds}
function styleOf(r){
 if(!r.shots&&!r.passes)return '기록 수집 중'
 if(r.shots&&r.far/r.shots>=.6)return 'Sniper'
 if(r.ok>=r.shots*3&&r.ok>=3)return 'Playmaker'
 return r.shots?'Finisher':'Passer'
}
function span(text){let x=document.createElement('span');x.textContent=text;return x}
function breakdown(r){
 const div=document.createElement('div');div.className='stats'
 for(let [key,value] of [['도전',r.tries+'회'],['실패',r.loss.reduce((a,b)=>a+b,0)+'회'],['패스 성공률',r.passes?Math.round(100*r.ok/r.passes)+'% ('+r.ok+'/'+r.passes+')':'—'],['총 슈팅',r.shots+'회'],['최장거리 골 (50m 구장 기준)',r.longest?'약 '+r.longest+'m':'—'],['플레이 시간',format(r.seconds)]]){
 div.append(span(key),span(value))}
 const extra=span(r.loss.map((v,i)=>v?(i+1)+'단계 '+v+'회':'').filter(Boolean).join(' · '))
 if(extra.textContent){extra.textContent='단계별 실패　'+extra.textContent;div.append(extra)}
 return div
}
function board(){
 const list=$('rows');list.replaceChildren()
 $('scope').textContent=persisted?'이 브라우저의 닉네임별 최고 기록 · 도달 단계 → 적은 도전 → 짧은 시간':'브라우저 저장이 제한되어 이 화면에서만 기록이 유지돼요.'
 if(!rows.length)list.textContent='첫 도전이 끝나면 여기에 기록이 남아요.'
 rows.forEach((r,i)=>{
 let d=document.createElement('details'),s=document.createElement('summary')
 s.append(span(i+1),span(r.name),span(r.clear===10?'CLEAR':(r.clear+1)+'단계'),span(r.tries+'회'),span(format(r.seconds)))
 let label=span(styleOf(r));label.className='type';d.append(s,label,breakdown(r));list.append(d)
 })
}
function saveRun(clear,elapsed,abandoned=false){
 const r={...stats,loss:[...stats.loss],name:playerName,clear,tries,seconds:Math.round(elapsed*100)/100}
 try{localStorage.setItem('seven-last',JSON.stringify(r))}catch{};recentRun(r);const old=rows.find(x=>x.name===r.name)
 const best=!abandoned&&(!old||rank(r,old)<0)
 if(best){
 rows=rows.filter(x=>x.name!==r.name);rows.push(r);rows.sort(rank)
 try{localStorage.setItem(archiveKey,JSON.stringify(rows))}catch{persisted=false}
 board()
 }
 return {r,best}
}
function recordEnd(win){
 if(!win)stats.loss[n]++
 else{
 stats.longest=Math.max(stats.longest,shotInfo.m||0)
 caption=time<=1?'LAST SECOND':shotInfo.rebound?'REBOUND':shotInfo.combo?'ONE-TWO':shotInfo.first?'FIRST TOUCH':shotInfo.m>=20?'LONG SHOT':new Set(chain).size>=3?'TEAM GOAL':'GOAL!'
 }
 const {r,best}=saveRun(n+Number(win),seconds)
 if(win&&n===9){
 let box=$('result'),title=document.createElement('h2')
 title.textContent='ALL STAGES CLEARED'
 box.replaceChildren(title,span(playerName+' · '+styleOf(r)),breakdown(r),span(best?'개인 최고 기록!':'10단계 완료'))
 }
}
window.addEventListener('pagehide',()=>{if(state==='play'&&tries&&age>0)saveRun(n,seconds+age/.9,true)})
// Only numeric player and ball positions are retained in memory for the last four seconds.
function snapshot(force=false){
 if(!force&&clip.length&&age-clip.at(-1).at<.026)return
 clip.push({at:age,a:A.map(({x,y,num})=>({x,y,num})),r:R.map(({x,y})=>({x,y})),k:{...K},ball:{...b},owner:A.indexOf(h),flight:!!f})
 while(clip.length>1&&age-clip[0].at>3.6)clip.shift()
}
function stopReplay(){
 playing=null;$('watch').textContent='↻ Replay';$('result').hidden=!(state==='win'&&n===9)
}
$('watch').onclick=()=>{
 if(playing!==null)return stopReplay()
 if(state!=='win'||!clip.length)return
 playing=performance.now();$('watch').textContent='리플레이 종료';$('result').hidden=true
}
function replay(now){
 const at=clip[0].at+(now-playing)*.0009
 const frame=clip.find(p=>p.at>=at)||clip.at(-1)
 if(at>clip.at(-1).at+.32){stopReplay();return}
 c.drawImage(field,0,0,400,520)
 frame.r.forEach(p=>player(p,'#bd4837'))
 frame.a.forEach((p,i)=>{if(i===frame.owner&&!frame.flight){c.strokeStyle='#efff86';c.lineWidth=2;circle(p.x,p.y,17)}player(p,p.num===1?'#39585b':'#293e18',p.num)})
 if(frame.k.dive>0)drawHands(frame.k)
 player(frame.k,'#eab12a')
 $('clock').textContent=Math.max(0,20-frame.at/.9).toFixed(1);const {x,y}=frame.ball
 circle(x,y,6.7,'#22331f');circle(x,y,5.8,'white');circle(x,y,2.5,'#192713')
 c.fillStyle='#152d21ed';c.fillRect(31,449,88,29);txt('▶ REPLAY',75,464,13,'white')
}
// Set pieces use the same tap controls and keep both teams at seven.
function opening(){
 scenario=''
 if(n===0||lastSpecial||Math.random()>.28){lastSpecial=false;return A[0]}
 lastSpecial=true
 // In the last two stages keep the start deep and the box defended.
 const mode=n>=8?[1,2,4][Math.floor(Math.random()*3)]:(n+Math.floor(Math.random()*5))%5
 scenario=['코너킥','역습','골키퍼 빌드업','상대 진영 가로채기','3대2 찬스'][mode]
 let formations=[
 [[39,46,103,105,209,91,310,138,126,227,266,305],[88,69,152,129,234,138,277,92,194,201,313,249]],
 [[206,316,69,197,263,161,339,247,82,375,330,404],[134,147,277,211,106,300,264,380,158,364,302,304]],
 [[187,327,65,216,283,154,338,281,79,385,313,401],[137,271,235,252,102,150,250,96,264,349,174,370]],
 [[123,190,59,103,219,138,325,168,82,318,292,340],[182,189,127,108,272,121,237,269,74,260,324,312]],
 [[202,265,69,157,313,153,333,361,85,379,236,426],[131,126,256,149,101,316,269,323,179,361,311,388]]][mode]
 if(n>=8&&mode===1)formations[0][5]=191
 if(n>=8&&mode===4)formations[0]=[202,300,69,201,313,209,333,361,85,379,236,426]
 ;[A,R].forEach((team,j)=>formations[j].forEach((v,i)=>{
 let p=team[Math.floor(i/2)]
 if(i%2)p.y=p.base.y=v
 else p.x=p.base.x=mirror===1?v:400-v
 }))
 return mode===2?A[6]:A[0]
}
function recentRun(r){if(r)$('recent').textContent='최근 · '+r.name+' · '+(r.clear===10?'CLEAR':(r.clear+1)+'단계 도달')+' · '+r.tries+'회 도전 · 실패 '+r.loss.reduce((a,b)=>a+b,0)+'회'}
try{recentRun(JSON.parse(localStorage.getItem('seven-last')))}catch{}
board()
