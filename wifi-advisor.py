#!/usr/bin/env python3
"""Wi-Fi Optimizer: read-only local 2.4 GHz channel advisor for Linux and Windows."""
import argparse, ipaddress, json, math, os, re, statistics, subprocess, sys, time
from collections import Counter
from dataclasses import dataclass

def run(*args, allowed=(0,), timeout=12):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout,
                       env={**os.environ, 'LC_ALL': 'C'})
    if p.returncode not in allowed:
        raise ValueError(f'{args[0]}: {p.returncode}')
    return p.stdout

def current(dev):
    s = run('iw', 'dev', dev, 'info')
    m = re.search(r'channel (\d+) \((\d+) MHz\), width: (\d+) MHz, center1: (\d+) MHz',s)
    if not m or not (2400 < int(m[2]) < 2500):
        raise ValueError('нет подтверждённого соединения 2,4 ГГц')
    ch,f,width,center = map(int, m.groups())
    if width not in (20,40) or not 1<=ch<=13: raise ValueError('неизвестная ширина или канал')
    ap = re.search(r'Connected to ([0-9a-fA-F:]{17})',run('iw','dev',dev,'link'))
    if not ap: raise ValueError('нет связи с точкой')
    return (dev,ap[1],ch,width,center)

def snapshot(dev):
    path = run('nmcli','-g','GENERAL.DBUS-PATH','device','show',dev).strip()
    raw=run('busctl','--system','get-property','org.freedesktop.NetworkManager',path,
            'org.freedesktop.NetworkManager.Device.Wireless','LastScan').split()
    scan = int(raw[-1]) if raw else -1
    rows = run('nmcli','-t','-f','IN-USE,CHAN,FREQ,SIGNAL','device','wifi','list','ifname',dev,'--rescan','no')
    local=[]; neigh=[]
    for row in rows.splitlines():
        mark,ch,f,sig=row.split(':')
        if 'MHz' not in f or not 2400<int(f.split()[0])<2500: continue
        c,q=int(ch),int(sig)
        if c not in range(1,14) or not 0<=q<=100: continue
        if mark.strip()=='*': local.append(c)
        else: neigh.append((c,q))
    return scan,local,neigh

def gateway(dev):
    routes=json.loads(run('ip','-j','-4','route','show','default','dev',dev))
    if not routes: raise ValueError('нет шлюза IPv4 через Wi-Fi')
    return str(ipaddress.IPv4Address(min(routes,key=lambda x:x.get('metric',0))['gateway']))

def latency(dev,gw):
    out=run('ping','-n','-I',dev,'-c','12','-i','0.25','-W','1',gw,allowed=(0,1))
    m=re.search(r'(\d+) packets transmitted, (\d+) received',out)
    if not m or int(m[1])!=12: raise ValueError('неполный замер задержки')
    rx=int(m[2])
    vals=[float(x) for x in re.findall(r'time[=<]([\d.]+)\s*ms',out)]
    if len(vals)!=rx: raise ValueError('несогласованный ответ ping')
    return (statistics.mean(vals) if vals else None, (12-rx)*100/12)

def score(c,width,neigh):
    # Heuristic only. 20-MHz neighbours; their actual width/airtime usually unavailable.
    return sum((sig/10)**2*max(0,min(20,(width+20)/2-abs(2407+ch*5-c)))/20 for ch,sig in neigh)

def rank(ref,neigh):
    _,_,ch,width,ctr=ref
    opts={c:score(2407+5*c,20,neigh) for c in (1,6,11)}
    best=min(opts,key=lambda c:(opts[c],c!=ch,abs(c-ch)))
    old=score(ctr,width,neigh)
    if not neigh or not (old-opts[best]>=3 and opts[best]<=old*0.7): return None,opts
    return (best,20),opts

@dataclass
class Guard:
    ref: tuple=()
    lastscan: int=-1
    previous: tuple=()
    count: int=0
    advised: float=-1e20
    def observe(self,ref,scan,age,candidate,bad,t):
        if ref!=self.ref:
            self.ref=ref; self.lastscan=-1; self.count=0; self.previous=()
        if not bad or not candidate or age<0 or age>300:
            self.count=0;self.previous=();return 'держать'
        if candidate!=self.previous:
            self.count=0;self.previous=candidate
        if scan>self.lastscan:
            self.count+=1;self.lastscan=scan
        if self.count<3: return f'наблюдать ({self.count}/3)'
        if t-self.advised<1800: return 'пауза рекомендаций 30 мин'
        self.advised=t;self.count=0
        return f'рекомендация: канал {candidate[0]}, ширина {candidate[1]} МГц; проверить вручную'

