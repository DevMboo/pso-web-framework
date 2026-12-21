//! The rules `routes!` checks at compile time, on plain values: the same rules `Router::build` applies at start, so a table the macro
//! accepts is a table the router accepts, and a mistake is reported where it was written instead of when the service starts.

/// One segment of a path template.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Segment {
    Literal(String),
    Param(String),
}

/// The methods a route can declare.
pub(crate) const METHODS: [(&str, &str); 5] = [("GET", "Get"), ("POST", "Post"), ("PUT", "Put"), ("PATCH", "Patch"), ("DELETE", "Delete")];

/// The `Method` variant of a method written in the table.
///
/// # Errors
/// A sentence naming the accepted methods.
pub(crate) fn method(text: &str) -> Result<&'static str, String> {
    METHODS
        .iter()
        .find(|(name, _)| *name == text)
        .map(|(_, variant)| *variant)
        .ok_or_else(|| format!("`{text}` is not a route method: GET, POST, PUT, PATCH or DELETE (upper case)"))
}

/// The segments of a path template: `/`, or `/` followed by literals (letters, digits and `- . _ ~`) and `{parameters}`.
///
/// # Errors
/// A sentence saying what is wrong, the same as `Router::build`'s.
pub(crate) fn template(template: &str) -> Result<Vec<Segment>, String> {
    if template == "/" {
        return Ok(Vec::new());
    }
    let Some(rest) = template.strip_prefix('/') else { return Err(format!("\"{template}\": a path starts with /")) };
    let mut names: Vec<&str> = Vec::new();
    let mut segments = Vec::new();
    for segment in rest.split('/') {
        if let Some(name) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
            let valid = name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            if !valid {
                return Err(format!("\"{template}\": parameter {{{name}}} is not a name (letters, digits and _)"));
            }
            if names.contains(&name) {
                return Err(format!("\"{template}\": parameter {{{name}}} appears twice"));
            }
            names.push(name);
            segments.push(Segment::Param(name.to_owned()));
        } else {
            let valid = !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b));
            if !valid {
                let why =
                    if segment.is_empty() { "an empty segment (// or a trailing /)".to_owned() } else { format!("segment \"{segment}\"") };
                return Err(format!("\"{template}\": {why} is not a literal (letters, digits and - . _ ~) or a {{parameter}}"));
            }
            segments.push(Segment::Literal(segment.to_owned()));
        }
    }
    Ok(segments)
}

/// Whether two templates of the same method serve the same requests: same length, a parameter at the same places, and the same
/// literals elsewhere (`/products/{id}` and `/products/{sku}` clash; `/products/{id}` and `/products/new` do not: the literal wins).
pub(crate) fn clash(a: &[Segment], b: &[Segment]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| match (x, y) {
            (Segment::Literal(x), Segment::Literal(y)) => x == y,
            (Segment::Param(_), Segment::Param(_)) => true,
            _ => false,
        })
}

/// A scope a token can carry: one word, since the `scope` claim is split on spaces and commas.
///
/// # Errors
/// Why no token could ever carry it.
pub(crate) fn scope(scope: &str) -> Result<(), String> {
    if scope.is_empty() {
        return Err("a scope cannot be empty".to_owned());
    }
    if scope.chars().any(|c| c.is_whitespace() || c == ',' || c.is_control()) {
        return Err(format!("scope \"{scope}\" can never match: a token's scopes are split on spaces and commas"));
    }
    Ok(())
}

/// A role a token can carry: 1 to 100 of `A-Z a-z 0-9 : . _ / -` (other role names are dropped when a token is read).
///
/// # Errors
/// Why no token could ever carry it.
pub(crate) fn role(role: &str) -> Result<(), String> {
    let valid = (1..=100).contains(&role.len()) && role.bytes().all(|b| b.is_ascii_alphanumeric() || b":._/-".contains(&b));
    if valid { Ok(()) } else { Err(format!("role \"{role}\" can never match: a role is 1 to 100 of A-Z a-z 0-9 : . _ / -")) }
}

#[cfg(test)]
mod tests {
    use super::{Segment, clash, method, role, scope, template};

    #[test]
    fn methods_are_the_five_upper_case_names() {
        assert_eq!(method("DELETE"), Ok("Delete"));
        assert_eq!(method("get").unwrap_err(), "`get` is not a route method: GET, POST, PUT, PATCH or DELETE (upper case)");
        assert!(method("HEAD").is_err());
    }

    #[test]
    fn templates_follow_the_router_rules() {
        assert_eq!(template("/"), Ok(Vec::new()));
        assert_eq!(template("/products/{id}"), Ok(vec![Segment::Literal("products".to_owned()), Segment::Param("id".to_owned())]));
        assert_eq!(template("products").unwrap_err(), "\"products\": a path starts with /");
        assert_eq!(template("/a/{id}/b/{id}").unwrap_err(), "\"/a/{id}/b/{id}\": parameter {id} appears twice");
        assert_eq!(template("/a/{1x}").unwrap_err(), "\"/a/{1x}\": parameter {1x} is not a name (letters, digits and _)");
        assert!(template("/products/").unwrap_err().contains("an empty segment (// or a trailing /)"));
        assert!(template("/a b").unwrap_err().contains("segment \"a b\" is not a literal"));
        assert!(template("/a/..").is_err());
    }

    #[test]
    fn a_clash_is_the_same_shape_with_the_same_literals() {
        let t = |s: &str| template(s).unwrap();
        assert!(clash(&t("/products/{id}"), &t("/products/{sku}")));
        assert!(!clash(&t("/products/{id}"), &t("/products/new")), "a literal is more specific than a parameter");
        assert!(!clash(&t("/products"), &t("/products/{id}")));
        assert!(!clash(&t("/orders/{id}"), &t("/products/{id}")));
    }

    #[test]
    fn scopes_and_roles_that_no_token_can_carry_are_refused() {
        assert!(scope("products:read").is_ok());
        assert!(scope("https://api.example/read").is_ok());
        assert_eq!(
            scope("products read").unwrap_err(),
            "scope \"products read\" can never match: a token's scopes are split on spaces and commas"
        );
        assert!(scope("a,b").is_err());
        assert!(scope("").is_err());
        assert!(role("realm:admin").is_ok());
        assert!(role("ad min").is_err());
        assert!(role(&"a".repeat(101)).is_err());
    }
}
