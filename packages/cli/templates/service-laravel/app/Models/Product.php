<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;

/**
 * A product of the catalog (the reference CRUD of every new PSO service). Money is an exact decimal, timestamps are UTC.
 *
 * @property string $id
 * @property string $sku
 * @property string $name
 * @property string|null $description
 * @property string $price
 * @property bool $active
 * @property int $version
 */
class Product extends Model
{
    use HasUuids;

    protected $table = 'products';
    protected $fillable = ['sku', 'name', 'description', 'price', 'active'];
    protected $attributes = ['active' => true, 'version' => 0];
    protected $hidden = ['version'];

    protected function casts(): array
    {
        return ['price' => 'decimal:2', 'active' => 'boolean', 'version' => 'integer', 'created_at' => 'immutable_datetime', 'updated_at' => 'immutable_datetime'];
    }
}
