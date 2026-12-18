"""The server never offers VPN/container addresses as ICE host candidates."""

from app.webrtc import ice_hosts
from app.webrtc.ice_hosts import DEFAULT_SKIP_PREFIXES, skip_address


def test_skips_vpn_and_container_interfaces():
    for iface in ("tailscale0", "wg0", "docker0", "br-1a2b", "veth9", "virbr0", "zt0"):
        assert skip_address(iface, "10.0.0.5", DEFAULT_SKIP_PREFIXES)


def test_skips_tailscale_ranges_under_any_name():
    assert skip_address("eth9", "100.127.26.24", DEFAULT_SKIP_PREFIXES)
    assert skip_address("eth9", "fd7a:115c:a1e0::9d38:476a", DEFAULT_SKIP_PREFIXES)


def test_keeps_lan_and_public_addresses():
    for addr in ("192.168.0.113", "10.9.1.4", "2401:4900::1", "fe80::1%wlp5s0"):
        assert not skip_address("wlp5s0", addr, DEFAULT_SKIP_PREFIXES)


def test_empty_override_keeps_everything(monkeypatch):
    monkeypatch.setenv("WEBRTC_ICE_SKIP_IFACES", "")
    assert not skip_address("tailscale0", "100.127.26.24", ice_hosts._prefixes())


def test_installed_into_aioice():
    import aioice.ice as ice
    import app.webrtc.signaling  # noqa: F401  (installs on import)

    assert ice.get_host_addresses is ice_hosts.filtered_host_addresses
    addrs = ice.get_host_addresses(use_ipv4=True, use_ipv6=True)
    assert not any(skip_address("", a, DEFAULT_SKIP_PREFIXES) for a in addrs)
