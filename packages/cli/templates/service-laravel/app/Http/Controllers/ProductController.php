<?php

namespace App\Http\Controllers;

use App\Http\Requests\ProductRequest;
use App\Http\Resources\ProductResource;
use App\Models\Product;
use App\Services\ProductService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Pso\Problems\ProblemException;

/** The products API. Authentication and scopes are enforced by PSO middleware (routes/api.php); business rules live in ProductService. */
class ProductController
{
    public function __construct(private readonly ProductService $service)
    {
    }

    public function index(Request $request): JsonResponse
    {
        $int = fn (string $k, int $d): int => filter_var($request->query($k, (string) $d), FILTER_VALIDATE_INT) !== false
            ? (int) $request->query($k, (string) $d) : throw new ProblemException('bad_request', "{$k} must be an integer");
        $active = $request->query('active');
        return new JsonResponse($this->service->list($request->query('sku'), $request->query('name'), $active === null ? null : filter_var($active, FILTER_VALIDATE_BOOLEAN),
            $int('page', 0), $int('size', 20), $request->query('sort')));
    }

    public function store(ProductRequest $request): JsonResponse
    {
        $p = $this->service->create($request->validated());
        return (new ProductResource($p))->response()->setStatusCode(201)->header('Location', '/' . $request->path() . '/' . $p->id);
    }

    public function show(Product $product): ProductResource
    {
        return new ProductResource($product);
    }

    public function update(ProductRequest $request, Product $product): ProductResource
    {
        return new ProductResource($this->service->update($product, $request->validated()));
    }

    public function destroy(Product $product): Response
    {
        $product->delete();
        return response()->noContent();
    }
}
