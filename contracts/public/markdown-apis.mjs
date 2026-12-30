import {localApi} from './api-contract.mjs';
export const apiContracts=[
 localApi('markdown.render','renderMarkdown','Parse and sanitize Markdown for a mounted browser renderer.',{source:'Markdown string <= 2 Mi characters'},'sanitized HTML',{source:'**example**'},'<p><strong>example</strong></p>'),
 localApi('markdown.index','indexMarkdown','Index Markdown document blocks and headings.',{source:'Markdown string'},{blocks:'indexed source blocks[]',headings:'heading records[]',total:'line count'},{source:'# Example'},{blocks:[{start:1,end:1,source:'# Example'}],headings:[{line:1,level:1,title:'Example',block:0}],total:1})
];
