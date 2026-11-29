using Microsoft.EntityFrameworkCore;
using Pso.Problems;
using {{Name}}.Contracts;
using {{Name}}.Data;
using {{Name}}.Domain;

namespace {{Name}}.Services;

/// <summary>The business rules of products: uniqueness of the SKU, optimistic concurrency, validated paging and sorting.</summary>
public sealed class ProductService({{Name}}DbContext db)
{
    public const int MaxPageSize = 100;
    private static readonly string[] Sortable = ["sku", "name", "price", "createdAt"];

    public async Task<ProductResponse> CreateAsync(ProductRequest r, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var p = new Product { Id = Guid.NewGuid(), Sku = r.Sku.Trim(), Name = r.Name.Trim(), Description = r.Description?.Trim(), Price = r.Price!.Value, Active = r.Active ?? true, CreatedAt = now, UpdatedAt = now };
        db.Products.Add(p);
        await SaveAsync(p.Sku, ct);
        return ProductResponse.Of(p);
    }

    public async Task<PageResponse<ProductResponse>> ListAsync(string? sku, string? name, bool? active, int page, int size, string? sort, CancellationToken ct)
    {
        if (page < 0) throw new PsoProblemException("bad_request", "page must be 0 or greater");
        if (size < 1 || size > MaxPageSize) throw new PsoProblemException("bad_request", $"size must be between 1 and {MaxPageSize}");
        var (field, desc) = ParseSort(sort);
        var q = db.Products.AsNoTracking().AsQueryable();
        if (!string.IsNullOrEmpty(sku)) q = q.Where(p => p.Sku == sku);
        if (!string.IsNullOrEmpty(name)) { var n = name.ToLower(); q = q.Where(p => p.Name.ToLower().Contains(n)); } // case-insensitive, translated by the provider
        if (active is not null) q = q.Where(p => p.Active == active);
        var total = await q.LongCountAsync(ct);
        q = (field, desc) switch
        {
            ("sku", false) => q.OrderBy(p => p.Sku), ("sku", true) => q.OrderByDescending(p => p.Sku),
            ("name", false) => q.OrderBy(p => p.Name), ("name", true) => q.OrderByDescending(p => p.Name),
            ("price", false) => q.OrderBy(p => p.Price), ("price", true) => q.OrderByDescending(p => p.Price),
            (_, false) => q.OrderBy(p => p.CreatedAt), (_, true) => q.OrderByDescending(p => p.CreatedAt),
        };
        // ties are broken by id: a page never repeats or skips a row
        var items = await ((IOrderedQueryable<Product>)q).ThenBy(p => p.Id).Skip(page * size).Take(size).ToListAsync(ct);
        return new PageResponse<ProductResponse>(items.Select(ProductResponse.Of).ToList(), page, size, total, (int)((total + size - 1) / size));
    }

    public async Task<ProductResponse> FindAsync(Guid id, CancellationToken ct) => ProductResponse.Of(await Load(id, ct));

    public async Task<ProductResponse> UpdateAsync(Guid id, ProductRequest r, CancellationToken ct)
    {
        var p = await Load(id, ct);
        p.Sku = r.Sku.Trim();
        p.Name = r.Name.Trim();
        p.Description = r.Description?.Trim();
        p.Price = r.Price!.Value;
        if (r.Active is not null) p.Active = r.Active.Value;
        p.UpdatedAt = DateTime.UtcNow;
        p.Version++;
        await SaveAsync(p.Sku, ct);
        return ProductResponse.Of(p);
    }

    public async Task DeleteAsync(Guid id, CancellationToken ct)
    {
        db.Products.Remove(await Load(id, ct));
        await db.SaveChangesAsync(ct);
    }

    private async Task<Product> Load(Guid id, CancellationToken ct) =>
        await db.Products.FirstOrDefaultAsync(p => p.Id == id, ct) ?? throw PsoProblemException.NotFound($"product {id} does not exist");

    private async Task SaveAsync(string sku, CancellationToken ct)
    {
        try { await db.SaveChangesAsync(ct); }
        catch (DbUpdateConcurrencyException) { throw PsoProblemException.Conflict("the product was changed by another request; read it again and retry"); }
        catch (DbUpdateException e) when (e.InnerException?.Message.Contains("uk_products_sku", StringComparison.Ordinal) == true || e.InnerException?.Message.Contains("UNIQUE", StringComparison.Ordinal) == true)
        {
            throw PsoProblemException.Conflict($"a product with sku {sku} already exists");
        }
    }

    private static (string Field, bool Desc) ParseSort(string? sort)
    {
        var value = string.IsNullOrWhiteSpace(sort) ? "createdAt,desc" : sort.Trim();
        var parts = value.Split(',');
        if (parts.Length > 2) throw new PsoProblemException("bad_request", "sort is field or field,asc or field,desc");
        if (!Sortable.Contains(parts[0])) throw new PsoProblemException("bad_request", $"sort must be one of {string.Join(", ", Sortable.Order(StringComparer.Ordinal))}");
        var dir = parts.Length == 2 ? parts[1] : "asc";
        if (dir is not ("asc" or "desc")) throw new PsoProblemException("bad_request", "the sort direction must be asc or desc");
        return (parts[0], dir == "desc");
    }
}
