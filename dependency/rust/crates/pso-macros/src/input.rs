//! A small reader of the token stream of a struct or enum declaration: what the derive macros need (the name, the fields or variants
//! and the `#[json(...)]` attributes), without a general Rust parser. Anything outside that shape is reported as a compile error at the
//! declaration, never guessed.

use proc_macro::{Delimiter, Group, Span, TokenStream, TokenTree};

/// A compile error to report at a span.
pub(crate) struct Error {
    pub(crate) message: String,
    pub(crate) span: Span,
}

impl Error {
    pub(crate) fn new(span: Span, message: impl Into<String>) -> Error {
        Error { message: message.into(), span }
    }
}

/// The declaration a derive is applied to.
pub(crate) struct Input {
    pub(crate) name: String,
    pub(crate) attrs: Vec<Attr>,
    pub(crate) shape: Shape,
}

pub(crate) enum Shape {
    /// `struct S { a: T, ... }`
    Named(Vec<Field>),
    /// `struct S(T);`
    Newtype,
    /// `enum E { A, B = 2, ... }` with unit variants only
    UnitEnum(Vec<Variant>),
}

pub(crate) struct Field {
    /// The Rust name, as written (`r#type` included).
    pub(crate) ident: String,
    pub(crate) attrs: Vec<Attr>,
}

pub(crate) struct Variant {
    pub(crate) ident: String,
    pub(crate) attrs: Vec<Attr>,
}

/// One `key = "value"` or bare `key` inside `#[json(...)]`.
pub(crate) struct Attr {
    pub(crate) key: String,
    pub(crate) value: Option<String>,
    pub(crate) span: Span,
}

pub(crate) fn parse(input: TokenStream) -> Result<Input, Error> {
    let tokens: Vec<TokenTree> = input.into_iter().collect();
    let mut pos = 0;
    let attrs = take_attributes(&tokens, &mut pos)?;
    skip_visibility(&tokens, &mut pos);
    let keyword = ident_at(&tokens, pos).ok_or_else(|| Error::new(Span::call_site(), "expected `struct` or `enum`"))?;
    pos += 1;
    let name_tree = tokens.get(pos).ok_or_else(|| Error::new(Span::call_site(), "expected a name"))?;
    let name = ident_at(&tokens, pos).ok_or_else(|| Error::new(name_tree.span(), "expected a name"))?;
    pos += 1;
    if let Some(TokenTree::Punct(p)) = tokens.get(pos)
        && p.as_char() == '<'
    {
        return Err(Error::new(p.span(), "#[derive(Json)] does not support generic types: declare a concrete type"));
    }
    let body = match tokens.get(pos) {
        Some(TokenTree::Group(g)) => g,
        Some(other) => return Err(Error::new(other.span(), "expected the body of the declaration")),
        None => return Err(Error::new(name_tree.span(), "#[derive(Json)] needs fields or variants")),
    };
    let shape = match (keyword.as_str(), body.delimiter()) {
        ("struct", Delimiter::Brace) => Shape::Named(named_fields(body)?),
        ("struct", Delimiter::Parenthesis) => newtype(body)?,
        ("enum", Delimiter::Brace) => Shape::UnitEnum(unit_variants(body)?),
        _ => return Err(Error::new(body.span(), "#[derive(Json)] supports structs with named fields, newtypes and unit enums")),
    };
    Ok(Input { name, attrs, shape })
}

fn ident_at(tokens: &[TokenTree], pos: usize) -> Option<String> {
    match tokens.get(pos) {
        Some(TokenTree::Ident(i)) => Some(i.to_string()),
        _ => None,
    }
}

/// Reads the attributes at `pos`, keeping the content of `#[json(...)]` and skipping every other (doc comments, other derives).
fn take_attributes(tokens: &[TokenTree], pos: &mut usize) -> Result<Vec<Attr>, Error> {
    let mut attrs = Vec::new();
    while let (Some(TokenTree::Punct(hash)), Some(TokenTree::Group(group))) = (tokens.get(*pos), tokens.get(*pos + 1)) {
        if hash.as_char() != '#' || group.delimiter() != Delimiter::Bracket {
            break;
        }
        *pos += 2;
        let inner: Vec<TokenTree> = group.stream().into_iter().collect();
        if let (Some(TokenTree::Ident(name)), Some(TokenTree::Group(args))) = (inner.first(), inner.get(1))
            && name.to_string() == "json"
            && args.delimiter() == Delimiter::Parenthesis
        {
            attrs.extend(json_args(args)?);
        }
    }
    Ok(attrs)
}

