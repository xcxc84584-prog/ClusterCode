const emptyMessages = Object.freeze([]);
const protect = array => new Proxy(array,{
  set(){return false;},deleteProperty(){return false;},defineProperty(){return false;},
  setPrototypeOf(){return false;},preventExtensions(){return false;}
});
const fileRecord=file=>Object.freeze({...file});
const messageRecord=message=>Object.freeze({...message,files:message.files?Object.freeze(message.files.map(fileRecord)):undefined});

export function createRoomStore() {
  const rooms = new Map();
  function state(id) {
    if (!rooms.has(id)) {
      const messages=[],attachments=[];
      rooms.set(id, {draft:'', attachments, attachmentView:protect(attachments), view:'chat', queries:new Map(), messages,
        messageView:protect(messages), positions:new Map(), messagesById:new Map(), filesById:new Map()});
    }
    return rooms.get(id);
  }
  const snapshot=room=>room&&Object.freeze({draft:room.draft,attachments:room.attachmentView,view:room.view,scrollTop:room.scrollTop});
  function append(id, message) {
    const room = state(id);
    if(room.messagesById.has(message.id))return false;
    const record=messageRecord(message);
    room.positions.set(record.id,room.messages.length);
    room.messages.push(record);
    room.messagesById.set(record.id, record);
    for (const file of record.files ?? []) if (file.id) room.filesById.set(file.id, file);
    return true;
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
      room.messages[room.positions.get(messageId)]=next;room.messagesById.set(messageId,next);count++;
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
      if(typeof changes.draft==='string')room.draft=changes.draft;
      if(['chat','images','documents','favorites'].includes(changes.view))room.view=changes.view;
      if(Object.hasOwn(changes,'scrollTop'))room.scrollTop=changes.scrollTop;
    },
    addAttachments(id,files){const room=state(id);for(const f of files)room.attachments.push(fileRecord(f));},
    removeAttachment(id,index){const room=rooms.get(id);return !!(room&&Number.isInteger(index)&&index>=0&&room.attachments.splice(index,1).length);},
    clearDraft(id){const room=state(id);room.draft='';room.attachments.length=0;delete room.scrollTop;},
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
    append, updateMessages,
    removeMessages(id, ids) {
      const room = rooms.get(id);
      if (!room) return;
      for (const messageId of ids) {
        const message = room.messagesById.get(messageId);
        for (const file of message?.files ?? []) room.filesById.delete(file.id);
        room.messagesById.delete(messageId);
      }
      room.messages = room.messages.filter(message => !ids.has(message.id));
      room.messageView=protect(room.messages);room.positions.clear();
      room.messages.forEach((message,index)=>room.positions.set(message.id,index));
    },
    delete: id => rooms.delete(id),
    adoptDraft(id) {
      const draft = rooms.get(null);
      if (!draft||id===null) return;
      const room=state(id);
      room.draft=draft.draft;room.attachments=draft.attachments;room.attachmentView=draft.attachmentView;
      rooms.delete(null);
    }
  };
}

import {localApi} from './api-contract.mjs';
const demoMessage={id:'example-id',role:'user',text:'Example',favorite:false};
const messageShape={id:'string',role:'user|assistant',text:'string?',favorite:'boolean?',files:'readonly attachment records[]?'};
export const apiContracts=[
  localApi('chat.room.get','read','Read local draft, view and attachment metadata.',{id:'string|null'},{draft:'string',view:'string',attachments:'readonly attachment records[]',scrollTop:'number?'},{id:'room-example'},{draft:'',view:'chat',attachments:[]}),
  localApi('chat.room.remove','delete','Remove one local room from memory.',{id:'string'},'boolean',{id:'room-example'},true),
  localApi('chat.message.list','listMessages','Read a bounded page of local message records.',{id:'string',limit:'integer 1–100',cursor:'integer >=0'},{items:messageShape,nextCursor:'integer|null'},{id:'room-example',limit:10,cursor:0},{items:[demoMessage],nextCursor:null}),
  localApi('chat.message.get','message','Read an immutable message record.',{id:'string',messageId:'string'},messageShape,{id:'room-example',messageId:'example-id'},demoMessage),
  localApi('chat.message.append','append','Append an owned message; duplicate IDs are rejected.',{id:'string',message:messageShape},'boolean',{id:'room-example',message:demoMessage},true),
  localApi('chat.message.update','updateMessages','Update text or favorite state of specified local messages.',{id:'string',ids:'iterable<string>',changes:{text:'string?',favorite:'boolean?'}},'integer updated count',{id:'room-example',ids:['example-id'],changes:{favorite:true}},1),
  localApi('chat.message.remove','removeMessages','Remove specified messages and their file indexes.',{id:'string',ids:'Set<string>'},'void',{id:'room-example',ids:['example-id']},null),
  localApi('chat.draft.update','updateState','Change draft, view or scroll offset.',{id:'string|null',changes:{draft:'string?',view:'chat|images|documents|favorites?',scrollTop:'number?'}},'void',{id:'room-example',changes:{draft:'Example'}},null),
  localApi('chat.attachment.add','addAttachments','Add selected local File handles to the draft.',{id:'string|null',files:'attachment records with local File handles[]'},'void',{id:'room-example',files:[]},null),
  localApi('chat.attachment.remove','removeAttachment','Remove a draft attachment by index.',{id:'string|null',index:'integer >=0'},'boolean',{id:'room-example',index:0},true),
  localApi('chat.attachment.list','files','List message attachment records in a local room.',{id:'string|null'},'readonly attachment records[]',{id:'room-example'},[])
];
