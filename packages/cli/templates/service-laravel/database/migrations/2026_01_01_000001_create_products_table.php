<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

// Products. Migrations are append-only: never edit an applied one, add a new one (pso make:migration <name>).
return new class () extends Migration {
    public function up(): void
    {
        Schema::create('products', function (Blueprint $t): void {
            $t->uuid('id')->primary();
            $t->string('sku', 64)->unique('uk_products_sku');
            $t->string('name', 120);
            $t->text('description')->nullable();
            $t->decimal('price', 12, 2);
            $t->boolean('active')->default(true);
            $t->timestampTz('created_at');
            $t->timestampTz('updated_at');
            $t->bigInteger('version')->default(0);
            $t->index('price', 'ix_products_price');
            $t->index(['created_at', 'id'], 'ix_products_created_at');
        });
        if (DB::getDriverName() === 'pgsql') { // PostgreSQL DDL (the tests run the schema on SQLite)
            DB::statement('CREATE INDEX ix_products_name ON products (lower(name))');
            DB::statement('ALTER TABLE products ADD CONSTRAINT ck_products_sku_length CHECK (char_length(sku) >= 3)');
            DB::statement('ALTER TABLE products ADD CONSTRAINT ck_products_price_range CHECK (price >= 0.00 AND price <= 9999999999.99)');
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('products');
    }
};
