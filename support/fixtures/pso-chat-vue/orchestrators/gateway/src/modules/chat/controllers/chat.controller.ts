import { Controller, RestController, Get, Param, Post, Body, HttpError, created } from "@pso/http";
import { currentPrincipal } from "@pso/security";
import { ChatService } from "../services/chat.service";
import { SendMessageDto } from "../dto/request/send-message.dto";

@Controller()
@RestController("/chat")
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Get("/rooms")
  async listRooms() {
    return { items: this.chat.rooms() };
  }

  @Get("/rooms/:roomId/messages")
  async listMessages(@Param("roomId") roomId: string) {
    const items = this.chat.history(roomId);
    if (!items) throw new HttpError(404, "room not found");
    return { items };
  }

  @Post("/rooms/:roomId/messages")
  async sendMessage(@Param("roomId") roomId: string, @Body(SendMessageDto) body: SendMessageDto) {
    // the author is the verified subject of the token, never a field of the request
    const author = currentPrincipal()?.subject ?? "unknown";
    const text = body.text.trim();
    if (!text) throw new HttpError(400, "the message is empty");
    const message = await this.chat.send(roomId, author, text);
    if (!message) throw new HttpError(404, "room not found");
    return created(message, `/chat/rooms/${roomId}/messages`);
  }
}
