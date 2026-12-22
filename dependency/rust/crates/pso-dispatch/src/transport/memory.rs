//! In the process, for tests and local work without a broker; refused in production by the settings. Every message published to a
//! channel reaches each consumer group once, like a broker.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::sync::{Notify, Semaphore, mpsc};

use super::{Delivery, Headers, OnMessage, Outgoing, PublishResult, Subscription, SubscriptionHandle, Token};

const ACK: &str = "in process memory: lost when the process ends (tests only)";

type Message = (Vec<u8>, Headers);

/// The queue of one consumer group, held by its deliveries so a release or a retry puts the message back.
#[derive(Clone, Debug)]
pub struct Queue(mpsc::UnboundedSender<Message>);

impl Queue {
    pub(crate) fn requeue(&self, body: Vec<u8>, headers: Headers, after: Duration) {
        let sender = self.0.clone();
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            let _ = sender.send((body, headers));
        });
    }
}

/// The in-process transport.
#[derive(Debug, Default)]
pub struct MemoryTransport {
    groups: Mutex<BTreeMap<String, Vec<mpsc::UnboundedSender<Message>>>>,
    published: Mutex<Vec<(String, Vec<u8>, Headers)>>,
}

impl MemoryTransport {
    /// An empty transport.
    pub fn new() -> MemoryTransport {
        MemoryTransport::default()
    }

    /// Every message published so far: channel, bytes, headers (tests).
    pub fn published(&self) -> Vec<(String, Vec<u8>, Headers)> {
        self.published.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub(crate) fn publish(&self, message: Outgoing<'_>, id: Option<&str>) -> PublishResult {
        self.published.lock().unwrap_or_else(PoisonError::into_inner).push((
            message.channel.to_owned(),
            message.body.to_vec(),
            message.headers.clone(),
        ));
        for queue in self.groups.lock().unwrap_or_else(PoisonError::into_inner).get(message.channel).into_iter().flatten() {
            let _ = queue.send((message.body.to_vec(), message.headers.clone()));
        }
        PublishResult {
            id: id.unwrap_or_default().to_owned(),
            channel: message.channel.to_owned(),
            provider: "memory",
            acknowledgement: ACK,
            position: None,
        }
    }

    pub(crate) fn depth(&self, channel: &str) -> i64 {
        let count = self.published.lock().unwrap_or_else(PoisonError::into_inner).iter().filter(|(c, _, _)| c == channel).count();
        i64::try_from(count).unwrap_or(i64::MAX)
    }

    pub(crate) fn subscribe(&self, subscription: &Subscription, on: OnMessage) -> SubscriptionHandle {
        let (sender, mut receiver) = mpsc::unbounded_channel::<Message>();
        self.groups.lock().unwrap_or_else(PoisonError::into_inner).entry(subscription.channel.clone()).or_default().push(sender.clone());
        let concurrency = subscription.concurrency.max(1);
        let permits = Arc::new(Semaphore::new(concurrency as usize));
        let running = Arc::new(AtomicBool::new(true));
        let wake = Arc::new(Notify::new());
        let channel = subscription.channel.clone();
        let loop_permits = Arc::clone(&permits);
        let task = tokio::spawn(async move {
            while let Some((body, headers)) = receiver.recv().await {
                let Ok(permit) = Arc::clone(&loop_permits).acquire_owned().await else { return };
                let delivery = Delivery { channel: channel.clone(), body, headers, token: Token::Memory(Queue(sender.clone())) };
                let on = Arc::clone(&on);
                tokio::spawn(async move {
                    on(delivery).await;
                    drop(permit);
                });
            }
        });
        SubscriptionHandle::new(running, wake, permits, concurrency, vec![task])
    }
}
