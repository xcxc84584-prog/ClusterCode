import { esc } from './components.mjs';

// Single chart renderer for both views. Use real timestamps and preserve gaps.
export function chartMarkup(points, range, kind, unit, locale, empty, width=720) {
  const w=Math.max(280,Math.min(720,width||720)),h=230,left=48,right=16,top=18,bottom=32,plotW=w-left-right,plotH=h-top-bottom;
  const finite=points.filter(p=>Number.isFinite(p.value));
  const low=Math.min(0,...finite.map(p=>p.value)),high=Math.max(0,...finite.map(p=>p.value));
  const min=low===high?0:low,max=low===high?1:high;
  const x=ts=>left+(Date.parse(ts)-range.from)/Math.max(1,range.to-range.from)*plotW;
  const y=v=>top+(max-v)/(max-min)*plotH;
  const num=new Intl.NumberFormat(locale,{notation:'compact',maximumFractionDigits:2});
  const date=new Intl.DateTimeFormat(locale,range.to-range.from>86400000?{month:'numeric',day:'numeric'}:{hour:'2-digit',minute:'2-digit'});
  let grid='';
  for(let i=0;i<=4;i++){
    const yy=top+i*plotH/4;
    grid+=`<path class="gridline" d="M${left} ${yy}H${w-right}"/>`;
    if(finite.length)grid+=`<text x="${left-7}" y="${yy+4}" text-anchor="end">${esc(num.format(max-i*(max-min)/4))}</text>`;
  }
  const ticks=w<400?2:4;
  for(let i=0;i<=ticks;i++){
    const xx=left+i*plotW/ticks;
    grid+=`<text x="${xx}" y="${h-8}" text-anchor="${i===0?'start':i===ticks?'end':'middle'}">${esc(date.format(range.from+i*(range.to-range.from)/ticks))}</text>`;
  }
  const title=p=>`<title>${esc(date.format(Date.parse(p.ts)))} · ${esc(num.format(p.value))} ${esc(unit||'')}</title>`;
  let marks='';
  if(kind==='bar'){
    const bw=Math.max(2,Math.min(24,plotW/Math.max(1,points.length)*.65));
    marks=finite.map(p=>`<rect class="bar" x="${Math.min(w-right-bw,Math.max(left,x(p.ts)-bw/2))}" y="${Math.min(y(p.value),y(0))}" width="${bw}" height="${Math.max(1,Math.abs(y(p.value)-y(0)))}">${title(p)}</rect>`).join('');
  } else {
    let d='',move=true;
    for(const p of points){
      if(p.value===null){move=true;continue;}
      d+=(move?'M':'L')+x(p.ts)+' '+y(p.value)+' ';move=false;
    }
    marks=`<path class="series" d="${d}"/>`+finite.map(p=>`<circle cx="${x(p.ts)}" cy="${y(p.value)}" r="2.8" fill="var(--accent)">${title(p)}</circle>`).join('');
  }
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(finite.length?unit||kind:empty)}">${grid}${marks}</svg>`+(finite.length?'':`<div class="chart-empty">${esc(empty)}</div>`);
}
