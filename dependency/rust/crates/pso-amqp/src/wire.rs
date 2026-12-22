//! AMQP 0-9-1 on the wire, without I/O: frames, field tables, the methods PSO uses, and content headers.
//!
//! Every read is bounded: a frame is never larger than the negotiated maximum, a table never nests deeper than [`Limits::max_depth`],
//! and every length is checked against the bytes that are really there before anything is allocated.

use crate::AmqpError;

/// What a client sends first: `AMQP` and protocol 0-9-1.
pub const PROTOCOL_HEADER: &[u8; 8] = b"AMQP\x00\x00\x09\x01";
/// A method frame.
pub const FRAME_METHOD: u8 = 1;
/// A content header frame.
pub const FRAME_HEADER: u8 = 2;
/// A content body frame.
pub const FRAME_BODY: u8 = 3;
/// A heartbeat frame.
pub const FRAME_HEARTBEAT: u8 = 8;
/// The octet that ends every frame.
pub const FRAME_END: u8 = 0xCE;
/// The bytes of a frame around its payload (type, channel, size, end).
pub const FRAME_OVERHEAD: usize = 8;
/// The class of `basic` (the only class with content).
pub const CLASS_BASIC: u16 = 60;

/// What may be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// The largest frame, overhead included.
    pub max_frame: usize,
    /// The deepest nesting of tables and arrays.
    pub max_depth: usize,
    /// The largest message body.
    pub max_body: u64,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits { max_frame: 131_072, max_depth: 16, max_body: 16 * 1024 * 1024 }
    }
}

fn protocol(message: impl Into<String>) -> AmqpError {
    AmqpError::Protocol(message.into())
}

// ------------------------------------------------------------------------------------------------------------------------- frames

/// One frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    /// [`FRAME_METHOD`], [`FRAME_HEADER`], [`FRAME_BODY`] or [`FRAME_HEARTBEAT`].
    pub kind: u8,
    /// The channel (0: the connection).
    pub channel: u16,
    /// The payload.
    pub payload: Vec<u8>,
}

/// Reads one frame from the start of `buf`: `Ok(None)` while it is incomplete, else the frame and the bytes it used.
///
/// # Errors
/// [`AmqpError::Protocol`] for an unknown frame type, a frame larger than `max_frame`, or a missing frame end.
pub fn decode_frame(buf: &[u8], max_frame: usize) -> Result<Option<(Frame, usize)>, AmqpError> {
    let Some(head) = buf.get(..7) else { return Ok(None) };
    let kind = head[0];
    if !matches!(kind, FRAME_METHOD | FRAME_HEADER | FRAME_BODY | FRAME_HEARTBEAT) {
        return Err(protocol(format!("unknown frame type {kind}")));
    }
    let channel = u16::from_be_bytes([head[1], head[2]]);
    let size = usize::try_from(u32::from_be_bytes([head[3], head[4], head[5], head[6]])).map_err(|_| protocol("frame size"))?;
    if size.saturating_add(FRAME_OVERHEAD) > max_frame {
        return Err(protocol(format!("a frame of {size} bytes is larger than the negotiated maximum")));
    }
    let Some(end) = buf.get(7 + size) else { return Ok(None) };
    if *end != FRAME_END {
        return Err(protocol("a frame does not end with 0xCE"));
    }
    Ok(Some((Frame { kind, channel, payload: buf[7..7 + size].to_vec() }, size + FRAME_OVERHEAD)))
}

/// Writes one frame.
///
/// # Errors
/// [`AmqpError::Protocol`] when the payload does not fit a frame size.
pub fn encode_frame(kind: u8, channel: u16, payload: &[u8]) -> Result<Vec<u8>, AmqpError> {
    let size = u32::try_from(payload.len()).map_err(|_| protocol("a frame payload larger than 4 GiB"))?;
    let mut out = Vec::with_capacity(payload.len() + FRAME_OVERHEAD);
    out.push(kind);
    out.extend_from_slice(&channel.to_be_bytes());
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(payload);
    out.push(FRAME_END);
    Ok(out)
}

// ------------------------------------------------------------------------------------------------------------------------- reader

