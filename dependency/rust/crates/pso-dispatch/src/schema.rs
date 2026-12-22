//! The payload contract language of PSO Dispatch: the closed JSON Schema subset every runtime implements.
//!
//! Keywords: `type` (string, number, integer, boolean, object, array, null, or a list), `properties`, `required`,
//! `additionalProperties` (boolean), `enum`, `items`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `pattern`,
//! plus `description` and `title`. Anything else is refused when the schema is loaded, so a contract never relies on a keyword one
//! runtime ignores. String lengths are UTF-16 code units, as in every other runtime. Problems name paths, never values.

use std::collections::BTreeMap;

use pso_json::Value;

use crate::regex::Regex;
use crate::utf16_len;

const KEYWORDS: [&str; 15] = [
    "type",
    "properties",
    "required",
    "additionalProperties",
    "enum",
    "items",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "pattern",
    "description",
    "title",
];
const TYPES: [&str; 7] = ["string", "number", "integer", "boolean", "object", "array", "null"];

/// A validated schema, with its patterns compiled.
#[derive(Clone, Debug)]
pub struct Schema {
    root: Value,
    patterns: BTreeMap<String, Regex>,
}

/// The problems of a schema document (empty when it can be used).
pub fn schema_problems(s: &Value, path: &str) -> Vec<String> {
    let mut p = Vec::new();
    check(s, path, &mut p, &mut BTreeMap::new());
    p
}

fn check(s: &Value, path: &str, p: &mut Vec<String>, patterns: &mut BTreeMap<String, Regex>) {
    let Some(map) = s.as_object() else {
        p.push(format!("{path}: a schema must be an object"));
        return;
    };
    for (k, _) in map.iter().filter(|(k, _)| !KEYWORDS.contains(k)) {
        p.push(format!("{path}: unsupported keyword \"{k}\""));
    }
    if let Some(t) = map.get("type") {
        let list = match t {
            Value::Array(items) => items.clone(),
            other => vec![other.clone()],
        };
        for x in list {
            if !x.as_str().is_some_and(|x| TYPES.contains(&x)) {
                p.push(format!("{path}: unknown type {}", x.to_json_string()));
            }
        }
    }
    if let Some(props) = map.get("properties") {
        match props.as_object() {
            None => p.push(format!("{path}.properties must be an object")),
            Some(props) => {
                for (k, v) in props.iter() {
                    check(v, &format!("{path}.{k}"), p, patterns);
                }
            }
        }
    }
    if let Some(items) = map.get("items") {
        check(items, &format!("{path}[]"), p, patterns);
    }
    if map.get("required").is_some_and(|r| !r.as_array().is_some_and(|a| a.iter().all(|x| x.as_str().is_some()))) {
        p.push(format!("{path}.required must be a list of names"));
    }
    if let Some(pattern) = map.get("pattern") {
        match pattern.as_str().map(Regex::new) {
            Some(Ok(regex)) => {
                patterns.insert(path.to_owned(), regex);
            }
            Some(Err(e)) => p.push(format!("{path}.pattern is not a supported expression ({e})")),
            None => p.push(format!("{path}.pattern is not a valid expression")),
        }
    }
    for key in ["minimum", "maximum"] {
        if map.get(key).is_some_and(|v| v.as_number().is_none()) {
            p.push(format!("{path}.{key} must be a number"));
        }
    }
    for key in ["minLength", "maxLength", "minItems", "maxItems"] {
        if map.get(key).is_some_and(|v| !v.as_number().is_some_and(|n| n.is_integer() && n.as_f64() >= 0.0)) {
            p.push(format!("{path}.{key} must be a non-negative integer"));
        }
    }
    if map.get("additionalProperties").is_some_and(|v| v.as_bool().is_none()) {
        p.push(format!("{path}.additionalProperties must be true or false"));
    }
    if map.get("enum").is_some_and(|v| v.as_array().is_none()) {
        p.push(format!("{path}.enum must be a list"));
    }
}

/// The type name of a value as the contracts use it (an integral number is an `integer`).
pub fn type_of(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
        Value::Number(n) if n.is_integer() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
    }
}

fn number(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_number).map(pso_json::Number::as_f64)
}

