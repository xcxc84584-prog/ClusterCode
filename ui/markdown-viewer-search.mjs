// Search visible text runs, including words separated by inline Markdown
// formatting. DOM offsets are retained (no case-folded-string offset drift).
const block='p,h1,h2,h3,h4,h5,h6,li,td,th,pre,blockquote,div,article,details,summary';
const omitted='button,.mdCopyBar,.katex,.mdMathDisplay,svg,math';
const LIMIT=10000;
const literal=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

export function scanDocumentMatches(body,source,query,raw){
 const matches=[];let truncated=false;
 const value=query.trim();if(!value)return {matches,truncated};
 const re=new RegExp(literal(value),'giu');
 if(raw){
  for(const m of source.matchAll(re)){if(matches.length>=LIMIT){truncated=true;break}matches.push([m.index,m.index+m[0].length]);}
  return {matches,truncated};
 }
 const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
 let run=[],parent=null,offset=0;
 function flush(){
  if(!run.length)return;
  const text=run.map(x=>x.node.data).join(''),parts=new Map();let i=0;
  for(const m of text.matchAll(re)){
   if(matches.length>=LIMIT){truncated=true;break}
   const end=m.index+m[0].length,group=[];matches.push(group);
   while(i<run.length&&run[i].end<=m.index)i++;
   for(let j=i;j<run.length&&run[j].start<end;j++){
    const {node,start,end:nodeEnd}=run[j],from=Math.max(0,m.index-start),to=Math.min(end,nodeEnd)-start;
    if(to<=from)continue;
    const entries=parts.get(node)||[];entries.push({from,to,group});parts.set(node,entries);
   }
  }
  for(const [node,entries] of parts){
   const fragment=document.createDocumentFragment();let at=0;
   for(const {from,to,group} of entries){
    fragment.append(node.data.slice(at,from));const mark=document.createElement('mark');mark.className='md-match';mark.textContent=node.data.slice(from,to);fragment.append(mark);group.push(mark);at=to;
   }
   fragment.append(node.data.slice(at));node.replaceWith(fragment);
  }
  run=[];offset=0;
 }
 // Collect before mutating the DOM so TreeWalker doesn't lose its position.
 const nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
 for(const node of nodes){
  const el=node.parentElement,skip=el.closest(omitted),host=el.closest(block)||body;
  if(skip||host!==parent){flush();if(truncated)break;parent=skip?null:host;}
  if(skip||!node.data)continue;
  run.push({node,start:offset,end:offset+node.data.length});offset+=node.data.length;
 }
 if(!truncated)flush();
 return {matches,truncated};
}
export function clearDocumentMatches(body){
 const parents=new Set();
 for(const mark of body.querySelectorAll('mark.md-match')){parents.add(mark.parentNode);mark.replaceWith(document.createTextNode(mark.textContent))}
 for(const parent of parents)parent.normalize();
}