struct Reader<'a> {
    buf: &'a [u8],
    at: usize,
    limits: &'a Limits,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8], limits: &'a Limits) -> Reader<'a> {
        Reader { buf, at: 0, limits }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], AmqpError> {
        let end = self.at.checked_add(n).ok_or_else(|| protocol("a length overflows"))?;
        let bytes = self.buf.get(self.at..end).ok_or_else(|| protocol("a field is longer than the frame"))?;
        self.at = end;
        Ok(bytes)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], AmqpError> {
        let mut out = [0u8; N];
        out.copy_from_slice(self.take(N)?);
        Ok(out)
    }

    fn u8(&mut self) -> Result<u8, AmqpError> {
        Ok(self.array::<1>()?[0])
    }

    fn u16(&mut self) -> Result<u16, AmqpError> {
        Ok(u16::from_be_bytes(self.array()?))
    }

    fn u32(&mut self) -> Result<u32, AmqpError> {
        Ok(u32::from_be_bytes(self.array()?))
    }

    fn u64(&mut self) -> Result<u64, AmqpError> {
        Ok(u64::from_be_bytes(self.array()?))
    }

    fn len32(&mut self) -> Result<usize, AmqpError> {
        usize::try_from(self.u32()?).map_err(|_| protocol("a length overflows"))
    }

    fn short_bytes(&mut self) -> Result<&'a [u8], AmqpError> {
        let n = usize::from(self.u8()?);
        self.take(n)
    }

    fn short_str(&mut self) -> Result<String, AmqpError> {
        String::from_utf8(self.short_bytes()?.to_vec()).map_err(|_| protocol("a short string is not UTF-8"))
    }

    fn long_bytes(&mut self) -> Result<Vec<u8>, AmqpError> {
        let n = self.len32()?;
        Ok(self.take(n)?.to_vec())
    }

    fn bits(&mut self) -> Result<[bool; 8], AmqpError> {
        let b = self.u8()?;
        Ok(std::array::from_fn(|i| b & (1 << i) != 0))
    }

    fn table(&mut self, depth: usize) -> Result<Table, AmqpError> {
        if depth > self.limits.max_depth {
            return Err(protocol("a field table nests too deep"));
        }
        let n = self.len32()?;
        let mut inner = Reader::new(self.take(n)?, self.limits);
        let mut out = Vec::new();
        while inner.at < inner.buf.len() {
            let name = inner.short_str()?;
            let value = inner.value(depth)?;
            out.push((name, value));
        }
        Ok(out)
    }

    fn value(&mut self, depth: usize) -> Result<FieldValue, AmqpError> {
        Ok(match self.u8()? {
            b't' => FieldValue::Bool(self.u8()? != 0),
            b'b' => FieldValue::I8(i8::from_be_bytes(self.array()?)),
            b'B' => FieldValue::U8(self.u8()?),
            b's' => FieldValue::I16(i16::from_be_bytes(self.array()?)),
            b'u' => FieldValue::U16(self.u16()?),
            b'I' => FieldValue::I32(i32::from_be_bytes(self.array()?)),
            b'i' => FieldValue::U32(self.u32()?),
            b'l' => FieldValue::I64(i64::from_be_bytes(self.array()?)),
            b'f' => FieldValue::F32(f32::from_be_bytes(self.array()?)),
            b'd' => FieldValue::F64(f64::from_be_bytes(self.array()?)),
            b'D' => FieldValue::Decimal(self.u8()?, self.u32()?),
            b'S' => FieldValue::LongStr(self.long_bytes()?),
            b'x' => FieldValue::Bytes(self.long_bytes()?),
            b'T' => FieldValue::Timestamp(self.u64()?),
            b'V' => FieldValue::Void,
            b'F' => FieldValue::Table(self.table(depth + 1)?),
            b'A' => {
                if depth + 1 > self.limits.max_depth {
                    return Err(protocol("a field array nests too deep"));
                }
                let n = self.len32()?;
                let mut inner = Reader::new(self.take(n)?, self.limits);
                let mut items = Vec::new();
                while inner.at < inner.buf.len() {
                    items.push(inner.value(depth + 1)?);
                }
                FieldValue::Array(items)
            }
            other => return Err(protocol(format!("unknown field type {:?}", char::from(other)))),
        })
    }

    fn end(&self) -> Result<(), AmqpError> {
        if self.at == self.buf.len() { Ok(()) } else { Err(protocol("bytes left after the last field")) }
    }
}

// ------------------------------------------------------------------------------------------------------------------------- writer

#[derive(Default)]
struct Writer {
    out: Vec<u8>,
}

impl Writer {
    fn u8(&mut self, v: u8) -> &mut Writer {
        self.out.push(v);
        self
    }

    fn u16(&mut self, v: u16) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    fn u32(&mut self, v: u32) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    fn u64(&mut self, v: u64) -> &mut Writer {
        self.out.extend_from_slice(&v.to_be_bytes());
        self
    }

    fn short_str(&mut self, v: &str) -> Result<&mut Writer, AmqpError> {
        let n = u8::try_from(v.len()).map_err(|_| protocol("a short string is longer than 255 bytes"))?;
        self.out.push(n);
        self.out.extend_from_slice(v.as_bytes());
        Ok(self)
    }

    fn long_bytes(&mut self, v: &[u8]) -> Result<&mut Writer, AmqpError> {
        let n = u32::try_from(v.len()).map_err(|_| protocol("a long string is longer than 4 GiB"))?;
        self.u32(n);
        self.out.extend_from_slice(v);
        Ok(self)
    }

    fn bits(&mut self, bits: &[bool]) -> &mut Writer {
        let mut b = 0u8;
        for (i, on) in bits.iter().enumerate().take(8) {
            if *on {
                b |= 1 << i;
            }
        }
        self.u8(b)
    }

    fn table(&mut self, table: &Table) -> Result<&mut Writer, AmqpError> {
        let mut inner = Writer::default();
        for (name, value) in table {
            inner.short_str(name)?;
            inner.value(value)?;
        }
        self.long_bytes(&inner.out)
    }

    fn value(&mut self, value: &FieldValue) -> Result<&mut Writer, AmqpError> {
        match value {
            FieldValue::Bool(v) => {
                self.u8(b't').u8(u8::from(*v));
            }
            FieldValue::I8(v) => {
                self.u8(b'b').out.extend_from_slice(&v.to_be_bytes());
            }
            FieldValue::U8(v) => {
                self.u8(b'B').u8(*v);
            }
            FieldValue::I16(v) => self.u8(b's').out.extend_from_slice(&v.to_be_bytes()),
            FieldValue::U16(v) => {
                self.u8(b'u').u16(*v);
            }
            FieldValue::I32(v) => self.u8(b'I').out.extend_from_slice(&v.to_be_bytes()),
            FieldValue::U32(v) => {
                self.u8(b'i').u32(*v);
            }
            FieldValue::I64(v) => self.u8(b'l').out.extend_from_slice(&v.to_be_bytes()),
            FieldValue::F32(v) => self.u8(b'f').out.extend_from_slice(&v.to_be_bytes()),
            FieldValue::F64(v) => self.u8(b'd').out.extend_from_slice(&v.to_be_bytes()),
            FieldValue::Decimal(scale, v) => {
                self.u8(b'D').u8(*scale).u32(*v);
            }
            FieldValue::LongStr(v) => {
                self.u8(b'S').long_bytes(v)?;
            }
            FieldValue::Bytes(v) => {
                self.u8(b'x').long_bytes(v)?;
            }
            FieldValue::Timestamp(v) => {
                self.u8(b'T').u64(*v);
            }
            FieldValue::Void => {
                self.u8(b'V');
            }
            FieldValue::Table(t) => {
                self.u8(b'F').table(t)?;
            }
            FieldValue::Array(items) => {
                let mut inner = Writer::default();
                for item in items {
                    inner.value(item)?;
                }
                self.u8(b'A').long_bytes(&inner.out)?;
            }
        }
        Ok(self)
    }
}

