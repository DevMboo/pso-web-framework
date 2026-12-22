//! `#[derive(Json)]`: implements `pso_json::ToJson` and `pso_json::FromJson`.
//!
//! - Struct members are written in declaration order and named in camelCase (the PSO wire convention); `#[json(rename_all = "...")]`
//!   changes the style, `#[json(rename = "...")]` one name.
//! - Decoding refuses members the struct does not declare, unless the struct says `#[json(allow_unknown)]` (a response read from
//!   another service, which may add members).
//! - `#[json(skip)]` leaves a field out of the JSON; it is decoded as `Default::default()`.
//! - `#[json(omit_null)]` leaves the member out when its value is `null` (an optional member of a request to a service that refuses
//!   `null` where it accepts an absent member); it is still decoded from an absent or `null` member.
//! - A newtype (`struct Sku(String)`) is its inner value. Unit enum variants are strings, in `SCREAMING_SNAKE_CASE` by default.

use std::fmt::Write as _;

use proc_macro::Span;

use crate::case::Style;
use crate::input::{Attr, Error, Input, Shape};

pub(crate) fn derive(input: &Input) -> Result<String, Error> {
    let container = Options::read(&input.attrs, &["rename_all", "allow_unknown"])?;
    match &input.shape {
        Shape::Named(fields) => {
            let style = container.style(Style::Camel)?;
            let mut members = Vec::new();
            for field in fields {
                let options = Options::read(&field.attrs, &["rename", "skip", "omit_null"])?;
                let json = match options.value("rename") {
                    Some(name) => name.to_owned(),
                    None => style.apply(&field.ident),
                };
                members.push(Member { ident: field.ident.clone(), json, skip: options.flag("skip"), omit_null: options.flag("omit_null") });
            }
            check_unique(members.iter().filter(|m| !m.skip).map(|m| m.json.as_str()))?;
            Ok(named(&input.name, &members, container.flag("allow_unknown")))
        }
        Shape::Newtype => Ok(newtype(&input.name)),
        Shape::UnitEnum(variants) => {
            let style = container.style(Style::ScreamingSnake)?;
            let mut names = Vec::new();
            for variant in variants {
                let options = Options::read(&variant.attrs, &["rename"])?;
                let json = options.value("rename").map_or_else(|| style.apply(&variant.ident), str::to_owned);
                names.push((variant.ident.clone(), json));
            }
            check_unique(names.iter().map(|(_, json)| json.as_str()))?;
            Ok(unit_enum(&input.name, &names))
        }
    }
}

struct Member {
    ident: String,
    json: String,
    skip: bool,
    omit_null: bool,
}

struct Options<'a> {
    attrs: &'a [Attr],
}

impl<'a> Options<'a> {
    fn read(attrs: &'a [Attr], allowed: &[&str]) -> Result<Options<'a>, Error> {
        for attr in attrs {
            if !allowed.contains(&attr.key.as_str()) {
                return Err(Error::new(attr.span, format!("unknown json option `{}` here; allowed: {}", attr.key, allowed.join(", "))));
            }
            let wants_value = attr.key == "rename" || attr.key == "rename_all";
            if wants_value != attr.value.is_some() {
                let shape = if wants_value { "`key = \"value\"`" } else { "a bare word" };
                return Err(Error::new(attr.span, format!("json option `{}` is written as {shape}", attr.key)));
            }
        }
        Ok(Options { attrs })
    }

    fn value(&self, key: &str) -> Option<&str> {
        self.attrs.iter().find(|a| a.key == key).and_then(|a| a.value.as_deref())
    }

    fn flag(&self, key: &str) -> bool {
        self.attrs.iter().any(|a| a.key == key)
    }

    fn style(&self, default: Style) -> Result<Style, Error> {
        match self.attrs.iter().find(|a| a.key == "rename_all") {
            None => Ok(default),
            Some(attr) => attr
                .value
                .as_deref()
                .and_then(Style::parse)
                .ok_or_else(|| Error::new(attr.span, format!("rename_all is one of {}", Style::NAMES))),
        }
    }
}

fn check_unique<'a>(names: impl Iterator<Item = &'a str>) -> Result<(), Error> {
    let mut seen: Vec<&str> = Vec::new();
    for name in names {
        if seen.contains(&name) {
            return Err(Error::new(Span::call_site(), format!("two members are both named \"{name}\" in JSON")));
        }
        seen.push(name);
    }
    Ok(())
}

