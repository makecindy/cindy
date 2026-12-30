use std::{thread::sleep, time::{Duration, Instant}};
use cindy_agent_net_native::{NativeEngine, create};
use serde_json::{Value, json};

fn engine(seed: u8, id: &str) -> NativeEngine {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    create(&json!({"seed":URL_SAFE_NO_PAD.encode([seed;32]),"context":"native-host-unit",
        "deviceId":id})).unwrap()
}
fn command(engine: &mut NativeEngine, value: Value) -> Value { engine.command(&value).unwrap() }
fn until(a: &mut NativeEngine, b: &mut NativeEngine, mut condition: impl FnMut(&Value, &Value) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let pa = command(a, json!({"op":"poll"}));
        let pb = command(b, json!({"op":"poll"}));
        if condition(&pa, &pb) { return; }
        assert!(Instant::now() < deadline, "native transport deadline");
        sleep(Duration::from_millis(1));
    }
}

#[test]
fn independent_native_handles_exchange_udp_streams_and_revoke_without_restart() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut a = engine(7, "native-a");
    let mut b = engine(9, "native-b");
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    assert_ne!(ia["transportKey"], ib["transportKey"]);
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],
        "address":{"address":"127.0.0.1","port":ib["udpPort"]}}));
    until(&mut a, &mut b, |pa,pb| pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true));
    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    let payload: Vec<u8> = (0..60_000).map(|n| (n % 251) as u8).collect();
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&payload)})), payload.len());
    let mut received = Vec::new();
    until(&mut a, &mut b, |_,pb| {
        for connection in pb["connections"].as_array().unwrap() {
            for chunk in connection["data"].as_array().unwrap() {
                received.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap());
            }
        }
        received.len() == payload.len()
    });
    assert_eq!(received, payload);
    command(&mut b, json!({"op":"admit","peers":[]}));
    let result = command(&mut b, json!({"op":"poll"}));
    assert!(result["connections"].as_array().unwrap().is_empty());
    assert_eq!(b.command(&json!({"op":"datagram","from":{"link":1},"data":"AA"})), Err("PEER_NOT_ADMITTED"));
}

#[test]
fn malformed_admission_is_atomic_and_signing_keys_are_separate_from_transport_keys() {
    let mut a = engine(7, "native-a");
    let identity = command(&mut a, json!({"op":"identity"}));
    assert_ne!(identity["signingKey"], identity["transportKey"]);
    command(&mut a, json!({"op":"admit","peers":[{"key":identity["transportKey"],"link":2}]}));
    assert_eq!(a.command(&json!({"op":"admit","peers":[{"key":identity["transportKey"],"link":2},
        {"key":identity["transportKey"],"link":3}]})), Err("DUPLICATE_PEER"));
    let message = "unit fixture; not a real credential";
    let signature = command(&mut a, json!({"op":"sign","text":message}));
    assert_eq!(command(&mut a, json!({"op":"verify","key":identity["signingKey"],"text":message,"signature":signature})), true);
    assert_eq!(command(&mut a, json!({"op":"verify","key":identity["signingKey"],"text":"changed","signature":signature})), false);
    assert_eq!(a.command(&json!({"op":"connect","key":identity["transportKey"],"address":{"link":3}})), Err("PEER_ADDRESS_MISMATCH"));
}

