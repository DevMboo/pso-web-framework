//! What PSO's Kafka client reads from a broker: the record batches of a fetch, and the responses of every API it calls (with the
//! subscriptions and assignments other members of a group write).
//!
//! The first byte chooses what the rest is: `x % 4 == 0` record batches as fetched; `1` the same with each batch's checksum made
//! right, so the fuzzer reaches the records; `2` a key, value and headers written into a batch and read back; `3` a response, of the
//! API `(x / 4) % 15`.

use pso_kafka::protocol;
use pso_kafka::wire::{Batches, ProducerIdentity, crc32c, decode_batches, encode_batch};

/// The offset the batches are read from: records before it are left out.
const FROM: i64 = 3;

/// One input. Properties:
///
/// - `from`: no record before the offset asked for is returned;
/// - `bounds`: the keys, values and headers returned fit in the bytes read;
/// - `next`: when records are returned, the offset of the next fetch is known and comes after them;
/// - `prefix`: the same bytes cut short return a prefix of the records (a cut batch waits for the next fetch), never an error;
/// - `roundtrip`: a record written into a batch is read back as written, at offset 0, and a cut batch gives no record;
/// - `stable`: an accepted subscription or assignment is written, and read again, to the same value.
///
/// # Errors
/// The property that was broken.
pub fn kafka(data: &[u8]) -> Result<String, String> {
    let Some((&selector, rest)) = data.split_first() else { return Ok("empty".to_owned()) };
    match selector % 4 {
        0 => batches(rest),
        1 => batches(&with_checksums(rest)),
        2 => roundtrip(rest),
        _ => response(usize::from(selector / 4) % 15, rest),
    }
}

/// The bytes with the checksum of each complete batch computed again.
fn with_checksums(data: &[u8]) -> Vec<u8> {
    let mut out = data.to_vec();
    let mut at = 0;
    while out.len().saturating_sub(at) >= 21 {
        let length = i32::from_be_bytes([out[at + 8], out[at + 9], out[at + 10], out[at + 11]]);
        let Ok(length) = usize::try_from(length) else { break };
        let end = at + 12 + length;
        if length < 9 || end > out.len() {
            break;
        }
        let crc = crc32c(&out[at + 21..end]).to_be_bytes();
        out[at + 17..at + 21].copy_from_slice(&crc);
        at = end;
    }
    out
}

fn batches(data: &[u8]) -> Result<String, String> {
    let Ok(found) = decode_batches(data, FROM) else { return Ok("batches refused".to_owned()) };
    check_batches(&found, data.len())?;
    if !data.is_empty() {
        let cut = decode_batches(&data[..data.len() - 1], FROM)
            .map_err(|e| format!("prefix: the bytes cut short are refused ({e}) though the whole was read"))?;
        if !found.records.starts_with(&cut.records) {
            return Err("prefix: the bytes cut short return records that are not a prefix of the whole".to_owned());
        }
    }
    Ok(format!("{} records", found.records.len().min(4)))
}

fn check_batches(found: &Batches, len: usize) -> Result<(), String> {
    let mut size = 0usize;
    for r in &found.records {
        if r.offset < FROM {
            return Err(format!("from: offset {} was returned, before {FROM}", r.offset));
        }
        size += r.key.as_ref().map_or(0, Vec::len) + r.value.as_ref().map_or(0, Vec::len);
        size += r.headers.iter().map(|(k, v)| k.len() + v.as_ref().map_or(0, Vec::len)).sum::<usize>();
    }
    if size > len {
        return Err(format!("bounds: {size} bytes of records were read from {len}"));
    }
    if let Some(last) = found.records.iter().map(|r| r.offset).max() {
        match found.next {
            Some(next) if next > last || last == i64::MAX => {}
            next => return Err(format!("next: the next fetch starts at {next:?}, the last record is {last}")),
        }
    }
    Ok(())
}

fn roundtrip(data: &[u8]) -> Result<String, String> {
    // [key length or 255: none][key][value length][value] then headers: [name length][name][value length][value] ...
    let mut parts = Parts { data, at: 0 };
    let key = match parts.byte() {
        Some(255) | None => None,
        Some(n) => Some(parts.take(n).to_vec()),
    };
    let value = parts.byte().map_or(&[][..], |n| parts.take(n)).to_vec();
    let mut headers = Vec::new();
    while let Some(n) = parts.byte() {
        let name = String::from_utf8_lossy(parts.take(n)).into_owned();
        let v = parts.byte().map_or(&[][..], |n| parts.take(n)).to_vec();
        headers.push((name, v));
    }
    let borrowed: Vec<(&str, &[u8])> = headers.iter().map(|(k, v)| (k.as_str(), v.as_slice())).collect();
    let producer = ProducerIdentity { id: 7, epoch: 1, sequence: 9 };
    let batch = encode_batch(key.as_deref(), &value, &borrowed, 1_766_300_000_000, producer)
        .map_err(|e| format!("roundtrip: a record cannot be written ({e})"))?;
    let back = decode_batches(&batch, 0).map_err(|e| format!("roundtrip: a written batch is refused ({e})"))?;
    let [record] = back.records.as_slice() else { return Err(format!("roundtrip: {} records read back", back.records.len())) };
    let expected: Vec<(String, Option<Vec<u8>>)> = headers.into_iter().map(|(k, v)| (k, Some(v))).collect();
    if record.offset != 0 || record.key != key || record.value.as_deref() != Some(value.as_slice()) || record.headers != expected {
        return Err("roundtrip: the record read back is not the record written".to_owned());
    }
    if back.next != Some(1) {
        return Err(format!("roundtrip: the next offset is {:?}, not 1", back.next));
    }
    let cut = decode_batches(&batch[..batch.len() - 1], 0).map_err(|e| format!("roundtrip: a cut batch is refused ({e})"))?;
    if !cut.records.is_empty() || cut.next.is_some() {
        return Err("roundtrip: a cut batch gives records".to_owned());
    }
    Ok(format!("record with {} headers", expected.len().min(3)))
}

