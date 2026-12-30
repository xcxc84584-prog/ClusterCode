// Cluster New-o2 image viewer: bounded local decoder, fit/zoom/pan and browse.
// Local File handles replace its base64 transport. Never execute attachment SVG.
import {UI,$,esc,icon} from './components.mjs';
import {imageMime,attachmentSize} from './attachment.mjs';
import {downloadLocal} from './message-ui.mjs';

const MAX_FILE=20*1024*1024, MAX_PIXELS=24000000;
export async function validateImage(file){
 const mime=imageMime(file), blob=file.file;
 if(!mime||!blob||blob.size<=0||blob.size>MAX_FILE)throw Error('INVALID_IMAGE');
 const b=new Uint8Array(await blob.slice(0,mime==='image/png'?33:384*1024).arrayBuffer());
 let w=0,h=0;
 if(mime==='image/png'){
  const signature=[137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82];
  if(b.length<33||!signature.every((v,i)=>b[i]===v))throw Error('INVALID_IMAGE');
  const dv=new DataView(b.buffer);w=dv.getUint32(16);h=dv.getUint32(20);
 }else{
  if(b[0]!==255||b[1]!==216)throw Error('INVALID_IMAGE');
  for(let i=2;i+3<b.length;){
   if(b[i++]!==255)break;while(b[i]===255)i++;const tag=b[i++],n=b[i]*256+b[i+1];
   if(!tag||tag===218||tag===217||n<2||i+n>b.length)break;
   if(tag>=192&&tag<=207&&![196,200,204].includes(tag)&&n>=8){h=b[i+3]*256+b[i+4];w=b[i+5]*256+b[i+6];break}i+=n;
  }
 }
 if(!w||!h||w>16384||h>16384||w*h>MAX_PIXELS)throw Error('INVALID_IMAGE');
 return {blob:blob.slice(0,blob.size,mime),width:w,height:h};
}
export function openImageViewer(files,initial,{t,locale,back,logger}){
 let index=initial, generation=0, url='', closed=false, scale=1,x=0,y=0;
 const tool=(id,label,content)=>'<button type="button" id="'+id+'" title="'+esc(label)+'" aria-label="'+esc(label)+'">'+content+'</button>';
 UI.modal(UI.title('<span id="imageName"></span>',(back?tool('imageBack',t('toolBack'),icon('back')):'')+tool('imageDownload',t('downloadMessage'),icon('download')))+
 '<div id="imageStage" tabindex="0"><img id="imageContent" alt="" hidden><span id="imageStatus" role="status"></span></div><div class="image-tools">'+tool('imagePrev',t('markdownPrevious'),'‹')+tool('imageMinus',t('zoomOut'),'−')+tool('imageFit',t('zoomReset'),'100%')+tool('imagePlus',t('zoomIn'),'+')+tool('imageNext',t('markdownNext'),'›')+'</div><p id="imageInfo" class="small"></p>',false,'modal-stage-image image-dialog');
 const stage=$('#imageStage'),img=$('#imageContent'),status=$('#imageStatus'),points=new Map();
 const revoke=()=>{if(url)URL.revokeObjectURL(url);url=''};
 UI.onModalDispose(()=>{closed=true;generation++;revoke();});
 function paint(){
  const maxX=Math.max(0,(img.clientWidth*scale-stage.clientWidth)/2),maxY=Math.max(0,(img.clientHeight*scale-stage.clientHeight)/2);
  x=Math.max(-maxX,Math.min(maxX,x));y=Math.max(-maxY,Math.min(maxY,y));
  img.style.transform='translate('+x+'px,'+y+'px) scale('+scale+')';
  $('#imageFit').textContent=Math.round(scale*100)+'%';
 }
 function zoom(next){scale=Math.max(1,Math.min(8,next));paint()}
 async function show(i){
  if(i<0||i>=files.length)return;index=i;const file=files[i],token=++generation;
  revoke();img.hidden=true;img.removeAttribute('src');status.textContent=t('loading');scale=1;x=y=0;
  $('#imageName').textContent=file.name;$('#imageInfo').textContent=(i+1)+' / '+files.length+' · '+attachmentSize(file.file.size,locale);
  $('#imagePrev').disabled=i===0;$('#imageNext').disabled=i===files.length-1;paint();
  try{
   const result=await validateImage(file);if(closed||token!==generation)return;
   url=URL.createObjectURL(result.blob);
   img.onload=()=>{if(closed||token!==generation)return;img.hidden=false;status.textContent='';paint();logger?.emit('image.document.opened',{}, {outcome:'ok'})};
   img.onerror=()=>{if(closed||token!==generation)return;revoke();status.textContent=t('imageUnavailable');logger?.emit('image.document.opened',{}, {outcome:'failed'})};
   img.alt=file.name;img.src=url;
  }catch{if(!closed&&token===generation){status.textContent=t('imageUnavailable');logger?.emit('image.document.opened',{}, {outcome:'failed'})}}
 }
 $('#imagePrev').onclick=()=>show(index-1);$('#imageNext').onclick=()=>show(index+1);
 $('#imagePlus').onclick=()=>zoom(scale*1.25);$('#imageMinus').onclick=()=>zoom(scale/1.25);$('#imageFit').onclick=()=>{x=y=0;zoom(1)};
 $('#imageDownload').onclick=()=>downloadLocal(files[index].file,files[index].name);
 if(back)$('#imageBack').onclick=back;
 stage.onwheel=e=>{e.preventDefault();zoom(scale*(e.deltaY<0?1.15:1/1.15))};
 stage.onkeydown=e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();show(index+(e.key==='ArrowLeft'?-1:1))}};
 stage.ondblclick=()=>zoom(scale===1?2:1);
 let start=null,pinch=false;
 const distance=()=>{const [a,b]=points.values();return Math.hypot(a.x-b.x,a.y-b.y)};
 stage.onpointerdown=e=>{stage.setPointerCapture(e.pointerId);points.set(e.pointerId,{x:e.clientX,y:e.clientY});if(points.size===1){start={x:e.clientX,y:e.clientY};pinch=false}else pinch=true};
 stage.onpointermove=e=>{const old=points.get(e.pointerId);if(!old)return;const before=points.size===2?distance():0;points.set(e.pointerId,{x:e.clientX,y:e.clientY});if(before)zoom(scale*distance()/before);else if(scale>1){x+=e.clientX-old.x;y+=e.clientY-old.y;paint()}};
 stage.onpointerup=e=>{points.delete(e.pointerId);if(!points.size&&!pinch&&scale===1&&start&&Math.abs(e.clientX-start.x)>55&&Math.abs(e.clientY-start.y)<80)show(index+(e.clientX<start.x?1:-1))};
 stage.onpointercancel=e=>{points.delete(e.pointerId);pinch=true};
 void show(initial);
}
