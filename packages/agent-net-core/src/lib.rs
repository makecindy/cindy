#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

mod admission;
mod congestion;
mod connection;
mod crypto;
mod endpoint;
mod ids;
pub mod noise;
mod parity;
mod rtt;
mod secure;
mod stream;
mod wire;

pub use admission::Admission;
pub use connection::{BandwidthShare, Config, Connection, PacketError, RecoveryPolicy, Stats};
pub use crypto::{Crypto, HASH_LEN, PUBLIC_KEY_LEN, TAG_LEN};
pub use endpoint::{Endpoint, EndpointStats, PathAddress};
pub use noise::HandshakeError;
pub use secure::{Incoming, SMALL_MTU_PROBE_LEN, SecureConnection, SecurityStats, destination_id, is_cookie_reply, is_initiation, max_handshake_payload};
pub use stream::{DEFAULT_STREAM, PRIORITY_LEVELS, Priority, SendProgress, StreamEvent, StreamProgress};
