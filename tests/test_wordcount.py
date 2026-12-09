from project_module.wordcount import count_between, count_words, normalize

DOC = ("Title of the paper\nAbstract\nWetlands store carbon in peat.12 They emit “methane” – a lot (Smith, 2001).\n"
       "Introduction\nPeat forms slowly, e.g. 1 mm per year.3,4 It is old.\nMethods\nWe sampled 12 sites.")


def test_count_words_like_docs():
    assert count_words("e.g. 1 mm – per year.3,4") == 5
    assert count_words("  ") == 0
    assert count_words("state-of-the-art “quotes” (Smith, 2001)") == 4


def test_between_and_including_the_two_sentences():
    r = count_between(DOC, "Abstract", "Introduction", limit=10)
    assert r["words"] == 12 and r["over"] is True and r["remaining"] == -2 and not r["approximate"]
    r = count_between(DOC, "abstract", "introduction", include_anchors=True)
    assert r["words"] == 14 and r["percent"] is None


def test_quotes_dashes_and_spaces_from_a_copy_match():
    r = count_between(DOC, 'They emit "methane" - a  lot (Smith, 2001).', "Methods", limit=100)
    assert r["found_start"] and r["found_end"] and r["words"] == 12 and r["over"] is False


def test_edited_sentence_found_by_its_first_or_last_words():
    doc = normalize("Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu. One two three. End here.")
    edited = "Alpha beta gamma delta epsilon zeta CHANGED theta iota kappa lambda mu."
    r = count_between(doc, edited, "End here.")
    assert r["approximate"] and r["words"] == 3
    edited_tail = "CHANGED beta gamma delta epsilon zeta eta theta iota kappa lambda mu."
    r = count_between(doc, edited_tail, "End here.")
    assert r["approximate"] and r["words"] == 3


def test_missing_sentences_and_end_must_follow_start():
    assert count_between(DOC, "Not there at all", "Methods")["error"].startswith("The start")
    r = count_between(DOC, "Methods", "Abstract")
    assert r["found_start"] and not r["found_end"] and r["words"] is None