#[test]
fn pump_runs_the_transport_without_the_application_and_the_waiter_wakes_on_a_datagram() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut a = engine(11, "native-a");
    let mut b = engine(13, "native-b");
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    let waiter = b.waiter();
    assert!(!waiter.wait(20), "a quiet socket times out");
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],"address":{"address":"127.0.0.1","port":ib["udpPort"]}}));
    a.pump().unwrap();
    assert!(waiter.wait(2_000), "the peer's datagram wakes the waiter");
    let pump_until = |a: &mut NativeEngine, b: &mut NativeEngine, done: &mut dyn FnMut(&mut NativeEngine, &mut NativeEngine) -> bool| {
        let deadline = Instant::now() + Duration::from_secs(4);
        while !done(a, b) {
            assert!(Instant::now() < deadline, "native pump deadline");
            a.pump().unwrap(); b.pump().unwrap();
            sleep(Duration::from_millis(1));
        }
    };
    let established = |poll: &Value| poll["connections"].as_array().unwrap().iter().any(|c| c["established"] == true);
    let (mut seen_a, mut seen_b) = (false, false);
    pump_until(&mut a, &mut b, &mut |a, b| {
        if a.pump().unwrap().0 { seen_a |= established(&command(a, json!({"op":"poll"}))); }
        if b.pump().unwrap().0 { seen_b |= established(&command(b, json!({"op":"poll"}))); }
        seen_a && seen_b
    });
    pump_until(&mut a, &mut b, &mut |a, b| !a.pump().unwrap().0 && !b.pump().unwrap().0);
    let (work, wake_ms) = b.pump().unwrap();
    assert!(!work && wake_ms <= 250);

    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    let payload: Vec<u8> = (0..200_000).map(|n| (n % 251) as u8).collect();
    let mut written = 0;
    let mut received = Vec::new();
    let mut polls = 0;
    pump_until(&mut a, &mut b, &mut |a, b| {
        if written < payload.len() {
            let end = (written + 60_000).min(payload.len());
            written += command(a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&payload[written..end])})).as_u64().unwrap() as usize;
        }
        for _ in 0..5 { a.pump().unwrap(); b.pump().unwrap(); }
        if b.pump().unwrap().0 {
            polls += 1;
            for connection in command(b, json!({"op":"poll"}))["connections"].as_array().unwrap() {
                for chunk in connection["data"].as_array().unwrap() { received.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap()); }
            }
        }
        received.len() >= payload.len()
    });
    assert_eq!(received, payload);
    assert!(polls >= 1);
}

#[test]
fn a_short_wait_ends_near_its_deadline_and_a_datagram_ends_a_long_one() {
    let mut a = engine(21, "native-a");
    let port = command(&mut a, json!({"op":"identity"}))["udpPort"].as_u64().unwrap() as u16;
    let (first, second) = (a.waiter(), a.waiter());
    for waiter in [&first, &second] {
        let started = Instant::now();
        for _ in 0..20 { assert!(!waiter.wait(1), "nothing arrived"); }
        let average = started.elapsed() / 20;
        assert!(average < Duration::from_millis(8), "a 1 ms wait took {average:?}");
    }
    let sender = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let send = std::thread::spawn(move || { sleep(Duration::from_millis(50)); sender.send_to(b"wake", ("127.0.0.1", port)).unwrap(); });
    let started = Instant::now();
    assert!(first.wait(5_000), "the datagram ends the wait");
    assert!(started.elapsed() < Duration::from_secs(2), "woken {:?} after the wait began", started.elapsed());
    send.join().unwrap();
}

#[test]
fn poll_after_pump_reports_the_connections_there_are_now_and_keeps_what_pump_collected() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut a = engine(21, "native-a");
    let mut b = engine(23, "native-b");
    let mut c = engine(25, "native-c");
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    let ic = command(&mut c, json!({"op":"identity"}));
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1},{"key":ic["transportKey"],"link":2}]}));
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],"address":{"address":"127.0.0.1","port":ib["udpPort"]}}));
    until(&mut a, &mut b, |pa, pb| pa["connections"][0]["established"] == true && pb["connections"][0]["established"] == true);
    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(b"collected by pump")})), 17);
    let deadline = Instant::now() + Duration::from_secs(4);
    while !b.pump().unwrap().0 {
        assert!(Instant::now() < deadline, "native pump deadline");
        a.pump().unwrap();
        sleep(Duration::from_millis(1));
    }
    let dialled = command(&mut b, json!({"op":"connect","key":ic["transportKey"],"address":{"link":2}}));
    let poll = command(&mut b, json!({"op":"poll"}));
    let connections = poll["connections"].as_array().unwrap();
    assert!(connections.iter().any(|connection| connection["id"] == dialled), "the connection dialled since is listed: {connections:?}");
    let data: Vec<u8> = connections.iter().flat_map(|connection| connection["data"].as_array().unwrap().iter())
        .flat_map(|chunk| URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap()).collect();
    assert_eq!(data, b"collected by pump");
    assert!(poll["packets"].as_array().unwrap().iter().any(|packet| packet["link"] == 2), "the dial's datagram goes to the relay link");
    let again = command(&mut b, json!({"op":"poll"}));
    assert!(again["connections"].as_array().unwrap().iter().all(|connection| connection["data"].as_array().unwrap().is_empty()));
    let relayed = command(&mut b, json!({"op":"connect","key":ic["transportKey"],"address":{"link":2}}));
    assert!(relayed.is_u64() && b.pump().unwrap().0);
}

