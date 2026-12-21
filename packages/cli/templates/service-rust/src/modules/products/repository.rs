//! The SQL of products: each function is one statement over PostgreSQL, and says what the database said. What that means (a missing
//! product, a taken SKU) is the service's call. Every value travels as a bound parameter, never inside the SQL text.

use pso::data::{Connection, DataError, ToSql};
use pso::{Timestamp, Uuid};

use super::model::{COLUMNS, Product};
use super::request::{ListQuery, ProductInput};

/// Inserts a product (version 0).
///
/// # Errors
/// The database error, a unique violation included.
pub async fn insert(db: &mut Connection, id: Uuid, input: &ProductInput, active: bool, now: Timestamp) -> Result<Product, DataError> {
    let sql = format!(
        "INSERT INTO products (id, sku, name, description, price, active, created_at, updated_at, version) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0) RETURNING {COLUMNS}"
    );
    let params: [&dyn ToSql; 7] = [&id, &input.sku, &input.name, &input.description, &input.price, &active, &now];
    Product::from_row(&db.query_one(&sql, &params).await?)
}

/// The products of a page, and how many match across every page.
///
/// # Errors
/// The database error.
pub async fn page(db: &mut Connection, query: &ListQuery) -> Result<(Vec<Product>, i64), DataError> {
    let mut filters = Vec::new();
    let mut params: Vec<&dyn ToSql> = Vec::new();
    if let Some(sku) = &query.sku {
        params.push(sku);
        filters.push(format!("sku = ${}", params.len()));
    }
    let pattern = query.name.as_ref().map(|name| format!("%{}%", escape_like(&name.to_lowercase())));
    if let Some(pattern) = &pattern {
        params.push(pattern);
        filters.push(format!("lower(name) LIKE ${} ESCAPE '\\'", params.len()));
    }
    if let Some(active) = &query.active {
        params.push(active);
        filters.push(format!("active = ${}", params.len()));
    }
    let filter = if filters.is_empty() { String::new() } else { format!(" WHERE {}", filters.join(" AND ")) };
    let total: i64 = db.query_one(&format!("SELECT count(*) FROM products{filter}"), &params).await?.get(0)?;
    let offset = query.page.saturating_mul(query.size);
    params.push(&query.size);
    params.push(&offset);
    // the column and direction come from a fixed list (request::SORTABLE); ties are broken by id, so a page never repeats or skips a row
    let direction = if query.descending { "DESC" } else { "ASC" };
    let sql = format!(
        "SELECT {COLUMNS} FROM products{filter} ORDER BY {} {direction}, id ASC LIMIT ${} OFFSET ${}",
        query.sort_column,
        params.len() - 1,
        params.len()
    );
    let items = db.query(&sql, &params).await?.iter().map(Product::from_row).collect::<Result<Vec<_>, _>>()?;
    Ok((items, total))
}

/// A product, when it exists.
///
/// # Errors
/// The database error.
pub async fn find(db: &mut Connection, id: Uuid) -> Result<Option<Product>, DataError> {
    let row = db.query_opt(&format!("SELECT {COLUMNS} FROM products WHERE id = $1"), &[&id]).await?;
    row.as_ref().map(Product::from_row).transpose()
}

/// The version and the `active` flag of a product, when it exists.
///
/// # Errors
/// The database error.
pub async fn version_and_active(db: &mut Connection, id: Uuid) -> Result<Option<(i64, bool)>, DataError> {
    match db.query_opt("SELECT version, active FROM products WHERE id = $1", &[&id]).await? {
        Some(row) => Ok(Some((row.get("version")?, row.get("active")?))),
        None => Ok(None),
    }
}

/// Replaces a product if it is still at `version`; `None` when another request changed it in between.
///
/// # Errors
/// The database error, a unique violation included.
pub async fn update(
    db: &mut Connection,
    id: Uuid,
    version: i64,
    input: &ProductInput,
    active: bool,
    now: Timestamp,
) -> Result<Option<Product>, DataError> {
    let sql = format!(
        "UPDATE products SET sku = $1, name = $2, description = $3, price = $4, active = $5, updated_at = $6, version = version + 1 \
         WHERE id = $7 AND version = $8 RETURNING {COLUMNS}"
    );
    let params: [&dyn ToSql; 8] = [&input.sku, &input.name, &input.description, &input.price, &active, &now, &id, &version];
    db.query_opt(&sql, &params).await?.as_ref().map(Product::from_row).transpose()
}

/// Deletes a product; how many rows went (0 or 1).
///
/// # Errors
/// The database error.
pub async fn delete(db: &mut Connection, id: Uuid) -> Result<u64, DataError> {
    db.execute("DELETE FROM products WHERE id = $1", &[&id]).await
}

/// `text` for a `LIKE ... ESCAPE '\'` pattern: `%`, `_` and `\` match themselves.
fn escape_like(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '%' | '_' | '\\') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}
