//! Publishing to PSO Channels (browsers) through Dispatch, as the Spring starter and the other native SDKs do.
//!
//! A channel event is the payload of the declared Dispatch event [`CHANNELS_EVENT`] (`dispatch/channels.events.json`, written by
//! `pso channels:enable`); the envelope carries this service's name as `source`. The orchestrator checks that source against the
//! channel's `publishers` list and delivers the event to the subscribed browsers. Nothing here knows an orchestrator address.
//!
//! - best effort, sent now: [`Dispatch::publish_channel`] (lost if the broker is down);
//! - durable, with the data: [`Dispatch::store_channel`] in the transaction that changes it (the outbox relays it at least once).
//!
//! The message and its refusals are those of every runtime (`support/fixtures/contracts/channels/envelope.json`):
//! `{v, id, type, channel, ts, correlationId?, source, payload}`, refused with `PSO_CHANNEL_INVALID_CHANNEL`,
//! `PSO_CHANNEL_INVALID_EVENT`, `PSO_CHANNEL_INVALID_PAYLOAD` or `PSO_CHANNEL_PAYLOAD_TOO_LARGE` before anything is sent.

use pso_core::{Timestamp, Uuid};
use pso_data::Transaction;
use pso_json::{Map, Value};

use crate::DispatchError;
use crate::engine::{Dispatch, PublishOptions};

/// The Dispatch event that carries channel events to the orchestrator.
pub const CHANNELS_EVENT: &str = "channels.publish";
/// The largest payload of one channel event, in bytes of compact JSON (the limit of every runtime).
pub const MAX_PAYLOAD_BYTES: usize = 32 * 1024;
/// The protocol version of the message.
const VERSION: i64 = 1;

const NAME_SEGMENT: usize = 64;
const MAX_SEGMENTS: usize = 8;
const MAX_EVENT_LENGTH: usize = 100;

/// `[a-z][a-z0-9_-]{0,63}(\.[A-Za-z0-9_-]{1,64}){0,7}`: a concrete channel name (patterns and placeholders are not publishable).
fn valid_channel(channel: &str) -> bool {
    let segments: Vec<&str> = channel.split('.').collect();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'-';
    let first = segments[0].as_bytes();
    segments.len() <= MAX_SEGMENTS
        && first.first().is_some_and(u8::is_ascii_lowercase)
        && first.len() <= NAME_SEGMENT
        && first.iter().all(|&c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
        && segments[1..].iter().all(|s| (1..=NAME_SEGMENT).contains(&s.len()) && s.bytes().all(word))
}

/// `[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*`, at most 100 characters: a dotted lower-case event type.
fn valid_event(event_type: &str) -> bool {
    event_type.len() <= MAX_EVENT_LENGTH
        && event_type.split('.').all(|s| {
            s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
        })
}

/// `[A-Za-z0-9_.:-]{min,max}`: the event id (8..100) and the correlation id carried to browsers (8..64, `:` excluded).
fn valid_id(id: &str, min: usize, max: usize, colon: bool) -> bool {
    (min..=max).contains(&id.len())
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'.' || c == b'-' || (colon && c == b':'))
}

fn refused(code: &'static str, message: &str) -> DispatchError {
    DispatchError::new(code, message)
}

/// The validated channel message `{v, id, type, channel, ts, correlationId?, source, payload}` that `source` publishes.
///
/// `id` is the channel event's id, the one browsers see and the orchestrator suppresses duplicates on (default: a random UUID). A
/// `correlation_id` that is not 8-64 characters of `[A-Za-z0-9._-]` is left out of the message (it still goes on the envelope).
///
/// # Errors
/// `PSO_CHANNEL_INVALID_CHANNEL`, `PSO_CHANNEL_INVALID_EVENT` (the type, or an id that is not 8-100 characters of
/// `[A-Za-z0-9_.:-]`), `PSO_CHANNEL_INVALID_PAYLOAD` (not a JSON object), `PSO_CHANNEL_PAYLOAD_TOO_LARGE` (over
/// [`MAX_PAYLOAD_BYTES`]) and `PSO_DISPATCH_RANDOM` (no system random generator for the id).
pub fn message(
    source: &str,
    channel: &str,
    event_type: &str,
    payload: Value,
    id: Option<&str>,
    correlation_id: Option<&str>,
) -> Result<Value, DispatchError> {
    if !valid_channel(channel) {
        return Err(refused(
            "PSO_CHANNEL_INVALID_CHANNEL",
            "the channel must be a concrete name such as candidate.c1 (lower-case first segment, then [A-Za-z0-9_-] segments): \
             patterns and placeholders are not publishable",
        ));
    }
    if !valid_event(event_type) {
        return Err(refused("PSO_CHANNEL_INVALID_EVENT", "the event type must be dotted lower-case, for example candidate.updated"));
    }
    if id.is_some_and(|i| !valid_id(i, 8, 100, true)) {
        return Err(refused("PSO_CHANNEL_INVALID_EVENT", "the event id must be 8-100 characters of [A-Za-z0-9_.:-]"));
    }
    if !matches!(payload, Value::Object(_)) {
        return Err(refused("PSO_CHANNEL_INVALID_PAYLOAD", "the payload must be a JSON object"));
    }
    if payload.to_json_string().len() > MAX_PAYLOAD_BYTES {
        return Err(DispatchError::new("PSO_CHANNEL_PAYLOAD_TOO_LARGE", format!("the payload exceeds {MAX_PAYLOAD_BYTES} bytes")));
    }
    let id = match id {
        Some(i) => i.to_owned(),
        None => Uuid::new_v4()
            .map(|u| u.to_string())
            .map_err(|_| refused("PSO_DISPATCH_RANDOM", "the system random generator is unavailable"))?,
    };
    let mut m = Map::new()
        .with("v", Value::from(VERSION))
        .with("id", Value::String(id))
        .with("type", Value::from(event_type))
        .with("channel", Value::from(channel))
        .with("ts", Value::String(Timestamp::now().to_string()));
    if let Some(c) = correlation_id.filter(|c| valid_id(c, 8, 64, false)) {
        m.insert("correlationId", Value::from(c));
    }
    Ok(Value::Object(m.with("source", Value::from(source)).with("payload", payload)))
}

