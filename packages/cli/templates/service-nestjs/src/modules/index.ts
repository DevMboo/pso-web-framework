import type { Type } from "@nestjs/common";
import { ProductsModule } from "./products/MODULE.pso"; // pso:crud

/** The modules of this service (pso make:module <name> adds one). A module that is not here has no routes. */
export const modules: Type<unknown>[] = [
  ProductsModule, // pso:crud
];
