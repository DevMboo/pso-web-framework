<?php

namespace App\Services;

use App\Http\Resources\ProductResource;
use App\Models\Product;
use Illuminate\Database\QueryException;
use Illuminate\Database\UniqueConstraintViolationException;
use Pso\Problems\ProblemException;

/** The business rules of products: uniqueness of the SKU, optimistic concurrency, validated paging and sorting. */
class ProductService
{
    public const MAX_PAGE_SIZE = 100;
    private const SORTABLE = ['sku' => 'sku', 'name' => 'name', 'price' => 'price', 'createdAt' => 'created_at'];

    public function create(array $data): Product
    {
        try {
            return Product::query()->create($data)->refresh();
        } catch (UniqueConstraintViolationException) {
            throw new ProblemException('conflict', "a product with sku {$data['sku']} already exists");
        }
    }

    /** @return array{items: list<array<string, mixed>>, page: int, size: int, totalItems: int, totalPages: int} */
    public function list(?string $sku, ?string $name, ?bool $active, int $page, int $size, ?string $sort): array
    {
        if ($page < 0) {
            throw new ProblemException('bad_request', 'page must be 0 or greater');
        }
        if ($size < 1 || $size > self::MAX_PAGE_SIZE) {
            throw new ProblemException('bad_request', 'size must be between 1 and ' . self::MAX_PAGE_SIZE);
        }
        $parts = explode(',', trim($sort ?? '') === '' ? 'createdAt,desc' : trim($sort));
        if (count($parts) > 2) {
            throw new ProblemException('bad_request', 'sort is field or field,asc or field,desc');
        }
        if (!isset(self::SORTABLE[$parts[0]])) {
            $allowed = array_keys(self::SORTABLE);
            sort($allowed);
            throw new ProblemException('bad_request', 'sort must be one of ' . implode(', ', $allowed));
        }
        $direction = $parts[1] ?? 'asc';
        if (!in_array($direction, ['asc', 'desc'], true)) {
            throw new ProblemException('bad_request', 'the sort direction must be asc or desc');
        }
        $q = Product::query();
        if ($sku !== null && $sku !== '') {
            $q->where('sku', $sku);
        }
        if ($name !== null && $name !== '') {
            $q->whereRaw('lower(name) like ?', ['%' . addcslashes(mb_strtolower($name), '%_\\') . '%']);
        }
        if ($active !== null) {
            $q->where('active', $active);
        }
        $total = (clone $q)->count();
        // ties are broken by id: a page never repeats or skips a row
        $items = $q->orderBy(self::SORTABLE[$parts[0]], $direction)->orderBy('id')->offset($page * $size)->limit($size)->get();
        return ['items' => ProductResource::collection($items)->resolve(), 'page' => $page, 'size' => $size, 'totalItems' => $total, 'totalPages' => $total ? (int) ceil($total / $size) : 0];
    }

    public function update(Product $p, array $data): Product
    {
        try {
            $changed = Product::query()->whereKey($p->id)->where('version', $p->version)
                ->update($data + ['version' => $p->version + 1, 'updated_at' => now('UTC')]);
        } catch (UniqueConstraintViolationException) {
            throw new ProblemException('conflict', "a product with sku {$data['sku']} already exists");
        }
        if ($changed === 0) {
            throw new ProblemException('conflict', 'the product was changed by another request; read it again and retry');
        }
        return $p->refresh();
    }
}