#[test]
fn notification_trust_expires_only_the_selected_sender() {

    let mut sender = engine(31, "fresh-host");
    let mut old_sender = engine(32, "old-host");
    let mut phone = engine(33, "phone");
    let sender_key = command(&mut sender, json!({"op":"identity"}))["signingKey"].clone();
    let old_key = command(&mut old_sender, json!({"op":"identity"}))["signingKey"].clone();
    let notification_key = command(&mut phone, json!({"op":"notificationKey"}));
    let now = 1_800_000_000_000u64;
    let seal = |engine: &mut NativeEngine, id: &str| {
        let signed = json!(["cindy-agent-net/notification/2", 2, "unit-network", id, "phone", "unit-notification", now, now + 60_000,
            {"category":"session-done", "title":"Unit result", "deepLink":"/sessions/unit"}]);
        command(engine, json!({"op":"notificationSeal", "recipientKey":notification_key["encryptionKey"], "text":signed.to_string()}))
    };
    let config = json!({"version":3, "secret":notification_key["secret"], "networkId":"unit-network", "deviceId":"phone",
        "expiresAt":now + 120_000, "peers":{"fresh-host":sender_key, "old-host":old_key},
        "peerExpiresAt":{"fresh-host":now + 120_000, "old-host":now - 1}});
    let envelope = seal(&mut sender, "fresh-host");
    assert!(phone.command(&json!({"op":"notificationOpen", "config":config, "envelope":envelope, "now":now})).is_ok());
    let expired_envelope = seal(&mut old_sender, "old-host");
    assert_eq!(phone.command(&json!({"op":"notificationOpen", "config":config, "envelope":expired_envelope, "now":now})),
        Err("NOTIFICATION_SENDER_EXPIRED"));
    let mut missing = config.clone();
    missing["peerExpiresAt"].as_object_mut().unwrap().remove("fresh-host");
    assert_eq!(phone.command(&json!({"op":"notificationOpen", "config":missing, "envelope":envelope, "now":now})),
        Err("NOTIFICATION_SENDER_EXPIRED"));
    assert_eq!(phone.command(&json!({"op":"notificationOpen", "config":config, "envelope":envelope, "now":now + 120_000})),
        Err("NOTIFICATION_TRUST_EXPIRED"));
    let mut legacy = config.clone(); legacy["version"] = json!(2); legacy.as_object_mut().unwrap().remove("peerExpiresAt");
    assert!(phone.command(&json!({"op":"notificationOpen", "config":legacy, "envelope":envelope, "now":now})).is_ok());
}

