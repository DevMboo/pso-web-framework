//! The rules of products: a unique SKU, optimistic concurrency (`version`), what a missing product means. The SQL is the repository's.

use pso::data::DataError;
use pso::{Pool, Problem, Timestamp, Uuid};

use super::model::{Product, ProductPage};
use super::repository;
use super::request::{ListQuery, ProductInput};

/// Creates a product, on sale unless the input says otherwise.
///
/// # Errors
/// `409` when the SKU is taken; the database problems otherwise.
pub async fn create(db: &Pool, input: &ProductInput) -> Result<Product, Problem> {
    let id = Uuid::new_v4().map_err(|_| Problem::internal())?;
    let mut db = db.get().await?;
    let active = input.active.unwrap_or(true);
    repository::insert(&mut db, id, input, active, Timestamp::now()).await.map_err(|e| sku_taken(e, &input.sku))
}

/// A page of products.
///
/// # Errors
/// The database problems.
pub async fn list(db: &Pool, query: &ListQuery) -> Result<ProductPage, Problem> {
    let mut db = db.get().await?;
    let (items, total) = repository::page(&mut db, query).await?;
    let total_pages = if total == 0 { 0 } else { (total + query.size - 1) / query.size };
    Ok(ProductPage { items, page: query.page, size: query.size, total_items: total, total_pages })
}

/// A product.
///
/// # Errors
/// `404` when it does not exist.
pub async fn find(db: &Pool, id: Uuid) -> Result<Product, Problem> {
    let mut db = db.get().await?;
    repository::find(&mut db, id).await?.ok_or_else(|| not_found(id))
}

/// Replaces a product; `active` is unchanged when the input does not give it.
///
/// # Errors
/// `404` when it does not exist, `409` when the SKU is taken or another request changed it in between.
pub async fn update(db: &Pool, id: Uuid, input: &ProductInput) -> Result<Product, Problem> {
    let mut db = db.get().await?;
    let (version, active) = repository::version_and_active(&mut db, id).await?.ok_or_else(|| not_found(id))?;
    let active = input.active.unwrap_or(active);
    let updated = repository::update(&mut db, id, version, input, active, Timestamp::now()).await.map_err(|e| sku_taken(e, &input.sku))?;
    updated.ok_or_else(|| Problem::conflict().detail("the product was changed by another request; read it again and retry"))
}

/// Deletes a product.
///
/// # Errors
/// `404` when it does not exist.
pub async fn delete(db: &Pool, id: Uuid) -> Result<(), Problem> {
    let mut db = db.get().await?;
    match repository::delete(&mut db, id).await? {
        0 => Err(not_found(id)),
        _ => Ok(()),
    }
}

fn not_found(id: Uuid) -> Problem {
    Problem::not_found().detail(format!("product {id} does not exist"))
}

fn sku_taken(error: DataError, sku: &str) -> Problem {
    if error.is_unique_violation() && error.constraint() == Some("uk_products_sku") {
        Problem::conflict().detail(format!("a product with sku {sku} already exists"))
    } else {
        error.into()
    }
}