/// A Rust string literal for `text` (names come from identifiers or plain literals, so only quotes and backslashes need care).
fn lit(text: &str) -> String {
    format!("{text:?}")
}

fn named(name: &str, members: &[Member], allow_unknown: bool) -> String {
    let written: Vec<&Member> = members.iter().filter(|m| !m.skip).collect();
    let mut to = String::new();
    for m in &written {
        if m.omit_null {
            let _ = writeln!(
                to,
                "        let value = ::pso_json::ToJson::to_json(&self.{});\n        if !value.is_null() {{\n            map.insert({}, value);\n        }}",
                m.ident,
                lit(&m.json)
            );
        } else {
            let _ = writeln!(to, "        map.insert({}, ::pso_json::ToJson::to_json(&self.{}));", lit(&m.json), m.ident);
        }
    }
    let known = written.iter().map(|m| lit(&m.json)).collect::<Vec<_>>().join(", ");
    let object = if allow_unknown {
        "value.as_object().ok_or_else(|| ::pso_json::DecodeError::expected(\"an object\", value))?".to_owned()
    } else {
        format!("::pso_json::derive_support::object(value, &[{known}])?")
    };
    let mut from = String::new();
    for m in members {
        if m.skip {
            let _ = writeln!(from, "            {}: ::core::default::Default::default(),", m.ident);
        } else {
            let _ = writeln!(from, "            {}: ::pso_json::derive_support::field(map, {})?,", m.ident, lit(&m.json));
        }
    }
    let capacity = written.len();
    format!(
        "#[automatically_derived]
impl ::pso_json::ToJson for {name} {{
    fn to_json(&self) -> ::pso_json::Value {{
        let mut map = ::pso_json::Map::with_capacity({capacity});
{to}        ::pso_json::Value::Object(map)
    }}
}}
#[automatically_derived]
impl ::pso_json::FromJson for {name} {{
    fn from_json(value: &::pso_json::Value) -> ::core::result::Result<Self, ::pso_json::DecodeError> {{
        let map = {object};
        ::core::result::Result::Ok(Self {{
{from}        }})
    }}
}}"
    )
}

fn newtype(name: &str) -> String {
    format!(
        "#[automatically_derived]
impl ::pso_json::ToJson for {name} {{
    fn to_json(&self) -> ::pso_json::Value {{
        ::pso_json::ToJson::to_json(&self.0)
    }}
}}
#[automatically_derived]
impl ::pso_json::FromJson for {name} {{
    fn from_json(value: &::pso_json::Value) -> ::core::result::Result<Self, ::pso_json::DecodeError> {{
        ::pso_json::FromJson::from_json(value).map(Self)
    }}
}}"
    )
}

fn unit_enum(name: &str, variants: &[(String, String)]) -> String {
    let mut to = String::new();
    let mut from = String::new();
    for (ident, json) in variants {
        let _ = writeln!(to, "            Self::{ident} => {},", lit(json));
        let _ = writeln!(from, "            {} => ::core::result::Result::Ok(Self::{ident}),", lit(json));
    }
    let names = variants.iter().map(|(_, json)| lit(json)).collect::<Vec<_>>().join(", ");
    format!(
        "#[automatically_derived]
impl ::pso_json::ToJson for {name} {{
    fn to_json(&self) -> ::pso_json::Value {{
        ::pso_json::Value::String(::std::string::String::from(match self {{
{to}        }}))
    }}
}}
#[automatically_derived]
impl ::pso_json::FromJson for {name} {{
    fn from_json(value: &::pso_json::Value) -> ::core::result::Result<Self, ::pso_json::DecodeError> {{
        match ::pso_json::derive_support::variant(value, &[{names}])? {{
{from}            _ => ::core::result::Result::Err(::pso_json::DecodeError::invalid(\"is not a known value\")),
        }}
    }}
}}"
    )
}
