"""Exercise the command, then independently inspect MusicXML and both consumers."""

import json
import os
import shutil
import subprocess
import warnings
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

import pytest
from music21 import converter

import prepare_score as ps

ATTR = """<attributes><divisions>480</divisions><key><fifths>0</fifths></key>
<time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>"""


def rest(n=1920):
    return f'<note><rest measure="yes"/><duration>{n}</duration><voice>1</voice></note>'


def direction(content, extra="", placement="above"):
    return f'<direction placement="{placement}"><direction-type>{content}</direction-type>{extra}</direction>'


def score(*parts):
    roster = ""
    body = ""
    for i, bars in enumerate(parts, 1):
        roster += f'<score-part id="P{i}"><part-name>Violin {i}</part-name></score-part>'
        body += f'<part id="P{i}">'
        for j, bar in enumerate(bars, 1):
            body += f'<measure number="{j}">{ATTR if j == 1 else ""}{bar}</measure>'
        body += "</part>"
    return f'<score-partwise version="4.0"><part-list>{roster}</part-list>{body}</score-partwise>'


def invoke(capsys, source, output, *options, code=0):
    args = ["--input", str(source), "--json", *options]
    if output:
        args += ["--output", str(output)]
    result = ps.main(args)
    report = json.loads(capsys.readouterr().out)
    assert result == code, report
    return report


def process(tmp_path, capsys, xml, *options):
    source = tmp_path / "source.musicxml"
    source.write_text(xml)
    out = tmp_path / "result.xml"
    invoke(capsys, source, out, *options)
    return ET.parse(out).getroot()


def test_archive(tmp_path, capsys, monkeypatch):
    src, out, again = [tmp_path / f"{i}.mxl" for i in range(3)]
    with zipfile.ZipFile(src, "w") as z:
        z.writestr("decoy.xml", "bad")
        z.writestr(
            ps.CONTAINER,
            '<container xmlns="urn:test"><rootfiles><rootfile full-path="/Real.XML"/></rootfiles></container>',
        )
        z.writestr("real.xml", score([rest()]))
    invoke(capsys, src, out)
    invoke(capsys, out, again)
    assert out.read_bytes() == again.read_bytes()
    with zipfile.ZipFile(out) as z:
        assert z.namelist() == [ps.CONTAINER, "score.xml"]
        assert all(
            e.date_time == (2026, 1, 1, 0, 0, 0) and e.compress_type == zipfile.ZIP_DEFLATED for e in z.infolist()
        )
    with pytest.warns(UserWarning, match="Duplicate"):
        with zipfile.ZipFile(src, "a") as z:
            z.writestr("real.xml", "duplicate")
    invoke(capsys, src, out, code=2)
    original = zipfile.ZipFile.open
    monkeypatch.setattr(ps, "LIMIT", 20)
    monkeypatch.setattr(
        zipfile.ZipFile,
        "open",
        lambda z, e, *a, **kw: pytest.fail("inflated score") if e.filename == "score.xml" else original(z, e, *a, **kw),
    )
    invoke(capsys, out, again, code=2)


def test_opening(tmp_path, capsys):
    tempo = direction("<words>Andante</words>", '<sound tempo="80"/>')
    bar = (
        '<print new-page="yes" new-system="yes"/>'
        + rest(480)
        + direction("<words>dolce</words>", '<offset sound="no">120</offset><sound dynamics="45"/>')
        + rest(240)
    )
    bar += "<backup><duration>720</duration></backup>" + rest(720)
    xml = score([tempo + rest(), bar, rest()], [rest(), rest(720), rest()])
    root = process(
        tmp_path, capsys, xml, "--drop-leading-bars", "1", "--trim-opening-ticks", "480", "--pickup-ticks", "240"
    )
    for part in root.findall("part"):
        m, later = part.findall("measure")
        assert m.attrib == {"number": "0", "implicit": "yes"} and later.attrib == {"number": "1"}
        assert [e.tag for e in m.findall("attributes/*")] == ["divisions", "key", "time", "clef"]
        assert m.findall("note")[-1].findtext("type") == "eighth"
    m = root.findall("part/measure")[0]
    assert m.find("print[@new-system]") is None and m.find("print[@new-page]") is None
    assert m.findtext("backup/duration") == "240"
    assert m.find("direction/sound[@tempo='80']") is not None
    (dolce,) = [d for d in m.iter("direction") if d.findtext("direction-type/words") == "dolce"]
    assert dolce.findtext("offset") == "120" and dolce.find("offset[@sound]") is None
    assert dolce.find("sound[@dynamics='45']") is not None
    split = process(tmp_path, capsys, score([rest(1080)]), "--trim-opening-ticks", "480", "--pickup-ticks", "600")
    assert [t.text for t in split.iter("type")] == ["quarter", "16th"]


