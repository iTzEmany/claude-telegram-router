"""Phase 30 safety net: characterization of the hook's rendering and splitting (green on today's code)."""
import importlib.machinery, importlib.util, os, re, shutil, sys, tempfile, time, unittest, urllib.error, urllib.parse
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
_loader = importlib.machinery.SourceFileLoader("mirror_net", os.path.join(HERE, "telegram-mirror.py"))
mirror = importlib.util.module_from_spec(importlib.util.spec_from_loader("mirror_net", _loader))
_loader.exec_module(mirror)
sys.path.insert(0, HERE)
import golden

TAG = re.compile(r"<(/?)(pre|blockquote|b|i|s|code|a)\b[^>]*>")


def balanced(h):
    stack = []
    for m in TAG.finditer(h):
        if not m[1]:
            stack.append(m[2])
        elif not stack or stack.pop() != m[2]:
            return False
    return not stack


def stray_lt(h):
    """True if a `<` that is not one of our tags survives."""
    return bool(re.search(r"<(?!/?(?:pre|blockquote|b|i|s|code|a)\b)", h))


class Escaping(unittest.TestCase):
    EVIL = "a<b>&c</pre>"

    def check(self, md):
        h = mirror.to_html(md)
        self.assertFalse(stray_lt(h), h)
        self.assertTrue(balanced(h), h)
        self.assertIn("&lt;b&gt;&amp;c&lt;/pre&gt;", h)

    def test_code_block(self):
        self.check(f"```\n{self.EVIL}\n```")

    def test_inline_code(self):
        self.check(f"`{self.EVIL}`")

    def test_table_cells(self):
        self.check(f"| h | x |\n|---|---|\n| {self.EVIL} | y |")

    def test_heading(self):
        self.check(f"## {self.EVIL}")

    def test_plain_bullet_quote(self):
        self.check(f"- {self.EVIL}")
        self.check(f"> {self.EVIL}")
        self.check(self.EVIL)

    def test_link_text(self):
        self.check(f"[{self.EVIL}](https://x.y/?a=1&b=2)")

    def test_build_mirror_parts(self):
        m = mirror.build_mirror(1, "text", f"## {self.EVIL}\n```\n{self.EVIL}\n```")
        for p in m["parts"]:
            self.assertFalse(stray_lt(p["html"]))


class Split(unittest.TestCase):
    def parts(self, md):
        return mirror.build_mirror(1, "text", md)["parts"]

    def test_many_lines_each_chunk_fits_and_closed(self):
        md = "\n".join(f"> quote line {i} " + "x" * 60 for i in range(120))
        ps = self.parts(md)
        self.assertGreater(len(ps), 1)
        for p in ps:
            self.assertLessEqual(len(p["html"]), 4096)
            self.assertTrue(balanced(p["html"]))

    def test_fence_not_split(self):
        md = "intro\n" + "para line " * 5 + "\n" + "```\n" + "\n".join("c" * 50 for _ in range(50)) + "\n```\ntail"
        for p in self.parts(md):
            self.assertTrue(balanced(p["html"]), p["html"][:80])
            self.assertLessEqual(len(p["html"]), 4096)

    def test_mixed_blocks(self):
        blocks = ["```\n" + "\n".join("k" * 40 for _ in range(30)) + "\n```", "> " + "q" * 80, "| a | b |\n|--|--|\n| 1 | 2 |", "text " * 20]
        ps = self.parts("\n".join(blocks * 4))
        self.assertGreater(len(ps), 1)
        for p in ps:
            self.assertTrue(balanced(p["html"]))

    def test_mixed_blocks_over_4096(self):
        blocks = ["```\n" + "\n".join("k" * 40 for _ in range(30)) + "\n```", "> " + "q" * 80, "| a | b |\n|--|--|\n| 1 | 2 |", "text " * 20]
        for p in self.parts("\n".join(blocks * 4)):
            self.assertLessEqual(len(p["html"]), 4096)

    def test_huge_fence_over_4096(self):
        md = "```\n" + "\n".join("c" * 50 for _ in range(200)) + "\n```"
        for p in self.parts(md):
            self.assertLessEqual(len(p["html"]), 4096)

    def test_escaping_growth_over_4096(self):
        md = "\n".join("&" * 100 for _ in range(60))
        for p in self.parts(md):
            self.assertLessEqual(len(p["html"]), 4096)


