//! The Kafka wire format without I/O: the primitive types, varints, record batches (magic 2) with their CRC-32C, and the
//! partitioner hash every Java-compatible client uses (murmur2). Every read is bounded by the bytes received.

use crate::KafkaError;

fn protocol(message: impl Into<String>) -> KafkaError {
    KafkaError::Protocol(message.into())
}

// ------------------------------------------------------------------------------------------------------------------------- writer

/// Writes the primitive types, big-endian.
#[derive(Default, Debug)]
pub(crate) struct Writer {
    pub(crate) out: Vec<u8>,
}

impl Writer {
    pub(crate) fn i8(&mut self, v: i8) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    pub(crate) fn i16(&mut self, v: i16) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    pub(crate) fn i32(&mut self, v: i32) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    pub(crate) fn i64(&mut self, v: i64) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    pub(crate) fn bool(&mut self, v: bool) -> &mut Writer {
        self.out.push(u8::from(v));
        self
    }

    /// A string: `i16` length, then UTF-8.
    pub(crate) fn string(&mut self, v: &str) -> Result<&mut Writer, KafkaError> {
        let n = i16::try_from(v.len()).map_err(|_| protocol("a string is longer than 32767 bytes"))?;
        self.i16(n);
        self.out.extend_from_slice(v.as_bytes());
        Ok(self)
    }

    /// Bytes: `i32` length, then the bytes.
    pub(crate) fn bytes(&mut self, v: &[u8]) -> Result<&mut Writer, KafkaError> {
        let n = i32::try_from(v.len()).map_err(|_| protocol("a byte field is longer than 2 GiB"))?;
        self.i32(n);
        self.out.extend_from_slice(v);
        Ok(self)
    }

    /// An array length.
    pub(crate) fn len(&mut self, n: usize) -> Result<&mut Writer, KafkaError> {
        let n = i32::try_from(n).map_err(|_| protocol("an array is too long"))?;
        Ok(self.i32(n))
    }

    pub(crate) fn varint(&mut self, v: i64) -> &mut Writer {
        // zigzag, then 7 bits at a time
        let mut z = u64::from_ne_bytes(((v << 1) ^ (v >> 63)).to_ne_bytes());
        loop {
            let byte = u8::try_from(z & 0x7f).unwrap_or(0);
            z >>= 7;
            if z == 0 {
                self.out.push(byte);
                return self;
            }
            self.out.push(byte | 0x80);
        }
    }

    /// Bytes with a varint length (`-1` for none), as in a record.
    fn var_bytes(&mut self, v: Option<&[u8]>) -> &mut Writer {
        match v {
            Some(b) => {
                self.varint(i64::try_from(b.len()).unwrap_or(i64::MAX));
                self.out.extend_from_slice(b);
            }
            None => {
                self.varint(-1);
            }
        }
        self
    }
}

// ------------------------------------------------------------------------------------------------------------------------- reader