def test_opening_collapse(tmp_path, capsys):
    pp = direction("<dynamics><pp/></dynamics>", placement="below")
    slow = direction("<words>Andante</words>", '<sound tempo="20"/>')
    real = direction("<words>Allegro</words>", '<sound tempo="120"/>')
    # Marks on the trimmed beat survive; the bar without --pickup-ticks becomes m0.
    root = process(tmp_path, capsys, score([slow + pp + rest(480) + rest(1440), rest()]), "--trim-opening-ticks", "480")
    m = root.findall("part/measure")[0]
    assert m.get("number") == "0" and m.findtext("direction/direction-type/words") == "Andante"
    assert m.find("direction/direction-type/dynamics/pp") is not None and m.find("direction/offset") is None
    # A superseded tempo is dropped; text and dynamics from dropped bars carry over; junk keeps its playback.
    junk = direction("<words>.</words>", '<sound tempo="60"/>')
    xml = score([direction("<words>Sehr ruhig</words>") + slow + pp + rest(), rest(480) + real + rest(1440), junk + rest()])
    root = process(tmp_path, capsys, xml, "--drop-leading-bars", "1", "--trim-opening-ticks", "480")
    m0, m1 = root.findall("part/measure")
    assert [w.text for w in m0.iter("words")] == ["Sehr ruhig", "Allegro"]
    assert [s.get("tempo") for s in m0.iter("sound")] == ["120"] and m0.find(".//pp") is not None
    assert m1.find("sound[@tempo='60']") is not None and m1.find("direction") is None


@pytest.mark.parametrize(
    "flag,value,error", [("--trim-opening-ticks", "480", "Trim crosses"), ("--drop-leading-bars", "1", "Dropped bar")]
)
def test_no_grace_loss(tmp_path, capsys, flag, value, error):
    src = tmp_path / "in.xml"
    src.write_text(score(["<note><grace/><pitch><step>C</step><octave>4</octave></pitch></note>" + rest(), rest()]))
    assert error in invoke(capsys, src, tmp_path / "out.xml", flag, value, code=3)["error"]


def test_hygiene(tmp_path, capsys):
    note = rest().replace(
        "</note>",
        """<lyric color="#FF000000"><text>sing</text></lyric>
    <lyric color="red"><text>a</text></lyric><lyric><text color="red">b</text></lyric>
    <lyric print-object="no"><text>c</text></lyric></note>""",
    )
    f = "<dynamics><f/></dynamics>"
    bar = direction(f) + direction(f, '<sound dynamics="90"/>') + direction("<dynamics><fff/></dynamics>")
    bar += (
        direction("<words>..</words>")
        + direction("<words>\ue002</words>")
        + direction("<words>hidden</words>").replace("<direction ", '<direction print-object="no" ')
        # Same label entered twice at different sizes (Mahler 9/III m.59 "Btb.") is one mark.
        + direction('<words font-size="12">Btb.</words>')
        + direction("<words>Btb.</words>")
    )
    xml = score([bar + note, rest()]).replace(
        "</attributes>", "<measure-style><multiple-rest>2</multiple-rest></measure-style></attributes>"
    )
    root = process(tmp_path, capsys, xml)
    assert [t.text for t in root.iter("text")] == ["sing"]
    assert [d.tag for d in root.findall(".//dynamics/*")] == ["f", "fff"]
    assert root.find(".//sound[@dynamics='90']") is not None
    assert [w.text for w in root.iter("words")] == ["Btb."] and not root.findall(".//multiple-rest")