class Look(unittest.TestCase):
    def test_long_fence_reopens_with_language(self):
        ps = mirror.build_mirror(1, "text", "```py\n" + "\n".join("c" * 50 for _ in range(200)) + "\n```")["parts"]
        self.assertGreater(len(ps), 1)
        for p in ps:
            self.assertTrue(p["html"].startswith('<pre><code class="language-py">'), p["html"][:40])
            self.assertTrue(p["html"].endswith("</code></pre>"))

    def test_table_width_switch(self):
        self.assertTrue(mirror.to_html("| a | b |\n|--|--|\n| 1 | 2 |").startswith("<pre>a  b\n-  -"))
        wide = mirror.to_html("| name | description of it |\n|--|--|\n| x | " + "y" * 40 + " |")
        self.assertEqual(wide, "▸ <b>name: x</b>\n   description of it: " + "y" * 40)

    def test_wide_table_keeps_first_header_and_header_only(self):
        h = "|" + "|".join(f"h{i}xxxxx" for i in range(8)) + "|\n|" + "-|" * 8
        body = mirror.to_html(h + "\n|1|2|3|4|5|6|7|8|")
        self.assertTrue(body.startswith("▸ <b>h0xxxxx: 1</b>"), body)
        only = mirror.to_html(h)
        self.assertTrue(only.startswith("▸ <b>h0xxxxx</b>\n   h1xxxxx"), only)
        self.assertIn("h7xxxxx", only)
        self.assertEqual(mirror.to_html("| a<b | " + "c" * 40 + " |\n|-|-|"), "▸ <b>a&lt;b</b>\n   " + "c" * 40)

    def test_italic_word_guard(self):
        self.assertEqual(mirror.inline_html("_a_ snake_case_name"), "<i>a</i> snake_case_name")


class Hardening(unittest.TestCase):
    def render_ok(self, md):
        ps = mirror.render(md)
        for h, p in ps:
            self.assertLessEqual(len(h), 4096)
            self.assertLessEqual(len(p), 4000)
            self.assertTrue(balanced(h), h)
        return ps

    def test_placeholder_bytes_never_raise(self):
        for t in ("`a` \x000\x00", "[a](http://x.y) \x010\x01 \x0099\x00", "\x00\x01"):
            self.render_ok(t)

    def test_lone_surrogate(self):
        m = mirror.build_mirror(1, "final", "a\ud800b")
        mirror.line(m)
        self.assertIn("a\ufffdb", m["parts"][0]["plain"])

    def test_render_never_raises(self):
        with mock.patch.object(mirror, "blocks", side_effect=RuntimeError):
            self.assertEqual(mirror.render("a <b>"), [("a &lt;b&gt;", "a <b>")])

    def test_misnested_inline_is_balanced(self):
        for t in ("***a***", "**a *b** c*", "_a **b_ c**", "[x *y](https://u.v) z*", "~~**a~~ b**"):
            self.render_ok(t)
        self.assertEqual(mirror.to_html("***a***"), "<b><i>a</i></b>")

    def test_one_line_fence_is_text(self):
        self.assertNotIn("<pre>", mirror.to_html("```x``` hello\n\nafter"))
        self.assertIn("hello", mirror.to_html("```x``` hello\n\nafter"))

    def test_fence_closing_rules(self):
        h = mirror.to_html("````md\n```\ninner\n```\n````\nafter")
        self.assertEqual(h, '<pre><code class="language-md">```\ninner\n```</code></pre>\n\nafter')
        h = mirror.to_html("~~~\na\n~~~\nb")
        self.assertEqual(h, "<pre>a</pre>\n\nb")
        h = mirror.to_html("```py\nA\n```js\nB\n```\nafter")
        self.assertEqual(h, '<pre><code class="language-py">A\n```js\nB</code></pre>\n\nafter')

    def test_hostile_language_pinned(self):
        self.assertEqual(mirror.to_html('```"><b>\nx\n```'), "<pre>x</pre>")
        self.assertEqual(mirror.to_html("```" + "a" * 31 + "\nx\n```"), "<pre>x</pre>")
        self.assertIn('language-' + "a" * 30 + '"', mirror.to_html("```" + "a" * 30 + "\nx\n```"))

    def test_ordered_list_with_sub_bullets_and_continuation(self):
        self.assertEqual(mirror.to_html("1. one\n   - sub\n2. two"), "1. one\n    ◦ sub\n2. two")
        self.assertEqual(mirror.to_html("- a\n  more\n- b"), "• a\n  more\n• b")

    def test_depth_four_and_tabs(self):
        h = mirror.to_html("- a\n  - b\n    - c\n      - d\n        - e")
        self.assertEqual(h.splitlines()[3], "            ‣ d")
        self.assertEqual(mirror.to_html("- a\n\t- b"), "• a\n    ◦ b")

    def test_heading_blank_before_not_after(self):
        self.assertEqual(mirror.to_html("intro\n# T\ntext\n### U\n- x"), "intro\n\n▌<b>T</b>\ntext\n\n▸ <b>U</b>\n• x")
        self.assertEqual(mirror.to_html("# \ntext"), "text")
        self.assertEqual(mirror.to_html("## T ##"), "▌<b>T</b>")

    def test_table_cells_and_width(self):
        self.assertEqual(mirror.to_html("| a | b |\n|--|--|\n| `x|y` | 2 \\| 3 |"), "<pre>a    b\n---  -----\nx|y  2 | 3</pre>")
        t = lambda w: mirror.to_html("| " + "a" * w + " | b |\n|--|--|\n| 1 | 2 |")  # noqa: E731
        self.assertTrue(t(31).startswith("<pre>"))  # 31 + 2 + 1 = 34
        self.assertTrue(t(32).startswith("▸"))  # 35
        self.assertTrue(mirror.to_html("| " + "😀" * 16 + " | b |\n|--|--|\n| 1 | 2 |").startswith("▸"))  # 32 + 3 wide
        self.assertTrue(mirror.to_html("| " + "日" * 16 + " | b |\n|--|--|\n| 1 | 2 |").startswith("▸"))

    def test_table_edges(self):
        self.assertEqual(mirror.render("| |\n|-|\n| |"), [])
        one = mirror.to_html("| " + "h" * 40 + " |\n|-|\n| v |")
        self.assertIn("h" * 40, one)
        self.assertIn("v", one)
        ragged = mirror.to_html("| a | b | c |\n|-|-|-|\n| 1 |")
        self.assertTrue(ragged.startswith("<pre>"))
        self.assertTrue(mirror.to_html("| " + " | ".join("c%d" % i for i in range(50)) + " |\n" + "|-" * 50 + "|\n| " + " | ".join("v" * 3 for _ in range(50)) + " |").startswith("▸"))

    def test_href_quote_escaped(self):
        self.assertIn('href="https://e.x/?a=%22&amp;b"', mirror.inline_html('[l](https://e.x/?a=%22&b)')) 
        self.assertIn("&quot;", mirror.inline_html('[l](https://e.x/"q)'))

    def test_exact_boundaries(self):
        self.assertEqual(len(self.render_ok("x" * 4000)), 1)
        self.assertEqual(len(self.render_ok("x" * 4001)), 2)
        self.assertEqual([len(h) for h, _ in mirror.render("&" * 819 + "x")], [4096])  # 819 * 5 + 1
        self.assertEqual(len(mirror.render("&" * 819 + "xx")), 2)  # 4097

    def test_long_paragraph_splits_at_space_without_losing_words(self):
        words = [f"w{i}" for i in range(1500)]
        ps = self.render_ok(" ".join(words))
        self.assertGreater(len(ps), 1)
        got = " ".join(p for _, p in ps).split()
        self.assertEqual(got, words)

    def test_large_inputs_render(self):
        # speed checked by hand (linear pack, 14k lines in 0.05 s); no wall-clock assert here
        self.assertTrue(mirror.render("- a b\n" * 40000))
        self.assertTrue(mirror.render("a &\n" * 40000))


