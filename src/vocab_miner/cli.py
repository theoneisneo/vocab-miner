"""Command line interface: uv run vm <command>."""
from __future__ import annotations

import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Annotated

import typer

from .config import ConfigError, load_config
from .ingest import SourceError, ingest
from .model import NO_STATS_TAG, read_jsonl
from .pipeline import Pipeline, corpus_files, names_path, read_names

app = typer.Typer(no_args_is_help=True, add_completion=False, help="Build vocabulary lists from your own material.")

@app.callback()
def _main() -> None:
    # Windows consoles default to a legacy code page; Japanese output needs UTF-8
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


RootOpt = Annotated[Path | None, typer.Option("--root", help="Project root containing config files.")]


def _config(root: Path | None):
    try:
        return load_config(root)
    except ConfigError as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(2)


@app.command()
def sources(root: RootOpt = None):
    """List configured sources."""
    cfg = _config(root)
    for b in cfg.sources():
        typer.echo(f"{b['id']:<30} {b['plugin']}")


@app.command(name="ingest")
def ingest_cmd(
    only: Annotated[list[str] | None, typer.Argument(help="Source ids to ingest (default: all).")] = None,
    root: RootOpt = None,
):
    """Run sources and write data/corpus/<source_id>.jsonl."""
    cfg = _config(root)
    try:
        results = ingest(cfg, only)
    except (ConfigError, SourceError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    for r in results:
        note = f", {len(r.no_stats_docs)} doc(s) excluded from stats" if r.no_stats_docs else ""
        typer.echo(f"{r.source_id}: {r.utterances} utterances in {r.docs} docs{note} -> {r.path}")


@app.command()
def stats(root: RootOpt = None):
    """Show utterance counts per corpus file."""
    cfg = _config(root)
    files = sorted(cfg.corpus_dir.rglob("*.jsonl")) if cfg.corpus_dir.is_dir() else []
    if not files:
        typer.echo("no corpus yet; run `vm ingest`")
        return
    for f in files:
        us = list(read_jsonl(f))
        docs = Counter(u.doc_id for u in us)
        no_stats = sum(NO_STATS_TAG in u.tags for u in us)
        tr = sum(bool(u.translations) for u in us)
        media = sum(u.media is not None for u in us)
        typer.echo(f"{f.relative_to(cfg.corpus_dir).as_posix():<36} {len(us):>6} utt  {len(docs):>4} docs  "
                   f"{tr:>6} translated  {media:>6} with media  {no_stats:>5} no-stats")


@app.command()
def build(force: Annotated[bool, typer.Option(help="Re-tokenize everything.")] = False, root: RootOpt = None):
    """Tokenize the corpus into the index (.cache/index.sqlite). Only changed sources are redone."""
    try:
        Pipeline(_config(root)).build(force=force, log=typer.echo)
    except (ConfigError, ImportError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)


@app.command()
def vocab(
    source: Annotated[list[str] | None, typer.Option("--source", "-s", help="Only these source ids.")] = None,
    doc: Annotated[list[str] | None, typer.Option("--doc", "-d", help="Only these doc ids (e.g. one song).")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Output CSV path.")] = None,
    root: RootOpt = None,
):
    """Build the vocabulary list (out/vocab.csv) and the grammar-word list (out/grammar.csv)."""
    from .export.csv import CsvExporter

    cfg = _config(root)
    pipe = Pipeline(cfg)
    try:
        pipe.build(log=lambda m: None)
        res = pipe.vocab(source, doc, log=typer.echo)
    except (ConfigError, ImportError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    if not res.entries and not res.grammar:
        typer.echo("no entries; run `vm ingest` first or check --source/--doc")
        raise typer.Exit(1)
    suffix = "".join(f"_{d}" for d in (doc or []))
    path = out or cfg.out_dir / f"vocab{suffix}.csv"
    targets = [(res.entries, path, "words")]
    if res.foreign:
        targets.append((res.foreign, path.with_name(path.name.replace("vocab", "english", 1)
                                                    if "vocab" in path.name else f"english_{path.name}"),
                        "words in English"))
    if res.grammar:
        targets.append((res.grammar, path.with_name(path.name.replace("vocab", "grammar", 1)
                                                    if "vocab" in path.name else f"grammar_{path.name}"),
                        "grammar words"))
    for entries, p, label in targets:
        CsvExporter().export(entries, res.utterances, p)
        no_zh = sum(1 for e in entries if not e.gloss.get("zh-Hant"))
        typer.echo(f"{len(entries)} {label} -> {p}" + (f" ({no_zh} without a Chinese gloss)" if no_zh else ""))


@app.command()
def anki(
    source: Annotated[list[str] | None, typer.Option("--source", "-s", help="Only these source ids.")] = None,
    doc: Annotated[list[str] | None, typer.Option("--doc", "-d", help="Only these doc ids (e.g. one song).")] = None,
    limit: Annotated[int | None, typer.Option(help="Only the first N words (in learning order).")] = None,
    deck: Annotated[str | None, typer.Option(help="Deck name (default from [anki] deck).")] = None,
    romaji_front: Annotated[bool | None, typer.Option(
        "--romaji-front/--no-romaji-front", help="Romaji on the card front (default from [anki] romaji_front).")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Output .apkg path.")] = None,
    root: RootOpt = None,
):
    """Export the vocabulary as an Anki deck (out/vocab.apkg). Known words are skipped."""
    try:
        from .export.anki import AnkiExporter
    except ImportError:
        typer.secho("needs genanki: uv sync --extra anki", fg="red", err=True)
        raise typer.Exit(1)

    cfg = _config(root)
    acfg = cfg.get("anki", {})
    pipe = Pipeline(cfg)
    try:
        pipe.build(log=lambda m: None)
        res = pipe.vocab(source, doc, log=typer.echo)
    except (ConfigError, ImportError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    romanizer = pipe.romanizer()
    exporter = AnkiExporter(deck=deck or acfg.get("deck", "vocab-miner"), limit=limit or acfg.get("limit"),
                            include_known=acfg.get("include_known", False),
                            romaji_front=acfg.get("romaji_front", False) if romaji_front is None else romaji_front,
                            romanize_tokens=getattr(romanizer, "romanize_tokens", None))
    suffix = "".join(f"_{d}" for d in (doc or []))
    path = out or cfg.out_dir / f"vocab{suffix}.apkg"
    n = exporter.export(res.entries, res.utterances, path, tokens=pipe.tokens_for(res.utterances))
    typer.echo(f"{n} cards -> {path}")


@app.command()
def web(
    source: Annotated[list[str] | None, typer.Option("--source", "-s", help="Only these source ids.")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Output path.")] = None,
    title: Annotated[str | None, typer.Option(help="Name shown in the app (default from [web] title).")] = None,
    setlist: Annotated[Path | None, typer.Option(
        help="Only the songs in this file, in its order ('## name' starts a section, e.g. an encore).")] = None,
    file_name: Annotated[str | None, typer.Option(help="Name of the copies in [web] copy_to.")] = None,
    root: RootOpt = None,
):
    """Write the data file for the sing-along web app (out/web/songs.json). Import it in the app on your phone."""
    from .export.web import build_web_data, write_web_data

    cfg = _config(root)
    pipe = Pipeline(cfg)
    try:
        pipe.build(log=lambda m: None)
        res = pipe.vocab(source, log=typer.echo)
    except (ConfigError, ImportError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    with pipe.open_index() as idx:
        utts = list(idx.iter_utterances(source))
        tokens = {u.id: idx.tokens(u.id) for u in utts}
        titles = idx.doc_titles()
    from .explain import explain_path, read_explanations
    explanations: dict[str, str] = {}
    for sid in {u.source_id for u in utts}:
        explanations.update(read_explanations(explain_path(cfg.data_dir, sid)))
    romanizer = pipe.romanizer()
    data = build_web_data(res.entries, res.grammar, utts, tokens, titles, cfg.get("target_lang", "ja"),
                          getattr(romanizer, "romanize_tokens", None),
                          title=title or cfg.get("web", {}).get("title", ""),
                          romanize_token_list=getattr(romanizer, "romanize_token_list", None),
                          explanations=explanations, foreign=res.foreign)
    wcfg = cfg.get("web", {})
    lang = cfg.get("target_lang", "ja")
    aliases = wcfg.get("title_aliases")
    from .albums import clean_title
    has_kana = re.compile(r"[぀-ヿ㐀-鿿]")
    for d in data["docs"]:               # "ARTIST / Title (English Version)" -> "Title"
        d["title"] = clean_title(d["title"]) or d["title"]
        if has_kana.search(d["title"]):      # reading and romaji of a title written in kana/kanji
            toks = pipe.tokenizer.tokenize(d["title"])
            reading = "".join(t.reading or t.surface for t in toks)
            if reading and reading != d["title"]:
                d["titleReading"] = reading
            if romanizer and getattr(romanizer, "romanize_tokens", None):
                d["titleRomaji"] = romanizer.romanize_tokens(toks)
    if wcfg.get("word_times"):           # when each piece is sung (word-by-word highlight): [web] word_times = folder
        from .wordtimes import add_piece_times, read_words
        folder = cfg.resolve(wcfg["word_times"])
        songs_timed = 0
        for d in data["docs"]:
            media = d.get("media") or {}
            path = folder / f"{media.get('uri')}.words.json"
            if media.get("kind") == "youtube" and path.is_file():
                songs_timed += add_piece_times(d["lines"], read_words(path)) > 0
        typer.echo(f"word timings: {songs_timed} songs")
    if wcfg.get("links") or wcfg.get("search_links"):    # buttons to other places: a table and/or search links
        from .links import add_links, read_links
        table = read_links(cfg.resolve(wcfg["links"]), aliases) if wcfg.get("links") else {}
        exact = add_links(data["docs"], table, wcfg.get("search_links"), wcfg.get("artist", ""), aliases)
        typer.echo(f"links: {exact} songs from the table"
                   + (f", search links for the rest ({', '.join(wcfg['search_links'])})" if wcfg.get("search_links") else ""))
    versions = []
    if wcfg.get("versions"):             # the same songs in other languages: [web] versions = "data/song_pairs.tsv"
        from .albums import add_versions, read_versions
        versions = read_versions(cfg.resolve(wcfg["versions"]))
        found = add_versions(data["docs"], versions, lang, aliases)
        typer.echo(f"versions in other languages: {len(found)} of {len(data['docs'])} songs")
    if wcfg.get("playlists"):            # albums: [web] playlists = "data/playlists.txt"
        from .albums import albums_in, build_albums
        from .fetch.youtube import read_playlists
        playlists = read_playlists(cfg.resolve(wcfg["playlists"]))
        list_dir = cfg.resolve(wcfg.get("playlist_dir", "data/raw/youtube"))
        album_lang = wcfg.get("album_lang", lang)
        own = build_albums(playlists, lang, list_dir, data["docs"], aliases)
        if album_lang != lang and versions:
            # grouped and ordered like the other language's albums; the song's own album becomes a label
            data["albums"] = albums_in(data["docs"], playlists, album_lang, lang, list_dir, versions, aliases)
            label = {d: a["title"] for a in own for d in a["docs"]}
            for d in data["docs"]:
                if d["id"] in label:
                    d["labels"] = [label[d["id"]]]
        else:
            data["albums"] = own
        placed = {d for a in data["albums"] for d in a["docs"]}
        other = [d["title"] for d in data["docs"] if d["id"] not in placed]
        typer.echo("albums: " + ", ".join(f"{a['title']} ({len(a['docs'])})" for a in data["albums"])
                   + (f"; not in an album: {', '.join(other)}" if other else ""))
    if setlist:                          # a concert setlist: only these songs, in this order, in sections
        from .albums import apply_setlist, read_setlist, read_setlist_links
        missing = apply_setlist(data, read_setlist(setlist), aliases)
        if set_links := read_setlist_links(setlist):
            data["links"] = set_links
        typer.echo(f"setlist: {len(data['docs'])} songs in " + ", ".join(
            f"{a['title']} ({len(a['docs'])})" for a in data["albums"])
            + (f"; not in the data: {', '.join(missing)}" if missing else ""))
    path = out or cfg.out_dir / "web" / ("setlist.json" if setlist else "songs.json")
    write_web_data(data, path)
    typer.echo(f"{len(data['docs'])} docs, {sum(len(d['lines']) for d in data['docs'])} lines, {len(data['words'])} words -> {path} "
               f"({path.stat().st_size // 1024} KB)")
    # extra copies, e.g. a synced cloud folder the phone can open: [web] copy_to = ["..."], file_name = "..."
    import shutil
    for folder in wcfg.get("copy_to", []):
        dest = cfg.resolve(folder)
        if not dest.is_dir():
            typer.secho(f"copy_to folder not found, skipped: {dest}", fg="yellow")
            continue
        name = file_name or (path.name if setlist else wcfg.get("file_name", path.name))
        shutil.copyfile(path, dest / name)
        typer.echo(f"  copied -> {dest / name}")
    return data


@app.command()
def kana(
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Output .apkg path.")] = None,
    root: RootOpt = None,
):
    """Kana deck (out/kana.apkg): hiragana and katakana ordered by frequency in your material, with example words."""
    try:
        from .export.kana import KanaDeckExporter, build_units
    except ImportError:
        typer.secho("needs genanki and the Japanese extras: uv sync --extra ja --extra anki", fg="red", err=True)
        raise typer.Exit(1)

    cfg = _config(root)
    pipe = Pipeline(cfg)
    try:
        pipe.build(log=lambda m: None)
        res = pipe.vocab(log=lambda m: None)
    except (ConfigError, ImportError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    with pipe.open_index() as idx:
        texts = [u.text for u in idx.iter_utterances() if NO_STATS_TAG not in u.tags]
    units = build_units(texts, res.entries + res.grammar)
    path = out or cfg.out_dir / "kana.apkg"
    n = KanaDeckExporter().export(units, path)
    hira = sum(u.script == "hiragana" for u in units)
    typer.echo(f"{n} cards ({hira} hiragana, {n - hira} katakana) -> {path}")


@app.command(name="explain-todo")
def explain_todo(
    doc: Annotated[list[str] | None, typer.Option("--doc", "-d", help="Only these doc ids (e.g. one song).")] = None,
    source: Annotated[list[str] | None, typer.Option("--source", "-s", help="Only these source ids.")] = None,
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Write the list here instead of stdout.")] = None,
    root: RootOpt = None,
):
    """List lines without an explanation (JSON Lines). Fill in "explanation" and run `vm explain-import`."""
    import json

    from .explain import explain_path, read_explanations, todo_row

    cfg = _config(root)
    pipe = Pipeline(cfg)
    pipe.build(log=lambda m: None)
    res = pipe.vocab(log=lambda m: None)
    glosses = {e.key: e.gloss.get("zh-Hant", "") for e in res.entries + res.grammar}
    rows = []
    with pipe.open_index() as idx:
        titles = idx.doc_titles()
        utts = list(idx.iter_utterances(source, doc))
        done: dict[str, dict[str, str]] = {}
        for i, u in enumerate(utts):
            if u.source_id not in done:
                done[u.source_id] = read_explanations(explain_path(cfg.data_dir, u.source_id))
            if u.id in done[u.source_id]:
                continue
            prev = utts[i - 1] if i > 0 and utts[i - 1].doc_id == u.doc_id else None
            nxt = utts[i + 1] if i + 1 < len(utts) and utts[i + 1].doc_id == u.doc_id else None
            rows.append(todo_row(u, idx.tokens(u.id), glosses, titles.get((u.source_id, u.doc_id), u.doc_id),
                                 prev, nxt))
    text = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
    if out:
        out.write_text(text, encoding="utf-8")
        typer.echo(f"{len(rows)} lines -> {out}")
    else:
        typer.echo(text, nl=False)


@app.command(name="explain-import")
def explain_import(
    file: Annotated[Path, typer.Argument(help="JSON Lines with id and explanation (as written by explain-todo).")],
    origin: Annotated[str, typer.Option(help="Origin for rows without one.")] = "machine",
    root: RootOpt = None,
):
    """Append explanations to data/explain/<source_id>.jsonl. Existing explanations are never changed."""
    import json
    from collections import defaultdict

    from .explain import append_explanations, explain_path, source_of

    cfg = _config(root)
    by_source: dict[str, list[dict]] = defaultdict(list)
    for n, line in enumerate(file.read_text(encoding="utf-8-sig").splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as e:
            typer.secho(f"line {n}: not JSON ({e})", fg="red", err=True)
            raise typer.Exit(1)
        if row.get("id") and row.get("explanation"):
            by_source[source_of(row["id"])].append(row)
    for sid, rows in by_source.items():
        path = explain_path(cfg.data_dir, sid)
        typer.echo(f"{sid}: added {append_explanations(path, rows, origin)} of {len(rows)} -> {path}")
    if not by_source:
        typer.echo("nothing to import (no rows with an explanation)")


@app.command(name="setup-dict")
def setup_dict(root: RootOpt = None):
    """Download JMdict (English glosses, CC BY-SA 4.0) into .cache/dict/."""
    from .dictionaries.jmdict import DEFAULT_GZ, JMDICT_URL, download

    cfg = _config(root)
    dest = cfg.resolve(DEFAULT_GZ)
    typer.echo(f"downloading {JMDICT_URL} -> {dest}")
    download(dest)
    typer.echo("done")


@app.command()
def names(
    source_id: Annotated[str, typer.Argument(help="Source id, e.g. songs/artist-x")],
    min_count: Annotated[int, typer.Option(help="Minimum occurrences.")] = 2,
    root: RootOpt = None,
):
    """Suggest katakana names the tokenizer splits into pieces (candidates for data/names/<source>.txt)."""
    import re
    from collections import Counter

    cfg = _config(root)
    files = corpus_files(cfg)
    if source_id not in files:
        typer.secho(f"no corpus for {source_id}; known: {', '.join(files) or '(none)'}", fg="red", err=True)
        raise typer.Exit(1)
    pipe = Pipeline(cfg)
    tok = pipe.tokenizer
    known = set(read_names(names_path(cfg, source_id)))
    run = re.compile(r"[ァ-ヺー]{3,}")
    counts: Counter = Counter()
    for u in read_jsonl(files[source_id]):
        tokens = tok.tokenize(u.text)
        for m in run.finditer(u.text):
            inside = [t for t in tokens if t.start < m.end() and t.end > m.start()]
            if len(inside) > 1 and m.group() not in known:
                counts[m.group()] += 1
    path = names_path(cfg, source_id)
    typer.echo(f"# candidates for {path} (add the real names, one per line)")
    for w, n in counts.most_common():
        if n >= min_count:
            typer.echo(f"{w}\t{n}")


def _gloss_path(cfg, lang: str) -> Path:
    """The editable gloss TSV for `lang`: the configured TsvGlossDictionary for it (a project may share the main
    project's), else data/gloss/<target>-<lang>.tsv."""
    from .pipeline import DEFAULT_DICTIONARIES
    for d in cfg.get("dictionaries", DEFAULT_DICTIONARIES):
        if d.get("plugin", "").endswith(":TsvGlossDictionary") and d.get("gloss_lang") == lang and d.get("path"):
            return cfg.resolve(d["path"])
    return cfg.data_dir / "gloss" / f"{cfg.get('target_lang', 'ja')}-{lang.split('-')[0]}.tsv"


@app.command(name="gloss-todo")
def gloss_todo(
    lang: Annotated[str, typer.Option(help="Gloss language.")] = "zh-Hant",
    out: Annotated[Path | None, typer.Option("--out", "-o", help="Write the list here instead of stdout.")] = None,
    root: RootOpt = None,
):
    """List entries without a gloss in LANG, in rank order, as an importable TSV.

    Fill in the gloss column and run `vm gloss-import`. The columns after pos are context only.
    """
    from .dictionaries.tsv import HEADER

    cfg = _config(root)
    pipe = Pipeline(cfg)
    pipe.build(log=lambda m: None)
    res = pipe.vocab(log=lambda m: None)
    entries, utts = res.entries + res.grammar + res.foreign, res.utterances
    lines = ["\t".join([*HEADER, "pos_label", "gloss_en", "example", "example_translation"])]
    for e in entries:
        if e.gloss.get(lang):
            continue
        ex = utts.get(e.examples[0]) if e.examples else None
        lines.append("\t".join([e.lemma, e.reading or "", "", "", e.pos, "", e.pos_label or "", e.gloss.get("en", ""),
                                ex.text if ex else "", ex.translations.get(lang, "") if ex else ""]))
    text = "\n".join(lines) + "\n"
    if out:
        out.write_text(text, encoding="utf-8")
        typer.echo(f"{len(lines) - 1} entries -> {out}")
    else:
        typer.echo(text, nl=False)


@app.command(name="gloss-import")
def gloss_import(
    file: Annotated[Path, typer.Argument(help="TSV: lemma, reading, gloss[, origin]")],
    lang: Annotated[str, typer.Option(help="Gloss language.")] = "zh-Hant",
    origin: Annotated[str | None, typer.Option(help="Origin for rows without one (default: machine; user with "
                                                     "--replace).")] = None,
    replace: Annotated[bool, typer.Option("--replace", help="Corrections: replace rows of the same word (lemma, "
                                                            "reading, pos) instead of skipping them.")] = False,
    root: RootOpt = None,
):
    """Append glosses to data/gloss/<lang>.tsv. Existing rows are never changed, except with --replace.

    --replace takes corrections, e.g. the reports exported from the web app's word cards (⚑ 有錯) with the
    gloss column filled in. Rows with an empty gloss are skipped (a wrong reading or a wrongly split word is
    fixed elsewhere: see the getting-started guide).
    """
    from .dictionaries.tsv import append_rows, read_rows, replace_rows

    cfg = _config(root)
    all_rows = read_rows(file)
    default = origin or ("user" if replace else "machine")
    rows = [{**r, "origin": r["origin"] or default} for r in all_rows if r["gloss"]]
    path = _gloss_path(cfg, lang)
    if replace:
        changed, added = replace_rows(path, rows)
        typer.echo(f"replaced {changed}, added {added} rows -> {path}")
    else:
        n = append_rows(path, rows)
        typer.echo(f"added {n} of {len(rows)} rows -> {path}")
    if len(all_rows) > len(rows):
        typer.echo(f"{len(all_rows) - len(rows)} row(s) without a gloss skipped")


if __name__ == "__main__":
    app()


# ---------- YouTube: playlist -> video list -> subtitles ----------

YT_DIR = Path("data") / "raw" / "youtube"


@app.command(name="yt-list")
def yt_list(
    playlist: Annotated[str, typer.Argument(help="YouTube playlist url.")],
    output: Annotated[Path | None, typer.Option("-o", "--output",
                                                help="List file (default: data/raw/youtube/<playlist id>.tsv).")] = None,
):
    """List the videos of a playlist (id, title, channel, length, url) without downloading anything."""
    from .fetch import youtube
    try:
        title, entries = youtube.playlist_entries(playlist)
    except ImportError as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    m = re.search(r"[?&]list=([\w-]+)", playlist)
    out = output or YT_DIR / f"{m.group(1) if m else 'playlist'}.tsv"
    youtube.write_list(out, entries)
    typer.echo(f"{title}: {len(entries)} videos -> {out}")


@app.command(name="yt-subs")
def yt_subs(
    items: Annotated[list[str], typer.Argument(help="List files from yt-list, text files of urls, or urls / ids.")],
    output: Annotated[Path, typer.Option("-o", "--output", help="Folder for <video id>.vtt files.")] = YT_DIR / "subs",
    lang: Annotated[str, typer.Option(help="Subtitle language.")] = "en",
    auto: Annotated[bool, typer.Option(help="Fall back to auto-generated captions (often wrong for songs).")] = False,
):
    """Download the subtitle track of each video (never the video). Already downloaded videos are skipped."""
    from .fetch import youtube
    try:
        targets = youtube.read_targets(items)
        results = youtube.download_subtitles(
            targets, output, lang=lang, auto=auto,
            progress=lambda n, total, r: typer.echo(f"[{n}/{total}] {r.id} {r.title[:40]:<40} {r.status} {r.detail}"))
    except (ImportError, ValueError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    youtube.write_report(output / "report.tsv", results)
    counts = Counter(r.status for r in results)
    typer.echo("\n" + " · ".join(f"{k} {v}" for k, v in sorted(counts.items())) + f" -> {output / 'report.tsv'}")
    if counts.get("auto-available"):
        typer.echo("Some videos only have auto-generated captions; add --auto to download them anyway.")


AUDIO_SUFFIXES = (".mp3", ".m4a", ".aac", ".flac", ".wav", ".ogg", ".opus", ".webm", ".mp4", ".mkv")


@app.command(name="transcribe")
def transcribe_cmd(
    items: Annotated[list[str], typer.Argument(
        help="Audio/video files, or YouTube urls / ids / list files from yt-list (their audio is downloaded).")],
    lyrics: Annotated[Path | None, typer.Option(
        help="Folder with lyrics text <name>.txt (no timing). Matching files get Whisper's timing; "
             "results are written here too.")] = None,
    output: Annotated[Path | None, typer.Option("-o", "--output",
                                                help="Folder for .lrc results (default: --lyrics or data/raw/transcripts).")] = None,
    lang: Annotated[str, typer.Option(help="Language spoken/sung.")] = "en",
    model: Annotated[str, typer.Option(help="Whisper model.")] = "large-v3",
    force: Annotated[bool, typer.Option(help="Redo items that already have timed lyrics/subtitles.")] = False,
    separate: Annotated[bool, typer.Option("--separate/--no-separate",
                                           help="Separate the vocals first (Demucs; needs the 'separate' extra).")] = False,
):
    """Timed .lrc from audio with Whisper. With lyrics text, only the timing comes from Whisper."""
    from . import transcribe as tr
    from .fetch import youtube
    out = output or lyrics or Path("data") / "raw" / "transcripts"
    out.mkdir(parents=True, exist_ok=True)
    jobs: list[tuple[str, str, Path | None]] = []     # (name, title, local audio or None for YouTube)
    try:
        for item in items:
            p = Path(item)
            if p.is_file() and p.suffix.lower() in AUDIO_SUFFIXES:
                jobs.append((p.stem, p.stem, p))
            else:
                jobs += [(vid, title, None) for vid, title in youtube.read_targets([item])]
    except ValueError as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    todo = [j for j in jobs if force or not any((out / f"{j[0]}{s}").exists() for s in (".lrc", ".vtt", ".srt"))]
    typer.echo(f"{len(todo)} to do, {len(jobs) - len(todo)} already timed in {out}")
    if not todo:
        return
    try:
        whisper = tr.load_model(model)
    except ImportError as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    for n, (name, title, audio) in enumerate(todo, 1):
        try:
            audio = audio or youtube.download_audio(name, Path("data") / "raw" / "youtube" / "audio")
        except Exception as e:  # noqa: BLE001 - one unavailable video should not stop the rest
            typer.secho(f"[{n}/{len(todo)}] {name} {title[:40]:<40} no audio: {str(e).splitlines()[0]}", fg="red")
            continue
        if separate:
            try:
                audio = tr.separate_vocals(audio, Path(".cache") / "vocals")
            except ImportError as e:
                typer.secho(str(e), fg="red", err=True)
                raise typer.Exit(1)
        words, heard = tr.transcribe(whisper, audio, lang)
        text_file = (lyrics / f"{name}.txt") if lyrics else None
        if text_file and text_file.is_file():
            lines, kind = tr.align(tr.read_lyrics(text_file), words), "lyrics timed"
        else:
            lines, kind = tr.drop_made_up(heard), "transcribed (check for mistakes)"
        (out / f"{name}.lrc").write_text(tr.to_lrc(lines, title, transcribed=kind != "lyrics timed"), encoding="utf-8")
        typer.echo(f"[{n}/{len(todo)}] {name} {title[:40]:<40} {len(lines)} lines, {kind}")
        if not tr.looks_like(" ".join(w.text for w in words), lang):
            typer.secho(f"    Whisper did not hear {lang} here: the audio may be in another language", fg="yellow")


@app.command(name="yt-playlists")
def yt_playlists(
    file: Annotated[Path, typer.Argument(help="Text file: one 'language | album | playlist url' per line.")],
    output: Annotated[Path, typer.Option("-o", "--output", help="Folder for the list files.")] = YT_DIR,
    refresh: Annotated[bool, typer.Option(help="Fetch lists again even if already saved.")] = False,
):
    """Save the video list of every playlist in FILE (as yt-list does). `vm web` uses the albums from it."""
    from .fetch import youtube
    try:
        playlists = youtube.read_playlists(file)
    except ValueError as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    for pl in playlists:
        path = youtube.list_file(output, pl)
        if path.exists() and not refresh:
            typer.echo(f"{pl.lang} {pl.album or '-':<14} cached  {path}")
            continue
        try:
            title, entries = youtube.playlist_entries(pl.url)
        except ImportError as e:
            typer.secho(str(e), fg="red", err=True)
            raise typer.Exit(1)
        youtube.write_list(path, entries)
        typer.echo(f"{pl.lang} {pl.album or '-':<14} {len(entries):3d} videos  {path}  ({title})")


# ---------- sentence translations: you fill them in ----------

@app.command(name="translate-todo")
def translate_todo(
    out: Annotated[Path, typer.Option("--out", "-o", help="To-do file to write (a .keys.json is written next to it).")],
    lang: Annotated[str, typer.Option(help="Translation language.")] = "zh-Hant",
    source: Annotated[list[str] | None, typer.Option("--source", "-s", help="Only these source ids.")] = None,
    doc: Annotated[list[str] | None, typer.Option("--doc", "-d", help="Only these doc ids (e.g. one song).")] = None,
    root: RootOpt = None,
):
    """Lines without a translation, numbered per doc, with instructions you can paste into a chat AI.
    Translate them any way you like, then run `vm translate-import`."""
    from . import translations as tr

    cfg = _config(root)
    utts = [u for sid, path in corpus_files(cfg).items() if not source or sid in source
            for u in read_jsonl(path) if not doc or u.doc_id in doc]
    if not utts:
        typer.echo("no lines; run `vm ingest` first or check --source/--doc")
        raise typer.Exit(1)
    titles = {(u.source_id, u.doc_id): next((t[6:] for t in u.tags if t.startswith("title:")), u.doc_id) for u in utts}
    sections = tr.todo_sections(utts, lang, titles)
    if not sections:
        typer.echo(f"every line already has a {lang} translation")
        return
    n = tr.write_todo(out, sections, lang, cfg.get("target_lang", "ja"))
    typer.echo(f"{n} lines in {len(sections)} docs -> {out}")


@app.command(name="translate-import")
def translate_import(
    file: Annotated[Path, typer.Argument(help="To-do file written by translate-todo, filled in.")],
    root: RootOpt = None,
):
    """Check a filled-in to-do file line by line and store the translations; `vm ingest` applies them."""
    from . import translations as tr

    cfg = _config(root)
    try:
        res = tr.read_todo(file)
        lang = json.loads(tr.keys_path(file).read_text(encoding="utf-8"))["lang"]
    except FileNotFoundError as e:
        typer.secho(f"{e.filename} not found: import the file written by translate-todo (and its .keys.json)",
                    fg="red", err=True)
        raise typer.Exit(1)
    for p in res.problems:
        typer.secho(f"  {p}", fg="yellow")
    total = 0
    for sid, rows in res.rows.items():
        path = tr.store_path(cfg.data_dir, sid, lang)
        store = tr.read_store(path)
        store.update(rows)
        tr.write_store(path, store)
        total += len(rows)
        typer.echo(f"{sid}: {len(rows)} translations -> {path}")
    typer.echo(f"imported {total}" + (f", {res.untranslated} left untranslated" if res.untranslated else "")
               + (f", {len(res.problems)} problem(s) above" if res.problems else "")
               + ". Run `vm ingest` to apply.")


@app.command(name="apply-edits")
def apply_edits(
    file: Annotated[Path, typer.Argument(help="Data file exported from the web app (編輯歌詞 → 匯出資料檔).")],
    yes: Annotated[bool, typer.Option("--yes", "-y", help="Write without asking.")] = False,
    root: RootOpt = None,
):
    """Write lines edited in the web app (joined, split, text, readings, times, translations) back to the
    lyrics files, then ingest those sources again."""
    from .edits import apply_merges, apply_rewrites, read_line_edits, read_merges

    cfg = _config(root)
    rewrites = read_line_edits(file)
    merges = read_merges(file, skip={(r.source_id, r.doc_id) for r in rewrites})
    if not rewrites and not merges:
        typer.echo("no edited lines in this file")
        return
    for r in rewrites:
        typer.echo(f"{r.title}  ({r.source_id}/{r.doc_id}): {len(r.lines)} lines, {len(r.changes)} changed")
        for before, after in r.changes:
            typer.echo(f"  {' / '.join(before) or '(new)'}\n    -> {after}")
    for e in merges:
        typer.echo(f"{e.title}  ({e.source_id}/{e.doc_id})")
        for g in e.groups:
            typer.echo("  + " + " / ".join(m.get("text", "") for m in g))
    if not yes and not typer.confirm("Write these changes to the material files?"):
        raise typer.Exit(1)
    try:
        changed = apply_rewrites(cfg, rewrites, log=typer.echo) if rewrites else []
        changed += [s for s in (apply_merges(cfg, merges, log=typer.echo) if merges else []) if s not in changed]
        for r in ingest(cfg, changed) if changed else []:
            typer.echo(f"{r.source_id}: {r.utterances} utterances in {r.docs} docs -> {r.path}")
    except (ConfigError, SourceError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    if changed:
        typer.echo("Run `vm web` (or `vm update`) and import the new data file; the app then drops its own copy "
                   "of these edits.")


@app.command(name="yt-lyrics")
def yt_lyrics(
    items: Annotated[list[str], typer.Argument(help="List files from yt-list / yt-playlists.")],
    output: Annotated[Path, typer.Option("-o", "--output", help="Folder for <video id>.lrc / .txt.")],
    lang: Annotated[str, typer.Option(help="Language the lyrics must be in.")] = "en",
    artist: Annotated[str | None, typer.Option(help="Artist (default: from each video's channel name).")] = None,
):
    """Timed lyrics from LRCLIB for each video; plain lyrics as .txt (time them with vm transcribe --lyrics)."""
    from .fetch import lrclib, youtube
    rows = [r for item in items for r in youtube.read_list(Path(item))]
    results = lrclib.fetch_lyrics(rows, output, lang, artist, progress=lambda n, total, r: typer.echo(
        f"[{n}/{total}] {r.title[:40]:<40} {r.status} {r.detail}"))
    counts = Counter(r.status for r in results)
    typer.echo(" · ".join(f"{k} {v}" for k, v in sorted(counts.items())) or "nothing to look up")


@app.command(name="quality")
def quality_cmd(
    folder: Annotated[Path, typer.Argument(help="Folder of timed lyrics / subtitles (.lrc .vtt .srt).")],
    lang: Annotated[str, typer.Option(help="Language the lines should be in.")] = "en",
    video_list: Annotated[list[Path] | None, typer.Option("--video-list", help="List files for titles and lengths.")] = None,
):
    """Grade every file: ok / check / problem, with the reasons. Writes <folder>/quality.tsv."""
    from . import quality
    reports = quality.check_folder(folder, lang, video_list or [folder / "videos.tsv"])
    quality.write_report(folder / "quality.tsv", reports)
    _print_quality(reports, folder / "quality.tsv")


def _print_quality(reports, path: Path) -> None:
    for r in reports:
        if r.grade != "ok":
            typer.secho(f"  {r.grade:<7} {(r.title or r.id)[:36]:<36} {'; '.join(r.notes)}",
                        fg="red" if r.grade == "problem" else "yellow")
    counts = Counter(r.grade for r in reports)
    typer.echo(f"ok {counts['ok']} · check {counts['check']} · problem {counts['problem']} -> {path}")


@app.command(name="songs")
def songs_cmd(
    playlists: Annotated[Path, typer.Argument(help="Playlists file: one 'language | album | url' per line.")],
    output: Annotated[Path, typer.Option("-o", "--output", help="Folder for the timed lyrics of this language.")],
    lang: Annotated[str, typer.Option(help="Language of the songs to collect.")] = "en",
    whisper: Annotated[bool, typer.Option("--whisper/--no-whisper", help="Use Whisper for what is still missing.")] = True,
    separate: Annotated[bool, typer.Option("--separate/--no-separate", help="Separate vocals before Whisper.")] = False,
    model: Annotated[str, typer.Option(help="Whisper model.")] = "large-v3",
    list_dir: Annotated[Path, typer.Option(help="Where video lists and audio are kept.")] = YT_DIR,
    translation: Annotated[list[str] | None, typer.Option(
        "--translation", "-t", help="Also make <id>.<lang>.lrc from the uploader's subtitles in this language "
                                    "(e.g. zh-Hant; repeat for more).")] = None,
):
    """Playlists -> uploader subtitles -> LRCLIB -> Whisper -> translations -> quality report, skipping what is done."""
    _run_songs(playlists, lang, output, list_dir, whisper, separate, model, translation or [])
    typer.echo(f"Song list with clean titles: {output / 'videos.tsv'} (use it as the source's video_list)")


def _run_songs(playlists: Path, lang: str, output: Path, list_dir: Path, whisper: bool, separate: bool,
               model: str, translations: list[str]):
    from . import songs
    try:
        res = songs.run(playlists, lang, output, list_dir, whisper, separate, model, log=typer.echo,
                        translations=translations)
    except (ValueError, ImportError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    typer.echo(f"\n{res.songs} songs: {res.already} already done, {res.subtitles} uploader subtitles, "
               f"{res.synced} synced lyrics, {res.plain} plain lyrics, {res.timed} timed with Whisper, "
               f"{res.transcribed} transcribed"
               + (f", {res.captioned} timed from automatic captions" if res.captioned else "")
               + (f", {res.translated} translations from subtitles" if translations else "")
               + (f"; no lyrics found: {', '.join(res.missing)}" if res.missing else "")
               + (f"; lyrics without timing (shown untimed in the app): {', '.join(res.untimed)}"
                  if res.untimed else ""))
    _print_quality(res.reports, output / "quality.tsv")
    return res


@app.command(name="new")
def new_cmd(
    name: Annotated[str, typer.Argument(help="Project name: data/<name>/ (letters, digits, - or _).")],
    urls: Annotated[list[str] | None, typer.Argument(help="YouTube playlist or YouTube Music album URLs.")] = None,
    artist: Annotated[str, typer.Option(help="Artist name, for lyrics search and the Spotify search button.")] = "",
    lang: Annotated[str | None, typer.Option(help="Language of the songs (default: the main project's).")] = None,
    translation: Annotated[list[str] | None, typer.Option(
        "--translation", "-t", help="Translation language(s) to take from the uploader's subtitles "
                                    "(default zh-Hant; 'none' for none).")] = None,
    title: Annotated[str, typer.Option(help="Name of the data file in the app (default: the artist).")] = "",
    root: RootOpt = None,
):
    """Start a songs project of its own: data/<name>/ with its config and playlists. Then: vm update --root data/<name>"""
    from .fetch.youtube import playlist_entries
    from .project import album_name, new_project, shown

    base = _config(root)
    trs = [] if translation == ["none"] else (translation or ["zh-Hant"])

    def album_title(url: str) -> str:
        try:
            return album_name(playlist_entries(url)[0])
        except Exception:  # noqa: BLE001 - the name is only a label; edit playlists.txt if it is missing
            return "-"

    try:
        path = new_project(base, name, urls or [], artist=artist, lang=lang, translations=trs, title=title,
                           album_title=album_title)
    except (ValueError, FileExistsError) as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    rel = shown(path)
    typer.echo(f"new project -> {rel}/config.local.toml, {rel}/playlists.txt")
    typer.echo(f"next:  uv run vm update --root {rel}")


@app.command(name="update")
def update_cmd(
    whisper: Annotated[bool, typer.Option("--whisper/--no-whisper", help="Use Whisper for what is still missing.")] = True,
    separate: Annotated[bool, typer.Option("--separate/--no-separate", help="Separate vocals before Whisper.")] = False,
    model: Annotated[str, typer.Option(help="Whisper model.")] = "large-v3",
    root: RootOpt = None,
):
    """Everything for a songs project, in order: lyrics (vm songs), the corpus (vm ingest), the app's data file
    (vm web). Then lists what is still missing and the commands that fill it in."""
    from .project import shown, songs_settings, summary

    cfg = _config(root)
    try:
        s = songs_settings(cfg)
    except ValueError as e:
        typer.secho(str(e), fg="red", err=True)
        raise typer.Exit(1)
    typer.secho("== lyrics", bold=True)
    res = _run_songs(s["playlists"], s["lang"], s["output"], s["list_dir"], whisper and s["whisper"], separate,
                     model, s["translations"])
    typer.secho("== corpus", bold=True)
    ingest_cmd(None, root)
    typer.secho("== data file for the app", bold=True)
    data = web(root=root)
    gloss = (cfg.get("gloss_langs") or [None])[0]
    left = summary(data, gloss)
    r = f" --root {shown(cfg.root)}" if root else ""
    typer.secho("== still to do", bold=True)
    todo = 0
    if bad := [x for x in res.reports if x.grade != "ok"]:
        todo += 1
        typer.echo(f"- {len(bad)} songs to check (see above, or {shown(s['output'] / 'quality.tsv')}). Fix a line in its "
                   f".lrc file; for a song with wrong words, put the right lyrics in <video id>.txt, delete the "
                   f".lrc and run vm update again (Whisper only adds the timing).")
    if left["untranslated"]:
        todo += 1
        typer.echo(f"- {left['untranslated']} of {left['lines']} lines have no translation "
                   f"({left['songs_untranslated']} songs with none): uv run vm translate-todo{r} -o todo.txt, "
                   f"translate it (any chat AI), then uv run vm translate-import todo.txt{r} and vm update{r}")
    if left["no_gloss"]:
        todo += 1
        typer.echo(f"- {left['no_gloss']} of {left['words']} words have no {gloss} gloss: "
                   f"uv run vm gloss-todo{r} -o gloss.tsv, fill in the gloss column (any chat AI), then "
                   f"uv run vm gloss-import gloss.tsv{r} and vm update{r}")
    if not todo:
        typer.echo("nothing: import the data file in the app")