// ------------------------------------------------------------------------------------------------------------------------- tables

/// A field table: its entries in order (a name may repeat on the wire; the first one wins for [`get`]).
pub type Table = Vec<(String, FieldValue)>;

/// One value of a field table, with the types `RabbitMQ` writes.
#[derive(Clone, Debug, PartialEq)]
pub enum FieldValue {
    /// `t`.
    Bool(bool),
    /// `b`.
    I8(i8),
    /// `B`.
    U8(u8),
    /// `s` (`RabbitMQ`'s signed 16-bit integer).
    I16(i16),
    /// `u`.
    U16(u16),
    /// `I`.
    I32(i32),
    /// `i`.
    U32(u32),
    /// `l`.
    I64(i64),
    /// `f`.
    F32(f32),
    /// `d`.
    F64(f64),
    /// `D`: scale and value.
    Decimal(u8, u32),
    /// `S`: a long string (bytes; usually UTF-8).
    LongStr(Vec<u8>),
    /// `x`: a byte array.
    Bytes(Vec<u8>),
    /// `T`: seconds since the epoch.
    Timestamp(u64),
    /// `V`: no value.
    Void,
    /// `F`: a nested table.
    Table(Table),
    /// `A`: an array.
    Array(Vec<FieldValue>),
}

/// The value of `name` in `table` (the first one).
pub fn get<'a>(table: &'a Table, name: &str) -> Option<&'a FieldValue> {
    table.iter().find(|(k, _)| k == name).map(|(_, v)| v)
}

/// A long string value.
pub fn text(value: &str) -> FieldValue {
    FieldValue::LongStr(value.as_bytes().to_vec())
}

// ------------------------------------------------------------------------------------------------------------------------- methods