/// The channel event's id in a message [`message`] built.
fn id_of(message: &Value) -> String {
    message.get("id").and_then(Value::as_str).unwrap_or_default().to_owned()
}

impl Dispatch {
    /// The validated channel message with this service as its source (what [`Dispatch::publish_channel`] sends and
    /// [`Dispatch::store_channel`] stores). `options.id` is the channel event's id; the correlation id is `options.correlation_id`.
    ///
    /// # Errors
    /// The errors of [`message`].
    pub fn channel_message(
        &self,
        channel: &str,
        event_type: &str,
        payload: Value,
        options: &PublishOptions,
    ) -> Result<Value, DispatchError> {
        message(self.source(), channel, event_type, payload, options.id.as_deref(), options.correlation_id.as_deref())
    }

    /// Best effort: sends a PSO Channels event now, through Dispatch, and returns the channel event's id. It is lost if the broker
    /// is down: when the event must exist if and only if a change commits, use [`Dispatch::store_channel`].
    ///
    /// `options` are those of [`Dispatch::publish`] (`pso::publish_options(&req)` in a route handler), except that `options.id` is
    /// the channel event's id: the Dispatch envelope gets an id of its own, and the channel is the ordering key.
    ///
    /// # Errors
    /// The errors of [`message`], and `PSO_CHANNEL_TRANSPORT` when Dispatch refused or could not send the event (`channels.publish`
    /// not declared, the broker unreachable, a timeout).
    pub async fn publish_channel(
        &self,
        channel: &str,
        event_type: &str,
        payload: Value,
        options: PublishOptions,
    ) -> Result<String, DispatchError> {
        let m = self.channel_message(channel, event_type, payload, &options)?;
        let id = id_of(&m);
        let envelope = PublishOptions { id: None, key: Some(channel.to_owned()), ..options };
        self.publish(CHANNELS_EVENT, m, envelope).await.map_err(|e| {
            DispatchError::new(
                "PSO_CHANNEL_TRANSPORT",
                format!(
                    "Dispatch refused the channel event ({}): is \"{CHANNELS_EVENT}\" declared (dispatch/channels.events.json, \
                     `pso channels:enable`) and the provider enabled?",
                    e.code
                ),
            )
        })?;
        Ok(id)
    }

    /// Durable: stores a PSO Channels event in the outbox, in `tx`, the transaction that changes the data, and returns the channel
    /// event's id. The relay sends it once the transaction committed, at least once and always with the same id (the orchestrator
    /// suppresses the duplicates it already delivered); a rollback discards it. It is never downgraded to best effort.
    ///
    /// # Errors
    /// The errors of [`message`] and of [`Dispatch::store`] (`PSO_DISPATCH_UNKNOWN_EVENT` when `channels.publish` is not declared,
    /// `PSO_DISPATCH_OUTBOX_STORE` without the `pso_outbox` table).
    pub async fn store_channel(
        &self,
        tx: &mut Transaction<'_>,
        channel: &str,
        event_type: &str,
        payload: Value,
        options: &PublishOptions,
    ) -> Result<String, DispatchError> {
        let m = self.channel_message(channel, event_type, payload, options)?;
        let id = id_of(&m);
        let envelope = PublishOptions { id: None, key: Some(channel.to_owned()), ..options.clone() };
        self.store(tx, CHANNELS_EVENT, m, &envelope).await?;
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use super::{valid_channel, valid_event, valid_id};

    #[test]
    fn names_follow_the_patterns_of_every_runtime() {
        for ok in ["recruitment", "candidate.c1", "a", "products.KB-100.x_y", &format!("a.{}", "B".repeat(64))] {
            assert!(valid_channel(ok), "{ok}");
        }
        let nine = "a.b.c.d.e.f.g.h.i";
        for bad in ["", "Candidate.c1", "1abc", "candidate.", "candidate..c1", "candidate.{candidateId}", "a b", nine, "é"] {
            assert!(!valid_channel(bad), "{bad}");
        }
        assert!(!valid_channel(&format!("a.{}", "b".repeat(65))));
        assert!(!valid_channel(&"a".repeat(65)));
        for ok in ["candidate.updated", "a", "product-created.v2_x"] {
            assert!(valid_event(ok), "{ok}");
        }
        for bad in ["", "A B", "Candidate.updated", "candidate.", ".x", "a.1b", &"a".repeat(101)] {
            assert!(!valid_event(bad), "{bad}");
        }
        assert!(valid_id("evt-0001-aaaaaaaa", 8, 100, true) && valid_id("urn:x:12345", 8, 100, true));
        assert!(!valid_id("x", 8, 100, true) && !valid_id("evt 0001 a", 8, 100, true) && !valid_id("urn:x:12345", 8, 64, false));
    }
}
