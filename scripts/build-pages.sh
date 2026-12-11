#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    echo "Usage: sh scripts/build-pages.sh OUTPUT_DIRECTORY" >&2
    exit 2
fi

output=$1
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
version=$(python3 "$root/scripts/marketplace-version.py")

mkdir -p "$output/media/demos"
cp -R "$root/site/." "$output/"
sed "s/@TOOLIUM_VERSION@/$version/g" "$root/site/index.html" > "$output/index.html"
sed "s/@TOOLIUM_VERSION@/$version/g" "$root/site/en/index.html" > "$output/en/index.html"
cp "$root/img"/icon.png "$root/img"/feature-editor.png "$root/img"/step-completion.png \
    "$root/img"/resource-preview.png "$root/img"/scenario-results.png \
    "$root/img"/resource-reverse-search.gif "$root/img"/jira-integrated-browser.gif "$output/media/"
cp "$root/img/demos/"*.gif "$root/img/demos/03-python-execute-steps.png" "$output/media/demos/"
