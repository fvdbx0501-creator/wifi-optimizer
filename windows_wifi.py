"""Read-only Windows WLAN backend. No WlanScan, saved profiles or credentials.

The fixed-width ctypes layouts match wlanapi.h, including on 64-bit Windows.
Only BSSID (in memory), beacon metadata/HT Operation and channel are inspected.
"""
import base64
import contextlib
import ctypes as C
import ipaddress
import json
import os
import statistics
import subprocess
import time
import uuid

U8, U16, U32, I32, U64, P = C.c_uint8, C.c_uint16, C.c_uint32, C.c_int32, C.c_uint64, C.c_void_p
GUID = U8 * 16


class Interface(C.Structure):
    _fields_ = [('guid', GUID), ('description', U16 * 256), ('state', U32)]


class Ssid(C.Structure):
    _fields_ = [('length', U32), ('data', U8 * 32)]


class Association(C.Structure):
    _fields_ = [('ssid', Ssid), ('bss_type', U32), ('mac', U8 * 6),
                ('phy', U32), ('index', U32), ('quality', U32),
                ('rx', U32), ('tx', U32)]


class Connection(C.Structure):
    _fields_ = [('state', U32), ('mode', U32), ('profile', U16 * 256),
                ('association', Association), ('security', U32 * 4)]


class Rates(C.Structure):
    _fields_ = [('length', U32), ('rates', U16 * 126)]


class Bss(C.Structure):
    _fields_ = [('ssid', Ssid), ('phy_id', U32), ('mac', U8 * 6),
                ('type', U32), ('phy', U32), ('rssi', I32), ('quality', U32),
                ('in_domain', U8), ('period', U16), ('timestamp', U64),
                ('host_timestamp', U64), ('capabilities', U16),
                ('frequency', U32), ('rates', Rates), ('ie_offset', U32), ('ie_size', U32)]


def ht_width(ies, ch):
    """Only unambiguous HT Operation information yields an advertised width."""
    pos, hints = 0, []
    while pos < len(ies):
        if pos + 2 > len(ies):
            return None, None
        kind, length = ies[pos:pos+2]
        end = pos + 2 + length
        if end > len(ies):
            return None, None
        body = ies[pos+2:end]
        if kind == 61:
            if len(body) != 22 or body[0] != ch:
                return None, None
            side, wide = body[1] & 3, body[1] & 4
            if (not wide and side == 0):
                hints.append((20, 2407 + ch*5))
            elif wide and ((side == 1 and ch+4 <= 13) or (side == 3 and ch-4 >= 1)):
                hints.append((40, 2407 + ch*5 + (10 if side == 1 else -10)))
            else:
                return None, None
        pos = end
    return hints[0] if len(hints) == 1 else (None, None)


def parse_bss(blob, selected, now):
    if len(blob) < 8:
        raise ValueError('incomplete WLAN cache')
    count = int.from_bytes(blob[4:8], 'little')
    size = C.sizeof(Bss)
    if int.from_bytes(blob[:4], 'little') != len(blob) or 8 + count*size > len(blob):
        raise ValueError('invalid WLAN cache')
    own, neighbors, stamps = [], {}, []
    for i in range(count):
        off = 8 + i*size
        row = Bss.from_buffer_copy(blob, off)
        khz = row.frequency
        if not (2412000 <= khz <= 2472000 and (khz-2407000) % 5000 == 0):
            continue
        ch = (khz-2407000)//5000
        stamp = int(row.host_timestamp)
        other = bytes(row.mac)
        if other == selected:
            start = off + row.ie_offset
            end = start + row.ie_size
            ies = (blob[start:end] if row.ie_size and row.ie_size <= 2324 and
                   start >= 8 + count*size and end <= len(blob) else b'')
            width, center = ht_width(ies, ch)
            own.append((ch, width, center))
        else:
            if not (0 <= row.quality <= 100) or row.type != 1:
                continue
            existing = neighbors.get(other)
            if not existing or stamp > existing[0]:
                neighbors[other] = (stamp, ch, int(row.quality))
        stamps.append(stamp)
    if len(own) != 1:
        raise ValueError('active 2.4 GHz access point not uniquely identified')
    marker = min(stamps) if stamps else 0
    age = now - (marker / 1e7 - 11644473600) if marker else float('inf')
    return own[0], [(v[1], v[2]) for v in neighbors.values()], marker, age


def _check(code):
    if code == 5:
        raise ValueError('Windows denied Wi-Fi access; check Location permission for desktop apps')
    if code:
        raise ValueError(f'Windows WLAN API error {code}')


@contextlib.contextmanager
def _wlan():
    if os.name != 'nt':
        raise ValueError('Windows only')
    dll = C.WinDLL('wlanapi.dll', winmode=0x800)
    def sig(name, *args):
        f = getattr(dll, name)
        f.argtypes, f.restype = list(args), U32
    sig('WlanOpenHandle', U32, P, C.POINTER(U32), C.POINTER(P))
    sig('WlanCloseHandle', P, P)
    sig('WlanEnumInterfaces', P, P, C.POINTER(P))
    sig('WlanGetNetworkBssList', P, P, P, U32, I32, P, C.POINTER(P))
    sig('WlanQueryInterface', P, P, U32, P, C.POINTER(U32), C.POINTER(P), P)
    dll.WlanFreeMemory.argtypes, dll.WlanFreeMemory.restype = [P], None
    h, version = P(), U32()
    _check(dll.WlanOpenHandle(2, None, C.byref(version), C.byref(h)))
    try:
        yield dll, h
    finally:
        dll.WlanCloseHandle(h, None)


