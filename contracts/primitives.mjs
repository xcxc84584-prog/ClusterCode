import {createHash} from 'node:crypto';
export const fail = (code, message) => { throw Object.assign(new Error(message), {code}); };
const idPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const unique = values => [...new Set(values)];
export function exactIds(value) {
  const ids = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  if (!ids.length || ids.length > 100 || !ids.every(id=>typeof id==='string' && idPattern.test(id))) fail('INVALID_TARGET','Use 1–100 exact API IDs.');
  return unique(ids);
}
export function paginate(rows, {limit=20,cursor}={}, stamp='') {
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)fail('INVALID_LIMIT','Limit must be 1–100.');
  const signature=createHash('sha256').update(JSON.stringify([stamp,rows.map(r=>r.id)])).digest('hex').slice(0,16);
  let offset=0;
  if(cursor!==undefined){
    if(typeof cursor!=='string'||!/^\d{1,9}:[a-f0-9]{16}$/.test(cursor))fail('INVALID_CURSOR','Invalid cursor.');
    const [position,version]=cursor.split(':');
    offset=Number(position);
    if(version!==signature||offset>rows.length)fail('STALE_CURSOR','Refresh the list.');
  }
  return {items:rows.slice(offset,offset+limit),total:rows.length,nextCursor:offset+limit<rows.length? (offset+limit)+':'+signature:null};
}
