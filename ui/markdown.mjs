// BVnote-v4 Marked -> DOMPurify -> isolated SVG / protected TeX.
// Keep source as Markdown; all untrusted markup crosses the sanitizer once.
import {protectMath,restoreMath} from './markdown-math.mjs';
import {markdownTokens} from './markdown-syntax.mjs';
import {protectSvg,decorateSvg,svgImageSource} from './markdown-svg.mjs';
import {mountMarkdownCopy} from './markdown-copy.mjs';
const limits=Object.freeze({maxSvgChars:2097152,maxSvgNodes:20000,maxSource:2097152,cacheChars:2097152});
let pending;
export function loadMarkdown(){
  if(!pending)pending=Promise.all([
    import('../vendor/marked.mjs'),import('../vendor/purify.mjs'),import('../vendor/katex.mjs')
  ]).then(([m,p,k])=>{
    if(!document.querySelector('link[data-markdown-css]')){
      const link=document.createElement('link');link.rel='stylesheet';link.href=new URL('../vendor/katex.css',import.meta.url);link.dataset.markdownCss='';document.head.append(link);
    }
    return {parse:m.marked.parse,purify:p.default,katex:k.default};
  }).catch(error=>{pending=null;throw error;});
  return pending;
}
const tags=['p','br','div','span','h1','h2','h3','h4','h5','h6','strong','b','em','i','s','del','strike','ul','ol','li','blockquote','pre','code','table','thead','tbody','tr','th','td','hr','a','img','input','sup','sub','details','summary'];
const raster=/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const cache=new Map();let chars=0;
export function renderMarkdown(source,parser){
  if(typeof source!=='string'||source.length>limits.maxSource)throw new RangeError('MARKDOWN_TOO_LARGE');
  if(cache.has(source)){const html=cache.get(source);cache.delete(source);cache.set(source,html);return html;}
  const svg=protectSvg(source),math=protectMath(svg.source),root=document.createElement('div');
  // No DOM IDs, actions, event handlers, CSS, arbitrary classes or remote
  // image requests. Preserve language hints on fenced code only.
  const fragment=parser.purify.sanitize(parser.parse(math.source,{gfm:true,breaks:false}),{
    ALLOWED_TAGS:tags,ALLOWED_ATTR:['href','src','alt','title','class','start','type','checked','disabled','align','open'],
    ALLOW_DATA_ATTR:false,ALLOW_ARIA_ATTR:false,ALLOW_UNKNOWN_PROTOCOLS:false,RETURN_DOM_FRAGMENT:true
  });
  for(const node of fragment.querySelectorAll('[class]')){
    const language=node.tagName==='CODE'?[...node.classList].find(c=>/^language-[\w+-]{1,40}$/.test(c)):null;
    node.removeAttribute('class');if(language)node.className=language;
  }
  for(const a of fragment.querySelectorAll('a')){
    if(!/^(https?:|mailto:)/i.test(a.getAttribute('href')||''))a.removeAttribute('href');
    else{a.target='_blank';a.rel='noopener noreferrer';}
  }
  for(const input of fragment.querySelectorAll('input')){
    if(input.type!=='checkbox')input.remove();else input.disabled=true;
  }
  for(const im of fragment.querySelectorAll('img')){
    const src=im.getAttribute('src')||'';
    if(!raster.test(src)&&!/^data:image\/svg\+xml(?:;|,)/i.test(src))im.replaceWith(document.createTextNode(im.alt||'[image]'));
    else{im.loading='lazy';im.decoding='async';}
  }
  root.append(fragment);
  decorateSvg(root,svg,limits);
  for(const table of root.querySelectorAll('table')){
    const wrap=document.createElement('div');wrap.className='mdTable';table.before(wrap);wrap.append(table);
  }
  for(const code of root.querySelectorAll('pre code')){
    const hint=[...code.classList].find(c=>c.startsWith('language-'))?.slice(9),lines=hint&&markdownTokens(code.textContent,hint);
    if(!lines)continue;
    const fragment=document.createDocumentFragment();
    lines.forEach((tokens,i)=>{if(i)fragment.append(document.createTextNode('\n'));for(const token of tokens){
      if(token.role==='plain')fragment.append(document.createTextNode(token.text));
      else{const span=document.createElement('span');span.className='mdToken';span.dataset.token=token.role;span.textContent=token.text;fragment.append(span);}
    }});code.replaceChildren(fragment);
  }
  restoreMath(root,math,parser.katex);
  const html=root.innerHTML,weight=source.length+html.length;
  if(weight<=limits.cacheChars/4){
    while(cache.size>=128||chars+weight>limits.cacheChars){const [key,val]=cache.entries().next().value;chars-=key.length+val.length;cache.delete(key);}
    cache.set(source,html);chars+=weight;
  }
  return html;
}
// Only mounted messages are parsed; cached completed messages avoid reparsing.
// A detached row is ignored (room switch / virtual scrolling / superseded stream).
export async function hydrateMarkdown(host,{onResult=()=>{},onResize=()=>{},t,toast}={}){
  const nodes=[...host.querySelectorAll('.markdown-source')].filter(n=>n.dataset.mdState!=='ready'&&n.dataset.mdState!=='loading');
  if(!nodes.length)return;
  for(const n of nodes)n.dataset.mdState='loading';
  try{
    const parser=await loadMarkdown();
    let ok=true;
    for(const n of nodes){
      if(!n.isConnected)continue;
      try{n.innerHTML=renderMarkdown(n.textContent,parser);if(t)mountMarkdownCopy(n,{t,toast});n.dataset.mdState='ready';}
      catch{n.dataset.mdState='fallback';ok=false;}
    }
    onResult(ok);onResize();
  }catch{for(const n of nodes)n.dataset.mdState='fallback';onResult(false);}
}


