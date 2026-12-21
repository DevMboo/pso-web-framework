//! The paths of products and who may call each one. The table is checked when it compiles: an unknown method, a path the router
//! would refuse, two rows serving the same requests, or a scope missing from `scopes = [...]` is a compile error on its row.

use pso::Router;

use super::controller;
use crate::State;

/// The routes of `/products`.
pub fn routes() -> Router<State> {
    pso::routes! {
        scopes = ["products:read", "products:write"];

        POST   "/products"      scopes("products:write") => controller::create,
        GET    "/products"      scopes("products:read")  => controller::list,
        GET    "/products/{id}" scopes("products:read")  => controller::find,
        PUT    "/products/{id}" scopes("products:write") => controller::update,
        DELETE "/products/{id}" scopes("products:write") => controller::delete,
    }
}