/// Reads the primitive types; every read stays inside the bytes received.
#[derive(Debug)]
pub(crate) struct Reader<'a> {
    buf: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Reader<'a> {
        Reader { buf, at: 0 }
    }

    pub(crate) fn remaining(&self) -> usize {
        self.buf.len() - self.at
    }

    pub(crate) fn take(&mut self, n: usize) -> Result<&'a [u8], KafkaError> {
        let end = self.at.checked_add(n).ok_or_else(|| protocol("a length overflows"))?;
        let bytes = self.buf.get(self.at..end).ok_or_else(|| protocol("a field is longer than the response"))?;
        self.at = end;
        Ok(bytes)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], KafkaError> {
        let mut out = [0u8; N];
        out.copy_from_slice(self.take(N)?);
        Ok(out)
    }

    pub(crate) fn i8(&mut self) -> Result<i8, KafkaError> {
        Ok(i8::from_be_bytes(self.array()?))
    }

    pub(crate) fn i16(&mut self) -> Result<i16, KafkaError> {
        Ok(i16::from_be_bytes(self.array()?))
    }

    pub(crate) fn i32(&mut self) -> Result<i32, KafkaError> {
        Ok(i32::from_be_bytes(self.array()?))
    }

    pub(crate) fn i64(&mut self) -> Result<i64, KafkaError> {
        Ok(i64::from_be_bytes(self.array()?))
    }

    pub(crate) fn u32(&mut self) -> Result<u32, KafkaError> {
        Ok(u32::from_be_bytes(self.array()?))
    }

    pub(crate) fn bool(&mut self) -> Result<bool, KafkaError> {
        Ok(self.i8()? != 0)
    }

    pub(crate) fn string(&mut self) -> Result<String, KafkaError> {
        self.nullable_string()?.ok_or_else(|| protocol("a string is null"))
    }

    pub(crate) fn nullable_string(&mut self) -> Result<Option<String>, KafkaError> {
        let n = self.i16()?;
        if n < 0 {
            return Ok(None);
        }
        let bytes = self.take(usize::try_from(n).unwrap_or(0))?;
        String::from_utf8(bytes.to_vec()).map(Some).map_err(|_| protocol("a string is not UTF-8"))
    }

    pub(crate) fn nullable_bytes(&mut self) -> Result<Option<&'a [u8]>, KafkaError> {
        let n = self.i32()?;
        if n < 0 {
            return Ok(None);
        }
        self.take(usize::try_from(n).map_err(|_| protocol("a length overflows"))?).map(Some)
    }

    pub(crate) fn bytes(&mut self) -> Result<&'a [u8], KafkaError> {
        self.nullable_bytes()?.ok_or_else(|| protocol("a byte field is null"))
    }

    /// An array length; `None` for a null array. A length that cannot fit in what is left is refused before anything is allocated.
    pub(crate) fn len(&mut self, min_item: usize) -> Result<Option<usize>, KafkaError> {
        let n = self.i32()?;
        if n < 0 {
            return Ok(None);
        }
        let n = usize::try_from(n).map_err(|_| protocol("a length overflows"))?;
        if n.saturating_mul(min_item.max(1)) > self.remaining() {
            return Err(protocol("an array is longer than the response"));
        }
        Ok(Some(n))
    }

    pub(crate) fn varint(&mut self) -> Result<i64, KafkaError> {
        let mut z: u64 = 0;
        for shift in (0..70).step_by(7) {
            let b = self.array::<1>()?[0];
            if shift == 63 && b > 1 {
                return Err(protocol("a varint is longer than 64 bits"));
            }
            z |= u64::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                let half = i64::from_ne_bytes((z >> 1).to_ne_bytes());
                return Ok(half ^ -i64::from_ne_bytes((z & 1).to_ne_bytes()));
            }
        }
        Err(protocol("a varint is longer than 64 bits"))
    }

    fn var_bytes(&mut self) -> Result<Option<&'a [u8]>, KafkaError> {
        let n = self.varint()?;
        if n < 0 {
            return Ok(None);
        }
        self.take(usize::try_from(n).map_err(|_| protocol("a length overflows"))?).map(Some)
    }

    pub(crate) fn end(&self) -> Result<(), KafkaError> {
        if self.at == self.buf.len() { Ok(()) } else { Err(protocol("bytes left after the last field")) }
    }
}

// ------------------------------------------------------------------------------------------------------------------------- hashes

const fn crc32c_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i: u32 = 0;
    while i < 256 {
        let mut c = i;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 == 1 { 0x82F6_3B78 ^ (c >> 1) } else { c >> 1 };
            k += 1;
        }
        table[i as usize] = c;
        i += 1;
    }
    table
}

const CRC32C: [u32; 256] = crc32c_table();