class Fallback(unittest.TestCase):
    def post(self, text, errors):
        out = []

        def fake(u, d, timeout):
            out.append(urllib.parse.parse_qs(d.decode()))
            if errors and "parse_mode" in out[-1]:
                raise urllib.error.HTTPError(u, errors, "x", {}, None)

        with mock.patch.object(mirror.urllib.request, "urlopen", fake):
            mirror.post_official("T", 7, text, False)
        return out

    def test_400_sends_plain(self):
        out = self.post("**a** <b>", 400)
        self.assertEqual(out[-1]["text"], ["**a** <b>"])
        self.assertNotIn("parse_mode", out[-1])

    def test_other_errors_reraise(self):
        with self.assertRaises(urllib.error.HTTPError):
            self.post("x", 500)


class Golden(unittest.TestCase):
    def test_fixtures(self):
        self.assertEqual(golden.check(mirror.to_html, os.path.join(HERE, "fixtures"), os.environ.get("UPDATE_GOLDEN") == "1"), [])

    def test_harness(self):
        d = tempfile.mkdtemp(prefix="gold")
        try:
            with open(os.path.join(d, "a.md"), "w") as f:
                f.write("# hi <x>")
            self.assertEqual(len(golden.check(mirror.to_html, d)), 1)  # missing html
            self.assertEqual(golden.check(mirror.to_html, d, update=True), [])
            self.assertEqual(golden.check(mirror.to_html, d), [])
            with open(os.path.join(d, "a.html"), "w") as f:
                f.write("x")
            self.assertEqual(len(golden.check(mirror.to_html, d)), 1)  # differs
        finally:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