/// The methods PSO sends and receives.
#[derive(Clone, Debug, PartialEq)]
pub enum Method {
    /// `connection.start` (server).
    ConnectionStart {
        /// The server's major version (0).
        version_major: u8,
        /// The server's minor version (9).
        version_minor: u8,
        /// The server's properties and capabilities.
        properties: Table,
        /// The SASL mechanisms, space-separated.
        mechanisms: Vec<u8>,
        /// The locales, space-separated.
        locales: Vec<u8>,
    },
    /// `connection.start-ok`.
    ConnectionStartOk {
        /// The client's properties and capabilities.
        properties: Table,
        /// The SASL mechanism (`PLAIN`).
        mechanism: String,
        /// The SASL response (`\0user\0password` for `PLAIN`).
        response: Vec<u8>,
        /// The locale (`en_US`).
        locale: String,
    },
    /// `connection.secure` (server): a challenge PSO does not answer (it uses `PLAIN`).
    ConnectionSecure {
        /// The challenge.
        challenge: Vec<u8>,
    },
    /// `connection.tune` (server).
    ConnectionTune {
        /// The most channels (0: no limit).
        channel_max: u16,
        /// The largest frame (0: no limit).
        frame_max: u32,
        /// The heartbeat interval in seconds (0: none).
        heartbeat: u16,
    },
    /// `connection.tune-ok`.
    ConnectionTuneOk {
        /// The channels the client uses at most.
        channel_max: u16,
        /// The largest frame the client accepts.
        frame_max: u32,
        /// The heartbeat interval agreed.
        heartbeat: u16,
    },
    /// `connection.open`.
    ConnectionOpen {
        /// The virtual host.
        vhost: String,
    },
    /// `connection.open-ok` (server).
    ConnectionOpenOk,
    /// `connection.close` (either side).
    ConnectionClose {
        /// The reply code (200: normal; 403: access refused; 320: forced).
        code: u16,
        /// The reply text.
        text: String,
        /// The class of the method that failed (0: none).
        class_id: u16,
        /// The method that failed (0: none).
        method_id: u16,
    },
    /// `connection.close-ok`.
    ConnectionCloseOk,
    /// `connection.blocked` (server): it stopped reading publishes (a resource alarm).
    ConnectionBlocked {
        /// Why.
        reason: String,
    },
    /// `connection.unblocked` (server).
    ConnectionUnblocked,
    /// `channel.open`.
    ChannelOpen,
    /// `channel.open-ok` (server).
    ChannelOpenOk,
    /// `channel.flow` (either side).
    ChannelFlow {
        /// Whether content may flow.
        active: bool,
    },
    /// `channel.flow-ok`.
    ChannelFlowOk {
        /// The state confirmed.
        active: bool,
    },
    /// `channel.close` (either side).
    ChannelClose {
        /// The reply code (404: not found; 406: precondition failed).
        code: u16,
        /// The reply text.
        text: String,
        /// The class of the method that failed.
        class_id: u16,
        /// The method that failed.
        method_id: u16,
    },
    /// `channel.close-ok`.
    ChannelCloseOk,
    /// `exchange.declare`.
    ExchangeDeclare {
        /// The exchange.
        exchange: String,
        /// `topic`, `direct`, `fanout` or `headers`.
        kind: String,
        /// Only check that it exists.
        passive: bool,
        /// Survives a broker restart.
        durable: bool,
        /// Deleted when no queue is bound any more.
        auto_delete: bool,
        /// Not published to directly.
        internal: bool,
        /// Arguments.
        arguments: Table,
    },
    /// `exchange.declare-ok` (server).
    ExchangeDeclareOk,
    /// `queue.declare`.
    QueueDeclare {
        /// The queue.
        queue: String,
        /// Only check that it exists (and read its counts).
        passive: bool,
        /// Survives a broker restart.
        durable: bool,
        /// Used by this connection only.
        exclusive: bool,
        /// Deleted when its last consumer leaves.
        auto_delete: bool,
        /// Arguments (`x-message-ttl`, `x-dead-letter-exchange`...).
        arguments: Table,
    },
    /// `queue.declare-ok` (server).
    QueueDeclareOk {
        /// The queue.
        queue: String,
        /// The messages ready in it.
        message_count: u32,
        /// Its consumers.
        consumer_count: u32,
    },
    /// `queue.bind`.
    QueueBind {
        /// The queue.
        queue: String,
        /// The exchange.
        exchange: String,
        /// The binding key (`#`: everything).
        routing_key: String,
        /// Arguments.
        arguments: Table,
    },
    /// `queue.bind-ok` (server).
    QueueBindOk,
    /// `basic.qos`.
    BasicQos {
        /// Unacknowledged deliveries at most on this channel (0: no limit).
        prefetch_count: u16,
    },
    /// `basic.qos-ok` (server).
    BasicQosOk,
    /// `basic.consume`.
    BasicConsume {
        /// The queue.
        queue: String,
        /// The consumer tag.
        consumer_tag: String,
        /// Deliveries need no acknowledgement (PSO never sets it).
        no_ack: bool,
        /// The only consumer of the queue.
        exclusive: bool,
        /// Arguments.
        arguments: Table,
    },
    /// `basic.consume-ok` (server).
    BasicConsumeOk {
        /// The consumer tag.
        consumer_tag: String,
    },
    /// `basic.cancel` (either side: the server cancels a consumer whose queue was deleted).
    BasicCancel {
        /// The consumer tag.
        consumer_tag: String,
        /// No `basic.cancel-ok` is expected.
        no_wait: bool,
    },
    /// `basic.cancel-ok`.
    BasicCancelOk {
        /// The consumer tag.
        consumer_tag: String,
    },
    /// `basic.publish`, followed by a content header and the body.
    BasicPublish {
        /// The exchange (`""`: the default exchange, routing by queue name).
        exchange: String,
        /// The routing key.
        routing_key: String,
        /// Returned (`basic.return`) when no queue is bound for it.
        mandatory: bool,
    },
    /// `basic.return` (server), followed by the content: a mandatory message no queue took.
    BasicReturn {
        /// The reply code (312: no route).
        code: u16,
        /// The reply text.
        text: String,
        /// The exchange.
        exchange: String,
        /// The routing key.
        routing_key: String,
    },
    /// `basic.deliver` (server), followed by the content.
    BasicDeliver {
        /// The consumer tag.
        consumer_tag: String,
        /// The delivery tag (per channel).
        delivery_tag: u64,
        /// Delivered before and not acknowledged.
        redelivered: bool,
        /// The exchange it was published to.
        exchange: String,
        /// The routing key it was published with.
        routing_key: String,
    },
    /// `basic.ack` (a delivery acknowledged by the client, or a publish confirmed by the server).
    BasicAck {
        /// The tag.
        delivery_tag: u64,
        /// Every tag up to this one.
        multiple: bool,
    },
    /// `basic.reject`.
    BasicReject {
        /// The tag.
        delivery_tag: u64,
        /// Put it back in the queue.
        requeue: bool,
    },
    /// `basic.nack` (a delivery released by the client, or a publish the server could not take).
    BasicNack {
        /// The tag.
        delivery_tag: u64,
        /// Every tag up to this one.
        multiple: bool,
        /// Put it back in the queue.
        requeue: bool,
    },
    /// `confirm.select`: the server confirms every publish of the channel.
    ConfirmSelect,
    /// `confirm.select-ok` (server).
    ConfirmSelectOk,
}

impl Method {
    /// Whether a content header and body follow.
    pub fn has_content(&self) -> bool {
        matches!(self, Method::BasicPublish { .. } | Method::BasicReturn { .. } | Method::BasicDeliver { .. })
    }

    /// The `(class, method)` ids.
    pub fn ids(&self) -> (u16, u16) {
        match self {
            Method::ConnectionStart { .. } => (10, 10),
            Method::ConnectionStartOk { .. } => (10, 11),
            Method::ConnectionSecure { .. } => (10, 20),
            Method::ConnectionTune { .. } => (10, 30),
            Method::ConnectionTuneOk { .. } => (10, 31),
            Method::ConnectionOpen { .. } => (10, 40),
            Method::ConnectionOpenOk => (10, 41),
            Method::ConnectionClose { .. } => (10, 50),
            Method::ConnectionCloseOk => (10, 51),
            Method::ConnectionBlocked { .. } => (10, 60),
            Method::ConnectionUnblocked => (10, 61),
            Method::ChannelOpen => (20, 10),
            Method::ChannelOpenOk => (20, 11),
            Method::ChannelFlow { .. } => (20, 20),
            Method::ChannelFlowOk { .. } => (20, 21),
            Method::ChannelClose { .. } => (20, 40),
            Method::ChannelCloseOk => (20, 41),
            Method::ExchangeDeclare { .. } => (40, 10),
            Method::ExchangeDeclareOk => (40, 11),
            Method::QueueDeclare { .. } => (50, 10),
            Method::QueueDeclareOk { .. } => (50, 11),
            Method::QueueBind { .. } => (50, 20),
            Method::QueueBindOk => (50, 21),
            Method::BasicQos { .. } => (60, 10),
            Method::BasicQosOk => (60, 11),
            Method::BasicConsume { .. } => (60, 20),
            Method::BasicConsumeOk { .. } => (60, 21),
            Method::BasicCancel { .. } => (60, 30),
            Method::BasicCancelOk { .. } => (60, 31),
            Method::BasicPublish { .. } => (60, 40),
            Method::BasicReturn { .. } => (60, 50),
            Method::BasicDeliver { .. } => (60, 60),
            Method::BasicAck { .. } => (60, 80),
            Method::BasicReject { .. } => (60, 90),
            Method::BasicNack { .. } => (60, 120),
            Method::ConfirmSelect => (85, 10),
            Method::ConfirmSelectOk => (85, 11),
        }
    }

