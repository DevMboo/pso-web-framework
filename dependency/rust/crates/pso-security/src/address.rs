//! Which network addresses a PSO service may call on its own initiative (the JWKS endpoint, later token endpoints), so that a
//! configuration or a DNS answer cannot turn the service against its own network (SSRF).
//!
//! Blocked, with the rules of the other runtimes: private, link-local (including the cloud metadata address `169.254.169.254`),
//! shared (`100.64.0.0/10`), benchmarking (`198.18.0.0/15`), protocol assignments (`192.0.0.0/24`), documentation, "this network"
//! (`0.0.0.0/8`), reserved and multicast (`224.0.0.0` and above), unspecified. IPv4-mapped and NAT64 (`64:ff9b::/96`) IPv6 addresses are
//! judged by their IPv4 address. For IPv6 only global unicast (`2000::/3`, without its special blocks) is open. Loopback is allowed (a
//! development identity provider on the same machine).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Whether a service may not connect to `ip` unless it was approved explicitly.
pub fn is_blocked(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => blocked_v4(v4),
        IpAddr::V6(v6) => blocked_v6(v6),
    }
}

fn in_v4(ip: Ipv4Addr, net: [u8; 4], bits: u32) -> bool {
    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
    u32::from(ip) & mask == u32::from(Ipv4Addr::from(net)) & mask
}

const BLOCKED_V4: [([u8; 4], u32); 12] = [
    ([0, 0, 0, 0], 8),
    ([10, 0, 0, 0], 8),
    ([100, 64, 0, 0], 10),
    ([169, 254, 0, 0], 16),
    ([172, 16, 0, 0], 12),
    ([192, 0, 0, 0], 24),
    ([192, 0, 2, 0], 24),
    ([192, 168, 0, 0], 16),
    ([198, 18, 0, 0], 15),
    ([198, 51, 100, 0], 24),
    ([203, 0, 113, 0], 24),
    ([224, 0, 0, 0], 3), // multicast, reserved and broadcast: 224.0.0.0 and above
];

fn blocked_v4(ip: Ipv4Addr) -> bool {
    !ip.is_loopback() && BLOCKED_V4.iter().any(|&(net, bits)| in_v4(ip, net, bits))
}

/// Whether `ip` is in `net/len`.
fn in_v6(ip: u128, net: u128, len: u32) -> bool {
    ip >> (128 - len) == net >> (128 - len)
}

fn blocked_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() {
        return false;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return blocked_v4(v4);
    }
    let bits = u128::from(ip);
    if in_v6(bits, 0x0064_ff9b << 96, 96) {
        return blocked_v4(Ipv4Addr::from(u32::try_from(bits & 0xffff_ffff).unwrap_or(0)));
    }
    let special = in_v6(bits, 0x2001 << 112, 23) // protocol assignments (Teredo, benchmarking, ORCHID)
        || in_v6(bits, 0x2001_0db8 << 96, 32) // documentation
        || in_v6(bits, 0x2002 << 112, 16); // 6to4: hides an IPv4 address
    !in_v6(bits, 0x2000 << 112, 3) || special
}

#[cfg(test)]
mod tests {
    use super::is_blocked;

    #[test]
    fn judges_addresses_like_the_other_runtimes() {
        let blocked = [
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.255",
            "198.18.0.1",
            "198.19.255.255",
            "192.0.0.8",
            "0.1.2.3",
            "0.0.0.0",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "ff02::1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::a9fe:a9fe",
            "2001:db8::1",
            "2002:a00:1::1",
            "2001:0:1::1",
        ];
        for text in blocked {
            assert!(is_blocked(text.parse().unwrap()), "{text} must be blocked");
        }
        let open = [
            "127.0.0.1",
            "127.8.9.10",
            "::1",
            "8.8.8.8",
            "172.32.0.1",
            "100.128.0.1",
            "2606:4700::1111",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
        ];
        for text in open {
            assert!(!is_blocked(text.parse().unwrap()), "{text} must be open");
        }
    }
}