def consumers(path):
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        converter.parse(str(path), forceSource=True, storePickle=False)
    assert not caught
    package = Path(os.environ.get("VEROVIO_DIR", Path(__file__).resolve().parents[2] / "web/node_modules/verovio"))
    if not package.exists() or not shutil.which("node"):
        pytest.skip("Install web dependencies for Verovio WASM")
    script = r"""
import fs from 'node:fs'
const {default:create}=await import(process.argv[1]+'/dist/verovio-module.mjs')
const {VerovioToolkit}=await import(process.argv[1]+'/dist/verovio.mjs')
const tk=new VerovioToolkit(await create())
tk.setOptions({svgAdditionalAttribute:['tempo@staff'],breaks:'none',xmlIdSeed:1})
if(!tk.loadData(fs.readFileSync(process.argv[2],'utf8')))throw Error('load')
const svg=tk.renderToSVG(1)
const timemap=tk.renderToTimemap({includeRests:true,includeMeasures:true})
console.log(JSON.stringify({timemap,tempos:svg.match(/<g [^>]*class="tempo"[^>]*>/g),
embedsLeipzig:/@font-face\s*\{\s*font-family: 'Leipzig';\s*src: url\(data:.*base64/.test(svg)
  && /font-family="Leipzig"[^>]*>[\ue1d3-\ue1db]/.test(svg),
pua:/[\ueca2-\ueca9\uecb7]/.test(svg)}))
"""
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script, str(package), str(path)],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(result.stdout)


def test_metronomes(tmp_path, capsys):
    numeric = direction("<words>Allegro (\ueca5\uecb7 = 80)</words>")
    mixed = direction(
        "".join(
            f"<words>{s}</words>"
            for s in ["Molto adagio subito ", "(", "\ueca7", " wie im letzten Takte die ", "\ueca5", ")"]
        )
    )
    root = process(tmp_path, capsys, score([numeric + rest(), mixed + rest()]))
    a, b = root.findall(".//metronome")
    assert a.get("parentheses") == "yes" and a.findtext("per-minute") == "80" and a.find("beat-unit-dot") is not None
    assert [e.text for e in b] == ["eighth", "quarter"]
    assert [w.text for w in root.iter("words")] == ["Allegro ", "Molto adagio subito ", "wie im letzten Takte die "]
    assert not ps.PUA.search(ET.tostring(root, encoding="unicode"))
    render = consumers(tmp_path / "result.xml")
    assert len(render["tempos"]) == 2 and render["embedsLeipzig"] and not render["pua"]


def test_bracketed_metronome(tmp_path, capsys):
    metro = '<metronome parentheses="no"><beat-unit>eighth</beat-unit><per-minute>80</per-minute></metronome>'
    square = (
        '<direction placement="above"><direction-type><words font-weight="bold">Andante moderato [</words></direction-type>'
        f'<direction-type>{metro}</direction-type><direction-type><words font-weight="bold">]</words></direction-type>'
        '<sound tempo="40"/></direction>'
    )
    bare = f"<direction><direction-type><words>[</words></direction-type><direction-type>{metro}</direction-type><direction-type><words>]</words></direction-type></direction>"
    root = process(tmp_path, capsys, score([square + rest(), bare + rest()]))
    a, b = root.findall(".//direction")
    assert [c.tag for dt in a.findall("direction-type") for c in dt] == ["words", "metronome"]
    assert [(w.text, w.get("font-weight")) for w in a.iter("words")] == [("Andante moderato ", "bold")]
    assert [c.tag for dt in b.findall("direction-type") for c in dt] == ["metronome"]
    assert all(m.get("parentheses") == "no" for m in root.iter("metronome"))
    render = consumers(tmp_path / "result.xml")
    assert len(render["tempos"]) == 2


def test_promote(tmp_path, capsys):
    echo = direction('<words font-weight="bold">Lento</words>', "<offset>480</offset>")
    # Stable note IDs allow an exact timemap comparison across different XML trees.
    a, b, c = [rest().replace("<note>", f'<note id="rest{i}">') for i in range(3)]
    xml = score([a], [echo + b], [echo + c])
    src = tmp_path / "source.musicxml"
    src.write_text(xml)
    audit = invoke(capsys, src, None, "--check")
    (candidate,) = audit["candidates"]
    assert candidate["partIds"] == ["P2", "P3"] and candidate["bold"] and candidate["onset"] == "1"
    assert candidate["partNames"] == ["Violin 2", "Violin 3"] and len(candidate["families"]) == 2
    decisions = tmp_path / "decisions.json"
    decisions.write_text('{"1":["Lento"]}')
    root = process(tmp_path, capsys, xml, "--decisions", str(decisions))
    (mark,) = root.findall(".//direction")
    assert mark.findtext("staff") == "1" and mark.findtext("offset") == "480"
    assert mark.find("direction-type/metronome[@print-object='no']/per-minute") is not None
    before = consumers(src)
    after = consumers(tmp_path / "result.xml")
    assert len(after["tempos"]) == 1 and 'data-staff="1"' in after["tempos"][0]
    assert before["timemap"] == after["timemap"]


