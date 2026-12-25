fn main() {
    #[cfg(not(feature = "kcp"))]
    println!("需要真实 KCP：先运行 ./fetch-kcp.sh，再加 --features kcp。");
    #[cfg(feature = "kcp")]
    report::main();
}

#[cfg(feature = "kcp")]
mod report;