#[test]
fn migrate_rebinds_udp_socket_keeps_connection_alive_and_redirects_existing_waiter() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let enhanced = |seed: u8, id: &str| {
        create(&json!({"seed":URL_SAFE_NO_PAD.encode([seed;32]),"context":"native-host-unit",
            "deviceId":id,"enhancedTransport":true})).unwrap()
    };
    let mut a = enhanced(41, "native-rebind-a");
    let mut b = enhanced(43, "native-rebind-b");
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    assert!(ia["features"].as_array().unwrap().iter().any(|f| f == "udp-rebind"));
    let old_port = ia["udpPort"].as_u64().unwrap() as u16;
    let waiter = a.waiter();
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],
        "address":{"address":"127.0.0.1","port":ib["udpPort"]}}));
    until(&mut a, &mut b, |pa, pb| pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true));
    let traffic_before = command(&mut a, json!({"op":"poll"}))["udpTraffic"].clone();
    let migrated = command(&mut a, json!({"op":"migrate"}));
    assert_eq!(migrated["rebound"], true);
    let new_port = migrated["udpPort"].as_u64().unwrap() as u16;
    assert_ne!(new_port, 0);
    assert_eq!(command(&mut a, json!({"op":"identity"}))["udpPort"].as_u64().unwrap() as u16, new_port);
    let sender = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let send = std::thread::spawn(move || {
        sleep(Duration::from_millis(30));
        sender.send_to(b"after-rebind", ("127.0.0.1", new_port)).unwrap();
    });
    assert!(waiter.wait(2_000), "existing waiter must follow rebound UDP socket");
    send.join().unwrap();
    let poll = command(&mut a, json!({"op":"poll"}));
    assert_eq!(poll["udpRebind"]["gen"], 1);
    assert_eq!(poll["udpRebind"]["port"], new_port);
    assert_eq!(poll["udpRebind"]["reason"], "network-changed");
    assert!(poll["udpTraffic"][0].as_u64().unwrap() >= traffic_before[0].as_u64().unwrap());
    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    let payload = b"survives-native-udp-rebind";
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(payload)})), payload.len());
    let mut received = Vec::new();
    until(&mut a, &mut b, |_, pb| {
        for connection in pb["connections"].as_array().unwrap() {
            for chunk in connection["data"].as_array().unwrap() {
                received.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap());
            }
        }
        received.len() == payload.len()
    });
    assert_eq!(received, payload);
    let second = command(&mut a, json!({"op":"migrate"}));
    assert_eq!(second["rebound"], false);
    assert_eq!(second["udpPort"].as_u64().unwrap() as u16, new_port);
    let _ = old_port;
}

#[test]
fn native_engines_connect_directly_over_ipv6_and_report_udp_port_v6() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    if std::net::UdpSocket::bind("[::1]:0").is_err() { return; }
    let enhanced = |seed: u8, id: &str| {
        create(&json!({"seed":URL_SAFE_NO_PAD.encode([seed;32]),"context":"native-v6-unit",
            "deviceId":id,"enhancedTransport":true})).unwrap()
    };
    let mut a = enhanced(51, "native-v6-a");
    let mut b = enhanced(53, "native-v6-b");
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    assert!(ia["features"].as_array().unwrap().iter().any(|f| f == "ipv6-udp"));
    let port_v6_b = ib["udpPortV6"].as_u64().expect("b udpPortV6") as u16;
    assert_ne!(port_v6_b, 0);
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],
        "address":{"address":"::1","port":port_v6_b}}));
    until(&mut a, &mut b, |pa, pb| pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true));
    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    let payload = b"direct-over-ipv6";
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(payload)})), payload.len());
    let mut received = Vec::new();
    until(&mut a, &mut b, |_, pb| {
        for connection in pb["connections"].as_array().unwrap() {
            for chunk in connection["data"].as_array().unwrap() {
                received.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap());
            }
        }
        received.len() == payload.len()
    });
    assert_eq!(received, payload);
}

