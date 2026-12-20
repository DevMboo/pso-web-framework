using Microsoft.EntityFrameworkCore;
using Pso.EntityFrameworkCore;
using {{Name}}.Domain; // pso:crud

namespace {{Name}}.Data;

public sealed class {{Name}}DbContext(DbContextOptions<{{Name}}DbContext> options) : DbContext(options)
{
    public DbSet<Product> Products => Set<Product>(); // pso:crud

    protected override void OnModelCreating(ModelBuilder m)
    {
        // pso:crud-begin
        m.Entity<Product>(e =>
        {
            e.ToTable("products");
            e.HasKey(x => x.Id);
            e.Property(x => x.Id).HasColumnName("id");
            e.Property(x => x.Sku).HasColumnName("sku").HasMaxLength(64).IsRequired();
            e.HasIndex(x => x.Sku).IsUnique().HasDatabaseName("uk_products_sku");
            e.Property(x => x.Name).HasColumnName("name").HasMaxLength(120).IsRequired();
            e.HasIndex(x => x.Name).HasDatabaseName("ix_products_name");
            e.Property(x => x.Description).HasColumnName("description").HasMaxLength(2000);
            e.Property(x => x.Price).HasColumnName("price").HasPrecision(12, 2);
            e.HasIndex(x => x.Price).HasDatabaseName("ix_products_price");
            e.Property(x => x.Active).HasColumnName("active").HasDefaultValue(true);
            e.Property(x => x.CreatedAt).HasColumnName("created_at");
            e.Property(x => x.UpdatedAt).HasColumnName("updated_at");
            e.HasIndex(x => new { x.CreatedAt, x.Id }).HasDatabaseName("ix_products_created_at");
            e.Property(x => x.Version).HasColumnName("version").IsConcurrencyToken();
            if (Database.IsNpgsql()) // PostgreSQL DDL (the tests run the model on SQLite, which has no char_length)
            {
                e.ToTable(t =>
                {
                    t.HasCheckConstraint("ck_products_sku_length", "char_length(sku) >= 3");
                    t.HasCheckConstraint("ck_products_price_range", "price >= 0.00 AND price <= 9999999999.99");
                });
            }
        });
        // pso:crud-end
        m.AddPsoOutbox(); // pso_outbox: events stored in the same transaction as the data (pso dispatch:outbox)
    }
}
