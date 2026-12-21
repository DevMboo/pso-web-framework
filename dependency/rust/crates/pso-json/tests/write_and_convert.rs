//! Serialization round-trips and the strict decoding of standard types.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;

use pso_json::{DecodeError, Error, FromJson, Map, Number, ToJson, Value, derive_support, from_str, object, parse, to_string};

#[test]
fn round_trips() {
    for text in [
        r#"{"a":[1,-2,3.5,true,false,null],"b":{"c":"d"},"e":[]}"#,
        r#""quote \" backslash \\ newline \n tab \t""#,
        "0.1",
        "1e300",
        "1.5e-7",
    ] {
        let value = parse(text).unwrap();
        assert_eq!(parse(&value.to_json_string()).unwrap(), value, "{text}");
    }
}

#[test]
fn escapes_only_what_the_canonical_form_escapes() {
    let value = Value::String("a\u{1}b\u{2028}c\"\\/é😀\n".to_owned());
    assert_eq!(value.to_json_string(), "\"a\\u0001b\u{2028}c\\\"\\\\/é😀\\n\"");
}

#[test]
fn writes_numbers_in_short_forms() {
    assert_eq!(Number::from_f64(1.0).unwrap().to_string(), "1");
    assert_eq!(Number::from_f64(0.1).unwrap().to_string(), "0.1");
    // ECMAScript Number::toString, as every PSO runtime writes numbers
    for (value, text) in [
        (1e300, "1e+300"),
        (1e21, "1e+21"),
        (1e20, "100000000000000000000"),
        (1.5e-7, "1.5e-7"),
        (1e-6, "0.000001"),
        (123.456, "123.456"),
        (-0.0, "0"),
        (-2.5, "-2.5"),
        (5e-324, "5e-324"),
    ] {
        assert_eq!(Number::from_f64(value).unwrap().to_string(), text, "{value:e}");
    }
    // integers beyond 2^53 are written as the nearest double, as JavaScript reads them
    assert_eq!(Number::from(9_007_199_254_740_992_u64).to_string(), "9007199254740992");
    assert_eq!(Number::from(u64::MAX).to_string(), "18446744073709552000");
    assert_eq!(Number::from(i64::MIN).to_string(), "-9223372036854776000");
    assert!(Number::from_f64(f64::NAN).is_none());
    assert_eq!(f64::INFINITY.to_json(), Value::Null);
}

#[test]
fn pretty_form() {
    let v = object! { "a" => 1i64, "b" => vec![true], "c" => Map::new() };
    assert_eq!(v.to_pretty_string(), "{\n  \"a\": 1,\n  \"b\": [\n    true\n  ],\n  \"c\": {}\n}");
}