#[test]
fn webrtc_overlay_caps_link_packets_with_deferred_shrink_restores_on_exit_and_isolates_udp() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let enhanced = |seed: u8, id: &str| {
        create(&json!({"seed":URL_SAFE_NO_PAD.encode([seed;32]),"context":"native-rtc-mtu",
            "deviceId":id,"enhancedTransport":true})).unwrap()
    };
    let mut a = enhanced(61, "native-rtc-a");
    let mut b = enhanced(63, "native-rtc-b");
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],"address":{"link":1}}));

    let pump_link = |a: &mut NativeEngine, b: &mut NativeEngine, max_a_pkt: &mut usize, recv_b: &mut Vec<u8>| -> (Value, Value) {
        let pa = command(a, json!({"op":"poll"}));
        let pb = command(b, json!({"op":"poll"}));
        for pkt in pa["packets"].as_array().unwrap() {
            let data = pkt["data"].as_str().unwrap();
            let raw = URL_SAFE_NO_PAD.decode(data).unwrap();
            *max_a_pkt = (*max_a_pkt).max(raw.len());
            command(b, json!({"op":"datagram","from":{"link":1},"data":data}));
        }
        for pkt in pb["packets"].as_array().unwrap() {
            command(a, json!({"op":"datagram","from":{"link":1},"data":pkt["data"]}));
        }
        for conn in pb["connections"].as_array().unwrap() {
            for chunk in conn["data"].as_array().unwrap() {
                recv_b.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap());
            }
        }
        (pa, pb)
    };

    let deadline = Instant::now() + Duration::from_secs(4);
    let mut dummy_max = 0usize;
    let mut dummy_recv = Vec::new();
    loop {
        let (pa, pb) = pump_link(&mut a, &mut b, &mut dummy_max, &mut dummy_recv);
        if pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
            && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        {
            break;
        }
        assert!(Instant::now() < deadline, "link handshake deadline");
        sleep(Duration::from_millis(1));
    }

    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    let pre_payload: Vec<u8> = (0..24_000).map(|i| (i % 251) as u8).collect();
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&pre_payload)})), pre_payload.len());

    let mut pre_max = 0usize;
    let mut pre_recv = Vec::new();
    let pre_poll = command(&mut a, json!({"op":"poll"}));
    for pkt in pre_poll["packets"].as_array().unwrap() {
        let raw = URL_SAFE_NO_PAD.decode(pkt["data"].as_str().unwrap()).unwrap();
        pre_max = pre_max.max(raw.len());
    }
    assert!(pre_max > 1100, "pre-RTC relay link packets should exceed 1100B, got {pre_max}");

    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1,"relayUdpSend":false}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1,"relayUdpSend":false}]}));

    let drain_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let (pa, _) = pump_link(&mut a, &mut b, &mut dummy_max, &mut pre_recv);
        let unacked = pa["connections"].as_array().unwrap().iter().any(|c| c["unacked"] == true);
        if pre_recv.len() == pre_payload.len() && !unacked {
            break;
        }
        assert!(Instant::now() < drain_deadline, "deferred RTC drain deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(pre_recv, pre_payload);

    let rtc_payload: Vec<u8> = (0..48_000).map(|i| ((i * 3 + 11) % 251) as u8).collect();
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&rtc_payload)})), rtc_payload.len());
    let mut rtc_max = 0usize;
    let mut rtc_recv = Vec::new();
    let rtc_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        pump_link(&mut a, &mut b, &mut rtc_max, &mut rtc_recv);
        if rtc_recv.len() == rtc_payload.len() {
            break;
        }
        assert!(Instant::now() < rtc_deadline, "RTC capped transfer deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(rtc_recv, rtc_payload);
    assert!(rtc_max > 0 && rtc_max <= 1100, "all WebRTC overlay packets must be <= 1100B, got {rtc_max}");

    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    let post_payload: Vec<u8> = (0..24_000).map(|i| ((i * 5 + 17) % 251) as u8).collect();
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&post_payload)})), post_payload.len());
    let mut post_max = 0usize;
    let mut post_recv = Vec::new();
    let post_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        pump_link(&mut a, &mut b, &mut post_max, &mut post_recv);
        if post_recv.len() == post_payload.len() {
            break;
        }
        assert!(Instant::now() < post_deadline, "post-RTC restore transfer deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(post_recv, post_payload);
    assert!(post_max > 1100, "leaving WebRTC overlay must restore send packet size > 1100B, got {post_max}");

    let mut u1 = enhanced(71, "native-udp-a");
    let mut u2 = enhanced(73, "native-udp-b");
    let iu1 = command(&mut u1, json!({"op":"identity"}));
    let iu2 = command(&mut u2, json!({"op":"identity"}));
    command(&mut u1, json!({"op":"admit","peers":[{"key":iu2["transportKey"],"link":1,"relayUdpSend":false}]}));
    command(&mut u2, json!({"op":"admit","peers":[{"key":iu1["transportKey"],"link":1,"relayUdpSend":false}]}));
    let uid = command(&mut u1, json!({"op":"connect","key":iu2["transportKey"],"address":{"address":"127.0.0.1","port":iu2["udpPort"]}}));
    until(&mut u1, &mut u2, |pa, pb| pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true));
    let ustream = command(&mut u1, json!({"op":"openStream","id":uid}));
    let udp_payload: Vec<u8> = (0..16_000).map(|i| (i % 251) as u8).collect();
    assert_eq!(command(&mut u1, json!({"op":"write","id":uid,"stream":ustream,"data":URL_SAFE_NO_PAD.encode(&udp_payload)})), udp_payload.len());
    let mut udp_recv = Vec::new();
    until(&mut u1, &mut u2, |_, pb| {
        for conn in pb["connections"].as_array().unwrap() {
            for chunk in conn["data"].as_array().unwrap() {
                udp_recv.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap());
            }
        }
        udp_recv.len() == udp_payload.len()
    });
    assert_eq!(udp_recv, udp_payload);
}

