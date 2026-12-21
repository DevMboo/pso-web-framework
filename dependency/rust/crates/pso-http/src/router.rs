//! Routes: a method, a path template (`/products/{id}`), the access rule and the handler. The table is checked when the service starts:
//! a malformed template, a duplicate route or a parameter named twice stops the start-up with every problem listed.
//!
//! Matching compares path segments as received: literal segments exactly (so an encoded variant of a literal does not match), parameter
//! segments after percent-decoding. A literal segment wins over a parameter at the same position (`/products/search` before
//! `/products/{id}`). `HEAD` is served by the `GET` route when no `HEAD` route exists.

use std::future::Future;
use std::sync::Arc;

use crate::access::{Access, BoxFuture};
use crate::head::Method;
use crate::request::{Request, decode_component};
use crate::response::HandlerResult;

/// A route handler: any `async fn(Arc<S>, Request) -> HandlerResult`.
pub trait Handler<S>: Send + Sync + 'static {
    /// Handles one request.
    fn call(&self, state: Arc<S>, request: Request) -> BoxFuture<'static, HandlerResult>;
}

impl<S, F, Fut> Handler<S> for F
where
    S: Send + Sync + 'static,
    F: Fn(Arc<S>, Request) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = HandlerResult> + Send + 'static,
{
    fn call(&self, state: Arc<S>, request: Request) -> BoxFuture<'static, HandlerResult> {
        Box::pin(self(state, request))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Segment {
    Literal(String),
    Param(String),
}

/// A declared route.
pub struct Route<S> {
    method: Method,
    template: String,
    segments: Vec<Segment>,
    access: Access,
    handler: Arc<dyn Handler<S>>,
}

impl<S> Route<S> {
    /// The method.
    pub fn method(&self) -> &Method {
        &self.method
    }

    /// The template as declared, with the service prefix (`/billing/products/{id}`).
    pub fn template(&self) -> &str {
        &self.template
    }

    /// The access rule.
    pub fn access(&self) -> &Access {
        &self.access
    }

    pub(crate) fn handler(&self) -> Arc<dyn Handler<S>> {
        Arc::clone(&self.handler)
    }
}

/// Path parameters, in template order.
pub type Params = Vec<(String, String)>;

/// A route as declared, before it is checked.
struct Declared<S> {
    method: Method,
    template: String,
    access: Access,
    handler: Arc<dyn Handler<S>>,
}

/// The routes of a service, before they are checked.
pub struct Router<S> {
    routes: Vec<Declared<S>>,
}

impl<S> Default for Router<S> {
    fn default() -> Router<S> {
        Router { routes: Vec::new() }
    }
}

impl<S: Send + Sync + 'static> Router<S> {
    /// No routes.
    pub fn new() -> Router<S> {
        Router::default()
    }

    /// Declares a route.
    #[must_use]
    pub fn route(mut self, method: Method, template: &str, access: Access, handler: impl Handler<S>) -> Router<S> {
        self.routes.push(Declared { method, template: template.to_owned(), access, handler: Arc::new(handler) });
        self
    }

    /// Declares a `GET` route.
    #[must_use]
    pub fn get(self, template: &str, access: Access, handler: impl Handler<S>) -> Router<S> {
        self.route(Method::Get, template, access, handler)
    }

    /// Declares a `POST` route.
    #[must_use]
    pub fn post(self, template: &str, access: Access, handler: impl Handler<S>) -> Router<S> {
        self.route(Method::Post, template, access, handler)
    }

    /// Declares a `PUT` route.
    #[must_use]
    pub fn put(self, template: &str, access: Access, handler: impl Handler<S>) -> Router<S> {
        self.route(Method::Put, template, access, handler)
    }

    /// Declares a `PATCH` route.
    #[must_use]
    pub fn patch(self, template: &str, access: Access, handler: impl Handler<S>) -> Router<S> {
        self.route(Method::Patch, template, access, handler)
    }

    /// Declares a `DELETE` route.
    #[must_use]
    pub fn delete(self, template: &str, access: Access, handler: impl Handler<S>) -> Router<S> {
        self.route(Method::Delete, template, access, handler)
    }

    /// Adds every route of `other` (a controller's routes).
    #[must_use]
    pub fn merge(mut self, other: Router<S>) -> Router<S> {
        self.routes.extend(other.routes);
        self
    }

    /// Checks the table and applies the service `prefix` (`/billing`, or `""`).
    ///
    /// # Errors
    /// Every problem of the table, one sentence each.
    pub fn build(self, prefix: &str) -> Result<Routes<S>, Vec<String>> {
        let mut problems = Vec::new();
        let mut routes: Vec<Route<S>> = Vec::new();
        for Declared { method, template, access, handler } in self.routes {
            let full = format!("{prefix}{template}");
            match parse_template(&template) {
                Err(why) => problems.push(format!("route {} {template}: {why}", method.as_str())),
                Ok(mut segments) => {
                    let mut prefixed: Vec<Segment> = prefix.split('/').skip(1).map(|s| Segment::Literal(s.to_owned())).collect();
                    prefixed.append(&mut segments);
                    let shape = |segs: &[Segment]| segs.iter().map(|s| matches!(s, Segment::Literal(_))).collect::<Vec<_>>();
                    let clash = routes.iter().find(|r| {
                        r.method == method
                            && r.segments.len() == prefixed.len()
                            && shape(&r.segments) == shape(&prefixed)
                            && r.segments.iter().zip(&prefixed).all(|(a, b)| match (a, b) {
                                (Segment::Literal(x), Segment::Literal(y)) => x == y,
                                _ => true,
                            })
                    });
                    if let Some(existing) = clash {
                        problems.push(format!(
                            "route {} {full} duplicates {} {}",
                            method.as_str(),
                            existing.method.as_str(),
                            existing.template
                        ));
                        continue;
                    }
                    routes.push(Route { method, template: full, segments: prefixed, access, handler });
                }
            }
        }
        if !problems.is_empty() {
            return Err(problems);
        }
        // more specific first: at the first position where two routes differ, a literal beats a parameter
        routes.sort_by(|a, b| {
            let key = |r: &Route<S>| r.segments.iter().map(|s| u8::from(matches!(s, Segment::Param(_)))).collect::<Vec<_>>();
            key(a).cmp(&key(b))
        });
        Ok(Routes { routes })
    }
}

