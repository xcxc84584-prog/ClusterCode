const emptyMessages = Object.freeze([]);

export function createRoomStore() {
  const rooms = new Map();
  function state(id) {
    if (!rooms.has(id)) {
      rooms.set(id, {draft:'', attachments:[], view:'chat', queries:new Map(), messages:[],
        messagesById:new Map(), filesById:new Map()});
    }
    return rooms.get(id);
  }
  function append(id, message) {
    const room = state(id);
    room.messages.push(message);
    room.messagesById.set(message.id, message);
    for (const file of message.files ?? []) if (file.id) room.filesById.set(file.id, file);
  }
  return {
    state,
    read: id => rooms.get(id),
    messages: id => rooms.get(id)?.messages ?? emptyMessages,
    message: (id, messageId) => rooms.get(id)?.messagesById.get(messageId),
    files: id => Array.from(rooms.get(id)?.filesById.values() ?? []),
    file: (id, fileId) => rooms.get(id)?.filesById.get(fileId),
    append,
    removeMessages(id, ids) {
      const room = rooms.get(id);
      if (!room) return;
      for (const messageId of ids) {
        const message = room.messagesById.get(messageId);
        for (const file of message?.files ?? []) room.filesById.delete(file.id);
        room.messagesById.delete(messageId);
      }
      room.messages = room.messages.filter(message => !ids.has(message.id));
    },
    delete: id => rooms.delete(id),
    adoptDraft(id) {
      const draft = rooms.get(null);
      if (!draft) return;
      Object.assign(state(id), {draft:draft.draft, attachments:draft.attachments});
      rooms.delete(null);
    }
  };
}
