use std::hash::{BuildHasher, Hasher as _};
use std::io;
use std::net::{SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

use agent_net_core::{Config, Crypto, HandshakeError, Incoming, PUBLIC_KEY_LEN, SecureConnection};

const MAX_DATAGRAMS_PER_POLL: usize = 1024;
const RECEIVE_BUFFER: usize = 65_536;
const BLOCKING_WAIT: Duration = Duration::from_millis(10);
const SHORT_SLEEP: Duration = Duration::from_micros(200);

#[derive(Clone, Copy, Debug, Default)]
pub struct EndpointStats {
    pub datagrams_received: u64,
    pub datagrams_sent: u64,
    pub bytes_received: u64,
    pub bytes_sent: u64,
    pub unknown_destination: u64,
    pub rejected_initiations: u64,
    pub bad_mac1: u64,
    pub cookie_replies: u64,
    pub throttled_initiations: u64,
    pub send_errors: u64,
    pub rebinds: u64,
}

pub struct Endpoint<C: Crypto> {
    socket: UdpSocket,
    epoch: Instant,
    core: agent_net_core::Endpoint<C>,
    incoming: Vec<u8>,
    outgoing: Vec<u8>,
    datagrams_sent: u64,
    bytes_sent: u64,
    send_errors: u64,
    rebinds: u64,
}

fn random_id() -> u32 {
    std::collections::hash_map::RandomState::new().build_hasher().finish() as u32
}

impl<C: Crypto> Endpoint<C> {
    pub fn bind(address: SocketAddr, max_packet_size: usize) -> io::Result<Self> {
        Ok(Self {
            socket: UdpSocket::bind(address)?,
            epoch: Instant::now(),
            core: agent_net_core::Endpoint::new(random_id),
            incoming: vec![0; RECEIVE_BUFFER],
            outgoing: vec![0; max_packet_size],
            datagrams_sent: 0,
            bytes_sent: 0,
            send_errors: 0,
            rebinds: 0,
        })
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> {
        self.socket.local_addr()
    }

    pub fn now_us(&self) -> u64 {
        self.epoch.elapsed().as_micros() as u64
    }

    pub fn stats(&self) -> EndpointStats {
        let core = self.core.stats();
        EndpointStats {
            datagrams_received: core.datagrams_received,
            datagrams_sent: self.datagrams_sent,
            bytes_received: core.bytes_received,
            bytes_sent: self.bytes_sent,
            unknown_destination: core.unknown_destination,
            rejected_initiations: core.rejected_initiations,
            bad_mac1: core.bad_mac1,
            cookie_replies: core.cookie_replies,
            throttled_initiations: core.throttled_initiations,
            send_errors: self.send_errors,
            rebinds: self.rebinds,
        }
    }

    pub fn connect(
        &mut self,
        crypto: C,
        config: Config,
        prologue: &[u8],
        remote_static: &[u8; PUBLIC_KEY_LEN],
        payload: &[u8],
        peer: SocketAddr,
    ) -> Result<u32, HandshakeError> {
        let now = self.now_us();
        self.core.connect(now, crypto, config, prologue, remote_static, payload, peer)
    }

    pub fn listen(
        &mut self,
        prologue: &[u8],
        config: Config,
        payload: &[u8],
        crypto: impl FnMut() -> C + 'static,
        admit: impl FnMut(&Incoming<C>, SocketAddr) -> bool + 'static,
    ) {
        self.core.listen(prologue, config, payload, crypto, admit);
    }

    pub fn accept(&mut self) -> Option<u32> {
        self.core.accept()
    }

    pub fn ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.core.ids()
    }

    pub fn connection(&self, id: u32) -> Option<&SecureConnection<C>> {
        self.core.connection(id)
    }

    pub fn connection_mut(&mut self, id: u32) -> Option<&mut SecureConnection<C>> {
        self.core.connection_mut(id)
    }

    pub fn peer_addr(&self, id: u32) -> Option<SocketAddr> {
        self.core.peer_addr(id)
    }

    pub fn close(&mut self, id: u32) -> Option<SecureConnection<C>> {
        self.core.close(id)
    }

    pub fn rebind(&mut self, address: SocketAddr, notify: bool) -> io::Result<()> {
        self.socket = UdpSocket::bind(address)?;
        self.rebinds += 1;
        if notify {
            let now = self.now_us();
            self.core.on_local_address_change(now);
        }
        Ok(())
    }

    pub fn next_wake(&self) -> Option<u64> {
        self.core.next_wake()
    }

    pub fn poll(&mut self, max_wait: Duration) -> io::Result<()> {
        self.flush();
        let now = self.now_us();
        let wait = match self.next_wake() {
            Some(at) if at <= now => Duration::ZERO,
            Some(at) => max_wait.min(Duration::from_micros(at - now)),
            None => max_wait,
        };
        self.receive(wait)?;
        let now = self.now_us();
        self.core.tick(now);
        self.flush();
        Ok(())
    }

    fn receive(&mut self, wait: Duration) -> io::Result<()> {
        let blocking = wait > BLOCKING_WAIT;
        if blocking {
            self.socket.set_nonblocking(false)?;
            self.socket.set_read_timeout(Some(wait))?;
        } else {
            self.socket.set_nonblocking(true)?;
        }
        let mut result = Ok(());
        let mut received = 0;
        for _ in 0..MAX_DATAGRAMS_PER_POLL {
            match self.socket.recv_from(&mut self.incoming) {
                Ok((size, from)) => {
                    received += 1;
                    if received == 1 && blocking {
                        if let Err(error) = self.socket.set_nonblocking(true) {
                            result = Err(error);
                            break;
                        }
                    }
                    let now = self.now_us();
                    self.core.on_datagram(now, from, &self.incoming[..size]);
                }
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => break,
                Err(error) if matches!(error.kind(), io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionRefused) => {}
                Err(error) => {
                    result = Err(error);
                    break;
                }
            }
        }
        if result.is_ok() && !blocking && received == 0 && !wait.is_zero() {
            std::thread::sleep(wait.min(SHORT_SLEEP));
        }
        result
    }

    fn flush(&mut self) {
        let now = self.now_us();
        while let Some((size, address)) = self.core.poll_transmit(now, &mut self.outgoing) {
            match self.socket.send_to(&self.outgoing[..size], address) {
                Ok(_) => {
                    self.datagrams_sent += 1;
                    self.bytes_sent += size as u64;
                }
                Err(_) => self.send_errors += 1,
            }
        }
    }
}