    /// The method frame payload.
    ///
    /// # Errors
    /// [`AmqpError::Protocol`] for a name longer than 255 bytes.
    pub fn encode(&self) -> Result<Vec<u8>, AmqpError> {
        let (class, method) = self.ids();
        let mut w = Writer::default();
        w.u16(class).u16(method);
        match self {
            Method::ConnectionStart { version_major, version_minor, properties, mechanisms, locales } => {
                w.u8(*version_major).u8(*version_minor).table(properties)?.long_bytes(mechanisms)?.long_bytes(locales)?;
            }
            Method::ConnectionStartOk { properties, mechanism, response, locale } => {
                w.table(properties)?.short_str(mechanism)?.long_bytes(response)?.short_str(locale)?;
            }
            Method::ConnectionSecure { challenge } => {
                w.long_bytes(challenge)?;
            }
            Method::ConnectionTune { channel_max, frame_max, heartbeat }
            | Method::ConnectionTuneOk { channel_max, frame_max, heartbeat } => {
                w.u16(*channel_max).u32(*frame_max).u16(*heartbeat);
            }
            Method::ConnectionOpen { vhost } => {
                w.short_str(vhost)?.short_str("")?.bits(&[false]);
            }
            Method::ConnectionClose { code, text, class_id, method_id } | Method::ChannelClose { code, text, class_id, method_id } => {
                w.u16(*code).short_str(text)?.u16(*class_id).u16(*method_id);
            }
            Method::ConnectionBlocked { reason } => {
                w.short_str(reason)?;
            }
            Method::ConnectionOpenOk | Method::ChannelOpen => {
                w.short_str("")?;
            }
            Method::ChannelOpenOk => {
                w.long_bytes(b"")?;
            }
            Method::ChannelFlow { active } | Method::ChannelFlowOk { active } => {
                w.bits(&[*active]);
            }
            Method::ExchangeDeclare { exchange, kind, passive, durable, auto_delete, internal, arguments } => {
                w.u16(0)
                    .short_str(exchange)?
                    .short_str(kind)?
                    .bits(&[*passive, *durable, *auto_delete, *internal, false])
                    .table(arguments)?;
            }
            Method::QueueDeclare { queue, passive, durable, exclusive, auto_delete, arguments } => {
                w.u16(0).short_str(queue)?.bits(&[*passive, *durable, *exclusive, *auto_delete, false]).table(arguments)?;
            }
            Method::QueueDeclareOk { queue, message_count, consumer_count } => {
                w.short_str(queue)?.u32(*message_count).u32(*consumer_count);
            }
            Method::QueueBind { queue, exchange, routing_key, arguments } => {
                w.u16(0).short_str(queue)?.short_str(exchange)?.short_str(routing_key)?.bits(&[false]).table(arguments)?;
            }
            Method::BasicQos { prefetch_count } => {
                w.u32(0).u16(*prefetch_count).bits(&[false]);
            }
            Method::BasicConsume { queue, consumer_tag, no_ack, exclusive, arguments } => {
                w.u16(0).short_str(queue)?.short_str(consumer_tag)?.bits(&[false, *no_ack, *exclusive, false]).table(arguments)?;
            }
            Method::BasicConsumeOk { consumer_tag } | Method::BasicCancelOk { consumer_tag } => {
                w.short_str(consumer_tag)?;
            }
            Method::BasicCancel { consumer_tag, no_wait } => {
                w.short_str(consumer_tag)?.bits(&[*no_wait]);
            }
            Method::BasicPublish { exchange, routing_key, mandatory } => {
                w.u16(0).short_str(exchange)?.short_str(routing_key)?.bits(&[*mandatory, false]);
            }
            Method::BasicReturn { code, text, exchange, routing_key } => {
                w.u16(*code).short_str(text)?.short_str(exchange)?.short_str(routing_key)?;
            }
            Method::BasicDeliver { consumer_tag, delivery_tag, redelivered, exchange, routing_key } => {
                w.short_str(consumer_tag)?.u64(*delivery_tag).bits(&[*redelivered]).short_str(exchange)?.short_str(routing_key)?;
            }
            Method::BasicAck { delivery_tag, multiple } => {
                w.u64(*delivery_tag).bits(&[*multiple]);
            }
            Method::BasicReject { delivery_tag, requeue } => {
                w.u64(*delivery_tag).bits(&[*requeue]);
            }
            Method::BasicNack { delivery_tag, multiple, requeue } => {
                w.u64(*delivery_tag).bits(&[*multiple, *requeue]);
            }
            Method::ConfirmSelect => {
                w.bits(&[false]);
            }
            Method::ConnectionCloseOk
            | Method::ConnectionUnblocked
            | Method::ChannelCloseOk
            | Method::ExchangeDeclareOk
            | Method::QueueBindOk
            | Method::BasicQosOk
            | Method::ConfirmSelectOk => {}
        }
        Ok(w.out)
    }

    /// Reads a method frame payload.
    ///
    /// # Errors
    /// [`AmqpError::Protocol`] for a method PSO does not know, a field that does not fit, or bytes left over.
    pub fn decode(payload: &[u8], limits: &Limits) -> Result<Method, AmqpError> {
        let mut r = Reader::new(payload, limits);
        let ids = (r.u16()?, r.u16()?);
        let method = if ids.0 <= 20 { Method::decode_link(&mut r, ids)? } else { Method::decode_work(&mut r, ids)? };
        r.end()?;
        Ok(method)
    }

