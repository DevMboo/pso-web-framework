//! `routes!`: a module's route table, checked when it compiles and expanded to the `Router` builder calls it stands for.
//!
//! ```text
//! scopes = ["products:read", "products:write"];          optional: the only scopes the table may use, each used at least once
//! METHOD "/path/{param}" ACCESS => handler,              one row per route
//! ```
//!
//! `ACCESS` is `public`, `authenticated`, `scopes("a", ...)`, `roles("x", ...)` or `scopes(...) roles(...)`. Every mistake is a compile
//! error at the token that caused it.

use proc_macro::{Delimiter, Group, Ident, Punct, Spacing, Span, TokenStream, TokenTree};

use crate::input::Error;
use crate::route_rules::{self, Segment};

/// A string literal of the table, with the place it was written.
struct Text {
    value: String,
    span: Span,
}

enum Access {
    Public,
    Authenticated,
    Rules { scopes: Vec<Text>, roles: Vec<Text> },
}

struct Route {
    method: &'static str,
    method_text: String,
    template: Text,
    segments: Vec<Segment>,
    access: Access,
    handler: Vec<TokenTree>,
}

/// Reads, checks and expands the table.
pub(crate) fn expand(input: TokenStream) -> Result<TokenStream, Error> {
    let tokens: Vec<TokenTree> = input.into_iter().collect();
    let mut pos = 0;
    let declared = declared_scopes(&tokens, &mut pos)?;
    let mut routes: Vec<Route> = Vec::new();
    while pos < tokens.len() {
        let route = row(&tokens, &mut pos)?;
        if let Some(earlier) = routes.iter().find(|r| r.method == route.method && route_rules::clash(&r.segments, &route.segments)) {
            return Err(Error::new(
                route.template.span,
                format!(
                    "{} \"{}\" serves the same requests as {} \"{}\" above: change one of the paths, or remove one route",
                    route.method_text, route.template.value, earlier.method_text, earlier.template.value
                ),
            ));
        }
        routes.push(route);
    }
    if let Some(declared) = &declared {
        check_declared(declared, &routes)?;
    }
    Ok(builder(routes))
}

/// `scopes = ["a", "b"];` at the top of the table, when present.
fn declared_scopes(tokens: &[TokenTree], pos: &mut usize) -> Result<Option<Vec<Text>>, Error> {
    let starts = matches!(tokens.first(), Some(TokenTree::Ident(i)) if i.to_string() == "scopes")
        && matches!(tokens.get(1), Some(TokenTree::Punct(p)) if p.as_char() == '=');
    if !starts {
        return Ok(None);
    }
    let Some(TokenTree::Group(list)) = tokens.get(2).filter(|t| matches!(t, TokenTree::Group(g) if g.delimiter() == Delimiter::Bracket))
    else {
        return Err(Error::new(tokens[1].span(), "expected the declared scopes: scopes = [\"orders:read\", \"orders:write\"];"));
    };
    let scopes = strings(list.stream(), "a declared scope")?;
    for (i, s) in scopes.iter().enumerate() {
        route_rules::scope(&s.value).map_err(|why| Error::new(s.span, why))?;
        if scopes[..i].iter().any(|t| t.value == s.value) {
            return Err(Error::new(s.span, format!("scope \"{}\" is declared twice", s.value)));
        }
    }
    match tokens.get(3) {
        Some(TokenTree::Punct(p)) if p.as_char() == ';' => {}
        _ => return Err(Error::new(list.span(), "expected `;` after the declared scopes")),
    }
    *pos = 4;
    Ok(Some(scopes))
}