fn parse_template(template: &str) -> Result<Vec<Segment>, String> {
    if template == "/" {
        return Ok(Vec::new());
    }
    let Some(rest) = template.strip_prefix('/') else { return Err("a template starts with /".to_owned()) };
    let mut names: Vec<&str> = Vec::new();
    let mut segments = Vec::new();
    for segment in rest.split('/') {
        if let Some(name) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            let valid = name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            if !valid {
                return Err(format!("parameter {{{name}}} is not a name (letters, digits and _)"));
            }
            if names.contains(&name) {
                return Err(format!("parameter {{{name}}} appears twice"));
            }
            names.push(name);
            segments.push(Segment::Param(name.to_owned()));
        } else {
            let valid = !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b));
            if !valid {
                return Err(format!("segment \"{segment}\" is not a literal (letters, digits and - . _ ~) or a {{parameter}}"));
            }
            segments.push(Segment::Literal(segment.to_owned()));
        }
    }
    Ok(segments)
}

/// The checked routes.
pub struct Routes<S> {
    routes: Vec<Route<S>>,
}

/// The result of matching a request.
pub enum Match<'a, S> {
    /// A route and its decoded parameters.
    Found(&'a Route<S>, Params),
    /// The path exists with other methods (`Allow` lists them).
    MethodNotAllowed(Vec<String>),
    /// No route has this path.
    NotFound,
    /// A parameter segment is not valid percent-encoded UTF-8.
    BadParameter,
}

impl<S> Routes<S> {
    /// Every route, most specific first.
    pub fn iter(&self) -> impl Iterator<Item = &Route<S>> {
        self.routes.iter()
    }

    /// Matches a request.
    pub fn find(&self, method: &Method, path: &str) -> Match<'_, S> {
        let parts: Vec<&str> = if path == "/" { Vec::new() } else { path.strip_prefix('/').unwrap_or(path).split('/').collect() };
        let mut allowed: Vec<String> = Vec::new();
        let mut found_get: Option<(&Route<S>, Params)> = None;
        for route in &self.routes {
            let params = match match_segments(&route.segments, &parts) {
                Segments::Matched(params) => params,
                Segments::BadParameter => return Match::BadParameter,
                Segments::Different => continue,
            };
            if &route.method == method {
                return Match::Found(route, params);
            }
            if *method == Method::Head && route.method == Method::Get && found_get.is_none() {
                found_get = Some((route, params));
            }
            let name = route.method.as_str().to_owned();
            if !allowed.contains(&name) {
                allowed.push(name);
            }
        }
        if let Some((route, params)) = found_get {
            return Match::Found(route, params);
        }
        if allowed.is_empty() {
            return Match::NotFound;
        }
        if allowed.iter().any(|m| m == "GET") && !allowed.iter().any(|m| m == "HEAD") {
            allowed.push("HEAD".to_owned());
        }
        Match::MethodNotAllowed(allowed)
    }
}

/// How a path compares with a template.
enum Segments {
    Different,
    BadParameter,
    Matched(Params),
}

fn match_segments(segments: &[Segment], parts: &[&str]) -> Segments {
    if segments.len() != parts.len() {
        return Segments::Different;
    }
    let mut params = Vec::new();
    for (segment, part) in segments.iter().zip(parts) {
        match segment {
            Segment::Literal(literal) if literal == part => {}
            Segment::Literal(_) => return Segments::Different,
            Segment::Param(_) if part.is_empty() => return Segments::Different,
            Segment::Param(name) => match decode_component(part, false) {
                Some(value) => params.push((name.clone(), value)),
                None => return Segments::BadParameter,
            },
        }
    }
    Segments::Matched(params)
}
