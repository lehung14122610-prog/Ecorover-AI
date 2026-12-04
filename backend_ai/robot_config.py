import ipaddress
import os


def rover_ip(value=None):
    network = os.getenv("ROBOT_NETWORK", "AP").upper()
    if network not in ("AP", "STA"):
        raise ValueError("ROBOT_NETWORK must be AP or STA")
    addr = (
        value
        or os.getenv("ESP32_IP")
        or (
            os.getenv("ESP32_STA_IP")
            if network == "STA"
            else os.getenv("ESP32_AP_IP", "192.168.4.1")
        )
    )
    ip = ipaddress.IPv4Address(addr or "")
    if (
        not ip.is_private
        or ip.is_loopback
        or ip.is_multicast
        or ip.is_unspecified
        or ip.is_link_local
    ):
        raise ValueError("Use the rover's private LAN IP")
    return str(ip)


def video_source(mode, ip):
    if mode == "ESP32_HTTP":
        return f"http://{ip}:81/stream"
    return os.getenv("VIDEO_SOURCE", "0")