/// Every scope a route uses is declared, and every declared scope is used: a typo is caught both ways.
fn check_declared(declared: &[Text], routes: &[Route]) -> Result<(), Error> {
    let used = routes.iter().flat_map(|r| match &r.access {
        Access::Rules { scopes, .. } => scopes.iter().collect::<Vec<_>>(),
        _ => Vec::new(),
    });
    let names: Vec<&str> = declared.iter().map(|d| d.value.as_str()).collect();
    let mut seen: Vec<&str> = Vec::new();
    for s in used {
        if !names.contains(&s.value.as_str()) {
            return Err(Error::new(
                s.span,
                format!("scope \"{}\" is not declared in `scopes = [...]` (declared: {})", s.value, names.join(", ")),
            ));
        }
        seen.push(&s.value);
    }
    match declared.iter().find(|d| !seen.contains(&d.value.as_str())) {
        Some(unused) => Err(Error::new(unused.span, format!("scope \"{}\" is declared but no route uses it", unused.value))),
        None => Ok(()),
    }
}

/// `METHOD "/path" ACCESS => handler,`
fn row(tokens: &[TokenTree], pos: &mut usize) -> Result<Route, Error> {
    let Some(TokenTree::Ident(word)) = tokens.get(*pos) else {
        return Err(Error::new(tokens[*pos].span(), "expected a route: METHOD \"/path\" ACCESS => handler,"));
    };
    let method_text = word.to_string();
    let method = route_rules::method(&method_text).map_err(|why| Error::new(word.span(), why))?;
    *pos += 1;
    let template = match tokens.get(*pos) {
        Some(tree @ TokenTree::Literal(_)) => {
            text(tree).ok_or_else(|| Error::new(tree.span(), "the path is a plain string literal: \"/products/{id}\""))?
        }
        other => {
            return Err(Error::new(other.map_or(word.span(), TokenTree::span), "expected the path after the method: GET \"/products\""));
        }
    };
    let segments = route_rules::template(&template.value).map_err(|why| Error::new(template.span, why))?;
    *pos += 1;
    let access = access(tokens, pos, &template)?;
    match (tokens.get(*pos), tokens.get(*pos + 1)) {
        (Some(TokenTree::Punct(a)), Some(TokenTree::Punct(b))) if a.as_char() == '=' && b.as_char() == '>' => *pos += 2,
        (other, _) => return Err(Error::new(other.map_or(template.span, TokenTree::span), "expected `=>` and the handler")),
    }
    let mut handler = Vec::new();
    while let Some(tree) = tokens.get(*pos) {
        *pos += 1;
        if matches!(tree, TokenTree::Punct(p) if p.as_char() == ',') {
            break;
        }
        handler.push(tree.clone());
    }
    if handler.is_empty() {
        return Err(Error::new(template.span, "expected the handler after `=>`: controller::list"));
    }
    Ok(Route { method, method_text, template, segments, access, handler })
}

/// `public`, `authenticated`, `scopes(...)`, `roles(...)` or `scopes(...) roles(...)`.
fn access(tokens: &[TokenTree], pos: &mut usize, template: &Text) -> Result<Access, Error> {
    const EXPECTED: &str = "every route declares who may call it: public, authenticated, scopes(\"...\") or roles(\"...\")";
    let Some(TokenTree::Ident(word)) = tokens.get(*pos) else {
        return Err(Error::new(tokens.get(*pos).map_or(template.span, TokenTree::span), EXPECTED));
    };
    *pos += 1;
    match word.to_string().as_str() {
        "public" | "authenticated" => {
            if let Some(TokenTree::Ident(next)) = tokens.get(*pos) {
                return Err(Error::new(
                    next.span(),
                    format!(
                        "`{word}` takes no `{next}`: use scopes(...) and roles(...) without it for an authenticated rule with requirements"
                    ),
                ));
            }
            Ok(if word.to_string() == "public" { Access::Public } else { Access::Authenticated })
        }
        "scopes" => {
            let scopes = list(tokens, pos, word, "scope", route_rules::scope)?;
            let roles = match tokens.get(*pos) {
                Some(TokenTree::Ident(next)) if next.to_string() == "roles" => {
                    *pos += 1;
                    list(tokens, pos, next, "role", route_rules::role)?
                }
                _ => Vec::new(),
            };
            Ok(Access::Rules { scopes, roles })
        }
        "roles" => Ok(Access::Rules { scopes: Vec::new(), roles: list(tokens, pos, word, "role", route_rules::role)? }),
        _ => Err(Error::new(word.span(), EXPECTED)),
    }
}

