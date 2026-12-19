import argparse
import json
from pathlib import Path
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


EXTENSION_FILES = (
    "manifest.json",
    "content.js",
    "panel.css",
    "settings.html",
    "settings.css",
    "settings.js",
)


def git(*args):
    return subprocess.check_output(["git", *args])


def main():
    parser = argparse.ArgumentParser(description="Package the browser extension from the checked-out commit.")
    parser.add_argument("tag")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    revision = git("rev-parse", "HEAD").strip().decode("ascii")
    contents = {name: git("show", f"{revision}:{name}") for name in EXTENSION_FILES}
    manifest = json.loads(contents["manifest.json"])
    if args.tag != f"v{manifest['version']}":
        parser.error(f"{args.tag} does not match manifest version {manifest['version']}")

    referenced = {manifest["action"]["default_popup"]}
    for script in manifest["content_scripts"]:
        referenced.update(script.get("css", ()))
        referenced.update(script.get("js", ()))
    if missing := referenced - contents.keys():
        parser.error(f"Files referenced by manifest are missing from the packager: {', '.join(sorted(missing))}")

    with ZipFile(args.output, "w") as archive:
        archive.comment = revision.encode("ascii")
        for name, data in contents.items():
            archive.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
    print(f"Packaged {args.tag} from {revision}")


if __name__ == "__main__":
    main()
