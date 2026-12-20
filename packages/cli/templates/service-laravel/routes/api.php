<?php

use App\Http\Controllers\ProductController; // pso:crud
use Illuminate\Support\Facades\Route;

// Every route here needs a valid bearer token (pso.auth, deny by default) and lives under the service prefix (PSO_SERVICE_PREFIX).
// pso:crud-begin
// Reading products needs products:read, writing products:write; a public route opens itself with ->withoutMiddleware('pso.auth').
Route::middleware('pso.scopes:products:read')->group(function (): void {
    Route::get('products', [ProductController::class, 'index']);
    Route::get('products/{product}', [ProductController::class, 'show'])->whereUuid('product');
});
Route::middleware('pso.scopes:products:write')->group(function (): void {
    Route::post('products', [ProductController::class, 'store']);
    Route::put('products/{product}', [ProductController::class, 'update'])->whereUuid('product');
    Route::delete('products/{product}', [ProductController::class, 'destroy'])->whereUuid('product');
});
// pso:crud-end