fn json_args(args: &Group) -> Result<Vec<Attr>, Error> {
    let mut out = Vec::new();
    for item in split_commas(args.stream()) {
        let (key, span) = match item.first() {
            Some(TokenTree::Ident(i)) => (i.to_string(), i.span()),
            Some(other) => return Err(Error::new(other.span(), "expected a json option name")),
            None => continue,
        };
        let value = match (item.get(1), item.get(2)) {
            (None, _) => None,
            (Some(TokenTree::Punct(eq)), Some(TokenTree::Literal(lit))) if eq.as_char() == '=' && item.len() == 3 => {
                Some(string_literal(&lit.to_string()).ok_or_else(|| Error::new(lit.span(), "expected a string literal"))?)
            }
            (Some(other), _) => return Err(Error::new(other.span(), "expected `key = \"value\"`")),
        };
        out.push(Attr { key, value, span });
    }
    Ok(out)
}

/// The content of a plain string literal (`"camelCase"`); raw strings and escapes are not needed for names and are refused.
fn string_literal(text: &str) -> Option<String> {
    let inner = text.strip_prefix('"')?.strip_suffix('"')?;
    (!inner.contains('\\') && !inner.contains('"')).then(|| inner.to_owned())
}

fn skip_visibility(tokens: &[TokenTree], pos: &mut usize) {
    if ident_at(tokens, *pos).as_deref() == Some("pub") {
        *pos += 1;
        if let Some(TokenTree::Group(g)) = tokens.get(*pos)
            && g.delimiter() == Delimiter::Parenthesis
        {
            *pos += 1;
        }
    }
}

/// Splits a token stream at the commas that are not inside angle brackets (`HashMap<K, V>` stays one piece). Groups (parentheses,
/// brackets, braces) are single token trees already.
fn split_commas(stream: TokenStream) -> Vec<Vec<TokenTree>> {
    let mut items = vec![Vec::new()];
    let mut angle = 0usize;
    let mut previous_dash = false;
    for tree in stream {
        if let TokenTree::Punct(p) = &tree {
            match p.as_char() {
                '<' => angle += 1,
                // the '>' of `->` (a function pointer type) closes no angle bracket
                '>' if !previous_dash => angle = angle.saturating_sub(1),
                ',' if angle == 0 => {
                    items.push(Vec::new());
                    previous_dash = false;
                    continue;
                }
                _ => {}
            }
            previous_dash = p.as_char() == '-';
        } else {
            previous_dash = false;
        }
        if let Some(last) = items.last_mut() {
            last.push(tree);
        }
    }
    items.retain(|item| !item.is_empty());
    items
}

fn named_fields(body: &Group) -> Result<Vec<Field>, Error> {
    let mut fields = Vec::new();
    for item in split_commas(body.stream()) {
        let mut pos = 0;
        let attrs = take_attributes(&item, &mut pos)?;
        skip_visibility(&item, &mut pos);
        let ident = ident_at(&item, pos).ok_or_else(|| Error::new(body.span(), "expected a field name"))?;
        match item.get(pos + 1) {
            Some(TokenTree::Punct(p)) if p.as_char() == ':' => {}
            _ => return Err(Error::new(body.span(), format!("expected `:` after field `{ident}`"))),
        }
        fields.push(Field { ident, attrs });
    }
    Ok(fields)
}

fn newtype(body: &Group) -> Result<Shape, Error> {
    if split_commas(body.stream()).len() == 1 {
        Ok(Shape::Newtype)
    } else {
        Err(Error::new(body.span(), "#[derive(Json)] supports a tuple struct with exactly one field (a newtype)"))
    }
}

fn unit_variants(body: &Group) -> Result<Vec<Variant>, Error> {
    let mut variants = Vec::new();
    for item in split_commas(body.stream()) {
        let mut pos = 0;
        let attrs = take_attributes(&item, &mut pos)?;
        let ident = ident_at(&item, pos).ok_or_else(|| Error::new(body.span(), "expected a variant name"))?;
        match item.get(pos + 1) {
            None => {}
            Some(TokenTree::Punct(p)) if p.as_char() == '=' => {}
            Some(other) => {
                return Err(Error::new(other.span(), format!("#[derive(Json)] supports unit variants only; `{ident}` carries data")));
            }
        }
        variants.push(Variant { ident, attrs });
    }
    Ok(variants)
}
