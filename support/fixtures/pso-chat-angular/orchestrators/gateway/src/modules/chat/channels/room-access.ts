import { Injectable } from "@pso/http";
import type { Principal } from "@pso/security";
import { ROOMS } from "../services/chat.service";

/**
 * Who may subscribe to which room. Every authenticated user with chat:read (checked by the channel's @Scopes) may read every room of
 * the fixture; a room that does not exist is refused, with the same answer as a denial.
 */
@Injectable()
export class RoomAccess {
  canSubscribe(user: Principal | null, resource: { roomId: string }): boolean {
    return user !== null && ROOMS.some((r) => r.id === resource.roomId);
  }
}