def snapshot(interface=None):
    """Select the sole connected Wi-Fi interface (or the explicit GUID)."""
    with _wlan() as (dll, h):
        p = P()
        _check(dll.WlanEnumInterfaces(h, None, C.byref(p)))
        try:
            n = U32.from_address(p.value).value
            if n > 1024:
                raise ValueError('invalid interface count')
            id_filter = str(uuid.UUID(interface)) if interface else None
            ids = []
            for i in range(n):
                item = Interface.from_address(p.value+8+i*C.sizeof(Interface))
                uid = uuid.UUID(bytes_le=bytes(item.guid))
                if item.state == 1 and (not id_filter or str(uid) == id_filter):
                    ids.append(uid)
            if len(ids) != 1:
                raise ValueError('select one connected Wi-Fi adapter with --interface GUID')
            guid = GUID.from_buffer_copy(ids[0].bytes_le)
        finally:
            dll.WlanFreeMemory(p)
        length, p = U32(), P()
        _check(dll.WlanQueryInterface(h, C.byref(guid), 7, None, C.byref(length), C.byref(p), None))
        try:
            if length.value < C.sizeof(Connection):
                raise ValueError('WLAN connection data incomplete')
            row = Connection.from_address(p.value)
            if row.state != 1 or row.association.bss_type != 1:
                raise ValueError('Wi-Fi not connected to an infrastructure AP')
            selected = bytes(row.association.mac)
        finally:
            dll.WlanFreeMemory(p)
        p = P()
        _check(dll.WlanGetNetworkBssList(h, C.byref(guid), None, 3, False, None, C.byref(p)))
        try:
            size = U32.from_address(p.value).value
            if not 8 <= size <= 32*1024*1024:
                raise ValueError('invalid WLAN cache size')
            own, neighbors, marker, age = parse_bss(C.string_at(p.value, size), selected, time.time())
        finally:
            dll.WlanFreeMemory(p)
    ref = (str(ids[0]), selected.hex(':'), *own)
    return ref, neighbors, marker, age


# All PowerShell is static: no user text is interpolated into a command.
_PS = r"""
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$id=[guid]$env:WIFI_ADVISOR_IFACE
$a=@(Get-NetAdapter | Where-Object { $_.InterfaceGuid -and ([guid]$_.InterfaceGuid -eq $id) })
if ($a.Count -ne 1 -or $a[0].Status -ne 'Up') { throw 'adapter' }
$idx=$a[0].ifIndex
function Gateway {
  $cfg=Get-NetIPConfiguration -InterfaceIndex $idx
  $gw=@($cfg.IPv4DefaultGateway | ForEach-Object {$_.NextHop} | Sort-Object -Unique)
  if($gw.Count -ne 1) {throw 'gateway'}
  $route=@(Find-NetRoute -RemoteIPAddress $gw[0])
  if($route.Count -lt 1 -or @($route | Where-Object {$_.InterfaceIndex -ne $idx}).Count -ne 0){throw 'route'}
  return [string]$gw[0]
}
$gw=Gateway
$r=@()
if ($env:WIFI_ADVISOR_PING -eq 'yes') {
  $p=New-Object System.Net.NetworkInformation.Ping
  try {
    for ($i=0;$i -lt 12;$i++) {
      $reply=$p.Send($gw,1000)
      if($reply.Status -eq [System.Net.NetworkInformation.IPStatus]::Success){$r+=[int]$reply.RoundtripTime}
      if($i -lt 11){Start-Sleep -Milliseconds 250}
    }
  } finally {$p.Dispose()}
  if((Gateway) -ne $gw){throw 'route changed'}
}
@{gateway=$gw;rtt=@($r)} | ConvertTo-Json -Compress
"""


def gateway_ping(dev, do_ping=True):
    env = {**os.environ, 'WIFI_ADVISOR_IFACE':str(uuid.UUID(dev)),
           'WIFI_ADVISOR_PING':'yes' if do_ping else 'no'}
    encoded = base64.b64encode(_PS.encode('utf-16le')).decode('ascii')
    binary = os.path.join(os.environ['SystemRoot'], 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    proc = subprocess.run([binary, '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                          timeout=32, capture_output=True, env=env)
    if proc.returncode:
        raise ValueError('cannot confirm local IPv4 route through the selected Wi-Fi adapter')
    data = json.loads(proc.stdout.decode('utf-8-sig'))
    gw = str(ipaddress.IPv4Address(data['gateway']))
    rtt = data['rtt']
    if not isinstance(rtt, list) or len(rtt)>12 or not all(type(v) is int and v >= 0 for v in rtt):
        raise ValueError('invalid gateway measurement')
    return gw, statistics.mean(rtt) if rtt else None, (12-len(rtt))*100/12
