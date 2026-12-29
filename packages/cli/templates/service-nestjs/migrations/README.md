# Migrations

SQL files named `V<n>__<name>.sql` (`V2__add_product_stock.sql`), applied in version order when the service starts, each in its own
transaction. An applied file must not change: its checksum is recorded in `pso_schema_history`, and a changed file stops the start. To
change the schema, add a new version.