def linux_dev(selected):
    if selected:
        dev = selected
    else:
        devices=[r.split(':')[0] for r in run('nmcli','-t','-f','DEVICE,TYPE,STATE','device').splitlines()
                 if r.endswith(':wifi:connected')]
        if len(devices)!=1: raise ValueError('choose one connected Wi-Fi adapter with --interface')
        dev=devices[0]
    if not re.fullmatch(r'[a-zA-Z0-9_.][a-zA-Z0-9_.-]{0,14}', dev):
        raise ValueError('invalid Wi-Fi interface')
    return dev

def route_matches(dev,gw):
    routes=json.loads(run('ip','-j','-4','route','get',str(ipaddress.IPv4Address(gw))))
    return len(routes)==1 and routes[0].get('dev')==dev

def link_only(selected, need_ping):
    if sys.platform == 'win32':
        from windows_wifi import snapshot as win_snapshot, gateway_ping
        ref=win_snapshot(selected)[0]
        gw,avg,_=gateway_ping(ref[0],need_ping)
        alive=avg is not None
    else:
        dev=linux_dev(selected); ref=current(dev); gw=gateway(dev)
        if not route_matches(dev,gw): raise ValueError('system route to gateway is not selected Wi-Fi')
        alive=not need_ping or bool(re.search(r'1 packets transmitted, 1 received', run('ping','-n','-I',dev,'-c','1','-W','1',gw,allowed=(0,1))))
    return dict(interface=ref[0],bssid=ref[1],channel=ref[2],width=ref[3],gateway=gw,alive=alive)

def measure(args,g):
    if sys.platform == 'win32':
        from windows_wifi import snapshot as win_snapshot, gateway_ping
        started=time.monotonic()
        ref, neigh, scan, age = win_snapshot(args.interface)
        dev = ref[0]
        gw, avg, loss = gateway_ping(dev)
        if win_snapshot(dev)[0] != ref:
            raise ValueError('Wi-Fi changed during sample; try again')
        age += time.monotonic()-started
    else:
        dev = linux_dev(args.interface)
        ref=current(dev); scan,local,neigh=snapshot(dev); gw=gateway(dev)
        avg,loss=latency(dev,gw)
        if current(dev)!=ref or gateway(dev)!=gw or local!=[ref[2]]:
            raise ValueError('сеть менялась или кэш не совпал: повтори позже')
        age=time.clock_gettime(time.CLOCK_BOOTTIME)-scan/1000 if scan>=0 else float('inf')
    cand,opts=rank(ref,neigh) if ref[3] in (20,40) else (None,{})
    bad=(avg is None or avg>=args.latency or (loss>0 and loss>=args.loss))
    verdict=g.observe(ref,scan,age,cand,bad,time.monotonic())
    if args.json or args.controller_json:
        private=dict(interface=dev,bssid=ref[1],gateway=gw) if args.controller_json else {}
        print(json.dumps(dict(**private,channel=ref[2],width=ref[3],
          avg_ms=avg,loss_pct=loss,cache_age_s=round(age,1) if math.isfinite(age) else None,
          unhealthy=bad,overlap=opts,verdict=verdict,observed_at=time.time(),
          candidate=list(cand) if cand and bad and 0<=age<=300 else None,
          recommendation=list(cand) if cand and verdict.startswith('рекомендация:') else None),
          ensure_ascii=True,allow_nan=False),flush=True)
        return bad,dev,verdict.startswith("рекомендация:")
    print(f'Wi-Fi: канал {ref[2]}, ширина {str(ref[3])+" МГц" if ref[3] else "неизвестна"}; средний пинг до роутера {round(avg,1) if avg is not None else "нет ответа"} мс, потери {loss:.1f}%.')
    print('Соседи (канал:количество):',dict(sorted(Counter(c for c,_ in neigh).items())),
          '; возраст кэша:',f'{age:.0f} c' if math.isfinite(age) else 'неизвестно')
    print('Оценки перекрытия (меньше лучше; это не занятость эфира):', {c:round(s,1) for c,s in opts.items()})
    if age>300: print('Кэш устарел; рекомендовать смену нельзя.')
    print(verdict+'; настройки роутера не менялись.',flush=True)
    return bad,dev,verdict.startswith('рекомендация:')

