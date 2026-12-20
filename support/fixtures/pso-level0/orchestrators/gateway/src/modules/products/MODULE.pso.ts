import { defineModule } from "@pso/core";
import productsRoutes from "./routes/ROUTES.pso";
import { ProductController } from "./controllers/product.controller";
import { ProductService } from "./services/product.service";
import { ProductProvider } from "./providers/product.provider";

// The products module: what it owns and what it exposes. Discovered from src/modules/products/; registered by this declaration only.
export default defineModule({
  name: "products",
  controllers: [ProductController],
  providers: [ProductService, ProductProvider],
  routes: productsRoutes,
  imports: [],
  exports: [],
});
