//! What the API returns: a product, and a page of them. Internal columns (`version`) never leave the service.

use pso::data::{DataError, Row};
use pso::{Decimal, Json, Timestamp, Uuid};

/// A product.
#[derive(Clone, Debug, PartialEq, Eq, Json)]
pub struct Product {
    /// The id.
    pub id: Uuid,
    /// The SKU.
    pub sku: String,
    /// The name.
    pub name: String,
    /// The description.
    pub description: Option<String>,
    /// The price, always with two decimal places (`"49.90"`).
    pub price: Decimal,
    /// Whether the product is on sale.
    pub active: bool,
    /// When it was created (UTC).
    pub created_at: Timestamp,
    /// When it last changed (UTC).
    pub updated_at: Timestamp,
}

/// The columns of [`Product::from_row`], in order.
pub const COLUMNS: &str = "id, sku, name, description, price, active, created_at, updated_at";

impl Product {
    /// The product in a row of [`COLUMNS`].
    ///
    /// # Errors
    /// When a column does not have the expected type.
    pub fn from_row(row: &Row) -> Result<Product, DataError> {
        Ok(Product {
            id: row.get("id")?,
            sku: row.get("sku")?,
            name: row.get("name")?,
            description: row.get("description")?,
            price: row.get("price")?,
            active: row.get("active")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }
}

/// A page of products: the contract of every list endpoint.
#[derive(Clone, Debug, PartialEq, Eq, Json)]
pub struct ProductPage {
    /// The products of the page.
    pub items: Vec<Product>,
    /// The page, from 0.
    pub page: i64,
    /// The page size.
    pub size: i64,
    /// How many products match, across every page.
    pub total_items: i64,
    /// How many pages there are.
    pub total_pages: i64,
}