def demo():
    """No OS calls: exercise the same decision rule with invented samples."""
    print('DEMO: synthetic data, no network requests / Демо без обращения к сети.')
    g=Guard()
    ref=('demo','fixture',1,20,2412)
    cand,_=rank(ref,[(2,70),(1,60)])
    for i,avg in enumerate((3,45,47,44)):
        bad=avg>=30
        print(f'{avg} ms / 0%: {g.observe(ref,i,2,cand,bad,i*60)}')
    return 0

def main():
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument('--watch',action='store_true',help='пауза между замерами 60 с; Ctrl+C для выхода');a.add_argument('--interface')
    a.add_argument('--json',action='store_true',help='machine-readable results, without SSID/BSSID/gateway')
    a.add_argument('--demo',action='store_true',help='offline example, no network access')
    a.add_argument('--controller-json',action='store_true',help=argparse.SUPPRESS)
    a.add_argument('--link-json',action='store_true',help=argparse.SUPPRESS)
    a.add_argument('--reach-json',action='store_true',help=argparse.SUPPRESS)
    a.add_argument('--interactive-json',action='store_true',help=argparse.SUPPRESS)
    a.add_argument('--scan-when-bad',action='store_true',help='разрешить редкий активный скан при проблемах (может вызвать короткие лаги)')
    a.add_argument('--latency',type=float,default=30,help='порог среднего пинга (мс, по умолчанию 30)')
    a.add_argument('--loss',type=float,default=10,help='порог потерь (%%, по умолчанию 10)')
    args=a.parse_args()
    if not (0<args.latency<60000 and 0<=args.loss<=100): a.error('некорректные пороги')
    if args.demo: return demo()
    if sys.platform not in ('linux','win32'): a.error('supported platforms: Windows and Linux')
    if args.link_json or args.reach_json:
        try: print(json.dumps(link_only(args.interface,args.reach_json)),flush=True);return 0
        except (OSError,ValueError,KeyError,subprocess.SubprocessError): return 1
    if args.interactive_json and not (args.controller_json and args.watch): a.error('interactive mode requires --json and --watch')
    if args.scan_when_bad and (not args.interactive_json or sys.platform != 'linux'):
        a.error('активные сканы доступны только через wifi-router-auto.cjs с проверкой активности')
    g=Guard()
    last_requested=-1e20
    consecutive_bad=0
    scan_dev=None
    while True:
        if args.interactive_json:
            line=sys.stdin.readline()
            if not line:return 0
            cmd=line.strip()
            if cmd=='reset':
                g=Guard();consecutive_bad=0;scan_dev=None
                print(json.dumps({'reset':True}),flush=True)
                continue
            if cmd=='scan':
                # Only on explicit request from the activity-gating parent, not
                # while measuring or while waiting for user approval.
                ran=False
                if args.scan_when_bad and scan_dev and time.monotonic()-last_requested>=180:
                    last_requested=time.monotonic()
                    try: run('nmcli','device','wifi','rescan','ifname',scan_dev)
                    except (OSError,ValueError,subprocess.SubprocessError):
                        print('Активный скан не удалось запросить; старые данные не разрешают смену.',file=sys.stderr)
                    else: ran=True
                scan_dev=None
                print(json.dumps({'scan_requested':ran}),flush=True)
                continue
            if cmd!='sample':continue
        scan_dev=None
        try:
            bad,dev,recommended=measure(args,g)
            consecutive_bad=consecutive_bad+1 if bad else 0
            if args.scan_when_bad and not recommended and consecutive_bad>=2:
                scan_dev=dev
        except (OSError,ValueError,KeyError,subprocess.SubprocessError) as e:
            print(f'Замер пропущен: {e}',file=sys.stderr);g.count=0;g.previous=();consecutive_bad=0
            if args.interactive_json:
                print(json.dumps({'skipped':True}),flush=True)
            if not args.watch: return 1
        if not args.watch: return 0
        if not args.interactive_json: time.sleep(60)
if __name__=='__main__':
    try: sys.exit(main())
    except KeyboardInterrupt: pass
