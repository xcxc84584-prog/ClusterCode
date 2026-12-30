// Adapted from BVnote-v4, main 0602147.
import {svgRanges} from './markdown-svg.mjs';
import {mathBoundary} from './markdown-math.mjs';
export function isMarkdown(r){if(r?.kind!=="file")return false;const name=String(r.name||"").normalize("NFKC").replace(/[\u200B-\u200D\uFEFF]/g,"").trim();const mime=String(r.mime||"").split(";")[0].trim().toLowerCase();return /\.(md|markdown|mdown|mkd|mkdn|mdtxt)(?:\.txt)?$/i.test(name)||["text/markdown","text/x-markdown","application/markdown","application/x-markdown"].includes(mime)}
export function canReadText(r){return r?.kind==="file"&&(/^(text\/plain|application\/octet-stream)?$/i.test(String(r.mime||"").split(";")[0].trim())&&/\.(txt|text)$/i.test(String(r.name||"").trim())||/^text\/plain(?:;|$)/i.test(String(r.mime||"").trim()))}
export function indexMarkdown(text){
 text=text.replace(/\r\n|\r/g,"\n");const lines=text.split("\n"),blocks=[],headings=[],svg=svgRanges(text);let start=0,fence=null,math=null,offset=0,svgIndex=0;
 function flush(end){if(end<=start)return;blocks.push({start:start+1,end,source:lines.slice(start,end).join("\n")});start=end}
 for(let i=0;i<lines.length;i++){const line=lines[i],lineStart=offset;offset+=line.length+1;while(svgIndex<svg.length&&svg[svgIndex].end<=lineStart)svgIndex++;let lastSvg=svgIndex;while(lastSvg+1<svg.length&&svg[lastSvg+1].start<offset)lastSvg++;const range=svg[svgIndex],inSvg=!!range&&range.start<offset&&range.end>lineStart,continuesSvg=inSvg&&svg[lastSvg].end>offset-1;const f=inSvg?null:line.match(/^ {0,3}(`{3,}|~{3,})/);
 if(f){if(!fence)fence=f[1];else if(f[1][0]===fence[0]&&f[1].length>=fence.length&&/^ {0,3}(`{3,}|~{3,})\s*$/.test(line))fence=null}
 if(!fence&&!f&&!math&&!inSvg){const h=line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);if(h){flush(i);headings.push({line:i+1,level:h[1].length,title:h[2],block:blocks.length})}}
 if(!fence&&!f&&!inSvg)math=mathBoundary(line,math);if(!fence&&!math&&!continuesSvg&&i-start+1>=80&&(line.trim()===""||i-start+1>=80*4))flush(i+1);
 }flush(lines.length);return {blocks,headings,total:lines.length}
}
export function blockAtLine(blocks,line){let lo=0,hi=blocks.length;while(lo<hi){const m=(lo+hi)>>1;if(blocks[m].end<line)lo=m+1;else hi=m}return Math.min(lo,Math.max(0,blocks.length-1))}
export function findMarkdown(blocks,query){const q=query.toLocaleLowerCase(),out=[];if(!q)return out;for(let i=0;i<blocks.length;i++){const s=blocks[i].source.toLocaleLowerCase();let pos=0;while((pos=s.indexOf(q,pos))!==-1){out.push({block:i,offset:pos});pos+=q.length}}return out}
