// UI-facing contract helpers; source adapters own authorization, querying and aggregation.
export const ranges = Object.freeze({last5:300,last15:900,lastHour:3600,lastDay:86400,lastWeek:604800,lastMonth:2592000});
export const PAGE_SIZE = 50;
export const MAX_POINTS = 120;
export const WINDOW_SECONDS = 60;
export const metricKeys = ['requestCount','latency','successRate','errorRate','concurrency','capacity','traffic','cost'];
export const serviceKeys = ['compute','database','storage','queue','workflow','network'];
export function pageResult(result) {
  const rows = Array.isArray(result?.rows) ? result.rows.filter(x=>x && typeof x==='object').slice(0,PAGE_SIZE) : [];
  return {rows, nextCursor:typeof result?.nextCursor==='string' && result.nextCursor.length ? result.nextCursor : null};
}
export function catalogResult(result) {
  return (Array.isArray(result?.items)?result.items:[]).slice(0,200).filter(item=>item && typeof item.id==='string' && typeof item.label==='string').map(item=>({...item,metrics:(Array.isArray(item.metrics)?item.metrics:[]).slice(0,50).filter(m=>m && typeof m.id==='string' && typeof m.label==='string')}));
}
export function seriesResult(result,{from,to}) {
  return (Array.isArray(result?.points)?result.points:[]).slice(0,MAX_POINTS).filter(p=>
    p && typeof p.ts==='string' && Number.isFinite(Date.parse(p.ts)) && Date.parse(p.ts)>=from && Date.parse(p.ts)<=to &&
    (p.value===null || Number.isFinite(p.value))
  ).sort((a,b)=>Date.parse(a.ts)-Date.parse(b.ts));
}
export function selectCandidates(row) {
  // Eligible targets must be explicitly authorized/validated by the management service.
  return (Array.isArray(row?.candidates)?row.candidates:[]).slice(0,100).filter(p=>p&&typeof p.id==='string'&&typeof p.label==='string'&&p.eligible===true&&p.id!==row.activeProviderId);
}
export function queryRange(key, now=Date.now()) {
  return {from:now-(ranges[key]||ranges.lastHour)*1000,to:now};
}
