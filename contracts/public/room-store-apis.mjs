import {localApi} from './api-contract.mjs';
const demoMessage={id:'example-id',role:'user',text:'Example',favorite:false};
const messageShape={id:'string',role:'user|assistant',format:'markdown',text:'string?',favorite:'boolean?',files:'readonly attachment records[]?'};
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
  localApi('chat.attachment.replace','replaceAttachments','Atomically replace attachments of a draft or existing message and update its file index.',{id:'string|null',messageId:'string|null',files:'attachment records[]'},'boolean',{id:'room-example',messageId:'example-id',files:[]},true),
  localApi('chat.attachment.owner','attachmentOwner','Resolve the owning message ID, null for draft, or undefined if absent.',{id:'string|null',fileId:'string'},'string|null|undefined',{id:'room-example',fileId:'file-example'},null),
  localApi('chat.attachment.list','files','List message attachment records in a local room.',{id:'string|null'},'readonly attachment records[]',{id:'room-example'},[])
];
