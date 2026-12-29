import { createDataRegistry, compatibleType, defaultType, normalizePoints, MAX_POINTS, RANGES, TYPES, fail } from './diagnosis-data.mjs';
export { RANGES,TYPES };

export function autoPlacements(count){
  if(count<1||count>9)return [];
  const rows=({1:[1],2:[2],3:[3],4:[2,2],5:[3,2],6:[3,3],7:[3,2,2],8:[3,3,2],9:[3,3,3]})[count];
  return rows.flatMap((n,i)=>Array.from({length:n},(_,j)=>({row:i+1,col:j*(6/n)+1,rows:1,cols:6/n})));
}
const overlaps=(a,b)=>a.row<b.row+b.rows&&b.row<a.row+a.rows&&a.col<b.col+b.cols&&b.col<a.col+a.cols;
const valid=p=>[p.row,p.col,p.rows,p.cols].every(Number.isInteger)&&p.row>=1&&p.col>=1&&p.rows>=1&&p.cols>=1&&p.row+p.rows<=4&&p.col+p.cols<=4;
export function createWindows({source=null,onChange=()=>{},dataDefinitions}={}){
  const data=createDataRegistry(dataDefinitions);
  const windows=new Map(),requests=new Map();
  let mode='auto',disposed=false;
  const notify=()=>{if(!disposed)onChange(snapshot());};
  function snapshot(){
    const all=[...windows.values()].sort((a,b)=>a.id-b.id),placements=autoPlacements(all.length);
    return {mode,windows:all.map((w,i)=>({...w,placement:mode==='auto'?placements[i]:{...w.placement},points:[...w.points]}))};
  }
  function abort(id){requests.get(id)?.abort();requests.delete(id);}
  const find=id=>{const w=windows.get(id);if(!w)fail('WINDOW_NOT_FOUND',String(id));return w;};
  function freeCell(){
    for(let row=1;row<=3;row++)for(let col=1;col<=3;col++){
      const p={row,col,rows:1,cols:1};
      if(![...windows.values()].some(w=>overlaps(w.placement,p)))return p;
    }
    fail('LAYOUT_FULL','No free cell in custom grid.');
  }
  function create(id){
    if(windows.size>=9)fail('WINDOW_LIMIT','Maximum 9 chart windows.');
    id??=Array.from({length:9},(_,i)=>i+1).find(i=>!windows.has(i));
    if(!Number.isInteger(id)||id<1||id>9)fail('INVALID_ID','Window ID must be 1–9.');
    if(windows.has(id))fail('WINDOW_EXISTS',String(id));
    const placement=mode==='custom'?freeCell():{row:1,col:1,rows:1,cols:1};
    windows.set(id,{id,x:null,y:null,type:'line',range:'24h',placement,points:[],status:'unconfigured'});
    notify();return 'Created chart '+id;
  }
  function remove(id){find(id);abort(id);windows.delete(id);notify();return 'Deleted chart '+id;}
  function clear(){for(const id of windows.keys())abort(id);windows.clear();notify();return 'Cleared chart windows.';}
  function setLayout(next){
    if(!['auto','custom'].includes(next))fail('INVALID_LAYOUT',next);
    if(next==='custom'&&mode!=='custom'){
      [...windows.values()].sort((a,b)=>a.id-b.id).forEach((w,i)=>w.placement={row:Math.floor(i/3)+1,col:i%3+1,rows:1,cols:1});
    }
    mode=next;notify();return 'Layout: '+mode;
  }
  function position(id,change){
    const w=find(id);if(mode!=='custom')fail('LAYOUT_MODE','Set custom layout first.');
    const p={...w.placement,...change};
    if(!valid(p))fail('LAYOUT_BOUNDS','Position must fit the 3 × 3 grid.');
    if([...windows.values()].some(other=>other.id!==id&&overlaps(other.placement,p)))fail('LAYOUT_OVERLAP','Window overlaps another chart.');
    w.placement=p;notify();return 'Updated chart '+id+' placement.';
  }
  async function refresh(id){
    const w=find(id);abort(id);w.points=[];
    if(!w.x||!w.y){w.status='unconfigured';notify();return;}
    let pair;try{pair=data.pair(w.x,w.y);}catch{w.status='incompatible';notify();return;}
    if(typeof source?.query!=='function'){w.status='offline';notify();return;}
    const controller=new AbortController();requests.set(id,controller);
    w.status='loading';notify();
    try{
      const result=await source.query({dataset:pair.dataset,grain:pair.grain,x:pair.x.id,y:pair.y.id,range:w.range,maxPoints:MAX_POINTS},{signal:controller.signal});
      if(controller.signal.aborted||disposed||requests.get(id)!==controller)return;
      w.points=normalizePoints(result,pair);w.status=w.points.some(p=>Number.isFinite(p.y))?'ready':'empty';
    }catch{if(controller.signal.aborted||disposed||requests.get(id)!==controller)return;w.status='error';}
    finally{if(requests.get(id)===controller){requests.delete(id);notify();}}
  }
  function setAxes(id,x,y){
    const w=find(id),pair=data.pair(x,y);
    w.x=pair.x.id;w.y=pair.y.id;
    w.type=defaultType(pair);w.xKind=pair.x.kind;w.xUnit=pair.x.unit;w.yUnit=pair.y.unit;
    void refresh(id);return 'Chart '+id+': X='+w.x+' Y='+w.y+' ('+w.type+')';
  }
  function setType(id,type){
    const w=find(id),pair=w.x&&w.y?data.pair(w.x,w.y):null;
    if(!compatibleType(type,pair))fail('INCOMPATIBLE_CHART',type);
    w.type=type;notify();return 'Chart '+id+' type: '+type;
  }
  function setRange(id,range){
    const w=find(id);if(!RANGES.includes(range))fail('INVALID_RANGE',range);
    w.range=range;void refresh(id);return 'Chart '+id+' range: '+range;
  }
  async function query(x,y,range,signal){
    const pair=data.pair(x,y);
    if(typeof source?.query!=='function')fail('SOURCE_UNAVAILABLE','No management data source connected.');
    const result=await source.query({dataset:pair.dataset,grain:pair.grain,x:pair.x.id,y:pair.y.id,range,maxPoints:MAX_POINTS},{signal});
    return {x:pair.x.id,y:pair.y.id,unit:pair.y.unit,points:normalizePoints(result,pair)};
  }
  function unregisterData(id){ // remove only via the registration disposer; invalidate dependent windows
    for(const w of windows.values())if(w.x===id||w.y===id)void refresh(w.id);
  }
  return {snapshot,create,remove,clear,setLayout,position,setAxes,setType,setRange,refresh,query,
    listData:data.list,pair:data.pair,compatible:data.compatible,
    registerData(def){const dispose=data.register(def);return ()=>{dispose();unregisterData(def.id.toLowerCase());};},
    dispose(){disposed=true;for(const id of requests.keys())abort(id);}
  };
}
