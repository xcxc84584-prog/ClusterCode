// Mounted controls are trusted UI, added after sanitization and never cached
// with the content. Copy only the displayed block; source messages stay intact.
import {decodeSvgData} from './markdown-svg.mjs';

function inlineMarkdown(node) {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1 || node.classList.contains('mdCopyBar')) return '';
  if (node.classList.contains('mdMath')) {
    const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    return tex == null ? node.textContent : '$'+tex+'$';
  }
  const inner = () => [...node.childNodes].map(inlineMarkdown).join('');
  switch (node.tagName) {
    case 'BR': return '<br>';
    case 'STRONG': case 'B': return '**'+inner()+'**';
    case 'EM': case 'I': return '*'+inner()+'*';
    case 'S': case 'DEL': case 'STRIKE': return '~~'+inner()+'~~';
    case 'CODE': {
      const text = node.textContent, fence = '`'.repeat(1+(text.match(/`+/g)||[]).reduce((max,run)=>Math.max(max,run.length),0));
      const pad = /^`|`$/.test(text) ? ' ' : '';
      return fence+pad+text+pad+fence;
    }
    case 'A': {
      const href=node.getAttribute('href');return href?'['+inner()+'](<'+href+'>)':inner();
    }
    case 'IMG': return imageMarkdown(node);
    case 'P': case 'DIV': return inner()+'<br>';
    case 'INPUT': return node.checked?'[x]':'[ ]';
    default: return inner();
  }
}
function imageMarkdown(image){
  return '!['+image.alt.replace(/([\\\[\]])/g,'\\$1')+'](<'+image.getAttribute('src')+'>)';
}
export function tableMarkdown(table) {
  const rows=[...table.rows];if(!rows.length)return '';
  const count=rows.reduce((max,row)=>Math.max(max,row.cells.length),0);
  const cellText=cell=>cell ? [...cell.childNodes].map(inlineMarkdown).join('').trim()
    .replace(/\r?\n/g,'<br>').replace(/\|/g,'\\|') : '';
  const rowText=row=>'| '+Array.from({length:count},(_,i)=>cellText(row.cells[i])).join(' | ')+' |';
  const align=Array.from({length:count},(_,i)=>({left:':---',center:':---:',right:'---:'}[rows[0].cells[i]?.getAttribute('align')]||'---'));
  return [rowText(rows[0]),'| '+align.join(' | ')+' |',...rows.slice(1).map(rowText)].join('\n');
}
export function mountMarkdownCopy(root,{t,toast=()=>{}}){
  for(const block of root.querySelectorAll('.mdTable,pre,img')){
    // Nested image/code in a table is covered by its enclosing table's copy.
    if(block.closest('.mdCopyBlock') || block.closest('.mdMath'))continue;
    const table=block.classList.contains('mdTable');
    const image=block.tagName==='IMG';
    const wrap=document.createElement(image?'span':'div'),bar=document.createElement(image?'span':'div');
    wrap.className='mdCopyBlock'+(image?' mdCopyImage':'');
    bar.className='mdCopyBar';
    const button=document.createElement('button');
    button.type='button';button.className='mdCopy';button.textContent=t('copyMessage');
    const kind=table?'copyTable':image?block.classList.contains('mdSvg')?'copySvg':'copyImage':'copyCode';
    button.setAttribute('aria-label',t(kind));button.title=t(kind);
    button.onclick=async event=>{
      event.preventDefault();event.stopPropagation();
      try{
        const text=table?tableMarkdown(block.querySelector('table')):image
          ?(block.classList.contains('mdSvg')?decodeSvgData(block.getAttribute('src'),2097152):imageMarkdown(block))
          :(block.querySelector('code')||block).textContent;
        if(text==null)throw Error('COPY_UNAVAILABLE');
        await navigator.clipboard.writeText(text);
        toast(t('copiedBlock'));
      }catch{toast(t('copyFailed'));}
    };
    bar.append(button);block.before(wrap);wrap.append(bar,block);
  }
}
