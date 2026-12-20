import { Channel, OnSubscribe, Context, ChannelParam } from "@pso/channels";
import type { ChannelContext } from "@pso/channels";
import { Scopes } from "@pso/http";
import { RoomAccess } from "./room-access";

@Channel("room.{roomId}", { visibility: "private" })
export class RoomChannel {
  constructor(private readonly access: RoomAccess) {}

  @OnSubscribe()
  @Scopes("chat:read")
  async authorize(@ChannelParam("roomId") roomId: string, @Context() context: ChannelContext): Promise<boolean> {
    return this.access.canSubscribe(context.user, { roomId });
  }
}
