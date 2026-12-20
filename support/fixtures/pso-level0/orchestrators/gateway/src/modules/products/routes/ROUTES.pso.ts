import { defineRoutes } from "@pso/http";
import { ProductController } from "../controllers/product.controller";

// The endpoints of the products module and their access policy. Nothing else of ProductController is reachable.
//   products:read  / products:write   scopes of the JWT (the identity provider's roles); the microservice checks them again
//   metadata.services      the services an action may call (UpstreamClient refuses any other), here "catalog"
// A literal path wins over a parameter: the public /products/options is never taken for /products/:id.
export default defineRoutes({
  routes: [
    { method: "GET", path: "/products/options", controller: ProductController, action: "options", security: { public: true } },
    { method: "GET", path: "/products", controller: ProductController, action: "list", security: { guard: "jwt", scopes: ["products:read"] }, metadata: { services: ["catalog"] }, responses: { 200: "ProductPageResponse", 400: "problem", 401: "problem", 403: "problem" } },
    { method: "GET", path: "/products/:id", controller: ProductController, action: "find", security: { guard: "jwt", scopes: ["products:read"] }, metadata: { services: ["catalog"] }, responses: { 200: "ProductResponse", 404: "problem" } },
    { method: "POST", path: "/products", controller: ProductController, action: "create", security: { guard: "jwt", scopes: ["products:write"] }, metadata: { services: ["catalog"] }, responses: { 201: "ProductResponse", 400: "problem", 409: "problem" } },
    { method: "PUT", path: "/products/:id", controller: ProductController, action: "update", security: { guard: "jwt", scopes: ["products:write"] }, metadata: { services: ["catalog"] }, responses: { 200: "ProductResponse", 400: "problem", 404: "problem", 409: "problem" } },
    { method: "DELETE", path: "/products/:id", controller: ProductController, action: "remove", security: { guard: "jwt", scopes: ["products:write"] }, metadata: { services: ["catalog"] }, responses: { 204: "void", 404: "problem" } },
  ],
});
