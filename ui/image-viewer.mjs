// Cluster New-o2 image viewer: bounded local decoder, fit/zoom/pan and browse.
// Local File handles replace its base64 transport. Never execute attachment SVG.
import {UI,$,esc,icon} from './components.mjs';
import {imageMime} from './attachment.mjs';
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
// Anchor the transform to the finger/mouse position instead of zooming the
// whole page or jumping to the centre during a two-finger gesture.
export function anchorImageZoom(base,next,from,to=from){
 const scale=Math.max(1,Math.min(8,next)),ratio=scale/base.scale;
 return {scale,x:to.x-(from.x-base.x)*ratio,y:to.y-(from.y-base.y)*ratio};
}
export function openImageViewer(files,initial,{t,back,logger}){
 if(!files.length||initial<0||initial>=files.length)return;
 let index=initial,generation=0,url='',closed=false,ready=false,pose={scale:1,x:0,y:0};
 const tool=(id,label,glyph)=>'<button type="button" id="'+id+'" title="'+esc(label)+'" aria-label="'+esc(label)+'">'+icon(glyph)+'</button>';
 UI.modal('<header class="image-header">'+tool('imageClose',t('close'),'close')+
  '<div class="image-meta"><strong id="imageName"></strong><small id="imageInfo"></small></div>'+tool('imageDownload',t('downloadMessage'),'download')+'</header>'+
  '<div id="imageStage" tabindex="0"><div class="image-holder"><img id="imageContent" draggable="false" alt="" hidden></div><span id="imageStatus" role="status"></span>'+
  (files.length>1?'<div class="image-navigation">'+tool('imagePrev',t('markdownPrevious'),'back')+tool('imageNext',t('markdownNext'),'arrow-right')+'</div>':'')+'</div>'+
  '<footer class="image-footer"><p id="imageHint" class="small"></p><div class="image-tools">'+tool('imageMinus',t('zoomOut'),'minus')+'<output id="imageFit">100%</output>'+tool('imagePlus',t('zoomIn'),'plus')+tool('imageReset',t('zoomReset'),'fit')+'</div></footer>',false,'modal-stage-image image-dialog');
 const stage=$('#imageStage'),img=$('#imageContent'),status=$('#imageStatus'),points=new Map();
 const name=$('#imageName'),info=$('#imageInfo'),hint=$('#imageHint'),minus=$('#imageMinus'),plus=$('#imagePlus'),reset=$('#imageReset'),readout=$('#imageFit'),prev=$('#imagePrev'),next=$('#imageNext');
 const revoke=()=>{if(url)URL.revokeObjectURL(url);url=''};
 let gesture=null,pinched=false;
 function cancelGesture(){for(const id of points.keys())if(stage.hasPointerCapture(id))stage.releasePointerCapture(id);points.clear();gesture=null;pinched=false}
 function paint(){
  if(ready){
   const fit=Math.min(stage.clientWidth/img.naturalWidth,stage.clientHeight/img.naturalHeight,1),w=img.naturalWidth*fit,h=img.naturalHeight*fit;
   const maxX=Math.max(0,(w*pose.scale-stage.clientWidth)/2),maxY=Math.max(0,(h*pose.scale-stage.clientHeight)/2);
   pose.x=Math.max(-maxX,Math.min(maxX,pose.x));pose.y=Math.max(-maxY,Math.min(maxY,pose.y));
   img.style.width=w+'px';img.style.height=h+'px';img.style.transform='translate3d('+pose.x+'px,'+pose.y+'px,0) scale('+pose.scale+')';
  }
  readout.textContent=Math.round(pose.scale*100)+'%';
  hint.textContent=ready?t(pose.scale>1?'imagePanHint':'imageBrowseHint'):'';
  minus.disabled=reset.disabled=!ready||pose.scale<=1;plus.disabled=!ready||pose.scale>=8;
  if(prev)prev.disabled=index===0;if(next)next.disabled=index===files.length-1;
 }
 const resize=new ResizeObserver(paint);resize.observe(stage);
 UI.onModalDispose(()=>{closed=true;generation++;resize.disconnect();cancelGesture();revoke()});
 async function show(i){
  if(i<0||i>=files.length)return;index=i;const file=files[i],token=++generation;
  cancelGesture();ready=false;revoke();img.hidden=true;img.removeAttribute('src');status.textContent=t('loading');pose={scale:1,x:0,y:0};
  name.textContent=file.name;name.title=file.name;info.textContent=(i+1)+' / '+files.length+' · '+(imageMime(file)==='image/png'?'PNG':'JPG');paint();
  try{
   const result=await validateImage(file);if(closed||token!==generation)return;
   url=URL.createObjectURL(result.blob);
   img.onload=()=>{if(closed||token!==generation)return;ready=true;img.hidden=false;status.textContent='';paint();logger?.emit('image.document.opened',{}, {outcome:'ok'})};
   img.onerror=()=>{if(closed||token!==generation)return;ready=false;revoke();status.textContent=t('imageUnavailable');paint();logger?.emit('image.document.opened',{}, {outcome:'failed'})};
   img.alt=file.name;img.src=url;
  }catch{if(!closed&&token===generation){status.textContent=t('imageUnavailable');logger?.emit('image.document.opened',{}, {outcome:'failed'})}}
 }
 const relative=e=>{const r=stage.getBoundingClientRect();return{x:e.clientX-r.left-r.width/2,y:e.clientY-r.top-r.height/2}};
 function zoom(value,point={x:0,y:0}){if(!ready)return;pose=anchorImageZoom(pose,value,point);paint()}
 if(prev)prev.onclick=()=>show(index-1);if(next)next.onclick=()=>show(index+1);
 plus.onclick=()=>zoom(pose.scale*1.25);minus.onclick=()=>zoom(pose.scale/1.25);reset.onclick=()=>zoom(1);
 $('#imageDownload').onclick=()=>downloadLocal(files[index].file,files[index].name);
 $('#imageClose').onclick=()=>back?back():UI.close();
 stage.onwheel=e=>{e.preventDefault();zoom(pose.scale*(e.deltaY<0?1.15:1/1.15),relative(e))};
 stage.onkeydown=e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();show(index+(e.key==='ArrowLeft'?-1:1))}};
 stage.ondblclick=e=>zoom(pose.scale===1?2:1,relative(e));
 function pair(){const [a,b]=points.values();return{mid:{x:(a.x+b.x)/2,y:(a.y+b.y)/2},distance:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))}}
 stage.onpointerdown=e=>{
  if(!ready||e.button!==0||points.size>=2||e.target.closest('button'))return;
  e.preventDefault();stage.setPointerCapture(e.pointerId);const p=relative(e);points.set(e.pointerId,p);
  if(points.size===2){pinched=true;gesture={...pair(),pose:{...pose}}}
  else{pinched=false;gesture={start:p,pose:{...pose}}}
 };
 stage.onpointermove=e=>{
  if(!points.has(e.pointerId))return;const p=relative(e);points.set(e.pointerId,p);
  if(points.size===2){const q=pair();pose=anchorImageZoom(gesture.pose,gesture.pose.scale*q.distance/gesture.distance,gesture.mid,q.mid);paint()}
  else if(pose.scale>1&&gesture.start){pose={...gesture.pose,x:gesture.pose.x+p.x-gesture.start.x,y:gesture.pose.y+p.y-gesture.start.y};paint()}
 };
 stage.onpointerup=e=>{
  if(!points.has(e.pointerId))return;const p=relative(e);points.delete(e.pointerId);
  if(points.size===1){gesture={start:[...points.values()][0],pose:{...pose}};return}
  if(!pinched&&pose.scale===1&&gesture?.start&&Math.abs(p.x-gesture.start.x)>55&&Math.abs(p.y-gesture.start.y)<80)show(index+(p.x<gesture.start.x?1:-1));
  gesture=null;
 };
 stage.onpointercancel=cancelGesture;
 void show(initial);stage.focus({preventScroll:true});
}