/// `("a", "b")` after `scopes` or `roles`: at least one, each valid, none twice.
fn list(tokens: &[TokenTree], pos: &mut usize, word: &Ident, what: &str, rule: fn(&str) -> Result<(), String>) -> Result<Vec<Text>, Error> {
    let Some(TokenTree::Group(group)) =
        tokens.get(*pos).filter(|t| matches!(t, TokenTree::Group(g) if g.delimiter() == Delimiter::Parenthesis))
    else {
        return Err(Error::new(word.span(), format!("expected the {what}s in parentheses: {word}(\"...\")")));
    };
    *pos += 1;
    let items = strings(group.stream(), what)?;
    if items.is_empty() {
        return Err(Error::new(group.span(), format!("{word}() needs at least one {what}")));
    }
    for (i, item) in items.iter().enumerate() {
        rule(&item.value).map_err(|why| Error::new(item.span, why))?;
        if items[..i].iter().any(|t| t.value == item.value) {
            return Err(Error::new(item.span, format!("{what} \"{}\" is listed twice", item.value)));
        }
    }
    Ok(items)
}

/// String literals separated by commas.
fn strings(stream: TokenStream, what: &str) -> Result<Vec<Text>, Error> {
    let mut out = Vec::new();
    let mut expect_item = true;
    for tree in stream {
        match (&tree, expect_item) {
            (TokenTree::Literal(_), true) => {
                out.push(text(&tree).ok_or_else(|| Error::new(tree.span(), format!("{what} is a plain string literal")))?);
                expect_item = false;
            }
            (TokenTree::Punct(p), false) if p.as_char() == ',' => expect_item = true,
            _ => return Err(Error::new(tree.span(), format!("expected {what} as a string literal, separated by commas"))),
        }
    }
    Ok(out)
}

/// The content of a plain string literal; escapes and raw strings are refused (paths, scopes and roles never need them).
fn text(tree: &TokenTree) -> Option<Text> {
    let raw = tree.to_string();
    let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
    (!inner.contains('\\') && !inner.contains('"')).then(|| Text { value: inner.to_owned(), span: tree.span() })
}

/// `::pso::http::Router::new().route(Method, "/path", Access, handler)...`, with the handler's own tokens (and spans), so an unknown
/// or mistyped handler is reported on its row of the table.
fn builder(routes: Vec<Route>) -> TokenStream {
    let mut out: TokenStream = parse("::pso::http::Router::new()");
    for route in routes {
        let quoted = |items: &[Text]| items.iter().map(|t| format!("{:?}", t.value)).collect::<Vec<_>>().join(", ");
        let access = match &route.access {
            Access::Public => "::pso::http::Access::public()".to_owned(),
            Access::Authenticated => "::pso::http::Access::authenticated()".to_owned(),
            Access::Rules { scopes, roles } if scopes.is_empty() => format!("::pso::http::Access::roles(&[{}])", quoted(roles)),
            Access::Rules { scopes, roles } if roles.is_empty() => format!("::pso::http::Access::scopes(&[{}])", quoted(scopes)),
            Access::Rules { scopes, roles } => {
                format!("::pso::http::Access::scopes(&[{}]).and_roles(&[{}])", quoted(scopes), quoted(roles))
            }
        };
        let mut args = parse(&format!("::pso::http::Method::{}, {:?}, {access}, ", route.method, route.template.value));
        args.extend(route.handler);
        out.extend([
            TokenTree::Punct(Punct::new('.', Spacing::Alone)),
            TokenTree::Ident(Ident::new("route", Span::call_site())),
            TokenTree::Group(Group::new(Delimiter::Parenthesis, args)),
        ]);
    }
    out
}

fn parse(code: &str) -> TokenStream {
    // the code is built here from checked values (method variants, debug-quoted strings): it always parses
    code.parse().unwrap_or_default()
}
