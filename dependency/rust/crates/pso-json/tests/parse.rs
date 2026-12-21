//! The parser accepts exactly RFC 8259. The rejected cases are the ones that make two parsers read one document differently.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::fmt::Write as _;

use pso_json::{Limits, Number, ParseErrorKind, Value, parse, parse_bytes, parse_with};

fn kind(text: &str) -> ParseErrorKind {
    match parse(text) {
        Ok(v) => panic!("{text:?} was accepted as {v:?}"),
        Err(e) => e.kind().clone(),
    }
}

#[test]
fn accepts_every_kind_of_value() {
    let v = parse(r#" { "a" : [1, -2, 3.5, 1e3, -0, true, false, null, "x\n\u00e9\ud83d\ude00"] , "b": {} , "c": [] } "#).unwrap();
    let a = v.get("a").and_then(Value::as_array).unwrap();
    assert_eq!(a[0].as_i64(), Some(1));
    assert_eq!(a[1].as_i64(), Some(-2));
    assert_eq!(a[2].as_number().map(Number::as_f64), Some(3.5));
    assert_eq!(a[3].as_number().map(Number::as_f64), Some(1000.0));
    assert_eq!(a[5], Value::Bool(true));
    assert_eq!(a[7], Value::Null);
    assert_eq!(a[8].as_str(), Some("x\n\u{e9}\u{1f600}"));
    assert!(v.get("b").and_then(Value::as_object).unwrap().is_empty());
}

#[test]
fn keeps_member_order() {
    let v = parse(r#"{"type":"t","title":"x","status":400,"detail":"d"}"#).unwrap();
    let keys: Vec<&str> = v.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["type", "title", "status", "detail"]);
}

#[test]
fn integers_stay_exact() {
    assert_eq!(parse("9223372036854775807").unwrap().as_i64(), Some(i64::MAX));
    assert_eq!(parse("18446744073709551615").unwrap().as_number().and_then(Number::as_u64), Some(u64::MAX));
    assert_eq!(parse("-9223372036854775808").unwrap().as_i64(), Some(i64::MIN));
}

#[test]
fn refuses_grammar_errors() {
    for text in ["", " ", "[1,]", "{\"a\":1,}", "[1 2]", "{\"a\" 1}", "{a:1}", "'x'", "tru", "nul", "True", "[", "{", "]", "\"abc"] {
        assert!(parse(text).is_err(), "{text:?} was accepted");
    }
}

#[test]
fn refuses_numbers_outside_the_grammar() {
    for text in ["01", "-01", "1.", ".5", "-", "+1", "1e", "1e+", "0x10", "NaN", "Infinity", "-Infinity", "1.e3"] {
        assert!(parse(text).is_err(), "{text:?} was accepted");
    }
    assert_eq!(kind("1e400"), ParseErrorKind::NumberOutOfRange);
    let long = "1".repeat(200);
    assert_eq!(kind(&long), ParseErrorKind::NumberOutOfRange);
}

#[test]
fn refuses_duplicate_keys_small_and_large() {
    assert_eq!(kind(r#"{"a":1,"a":2}"#), ParseErrorKind::DuplicateKey);
    let mut text = String::from("{");
    for i in 0..40 {
        write!(text, "\"k{i}\":{i},").unwrap();
    }
    text.push_str("\"k3\":0}");
    assert_eq!(kind(&text), ParseErrorKind::DuplicateKey);
    // the same object without the duplicate is fine
    assert!(parse(&text.replace("\"k3\":0}", "\"k99\":0}")).is_ok());
}

#[test]
fn refuses_lone_surrogates_and_bad_escapes() {
    assert_eq!(kind(r#""\ud800""#), ParseErrorKind::LoneSurrogate);
    assert_eq!(kind(r#""\udc00""#), ParseErrorKind::LoneSurrogate);
    assert_eq!(kind(r#""\ud800\u0041""#), ParseErrorKind::LoneSurrogate);
    assert_eq!(kind(r#""\x41""#), ParseErrorKind::InvalidEscape);
    assert_eq!(kind(r#""\u12g4""#), ParseErrorKind::InvalidEscape);
    assert_eq!(kind("\"a\u{1}b\""), ParseErrorKind::ControlCharacter);
    assert_eq!(kind("\"a\tb\""), ParseErrorKind::ControlCharacter);
}

#[test]
fn refuses_trailing_data_bom_and_comments() {
    assert_eq!(kind("{} {}"), ParseErrorKind::TrailingCharacters);
    assert_eq!(kind("1 // c"), ParseErrorKind::TrailingCharacters);
    assert_eq!(kind("\u{feff}{}"), ParseErrorKind::UnexpectedCharacter);
    assert_eq!(kind("/* c */ {}"), ParseErrorKind::UnexpectedCharacter);
}

#[test]
fn limits_nesting() {
    let deep = format!("{}{}", "[".repeat(65), "]".repeat(65));
    assert_eq!(kind(&deep), ParseErrorKind::TooDeep);
    let ok = format!("{}{}", "[".repeat(64), "]".repeat(64));
    assert!(parse(&ok).is_ok());
    let shallow = Limits { max_depth: 2, ..Limits::default() };
    assert!(parse_with("[[1]]", shallow).is_ok());
    assert_eq!(parse_with("[[[1]]]", shallow).unwrap_err().kind(), &ParseErrorKind::TooDeep);
    // a hostile depth fails cleanly instead of overflowing the stack
    let hostile = "[".repeat(1_000_000);
    assert_eq!(kind(&hostile), ParseErrorKind::TooDeep);
}

#[test]
fn bytes_must_be_utf8() {
    let err = parse_bytes(b"\"\xff\"", Limits::default()).unwrap_err();
    assert_eq!(err.kind(), &ParseErrorKind::InvalidUtf8);
    assert_eq!(err.offset(), 1);
}

#[test]
fn errors_say_where() {
    let err = parse(r#"{"a": [1, 2,]}"#).unwrap_err();
    assert_eq!(err.offset(), 12);
    assert_eq!(err.to_string(), "invalid JSON at byte 12: unexpected character");
}
