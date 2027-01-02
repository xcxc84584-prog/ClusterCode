import {esc,icon} from './components.mjs';
import {isMarkdown} from './markdown-index.mjs';

const ext=f=>String(f.name||'').match(/\.([a-z0-9]{1,10})$/i)?.[1].toUpperCase()||'';
const tones={PDF:'red',DOC:'blue',DOCX:'blue',XLS:'green',XLSX:'green',CSV:'green',PPT:'orange',PPTX:'orange',HTML:'orange',HTM:'orange',MD:'purple',MARKDOWN:'purple',ZIP:'gold',RAR:'gold','7Z':'gold',PNG:'blue',JPG:'blue',JPEG:'blue',GIF:'blue',WEBP:'blue',SVG:'purple'};
export function attachmentKind(f){
 const name=f.name, mime=f.file?.type||f.type||'';
 if(f.documentPath||isMarkdown({kind:'file',name,mime}))return 'markdown';
 if(imageMime(f))return 'image';
 return 'download';
}
export function imageMime(f){
 const type=f.file?.type||f.type||'', e=ext(f), mime=e==='PNG'?'image/png':e==='JPG'||e==='JPEG'?'image/jpeg':'';
 return mime&&(!type||type==='application/octet-stream'||type===mime)?mime:'';
}
export function attachmentSize(bytes,locale){
 const unit=bytes>=1048576?'MB':bytes>=1024?'KB':'B';
 return new Intl.NumberFormat(locale,{maximumFractionDigits:2}).format(bytes/(unit==='MB'?1048576:unit==='KB'?1024:1))+' '+unit;
}
export const fileSize=f=>f.size??f.file?.size??0;
export const totalBytes=files=>files.reduce((n,f)=>n+fileSize(f),0);
export function fileBadge(f){
 const e=attachmentKind(f)==='markdown'?'MD':ext(f), label=e.length<=4&&e?e:'FILE';
 return '<span class="file-badge" data-tone="'+(tones[e]||'slate')+'" aria-hidden="true">'+esc(label)+'</span>';
}
export function attachmentContent(f,locale){
 return fileBadge(f)+'<span class="attachment-meta"><strong>'+esc(f.name)+'</strong><small>'+attachmentSize(fileSize(f),locale)+'</small></span>';
}
export function attachmentGroup(files,t,locale,action){
 const summary=t('attachmentCount').replace('{n}',String(files.length))+' · '+attachmentSize(totalBytes(files),locale);
 return '<button type="button" class="attachment-group" data-act="'+esc(action)+'" aria-haspopup="dialog" title="'+esc(summary)+'">'+icon('stack')+'<span class="attachment-meta"><strong>'+esc(t('attachmentLabel'))+'</strong><small>'+esc(summary)+'</small></span>'+icon('chevron')+'</button>';
}
export function attachmentRow(f,t,locale,action,preview=false){
 return '<button type="button" class="attachment-hit'+(preview?' attachment-image':'')+'" data-act="'+esc(action)+'" data-file-operation="'+esc(f.id)+'" title="'+esc(f.name)+'">'+(preview?'<img data-preview="'+esc(f.id)+'" alt="">':'')+attachmentContent(f,locale)+'</button>';
}
