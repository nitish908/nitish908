"""Deterministic normalisation shared by baselining, deviation detection, policy generation and simulation."""
from __future__ import annotations

import ipaddress
import os
import re

UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
HEX_RE = re.compile(r"^[0-9a-fA-F]{8,}$")
TMPNAME_RE = re.compile(r"^(tmp|temp|\.tmp)[A-Za-z0-9_\-]{5,}$")

SHELLS = {"sh", "bash", "dash", "zsh", "ash", "ksh", "busybox"}
NET_TOOLS = {"curl", "wget", "nc", "ncat", "netcat", "socat", "telnet", "nmap", "ssh", "scp"}
PKG_TOOLS = {"apt", "apt-get", "apk", "yum", "dnf", "pip", "pip3", "npm", "yarn", "gem"}
COMPILERS = {"gcc", "cc", "g++", "make", "go", "rustc", "tcc"}
SENSITIVE_FILE_PREFIXES = (
    "/var/run/secrets/kubernetes.io/serviceaccount", "/run/secrets/kubernetes.io/serviceaccount",
    "/etc/shadow", "/etc/sudoers", "/root/.ssh", "/home/", "/proc/self/mem", "/proc/*/environ", "/proc/*/mem",
    "/etc/kubernetes", "/var/lib/kubelet", "/var/run/docker.sock", "/run/containerd",
)
SUSPICIOUS_PORTS = {4444, 1337, 6667, 31337, 9001, 5555, 8888, 2375}
METADATA_IPS = {"169.254.169.254", "fd00:ec2::254"}


def basename(p: str) -> str:
    return os.path.basename(p or "")


def normalize_path(path: str) -> str:
    if not path:
        return ""
    parts = path.split("/")
    out = []
    for seg in parts:
        if not seg:
            out.append(seg)
            continue
        if seg.isdigit() or UUID_RE.match(seg) or HEX_RE.match(seg) or TMPNAME_RE.match(seg) or seg.startswith("..20"):
            out.append("*")
        else:
            out.append(seg)
    return re.sub(r"(/\*)+(?=/|$)", "/*", "/".join(out))


def is_public_ip(ip: str) -> bool:
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return not (a.is_private or a.is_loopback or a.is_link_local or a.is_reserved or a.is_multicast)


def is_sensitive_path(norm_path: str) -> bool:
    return any(norm_path.startswith(p) for p in SENSITIVE_FILE_PREFIXES)


def net_key(ip: str, port: int | None) -> str:
    return f"{ip}:{port if port is not None else '*'}"
