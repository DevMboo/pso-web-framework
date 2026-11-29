<?php

namespace App\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;

/** The body of POST /products and PUT /products/{id}. Authorization was already decided by pso.scopes before this runs. */
class ProductRequest extends FormRequest
{
    public function rules(): array
    {
        return [
            'sku' => ['required', 'string', 'min:3', 'max:64', 'regex:/^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$/D'],
            'name' => ['required', 'string', 'min:1', 'max:120'],
            'description' => ['nullable', 'string', 'max:2000'],
            'price' => ['required', 'decimal:0,2', 'gte:0', 'lte:9999999999.99'],
            'active' => ['sometimes', 'boolean'],
        ];
    }

    public function messages(): array
    {
        return ['sku.regex' => 'must contain only upper-case letters, digits and inner hyphens (for example KB-100)'];
    }

    /** Text is trimmed once, here (Laravel's TrimStrings middleware is not part of an API-only pipeline). */
    protected function prepareForValidation(): void
    {
        foreach (['sku', 'name', 'description'] as $k) {
            if (is_string($this->input($k))) {
                $this->merge([$k => trim($this->input($k))]);
            }
        }
    }
}
