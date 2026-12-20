import { defineModule } from "@pso/core";
import chatRoutes from "./routes/ROUTES.pso";
import { ChatController } from "./controllers/chat.controller";
import { ChatService } from "./services/chat.service";
import { RoomChannel } from "./channels/room.channel";
import { RoomAccess } from "./channels/room-access";

export default defineModule({
  name: "chat",
  controllers: [ChatController],
  providers: [ChatService, RoomAccess],
  channels: [RoomChannel],
  routes: chatRoutes,
  imports: [],
  exports: []
});
