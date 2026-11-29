using Microsoft.AspNetCore.Mvc;
using Pso.Security;
using {{Name}}.Contracts;
using {{Name}}.Services;

namespace {{Name}}.Controllers;

/// <summary>
/// The products API. Authentication is enforced by PSO (a valid bearer token from the configured issuer); authorization is declared on each
/// action: reading needs products:read, writing products:write. Business rules live in ProductService.
/// </summary>
[ApiController]
[Route("products")]
public sealed class ProductsController(ProductService service) : ControllerBase
{
    [HttpPost]
    [RequireScopes("products:write")]
    public async Task<ActionResult<ProductResponse>> Create(ProductRequest request, CancellationToken ct)
    {
        var created = await service.CreateAsync(request, ct);
        return Created($"{Request.PathBase}{Request.Path}/{created.Id}", created);
    }

    [HttpGet]
    [RequireScopes("products:read")]
    public Task<PageResponse<ProductResponse>> List([FromQuery] string? sku, [FromQuery] string? name, [FromQuery] bool? active,
        [FromQuery] int page = 0, [FromQuery] int size = 20, [FromQuery] string? sort = null, CancellationToken ct = default) =>
        service.ListAsync(sku, name, active, page, size, sort, ct);

    [HttpGet("{id:guid}")]
    [RequireScopes("products:read")]
    public Task<ProductResponse> Find(Guid id, CancellationToken ct) => service.FindAsync(id, ct);

    [HttpPut("{id:guid}")]
    [RequireScopes("products:write")]
    public Task<ProductResponse> Update(Guid id, ProductRequest request, CancellationToken ct) => service.UpdateAsync(id, request, ct);

    [HttpDelete("{id:guid}")]
    [RequireScopes("products:write")]
    public async Task<IActionResult> Delete(Guid id, CancellationToken ct)
    {
        await service.DeleteAsync(id, ct);
        return NoContent();
    }
}
