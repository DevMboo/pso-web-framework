//! Unit tests (PSO Testing: Arrange, Act, Assert): the rules of a product request and of a list query, without HTTP or a database.
#![allow(clippy::unwrap_used, clippy::panic, reason = "a test fails by panicking")]

use app::modules::products::request::{ProductRequest, parse_sort};
use pso::Problem;
use pso_json::{FromJson, Value};

const VALID: &str = r#"{"sku": "KB-100", "name": "Keyboard", "price": "49.90"}"#;

fn request(json: &str) -> Result<ProductRequest, String> {
    let value = pso_json::parse(json).map_err(|e| e.to_string())?;
    ProductRequest::from_json(&value).map_err(|e| e.path())
}

fn with(field: &str, value: Value) -> ProductRequest {
    let Value::Object(mut body) = pso_json::parse(VALID).unwrap() else { unreachable!() };
    body.insert(field, value);
    ProductRequest::from_json(&Value::Object(body)).unwrap()
}

fn fields(problem: &Problem) -> Vec<String> {
    let body = problem.body("test", None);
    let errors = body.get("errors").and_then(Value::as_array).unwrap_or_default();
    errors.iter().filter_map(|e| e.get("field").and_then(Value::as_str).map(str::to_owned)).collect()
}

#[test]
fn a_valid_request_is_normalized() {
    let input = request(r#"{"sku": " KB-100 ", "name": "  Keyboard  ", "price": 49.9, "description": "   "}"#).unwrap().validate().unwrap();
    assert_eq!((input.sku.as_str(), input.name.as_str(), input.price.to_string().as_str()), ("KB-100", "Keyboard", "49.90"));
    assert_eq!(input.description, None, "a blank description is no description");
    assert_eq!(input.active, None);
}

#[test]
fn an_invalid_value_is_refused_on_its_field() {
    let cases = [
        ("sku", Value::from("kb 100")),
        ("sku", Value::from("KB-")),
        ("sku", Value::from("KB")),
        ("name", Value::from("   ")),
        ("price", Value::from("-1")),
        ("price", Value::from("1.234")),
        ("price", Value::from("10000000000.00")),
        ("description", Value::from("x".repeat(2001))),
    ];
    for (field, value) in cases {
        let problem = with(field, value.clone()).validate().unwrap_err();
        assert_eq!(problem.status(), 400);
        assert_eq!(fields(&problem), vec![field.to_owned()], "{field} = {value}");
    }
}

#[test]
fn every_broken_rule_is_reported_at_once() {
    let problem = request(r#"{"sku": "x", "name": "", "price": "-1"}"#).unwrap().validate().unwrap_err();
    assert_eq!(fields(&problem), ["sku", "name", "price"]);
}

#[test]
fn a_field_outside_the_contract_is_refused() {
    assert_eq!(request(r#"{"sku": "KB-100", "name": "Keyboard", "price": "1.00", "internal": true}"#).unwrap_err(), "internal");
}

#[test]
fn sorting_accepts_only_the_listed_fields_and_directions() {
    assert_eq!(parse_sort(None).unwrap(), ("created_at", true));
    assert_eq!(parse_sort(Some("price")).unwrap(), ("price", false));
    assert_eq!(parse_sort(Some("name,desc")).unwrap(), ("name", true));
    let detail = |sort| parse_sort(Some(sort)).unwrap_err().body("test", None).get("detail").and_then(Value::as_str).map(str::to_owned);
    assert_eq!(detail("version").as_deref(), Some("sort must be one of createdAt, name, price, sku"));
    assert_eq!(detail("name,up").as_deref(), Some("the sort direction must be asc or desc"));
    assert_eq!(detail("name,asc,x").as_deref(), Some("sort is field or field,asc or field,desc"));
}
