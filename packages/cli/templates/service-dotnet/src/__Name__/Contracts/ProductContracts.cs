using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.Text.Json.Serialization;
using {{Name}}.Domain;

namespace {{Name}}.Contracts;

/// <summary>The body of POST /products and PUT /products/{id}. Validation attributes sit on the constructor parameters (what MVC validates on a
/// record); text is trimmed by the service; the price is an exact decimal (a JSON number or string).</summary>
public sealed record ProductRequest(
    [Required, StringLength(64, MinimumLength = 3), RegularExpression("^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$", ErrorMessage = "must contain only upper-case letters, digits and inner hyphens (for example KB-100)")] string Sku,
    [Required, StringLength(120, MinimumLength = 1)] string Name,
    [StringLength(2000)] string? Description,
    [Required, Range(typeof(decimal), "0.00", "9999999999.99", ParseLimitsInInvariantCulture = true)][property: JsonNumberHandling(JsonNumberHandling.AllowReadingFromString)] decimal? Price,
    bool? Active);

/// <summary>A product as the API returns it. The price is a JSON string ("12.50") so its exact value survives every client.</summary>
public sealed record ProductResponse(Guid Id, string Sku, string Name, string? Description, string Price, bool Active, DateTime CreatedAt, DateTime UpdatedAt)
{
    public static ProductResponse Of(Product p) =>
        new(p.Id, p.Sku, p.Name, p.Description, p.Price.ToString("0.00", CultureInfo.InvariantCulture), p.Active, DateTime.SpecifyKind(p.CreatedAt, DateTimeKind.Utc), DateTime.SpecifyKind(p.UpdatedAt, DateTimeKind.Utc));
}

/// <summary>The paginated contract of every list endpoint.</summary>
public sealed record PageResponse<T>(IReadOnlyList<T> Items, int Page, int Size, long TotalItems, int TotalPages);
