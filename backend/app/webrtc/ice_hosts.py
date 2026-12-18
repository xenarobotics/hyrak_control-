"""Keep VPN and container interfaces out of the server's ICE host candidates.

aioice offers every local address as a host candidate. On a server that is
also on Tailscale, a browser that is on Tailscale too (a phone, say) pairs
host<->host over the tailnet, and when Tailscale has no direct path that
media goes through a DERP relay: 80-400 ms and jittery, worse than the
normal LAN, STUN or TURN routes the pair would otherwise use. WireGuard
(the SRT relay link), Docker and libvirt bridges are no route for a browser
either.

WEBRTC_ICE_SKIP_IFACES overrides the interface-name prefixes (comma list;
empty string keeps every interface, the old behaviour)."""

from __future__ import annotations

import ipaddress
import logging
import os

logger = logging.getLogger(__name__)

DEFAULT_SKIP_PREFIXES = ("tailscale", "wg", "zt", "docker", "br-", "veth", "virbr", "lxc", "tun", "tap")
# Tailscale's CGNAT and ULA ranges, for when the interface has another name.
_SKIP_NETS = (ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network("fd7a:115c:a1e0::/48"))


def _prefixes() -> tuple[str, ...]:
    raw = os.environ.get("WEBRTC_ICE_SKIP_IFACES")
    if raw is None:
        return DEFAULT_SKIP_PREFIXES
    return tuple(p.strip() for p in raw.split(",") if p.strip())


def skip_address(iface: str, addr: str, prefixes: tuple[str, ...]) -> bool:
    if prefixes and iface.startswith(prefixes):
        return True
    if not prefixes:
        return False
    try:
        ip = ipaddress.ip_address(addr.split("%")[0])
    except ValueError:
        return False
    return any(ip in net for net in _SKIP_NETS)


def filtered_host_addresses(use_ipv4: bool, use_ipv6: bool) -> list[str]:
    """aioice.ice.get_host_addresses, minus VPN/container interfaces."""
    import ifaddr

    prefixes = _prefixes()
    out: list[str] = []
    for adapter in ifaddr.get_adapters():
        name = adapter.nice_name or adapter.name or ""
        for ip in adapter.ips:
            if isinstance(ip.ip, str):
                if use_ipv4 and ip.ip != "127.0.0.1" and not skip_address(name, ip.ip, prefixes):
                    out.append(ip.ip)
            elif use_ipv6 and ip.ip[0] != "::1" and ip.ip[2] == 0 and not skip_address(name, ip.ip[0], prefixes):
                out.append(ip.ip[0])
    return out


_installed = False


def install() -> None:
    """Swap aioice's host-address lookup for the filtered one. Idempotent."""
    global _installed
    if _installed:
        return
    try:
        import aioice.ice as ice
    except Exception:  # aiortc not installed: nothing to patch
        return
    if not hasattr(ice, "get_host_addresses"):
        logger.warning("aioice has no get_host_addresses; ICE interface filter not installed")
        return
    ice.get_host_addresses = filtered_host_addresses
    _installed = True
