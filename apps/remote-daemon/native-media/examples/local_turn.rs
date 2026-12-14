use std::net::SocketAddr;
use std::sync::Arc;
use tokio::io::AsyncReadExt;
use tokio::net::UdpSocket;
use webrtc::turn::auth::{generate_auth_key, AuthHandler};
use webrtc::turn::relay::relay_static::RelayAddressGeneratorStatic;
use webrtc::turn::server::config::{ConnConfig, ServerConfig};
use webrtc::turn::server::Server;
use webrtc::turn::Error;
use webrtc::util::vnet::net::Net;

struct LocalAuth(String);

impl AuthHandler for LocalAuth {
    fn auth_handle(&self, user: &str, realm: &str, src: SocketAddr) -> Result<Vec<u8>, Error> {
        if !src.ip().is_loopback() || user != "viewer" || realm != "local" {
            return Err(Error::ErrFakeErr);
        }
        Ok(generate_auth_key(user, realm, &self.0))
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let socket = UdpSocket::bind("127.0.0.1:0").await?;
    let addr = socket.local_addr()?;
    let password = uuid::Uuid::new_v4().to_string();
    let server = Server::new(ServerConfig {
        conn_configs: vec![ConnConfig {
            conn: Arc::new(socket),
            relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                relay_address: addr.ip(),
                address: addr.ip().to_string(),
                net: Arc::new(Net::new(None)),
            }),
        }],
        realm: "local".to_string(),
        auth_handler: Arc::new(LocalAuth(password.clone())),
        channel_bind_timeout: Default::default(),
        alloc_close_notify: None,
    })
    .await?;
    let config = serde_json::json!({
        "urls": [format!("turn:{addr}?transport=udp")],
        "username": "viewer",
        "credential": password,
    });
    println!("{config}");
    tokio::io::stdin().read_to_end(&mut Vec::new()).await?;
    server.close().await?;
    Ok(())
}