struct Parts<'a> {
    data: &'a [u8],
    at: usize,
}

impl<'a> Parts<'a> {
    fn byte(&mut self) -> Option<u8> {
        let b = *self.data.get(self.at)?;
        self.at += 1;
        Some(b)
    }

    fn take(&mut self, n: u8) -> &'a [u8] {
        let end = (self.at + usize::from(n)).min(self.data.len());
        let out = &self.data[self.at..end];
        self.at = end;
        out
    }
}

fn label<T, E>(name: &str, outcome: &Result<T, E>) -> String {
    format!("{name} {}", if outcome.is_ok() { "read" } else { "refused" })
}

fn response(api: usize, body: &[u8]) -> Result<String, String> {
    Ok(match api {
        0 => label("api_versions", &protocol::api_versions(body)),
        1 => label("metadata", &protocol::metadata(body)),
        2 => label("create_topic", &protocol::create_topic(body)),
        3 => label("init_producer", &protocol::init_producer(body)),
        4 => label("produce", &protocol::produce(body)),
        5 => {
            let fetched = protocol::fetch(body);
            if let Ok(f) = &fetched
                && let Ok(found) = decode_batches(f.records, FROM)
            {
                check_batches(&found, f.records.len())?;
            }
            label("fetch", &fetched)
        }
        6 => label("list_offsets", &protocol::list_offsets(body)),
        7 => label("find_coordinator", &protocol::find_coordinator(body)),
        8 => {
            let topics = protocol::subscription_topics(body);
            if let Ok(t) = &topics {
                let again = protocol::subscription(t).ok().and_then(|w| protocol::subscription_topics(&w).ok());
                if again.as_ref() != Some(t) {
                    return Err("stable: a subscription is read differently after writing it".to_owned());
                }
            }
            label("subscription", &topics)
        }
        9 => {
            let partitions = protocol::assignment_partitions(body);
            if let Ok(p) = &partitions {
                let again = protocol::assignment(p).ok().and_then(|w| protocol::assignment_partitions(&w).ok());
                if again.as_ref() != Some(p) {
                    return Err("stable: an assignment is read differently after writing it".to_owned());
                }
            }
            label("assignment", &partitions)
        }
        10 => label("join", &protocol::join(body)),
        11 => label("sync", &protocol::sync(body)),
        12 => label("error_only", &protocol::error_only(body)),
        13 => label("commit", &protocol::commit(body)),
        _ => label("offset_fetch", &protocol::offset_fetch(body)),
    })
}

/// The magic byte, attribute values, small varints, `-1` lengths and the error codes the client acts on.
pub const DICTIONARY: &[&[u8]] = &[
    b"\x02",
    b"\x00\x00",
    b"\x00\x01",
    b"\x00\x20",
    b"\x00\x10",
    b"\xFF\xFF",
    b"\xFF\xFF\xFF\xFF",
    b"\x00\x00\x00\x01",
    b"\x01",
    b"\x03",
    b"\x7F",
    b"\x80\x01",
    b"\x00\x0E",
    b"\x00\x19",
    b"\x00\x4F",
    b"\x00\x00\x00\x00\x00\x00\x00\x00",
];

fn batch(key: &[u8], value: &[u8], headers: &[(&str, &[u8])], base: i64) -> Vec<u8> {
    let mut b =
        encode_batch(Some(key), value, headers, 1_766_300_000_000, ProducerIdentity { id: 3, epoch: 0, sequence: 0 }).unwrap_or_default();
    if b.len() >= 8 {
        b[..8].copy_from_slice(&base.to_be_bytes());
    }
    b
}

fn string(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&u16::try_from(s.len()).unwrap_or(0).to_be_bytes());
    out.extend_from_slice(s.as_bytes());
}

/// Batches as fetched (two, the second cut short), a record to write, and the responses of a fetch, a subscription and an assignment.
pub fn seeds() -> Vec<Vec<u8>> {
    let first = batch(b"o-1", br#"{"id":"e-1"}"#, &[("x-pso-signature", b"v1=abc")], 3);
    let second = batch(b"o-2", b"{}", &[], 4);
    let records = [first.clone(), second[..second.len() - 5].to_vec()].concat();
    let mut fetch = vec![0, 0, 0, 0, 0, 0, 0, 1];
    string(&mut fetch, "orders");
    fetch.extend_from_slice(&[0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    fetch.extend_from_slice(&5i64.to_be_bytes());
    fetch.extend_from_slice(&5i64.to_be_bytes());
    fetch.extend_from_slice(&(-1i32).to_be_bytes());
    fetch.extend_from_slice(&i32::try_from(first.len()).unwrap_or(0).to_be_bytes());
    fetch.extend_from_slice(&first);
    let subscription = protocol::subscription(&["orders".to_owned(), "orders.billing.retry-5000ms".to_owned()]).unwrap_or_default();
    let assignment = protocol::assignment(&[("orders".to_owned(), vec![0, 2]), ("refunds".to_owned(), vec![1])]).unwrap_or_default();
    vec![
        [&[0u8][..], &records].concat(),
        [&[1u8][..], &records].concat(),
        [&[2u8][..], b"\x03o-1\x02{}\x0fx-pso-signature\x06v1=abc"].concat(),
        [&[2u8][..], b"\xFF\x00"].concat(),
        [&[4u8 * 5 + 3][..], &fetch].concat(),
        [&[4u8 * 8 + 3][..], &subscription].concat(),
        [&[4u8 * 9 + 3][..], &assignment].concat(),
    ]
}
