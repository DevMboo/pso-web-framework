<?php

namespace App\Http\Resources;

use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** A product as the API returns it: the price as a JSON string ("12.50"), UTC timestamps; internal columns (version) never leave. */
class ProductResource extends JsonResource
{
    public static $wrap = null;

    public function toArray(Request $request): array
    {
        return [
            'id' => $this->id,
            'sku' => $this->sku,
            'name' => $this->name,
            'description' => $this->description,
            'price' => (string) $this->price, // the decimal:2 cast keeps the exact database value as a string
            'active' => (bool) $this->active,
            'createdAt' => $this->created_at?->utc()->format('Y-m-d\TH:i:s.v\Z'),
            'updatedAt' => $this->updated_at?->utc()->format('Y-m-d\TH:i:s.v\Z'),
        ];
    }
}
