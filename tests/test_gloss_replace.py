"""`vm gloss-import --replace`: corrections (e.g. reports exported from the web app's word cards) replace rows."""
from typer.testing import CliRunner

from vocab_miner.cli import app
from vocab_miner.dictionaries.tsv import read_rows, replace_rows

GLOSS = "lemma\treading\tgloss\torigin\tpos\tshort\n雨\tあめ\t糖果\tmachine\t\t\n空\tそら\t天空\tmachine\t\t\n"
# the web app's export: the gloss columns, then context the import ignores
REPORT = ("lemma\treading\tgloss\torigin\tpos\tshort\tproblem\tnote\tcurrent_gloss\texample\n"
          "雨\tあめ\t雨\tuser\t\t\tmeaning\t是雨不是糖\t糖果\t雨が降る\n"
          "空\tそら\t\tuser\t\t\treading\t讀成から\t天空\t空を見る\n"
          "風\tかぜ\t風\t\t\t\tmeaning\t\t\t\n")


def test_replace_rows_keeps_order_and_appends_new(tmp_path):
    path = tmp_path / "g.tsv"
    path.write_text(GLOSS, encoding="utf-8")
    changed, added = replace_rows(path, [{"lemma": "雨", "reading": "あめ", "gloss": "雨", "origin": "user"},
                                         {"lemma": "風", "reading": "かぜ", "gloss": "風", "origin": "user"}])
    assert (changed, added) == (1, 1)
    rows = read_rows(path)
    assert [(r["lemma"], r["gloss"], r["origin"]) for r in rows] == [
        ("雨", "雨", "user"), ("空", "天空", "machine"), ("風", "風", "user")]


def test_gloss_import_replace_from_card_reports(tmp_path):
    (tmp_path / "config.toml").write_text('target_lang = "ja"\n', encoding="utf-8")
    gloss = tmp_path / "data" / "gloss" / "ja-zh.tsv"
    gloss.parent.mkdir(parents=True)
    gloss.write_text(GLOSS, encoding="utf-8")
    report = tmp_path / "card-reports.tsv"
    report.write_text(REPORT, encoding="utf-8")
    runner = CliRunner()

    res = runner.invoke(app, ["gloss-import", str(report), "--root", str(tmp_path)])
    assert res.exit_code == 0, res.output
    assert read_rows(gloss)[0]["gloss"] == "糖果"                  # without --replace nothing is overwritten

    res = runner.invoke(app, ["gloss-import", str(report), "--replace", "--root", str(tmp_path)])
    assert res.exit_code == 0, res.output
    assert "replaced 2, added 0" in res.output and "1 row(s) without a gloss skipped" in res.output
    rows = {r["lemma"]: r for r in read_rows(gloss)}
    assert rows["雨"]["gloss"] == "雨" and rows["雨"]["origin"] == "user"
    assert rows["空"]["gloss"] == "天空"                          # a reading report has no gloss: left alone
    assert rows["風"]["origin"] == "user"                         # added by the first import, replaced by the second
