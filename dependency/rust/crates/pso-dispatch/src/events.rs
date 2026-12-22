//! Event declarations: the `dispatch/*.events.json` files every runtime reads.
//!
//! A declaration is what permits publishing an event, and a consumer may only handle a declared event. `pso dispatch:lock` keeps a
//! declared version from changing incompatibly under the services that already consume it.

use std::collections::BTreeMap;
use std::path::Path;

use pso_json::Value;

use crate::DispatchError;
use crate::envelope::{is_channel_name, is_event_name, is_service_name};
use crate::schema::{Schema, schema_problems};

const COMPATIBILITY: [&str; 4] = ["backward", "forward", "full", "none"];

/// One declared event.
#[derive(Clone, Debug)]
pub struct EventDecl {
    /// The event type (`orders.placed`).
    pub name: String,
    /// The contract version published.
    pub version: u32,
    /// The channel it travels on.
    pub channel: String,
    /// The payload contract.
    pub schema: Option<Schema>,
    /// `backward`, `forward`, `full` or `none`.
    pub compatibility: String,
    /// Older versions a consumer still accepts.
    pub accepts: Vec<u32>,
    /// Whether this service publishes it (false: it only consumes it).
    pub publish: bool,
    /// The dotted payload path of the partition and ordering key (`order.id`).
    pub key: Option<String>,
    /// The only service allowed to publish an event this service consumes (with publisher authentication on).
    pub from: Option<String>,
    /// The file that declares it.
    pub file: String,
}

impl EventDecl {
    /// The partition and ordering key of a payload: the value at [`EventDecl::key`], as text.
    pub fn key_of(&self, payload: &Value) -> Option<String> {
        let path = self.key.as_deref()?;
        let mut v = payload;
        for part in path.split('.') {
            v = v.get(part)?;
        }
        match v {
            Value::Null => None,
            Value::String(s) if s.is_empty() => None,
            Value::String(s) => Some(s.clone()),
            other => Some(other.to_json_string()),
        }
    }
}

fn integer(v: Option<&Value>) -> Option<u32> {
    let n = v?.as_number()?;
    if !n.is_integer() {
        return None;
    }
    u32::try_from(n.as_i64()?).ok()
}

/// The problems of the `events` list of one file (`where` prefixes every message).
pub fn declaration_problems(items: &[Value], at_file: &str) -> Vec<String> {
    let mut p = Vec::new();
    let mut seen = Vec::new();
    let mut channels: BTreeMap<String, String> = BTreeMap::new();
    for e in items {
        let name = e.get("name").and_then(Value::as_str);
        let at = format!("{at_file}event \"{}\"", name.unwrap_or("None"));
        let version = integer(e.get("version")).filter(|v| *v >= 1);
        let channel = e.get("channel").and_then(Value::as_str);
        if !name.is_some_and(is_event_name) {
            p.push(format!("{at}: invalid name (dotted lower-case, e.g. users.created)"));
        }
        if version.is_none() {
            p.push(format!("{at}: version must be an integer >= 1"));
        }
        if !channel.is_some_and(is_channel_name) {
            p.push(format!("{at}: invalid channel"));
        }
        let id = (name.map(str::to_owned), version);
        if seen.contains(&id) {
            p.push(format!("{at}: declared twice with version {}", version.unwrap_or(0)));
        }
        seen.push(id);
        if e.get("compatibility").is_some_and(|c| !c.as_str().is_some_and(|c| COMPATIBILITY.contains(&c))) {
            p.push(format!("{at}: unknown compatibility policy"));
        }
        if let Some(accepts) = e.get("accepts") {
            let older = |v: &Value| integer(Some(v)).is_some_and(|a| a >= 1 && version.is_none_or(|own| a < own));
            if !accepts.as_array().is_some_and(|list| list.iter().all(older)) {
                p.push(format!("{at}: accepts must list older versions"));
            }
        }
        if let Some(schema) = e.get("schema") {
            p.extend(schema_problems(schema, "$").into_iter().map(|x| format!("{at}: {x}")));
        }
        let from = e.get("from");
        if from.is_some_and(|f| !f.as_str().is_some_and(|f| f.len() <= 100 && is_service_name(f))) {
            p.push(format!("{at}: from must name a service (lower-case, e.g. orders-service)"));
        }
        if from.is_some() && e.get("publish").and_then(Value::as_bool) != Some(false) {
            p.push(format!("{at}: from names the publisher of an event this service only consumes: it needs publish: false"));
        }
        if let (Some(name), Some(channel)) = (name, channel) {
            if let Some(previous) = channels.get(name).filter(|c| c.as_str() != channel) {
                p.push(format!("event \"{name}\" is declared on two channels (\"{previous}\" and \"{channel}\")"));
            }
            channels.insert(name.to_owned(), channel.to_owned());
        }
    }
    p
}

