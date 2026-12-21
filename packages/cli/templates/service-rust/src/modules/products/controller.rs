//! The HTTP side of products: each handler reads the request, asks the service, and answers. No rule and no SQL lives here.

use std::sync::Arc;

use pso::{HandlerResult, Request, Response, Uuid};

use super::request::{ListQuery, ProductRequest};
use super::service;
use crate::State;

/// `POST /products`: `201` with the product and its `Location`.
pub(super) async fn create(state: Arc<State>, request: Request) -> HandlerResult {
    let input = request.json::<ProductRequest>()?.validate()?;
    let product = service::create(&state.db, &input).await?;
    Ok(Response::created(&format!("{}/{}", request.path(), product.id), &product))
}

/// `GET /products`: a page, filtered and sorted by the query.
pub(super) async fn list(state: Arc<State>, request: Request) -> HandlerResult {
    let query = ListQuery::from_request(&request)?;
    Ok(Response::ok(&service::list(&state.db, &query).await?))
}

/// `GET /products/{id}`.
pub(super) async fn find(state: Arc<State>, request: Request) -> HandlerResult {
    let id: Uuid = request.param_as("id")?;
    Ok(Response::ok(&service::find(&state.db, id).await?))
}

/// `PUT /products/{id}`.
pub(super) async fn update(state: Arc<State>, request: Request) -> HandlerResult {
    let id: Uuid = request.param_as("id")?;
    let input = request.json::<ProductRequest>()?.validate()?;
    Ok(Response::ok(&service::update(&state.db, id, &input).await?))
}

/// `DELETE /products/{id}`: `204`.
pub(super) async fn delete(state: Arc<State>, request: Request) -> HandlerResult {
    let id: Uuid = request.param_as("id")?;
    service::delete(&state.db, id).await?;
    Ok(Response::no_content())
}
