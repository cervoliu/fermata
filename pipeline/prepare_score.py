"""Prepare a deterministic partwise MusicXML score before reduction and alignment."""

import argparse
import hashlib
import io
import json
import os
import re
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from copy import deepcopy
from dataclasses import dataclass
from fractions import Fraction
from math import gcd
from pathlib import Path

from meter import CompiledMeasureGrid, compile_measure_grid, measure_span_quarters, pickup_ticks
from repeat_structure import load_musicxml_root
from score_roster import extract_score_roster
from xcheck_cards import classify_part

LIMIT = 50 * 1024 * 1024
CONTAINER = "META-INF/container.xml"
XML = (".musicxml", ".xml")
PUA = re.compile("[\ue000-\uf8ff]")
UNRENDERABLE_GLYPH = re.compile("[\ue000-\uf8ff\U000f0000-\U0010ffff\ufffd\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
UNITS = {chr(0xECA2 + i): name for i, name in enumerate("whole half half quarter quarter eighth eighth 16th".split())}
GLYPH = re.compile(r"([\ueca2-\ueca9])(\uecb7?)")
INK = {"", "#000", "#000000", "#ff000000", "black"}


class Failure(Exception):
    def __init__(self, message, code=3, diagnostics=None):
        super().__init__(message)
        self.code = code
        self.diagnostics = diagnostics or [{"message": message}]


def unpack(source):
    with zipfile.ZipFile(source) as z:
        entries = z.infolist()

        def clean(name):
            return name.replace("\\", "/").lstrip("/")

        def select(name):
            for key in (lambda s: s, clean, lambda s: clean(s).lower()):
                matches = [e for e in entries if key(e.filename) == key(name)]
                if len(matches) > 1:
                    raise ValueError(f"Ambiguous duplicate archive entry {name}")
                if matches:
                    return matches[0]
            return None

        def read(entry, limit):
            if entry.file_size > limit:
                raise ValueError(f"{entry.filename} exceeds size limit")
            with z.open(entry) as f:
                data = f.read(limit + 1)
            if len(data) > limit:
                raise ValueError("Oversized archive entry")
            return data

        container = select(CONTAINER)
        entry = None
        if container:
            doc = ET.fromstring(read(container, 1024 * 1024))
            paths = [e.get("full-path", "").strip() for e in doc.iter() if e.tag.split("}")[-1] == "rootfile"]
            if len(paths) > 1:
                raise ValueError("Ambiguous rootfiles")
            if paths and paths[0]:
                entry = select(paths[0])
        if entry is None:
            names = [
                e.filename
                for e in entries
                if clean(e.filename).lower().endswith(XML) and not clean(e.filename).lower().startswith("meta-inf/")
            ]
            if len(names) != 1:
                raise ValueError("Missing or ambiguous MusicXML rootfile")
            entry = select(names[0])
        return read(entry, LIMIT)


def pack(xml):
    buf = io.BytesIO()
    manifest = (
        b'<container><rootfiles><rootfile full-path="score.xml" '
        b'media-type="application/vnd.recordare.musicxml+xml"/></rootfiles></container>'
    )
    with zipfile.ZipFile(buf, "w") as z:
        for name, content in ((CONTAINER, manifest), ("score.xml", xml)):
            info = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            z.writestr(info, content, compress_type=zipfile.ZIP_DEFLATED)
    return buf.getvalue()


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(data)
            f.close()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def convert_words(dt):
    words = dt.findall("words")
    text = "".join(w.text or "" for w in words)
    notes = list(GLYPH.finditer(text))
    if not notes or len(notes) > 2 or len(words) != len(dt):
        return
    prefix = text[: notes[0].start()].rstrip()
    parens = prefix.endswith("(")
    if parens:
        prefix = prefix[:-1].rstrip()
    suffix = text[notes[-1].end() :].strip()
    if parens and suffix.endswith(")"):
        suffix = suffix[:-1].strip()
    metro = ET.Element("metronome", parentheses="yes" if parens else "no")
    for note in notes:
        ET.SubElement(metro, "beat-unit").text = UNITS[note[1]]
        if note[2]:
            ET.SubElement(metro, "beat-unit-dot")
    prose = ""
    if len(notes) == 1:
        bpm = re.fullmatch(r"=\s*(\d+(?:\.\d+)?)", suffix)
        if not bpm:
            return
        ET.SubElement(metro, "per-minute").text = bpm[1]
    else:
        if suffix:
            return
        prose = text[notes[0].end() : notes[1].start()].strip(" =\t\n")
    dt[:] = []
    if prefix:
        ET.SubElement(dt, "words", words[0].attrib).text = prefix + " "
    if prose:
        ET.SubElement(dt, "words", {"font-style": "italic"}).text = prose + " "
    return metro


def unbracket_metronome(d):
    """Drop the editorial brackets in words "Tempo [" + <metronome> + words "]".

    OpenScore brackets editorial metronome marks this way; Verovio gathers all words before
    the metronome and would print "Tempo []♪ = 80".
    """
    dts = d.findall("direction-type")
    for before, dt, after in zip(dts, dts[1:], dts[2:], strict=False):
        words = before.findall("words")
        if dt.find("metronome") is None or not words or len(after) != 1 or after[0].tag != "words":
            continue
        opening = (words[-1].text or "").rstrip()
        if not opening.endswith("[") or (after[0].text or "").strip() != "]":
            continue
        prefix = opening[:-1].rstrip()
        if prefix:
            words[-1].text = prefix + " "
        else:
            before.remove(words[-1])
        d.remove(after)


def discard(m, d):
    """Remove a direction but keep its playback as a measure-level <sound> at the same cursor."""
    sound = d.find("sound")
    if sound is not None and d.find("offset[@sound='yes']") is not None:
        raise Failure(
            "Hidden or empty direction plays back at an offset",
            diagnostics=[dict(measure=m.get("number"), sound=dict(sound.attrib))],
        )
    i = list(m).index(d)
    m.remove(d)
    if sound is not None:
        m.insert(i, sound)


def hygiene(m):
    # Hidden or coloured lyrics are analytical annotations (OpenScore), not sung text.
    for n in m.findall("note"):
        for lyric in n.findall("lyric"):
            if lyric.get("print-object") == "no" or any(
                e.get("color", "").strip().lower() not in INK for e in [lyric, *lyric.findall("text")]
            ):
                n.remove(lyric)
    for d in m.findall("direction"):
        if d.get("print-object") == "no":
            discard(m, d)
            continue
        unbracket_metronome(d)
        for dt in d.findall("direction-type"):
            for w in dt.findall("words"):
                if re.fullmatch(r"[\s.,_•·\-\ue000-\ueca1\uecaa-\uecb6\uecb8-\uf8ff]+", w.text or ""):
                    dt.remove(w)
            metro = convert_words(dt)
            if metro is not None:
                block = ET.Element("direction-type")
                block.append(metro)
                d.insert(list(d).index(dt) + 1, block)
            if not len(dt):
                d.remove(dt)
        if d.find("direction-type") is None:
            discard(m, d)


def reject_pua(el, pid=None, number=None):
    if el.tag == "part":
        pid = el.get("id")
    if el.tag == "measure":
        number = el.get("number")
    for text in (el.text, el.tail, *el.attrib.values()):
        match = UNRENDERABLE_GLYPH.search(text or "")
        if match:
            raise Failure(
                "Unrenderable or private-use character",
                diagnostics=[dict(partId=pid, measure=number, codepoint=f"U+{ord(match[0]):04X}", text=text)],
            )
    for child in el:
        reject_pua(child, pid, number)


def timeline(m, div):
    """Offsets and cursor positions in quarters. Backups rewind individual voices."""
    cursor = last = Fraction(0)
    for e in m:
        start = cursor
        if e.tag == "attributes":
            div = int(e.findtext("divisions", str(div)))
            if div <= 0:
                raise Failure("Invalid divisions")
        elif e.tag in ("note", "forward", "backup"):
            grace = e.find("grace") is not None
            dur = Fraction(0) if grace else Fraction(int(e.findtext("duration", "0")), div)
            if not grace and dur <= 0:
                raise Failure("Missing or nonpositive duration")
            if e.find("chord") is not None:
                start = last
            else:
                last = cursor
                cursor += -dur if e.tag == "backup" else dur
                # Match measure_span_quarters for rounded tuplets before a full-bar backup.
                cursor = max(Fraction(0), cursor)
            yield e, start, start + dur if e.tag == "note" else cursor, div
            continue
        yield e, start, cursor, div


def integer(value):
    if value.denominator != 1:
        raise Failure(f"Cannot represent {value} in local divisions")
    return str(int(value))


def offset(d, value, playback=False):
    old = d.find("offset")
    if old is not None:
        d.remove(old)
    if value:
        off = ET.Element("offset")
        if playback:
            off.set("sound", "yes")
        off.text = integer(value)
        d.insert(len(d.findall("direction-type")), off)


def rests(note, length, div):
    n = deepcopy(note)
    n.attrib.pop("id", None)
    n.find("rest").attrib.pop("measure", None)
    for child in list(n):
        if child.tag in ("type", "dot", "time-modification"):
            n.remove(child)
    pos = next((i for i, c in enumerate(n) if c.tag in ("staff", "beam", "notations", "lyric", "stem")), len(n))
    for power, name in enumerate("whole half quarter eighth 16th 32nd 64th 128th 256th 512th 1024th".split()):
        for dotted in (True, False):
            span = Fraction(6 if dotted else 4, 2**power)
            while length >= span and (span * div).denominator == 1:
                piece = deepcopy(n)
                piece.find("duration").text = integer(span * div)
                typ = ET.Element("type")
                typ.text = name
                piece.insert(pos, typ)
                if dotted:
                    piece.insert(pos + 1, ET.Element("dot"))
                yield piece
                length -= span
                # Fermatas, lyrics and the like belong to the first piece only.
                for c in n.findall("notations") + n.findall("lyric"):
                    n.remove(c)
    if length:
        raise Failure(f"Unnotatable rest remainder {length}")


def trim(m, cut):
    items = list(timeline(m, 1))
    m[:] = []
    for e, start, end, div in items:
        if e.tag in ("note", "backup", "forward"):
            if e.tag == "note" and start < cut and (e.find("rest") is None or e.find("grace") is not None):
                raise Failure("Trim crosses sounding or grace note")
            if e.tag == "note" and start >= cut:
                m.append(e)
                continue
            length = abs(max(end, cut) - max(start, cut))
            if not length:
                continue
            if e.tag == "note":
                m.extend(rests(e, length, div))
                continue
            e.find("duration").text = integer(length * div)
        elif e.tag == "direction":
            # Marks and playback before the cut collapse onto the new downbeat.
            delta = Fraction(e.findtext("offset", "0")) / div
            playback = e.find("offset[@sound='yes']") is not None
            offset(e, (max(start + delta, cut) - max(start, cut)) * div, playback)
        m.append(e)


def tempo(d):
    return d.find("sound[@tempo]") is not None or d.find("direction-type/metronome") is not None


def pure(d):
    return all(c.tag in ("words", "metronome") for c in d.findall("direction-type/*"))


def opening(bars, drop, cut):
    """Everything before the new start collapses onto it; of the tempos there, only the one in effect stays."""
    if not drop and not cut:
        return
    m = bars[drop]
    order = "footnote level divisions key time staves part-symbol instruments clef staff-details transpose for-part directive measure-style".split()
    attrs = {}
    for old in bars[:drop]:
        if any(n.find("rest") is None or n.find("grace") is not None for n in old.findall("note")):
            raise Failure("Dropped bar contains sounding or grace note")
        for c in old.findall("attributes/*"):
            if c.tag in ("divisions", "key", "time", "staves", "clef", "transpose"):
                attrs[c.tag, c.get("number", "1")] = c
    if drop:
        for p in m.findall("print"):
            for k in ("new-page", "new-system"):
                p.attrib.pop(k, None)
        idx = next((i for i, e in enumerate(m) if e.tag != "print"), len(m))
        if idx == len(m) or m[idx].tag != "attributes":
            m.insert(idx, ET.Element("attributes"))
        a = m[idx]
        for c in a:
            attrs.pop((c.tag, c.get("number", "1")), None)
        a.extend(attrs.values())
        a[:] = sorted(
            a, key=lambda e: (order.index(e.tag) if e.tag in order else len(order), int(e.get("number", "1")))
        )
    marks = [
        (start + Fraction(e.findtext("offset", "0")) / div, i, e)
        for i, (e, start, _, div) in enumerate(timeline(m, 1))
        if e.tag == "direction"
    ]
    dropped = [d for old in bars[:drop] for d in old.findall("direction")]
    lead = [e for at, _, e in sorted(marks) if at < cut]
    stale = [d for d in dropped + lead if tempo(d)]
    if stale and not any(at == cut and tempo(e) for at, _, e in marks):
        stale.pop()
    if cut:
        trim(m, cut)
    for d in lead:
        if d in stale:
            m.remove(d)
    carried = [d for d in dropped if d not in stale]
    for d in carried:
        offset(d, 0)
    idx = next((i for i, e in enumerate(m) if e.tag not in ("print", "attributes")), len(m))
    m[idx:idx] = carried


def visual(e):
    return (
        e.tag,
        " ".join((e.text or "").split()),
        tuple(
            (k, v)
            for k, v in sorted(e.items())
            if k not in {"default-x", "default-y", "relative-x", "relative-y", "id", "font-size"}
        ),
        tuple(map(visual, e)),
    )


@dataclass
class Mark:
    pid: str
    bar: ET.Element
    d: ET.Element
    onset: Fraction
    cursor: Fraction

    @property
    def playback(self):
        return self.onset if self.d.find("offset[@sound='yes']") is not None else self.cursor


def bpm(d):
    sound = d.find("sound[@tempo]")
    if sound is not None:
        return Fraction(sound.attrib["tempo"])
    metro = d.find("direction-type/metronome")
    if metro is not None:
        rate = metro.findtext("per-minute", "").strip()
        unit = metro.findtext("beat-unit")
        units = "whole half quarter eighth 16th 32nd 64th".split()
        if unit in units and re.fullmatch(r"\d+(?:\.\d+)?", rate):
            dots = len(metro.findall("beat-unit-dot"))
            return Fraction(rate) * Fraction(4, 2 ** units.index(unit)) * (2 - Fraction(1, 2**dots))
    return None


def merge(target, other):
    a, b = bpm(target.d), bpm(other.d)
    if a is not None and b is not None and a != b:
        raise Failure(f"Conflicting BPM at m.{target.bar.get('number')}: {a} vs {b}", 4)
    sound = other.d.find("sound")
    if sound is not None:
        current = target.d.find("sound")
        if current is None:
            if other.playback != target.cursor:
                if other.playback != target.onset:
                    raise Failure("Conflicting playback anchors", 4)
                target.d.find("offset").set("sound", "yes")
            target.d.append(sound)
        else:
            for key, value in sound.items():
                old = current.get(key)
                if old is not None and old != value and (key != "tempo" or Fraction(old) != Fraction(value)):
                    raise Failure(f"Conflicting {key} at m.{target.bar.get('number')}: {old} vs {value}", 4)
                current.set(key, value)
    other.bar.remove(other.d)


def label(d):
    return " ".join(" ".join(w.text or "" for w in d.findall("direction-type/words")).split())


def collect(m, pid, div, groups):
    seen = {}
    for d, start, _, unit in list(timeline(m, div)):
        if d.tag != "direction":
            continue
        children = d.findall("direction-type/*")
        if not children or any(c.tag not in ("words", "metronome", "dynamics") for c in children):
            continue
        onset = start + Fraction(d.findtext("offset", "0")) / unit
        mark = Mark(pid, m, d, onset, start)
        placement = d.get("placement", "")
        key = (onset, d.findtext("staff", "1"), placement, tuple(map(visual, children)))
        if key in seen:
            merge(seen[key], mark)
            continue
        seen[key] = mark
        text = label(d)
        if placement != "below" and text and pure(d):
            # Engravers split one mark into several <words> with spaces anywhere, so match without them.
            groups[int(m.attrib["number"]), onset, text.replace(" ", "")].append(mark)


def promote(bar, div, source, pid):
    d = deepcopy(source.d)
    d.set("placement", "above")
    for c in list(d):
        if c.tag in ("staff", "voice", "sound"):
            d.remove(c)
    index = 0
    for e in bar:
        if e.tag not in ("attributes", "print", "barline"):
            break
        if e.tag == "attributes":
            div = int(e.findtext("divisions", str(div)))
        index += 1
    # A lower part may use finer divisions. Scope the change to this direction.
    scale = (source.onset * div).denominator
    offset(d, source.onset * div * scale)
    ET.SubElement(d, "staff").text = "1"
    if scale == 1:
        bar.insert(index, d)
    else:

        def divisions(value):
            attr = ET.Element("attributes")
            ET.SubElement(attr, "divisions").text = str(value)
            return attr

        bar[index:index] = [divisions(div * scale), d, divisions(div)]
    return Mark(pid, bar, d, source.onset, Fraction(0))


def systems(root, groups, top, args):
    candidates = []
    roster = extract_score_roster(root, classify_part).part_by_id
    first = root.find("part").attrib["id"]
    for (number, onset, key), marks in groups.items():
        ids = list(dict.fromkeys(mark.pid for mark in marks))
        if len(ids) < 2:
            continue
        candidates.append(
            dict(
                measure=number,
                onset=str(onset),
                text=label(marks[0].d),
                partIds=ids,
                partNames=[roster[i].label if i in roster else i for i in ids],
                families=[roster[i].family if i in roster else "unknown" for i in ids],
                bold=any(w.get("font-weight") == "bold" for mark in marks for w in mark.d.iter("words")),
            )
        )
        upper = [x for x in marks if x.pid == first and x.d.findtext("staff", "1") == "1"]
        lower = [x for x in marks if x.pid != first]
        approved = key in {t.replace(" ", "") for t in args.approved.get(str(number), [])}
        target = next((x for x in upper if tempo(x.d)), None)
        if not target:
            if not approved or not lower:
                continue
            source = next((x for x in lower if tempo(x.d)), lower[0])
            target = upper[0] if upper else promote(top[number][0], top[number][1], source, first)
            target.d.set("placement", "above")
        for x in lower:
            merge(target, x)
        if not tempo(target.d):
            dt = ET.fromstring(
                '<direction-type><metronome print-object="no"><beat-unit>quarter</beat-unit><per-minute/></metronome></direction-type>'
            )
            target.d.insert(len(target.d.findall("direction-type")), dt)
    return candidates


TYPE_QUARTERS = {
    "long": Fraction(16),
    "breve": Fraction(8),
    "whole": Fraction(4),
    "half": Fraction(2),
    "quarter": Fraction(1),
    **{name: Fraction(1, 2 ** (i + 1)) for i, name in enumerate("eighth 16th 32nd 64th 128th 256th".split())},
}


def notated(n):
    """Exact tuplet note length in quarters, from <type>, dots and <time-modification>."""
    tm = n.find("time-modification")
    if tm is None or n.find("grace") is not None or n.findtext("type") not in TYPE_QUARTERS:
        return None
    dots = len(n.findall("dot"))
    return (
        TYPE_QUARTERS[n.findtext("type")]
        * (2 - Fraction(1, 2**dots))
        * int(tm.findtext("normal-notes"))
        / int(tm.findtext("actual-notes"))
    )


def exact_tuplets(part):
    """Undo exporter rounding of tuplets that are not representable in the part's divisions.

    MuseScore 3 exports 7- and 9-tuplets at divisions=480 with each note rounded to whole divisions,
    so bars drift by a few ticks. Raise the part's divisions until every such tuplet is exact and
    re-derive backups/forwards from the corrected voice positions.
    """
    pid = part.get("id")
    scale, div = 1, 1
    for m in part.findall("measure"):
        for e in m:
            if e.tag == "attributes" and e.find("divisions") is not None:
                div = int(e.findtext("divisions"))
            q = notated(e) if e.tag == "note" else None
            if q is not None and (q * div).denominator != 1 and abs(int(e.findtext("duration")) - q * div) < 1:
                scale = scale * (q * div).denominator // gcd(scale, (q * div).denominator)
    if scale == 1:
        return []
    fixes = []
    div = 1
    for m in part.findall("measure"):
        old = new = Fraction(0)  # voice cursor in scaled divisions, before and after the fix
        known = {Fraction(0): Fraction(0)}
        changed = 0
        for e in m:
            if e.tag == "attributes" and e.find("divisions") is not None:
                div = int(e.findtext("divisions"))
                e.find("divisions").text = str(div * scale)
                continue
            for off in e.iter("offset"):
                off.text = integer(Fraction(off.text) * scale)
            if e.tag not in ("note", "backup", "forward") or e.find("grace") is not None:
                continue
            dur = e.find("duration")
            old_d = int(dur.text) * scale
            if e.tag == "note":
                q = notated(e)
                exact = q * div * scale if q is not None else None
                new_d = exact if exact is not None and abs(exact - old_d) < scale else old_d
                changed += new_d != old_d
                dur.text = integer(new_d)
                if e.find("chord") is None:
                    old, new = old + old_d, new + new_d
                    known[old] = new
                continue
            target = old - old_d if e.tag == "backup" else old + old_d
            drift = abs(old - new)
            near = min(known, key=lambda p: abs(p - target))
            if not drift:
                new_target = new + target - old
            elif abs(near - target) <= drift:
                new_target = known[near]
            elif e.tag == "forward":
                new_target = new + old_d
            else:
                raise Failure(
                    "Backup lands between voice positions after tuplet correction",
                    diagnostics=[dict(partId=pid, measure=m.get("number"))],
                )
            dur.text = integer(abs(new_target - new))
            old, new = target, new_target
            known.setdefault(old, new)
        if changed:
            fixes.append(dict(partId=pid, measure=m.get("number"), notes=changed, divisionsScale=scale))
    return fixes


def one_line_percussion(part):
    """Engrave a single-staff part that holds one unpitched instrument on one line, like most sources do.

    Only a part under a percussion clef whose notes all sit at one display position qualifies, so
    nothing is lost. Its notes move onto the line (line 1 reads as E4 under a percussion clef) and its
    rests drop their five-line positions. A part with any <staff-details> is left as engraved.
    """
    attrs = list(part.iter("attributes"))
    notes = list(part.iter("note"))
    spots = {
        "pitch" if (u := n.find("unpitched")) is None else (u.findtext("display-step"), u.findtext("display-octave"))
        for n in notes
        if n.find("rest") is None
    }
    if (
        {c.findtext("sign") for a in attrs for c in a.findall("clef")} != {"percussion"}
        or len(spots) != 1
        or "pitch" in spots
        or any(a.findtext("staves", "1") != "1" or a.find("staff-details") is not None for a in attrs)
    ):
        return []
    a = next(a for a in attrs if a.find("clef") is not None)
    sd = ET.Element("staff-details")
    ET.SubElement(sd, "staff-lines").text = "1"
    a.insert(list(a).index(a.findall("clef")[-1]) + 1, sd)
    for n in notes:
        rest = n.find("rest")
        spot = rest if rest is not None else n.find("unpitched")
        spot[:] = []
        if rest is None:
            ET.SubElement(spot, "display-step").text = "E"
            ET.SubElement(spot, "display-octave").text = "4"
    return [part.get("id")]


def filler_rests(part):
    """Let the renderer place a voice's rests clear of another voice that plays on the same staff.

    Shared-staff divisi parts give each voice its own rests, which sources often pin to a mid-staff
    position where they collide with the other voice's notes and slurs (Mahler 6/II Cl. 2: whole rests
    in m.61-62, a quarter rest before voice 1's entry in m.63). In each bar, a voice's rests lose their
    positions when another voice on that staff sounds. Returns how many bars changed.
    """
    bars = 0
    for m in part.findall("measure"):
        staves = defaultdict(lambda: defaultdict(list))
        for n in m.findall("note"):
            staves[n.findtext("staff", "1")][n.findtext("voice", "1")].append(n)
        changed = False
        for voices in staves.values():
            sounding = {v for v, notes in voices.items() if any(n.find("rest") is None for n in notes)}
            for v, notes in voices.items():
                if sounding - {v}:
                    for r in (n.find("rest") for n in notes):
                        if r is not None:
                            changed |= len(r) > 0
                            r[:] = []  # <rest> holds only display-step and display-octave
        bars += changed
    return bars


def ticks(x):
    return int(x) if x.denominator == 1 else str(x)


def normalize(root, args, grid: CompiledMeasureGrid | None, *, replay=False):
    parts = root.findall("part")
    ids = [p.get("id") for p in parts]
    if root.tag != "score-partwise" or not parts or None in ids or len(set(ids)) != len(ids):
        raise Failure("Expected score-partwise with unique part IDs")
    drop = 0 if replay else args.drop_leading_bars
    cut = Fraction(0 if replay else args.trim_opening_ticks, 480)
    first = parts[0].findall("measure")
    if len(first) <= drop:
        raise Failure("No retained measures")
    pickup = args.pickup_ticks
    if pickup is None and grid:
        pickup = pickup_ticks(grid)
    start = (
        int(not pickup)
        if pickup is not None
        else int(not cut and first[drop].get("number") != "0" and first[drop].get("implicit") != "yes")
    )
    expected = list(grid.dur_ticks) if grid else []
    groups = defaultdict(list)
    top = {}
    errors = []
    tuplet_fixes = []
    one_line = []
    filler = {}
    for pi, part in enumerate(parts):
        tuplet_fixes += exact_tuplets(part)
        bars = part.findall("measure")
        pid = part.attrib["id"]
        for i, m in enumerate(bars):
            for a in m.findall("attributes"):
                for style in a.findall("measure-style"):
                    for mr in style.findall("multiple-rest"):
                        count = int(mr.text or "0")
                        if count < 1 or i + count > len(bars):
                            raise Failure(f"Missing physical bars for multiple-rest in {pid}")
                        style.remove(mr)
                    if not len(style):
                        a.remove(style)
            hygiene(m)
        if len(bars) > drop:
            opening(bars, drop, cut)
        for m in bars[:drop]:
            part.remove(m)
        one_line += one_line_percussion(part)
        if count := filler_rests(part):
            filler[pid] = count
        div = 1
        observed = []
        for number, m in enumerate(bars[drop:], start):
            m.set("number", str(number))
            if number == 0:
                m.set("implicit", "yes")
            else:
                m.attrib.pop("implicit", None)
            if pi == 0:
                top[number] = m, div
            collect(m, pid, div, groups)
            span, div, _ = measure_span_quarters(m, div)
            observed.append(ticks(span * 480))
        if not pi and not grid:
            expected = observed.copy()
            if pickup:
                expected[0] = pickup
        for i in range(max(len(observed), len(expected))):
            actual = observed[i] if i < len(observed) else None
            want = expected[i] if i < len(expected) else None
            if actual != want or actual == 0:
                errors.append(dict(partId=pid, measure=i + start, expectedTicks=want, observedTicks=actual))
    if errors:
        raise Failure("Measure duration or count mismatch", diagnostics=errors)
    reject_pua(root)
    return dict(
        parts=len(parts),
        measures=len(expected),
        tupletFixes=tuplet_fixes,
        oneLineParts=one_line,
        fillerRestBars=filler,
        candidates=systems(root, groups, top, args),
    )


def run(args):
    for path in (args.input, args.output):
        if path and path.suffix.lower() not in (*XML, ".mxl"):
            raise ValueError("Expected .mxl, .musicxml, or .xml")
    if not args.check and not args.output:
        raise ValueError("--output required unless --check")
    if min(args.drop_leading_bars, args.trim_opening_ticks, args.pickup_ticks or 0) < 0:
        raise ValueError("Negative bar or tick count")
    args.approved = json.loads(args.decisions.read_text()) if args.decisions else {}
    if not isinstance(args.approved, dict) or any(
        not k.isdecimal() or not isinstance(v, list) or not all(isinstance(s, str) for s in v)
        for k, v in args.approved.items()
    ):
        raise ValueError("Expected measure -> list of approved texts")
    grid = None
    if bool(args.work) != bool(args.movement_id):
        raise ValueError("--work and --movement-id go together")
    if args.work:
        work = json.loads((args.work / "work.json").read_text())
        meter = next((m.get("meter") for m in work.get("movements", []) if m.get("id") == args.movement_id), None)
        if not isinstance(meter, dict):
            raise ValueError(f"No meter for movement {args.movement_id}")
        grid = compile_measure_grid(meter)
        if args.pickup_ticks is not None and args.pickup_ticks != pickup_ticks(grid):
            raise ValueError("--pickup-ticks disagrees with work.json meter")
    if args.input.suffix.lower() == ".mxl":
        root = ET.fromstring(unpack(args.input))
    else:
        if args.input.stat().st_size > LIMIT:
            raise ValueError("XML exceeds size limit")
        root = load_musicxml_root(args.input)
    before = ET.tostring(root) if args.check else None
    result = normalize(root, args, grid)
    if args.check:
        if ET.tostring(root) != before:
            return dict(result, ok=False, diagnostics=[{"message": "Input requires canonicalization"}])
        return result
    xml = ET.tostring(root, encoding="utf-8", xml_declaration=True)
    if len(xml) > LIMIT:
        raise Failure("Canonical XML exceeds size limit")
    compressed = args.output.suffix.lower() == ".mxl"
    data = pack(xml) if compressed else xml
    checked = ET.fromstring(unpack(io.BytesIO(data)) if compressed else data)
    normalize(checked, args, grid, replay=True)
    second = ET.tostring(checked, encoding="utf-8", xml_declaration=True)
    if second != xml:
        raise Failure("Canonicalization is not idempotent")
    write(args.output, data)
    receipt = dict(
        input=dict(path=os.path.relpath(args.input, args.output.parent), sha256=sha256(args.input.read_bytes())),
        output=dict(sha256=sha256(data)),
        dropLeadingBars=args.drop_leading_bars,
        trimOpeningTicks=args.trim_opening_ticks,
        pickupTicks=args.pickup_ticks,
        decisions=args.approved,
    )
    write(receipt_path(args.output), (json.dumps(receipt, ensure_ascii=False, indent=2) + "\n").encode())
    return result


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def receipt_path(output):
    """`score/full.mxl` -> `score/full.prepare.json`: how to rebuild the canonical score from its source."""
    return output.with_name(output.name.split(".")[0] + ".prepare.json")


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def main(argv=None):
    p = Parser(description=__doc__, allow_abbrev=False)
    p.add_argument("--input", type=Path, required=True)
    p.add_argument("--output", type=Path)
    p.add_argument(
        "--check", action="store_true", help="Verify canonical input without writing. Changes required exit 1."
    )
    p.add_argument("--work", type=Path, help="Work bundle directory; verify bars against its work.json meter")
    p.add_argument("--movement-id")
    p.add_argument("--drop-leading-bars", type=int, default=0)
    p.add_argument("--trim-opening-ticks", type=int, default=0, help="Leading rest ticks to remove (480 per quarter)")
    p.add_argument("--pickup-ticks", type=int)
    p.add_argument("--decisions", type=Path, help="JSON mapping canonical measure numbers to approved text lists")
    p.add_argument("--json", action="store_true")
    argv = sys.argv[1:] if argv is None else argv
    try:
        summary = {"ok": True, "diagnostics": [], **run(p.parse_args(argv))}
        code = 0 if summary["ok"] else 1
    except Failure as exc:
        code = exc.code
        summary = dict(ok=False, error=str(exc), diagnostics=exc.diagnostics)
    except (
        OSError,
        ValueError,
        TypeError,
        ET.ParseError,
        zipfile.BadZipFile,
        RuntimeError,
        EOFError,
        ZeroDivisionError,
        LookupError,
    ) as exc:
        code = 2
        summary = dict(ok=False, diagnostics=[{"message": str(exc)}])
    print(
        json.dumps(summary, ensure_ascii=False, indent=None if "--json" in argv else 2),
        file=sys.stderr if code and "--json" not in argv else sys.stdout,
    )
    return code


if __name__ == "__main__":
    sys.exit(main())