def test_authority(tmp_path, capsys):
    words = "<words>Langsam</words>"
    top = direction(words, '<sound tempo="60"/>')
    xml = score([top + rest()], [direction(words) + direction(words, placement="below") + rest()])
    root = process(tmp_path, capsys, xml)
    assert [d.get("placement") for d in root.iter("direction")] == ["above", "below"]
    src = tmp_path / "bad.xml"
    src.write_text(score([top + rest()], [direction(words, '<sound tempo="80"/>') + rest()]))
    invoke(capsys, src, None, "--check", code=4)


def test_failures(tmp_path, capsys):
    src = tmp_path / "bad.xml"
    out = tmp_path / "out.xml"
    src.write_text(score([rest(), rest()], [rest(400)]).replace("<divisions>480", "<divisions>7"))
    report = invoke(capsys, src, out, code=3)
    assert report["diagnostics"] == [
        dict(partId="P2", measure=1, expectedTicks="921600/7", observedTicks="192000/7"),
        dict(partId="P2", measure=2, expectedTicks="921600/7", observedTicks=None),
    ]
    assert not out.exists()
    src.write_text(score([direction("<words>bad\ue123</words>") + rest()]))
    assert invoke(capsys, src, out, code=3)["diagnostics"] == [
        dict(partId="P1", measure="1", codepoint="U+E123", text="bad\ue123")
    ]
    src.write_text(score([direction("<words>bad\ufffd</words>") + rest()]))
    assert invoke(capsys, src, out, code=3)["diagnostics"] == [
        dict(partId="P1", measure="1", codepoint="U+FFFD", text="bad\ufffd")
    ]
    # Standard Unicode musical symbols (e.g. U+1D113 caesura) are preserved for Noto Music fallback rendering
    root = process(tmp_path, capsys, score([direction("<words>1.3. a 2</words><words>\U0001d113</words>") + rest()]))
    assert [w.text for w in root.iter("words")] == ["1.3. a 2", "\U0001d113"]
    invoke(capsys, src, None, code=2)
    src.write_text(score([direction("<words>.</words>", '<offset sound="yes">480</offset><sound tempo="60"/>') + rest()]))
    assert "offset" in invoke(capsys, src, out, code=3)["error"]


@pytest.mark.parametrize(
    "work,movement", [("beethoven-sym2", "m1"), ("brahms-sym3", "m1"), ("brahms-sym4", "m2"), ("mahler-sym2", "m2")]
)
def test_corpus(tmp_path, capsys, work, movement):
    """Replaying each receipt from source.mxl rebuilds the committed full.mxl byte for byte."""
    base = Path.home() / "Music/fermata-works" / work
    score_dir = base / "movements" / movement / "score"
    if not (score_dir / "full.prepare.json").exists():
        pytest.skip("Private corpus unavailable")
    receipt = json.loads((score_dir / "full.prepare.json").read_text())
    args = ["--work", str(base), "--movement-id", movement]
    recipe = ["--drop-leading-bars", str(receipt["dropLeadingBars"])]
    recipe += ["--trim-opening-ticks", str(receipt["trimOpeningTicks"])]
    if receipt["pickupTicks"] is not None:
        recipe += ["--pickup-ticks", str(receipt["pickupTicks"])]
    if receipt["decisions"]:
        decisions = tmp_path / "decisions.json"
        decisions.write_text(json.dumps(receipt["decisions"]))
        recipe += ["--decisions", str(decisions)]
    out = tmp_path / "full.mxl"
    invoke(capsys, score_dir / receipt["input"]["path"], out, *args, *recipe)
    committed = (score_dir / "full.mxl").read_bytes()
    assert ps.sha256(out.read_bytes()) == receipt["output"]["sha256"] == ps.sha256(committed)
    invoke(capsys, score_dir / "full.mxl", None, "--check", *args)


def test_transfer_and_conflict(tmp_path, capsys):
    metro = "<metronome><beat-unit>half</beat-unit><per-minute>40</per-minute></metronome>"
    top = direction("<words>Ruhig</words>" + metro)
    lower = direction("<words>Ruhig</words>", '<sound tempo="80"/>')
    xml = score([top + rest()], [lower + rest()])
    root = process(tmp_path, capsys, xml)
    assert len(root.findall(".//direction")) == 1
    assert root.find("part/measure/direction/sound[@tempo='80']") is not None
    src = tmp_path / "conflict.xml"
    src.write_text(xml.replace('tempo="80"', 'tempo="90"'))
    invoke(capsys, src, None, "--check", code=4)
    # Same mark split into <words> with spaces in other places still merges (Mahler 9/IV m.126).
    split = direction("<words>Tempo I. </words><words>(breit)</words>")
    top = direction("<words>Tempo I.</words><words>(breit</words><words>)</words>", '<sound tempo="30"/>')
    root = process(tmp_path, capsys, score([top + rest()], [split + rest()]))
    assert len(root.findall(".//direction")) == 1


