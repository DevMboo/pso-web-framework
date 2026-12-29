import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { ProductsController } from "./controllers/products.controller";
import { ProductEntity } from "./entities/product.entity";
import { ProductsRepository } from "./repositories/products.repository";
import { ProductsService } from "./services/products.service";

/** Everything of products: what is not listed here does not exist for NestJS. */
@Module({
  imports: [TypeOrmModule.forFeature([ProductEntity])],
  controllers: [ProductsController],
  providers: [ProductsService, ProductsRepository],
  exports: [],
})
export class ProductsModule {}
