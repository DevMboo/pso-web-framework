/** A chat message as the orchestrator publishes it: in GET /chat/rooms/:roomId/messages and in the `message.created` event of room.<id>. */
export interface ChatMessage {
  id: string;
  roomId: string;
  author: string;
  text: string;
  sentAt: string;
}

/** The channel of a room and the event a new message arrives as (declared by the orchestrator's RoomChannel). */
export const roomChannel = (roomId: string) => `room.${roomId}`;
export const MESSAGE_CREATED = "message.created";