def test_fractional_promotion_preserves_divisions(tmp_path, capsys):
    echo = direction("<words>Breit</words>", "<offset>1</offset>")
    xml = score([rest(), rest()], [echo + rest(28), rest(28)], [echo + rest(28), rest(28)])
    xml = xml.replace("<divisions>480", "<divisions>7").replace("<divisions>7", "<divisions>480", 1)
    decisions = tmp_path / "decisions.json"
    decisions.write_text('{"1":["Breit"]}')
    root = process(tmp_path, capsys, xml, "--decisions", str(decisions))
    m = root.findall("part/measure")[0]
    (mark,) = [
        start + ps.Fraction(d.findtext("offset", "0")) / div
        for d, start, _, div in ps.timeline(m, 1)
        if d.tag == "direction"
    ]
    assert mark == ps.Fraction(1, 7)
    assert ps.measure_span_quarters(m, 1)[:2] == (4, 480)


def test_check_is_read_only(tmp_path, capsys):
    src = tmp_path / "source.xml"
    out = tmp_path / "untouched.xml"
    src.write_text(score([direction("<words>.</words>") + rest()]))
    out.write_text("unchanged")
    invoke(capsys, src, out, "--check", code=1)
    assert out.read_text() == "unchanged"
    src.write_text(score([rest()]))
    meter = dict(totalMeasures=1, numerator=3, denominator=4)
    (tmp_path / "work.json").write_text(json.dumps(dict(movements=[dict(id="m1", meter=meter)])))
    report = invoke(capsys, src, None, "--check", "--work", str(tmp_path), "--movement-id", "m1", code=3)
    assert report["diagnostics"] == [dict(partId="P1", measure=1, expectedTicks=1440, observedTicks=1920)]


def septuplet(dur=69, voice=1):
    tm = "<time-modification><actual-notes>7</actual-notes><normal-notes>4</normal-notes></time-modification>"
    return "".join(
        f"<note><pitch><step>C</step><octave>5</octave></pitch><duration>{dur}</duration>"
        f"<voice>{voice}</voice><type>16th</type>{tm}</note>"
        for _ in range(7)
    )


def test_rounded_tuplets_become_exact(tmp_path, capsys):
    # Bar 1: three quarters + a 16th septuplet rounded to 69 each (483 ticks), then a second voice
    # behind a backup of the rounded length. Bar 2 has no tuplet but must survive the new divisions.
    q = '<note><pitch><step>C</step><octave>5</octave></pitch><duration>480</duration><voice>1</voice><type>quarter</type></note>'
    bar1 = q * 3 + septuplet() + "<backup><duration>1923</duration></backup>" + rest().replace("1</voice>", "2</voice>")
    bar2 = rest()
    source = tmp_path / "source.musicxml"
    source.write_text(score([bar1, bar2]))
    out = tmp_path / "full.mxl"
    report = invoke(capsys, source, out)
    assert report["tupletFixes"] == [dict(partId="P1", measure="1", notes=7, divisionsScale=7)]
    root = ET.fromstring(ps.unpack(out))
    m1, m2 = root.findall("part/measure")
    assert m1.findtext("attributes/divisions") == "3360"
    assert {n.findtext("duration") for n in m1.findall("note") if n.find("time-modification") is not None} == {"480"}
    assert m1.findtext("backup/duration") == "13440"
    assert m2.findtext("note/duration") == str(1920 * 7)
    receipt = json.loads((tmp_path / "full.prepare.json").read_text())
    assert receipt["input"] == dict(path="source.musicxml", sha256=ps.sha256(source.read_bytes()))
    assert receipt["output"]["sha256"] == ps.sha256(out.read_bytes())
    assert receipt["dropLeadingBars"] == 0 and receipt["decisions"] == {}