fn count(v: Option<&Value>) -> Option<usize> {
    v.and_then(Value::as_number).and_then(pso_json::Number::as_u64).map(|n| usize::try_from(n).unwrap_or(usize::MAX))
}

impl Schema {
    /// A schema from its document.
    ///
    /// # Errors
    /// Every problem of the document.
    pub fn new(root: Value) -> Result<Schema, Vec<String>> {
        let mut problems = Vec::new();
        let mut patterns = BTreeMap::new();
        check(&root, "$", &mut problems, &mut patterns);
        if problems.is_empty() { Ok(Schema { root, patterns }) } else { Err(problems) }
    }

    /// The document.
    pub fn document(&self) -> &Value {
        &self.root
    }

    /// The problems of `value` against this schema (empty when it is valid).
    pub fn validate(&self, value: &Value) -> Vec<String> {
        let mut p = Vec::new();
        self.walk(&self.root, "$", value, "$", &mut p);
        p
    }

    /// `schema_path` locates the schema (for its compiled pattern), `path` the value.
    fn walk(&self, s: &Value, schema_path: &str, value: &Value, path: &str, p: &mut Vec<String>) {
        if let Some(t) = s.get("type") {
            let types: Vec<&str> = match t {
                Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
                other => other.as_str().into_iter().collect(),
            };
            let actual = type_of(value);
            if !types.iter().any(|t| *t == actual || (*t == "number" && actual == "integer")) {
                p.push(format!("{path}: expected {}, got {actual}", types.join("|")));
                return;
            }
        }
        if let Some(options) = s.get("enum").and_then(Value::as_array) {
            let text = value.to_json_string();
            if !options.iter().any(|o| o.to_json_string() == text) {
                p.push(format!("{path}: not one of the allowed values"));
            }
        }
        match value {
            Value::String(text) => {
                let n = utf16_len(text);
                if count(s.get("minLength")).is_some_and(|min| n < min) {
                    p.push(format!("{path}: shorter than {}", number_text(s.get("minLength"))));
                }
                if count(s.get("maxLength")).is_some_and(|max| n > max) {
                    p.push(format!("{path}: longer than {}", number_text(s.get("maxLength"))));
                }
                if let Some(regex) = self.patterns.get(schema_path)
                    && !regex.is_match(text)
                {
                    p.push(format!("{path}: does not match the required pattern"));
                }
            }
            Value::Number(n) => {
                let x = n.as_f64();
                if number(s.get("minimum")).is_some_and(|min| x < min) {
                    p.push(format!("{path}: below {}", number_text(s.get("minimum"))));
                }
                if number(s.get("maximum")).is_some_and(|max| x > max) {
                    p.push(format!("{path}: above {}", number_text(s.get("maximum"))));
                }
            }
            Value::Array(items) => {
                if count(s.get("minItems")).is_some_and(|min| items.len() < min) {
                    p.push(format!("{path}: fewer than {} items", number_text(s.get("minItems"))));
                }
                if count(s.get("maxItems")).is_some_and(|max| items.len() > max) {
                    p.push(format!("{path}: more than {} items", number_text(s.get("maxItems"))));
                }
                if let Some(item_schema) = s.get("items") {
                    let item_path = format!("{schema_path}[]");
                    for (i, x) in items.iter().enumerate() {
                        self.walk(item_schema, &item_path, x, &format!("{path}[{i}]"), p);
                    }
                }
            }
            Value::Object(map) => {
                for r in s.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    if map.get(r).is_none() {
                        p.push(format!("{path}.{r}: is required"));
                    }
                }
                let props = s.get("properties").and_then(Value::as_object);
                for (k, v) in map.iter() {
                    match props.and_then(|props| props.get(k)) {
                        Some(property) => self.walk(property, &format!("{schema_path}.{k}"), v, &format!("{path}.{k}"), p),
                        None if s.get("additionalProperties").and_then(Value::as_bool) == Some(false) => {
                            p.push(format!("{path}.{k}: is not allowed"));
                        }
                        None => {}
                    }
                }
            }
            Value::Null | Value::Bool(_) => {}
        }
    }
}

fn number_text(v: Option<&Value>) -> String {
    v.map_or_else(String::new, Value::to_json_string)
}
