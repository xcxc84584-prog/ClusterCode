import { esc } from './components.mjs';
const fmt=value=>new Intl.NumberFormat(undefined,{notation:'compact',maximumFractionDigits:2}).format(value);
const time=value=>new Date(value).toLocaleString(undefined,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const shorten=(v,n)=>String(v).length>n?String(v).slice(0,n-1)+'…':String(v);
export function plotMarkup(w,width=320,height=160){
  width=Math.max(180,Math.min(1100,width||320));height=Math.max(100,Math.min(700,height||160));
  const left=width<260?37:49,right=12,top=12,bottom=29,pw=width-left-right,ph=height-top-bottom;
  const pts=w.points||[],finite=pts.filter(p=>Number.isFinite(p.y)),category=w.xKind==='category';
  const categories=category?[...new Set(pts.map(p=>p.x))]:[];
  const rawX=category?[]:pts.map(p=>p.x);
  const minX=rawX.length?Math.min(...rawX):0,maxX=rawX.length?Math.max(...rawX):1;
  const minY=Math.min(0,...finite.map(p=>p.y)),maxY=Math.max(0,...finite.map(p=>p.y));
  const x=v=>category?left+(categories.indexOf(v)+.5)/Math.max(1,categories.length)*pw:maxX===minX?left+pw/2:left+(v-minX)/(maxX-minX)*pw;
  const y=v=>maxY===minY?top+ph:top+(maxY-v)/(maxY-minY)*ph;
  const xLabel=v=>category?shorten(v,width<260?7:14):w.xKind==='time'?time(v):fmt(v);
  let grid='',marks='';
  for(let i=0;i<=3;i++){
    const yy=top+ph*i/3;
    grid+=`<path d="M${left} ${yy}H${width-right}" stroke="var(--line)" fill="none"/>`;
    if(finite.length)grid+=`<text x="${left-4}" y="${yy+3}" text-anchor="end">${esc(fmt(maxY-(maxY-minY)*i/3))}</text>`;
  }
  if(finite.length){
    const ticks=category?categories.filter((_,i)=>i%Math.max(1,Math.ceil(categories.length/(width<260?2:4)))===0):minX===maxX?[minX]:[minX,(minX+maxX)/2,maxX];
    grid+=ticks.map((v,i)=>`<text x="${x(v)}" y="${height-8}" text-anchor="${category||ticks.length===1?'middle':i===0?'start':i===ticks.length-1?'end':'middle'}">${esc(xLabel(v))}</text>`).join('');
    const title=p=>`<title>${esc(xLabel(p.x))}: ${esc(fmt(p.y))} ${esc(w.yUnit||'')}</title>`;
    if(w.type==='bar'){
      const barWidth=Math.max(1,Math.min(28,pw/Math.max(1,category?categories.length:pts.length)*.7));
      marks=finite.map(p=>`<rect x="${Math.max(left,Math.min(width-right-barWidth,x(p.x)-barWidth/2))}" y="${Math.min(y(0),y(p.y))}" width="${barWidth}" height="${Math.abs(y(p.y)-y(0))}" fill="var(--accent)">${title(p)}</rect>`).join('');
    }else{
      if(w.type==='line'){
        let d='',move=true;
        for(const p of pts){if(!Number.isFinite(p.y)){move=true;continue;}d+=(move?'M':'L')+x(p.x)+' '+y(p.y)+' ';move=false;}
        marks=`<path d="${d}" stroke="var(--accent)" stroke-width="1.6" fill="none"/>`;
      }
      marks+=finite.map(p=>`<circle cx="${x(p.x)}" cy="${y(p.y)}" r="2.5" fill="var(--accent)">${title(p)}</circle>`).join('');
    }
  }
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc((w.x||'?')+' × '+(w.y||'?'))}" style="font-size:10px;fill:var(--muted)">${grid}${marks}</svg>`;
}
