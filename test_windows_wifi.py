"""Synthetic ABI, input parsing, freshness and Windows CLI/JSON tests; no OS/network."""
import contextlib
import ctypes
import io
import json
from pathlib import Path
import runpy
import struct
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import windows_wifi as win


APP = runpy.run_path(str(Path(__file__).with_name('wifi-advisor.py')))
OWN = bytes([2,0,0,0,0,1])
NEIGH = bytes([2,0,0,0,0,2])
NOW=1700000000
FILETIME_BASE=11644473600


def bss_blob(rows):
    n=len(rows)
    off=8+n*ctypes.sizeof(win.Bss)
    fixed, tail=bytearray(), bytearray()
    for i,(mac,ch,stamp,ies) in enumerate(rows):
        r=win.Bss(type=1,frequency=(2407+ch*5)*1000,quality=70,
                  host_timestamp=(FILETIME_BASE+stamp)*10000000)
        r.mac[:]=mac
        r.ie_offset=off+len(tail)-8-i*ctypes.sizeof(win.Bss)
        r.ie_size=len(ies)
        fixed.extend(bytes(r));tail.extend(ies)
    return struct.pack('<II',off+len(tail),n)+fixed+tail


def ht(ch,flags=0):
    return bytes([61,22,ch,flags])+bytes(20)


class WindowsWlan(unittest.TestCase):
    def test_native_layout_follows_wlanapi_h(self):
        self.assertEqual(ctypes.sizeof(win.Interface),532)
        self.assertEqual(ctypes.sizeof(win.Connection),604)
        self.assertEqual((win.Bss.host_timestamp.offset,win.Bss.ie_size.offset,ctypes.sizeof(win.Bss)),(80,356,360))

    def test_cache_width_channel_min_age(self):
        data=bss_blob([(OWN,1,NOW-1,ht(1)),(NEIGH,2,NOW-17,b'')])
        own,neighbors,stamp,age=win.parse_bss(data,OWN,NOW)
        self.assertEqual(own,(1,20,2412));self.assertEqual(neighbors,[(2,70)])
        self.assertEqual(age,17);self.assertEqual(stamp,(NOW-17+FILETIME_BASE)*10000000)

    def test_40mhz_offsets_and_bad_ht(self):
        self.assertEqual(win.ht_width(ht(6,5),6),(40,2447))
        self.assertEqual(win.ht_width(ht(6,7),6),(40,2427))
        for ies in (b'',ht(6)[:-1],ht(6)+ht(6),ht(1),ht(6,6),b'\x00'):
            self.assertEqual(win.ht_width(ies,6),(None,None))

    def test_incomplete_or_duplicate_active_record(self):
        with self.assertRaises(ValueError): win.parse_bss(b'bad',OWN,NOW)
        with self.assertRaises(ValueError): win.parse_bss(bss_blob([(OWN,1,NOW,b''),(OWN,1,NOW,b'')]),OWN,NOW)
        data=bytearray(bss_blob([(OWN,1,NOW,ht(1))]))
        struct.pack_into('<I',data,8+win.Bss.ie_offset.offset,0xffffffff)
        self.assertEqual(win.parse_bss(data,OWN,NOW)[0],(1,None,None))

    def test_windows_measure_privacy_unknown_width(self):
        ref=('aaaaaaaa-1111-2222-3333-444444444444','02:00:00:00:00:01',6,None,None)
        for ctrl in (False,True):
            args=SimpleNamespace(interface=None,json=True,controller_json=ctrl,loss=10,latency=30)
            out=io.StringIO()
            with patch('sys.platform','win32'),patch.object(win,'snapshot',return_value=(ref,[(2,70)],7,12)),patch.object(win,'gateway_ping',return_value=('192.168.50.1',34.2,0)),contextlib.redirect_stdout(out):
                APP['measure'](args,APP['Guard']())
            data=json.loads(out.getvalue());self.assertIsNone(data['recommendation'])
            self.assertIsNone(data['width']);self.assertEqual(data['avg_ms'],34.2)
            for k in ('interface','bssid','gateway'): self.assertEqual(k in data,ctrl)

    def test_linux_default_route_bound_to_wifi(self):
        fn=APP['route_matches']
        with patch.dict(fn.__globals__,run=lambda *args:json.dumps([{'dev':'eth-demo'}])):
            self.assertFalse(fn('wifi-demo','192.168.50.1'))
        with patch.dict(fn.__globals__,run=lambda *args:json.dumps([{'dev':'wifi-demo'}])):
            self.assertTrue(fn('wifi-demo','192.168.50.1'))


if __name__=='__main__': unittest.main()