// Render only mounted fenced diagrams; keep source as fallback on invalid syntax.
// Never invoke Mermaid's bindFunctions or mount its SVG as live document markup.
let diagramLibrary,diagramQueue=Promise.resolve(),diagramId=0;
export function hydrateMermaid(host,{onResize=()=>{}}={}){
  const nodes=[...host.querySelectorAll('pre code.language-mermaid')].filter(n=>!n.dataset.diagramState);
  if(!nodes.length)return Promise.resolve();
  for(const n of nodes)n.dataset.diagramState='queued';
  const run=async()=>{
    if(!nodes.some(n=>n.isConnected))return;
    try{
      diagramLibrary??=import('../vendor/mermaid.esm.min.mjs').then(({default:mermaid})=>{
        mermaid.initialize({startOnLoad:false,securityLevel:'strict',htmlLabels:false,maxTextSize:65536,maxEdges:500,suppressErrorRendering:true});
        return mermaid;
      }).catch(e=>{diagramLibrary=null;throw e;});
      const mermaid=await diagramLibrary;
      for(const code of nodes){
        if(!code.isConnected)continue;
        const source=code.textContent;
        if(source.length>65536||/%%\s*\{|^\s*---\s*$/m.test(source)){code.dataset.diagramState='fallback';continue;}
        try{
          const {svg}=await mermaid.render('cc-diagram-'+(++diagramId),source);
          const src=svgImageSource(svg,limits);
          if(!src||!code.isConnected)continue;
          const image=document.createElement('img');image.src=src;image.alt='Mermaid diagram';image.className='md-mermaid';image.style.maxWidth='100%';
          code.closest('pre').before(image);code.dataset.diagramState='ready';code.closest('pre').hidden=true;onResize();
        }catch{code.dataset.diagramState='fallback';}
      }
    }catch{for(const code of nodes)code.dataset.diagramState='fallback';}
  };
  diagramQueue=diagramQueue.then(run,run);
  return diagramQueue;
}
