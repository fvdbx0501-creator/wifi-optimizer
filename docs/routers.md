# Other routers: advice first, settings second

The advisor measures the link **from the computer using it**. It does not need
router credentials to do that. On most routers the last step is manual: use
a fresh recommendation to change the channel of the **2.4 GHz** radio you
actually measured. This project does not discover admin accounts, try default
passwords or upload a router configuration.

| Router / firmware | What you can do |
| --- | --- |
| Unknown model, ISP-supplied router | Use read-only advice. If the owner’s local admin panel offers separate 2.4 GHz channel/width controls, change those manually. If settings are locked, stay in advisor mode. |
| TP-Link Archer, stock firmware | Manual. For example, on [Archer AX73 V1](https://www.tp-link.com/us/user-guides/archer-ax73_v1/chapter-6-wireless-settings), look under **Wireless** or **Advanced → Wireless → Wireless Settings**, select the 2.4 GHz radio and its **Channel / Channel Width**. Layout varies by model. |
| ASUSWRT | Manual. In the local Web GUI, open **Wireless → General**, select the 2.4 GHz band and inspect **Control Channel / Channel bandwidth**. See ASUS guides for [channel](https://www.asus.com/support/faq/1011432/) and [width](https://www.asus.com/us/support/faq/1011431/). |
| OpenWrt | Manual through LuCI, or use the **offline plan generator** below. No automatic apply. |
| Huawei HG8245T | Optional guarded controller for a specific admin form. See the [English README](../README.en.md) or [русская инструкция](../README.md); other Huawei models/firmwares aren't automatically compatible. |

A manually applied radio change can interrupt everyone using that radio. Check
that no one is on a call or in an online game. Prefer a wired admin connection
and note the old settings. On a mesh, repeater, Wi-Fi uplink or shared AP, let
the person managing that setup handle changes. Do **not** disable Smart
Connect, change region or edit WAN, IPTV, security or credentials just to reveal
a missing control. After reconnecting, compare several gateway latency **and**
loss samples under similar load; restore the old settings if things get worse.

## OpenWrt: generate a local plan

**Example you can run without a router** (from the repository root):

```sh
python3 routers/openwrt-plan.py --snapshot examples/openwrt-radio0.txt --radio radio0 --channel 11 --width 20
```

On Windows use `py -3` in place of `python3`. The output is JSON with
`changes`, `proposed_uci_set` and `restore_uci_set`. In the synthetic example it
proposes channel **1 → 11** and **HE40 → HE20**. These are example numbers,
not recommendations for your home. There are no SSH, HTTP, commit or reload
operations in this program. It is not a watcher. Do not pipe its output to a
shell. A no-op returns an empty `changes` object.

**For your own radio:**

1. In LuCI, find the 2.4 GHz radio under **Network → Wireless**. Radio numbering
   varies; never assume the first radio is 2.4 GHz. Write down its current
   settings and the correct **named** UCI device section. If unsure, stop.
2. If you already administer this router through its local shell, you may print
   only the six relevant fields. Replace `radio0` with that exact radio name.
   These are reads, not changes. (Users without shell access can use LuCI alone.)
   ```sh
   r=radio0
   section=$(uci -q get "wireless.$r") && printf "wireless.%s=%s\n" "$r" "$section"
   for k in type band channel htmode disabled; do
     v=$(uci -q get "wireless.$r.$k") && printf "wireless.%s.%s='%s'\n" "$r" "$k" "$v"
   done
   ```
3. On your computer, paste **only those lines** into a local text file, e.g.
   `my-radio.txt`. Do not export the full wireless config: it may contain
   Wi-Fi keys. Do not post the snapshot in public issues. Supply this file
   instead of `examples/openwrt-radio0.txt`, the matching `--radio`, and the
   actual recommended channel. If narrowing from 40 to 20 MHz is appropriate,
   add `--width 20`. Omit width to leave it untouched. The planner refuses a
   40 MHz channel move without explicit narrowing; manually evaluate any wide
   channel plan.
4. Review the before/after values and recheck that the live values haven't
   changed. For a manual trial, change only those two fields on that radio in
   LuCI, review pending edits (**no unrelated changes**), apply when safe, and
   verify after reconnecting. If needed, put the original values back in LuCI.
   The restore list reflects the input snapshot, **not** an automatic rollback.

Supported input matches the OpenWrt [radio configuration
example](https://lxr.openwrt.org/source/netifd/config/wireless) and uses the
standard [UCI command-line interface](https://git.openwrt.org/project/uci/tree/cli.c).
The helper requires a `wifi-device` / `mac80211` section with explicit band
`2g`, a known channel (or `auto`) and `HT`, `HE` or `EHT` at 20 or 40 MHz.
It preserves the Wi-Fi generation, proposes only channels 1, 6 or 11,
and never raises channel width. It does not test your local radio regulations
or hardware, old `hwmode`-only configs, unusual UCI layouts, 5/6 GHz or
firmware-specific apply behavior. The planner is fixture-tested, not tested
on a live OpenWrt appliance.

### Коротко по-русски

**TP-Link и ASUS:** запускай монитор как обычно, а канал меняй вручную в
настройках нужной сети 2,4 ГГц. Названия разделов и ссылки на инструкции
производителей есть в таблице выше. Монитор не получает пароль от роутера.
Если в панели нет настройки канала, оставь режим рекомендаций; не надо
отключать Smart Connect или менять регион наугад.

**OpenWrt:** пример выше работает на любом ПК без подключения к роутеру.
Помощник выводит, какие значения поменялись бы и как вернуть исходные.
Он сам ничего не применяет. Для своей сети используй только параметры
выбранного радио, а не весь конфиг: в нём может быть ключ Wi-Fi. Сверь значения
в LuCI, сохрани прежние и заранее предупреди тех, кто подключён. Команды
из JSON запускать для пробного просмотра не нужно.
