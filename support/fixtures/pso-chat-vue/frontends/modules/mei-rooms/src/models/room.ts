/** A chat room as the orchestrator publishes it (GET /chat/rooms). */
export interface Room {
  id: string;
  name: string;
  topic: string;
}
