namespace {{Name}}.Domain;

/// <summary>A product of the catalog (the reference CRUD of every new PSO service). Money is an exact decimal, timestamps are UTC.</summary>
public sealed class Product
{
    public Guid Id { get; set; }
    public string Sku { get; set; } = "";
    public string Name { get; set; } = "";
    public string? Description { get; set; }
    public decimal Price { get; set; }
    public bool Active { get; set; } = true;
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
    /// <summary>Optimistic concurrency: a concurrent change answers 409 instead of being lost.</summary>
    public long Version { get; set; }
}
