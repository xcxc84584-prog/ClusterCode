import {createHash} from 'node:crypto';
import {fail} from '../../contracts/primitives.mjs';

export const HOUR=3600000;
const maxWindow=31*24*HOUR;
const labels={trace:'traceId',event:'event',id:'id',model:'model',api:'api',owner:'owner',outcome:'outcome',principaltype:'principalType',level:'level'};
const validTag=/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
export function filters(args){
  const pairs=Object.entries(labels).filter(([k])=>args[k]!==undefined).map(([k,v])=>[v,args[k]]);
  for(const item of args.tag??[]){
    const n=item.indexOf('='),key=item.slice(0,n),value=item.slice(n+1);
    if(n<1||!validTag.test(key)||!value)fail('INVALID_FILTER','Use exact Tag key=value.');
    pairs.push([key,value]);
  }
  const search=args.search?.toLowerCase();
  return row=>(args.user===undefined||row.principalId===args.user||row.actor===args.user)&&pairs.every(([key,value])=>Object.hasOwn(row,key)&&['string','number','boolean'].includes(typeof row[key])&&String(row[key])===value)&&(!search||['event','api','model','id','traceId','owner'].some(k=>typeof row[k]==='string'&&row[k].toLowerCase().includes(search)));
}
export function pageLimit(limit=20){
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('INVALID_LIMIT','Limit must be 1–100.');
  return limit;
}
function timestamp(value,now,zone){
  const short=/^(\d{1,2})m(\d{1,2})d(?:T(\d{2}):(\d{2}))?$/.exec(value);
  const offset=/^([+-])(\d{2}):(\d{2})$/.exec(zone);
  if(!offset||+offset[2]>14||+offset[3]>59||(+offset[2]===14&&+offset[3]))fail('INVALID_TIME_RANGE','Timezone must be an explicit UTC offset.');
  let iso=value;
  if(short){
    const shift=(offset[1]==='-'?-1:1)*(+offset[2]*60 + +offset[3])*60000;
    const year=new Date(now+shift).getUTCFullYear(),m=short[1].padStart(2,'0'),d=short[2].padStart(2,'0');
    iso=year+'-'+m+'-'+d+'T'+(short[3]??'00')+':'+(short[4]??'00')+':00'+zone;
  }
  const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(iso);
  if(!match)fail('INVALID_TIME_RANGE','Use ISO 8601 with timezone or 12m10d[T12:00].');
  const [,y,m,d,h,min,sec='00',tz]=match;
  const tzMatch=/^[+-](\d{2}):(\d{2})$/.exec(tz);
  const local=new Date(Date.UTC(+y,+m-1,+d,+h,+min,+sec));
  const time=Date.parse(iso);
  if(+y<1970||local.getUTCFullYear()!==+y||local.getUTCMonth()!==+m-1||local.getUTCDate()!==+d||+h>23||+min>59||+sec>59||!Number.isFinite(time)||(tzMatch&&(+tzMatch[1]>14||+tzMatch[2]>59||(+tzMatch[1]===14&&+tzMatch[2]))))fail('INVALID_TIME_RANGE','Invalid calendar date or time.');
  return time;
}
export function range(args,now){
  const {at,from,to,window,timezone='+08:00'}=args;
  if((from!==undefined||to!==undefined)&&(from===undefined||to===undefined||at!==undefined||window!==undefined))fail('INVALID_TIME_RANGE','Use From and To together, or At and Window.');
  let start,end;
  if(from!==undefined){start=timestamp(from,now,timezone);end=timestamp(to,now,timezone);}
  else{
    end=at===undefined?now:timestamp(at,now,timezone);
    const span=/^(\d{1,5})(m|h|d)$/.exec(window??'24h');
    if(!span)fail('INVALID_TIME_RANGE','Window must be a duration such as 12h.');
    start=end-Number(span[1])*({m:60000,h:HOUR,d:24*HOUR}[span[2]]);
  }
  if(!validRange(start,end))fail('INVALID_TIME_RANGE','Range must be positive and at most 31 days.');
  return {start,end};
}
export const validRange=(start,end)=>Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>start&&end-start<=maxWindow&&end<=8640000000000000;
export function fingerprint(args){
  const {cursor,limit,...rest}=args;
  return createHash('sha256').update(JSON.stringify(Object.entries(rest).sort(([a],[b])=>a.localeCompare(b)))).digest('hex').slice(0,24);
}
export function parseCursor(value,signature){
  try{
    if(typeof value!=='string'||value.length>512||!/^[A-Za-z0-9_-]+$/.test(value))throw Error();
    const c=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if(c.v!==1||c.sig!==signature||!validRange(c.start,c.end)||!Number.isSafeInteger(c.hour)||c.hour<Math.floor(c.start/HOUR)||c.hour>Math.floor((c.end-1)/HOUR)||!(c.offset===null||Number.isSafeInteger(c.offset)&&c.offset>=0)||!Number.isSafeInteger(c.skip)||c.skip<0||c.skip>128||!Number.isSafeInteger(c.cutoff))throw Error();
    return c;
  }catch{fail('INVALID_CURSOR','Cursor is invalid or query filters changed.');}
}
export const encodeCursor=c=>Buffer.from(JSON.stringify(c)).toString('base64url');
