import pytest

from vocab_miner.albums import build_albums, clean_title, title_key
from vocab_miner.fetch.youtube import list_file, read_playlists, write_list


def test_title_key_removes_decorations():
    assert title_key("Morning Rain") == "morningrain"
    assert title_key("ARTIST / Morning Rain (「朝の雨」English Ver.)") == "morningrain"
    assert title_key("ARTIST  - Morning Rain (朝の雨English Version) Lyrics Video") == "morningrain"
    assert title_key("ARTIST feat. Friends - Morning Rain (English Version) Lyrics Video") == "morningrain"
    assert title_key("ARTIST「朝の雨」 Official Music Video") == "朝の雨"
    assert title_key("朝の雨 (feat. 友達)") == "朝の雨"
    assert title_key("Two-Step") == "twostep"                       # a hyphen inside a title stays a title
    assert title_key("アサ", {"アサ": "Asa"}) == "asa"


def test_read_playlists_accepts_music_album_pages(tmp_path):
    pl = tmp_path / "playlists.txt"
    pl.write_text("ja | Album | https://music.youtube.com/browse/MPREb_abc123\n"
                  "ja | Other | https://www.youtube.com/playlist?list=OLAK5uy_xyz\n", encoding="utf-8")
    assert [p.list_id for p in read_playlists(pl)] == ["MPREb_abc123", "OLAK5uy_xyz"]


def test_read_playlists_accepts_single_videos(tmp_path):
    pl = tmp_path / "playlists.txt"
    pl.write_text("ja | Singles | https://www.youtube.com/watch?v=aaaaaaaaaaa\n"
                  "ja | Singles | https://youtu.be/bbbbbbbbbbb\n"
                  "ja | Album   | https://www.youtube.com/watch?v=ccccccccccc&list=PLxyz\n", encoding="utf-8")
    assert [p.list_id for p in read_playlists(pl)] == ["aaaaaaaaaaa", "bbbbbbbbbbb", "PLxyz"]
    pl.write_text("ja | Bad | https://example.com/nothing\n", encoding="utf-8")
    with pytest.raises(ValueError):
        read_playlists(pl)


def test_clean_title_more_decorations():
    assert clean_title("【ARTIST】朝の雨 (Asa No Ame)") == "朝の雨"            # tag and romanized reading
    assert clean_title("【ARTIST】朝の雨（Asa）") == "朝の雨"                  # full-width brackets
    assert clean_title("【MV】Morning Rain / 朝の雨（SINGER from SOME FILM）") == "朝の雨"
    assert clean_title("【ARTIST】Morning Rain（Official Audio）") == "Morning Rain"
    assert clean_title("【ARTIST】Morning Rain feat. FRIEND") == "Morning Rain"
    assert clean_title("【ARTIST】Morning Rain 歌いました") == "Morning Rain"
    assert clean_title("Morning Rain (Live)") == "Morning Rain (Live)"     # all-Latin title: the brackets stay
    assert clean_title("夜のピエロ") == "夜のピエロ"                    # decomposed ピ joined into one character


def test_build_albums(tmp_path):
    pl = tmp_path / "playlists.txt"
    pl.write_text(
        "# comment\n"
        "en | First EP  | https://www.youtube.com/playlist?list=PLaaa\n"
        "en | -         | https://www.youtube.com/playlist?list=PLsrc\n"
        "en | Second EP | https://www.youtube.com/playlist?list=PLbbb\n"
        "ja | 一枚目     | https://www.youtube.com/playlist?list=PLccc\n", encoding="utf-8")
    playlists = read_playlists(pl)
    assert [p.album for p in playlists] == ["First EP", "", "Second EP", "一枚目"]
    lists = {"PLaaa": [("v1", "ARTIST / Morning Rain (English Version)"), ("x9", "Prologue")],
             "PLsrc": [("v1", "Morning Rain"), ("v2", "Night Bus"), ("v3", "Old Song")],
             "PLbbb": [("y2", "Night Bus"), ("y1", "Morning Rain")]}
    for p in playlists:
        if p.list_id in lists:
            write_list(list_file(tmp_path, p),
                       [{"id": i, "title": t, "channel": "", "duration": ""} for i, t in lists[p.list_id]])
    docs = [{"id": "s/v1", "title": "Morning Rain", "media": {"kind": "youtube", "uri": "v1"}},
            {"id": "s/v2", "title": "Night Bus", "media": {"kind": "youtube", "uri": "v2"}},
            {"id": "s/v3", "title": "Old Song", "media": None}]
    albums = build_albums(playlists, "en", tmp_path, docs)
    assert albums == [{"id": "first-ep", "title": "First EP", "docs": ["s/v1"]},       # matched by video id
                      {"id": "second-ep", "title": "Second EP", "docs": ["s/v2"]}]     # by title; v1 only once
    assert build_albums(playlists, "ja", tmp_path, docs) == []                         # list file missing


