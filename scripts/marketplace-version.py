"""Print the newest stable Toolium Cucumber version in Visual Studio Marketplace."""

import json
import re
import sys
from urllib.error import URLError
from urllib.request import Request, urlopen

GALLERY_URL = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery"
EXTENSION_ID = "manon42bcn.toolium-cucumber"
PRERELEASE_PROPERTY = "Microsoft.VisualStudio.Code.PreRelease"
STABLE_VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")


def latest_stable_version(gallery_response):
    stable_versions = []
    for result in gallery_response["results"]:
        for extension in result["extensions"]:
            publisher = extension["publisher"]["publisherName"]
            name = extension["extensionName"]
            if f"{publisher}.{name}".lower() != EXTENSION_ID:
                continue
            for entry in extension["versions"]:
                version = entry["version"]
                properties = entry.get("properties") or []
                prerelease = any(
                    prop["key"] == PRERELEASE_PROPERTY for prop in properties
                )
                if STABLE_VERSION.fullmatch(version) and not prerelease:
                    stable_versions.append(version)

    if not stable_versions:
        raise ValueError(f"No stable version found for {EXTENSION_ID}")
    return max(stable_versions, key=lambda version: tuple(map(int, version.split("."))))


def main():
    # Match the extension by name and request versions with their properties,
    # including the VS Code prerelease marker.
    query = {
        "filters": [
            {
                "pageNumber": 1,
                "pageSize": 1,
                "criteria": [{"filterType": 7, "value": EXTENSION_ID}],
            }
        ],
        "assetTypes": [],
        "flags": 1 | 16,
    }
    request = Request(
        GALLERY_URL,
        data=json.dumps(query).encode("utf-8"),
        headers={
            "Accept": "application/json;api-version=3.0-preview.1",
            "Content-Type": "application/json",
        },
    )
    try:
        with urlopen(request, timeout=15) as response:
            version = latest_stable_version(json.load(response))
    except (URLError, TimeoutError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Could not read the stable Marketplace version: {error}")
    print(version)


if __name__ == "__main__":
    main()
