"""Golden harness: each fixtures/*.md renders (to_html) and must equal the sibling *.html literally.
UPDATE_GOLDEN=1 rewrites the .html files. No fixtures -> nothing to compare."""
import glob, os


def check(render, directory, update=False):
    """Return a list of mismatch descriptions (empty = all good)."""
    bad = []
    for md in sorted(glob.glob(os.path.join(directory, "*.md"))):
        out, want = md[:-3] + ".html", None
        with open(md, encoding="utf-8") as f:
            got = render(f.read())
        if update:
            with open(out, "w", encoding="utf-8") as f:
                f.write(got)
            continue
        if not os.path.exists(out):
            bad.append(f"{os.path.basename(out)}: missing (run with UPDATE_GOLDEN=1)")
            continue
        with open(out, encoding="utf-8") as f:
            want = f.read()
        if got != want:
            bad.append(f"{os.path.basename(out)}: differs")
    return bad
