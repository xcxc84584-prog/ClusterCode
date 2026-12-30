/* Adapted from Cluster-New-o2/ui/portal.js (blob ba03f6a21250531afff6515c9bb6f0d053e68642). */
const facets=["M100 12L176.2 56L150.2 71L100 42Z","M176.2 56V144L150.2 129V71Z","M176.2 144L100 188V158L150.2 129Z","M100 188L23.8 144L49.8 129L100 158Z","M23.8 144V56L49.8 71V129Z","M23.8 56L100 12V42L49.8 71Z"];
const perimeter="M100 12L176.2 56V144L100 188L23.8 144V56Z";
function portalContent(id){
 const gradient=(suffix,a,b)=>`<linearGradient id="${id}-${suffix}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="portal-stop-${a}"/><stop offset="1" class="portal-stop-${b}"/></linearGradient>`;
 return `<defs>${gradient("top","highlight","primary")}${gradient("bottom","primary","highlight")}</defs><rect class="portal-bg" width="200" height="200" rx="26"/><g class="portal-facets">${facets.map((d,i)=>`<g class="portal-facet" style="--portal-delay:${i*100}ms"><path d="${d}" ${i===0||i===3?`fill="url(#${id}-${i===0?"top":"bottom"})"`:'class="portal-primary"'}${i===2?' opacity=".83"':i===5?' opacity=".8"':""}/></g>`).join("")}</g><path class="portal-index" d="M100 49L144.2 74.5V125.5L100 151L55.8 125.5V74.5Z" opacity=".55" stroke-width="1"/><path class="portal-index portal-index-inner" d="M100 65L130.3 82.5V117.5L100 135L69.7 117.5V82.5Z" stroke-width="1.8"/><g class="portal-core"><path class="portal-highlight" d="M100 77L123 100L100 123L77 100Z"/><path class="portal-primary" d="M100 77L123 100H100Z" opacity=".6"/><path class="portal-primary" d="M77 100L100 123V100Z" opacity=".45"/></g><path class="portal-energy" d="${perimeter}" pathLength="528"/>`;
}
function setBrandProgress(svg,value,max=100,active=false){
 if(!svg)return;
 const ratio=Number.isFinite(value)&&Number.isFinite(max)&&max>0?Math.max(0,Math.min(1,value/max)):null;
 const mode=ratio===1&&!active?"idle":"loading";
 if(svg.dataset.portalMode!==mode)svg.dataset.portalMode=mode;
 const done=ratio===null?6:Math.floor(ratio*6);
 svg.querySelectorAll(".portal-facet").forEach((facet,i)=>facet.toggleAttribute("data-pending",i>=done));
}

let sequence=0;
export function portalMarkup(mode='boot'){
 return `<svg class="portal-mark portal-inline" data-portal-mode="${mode}" viewBox="0 0 200 200" width="200" height="200" role="img" aria-label="Cluster" focusable="false">${portalContent('cluster-portal-'+ ++sequence)}</svg>`;
}
export {setBrandProgress};
