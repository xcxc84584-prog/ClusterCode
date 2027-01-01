const emptyMessages = Object.freeze([]);
const protect = array => new Proxy(array,{
  set(){return false;},deleteProperty(){return false;},defineProperty(){return false;},
  setPrototypeOf(){return false;},preventExtensions(){return false;}
});
const fileRecord=file=>Object.freeze({...file});
const messageRecord=message=>Object.freeze({...message,format:'markdown',files:message.files?Object.freeze(message.files.map(fileRecord)):undefined});

export function createRoomStore({onChange=()=>{}}={}) {
  const rooms = new Map();
  function state(id) {
    if (!rooms.has(id)) {
      const messages=[],attachments=[];
      rooms.set(id, {draft:'', attachments, attachmentView:protect(attachments), view:'chat', queries:new Map(), messages,
        window:{oldestCursor:null,hasMoreOlder:false,totalMessages:0,cloudOnly:false,syncCode:'000'},
        nextOrder:0,messageView:protect(messages), positions:new Map(), messagesById:new Map(), filesById:new Map(),fileOwners:new Map()});
    }
    return rooms.get(id);
  }
  const snapshot=room=>room&&Object.freeze({draft:room.draft,attachments:room.attachmentView,view:room.view,scrollTop:room.scrollTop});
  function prependMessages(id, older){
    const room=state(id);
    if(!Array.isArray(older)||!older.length)return 0;
    const added=[];
    for(const message of older){
      if(!message||room.messagesById.has(message.id))continue;
      const ids=(message.files??[]).map(f=>f.id).filter(Boolean);
      if(new Set(ids).size!==ids.length||ids.some(fid=>room.filesById.has(fid)))continue;
      const record=messageRecord({...message,persistOrder:message.persistOrder??0});
      room.nextOrder=Math.max(room.nextOrder,record.persistOrder+1);
      added.push(record);
      room.messagesById.set(record.id,record);
      for(const file of record.files??[])if(file.id){room.filesById.set(file.id,file);room.fileOwners.set(file.id,record.id);}
    }
    if(!added.length)return 0;
    added.sort((a,b)=>a.persistOrder-b.persistOrder);
    room.messages.unshift(...added);
    room.positions.clear();
    room.messages.forEach((m,index)=>room.positions.set(m.id,index));
    return added.length;
  }
  function append(id, message) {
    const room = state(id);
    if(room.messagesById.has(message.id))return false;
    const ids=(message.files??[]).map(f=>f.id).filter(Boolean);if(new Set(ids).size!==ids.length||ids.some(id=>room.filesById.has(id)))return false;
    const record=messageRecord({...message,persistOrder:message.persistOrder??room.nextOrder++});
    room.nextOrder=Math.max(room.nextOrder,record.persistOrder+1);
    room.positions.set(record.id,room.messages.length);
    room.messages.push(record);
    room.messagesById.set(record.id, record);
    for (const file of record.files ?? []) if (file.id) {room.filesById.set(file.id, file);room.fileOwners.set(file.id,record.id);}
    onChange(id,record.id,record,null);return true;
  }
  function updateMessages(id,ids,changes){
    const room=rooms.get(id);if(!room)return 0;
    // Only fields the current UI edits; IDs and attachment indexes stay owned here.
    const patch={};
    if(typeof changes.text==='string')patch.text=changes.text;
    if(typeof changes.favorite==='boolean')patch.favorite=changes.favorite;
    if(!Object.keys(patch).length)return 0;
    let count=0;
    for(const messageId of ids){
      const previous=room.messagesById.get(messageId);if(!previous)continue;
      const next=Object.freeze({...previous,...patch});
      room.messages[room.positions.get(messageId)]=next;room.messagesById.set(messageId,next);onChange(id,messageId,next,previous);count++;
    }
    return count;
  }
  return {
    state:id=>snapshot(state(id)),
    read:id=>snapshot(rooms.get(id)),
    query:(id,view)=>rooms.get(id)?.queries.get(view),
    setQuery(id,view,value){state(id).queries.set(view,value);},
    updateState(id,changes){
      const room=state(id);
      if(typeof changes.draft==='string'&&room.draft!==changes.draft){room.draft=changes.draft;onChange(id,null,{draft:room.draft,attachments:[...room.attachments]},null);}
      if(['chat','images','documents','favorites'].includes(changes.view))room.view=changes.view;
      if(Object.hasOwn(changes,'scrollTop'))room.scrollTop=changes.scrollTop;
    },
    addAttachments(id,files){const room=state(id);for(const f of files)room.attachments.push(fileRecord(f));onChange(id,null,{draft:room.draft,attachments:[...room.attachments]},null);},
    replaceAttachments(id,messageId,files){
      const room=rooms.get(id);if(!room||!Array.isArray(files))return false;
      const previous=messageId===null?null:room.messagesById.get(messageId);
      if(messageId!==null&&!previous)return false;
      const old=previous?.files??(messageId===null?room.attachments:[]);
      const owned=new Set(old.map(f=>f.id)),seen=new Set();
      for(const f of files){
        if(!f?.id||seen.has(f.id)||(!owned.has(f.id)&&room.filesById.has(f.id)))return false;
        seen.add(f.id);
      }
      const previousFiles=new Map(old.map(f=>[f.id,f]));
      const next=files.map(f=>previousFiles.get(f.id)===f?f:fileRecord(f));
      if(messageId===null){room.attachments.splice(0,room.attachments.length,...next);onChange(id,null,{draft:room.draft,attachments:[...room.attachments]},null);return true;}
      for(const f of old){room.filesById.delete(f.id);room.fileOwners.delete(f.id);}
      if(!next.length&&!previous.text?.trim()){
        room.messagesById.delete(messageId);room.messages.splice(room.positions.get(messageId),1);
        room.positions.clear();room.messages.forEach((m,index)=>room.positions.set(m.id,index));onChange(id,messageId,null,previous);return true;
      }
      const record=Object.freeze({...previous,files:Object.freeze(next)});
      room.messages[room.positions.get(messageId)]=record;room.messagesById.set(messageId,record);
      for(const f of next){room.filesById.set(f.id,f);room.fileOwners.set(f.id,messageId);}
      onChange(id,messageId,record,previous);return true;
    },
    attachmentOwner(id,fileId){
      const room=rooms.get(id);if(!room)return undefined;
      if(room.attachments.some(f=>f.id===fileId))return null;
      return room.fileOwners.get(fileId);
    },
    removeAttachment(id,index){const room=rooms.get(id);const removed=!!(room&&Number.isInteger(index)&&index>=0&&room.attachments.splice(index,1).length);if(removed)onChange(id,null,{draft:room.draft,attachments:[...room.attachments]},null);return removed;},
    clearDraft(id){const room=state(id);room.draft='';room.attachments.length=0;delete room.scrollTop;onChange(id,null,null,null);},
    messages: id => rooms.get(id)?.messageView ?? emptyMessages,
    listMessages(id,{limit=100,cursor=0}={}){
      if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(cursor)||cursor<0)throw new RangeError('Invalid page');
      const messages=rooms.get(id)?.messages??emptyMessages;
      const items=messages.slice(cursor,cursor+limit);
      return {items,nextCursor:cursor+items.length<messages.length?cursor+items.length:null};
    },
    message: (id, messageId) => rooms.get(id)?.messagesById.get(messageId),
    files: id => Array.from(rooms.get(id)?.filesById.values() ?? []),
    file: (id, fileId) => rooms.get(id)?.filesById.get(fileId),
    append, prependMessages, updateMessages,
    mergeRemote(id,message,messageId){
      const room=state(id),old=room.messagesById.get(messageId);
      if(message){const ids=(message.files??[]).map(f=>f.id);if(new Set(ids).size!==ids.length||ids.some(fid=>room.fileOwners.has(fid)&&room.fileOwners.get(fid)!==messageId))return;}
      if(old)this.removeMessages(id,new Set([messageId]));
      if(message)prependMessages(id,[message]);
      room.messages.sort((a,b)=>(a.timestamp??a.persistOrder)-(b.timestamp??b.persistOrder)||String(a.id).localeCompare(String(b.id)));
      room.positions.clear();room.messages.forEach((m,index)=>room.positions.set(m.id,index));
    },
    windowState:id=>Object.freeze({...state(id).window}),
    setWindowState(id,patch){const room=state(id);room.window={...room.window,...patch};},
    removeMessages(id, ids) {
      const room = rooms.get(id);
      if (!room) return;
      let removed=false;
      for (const messageId of ids) {
        const message = room.messagesById.get(messageId);
        if(!message)continue;
        removed=true;
        for (const file of message.files ?? []) {room.filesById.delete(file.id);room.fileOwners.delete(file.id);}
        room.messagesById.delete(messageId);onChange(id,messageId,null,message);
      }
      if(!removed)return;
      room.messages = room.messages.filter(message => !ids.has(message.id));
      room.messageView=protect(room.messages);room.positions.clear();
      room.messages.forEach((message,index)=>room.positions.set(message.id,index));
    },
    evict:id=>rooms.delete(id), // cache eviction is not a persistent deletion
    delete(id){const room=rooms.get(id);if(!room)return false;for(const message of room.messages)onChange(id,message.id,null,message);onChange(id,null,null,null);return rooms.delete(id);},
    adoptDraft(id) {
      const draft = rooms.get(null);
      if (!draft||id===null) return;
      const room=state(id);
      room.draft=draft.draft;room.attachments=draft.attachments;room.attachmentView=draft.attachmentView;
      rooms.delete(null);onChange(null,null,null,null);onChange(id,null,{draft:room.draft,attachments:[...room.attachments]},null);
    }
  };
}

export {apiContracts} from '../contracts/public/room-store-apis.mjs';
