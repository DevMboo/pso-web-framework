//! What PSO's AMQP client reads from a `RabbitMQ` broker: frames, the methods they carry, and content headers with their field
//! tables (the message headers another service wrote).

use pso_amqp::wire::{
    CLASS_BASIC, ContentHeader, FRAME_BODY, FRAME_HEADER, FRAME_HEARTBEAT, FRAME_METHOD, Limits, Method, decode_frame, encode_frame,
};
use pso_amqp::{FieldValue, Properties};

/// The limits the target decodes with: small, so the fuzzer reaches them.
const LIMITS: Limits = Limits { max_frame: 4096, max_depth: 4, max_body: 1 << 20 };

/// The bytes of a connection. Properties:
///
/// - `bounds`: an accepted frame used at least its overhead and no more than was given;
/// - `prefix`: a frame cut short is incomplete (never an error and never another frame: the connection waits for the rest);
/// - `frame`: the frame written again is exactly the bytes it was read from;
/// - `stable`: a method or content header that was accepted is written, and written again after reading it back, to the same bytes
///   (the client writes only what it can read again; bytes compare, so a NaN in a table is no false finding).
///
/// # Errors
/// The property that was broken.
pub fn amqp(data: &[u8]) -> Result<String, String> {
    let (frame, used) = match decode_frame(data, LIMITS.max_frame) {
        Ok(Some(found)) => found,
        Ok(None) => return Ok("incomplete".to_owned()),
        Err(_) => return Ok("refused".to_owned()),
    };
    if used < 8 || used > data.len() {
        return Err(format!("bounds: a frame used {used} of {} bytes", data.len()));
    }
    if !matches!(decode_frame(&data[..used - 1], LIMITS.max_frame), Ok(None)) {
        return Err("prefix: a frame cut short is not reported as incomplete".to_owned());
    }
    if encode_frame(frame.kind, frame.channel, &frame.payload).ok().as_deref() != Some(&data[..used]) {
        return Err("frame: the frame written again is not the bytes it was read from".to_owned());
    }
    match frame.kind {
        FRAME_METHOD => match Method::decode(&frame.payload, &LIMITS) {
            Ok(method) => {
                let once = method.encode().map_err(|e| format!("stable: an accepted method cannot be written ({e})"))?;
                let again = Method::decode(&once, &LIMITS).map_err(|e| format!("stable: a written method is refused ({e})"))?;
                if again.encode().ok() != Some(once) {
                    return Err(format!("stable: the method {:?} is written differently after reading it back", method.ids()));
                }
                Ok(format!("method {}.{}", method.ids().0, method.ids().1))
            }
            Err(_) => Ok("method refused".to_owned()),
        },
        FRAME_HEADER => match ContentHeader::decode(&frame.payload, &LIMITS) {
            Ok(header) => {
                let once = header.encode().map_err(|e| format!("stable: an accepted content header cannot be written ({e})"))?;
                let again =
                    ContentHeader::decode(&once, &LIMITS).map_err(|e| format!("stable: a written content header is refused ({e})"))?;
                if again.encode().ok() != Some(once) {
                    return Err("stable: a content header is written differently after reading it back".to_owned());
                }
                Ok("content header".to_owned())
            }
            Err(_) => Ok("content header refused".to_owned()),
        },
        FRAME_BODY => Ok("body".to_owned()),
        FRAME_HEARTBEAT => Ok("heartbeat".to_owned()),
        _ => Ok("other frame".to_owned()),
    }
}

/// The frame types, the frame end, method ids and field-table type tags.
pub const DICTIONARY: &[&[u8]] = &[
    b"\x01",
    b"\x02",
    b"\x03",
    b"\x08",
    b"\xCE",
    b"\x00\x0A\x00\x0A",
    b"\x00\x0A\x00\x1E",
    b"\x00\x14\x00\x28",
    b"\x00\x32\x00\x0B",
    b"\x00\x3C\x00\x3C",
    b"\x00\x3C\x00\x50",
    b"\x00\x3C",
    b"F",
    b"A",
    b"S",
    b"t",
    b"I",
    b"l",
    b"d",
    b"D",
    b"T",
    b"V",
    b"\x00\x00\x00\x00",
    b"\xFF\xFF\xFF\xFF",
];

fn method_frame(channel: u16, method: &Method) -> Vec<u8> {
    method.encode().and_then(|p| encode_frame(FRAME_METHOD, channel, &p)).unwrap_or_default()
}

/// Frames a broker sends: the handshake, a delivery with its header and body, a close, a heartbeat.
pub fn seeds() -> Vec<Vec<u8>> {
    let capabilities = vec![
        ("publisher_confirms".to_owned(), FieldValue::Bool(true)),
        ("nested".to_owned(), FieldValue::Array(vec![FieldValue::I32(-1), FieldValue::Table(Vec::new()), FieldValue::Void])),
    ];
    let start = Method::ConnectionStart {
        version_major: 0,
        version_minor: 9,
        properties: vec![
            ("product".to_owned(), FieldValue::LongStr(b"RabbitMQ".to_vec())),
            ("capabilities".to_owned(), FieldValue::Table(capabilities)),
        ],
        mechanisms: b"PLAIN AMQPLAIN".to_vec(),
        locales: b"en_US".to_vec(),
    };
    let deliver = Method::BasicDeliver {
        consumer_tag: "pso-1-0".to_owned(),
        delivery_tag: 7,
        redelivered: true,
        exchange: "pso.orders".to_owned(),
        routing_key: "orders.placed".to_owned(),
    };
    let header = ContentHeader {
        class_id: CLASS_BASIC,
        body_size: 2,
        properties: Properties {
            content_type: Some("application/json".to_owned()),
            delivery_mode: Some(2),
            message_id: Some("m-1".to_owned()),
            timestamp: Some(1_766_300_000),
            headers: Some(vec![
                ("x-pso-signature".to_owned(), FieldValue::LongStr(b"v1=abc".to_vec())),
                ("x-death".to_owned(), FieldValue::Array(vec![FieldValue::Table(vec![("count".to_owned(), FieldValue::I64(1))])])),
                ("ratio".to_owned(), FieldValue::F64(0.5)),
                ("price".to_owned(), FieldValue::Decimal(2, 1250)),
            ]),
            ..Properties::default()
        },
    };
    let mut seeds = vec![
        method_frame(0, &start),
        method_frame(0, &Method::ConnectionTune { channel_max: 2047, frame_max: 131_072, heartbeat: 60 }),
        method_frame(1, &deliver),
        header.encode().and_then(|p| encode_frame(FRAME_HEADER, 1, &p)).unwrap_or_default(),
        encode_frame(FRAME_BODY, 1, b"{}").unwrap_or_default(),
        method_frame(1, &Method::ChannelClose { code: 404, text: "NOT_FOUND - no queue".to_owned(), class_id: 50, method_id: 10 }),
        method_frame(1, &Method::BasicAck { delivery_tag: 3, multiple: true }),
        method_frame(1, &Method::QueueDeclareOk { queue: "pso.orders.billing".to_owned(), message_count: 5, consumer_count: 1 }),
        encode_frame(FRAME_HEARTBEAT, 0, b"").unwrap_or_default(),
    ];
    // two frames back to back, and a frame whose end byte is wrong
    let both = [seeds[2].clone(), seeds[3].clone()].concat();
    let mut broken = seeds[1].clone();
    if let Some(last) = broken.last_mut() {
        *last = 0;
    }
    seeds.push(both);
    seeds.push(broken);
    seeds
}
