import { defineRoutes } from "@pso/http";
import { ChatController } from "../controllers/chat.controller";

// The authoritative endpoint registry of this module: only routes listed here can be activated.
export default defineRoutes({
  routes: [
    {
      method: "GET",
      path: "/chat/rooms/:roomId/messages",
      controller: ChatController,
      action: "listMessages",
      security: { guard: "jwt", scopes: ["chat:read"] }
    },
    {
      method: "POST",
      path: "/chat/rooms/:roomId/messages",
      controller: ChatController,
      action: "sendMessage",
      security: { guard: "jwt", scopes: ["chat:write"] }
    },
    {
      method: "GET",
      path: "/chat/rooms",
      controller: ChatController,
      action: "listRooms",
      security: { guard: "jwt", scopes: ["chat:read"] }
    }
  ]
});
