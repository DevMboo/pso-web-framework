import "reflect-metadata";
import { Body, Controller, Delete, Get, Module, NotFoundException, Param, Post, Query, type Type } from "@nestjs/common";
import { created, Dto, HttpError, IntegerField, MinLength, noContent, Optional, Pattern, Required, StringField, UpstreamClient } from "@pso/http";
import { RequireRoles, RequireScopes } from "@pso/security";
import { Authenticated, check, CurrentPrincipal, DecimalText, Public, Trimmed, uuid } from "../src/index.ts";

// Node runs these files with the types stripped and no decorator syntax: the decorators are applied as the functions they are.
type Fn = (...a: never[]) => unknown;
export const decorate = (cls: Type<unknown>, ...ds: unknown[]): void => { for (const d of ds) (d as Fn)(cls as never); };
export function member(cls: Type<unknown>, name: string, ds: unknown[], params: unknown[] = [], types: unknown[] = []): void {
  const proto = cls.prototype as object;
  for (const [i, p] of params.entries()) if (p) (p as Fn)(proto as never, name as never, i as never);
  Reflect.defineMetadata("design:paramtypes", types.length ? types : params.map(() => Object), proto, name);
  for (const d of ds) (d as Fn)(proto as never, name as never, Object.getOwnPropertyDescriptor(proto, name) as never);
}
export const field = (cls: Type<unknown>, name: string, ...ds: unknown[]): void => { for (const d of ds) (d as Fn)(cls.prototype as never, name as never); };

export class ItemRequest { sku!: string; price!: string; stock?: number }
field(ItemRequest, "sku", Required(), StringField(), MinLength(3), Trimmed());
field(ItemRequest, "price", Required(), StringField(), Pattern(/^\d{1,10}(\.\d{1,2})?$/), DecimalText());
field(ItemRequest, "stock", Optional(), IntegerField());
decorate(ItemRequest, Dto());

export class ItemsController {
  readonly client: UpstreamClient;
  constructor(client: UpstreamClient) { this.client = client; }
  open() { return { open: true }; }
  mine(caller: { subject: string } | undefined) { return { subject: caller?.subject }; }
  list(page: number, q: string | undefined) { return { page, q }; }
  admin() { return { admin: true }; }
  find(id: string) {
    if (id.startsWith("0")) throw new NotFoundException(`item ${id} does not exist`);
    if (id.startsWith("1")) throw new HttpError(409, "conflict", { detail: "it changed" });
    if (id.startsWith("2")) throw new Error("password=hunter2 leaked by a bug");
    return { id };
  }
  create(body: ItemRequest) { return created(body, "items/1"); }
  remove() { return noContent(); }
  remote(path: string) { return this.client.get("stock", "/levels/:id", { params: { id: path }, credentials: "caller" }); }
}
Reflect.defineMetadata("design:paramtypes", [UpstreamClient], ItemsController);
decorate(ItemsController, Controller("items"));
member(ItemsController, "open", [Get("open"), Public()]);
member(ItemsController, "mine", [Get("mine"), Authenticated()], [CurrentPrincipal()]);
member(ItemsController, "list", [Get(), RequireScopes("items:read")], [Query("page", check({ type: "integer", min: 0, default: 0 })), Query("q", check({}))]);
member(ItemsController, "admin", [Get("admin"), RequireScopes("items:read"), RequireRoles("admin", "root")]);
member(ItemsController, "find", [Get(":id"), RequireScopes("items:read")], [Param("id", uuid())]);
member(ItemsController, "create", [Post(), RequireScopes("items:write")], [Body()], [ItemRequest]);
member(ItemsController, "remove", [Delete(":id"), RequireScopes("items:write")]);
member(ItemsController, "remote", [Get("remote/:id"), RequireScopes("items:read")], [Param("id")]);

export class ItemsModule {}
decorate(ItemsModule, Module({ controllers: [ItemsController] }));

/** A module with one controller, for the start-up checks. */
export function moduleOf(cls: Type<unknown>): Type<unknown> {
  class M {}
  decorate(M, Module({ controllers: [cls] }));
  return M;
}
