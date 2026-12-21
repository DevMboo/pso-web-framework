//! PSO's procedural macros, written on `proc_macro` alone.
//!
//! - `#[derive(Json)]` implements `pso_json::ToJson` and `pso_json::FromJson` (see the `json` module for the options).
//! - `routes!` declares a module's route table, checked when it compiles (see the `routes` module).

mod case;
mod input;
mod json;
mod route_rules;
mod routes;

use proc_macro::{Delimiter, Group, Ident, Literal, Punct, Spacing, TokenStream, TokenTree};

use crate::input::Error;

/// Implements `pso_json::ToJson` and `pso_json::FromJson` for a struct with named fields, a newtype or a unit enum.
///
/// Struct members are camelCase by default and unknown members are refused when decoding. Options:
/// `#[json(rename_all = "snake_case")]` and `#[json(allow_unknown)]` on the type, `#[json(rename = "x")]` and `#[json(skip)]` on a
/// field, `#[json(rename = "x")]` on a variant.
///
/// ```
/// #[derive(pso_macros::Json)]
/// struct Page { total_items: u32 }
/// assert_eq!(pso_json::to_string(&Page { total_items: 2 }), r#"{"totalItems":2}"#);
/// ```
///
/// Shapes it cannot represent faithfully are compile errors:
///
/// ```compile_fail
/// #[derive(pso_macros::Json)]
/// struct Wrapper<T> { value: T }
/// ```
///
/// ```compile_fail
/// #[derive(pso_macros::Json)]
/// enum Shape { Circle(f64) }
/// ```
///
/// ```compile_fail
/// #[derive(pso_macros::Json)]
/// struct Two { #[json(rename = "a")] first: u8, a: u8 }
/// ```
///
/// ```compile_fail
/// #[derive(pso_macros::Json)]
/// #[json(rename_all = "kebab")]
/// struct Bad { a: u8 }
/// ```
///
/// ```compile_fail
/// #[derive(pso_macros::Json)]
/// struct Bad { #[json(skip = "yes")] a: u8 }
/// ```
#[proc_macro_derive(Json, attributes(json))]
pub fn derive_json(input: TokenStream) -> TokenStream {
    match input::parse(input).and_then(|input| json::derive(&input)) {
        Ok(code) => code.parse().unwrap_or_else(|e| compile_error(&Error::new(proc_macro::Span::call_site(), format!("{e}")))),
        Err(error) => compile_error(&error),
    }
}

/// A module's route table, checked when it compiles. It expands to the `pso::Router` builder calls it stands for, so the router
/// applies the same rules again at start.
///
/// ```
/// use pso::{HandlerResult, Request, Response, Router};
/// use std::sync::Arc;
///
/// async fn list(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// async fn find(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// async fn remove(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// async fn status(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
///
/// fn routes() -> Router<()> {
///     pso::routes! {
///         scopes = ["orders:read", "orders:write"];
///
///         GET    "/orders"      scopes("orders:read")                 => list,
///         GET    "/orders/{id}" scopes("orders:read")                 => find,
///         DELETE "/orders/{id}" scopes("orders:write") roles("admin") => remove,
///         GET    "/status"      public                                => status,
///     }
/// }
/// # let _ = routes();
/// ```
///
/// Each of these is a compile error at the token that is wrong. A route without an access rule:
///
/// ```compile_fail
/// # use pso::{HandlerResult, Request, Response, Router}; use std::sync::Arc;
/// # async fn list(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// fn routes() -> Router<()> { pso::routes! { GET "/orders" => list, } }
/// ```
///
/// Two routes that serve the same requests:
///
/// ```compile_fail
/// # use pso::{HandlerResult, Request, Response, Router}; use std::sync::Arc;
/// # async fn find(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// fn routes() -> Router<()> { pso::routes! { GET "/orders/{id}" public => find, GET "/orders/{number}" public => find, } }
/// ```
///
/// A scope that is not declared (a typo):
///
/// ```compile_fail
/// # use pso::{HandlerResult, Request, Response, Router}; use std::sync::Arc;
/// # async fn list(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// fn routes() -> Router<()> { pso::routes! { scopes = ["orders:read"]; GET "/orders" scopes("orders:raed") => list, } }
/// ```
///
/// A path the router would refuse, a method it does not serve, and a scope no token can carry:
///
/// ```compile_fail
/// # use pso::{HandlerResult, Request, Response, Router}; use std::sync::Arc;
/// # async fn list(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// fn routes() -> Router<()> { pso::routes! { GET "/orders/" public => list, } }
/// ```
///
/// ```compile_fail
/// # use pso::{HandlerResult, Request, Response, Router}; use std::sync::Arc;
/// # async fn list(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// fn routes() -> Router<()> { pso::routes! { get "/orders" public => list, } }
/// ```
///
/// ```compile_fail
/// # use pso::{HandlerResult, Request, Response, Router}; use std::sync::Arc;
/// # async fn list(_: Arc<()>, _: Request) -> HandlerResult { Ok(Response::no_content()) }
/// fn routes() -> Router<()> { pso::routes! { GET "/orders" scopes("orders read") => list, } }
/// ```
///
/// A handler that does not exist is reported on its row:
///
/// ```compile_fail
/// # use pso::Router;
/// fn routes() -> Router<()> { pso::routes! { GET "/orders" public => missing, } }
/// ```
#[proc_macro]
pub fn routes(input: TokenStream) -> TokenStream {
    routes::expand(input).unwrap_or_else(|error| {
        // the error, then an empty table of the expected type: the reader sees the one message that matters, not a type mismatch too
        let mut block = compile_error(&error);
        block.extend("::pso::http::Router::new()".parse::<TokenStream>().unwrap_or_default());
        TokenTree::Group(Group::new(Delimiter::Brace, block)).into()
    })
}

/// `compile_error!("message");` at the span of the error.
fn compile_error(error: &Error) -> TokenStream {
    let mut message = Literal::string(&error.message);
    message.set_span(error.span);
    let mut name = Ident::new("compile_error", error.span);
    name.set_span(error.span);
    let mut bang = Punct::new('!', Spacing::Alone);
    bang.set_span(error.span);
    let mut args = Group::new(Delimiter::Parenthesis, TokenTree::Literal(message).into());
    args.set_span(error.span);
    let mut semi = Punct::new(';', Spacing::Alone);
    semi.set_span(error.span);
    [TokenTree::Ident(name), TokenTree::Punct(bang), TokenTree::Group(args), TokenTree::Punct(semi)].into_iter().collect()
}
