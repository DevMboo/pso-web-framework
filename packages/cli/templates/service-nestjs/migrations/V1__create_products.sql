-- The products of the default CRUD. Money is numeric (exact); times are UTC; version is the optimistic lock and never leaves the service.
CREATE TABLE products (
    id          uuid           PRIMARY KEY,
    sku         varchar(64)    NOT NULL,
    name        varchar(120)   NOT NULL,
    description text,
    price       numeric(12, 2) NOT NULL,
    active      boolean        NOT NULL DEFAULT true,
    created_at  timestamptz    NOT NULL,
    updated_at  timestamptz    NOT NULL,
    version     bigint         NOT NULL DEFAULT 0,
    CONSTRAINT uk_products_sku UNIQUE (sku),
    CONSTRAINT ck_products_sku_length CHECK (char_length(sku) >= 3),
    CONSTRAINT ck_products_price_range CHECK (price >= 0.00 AND price <= 9999999999.99)
);

CREATE INDEX ix_products_name ON products (lower(name));
CREATE INDEX ix_products_price ON products (price);
CREATE INDEX ix_products_created_at ON products (created_at, id);
