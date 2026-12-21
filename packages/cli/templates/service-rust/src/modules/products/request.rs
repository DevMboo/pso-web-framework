//! What a client may send: the body of `POST` and `PUT /products`, and the query of `GET /products`. Every rule is checked here, and
//! every broken rule is reported at once, on its field.

use pso::{Decimal, FieldProblem, Json, Problem, Request};

/// The body of `POST /products` and `PUT /products/{id}`. A member outside the contract is refused.
#[derive(Clone, Debug, Json)]
pub struct ProductRequest {
    /// `KB-100`: upper-case letters, digits and inner dashes, 3 to 64 characters.
    pub sku: String,
    /// 1 to 120 characters.
    pub name: String,
    /// At most 2000 characters.
    pub description: Option<String>,
    /// 0.00 to 9999999999.99, at most two decimal places; a JSON string (`"12.50"`) keeps the exact value.
    pub price: Decimal,
    /// Whether the product is on sale (default: `true` when created, unchanged when updated).
    pub active: Option<bool>,
}

/// A request that follows every rule, with its text trimmed and its price at two decimal places.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProductInput {
    /// The SKU.
    pub sku: String,
    /// The name.
    pub name: String,
    /// The description (`None` when absent or blank).
    pub description: Option<String>,
    /// The price, with scale 2.
    pub price: Decimal,
    /// Whether the product is on sale, when given.
    pub active: Option<bool>,
}

/// The highest price, 9999999999.99, in cents.
const MAX_PRICE_CENTS: i128 = 999_999_999_999;

impl ProductRequest {
    /// The request with its rules checked.
    ///
    /// # Errors
    /// `400 Validation failed` listing each broken rule on its field.
    pub fn validate(self) -> Result<ProductInput, Problem> {
        let mut errors = Vec::new();
        let sku = self.sku.trim().to_owned();
        if !(3..=64).contains(&sku.chars().count()) {
            errors.push(FieldProblem::new("sku", "must have 3 to 64 characters"));
        } else if !is_sku(&sku) {
            errors.push(FieldProblem::new("sku", "must be upper-case letters, digits and inner dashes (KB-100)"));
        }
        let name = self.name.trim().to_owned();
        if !(1..=120).contains(&name.chars().count()) {
            errors.push(FieldProblem::new("name", "must have 1 to 120 characters"));
        }
        let description = self.description.map(|d| d.trim().to_owned()).filter(|d| !d.is_empty());
        if description.as_ref().is_some_and(|d| d.chars().count() > 2000) {
            errors.push(FieldProblem::new("description", "must have at most 2000 characters"));
        }
        // at two decimal places: 12.5 is 12.50; 12.555 has no such form and is refused
        let price = self.price.rescale(2);
        let above_max = Decimal::new(MAX_PRICE_CENTS, 2).is_some_and(|max| self.price > max);
        if self.price.is_negative() || above_max {
            errors.push(FieldProblem::new("price", "must be between 0.00 and 9999999999.99"));
        } else if price.is_none() {
            errors.push(FieldProblem::new("price", "must have at most 2 decimal places"));
        }
        match price {
            Some(price) if errors.is_empty() => Ok(ProductInput { sku, name, description, price, active: self.active }),
            _ => Err(Problem::validation(errors)),
        }
    }
}

fn is_sku(sku: &str) -> bool {
    let allowed = |c: char| c.is_ascii_uppercase() || c.is_ascii_digit();
    let first_last = sku.chars().next().is_some_and(allowed) && sku.chars().next_back().is_some_and(allowed);
    first_last && sku.chars().all(|c| allowed(c) || c == '-')
}

/// The columns a list can be sorted by: the name in the API, and the column.
pub const SORTABLE: [(&str, &str); 4] = [("createdAt", "created_at"), ("name", "name"), ("price", "price"), ("sku", "sku")];

/// The largest page.
pub const MAX_PAGE_SIZE: i64 = 100;

/// The query of `GET /products`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListQuery {
    /// Only this SKU.
    pub sku: Option<String>,
    /// Only names that contain this text (any case).
    pub name: Option<String>,
    /// Only products on sale, or not on sale.
    pub active: Option<bool>,
    /// The page, from 0.
    pub page: i64,
    /// The page size, 1 to 100.
    pub size: i64,
    /// The column to sort by.
    pub sort_column: &'static str,
    /// Whether the order is descending.
    pub descending: bool,
}

impl ListQuery {
    /// The query of `request`: `sku`, `name`, `active`, `page` (default 0), `size` (default 20) and `sort` (default `createdAt,desc`).
    ///
    /// # Errors
    /// `400` saying which parameter is wrong.
    pub fn from_request(request: &Request) -> Result<ListQuery, Problem> {
        let page = request.query_as::<i64>("page")?.unwrap_or(0);
        if page < 0 {
            return Err(Problem::bad_request().detail("page must be 0 or greater"));
        }
        let size = request.query_as::<i64>("size")?.unwrap_or(20);
        if !(1..=MAX_PAGE_SIZE).contains(&size) {
            return Err(Problem::bad_request().detail(format!("size must be between 1 and {MAX_PAGE_SIZE}")));
        }
        let (sort_column, descending) = parse_sort(request.query("sort").as_deref())?;
        let text = |name: &str| request.query(name).filter(|v| !v.is_empty());
        Ok(ListQuery { sku: text("sku"), name: text("name"), active: request.query_as("active")?, page, size, sort_column, descending })
    }
}

/// `field`, `field,asc` or `field,desc`; the default is `createdAt,desc`.
///
/// # Errors
/// `400` naming the accepted fields or directions.
pub fn parse_sort(sort: Option<&str>) -> Result<(&'static str, bool), Problem> {
    let value = sort.map_or("createdAt,desc", str::trim);
    let parts: Vec<&str> = value.split(',').collect();
    if parts.len() > 2 {
        return Err(Problem::bad_request().detail("sort is field or field,asc or field,desc"));
    }
    let Some((_, column)) = SORTABLE.iter().find(|(field, _)| *field == parts[0]) else {
        let fields: Vec<&str> = SORTABLE.iter().map(|(field, _)| *field).collect();
        return Err(Problem::bad_request().detail(format!("sort must be one of {}", fields.join(", "))));
    };
    match parts.get(1).copied().unwrap_or("asc") {
        "asc" => Ok((column, false)),
        "desc" => Ok((column, true)),
        _ => Err(Problem::bad_request().detail("the sort direction must be asc or desc")),
    }
}