    /// The methods of the connection and channel classes.
    fn decode_link(r: &mut Reader<'_>, ids: (u16, u16)) -> Result<Method, AmqpError> {
        Ok(match ids {
            (10, 10) => Method::ConnectionStart {
                version_major: r.u8()?,
                version_minor: r.u8()?,
                properties: r.table(0)?,
                mechanisms: r.long_bytes()?,
                locales: r.long_bytes()?,
            },
            (10, 11) => Method::ConnectionStartOk {
                properties: r.table(0)?,
                mechanism: r.short_str()?,
                response: r.long_bytes()?,
                locale: r.short_str()?,
            },
            (10, 20) => Method::ConnectionSecure { challenge: r.long_bytes()? },
            (10, 30) => Method::ConnectionTune { channel_max: r.u16()?, frame_max: r.u32()?, heartbeat: r.u16()? },
            (10, 31) => Method::ConnectionTuneOk { channel_max: r.u16()?, frame_max: r.u32()?, heartbeat: r.u16()? },
            (10, 40) => {
                let vhost = r.short_str()?;
                r.short_bytes()?;
                r.bits()?;
                Method::ConnectionOpen { vhost }
            }
            (10, 41) => {
                r.short_bytes()?;
                Method::ConnectionOpenOk
            }
            (10, 50) => Method::ConnectionClose { code: r.u16()?, text: r.short_str()?, class_id: r.u16()?, method_id: r.u16()? },
            (10, 51) => Method::ConnectionCloseOk,
            (10, 60) => Method::ConnectionBlocked { reason: r.short_str()? },
            (10, 61) => Method::ConnectionUnblocked,
            (20, 10) => {
                r.short_bytes()?;
                Method::ChannelOpen
            }
            (20, 11) => {
                r.long_bytes()?;
                Method::ChannelOpenOk
            }
            (20, 20) => Method::ChannelFlow { active: r.bits()?[0] },
            (20, 21) => Method::ChannelFlowOk { active: r.bits()?[0] },
            (20, 40) => Method::ChannelClose { code: r.u16()?, text: r.short_str()?, class_id: r.u16()?, method_id: r.u16()? },
            (20, 41) => Method::ChannelCloseOk,
            (class, method) => return Err(protocol(format!("unknown method {class}.{method}"))),
        })
    }

    /// The methods of the exchange, queue, basic and confirm classes.
    fn decode_work(r: &mut Reader<'_>, ids: (u16, u16)) -> Result<Method, AmqpError> {
        Ok(match ids {
            (40, 10) => {
                r.u16()?;
                let exchange = r.short_str()?;
                let kind = r.short_str()?;
                let b = r.bits()?;
                Method::ExchangeDeclare {
                    exchange,
                    kind,
                    passive: b[0],
                    durable: b[1],
                    auto_delete: b[2],
                    internal: b[3],
                    arguments: r.table(0)?,
                }
            }
            (40, 11) => Method::ExchangeDeclareOk,
            (50, 10) => {
                r.u16()?;
                let queue = r.short_str()?;
                let b = r.bits()?;
                Method::QueueDeclare { queue, passive: b[0], durable: b[1], exclusive: b[2], auto_delete: b[3], arguments: r.table(0)? }
            }
            (50, 11) => Method::QueueDeclareOk { queue: r.short_str()?, message_count: r.u32()?, consumer_count: r.u32()? },
            (50, 20) => {
                r.u16()?;
                let queue = r.short_str()?;
                let exchange = r.short_str()?;
                let routing_key = r.short_str()?;
                r.bits()?;
                Method::QueueBind { queue, exchange, routing_key, arguments: r.table(0)? }
            }
            (50, 21) => Method::QueueBindOk,
            (60, 10) => {
                r.u32()?;
                let prefetch_count = r.u16()?;
                r.bits()?;
                Method::BasicQos { prefetch_count }
            }
            (60, 11) => Method::BasicQosOk,
            (60, 20) => {
                r.u16()?;
                let queue = r.short_str()?;
                let consumer_tag = r.short_str()?;
                let b = r.bits()?;
                Method::BasicConsume { queue, consumer_tag, no_ack: b[1], exclusive: b[2], arguments: r.table(0)? }
            }
            (60, 21) => Method::BasicConsumeOk { consumer_tag: r.short_str()? },
            (60, 30) => Method::BasicCancel { consumer_tag: r.short_str()?, no_wait: r.bits()?[0] },
            (60, 31) => Method::BasicCancelOk { consumer_tag: r.short_str()? },
            (60, 40) => {
                r.u16()?;
                let exchange = r.short_str()?;
                let routing_key = r.short_str()?;
                Method::BasicPublish { exchange, routing_key, mandatory: r.bits()?[0] }
            }
            (60, 50) => Method::BasicReturn { code: r.u16()?, text: r.short_str()?, exchange: r.short_str()?, routing_key: r.short_str()? },
            (60, 60) => Method::BasicDeliver {
                consumer_tag: r.short_str()?,
                delivery_tag: r.u64()?,
                redelivered: r.bits()?[0],
                exchange: r.short_str()?,
                routing_key: r.short_str()?,
            },
            (60, 80) => Method::BasicAck { delivery_tag: r.u64()?, multiple: r.bits()?[0] },
            (60, 90) => Method::BasicReject { delivery_tag: r.u64()?, requeue: r.bits()?[0] },
            (60, 120) => {
                let delivery_tag = r.u64()?;
                let b = r.bits()?;
                Method::BasicNack { delivery_tag, multiple: b[0], requeue: b[1] }
            }
            (85, 10) => {
                r.bits()?;
                Method::ConfirmSelect
            }
            (85, 11) => Method::ConfirmSelectOk,
            (class, method) => return Err(protocol(format!("unknown method {class}.{method}"))),
        })
    }
}

