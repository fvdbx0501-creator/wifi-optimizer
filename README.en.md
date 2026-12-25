# Wi-Fi Optimizer

[Русская инструкция](README.md) · [Other routers and OpenWrt](docs/routers.md) · [Security](SECURITY.md)

Early beta: start with read-only mode. Automatic changes and Windows hardware compatibility need real-world testing.

**Find out whether the Wi-Fi hop to your router is causing lag.** The advisor measures latency and packet loss to the **local gateway**, not a game server. It compares nearby 2.4 GHz channels and suggests a change only when poor measurements persist and a less crowded channel looks meaningfully better. You can try it without a router password. It does **not** make a slow internet plan faster.

## Download and start: read-only advisor

**[Download Wi-Fi Optimizer (ZIP)](https://github.com/fvdbx0501-creator/wifi-optimizer/archive/refs/heads/main.zip)**

Extract the ZIP (also available from **Code → Download ZIP**) to its own folder, and open a terminal **inside the extracted folder**. Or clone it using the URL under **Code**. Install [Python 3](https://www.python.org/downloads/) (3.10 or later). The advisor uses the standard library; no `pip install`, Node.js, router login or admin account is needed for the demo.

| | Linux terminal | Windows PowerShell |
|---|---|---|
| Offline demo, no radio or network used | `python3 wifi-advisor.py --demo` | `py -3 wifi-advisor.py --demo` |
| One real sample | `python3 wifi-advisor.py` | `py -3 wifi-advisor.py` |
| Keep measuring | `python3 wifi-advisor.py --watch` | `py -3 wifi-advisor.py --watch` |
| See options | `python3 wifi-advisor.py --help` | `py -3 wifi-advisor.py --help` |

The demo ends with `рекомендация: канал 6, ширина 20 МГц; проверить вручную`: **try channel 6 at 20 MHz manually**. That is a made-up example, not a reading from your router. In live output, `держать` means **keep**, and `наблюдать (1/3)` means **wait for more evidence**. For machine-readable output, add `--json`.

If Windows has `python` but not `py`, substitute `python` for `py -3` after checking `python --version`. **Ctrl+C** stops watching. Monitoring is not installed as a service; leave the terminal open.

- **Linux:** connect to 2.4 GHz Wi-Fi managed by NetworkManager. The live collector uses `nmcli`, `iw`, `ip` (iproute2), `ping` (iputils) and `busctl` (systemd). Install missing tools using your distribution's packages. If selection is ambiguous, find the connected Wi-Fi interface with `nmcli device status` and pass e.g. `--interface wlan0` (use your own name).
- **Windows:** use a connected Wi-Fi adapter, not Ethernet or a virtual adapter. Some Windows versions require location permission to read Wi-Fi scan details ([Microsoft explanation](https://learn.microsoft.com/en-us/windows/win32/nativewifi/wi-fi-access-location-changes)). If access is denied, check **Settings → Privacy & security → Location**. If you have more than one connected adapter, run `Get-NetAdapter | Format-Table Name,InterfaceGuid` and pass the Wi-Fi adapter GUID to `--interface`. Don't turn off security protections to make a reading work.
- **No recommendation?** That's normal on a healthy network. Missing, stale or ambiguous radio data should *not* be taken as permission to switch. Seeing one high ping is not a reason to interrupt everyone on the network.

## Reading the result

- **Gateway latency and loss** describe the connection between this PC and its router. If that looks good while games still lag, this tool has no evidence that a different Wi-Fi channel will help. Check the upstream connection, traffic load or game server separately.
- **Channel score** estimates signal overlap using visible access points, their channel and signal level; lower is better. It cannot measure airtime, hidden interference or your ISP's bandwidth. It compares **1, 6 and 11** on the 2.4 GHz band; it is not a tuner for 5/6 GHz.
- **Decision:** by default a poor sample means average gateway latency at least **30 ms** or packet loss at least **10%**. The advisor wants the same candidate across three poor observations with distinct fresh scan data. A switch must improve the estimated score by at least 30% and 3 points. It does not keep alternating channels: recommendations have a 30-minute cooldown.
- **Width:** on a crowded 2.4 GHz network the proposed width is **20 MHz**. The tool will not automatically widen to 40 MHz: a quiet-looking channel list is not proof of higher throughput. Stable connections are left alone.

For a different threshold, for example: `python3 wifi-advisor.py --watch --latency 40 --loss 10` (on Windows, use `py -3`). Thresholds apply to the **local** hop; they are not a target for gaming ping.

## What works with my router?

| Router / feature | What you can do |
|---|---|
| Any brand, compatible 2.4 GHz Wi-Fi client | Use the advisor without logging in. If it recommends a change, adjust the correct radio **manually** in the router's own UI. |
| OpenWrt and other models | See the [router guide](docs/routers.md). An OpenWrt plan is **not** a command executed on your router. |
| Huawei HG8245T, matching WLAN Advanced form | Optional browser controller below. Model name alone does not establish compatibility with every ISP firmware. |
| Unsupported firmware, locked ISP settings, mesh node not managing the radio | Stay in advisor mode. Do not select a similar-looking adapter or press a guessed Apply button. |

**Try an OpenWrt plan offline**, without connecting to a router:

```sh
python3 routers/openwrt-plan.py --snapshot examples/openwrt-radio0.txt --radio radio0 --channel 11 --width 20
```

On Windows use `py -3` instead of `python3`. The output shows the proposed and original settings using fictional sample data; nothing is applied. For real configurations, follow the [OpenWrt guide](docs/routers.md).

### Optional: control a compatible Huawei

Start this **only on a router you administer** and only when a brief Wi-Fi interruption is acceptable. Keep the original channel/width and an alternate way into the router. **All clients** of that radio may disconnect, not just this PC. There is no guaranteed automatic rollback.

1. Install Node.js 20+ with npm. From this folder, run `npm ci`, then install the project's browser (a separate download). To avoid removing browsers used by other Playwright projects, run:
   - Linux: `PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install chromium`
   - Windows PowerShell: `$env:PLAYWRIGHT_SKIP_BROWSER_GC='1'; npx playwright install chromium`

   On Linux, if the browser reports missing system libraries, follow [Playwright's browser setup](https://playwright.dev/docs/browsers).
2. In the following commands, **replace the example address** with the actual private IPv4 address and protocol of your Wi-Fi gateway. Use a numeric address, not a hostname. Use HTTPS if your router supports it. HTTP sends the login without transport encryption; do not use the management UI on an untrusted network. Do not put a username, password, path or query in the URL.
3. Start with **no writes**:
   ```sh
   node wifi-router-auto.cjs --router http://192.168.1.1 --dry-run
   ```
   In the temporary Chromium window, sign in yourself and open **WLAN → WLAN Advanced**. Return to the terminal and follow its prompts. Do **not** press Apply in the browser. The supported form has fixed channel and width, not **Auto**. Confirm that the reported Apply belongs to the channel/width section; stop if the form differs. A different login flow or a redirect can also cause a safe refusal.
4. The Windows controller calls `py -3` and needs Tk support for confirmation windows; `python` on its own is enough only for the read-only CLI. On Linux, install Zenity for desktop confirmation dialogs. Only after a successful check, enable the mode that **asks before every change**:
   ```sh
   node wifi-router-auto.cjs --router http://192.168.1.1 --auto --prompt-all
   ```
   Type `START` at the arming prompt to begin; it does not switch immediately. A “No”, a closed dialog or a 30-second timeout means no change. Keep the browser and terminal open; Ctrl+C stops the controller. A fresh login may be needed after a session expires.
5. On Linux, replacing `--prompt-all` with `--idle-auto` and typing `START-IDLE` trades some certainty for convenience: the controller may act without prompting when it detects no protected activity. Game and audio activity detection is **heuristic**; a silent call or unusual game may not be recognized. `--scan-when-bad` can briefly affect latency. Prefer `--prompt-all` during games, calls and remote sessions. The public version does not exempt GTA or other specific games from these precautions.

The controller verifies the result rather than repeatedly pressing Apply. If verification fails after a write, reconnect separately and restore the old channel and width manually. Do not disable your firewall or reset the router as a first step.

### Keeping the router session open

In controller mode, the session keepalive is enabled by default. About every two minutes while the original Wi-Fi link is still confirmed, the controller attempts a read-only refresh of the previously verified WLAN settings page, if it has a supported plain settings-page URL. It never uses Apply to keep the session alive. Use `--no-keepalive` if you do not want this. A router may still enforce a session timeout or reject the refresh. If the page can no longer be verified, **writes pause**; monitoring continues. Do not press Apply while recovering the session. If a nonstandard router login flow is blocked, stop with Ctrl+C and restart with manual login instead of weakening the guard. Re-enter the router in the same window and reopen WLAN Advanced when requested. A verified fresh form and new measurements are required before changes can resume; recommendations collected before expiration are discarded.

**Optional Linux login convenience:** routers with a supported HTTPS login form can use `--remember-login` in controller mode. This requires a local desktop, a working Secret Service keyring, `secret-tool` (part of libsecret or its tools package), and Zenity. For example, after checking your actual router's HTTPS origin in dry-run:

```sh
node wifi-router-auto.cjs --router https://192.168.1.1 --auto --prompt-all --remember-login
```

If the form is recognized, visually confirm it and type `TRUST-LOGIN` before signing in manually. Open WLAN Advanced and press Enter in the terminal. After the form check, type `SAVE` to open the local enrollment dialog, or press Enter to use an already saved entry. Then arm with `START` as usual. Skip the trust step if you do not want automatic login. To avoid repeated failures or account lockouts, at most one automatic re-login is attempted per run, and only against that exact sign-in form; this is not a universal Huawei login adapter. You enter credentials yourself in a local Zenity dialog with both credential fields masked; the utility does not extract them from your browser. The stored credentials are tied to the exact router origin and access point ID (BSSID). An access point's ID is not a cryptographic proof of identity. They stay in the system's configured Secret Service keyring; its security depends on the OS, configured keyring backend and lock state. They are not stored in the repository, a settings file, logs or shell arguments. If the keyring is unavailable, the login form is unfamiliar, or the original link is no longer confirmed, use manual login. Never bypass certificate errors. HTTP-only routers and Windows use manual login; keepalive does not guarantee permanent authentication. To remove an item, use the system keyring manager (e.g. Passwords and Keys or KWallet) and delete only the entry labelled `Wi-Fi Optimizer router login` for the intended router.

## Testing and contributing

**51 offline tests passed** before publication of this build. A real Linux setup confirmed gateway monitoring and local Huawei login. A physical channel change and operation on real Windows Wi-Fi hardware have **not** been verified. A successful offline test or CI run does not mean a real access point switched. Test a new setup in advisor/dry-run mode first.

The GitHub Actions workflow is configured to run offline tests on Linux and Windows without a Wi-Fi adapter. See **Actions → Offline tests** for the actual status of a commit.

From the project directory, `python -m unittest discover -v` runs the Python tests. With the optional browser dependencies installed, run `npm test`. These tests use synthetic data/pages rather than your router. To add a model, start with the [router guide](docs/routers.md); include a sanitized fixture, firmware family and how you verified readback. Never submit passwords, authentication tokens, browser profiles, router backups, SSIDs, MAC addresses or identifiable diagnostic logs.