#[test]
fn object_macro_keeps_order() {
    let v = object! { "type" => "about:blank", "title" => "Not Found", "status" => 404i64 };
    assert_eq!(to_string(&v), r#"{"type":"about:blank","title":"Not Found","status":404}"#);
}

#[test]
fn decodes_standard_types_strictly() {
    assert_eq!(from_str::<i32>("42").unwrap(), 42);
    assert!(matches!(from_str::<u8>("2.0"), Err(Error::Decode(_))), "a float is not an integer, even 2.0");
    assert!(matches!(from_str::<i32>("1.5"), Err(Error::Decode(_))));
    assert!(matches!(from_str::<u8>("256"), Err(Error::Decode(_))));
    assert!(matches!(from_str::<u32>("-1"), Err(Error::Decode(_))));
    assert!(matches!(from_str::<String>("1"), Err(Error::Decode(_))));
    assert!(matches!(from_str::<bool>("\"true\""), Err(Error::Decode(_))));
    assert_eq!(from_str::<Option<String>>("null").unwrap(), None);
    assert_eq!(from_str::<Vec<u16>>("[1,2]").unwrap(), vec![1, 2]);
    let map: BTreeMap<String, bool> = from_str(r#"{"x":true}"#).unwrap();
    assert_eq!(map.get("x"), Some(&true));
    assert!(matches!(from_str::<i32>("[1"), Err(Error::Parse(_))));
}

#[test]
fn decode_errors_name_the_path() {
    let err = from_str::<Vec<Vec<i32>>>("[[1],[2,\"x\"]]").unwrap_err();
    assert_eq!(err.to_string(), "[1][1] must be an integer, not a string");
    let value = parse(r#"{"items":[{"price":"x"}]}"#).unwrap();
    let err = Vec::<BTreeMap<String, i64>>::from_json(value.get("items").unwrap()).unwrap_err().at_field("items");
    assert_eq!(err.path(), "items[0].price");
    assert_eq!(err.message(), "must be an integer, not a string");
    assert_eq!(DecodeError::missing().to_string(), "the document is required");
}

#[test]
fn derive_support_refuses_unknown_and_missing_members() {
    let value = parse(r#"{"name":"a","extra":1}"#).unwrap();
    let err = derive_support::object(&value, &["name", "note"]).unwrap_err();
    assert_eq!(err.to_string(), "extra is not a known field");

    let value = parse(r#"{"name":"a"}"#).unwrap();
    let map = derive_support::object(&value, &["name", "note", "count"]).unwrap();
    assert_eq!(derive_support::field::<String>(map, "name").unwrap(), "a");
    assert_eq!(derive_support::field::<Option<String>>(map, "note").unwrap(), None);
    assert_eq!(derive_support::field::<i64>(map, "count").unwrap_err().to_string(), "count is required");

    let variant = parse(r#""ACTIVE""#).unwrap();
    assert_eq!(derive_support::variant(&variant, &["ACTIVE", "RETIRED"]).unwrap(), "ACTIVE");
    assert!(derive_support::variant(&parse(r#""X""#).unwrap(), &["ACTIVE"]).is_err());
}

#[test]
fn sorted_uses_utf16_order() {
    // U+FF61 sorts after U+1F600 in UTF-8 (code point) order, but before it in UTF-16 order (0xFF61 < 0xD83D)
    let v = parse(r#"{"b":1,"a":{"z":[{"y":1,"x":2}],"\uff61":0,"😀":0}}"#).unwrap().sorted();
    assert_eq!(v.to_json_string(), r#"{"a":{"z":[{"x":2,"y":1}],"😀":0,"｡":0},"b":1}"#);
}

/// The canonical bytes of the Dispatch envelope fixture (numbers, escapes, Unicode), with the payload keys sorted.
#[test]
fn writes_the_canonical_bytes_of_the_shared_fixture() {
    let mut dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let fixture = loop {
        let candidate = dir.join("support/fixtures/contracts/dispatch/envelopes.json");
        if candidate.is_file() {
            break candidate;
        }
        assert!(dir.pop(), "fixture not found");
    };
    let doc = parse(&std::fs::read_to_string(fixture).unwrap()).unwrap();
    let cases = doc.get("valid").and_then(Value::as_array).unwrap();
    assert!(cases.len() >= 5);
    for case in cases {
        // the member order of an envelope is a Dispatch rule; what is checked here is how values are written
        const ORDER: [&str; 11] = [
            "envelopeVersion",
            "id",
            "type",
            "version",
            "source",
            "occurredAt",
            "correlationId",
            "causationId",
            "trace",
            "contentType",
            "payload",
        ];
        let given = case.get("envelope").and_then(Value::as_object).unwrap();
        assert!(given.keys().all(|k| ORDER.contains(&k)), "a member outside the known order");
        let mut envelope = pso_json::Map::new();
        for key in ORDER {
            if let Some(value) = given.get(key) {
                envelope.insert(key, if key == "payload" { value.sorted() } else { value.clone() });
            }
        }
        let expected = case.get("canonical").and_then(Value::as_str).unwrap();
        assert_eq!(Value::Object(envelope).to_json_string(), expected, "{}", case.get("name").and_then(Value::as_str).unwrap());
    }
}
