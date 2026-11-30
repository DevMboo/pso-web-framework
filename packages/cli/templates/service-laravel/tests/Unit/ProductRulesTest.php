<?php

namespace Tests\Unit;

use App\Http\Requests\ProductRequest;
use Illuminate\Support\Facades\Validator;
use PHPUnit\Framework\Attributes\DataProvider;
use Pso\Testing\PsoAssertions;
use Tests\TestCase;

/** Unit tests (PSO Testing: Arrange, Act, Assert): the request rules of a product, with Laravel's validator, without HTTP or a database. */
class ProductRulesTest extends TestCase
{
    use PsoAssertions;

    private const VALID = ['sku' => 'KB-100', 'name' => 'Keyboard', 'price' => '49.90'];

    private function errorsOf(array $data): array
    {
        return Validator::make($data, (new ProductRequest())->rules(), (new ProductRequest())->messages())->errors()->toArray();
    }

    public function testAValidProductHasNoError(): void
    {
        $this->assertStructure([], $this->errorsOf(self::VALID));
    }

    /** @return array<string, array{string, mixed}> */
    public static function invalidValues(): array
    {
        return ['lower-case sku' => ['sku', 'kb 100'], 'empty name' => ['name', ''], 'negative price' => ['price', '-1'], 'three decimals' => ['price', '1.234']];
    }

    #[DataProvider('invalidValues')]
    public function testAnInvalidValueIsRefusedOnItsField(string $field, mixed $value): void
    {
        $this->assertContains($field, array_keys($this->errorsOf([...self::VALID, $field => $value])));
    }

    public function testTheSkuMessageExplainsTheFormat(): void
    {
        $this->assertMatchesShape(['sku' => ['must contain only upper-case letters, digits and inner hyphens (for example KB-100)']], $this->errorsOf([...self::VALID, 'sku' => 'kb 100']));
    }
}