// ------------------------------------------------------------------------------------------------------------------------- content

/// The properties of a message (`basic` class).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Properties {
    /// `content-type`.
    pub content_type: Option<String>,
    /// `content-encoding`.
    pub content_encoding: Option<String>,
    /// `headers`.
    pub headers: Option<Table>,
    /// `delivery-mode` (2: persistent).
    pub delivery_mode: Option<u8>,
    /// `priority`.
    pub priority: Option<u8>,
    /// `correlation-id`.
    pub correlation_id: Option<String>,
    /// `reply-to`.
    pub reply_to: Option<String>,
    /// `expiration`.
    pub expiration: Option<String>,
    /// `message-id`.
    pub message_id: Option<String>,
    /// `timestamp`.
    pub timestamp: Option<u64>,
    /// `type`.
    pub kind: Option<String>,
    /// `user-id`.
    pub user_id: Option<String>,
    /// `app-id`.
    pub app_id: Option<String>,
    /// `cluster-id` (reserved).
    pub cluster_id: Option<String>,
}

/// Writes a short-string property when it is present, and sets its flag.
fn short_property(flags: &mut u16, body: &mut Writer, bit: u16, value: Option<&str>) -> Result<(), AmqpError> {
    if let Some(v) = value {
        *flags |= 1 << bit;
        body.short_str(v)?;
    }
    Ok(())
}

/// A content header: the class, the body size and the properties.
#[derive(Clone, Debug, PartialEq)]
pub struct ContentHeader {
    /// The class (60, `basic`).
    pub class_id: u16,
    /// The size of the body that follows.
    pub body_size: u64,
    /// The properties.
    pub properties: Properties,
}

impl ContentHeader {
    /// The header frame payload.
    ///
    /// # Errors
    /// [`AmqpError::Protocol`] for a property longer than 255 bytes.
    pub fn encode(&self) -> Result<Vec<u8>, AmqpError> {
        let p = &self.properties;
        let mut flags = 0u16;
        let mut body = Writer::default();
        short_property(&mut flags, &mut body, 15, p.content_type.as_deref())?;
        short_property(&mut flags, &mut body, 14, p.content_encoding.as_deref())?;
        if let Some(h) = &p.headers {
            flags |= 1 << 13;
            body.table(h)?;
        }
        if let Some(v) = p.delivery_mode {
            flags |= 1 << 12;
            body.u8(v);
        }
        if let Some(v) = p.priority {
            flags |= 1 << 11;
            body.u8(v);
        }
        short_property(&mut flags, &mut body, 10, p.correlation_id.as_deref())?;
        short_property(&mut flags, &mut body, 9, p.reply_to.as_deref())?;
        short_property(&mut flags, &mut body, 8, p.expiration.as_deref())?;
        short_property(&mut flags, &mut body, 7, p.message_id.as_deref())?;
        if let Some(v) = p.timestamp {
            flags |= 1 << 6;
            body.u64(v);
        }
        short_property(&mut flags, &mut body, 5, p.kind.as_deref())?;
        short_property(&mut flags, &mut body, 4, p.user_id.as_deref())?;
        short_property(&mut flags, &mut body, 3, p.app_id.as_deref())?;
        short_property(&mut flags, &mut body, 2, p.cluster_id.as_deref())?;
        let mut w = Writer::default();
        w.u16(self.class_id).u16(0).u64(self.body_size).u16(flags);
        w.out.extend_from_slice(&body.out);
        Ok(w.out)
    }

    /// Reads a header frame payload.
    ///
    /// # Errors
    /// [`AmqpError::Protocol`] for a continued property list (PSO never needs one), a field that does not fit, or bytes left over.
    pub fn decode(payload: &[u8], limits: &Limits) -> Result<ContentHeader, AmqpError> {
        let mut r = Reader::new(payload, limits);
        let class_id = r.u16()?;
        r.u16()?;
        let body_size = r.u64()?;
        let flags = r.u16()?;
        if flags & 1 != 0 {
            return Err(protocol("a continued property list"));
        }
        let on = |bit: u16| flags & (1 << bit) != 0;
        let mut p = Properties::default();
        let short = |r: &mut Reader<'_>, bit: u16| -> Result<Option<String>, AmqpError> {
            if on(bit) { r.short_str().map(Some) } else { Ok(None) }
        };
        p.content_type = short(&mut r, 15)?;
        p.content_encoding = short(&mut r, 14)?;
        p.headers = if on(13) { Some(r.table(0)?) } else { None };
        p.delivery_mode = if on(12) { Some(r.u8()?) } else { None };
        p.priority = if on(11) { Some(r.u8()?) } else { None };
        p.correlation_id = short(&mut r, 10)?;
        p.reply_to = short(&mut r, 9)?;
        p.expiration = short(&mut r, 8)?;
        p.message_id = short(&mut r, 7)?;
        p.timestamp = if on(6) { Some(r.u64()?) } else { None };
        p.kind = short(&mut r, 5)?;
        p.user_id = short(&mut r, 4)?;
        p.app_id = short(&mut r, 3)?;
        p.cluster_id = short(&mut r, 2)?;
        r.end()?;
        Ok(ContentHeader { class_id, body_size, properties: p })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn frames_are_read_whole_or_not_at_all() {
        let frame = encode_frame(FRAME_METHOD, 3, b"abc").unwrap();
        assert_eq!(frame, [1, 0, 3, 0, 0, 0, 3, b'a', b'b', b'c', 0xCE]);
        for cut in 0..frame.len() {
            assert_eq!(decode_frame(&frame[..cut], 4096).unwrap(), None, "cut at {cut}");
        }
        let (f, used) = decode_frame(&frame, 4096).unwrap().unwrap();
        assert_eq!((f.kind, f.channel, f.payload.as_slice(), used), (1, 3, &b"abc"[..], 11));
        assert!(decode_frame(&[9, 0, 0, 0, 0, 0, 0, 0xCE], 4096).is_err(), "unknown type");
        assert!(decode_frame(&[1, 0, 0, 0, 0, 0x10, 0, 0], 4096).is_err(), "larger than the maximum");
        assert!(decode_frame(&[1, 0, 0, 0, 0, 0, 1, b'x', 0], 4096).is_err(), "no frame end");
    }