def test_one_line_percussion(tmp_path, capsys):
    perc = ATTR.replace("<sign>G</sign><line>2</line>", "<sign>percussion</sign><line>2</line>")

    def hit(step="A", octave=4):
        return (
            f"<note><unpitched><display-step>{step}</display-step><display-octave>{octave}</display-octave></unpitched>"
            "<duration>480</duration><voice>1</voice><type>quarter</type><stem>up</stem></note>"
        )

    placed = rest(1440).replace(
        '<rest measure="yes"/>', "<rest><display-step>D</display-step><display-octave>5</display-octave></rest>"
    )
    pitched = "<note><pitch><step>C</step><octave>4</octave></pitch><duration>1920</duration><voice>1</voice></note>"
    two = hit() + hit("C", 5) + rest(960)
    xml = score([hit() + placed, rest()], [hit() + placed, rest()], [two, rest()], [pitched, rest()])
    xml = xml.replace(ATTR, perc, 3).replace(perc, ATTR, 1)  # P1 keeps a G clef; P2, P3 and P4 get percussion clefs
    source = tmp_path / "source.musicxml"
    source.write_text(xml)
    out = tmp_path / "full.mxl"
    assert invoke(capsys, source, out)["oneLineParts"] == ["P2"]
    root = ET.fromstring(ps.unpack(out))
    before = ET.fromstring(xml)
    p2 = root.findall("part")[1]
    assert [e.tag for e in p2.findall("measure/attributes/*")] == ["divisions", "key", "time", "clef", "staff-details"]
    assert p2.findtext("measure/attributes/staff-details/staff-lines") == "1"
    assert [(u.findtext("display-step"), u.findtext("display-octave")) for u in p2.iter("unpitched")] == [("E", "4")]
    assert all(not len(r) for r in p2.iter("rest"))
    # Everything else, including timing, is untouched.
    for i in (0, 2, 3):
        assert ET.tostring(root.findall("part")[i]) == ET.tostring(before.findall("part")[i])
    durations = [n.findtext("duration") for n in before.findall("part")[1].iter("note")]
    assert [n.findtext("duration") for n in p2.iter("note")] == durations
    # Already one-line: nothing to do.
    assert invoke(capsys, out, None, "--check")["oneLineParts"] == []


def test_filler_rests(tmp_path, capsys):
    def hush(voice, dur=1920, staff=1, at: str | None = "F"):
        spot = f"<display-step>{at}</display-step><display-octave>5</display-octave>" if at else ""
        return f"<note><rest>{spot}</rest><duration>{dur}</duration><voice>{voice}</voice><staff>{staff}</staff></note>"

    def play(voice, dur=1920, staff=1):
        pitch = "<pitch><step>B</step><octave>4</octave></pitch>"
        return f"<note>{pitch}<duration>{dur}</duration><voice>{voice}</voice><staff>{staff}</staff></note>"

    back = "<backup><duration>1920</duration></backup>"
    divisi = [
        hush(1) + back + play(2, 960) + play(2, 960),  # silent voice 1 over a playing voice 2: cleared
        hush(1),  # one voice: kept
        hush(1, 960) + play(1, 960) + back + play(2),  # Mahler 6/II m.63: rest before voice 1's entry: cleared
        hush(1) + back + hush(2, at="D"),  # nobody plays: kept
        hush(1, 960) + play(1, 960) + back + hush(2),  # only the rest's own voice plays: kept; silent voice 2: cleared
    ]
    grand = [
        play(1) + back + hush(5, staff=2),  # the playing voice is on the other staff: kept
        hush(1) + back + hush(5, 960, staff=2) + hush(5, 960, staff=2, at=None) + back + play(6, staff=2),
        rest(),
        rest(),
        rest(),
    ]
    head, p2 = score(divisi, grand).split('<part id="P2">')
    xml = head + '<part id="P2">' + p2.replace("<clef>", "<staves>2</staves><clef>")
    source = tmp_path / "source.musicxml"
    source.write_text(xml)
    out = tmp_path / "full.mxl"
    assert invoke(capsys, source, out)["fillerRestBars"] == {"P1": 3, "P2": 1}
    root = ET.fromstring(ps.unpack(out))

    def placed(part):
        return [[len(r) > 0 for r in m.iter("rest")] for m in root.findall("part")[part].findall("measure")]

    assert placed(0) == [[False], [True], [False], [True, True], [True, False]]
    assert placed(1) == [[True], [True, False, False], [False], [False], [False]]
    # Only the positions go; every rest and duration stays.
    durations = [n.findtext("duration") for n in ET.fromstring(xml).iter("note")]
    assert [n.findtext("duration") for n in root.iter("note")] == durations
    assert invoke(capsys, out, None, "--check")["fillerRestBars"] == {}
