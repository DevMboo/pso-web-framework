import { Injectable } from "@pso/http";
import { ChannelPublisher } from "@pso/channels";

export interface Room { id: string; name: string; topic: string }
export interface ChatMessage { id: string; roomId: string; author: string; text: string; sentAt: string }

/** The rooms of the fixture: fixed, so that every MEI and every test sees the same ones. */
export const ROOMS: readonly Room[] = Object.freeze([
  { id: "general", name: "General", topic: "Everything that does not fit elsewhere" },
  { id: "random", name: "Random", topic: "Off-topic" },
  { id: "help", name: "Help", topic: "Questions about the PSO fixture" },
]);
/** Messages kept per room, newest last. The store is the process memory: a restart starts empty, by design of a fixture. */
export const HISTORY_LIMIT = 200;

@Injectable()
export class ChatService {
  private readonly messages = new Map<string, ChatMessage[]>(ROOMS.map((r) => [r.id, []]));
  private seq = 0;

  constructor(private readonly publisher: ChannelPublisher) {}

  rooms(): readonly Room[] { return ROOMS; }
  hasRoom(roomId: string): boolean { return this.messages.has(roomId); }

  history(roomId: string): ChatMessage[] | undefined { return this.messages.get(roomId)?.slice(); }

  /** Stores the message, then publishes it to the room's channel: every subscribed browser receives `message.created`. */
  async send(roomId: string, author: string, text: string): Promise<ChatMessage | undefined> {
    const list = this.messages.get(roomId);
    if (!list) return undefined;
    const message: ChatMessage = { id: `m${++this.seq}`, roomId, author, text, sentAt: new Date().toISOString() };
    list.push(message);
    if (list.length > HISTORY_LIMIT) list.splice(0, list.length - HISTORY_LIMIT);
    await this.publisher.publish(`room.${roomId}`, "message.created", message);
    return message;
  }
}
