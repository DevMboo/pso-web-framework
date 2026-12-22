//! `#[derive(Json)]` on the shapes a PSO service declares: request and response bodies, newtypes and unit enums.
#![allow(clippy::unwrap_used)]

use std::collections::BTreeMap;

use pso_json::{Error, from_str, to_string};
use pso_macros::Json;

/// A request body: camelCase members, unknown members refused.
#[derive(Json, Debug, PartialEq)]
struct ProductRequest {
    sku: Sku,
    name: String,
    description: Option<String>,
    unit_price: i64,
    tags: Vec<String>,
    attributes: BTreeMap<String, String>,
    status: Status,
}

#[derive(Json, Debug, PartialEq)]
struct Sku(String);

#[derive(Json, Debug, PartialEq, Clone, Copy)]
enum Status {
    Active,
    OutOfStock,
    #[json(rename = "gone")]
    Retired,
}

/// A response read from another service, which may add members.
#[derive(Json, Debug, PartialEq, Default)]
#[json(allow_unknown, rename_all = "snake_case")]
struct Remote {
    total_items: u32,
    #[json(rename = "x-id")]
    id: String,
    #[json(skip)]
    cached: bool,
    r#type: String,
}

/// A request to a service that accepts an absent member but not `null`.
#[derive(Json, Debug, PartialEq)]
struct Patch {
    #[json(omit_null)]
    name: Option<String>,
    #[json(omit_null)]
    unit_price: Option<u32>,
}

#[test]
fn omit_null_leaves_a_null_member_out_and_still_reads_it() {
    assert_eq!(to_string(&Patch { name: None, unit_price: Some(3) }), r#"{"unitPrice":3}"#);
    assert_eq!(to_string(&Patch { name: None, unit_price: None }), "{}");
    let read: Patch = pso_json::from_str(r#"{"name":null}"#).unwrap();
    assert_eq!(read, Patch { name: None, unit_price: None });
}

#[test]
fn writes_members_in_order_and_in_camel_case() {
    let p = ProductRequest {
        sku: Sku("AB-1".into()),
        name: "Pen".into(),
        description: None,
        unit_price: 250,
        tags: vec!["a".into()],
        attributes: BTreeMap::new(),
        status: Status::OutOfStock,
    };
    assert_eq!(
        to_string(&p),
        r#"{"sku":"AB-1","name":"Pen","description":null,"unitPrice":250,"tags":["a"],"attributes":{},"status":"OUT_OF_STOCK"}"#
    );
}

#[test]
fn reads_what_it_writes() {
    let text = r#"{"sku":"AB-1","name":"Pen","unitPrice":250,"tags":[],"attributes":{"c":"red"},"status":"gone"}"#;
    let p: ProductRequest = from_str(text).unwrap();
    assert_eq!(p.description, None, "an absent Option member is None");
    assert_eq!(p.status, Status::Retired);
    assert_eq!(p.attributes.get("c").map(String::as_str), Some("red"));
}

#[test]
fn refuses_unknown_missing_and_mistyped_members() {
    let unknown =
        from_str::<ProductRequest>(r#"{"sku":"A","name":"P","unitPrice":1,"tags":[],"attributes":{},"status":"ACTIVE","admin":true}"#);
    assert_eq!(unknown.unwrap_err().to_string(), "admin is not a known field");
    let missing = from_str::<ProductRequest>(r#"{"sku":"A","name":"P","tags":[],"attributes":{},"status":"ACTIVE"}"#);
    assert_eq!(missing.unwrap_err().to_string(), "unitPrice is required");
    let mistyped = from_str::<ProductRequest>(r#"{"sku":"A","name":"P","unitPrice":1,"tags":[1],"attributes":{},"status":"ACTIVE"}"#);
    assert_eq!(mistyped.unwrap_err().to_string(), "tags[0] must be a string, not a number");
    let variant = from_str::<ProductRequest>(r#"{"sku":"A","name":"P","unitPrice":1,"tags":[],"attributes":{},"status":"Active"}"#);
    assert_eq!(variant.unwrap_err().to_string(), "status must be one of ACTIVE, OUT_OF_STOCK, gone");
    assert!(matches!(from_str::<ProductRequest>("[]"), Err(Error::Decode(_))));
}

#[test]
fn container_and_field_options() {
    let r: Remote = from_str(r#"{"total_items":3,"x-id":"9","type":"t","added_later":true}"#).unwrap();
    assert_eq!(r, Remote { total_items: 3, id: "9".into(), cached: false, r#type: "t".into() });
    assert_eq!(to_string(&r), r#"{"total_items":3,"x-id":"9","type":"t"}"#);
}

#[test]
fn newtype_is_its_inner_value() {
    assert_eq!(to_string(&Sku("Z".into())), r#""Z""#);
    assert_eq!(from_str::<Sku>(r#""Z""#).unwrap(), Sku("Z".into()));
}
