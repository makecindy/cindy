use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, UdpSocket};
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

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|arg| arg == name)
        .and_then(|index| args.get(index + 1))
        .cloned()
}

async fn run_tls(args: &[String]) -> anyhow::Result<()> {
    use rcgen::{
        BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
        KeyUsagePurpose,
    };
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    use tokio_rustls::TlsAcceptor;

    let ca_out = arg_value(args, "--ca-out").ok_or_else(|| anyhow::anyhow!("missing --ca-out"))?;
    let cert_out =
        arg_value(args, "--cert-out").ok_or_else(|| anyhow::anyhow!("missing --cert-out"))?;

    let mut ca_params = CertificateParams::new(Vec::new())?;
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Cindy local TURN test CA");
    let ca_key = KeyPair::generate()?;
    let ca_cert = ca_params.self_signed(&ca_key)?;

    let mut leaf_params = CertificateParams::new(vec!["127.0.0.1".to_string()])?;
    leaf_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf_params
        .distinguished_name
        .push(DnType::CommonName, "127.0.0.1");
    let leaf_key = KeyPair::generate()?;
    let leaf_cert = leaf_params.signed_by(&leaf_key, &ca_cert, &ca_key)?;

    std::fs::write(&ca_out, ca_cert.pem())?;
    std::fs::write(&cert_out, leaf_cert.pem())?;

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let server_config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf_cert.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
        )?;
    let acceptor = TlsAcceptor::from(Arc::new(server_config));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let password = uuid::Uuid::new_v4().to_string();

    let servers: Arc<tokio::sync::Mutex<Vec<Server>>> =
        Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let accept_servers = Arc::clone(&servers);
    let accept_password = password.clone();
    tokio::spawn(async move {
        while let Ok((stream, peer)) = listener.accept().await {
            let acceptor = acceptor.clone();
            let password = accept_password.clone();
            let servers = Arc::clone(&accept_servers);
            tokio::spawn(async move {
                let local = stream.local_addr().ok();
                let tls = match tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream))
                    .await
                {
                    Ok(Ok(tls)) => tls,
                    _ => return,
                };
                let Some(local) = local else {
                    return;
                };
                let conn = webrtc::turn::stream::stream_conn(tls, local, peer);
                let config = ServerConfig {
                    conn_configs: vec![ConnConfig {
                        conn,
                        relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                            relay_address: addr.ip(),
                            address: addr.ip().to_string(),
                            net: Arc::new(Net::new(None)),
                        }),
                    }],
                    realm: "local".to_string(),
                    auth_handler: Arc::new(LocalAuth(password)),
                    channel_bind_timeout: Default::default(),
                    alloc_close_notify: None,
                };
                if let Ok(server) = Server::new(config).await {
                    servers.lock().await.push(server);
                }
            });
        }
    });

    let config = serde_json::json!({
        "urls": [
            "stun:stun.cloudflare.com:3478",
            "stun:stun.l.google.com:19302",
            format!("turns:{addr}?transport=tcp"),
        ],
        "username": "viewer",
        "credential": password,
    });
    println!("{config}");
    tokio::io::stdin().read_to_end(&mut Vec::new()).await?;
    for server in servers.lock().await.drain(..) {
        let _ = server.close().await;
    }
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--tls") {
        return run_tls(&args).await;
    }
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