def test_versions_and_albums_of_another_language(tmp_path):
    from vocab_miner.albums import add_versions, albums_in, read_versions
    (tmp_path / "pairs.tsv").write_text("ja\ten\n朝の雨\tMorning Rain\n夜のバス\tNight Bus\n", encoding="utf-8")
    versions = read_versions(tmp_path / "pairs.tsv")
    assert versions == [{"ja": "朝の雨", "en": "Morning Rain"}, {"ja": "夜のバス", "en": "Night Bus"}]
    pl = tmp_path / "playlists.txt"
    pl.write_text("ja | 一枚目 | https://www.youtube.com/playlist?list=PLj\n", encoding="utf-8")
    playlists = read_playlists(pl)
    write_list(list_file(tmp_path, playlists[0]), [{"id": "j2", "title": "夜のバス", "channel": "", "duration": ""},
                                                   {"id": "j1", "title": "朝の雨", "channel": "", "duration": ""}])
    docs = [{"id": "e/1", "title": "Morning Rain", "media": None}, {"id": "e/2", "title": "Night Bus", "media": None},
            {"id": "e/3", "title": "Lonely Song", "media": None}]
    assert set(add_versions(docs, versions, "en")) == {"e/1", "e/2"}
    assert docs[0]["alt"] == [{"lang": "ja", "title": "朝の雨"}] and "alt" not in docs[2]
    albums = albums_in(docs, playlists, "ja", "en", tmp_path, versions)
    assert albums == [{"id": "一枚目", "title": "一枚目", "docs": ["e/2", "e/1"]}]     # the Japanese album's order


def test_setlist_keeps_order_sections_and_matches_versions(tmp_path):
    from vocab_miner.albums import apply_setlist, read_setlist, read_setlist_links
    (tmp_path / "set.txt").write_text("# comment\n@ My Playlist https://example.com/p/1\n## Main\n夜のバス\nNew Song\n"
                                      "朝の雨\n## Encore\n夜のバス\n古い歌\n", encoding="utf-8")
    assert read_setlist_links(tmp_path / "set.txt") == [{"label": "My Playlist", "url": "https://example.com/p/1"}]
    sections = read_setlist(tmp_path / "set.txt")
    assert sections == [("Main", ["夜のバス", "New Song", "朝の雨"]), ("Encore", ["夜のバス", "古い歌"])]
    data = {"docs": [{"id": "e/1", "title": "Morning Rain", "alt": [{"lang": "ja", "title": "朝の雨"}]},
                     {"id": "e/2", "title": "Night Bus", "alt": [{"lang": "ja", "title": "夜のバス"}]},
                     {"id": "e/3", "title": "Old Song", "alt": [{"lang": "ja", "title": "古い歌"}]},
                     {"id": "e/4", "title": "Not Played"}]}
    missing = apply_setlist(data, sections)
    assert missing == ["New Song"]
    assert [d["id"] for d in data["docs"]] == ["e/2", "e/1", "e/3"]          # played twice: first place only
    assert data["albums"] == [{"id": "set-1", "title": "Main", "docs": ["e/2", "e/1"]},
                              {"id": "set-2", "title": "Encore", "docs": ["e/3"]}]
