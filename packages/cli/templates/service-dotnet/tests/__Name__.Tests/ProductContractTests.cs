using Pso.Testing;
using Xunit;
using {{Name}}.Contracts;
using {{Name}}.Domain;

namespace {{Name}}.Tests;

/// <summary>Unit tests (PSO Testing: Arrange, Act, Assert): how a product leaves the service, without HTTP or a database.</summary>
public sealed class ProductContractTests
{
    private static Product Sample() => new() { Id = Guid.Parse("7b7b0c39-0f3b-4b52-8c6b-1d7b4ce9f001"), Sku = "KB-100", Name = "Keyboard", Price = 49.9m, Active = true, CreatedAt = new DateTime(2026, 1, 1, 12, 0, 0, DateTimeKind.Unspecified), UpdatedAt = new DateTime(2026, 1, 2, 12, 0, 0, DateTimeKind.Unspecified) };

    [Fact]
    public void TheResponseCarriesTheContractFieldsWithAnExactPrice()
    {
        var response = ProductResponse.Of(Sample());
        PsoAssert.Matches(new { sku = "KB-100", name = "Keyboard", price = "49.90", active = true }, response);
    }

    [Fact]
    public void TimestampsLeaveTheServiceAsUtc()
    {
        var response = ProductResponse.Of(Sample());
        PsoAssert.Equivalent(new[] { DateTimeKind.Utc, DateTimeKind.Utc }, new[] { response.CreatedAt.Kind, response.UpdatedAt.Kind });
    }
}