/// The declared events of one service, by name (the highest declared version is the one published).
#[derive(Clone, Debug, Default)]
pub struct EventRegistry {
    by_name: BTreeMap<String, EventDecl>,
}

impl EventRegistry {
    /// An empty registry.
    pub fn new() -> EventRegistry {
        EventRegistry::default()
    }

    /// Adds a declaration; a lower version of a declared event is ignored.
    ///
    /// # Errors
    /// `PSO_DISPATCH_EVENT_DUPLICATE` when the same version is declared twice.
    pub fn add(&mut self, d: EventDecl) -> Result<(), DispatchError> {
        if let Some(previous) = self.by_name.get(&d.name) {
            if previous.version == d.version {
                return Err(DispatchError::new("PSO_DISPATCH_EVENT_DUPLICATE", format!("event \"{}\" is declared more than once", d.name)));
            }
            if previous.version > d.version {
                return Ok(());
            }
        }
        self.by_name.insert(d.name.clone(), d);
        Ok(())
    }

    /// The declaration of an event.
    pub fn get(&self, name: &str) -> Option<&EventDecl> {
        self.by_name.get(name)
    }

    /// Every declaration, by name.
    pub fn all(&self) -> impl Iterator<Item = &EventDecl> {
        self.by_name.values()
    }

    /// The declarations of one document (`{"events": [...]}`) read from `file`.
    ///
    /// # Errors
    /// `PSO_DISPATCH_DECLARATION` with every problem.
    pub fn add_document(&mut self, document: &Value, file: &str) -> Result<(), DispatchError> {
        let Some(items) = document.get("events").and_then(Value::as_array) else {
            return Err(declaration_error(&[format!("{file}: expected {{\"events\": [...]}}")]));
        };
        let problems = declaration_problems(items, &format!("{file}: "));
        if !problems.is_empty() {
            return Err(declaration_error(&problems));
        }
        for e in items {
            let text = |k: &str| e.get(k).and_then(Value::as_str).map(str::to_owned);
            let schema = match e.get("schema") {
                Some(s) => Some(Schema::new(s.clone()).map_err(|problems| declaration_error(&problems))?),
                None => None,
            };
            self.add(EventDecl {
                name: text("name").unwrap_or_default(),
                version: integer(e.get("version")).unwrap_or(1),
                channel: text("channel").unwrap_or_default(),
                schema,
                compatibility: text("compatibility").unwrap_or_else(|| "full".to_owned()),
                accepts: e.get("accepts").and_then(Value::as_array).into_iter().flatten().filter_map(|v| integer(Some(v))).collect(),
                publish: e.get("publish").and_then(Value::as_bool) != Some(false),
                key: text("key"),
                from: text("from"),
                file: file.to_owned(),
            })?;
        }
        Ok(())
    }

    /// Every `*.events.json` of `dir` (a missing folder declares nothing). Every problem is reported together.
    ///
    /// # Errors
    /// `PSO_DISPATCH_DECLARATION` naming each file and event at fault.
    pub fn from_dir(dir: &Path) -> Result<EventRegistry, DispatchError> {
        let mut registry = EventRegistry::new();
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Ok(registry);
        };
        let mut files: Vec<_> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(".events.json")))
            .collect();
        files.sort();
        let mut problems = Vec::new();
        let mut documents = Vec::new();
        for path in files {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_owned();
            let parsed = std::fs::read_to_string(&path)
                .map_err(|e| e.kind().to_string())
                .and_then(|text| pso_json::parse(text.trim_start_matches('\u{feff}')).map_err(|e| e.to_string()));
            match parsed {
                Ok(document) => documents.push((document, name)),
                Err(why) => problems.push(format!("{name}: cannot be read ({why})")),
            }
        }
        for (document, name) in &documents {
            if let Err(e) = registry.add_document(document, name) {
                problems.push(e.message.trim_start_matches("invalid event declarations:\n - ").to_owned());
            }
        }
        if problems.is_empty() { Ok(registry) } else { Err(declaration_error(&problems)) }
    }
}

fn declaration_error(problems: &[String]) -> DispatchError {
    DispatchError::new("PSO_DISPATCH_DECLARATION", format!("invalid event declarations:\n - {}", problems.join("\n - ")))
}
