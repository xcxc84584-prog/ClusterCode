const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const aliases=new Set(['help','get-help','?']);
const key=s=>s.toLowerCase();
const canonical=parts=>key(parts[0]||'')==='api'?['diagnosis','system',...parts]:['system','database','parameter','fabric','log','iam','task','agent','net','supplier','whoami'].includes(key(parts[0]||''))?['diagnosis',...parts]:parts;
export function tokenize(line){
  const tokens=[];let buf='',quote='',started=false;
  for(let i=0;i<line.length;i++){
    const c=line[i];
    if(c==='`'&&i+1<line.length){buf+=line[++i];started=true;continue;}
    if(quote){if(c===quote){quote='';}else buf+=c;continue;}
    if(c==='"'||c==="'"){quote=c;started=true;continue;}
    if(c==='#'&&!started)break;
    if(/\s/.test(c)){if(started){tokens.push(buf);buf='';started=false;}continue;}
    if(/[|;<>]/.test(c))fail('INVALID_SYNTAX','Only registered commands are supported; shell operators are not enabled.');
    buf+=c;started=true;
  }
  if(quote)fail('INVALID_SYNTAX','Unclosed quote.');
  if(started)tokens.push(buf);
  return tokens;
}
const formatParam=p=>'-'+p.name+(p.type==='switch'?'':' <'+p.type+'>')+(p.required?' (required)':'');
export function createCommandRegistry(){
  const commands=new Map();
  function register(def){
    const path=String(def?.path||'').trim().toLowerCase().split(/\s+/);
    if((path.length<2||path.length>8)||path[0]!=='diagnosis'||path.some(p=>!/^[a-z][a-z0-9-]*$/.test(p))||typeof def.run!=='function')fail('COMMAND_CONTRACT','Expected a diagnosis command path (2–8 segments).');
    const id=path.join(' ');
    if(commands.has(id))fail('COMMAND_EXISTS',id);
    const params=def.params||[],names=new Set();
    for(const p of params){
      if(typeof p.name!=='string'||!/^[a-z][a-z0-9-]*$/i.test(p.name)||!['string','integer','switch','enum','list'].includes(p.type)||names.has(key(p.name))||(p.type==='enum'&&!Array.isArray(p.values)))fail('COMMAND_CONTRACT','Invalid parameter.');
      names.add(key(p.name));
    }
    const record={...def,path:id,params:params.map(p=>({...p,values:p.values&&[...p.values]}))};
    commands.set(id,record);
    return ()=>{if(commands.get(id)===record)commands.delete(id);};
  }
  function help(path=[],mode=''){
    let parts=canonical(path).map(key);
    if(!parts.length)parts=['diagnosis'];
    const id=parts.join(' '),def=commands.get(id);
    if(def){
      const syntax=def.path+(def.params.length?' '+def.params.map(p=>(p.required?'':'[')+formatParam(p).replace(' (required)','')+(p.required?'':']')).join(' '):'');
      const example=def.example||syntax;
      if(mode==='-examples')return 'EXAMPLES\n  '+example;
      return ['NAME\n  '+def.path,'SYNOPSIS\n  '+def.description,'SYNTAX\n  '+syntax,'PARAMETERS\n  '+(def.params.map(formatParam).join('\n  ')||'—'),(mode==='-full'||mode==='-detailed')?'EXAMPLES\n  '+example:''].filter(Boolean).join('\n\n');
    }
    const next=new Map();
    for(const d of commands.values()){
      const p=d.path.split(' ');
      if(parts.every((v,i)=>p[i]===v)&&p.length>parts.length){
        const child=p[parts.length];next.set(child,p.length===parts.length+1?d.description:'');
      }
    }
    if(!next.size)fail('UNKNOWN_COMMAND',id+' · Use help diagnosis.');
    return 'NAME\n  '+id+'\n\nCOMMANDS\n'+[...next].sort(([a],[b])=>a.localeCompare(b)).map(([n,d])=>'  '+n.padEnd(16)+d).join('\n')+'\n\nHELP\n  help '+id+' <command>';
  }
  function parseParams(def,tokens){
    const values=Object.create(null);
    const specs=new Map(def.params.map(p=>[key(p.name),p]));
    for(let i=0;i<tokens.length;i++){
      const arg=tokens[i];if(!arg.startsWith('-'))fail('INVALID_PARAMETER',arg);
      const name=key(arg.slice(1)),p=specs.get(name);
      if(!p||Object.hasOwn(values,name))fail('INVALID_PARAMETER',arg);
      if(p.type==='switch'){values[name]=true;continue;}
      if(i+1===tokens.length||/^-[a-z?]/i.test(tokens[i+1]))fail('MISSING_VALUE',arg);
      let value=tokens[++i];
      if(p.type==='integer'){if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))fail('INVALID_VALUE',arg);value=Number(value);}
      if(p.type==='enum'){value=key(value);if(!p.values.includes(value))fail('INVALID_VALUE',arg+': '+p.values.join(', '));}
      if(p.type==='list'){
        value=value.split(',').map(v=>v.trim());
        if(!value.length||value.length>100||value.some(v=>!v||v.length>128))fail('INVALID_VALUE',arg);
        value=[...new Set(value)];
      }
      values[name]=value;
    }
    for(const p of def.params)if(p.required&&!Object.hasOwn(values,key(p.name)))fail('MISSING_PARAMETER','-'+p.name);
    return values;
  }
  async function execute(line,context={}){
    const tokens=tokenize(line);if(!tokens.length)return null;
    const first=key(tokens[0]);
    if(aliases.has(first)){
      const modes=tokens.slice(1).filter(s=>s.startsWith('-')).map(key);
      if(modes.some(s=>!['-full','-detailed','-examples','-?'].includes(s))||modes.length>1)fail('INVALID_PARAMETER','Help mode');
      return help(tokens.slice(1).filter(s=>!s.startsWith('-')),modes[0]);
    }
    if(['clear-host','cls'].includes(first)){
      if(tokens.length!==1)fail('INVALID_PARAMETER',tokens.slice(1).join(' '));return {clear:true};
    }
    if(tokens.at(-1)==='-?')return help(tokens.slice(0,-1));
    const words=canonical(tokens),paramStart=words.findIndex(s=>s.startsWith('-'));
    const length=paramStart<0?words.length:paramStart;
    const path=words.slice(0,length).map(key).join(' '),def=commands.get(path);
    if(!def){
      if(paramStart<0)return help(words);
      fail('UNKNOWN_COMMAND',path+' · Use help diagnosis.');
    }
    return await def.run(parseParams(def,words.slice(length)),context);
  }
  function complete(line){
    const tokens=line.trim().split(/\s+/),trailing=/\s$/.test(line)&&line.trim().length>0;
    if(trailing)tokens.push('');
    const prefix=key(tokens.pop()||''),helpMode=aliases.has(key(tokens[0]||''));
    const base=canonical(helpMode?tokens.slice(1):tokens);
    if(!tokens.length){const groups=[...commands.keys()].map(p=>p.split(' ')[1]);if([...commands.keys()].some(p=>p.startsWith('diagnosis system api ')))groups.push('api');return [...new Set(['diagnosis',...groups,'help','Get-Help','Clear-Host','cls'].filter(s=>key(s).startsWith(prefix)))];}
    const def=commands.get(base.map(key).join(' '));
    if(def&&!helpMode)return def.params.map(p=>'-'+p.name).filter(s=>key(s).startsWith(prefix));
    return [...new Set([...commands.keys()].map(p=>p.split(' ')).filter(p=>base.every((b,i)=>key(b)===p[i])).map(p=>p[base.length]).filter(p=>p?.startsWith(prefix)))].sort();
  }
  return {register,help,execute,complete,list:()=>[...commands.keys()]};
}