    #[test]
    fn every_method_roundtrips() {
        let table: Table = vec![
            ("s".to_owned(), text("v")),
            ("n".to_owned(), FieldValue::I64(-5)),
            ("t".to_owned(), FieldValue::Table(vec![("b".to_owned(), FieldValue::Bool(true))])),
            ("a".to_owned(), FieldValue::Array(vec![FieldValue::I32(1), FieldValue::Timestamp(7), FieldValue::Void])),
        ];
        let methods = vec![
            Method::ConnectionStart {
                version_major: 0,
                version_minor: 9,
                properties: table.clone(),
                mechanisms: b"PLAIN AMQPLAIN".to_vec(),
                locales: b"en_US".to_vec(),
            },
            Method::ConnectionStartOk {
                properties: table.clone(),
                mechanism: "PLAIN".to_owned(),
                response: b"\0u\0p".to_vec(),
                locale: "en_US".to_owned(),
            },
            Method::ConnectionTune { channel_max: 2047, frame_max: 131_072, heartbeat: 60 },
            Method::ConnectionOpen { vhost: "/".to_owned() },
            Method::ConnectionOpenOk,
            Method::ConnectionClose { code: 320, text: "CONNECTION_FORCED".to_owned(), class_id: 0, method_id: 0 },
            Method::ChannelClose { code: 404, text: "NOT_FOUND".to_owned(), class_id: 50, method_id: 10 },
            Method::ExchangeDeclare {
                exchange: "pso.orders".to_owned(),
                kind: "topic".to_owned(),
                passive: false,
                durable: true,
                auto_delete: false,
                internal: false,
                arguments: Vec::new(),
            },
            Method::QueueDeclare {
                queue: "q".to_owned(),
                passive: true,
                durable: true,
                exclusive: false,
                auto_delete: false,
                arguments: table.clone(),
            },
            Method::QueueDeclareOk { queue: "q".to_owned(), message_count: 3, consumer_count: 1 },
            Method::QueueBind { queue: "q".to_owned(), exchange: "e".to_owned(), routing_key: "#".to_owned(), arguments: Vec::new() },
            Method::BasicQos { prefetch_count: 10 },
            Method::BasicConsume {
                queue: "q".to_owned(),
                consumer_tag: "c".to_owned(),
                no_ack: false,
                exclusive: false,
                arguments: Vec::new(),
            },
            Method::BasicCancel { consumer_tag: "c".to_owned(), no_wait: true },
            Method::BasicPublish { exchange: "e".to_owned(), routing_key: "orders.placed".to_owned(), mandatory: true },
            Method::BasicReturn { code: 312, text: "NO_ROUTE".to_owned(), exchange: "e".to_owned(), routing_key: "k".to_owned() },
            Method::BasicDeliver {
                consumer_tag: "c".to_owned(),
                delivery_tag: u64::MAX,
                redelivered: true,
                exchange: "e".to_owned(),
                routing_key: "k".to_owned(),
            },
            Method::BasicAck { delivery_tag: 9, multiple: true },
            Method::BasicNack { delivery_tag: 9, multiple: false, requeue: true },
            Method::BasicReject { delivery_tag: 9, requeue: false },
            Method::ConfirmSelect,
            Method::ConfirmSelectOk,
        ];
        let limits = Limits::default();
        for m in methods {
            let bytes = m.encode().unwrap();
            assert_eq!(Method::decode(&bytes, &limits).unwrap(), m);
            let mut longer = bytes.clone();
            longer.push(0);
            assert!(Method::decode(&longer, &limits).is_err(), "bytes left over in {m:?}");
        }
    }

    #[test]
    fn content_headers_roundtrip_and_tables_are_bounded() {
        let h = ContentHeader {
            class_id: CLASS_BASIC,
            body_size: 42,
            properties: Properties {
                content_type: Some("application/json".to_owned()),
                headers: Some(vec![("x-pso-signature".to_owned(), text("v1=abc"))]),
                delivery_mode: Some(2),
                message_id: Some("id-1".to_owned()),
                timestamp: Some(1),
                app_id: Some("orders".to_owned()),
                ..Properties::default()
            },
        };
        let limits = Limits::default();
        assert_eq!(ContentHeader::decode(&h.encode().unwrap(), &limits).unwrap(), h);
        // a table nested deeper than the limit is refused
        let mut nested = FieldValue::Void;
        for _ in 0..20 {
            nested = FieldValue::Table(vec![("x".to_owned(), nested)]);
        }
        let deep = Method::QueueDeclare {
            queue: "q".to_owned(),
            passive: false,
            durable: false,
            exclusive: false,
            auto_delete: false,
            arguments: vec![("d".to_owned(), nested)],
        };
        assert!(Method::decode(&deep.encode().unwrap(), &limits).is_err());
        // a declared length beyond the bytes is refused, never allocated
        let mut bytes = Method::QueueDeclareOk { queue: "q".to_owned(), message_count: 0, consumer_count: 0 }.encode().unwrap();
        bytes[4] = 200;
        assert!(Method::decode(&bytes, &limits).is_err());
    }
}