#[test]
fn webrtc_overlay_recaps_after_link_to_udp_to_link_roundtrip_and_supports_legacy_transport() {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    let make = |seed: u8, id: &str, enhanced_transport: bool| {
        create(&json!({"seed":URL_SAFE_NO_PAD.encode([seed;32]),"context":"native-rtc-roundtrip",
            "deviceId":id,"enhancedTransport":enhanced_transport})).unwrap()
    };

    let mut a = make(81, "rtc-rt-a", true);
    let mut b = make(83, "rtc-rt-b", true);
    let ia = command(&mut a, json!({"op":"identity"}));
    let ib = command(&mut b, json!({"op":"identity"}));
    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1,"relayUdpSend":false}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1,"relayUdpSend":false}]}));
    let id = command(&mut a, json!({"op":"connect","key":ib["transportKey"],"address":{"link":1}}));

    let pump = |a: &mut NativeEngine, b: &mut NativeEngine, max_a_link: &mut usize, recv_b: &mut Vec<u8>| -> (Value, Value) {
        let pa = command(a, json!({"op":"poll"}));
        let pb = command(b, json!({"op":"poll"}));
        for pkt in pa["packets"].as_array().unwrap() {
            let data = pkt["data"].as_str().unwrap();
            let raw = URL_SAFE_NO_PAD.decode(data).unwrap();
            *max_a_link = (*max_a_link).max(raw.len());
            command(b, json!({"op":"datagram","from":{"link":1},"data":data}));
        }
        for pkt in pb["packets"].as_array().unwrap() {
            command(a, json!({"op":"datagram","from":{"link":1},"data":pkt["data"]}));
        }
        for conn in pb["connections"].as_array().unwrap() {
            for chunk in conn["data"].as_array().unwrap() {
                recv_b.extend(URL_SAFE_NO_PAD.decode(chunk["data"].as_str().unwrap()).unwrap());
            }
        }
        (pa, pb)
    };

    let mut max_pkt = 0usize;
    let mut recv = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let (pa, pb) = pump(&mut a, &mut b, &mut max_pkt, &mut recv);
        if pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
            && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        {
            break;
        }
        assert!(Instant::now() < deadline, "pre-rtc handshake deadline");
        sleep(Duration::from_millis(1));
    }

    assert_eq!(command(&mut a, json!({"op":"probe","id":id,"address":{"address":"127.0.0.1","port":ib["udpPort"]}})), true);
    let udp_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let (pa, _) = pump(&mut a, &mut b, &mut max_pkt, &mut recv);
        if pa["connections"].as_array().unwrap().iter().any(|c| c["path"]["address"].is_string()) {
            break;
        }
        assert!(Instant::now() < udp_deadline, "migrate to udp deadline");
        sleep(Duration::from_millis(1));
    }

    command(&mut a, json!({"op":"preferRelay","id":id,"prefer":true}));
    assert_eq!(command(&mut a, json!({"op":"probe","id":id,"address":{"link":1}})), true);
    let back_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let (pa, _) = pump(&mut a, &mut b, &mut max_pkt, &mut recv);
        if pa["connections"].as_array().unwrap().iter().any(|c| c["path"]["link"] == 1) {
            break;
        }
        assert!(Instant::now() < back_deadline, "fallback to link deadline");
        sleep(Duration::from_millis(1));
    }

    let stream = command(&mut a, json!({"op":"openStream","id":id}));
    let payload: Vec<u8> = (0..32_000).map(|i| ((i * 11 + 5) % 251) as u8).collect();
    max_pkt = 0;
    recv.clear();
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&payload)})), payload.len());
    let send_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        pump(&mut a, &mut b, &mut max_pkt, &mut recv);
        if recv.len() == payload.len() { break; }
        assert!(Instant::now() < send_deadline, "recapped transfer deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(recv, payload);
    assert!(max_pkt > 0 && max_pkt <= 1100, "Link->UDP->Link(RTC) must recap <= 1100B, got {max_pkt}");

    command(&mut a, json!({"op":"admit","peers":[{"key":ib["transportKey"],"link":1}]}));
    command(&mut b, json!({"op":"admit","peers":[{"key":ia["transportKey"],"link":1}]}));
    max_pkt = 0;
    recv.clear();
    assert_eq!(command(&mut a, json!({"op":"write","id":id,"stream":stream,"data":URL_SAFE_NO_PAD.encode(&payload)})), payload.len());
    let restore_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        pump(&mut a, &mut b, &mut max_pkt, &mut recv);
        if recv.len() == payload.len() { break; }
        assert!(Instant::now() < restore_deadline, "roundtrip restore transfer deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(recv, payload);
    assert!(max_pkt > 1100, "leaving RTC after Link->UDP->Link must restore packets above 1100B, got {max_pkt}");

    let mut la = make(85, "rtc-legacy-a", false);
    let mut lb = make(87, "rtc-legacy-b", false);
    let ila = command(&mut la, json!({"op":"identity"}));
    let ilb = command(&mut lb, json!({"op":"identity"}));
    command(&mut la, json!({"op":"admit","peers":[{"key":ilb["transportKey"],"link":1,"relayUdpSend":false}]}));
    command(&mut lb, json!({"op":"admit","peers":[{"key":ila["transportKey"],"link":1,"relayUdpSend":false}]}));
    let lid = command(&mut la, json!({"op":"connect","key":ilb["transportKey"],"address":{"link":1}}));
    let mut lmax = 0usize;
    let mut lrecv = Vec::new();
    let ldeadline = Instant::now() + Duration::from_secs(4);
    loop {
        let (pa, pb) = pump(&mut la, &mut lb, &mut lmax, &mut lrecv);
        if pa["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
            && pb["connections"].as_array().unwrap().iter().any(|c| c["established"] == true)
        {
            break;
        }
        assert!(Instant::now() < ldeadline, "legacy handshake deadline");
        sleep(Duration::from_millis(1));
    }
    let lstream = command(&mut la, json!({"op":"openStream","id":lid}));
    let lpayload: Vec<u8> = (0..16_000).map(|i| (i % 251) as u8).collect();
    lmax = 0;
    lrecv.clear();
    assert_eq!(command(&mut la, json!({"op":"write","id":lid,"stream":lstream,"data":URL_SAFE_NO_PAD.encode(&lpayload)})), lpayload.len());
    let lsend = Instant::now() + Duration::from_secs(4);
    loop {
        pump(&mut la, &mut lb, &mut lmax, &mut lrecv);
        if lrecv.len() == lpayload.len() { break; }
        assert!(Instant::now() < lsend, "legacy rtc transfer deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(lrecv, lpayload);
    assert!(lmax > 0 && lmax <= 1100, "legacy enhancedTransport=false RTC link must stay <= 1100B, got {lmax}");
    command(&mut la, json!({"op":"admit","peers":[{"key":ilb["transportKey"],"link":1}]}));
    command(&mut lb, json!({"op":"admit","peers":[{"key":ila["transportKey"],"link":1}]}));
    let lpayload2: Vec<u8> = (0..8_000).map(|i| ((i + 3) % 251) as u8).collect();
    lrecv.clear();
    assert_eq!(command(&mut la, json!({"op":"write","id":lid,"stream":lstream,"data":URL_SAFE_NO_PAD.encode(&lpayload2)})), lpayload2.len());
    let lsend2 = Instant::now() + Duration::from_secs(4);
    loop {
        pump(&mut la, &mut lb, &mut lmax, &mut lrecv);
        if lrecv.len() == lpayload2.len() { break; }
        assert!(Instant::now() < lsend2, "legacy post-rtc transfer deadline");
        sleep(Duration::from_millis(1));
    }
    assert_eq!(lrecv, lpayload2);
}