/// CRC-32C (Castagnoli), the checksum of a record batch. Not a security function: it detects corruption only.
pub fn crc32c(data: &[u8]) -> u32 {
    let mut c = !0u32;
    for b in data {
        c = CRC32C[((c ^ u32::from(*b)) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

/// The partition of a key: murmur2 as the Java client computes it, so every Java-compatible producer (Java, Spring, Node, Python)
/// sends one key to the same partition.
pub fn partition_of(key: &[u8], partitions: usize) -> usize {
    (murmur2(key) & 0x7fff_ffff) as usize % partitions.max(1)
}

/// The 32-bit murmur2 hash of the Java client (`Utils.murmur2`).
pub fn murmur2(key: &[u8]) -> u32 {
    const M: u32 = 0x5bd1_e995;
    let mut h: u32 = 0x9747_b28c ^ u32::try_from(key.len()).unwrap_or(u32::MAX);
    let (chunks, tail) = key.as_chunks::<4>();
    for c in chunks {
        let mut k = u32::from_le_bytes(*c);
        k = k.wrapping_mul(M);
        k ^= k >> 24;
        k = k.wrapping_mul(M);
        h = h.wrapping_mul(M) ^ k;
    }
    if tail.len() >= 3 {
        h ^= u32::from(tail[2]) << 16;
    }
    if tail.len() >= 2 {
        h ^= u32::from(tail[1]) << 8;
    }
    if let Some(first) = tail.first() {
        h ^= u32::from(*first);
        h = h.wrapping_mul(M);
    }
    h ^= h >> 13;
    h = h.wrapping_mul(M);
    h ^= h >> 15;
    h
}

// ------------------------------------------------------------------------------------------------------------------------- records

/// One record: its offset, key, value and headers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    /// Its offset in the partition.
    pub offset: i64,
    /// Its key.
    pub key: Option<Vec<u8>>,
    /// Its value.
    pub value: Option<Vec<u8>>,
    /// Its headers, in order (a name may repeat).
    pub headers: Vec<(String, Option<Vec<u8>>)>,
}

/// What a fetched set of batches holds: the records from `from` on, and where the next fetch starts.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Batches {
    /// The records at or after the offset asked for, in order (control records and aborted ones are left out).
    pub records: Vec<Record>,
    /// The offset after the last complete batch (the next fetch starts there), when one was complete.
    pub next: Option<i64>,
}

/// The idempotent producer's identity in a batch.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProducerIdentity {
    /// The producer id (`-1`: not idempotent).
    pub id: i64,
    /// Its epoch.
    pub epoch: i16,
    /// The sequence of the first record of the batch.
    pub sequence: i32,
}

const BATCH_HEADER: usize = 61;

/// One record batch (magic 2, no compression) holding one record.
///
/// # Errors
/// [`KafkaError::Protocol`] for a field too long for the format.
pub fn encode_batch(
    key: Option<&[u8]>,
    value: &[u8],
    headers: &[(&str, &[u8])],
    timestamp_ms: i64,
    producer: ProducerIdentity,
) -> Result<Vec<u8>, KafkaError> {
    let mut record = Writer::default();
    record.i8(0).varint(0).varint(0); // attributes, timestamp delta, offset delta
    record.var_bytes(key).var_bytes(Some(value));
    record.varint(i64::try_from(headers.len()).unwrap_or(i64::MAX));
    for (name, value) in headers {
        record.var_bytes(Some(name.as_bytes())).var_bytes(Some(value));
    }
    let mut body = Writer::default(); // from attributes on: what the CRC covers
    body.i16(0).i32(0).i64(timestamp_ms).i64(timestamp_ms).i64(producer.id).i16(producer.epoch).i32(producer.sequence).i32(1);
    body.varint(i64::try_from(record.out.len()).unwrap_or(i64::MAX));
    body.out.extend_from_slice(&record.out);
    let crc = crc32c(&body.out);
    let length = i32::try_from(body.out.len() + 9).map_err(|_| protocol("a record batch is too long"))?; // epoch, magic, crc
    let mut out = Writer::default();
    out.i64(0).i32(length).i32(-1).i8(2);
    out.out.extend_from_slice(&crc.to_be_bytes());
    out.out.extend_from_slice(&body.out);
    Ok(out.out)
}

/// The records of a fetch response, from offset `from` on. A batch cut at the end of the response (the broker stops at its size limit)
/// is left for the next fetch.
///
/// # Errors
/// [`KafkaError::Protocol`] for a batch that is not magic 2, whose checksum is wrong, or that is compressed (PSO producers never
/// compress; a compressed batch from another producer cannot be read by this client).
pub fn decode_batches(data: &[u8], from: i64) -> Result<Batches, KafkaError> {
    let mut out = Batches::default();
    let mut r = Reader::new(data);
    while r.remaining() >= 12 {
        let base = r.i64()?;
        let length = usize::try_from(r.i32()?).map_err(|_| protocol("a record batch has a negative length"))?;
        if length > r.remaining() {
            break; // cut short: fetched again from `next`
        }
        let batch = r.take(length)?;
        decode_batch(base, batch, from, &mut out)?;
    }
    Ok(out)
}

fn decode_batch(base: i64, batch: &[u8], from: i64, out: &mut Batches) -> Result<(), KafkaError> {
    if batch.len() + 12 < BATCH_HEADER {
        return Err(protocol("a record batch is shorter than its header"));
    }
    let mut r = Reader::new(batch);
    r.i32()?; // partition leader epoch
    let magic = r.i8()?;
    if magic != 2 {
        return Err(protocol(format!("record batch magic {magic} is not supported (only 2)")));
    }
    let crc = r.u32()?;
    let covered = &batch[9..];
    if crc32c(covered) != crc {
        return Err(protocol("a record batch checksum does not match"));
    }
    let attributes = r.i16()?;
    let last_delta = r.i32()?;
    r.i64()?; // base timestamp
    r.i64()?; // max timestamp
    r.i64()?; // producer id
    r.i16()?; // producer epoch
    r.i32()?; // base sequence
    let count = r.i32()?;
    if last_delta < 0 {
        return Err(protocol("a record batch has a negative last offset delta"));
    }
    let next = base.saturating_add(i64::from(last_delta)).saturating_add(1);
    out.next = Some(out.next.map_or(next, |n| n.max(next)));
    if attributes & 0x7 != 0 {
        return Err(protocol("a compressed record batch cannot be read (PSO producers never compress)"));
    }
    if attributes & 0x20 != 0 {
        return Ok(()); // a control batch (transaction markers)
    }
    let count = usize::try_from(count).map_err(|_| protocol("a record batch has a negative record count"))?;
    if count > r.remaining() {
        return Err(protocol("a record batch counts more records than it holds"));
    }
    let mut previous = -1;
    for _ in 0..count {
        let length = usize::try_from(r.varint()?).map_err(|_| protocol("a record has a negative length"))?;
        let mut rec = Reader::new(r.take(length)?);
        rec.i8()?; // attributes
        rec.varint()?; // timestamp delta
        // the offsets of a batch rise and end at its last offset: otherwise the next fetch could come back before a record
        let delta = rec.varint()?;
        if delta <= previous || delta > i64::from(last_delta) {
            return Err(protocol("the offsets of a record batch are not in order within it"));
        }
        previous = delta;
        let offset = base.saturating_add(delta);
        let key = rec.var_bytes()?.map(<[u8]>::to_vec);
        let value = rec.var_bytes()?.map(<[u8]>::to_vec);
        let n = usize::try_from(rec.varint()?).map_err(|_| protocol("a record has a negative header count"))?;
        if n > rec.remaining() {
            return Err(protocol("a record counts more headers than it holds"));
        }
        let mut headers = Vec::with_capacity(n);
        for _ in 0..n {
            let name = rec.var_bytes()?.ok_or_else(|| protocol("a header has no name"))?;
            let name = String::from_utf8(name.to_vec()).map_err(|_| protocol("a header name is not UTF-8"))?;
            headers.push((name, rec.var_bytes()?.map(<[u8]>::to_vec)));
        }
        rec.end()?;
        if offset >= from {
            out.records.push(Record { offset, key, value, headers });
        }
    }
    r.end()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varints_roundtrip_with_zigzag() -> Result<(), KafkaError> {
        for v in [0i64, 1, -1, 63, -64, 64, 300, -300, i64::from(i32::MAX), i64::MIN, i64::MAX] {
            let mut w = Writer::default();
            w.varint(v);
            let mut r = Reader::new(&w.out);
            assert_eq!(r.varint()?, v);
            r.end()?;
        }
        let mut w = Writer::default();
        w.varint(-1);
        assert_eq!(w.out, [1]);
        w.out.clear();
        w.varint(150);
        assert_eq!(w.out, [0xac, 0x02]);
        Ok(())
    }

    #[test]
    fn checksums_and_partitions_match_the_reference_clients() {
        assert_eq!(crc32c(b"123456789"), 0xE306_9283);
        // the vectors of the Java client (UtilsTest.testMurmur2)
        for (key, hash) in [
            (&b"21"[..], -973_932_308i32),
            (b"foobar", -790_332_482),
            (b"a-little-bit-long-string", -985_981_536),
            (b"a-little-bit-longer-string", -1_486_304_829),
            (b"lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8", -58_897_971),
            (b"abc", 479_470_107),
        ] {
            assert_eq!(i32::from_ne_bytes(murmur2(key).to_ne_bytes()), hash, "{key:?}");
        }
        assert_eq!(partition_of(b"", 1), 0);
        let spread: std::collections::BTreeSet<usize> = (0..100).map(|i| partition_of(format!("key-{i}").as_bytes(), 4)).collect();
        assert_eq!(spread.len(), 4);
        assert_eq!(partition_of(b"o-1", 6), partition_of(b"o-1", 6));
    }

    #[test]
    fn a_batch_reads_back_and_a_cut_batch_waits() -> Result<(), KafkaError> {
        let producer = ProducerIdentity { id: 7, epoch: 0, sequence: 3 };
        let batch = encode_batch(Some(b"k"), b"{\"a\":1}", &[("x-pso-signature", b"v1=abc")], 1_766_000_000_000, producer)?;
        let read = decode_batches(&batch, 0)?;
        assert_eq!(read.next, Some(1));
        assert_eq!(read.records.len(), 1);
        assert_eq!(read.records[0].key.as_deref(), Some(&b"k"[..]));
        assert_eq!(read.records[0].value.as_deref(), Some(&b"{\"a\":1}"[..]));
        assert_eq!(read.records[0].headers, vec![("x-pso-signature".to_owned(), Some(b"v1=abc".to_vec()))]);
        let cut = decode_batches(&batch[..batch.len() - 1], 0)?;
        assert_eq!(cut, Batches::default());
        assert_eq!(decode_batches(&batch, 1)?.records.len(), 0, "records before the fetch offset are left out");
        let mut broken = batch.clone();
        let last = broken.len() - 1;
        broken[last] ^= 1;
        assert!(decode_batches(&broken, 0).is_err());
        Ok(())
    }
}
