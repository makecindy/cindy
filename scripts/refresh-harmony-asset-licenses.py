"""Refresh the reviewed inputs for licenses:generate after a bundled mobile asset changes.

Run from any directory with a frozen pnpm install. Only this maintenance command
reads the public npm registry. CI, HAP builds and licenses:generate work offline
from the committed inventory. No downloaded code is executed.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256, sha512
from io import BytesIO
import json
from pathlib import Path
import re
import struct
import tarfile
from urllib.parse import quote, urlparse
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
MODULES = ROOT / 'node_modules'
MOBILE_ASSETS = ROOT / 'apps/mobile/src/session/richContentAssets.generated.ts'
SNAPSHOT = ROOT / 'docs/legal/vendor/harmony-asset-licenses.json'


def manifest(name):
    return json.loads((MODULES / name / 'package.json').read_text())


def mapped_packages(sourcemap):
    for source in sourcemap['sources']:
        match = re.search(r'/\.pnpm/([^/]+)/node_modules/((?:@[^/]+/)?[^/]+)/', source)
        if match:
            locator, name = match.groups()
            encoded = name.replace('/', '+') + '@'
            if not locator.startswith(encoded):
                raise ValueError(f'Unknown upstream package locator: {locator}')
            yield name, locator[len(encoded):].split('_')[0]


def diagram_packages():
    mermaid = json.loads((MODULES / 'mermaid/dist/mermaid.min.js.map').read_text())
    packages = set(mapped_packages(mermaid))
    # The published Mermaid bundle contains prebuilt chunks of the sibling parser.
    # Match the actual embedded bytes before using that chunk's own source map.
    if len(mermaid['sources']) != len(mermaid['sourcesContent']):
        raise ValueError('Incomplete Mermaid source map')
    for source, content in zip(mermaid['sources'], mermaid['sourcesContent']):
        if source.startswith('../../parser/'):
            chunk = MODULES / '@mermaid-js/parser' / source.removeprefix('../../parser/')
            if chunk.read_text() != content:
                raise ValueError(f'Installed parser does not match the embedded chunk: {source}')
            packages.update(mapped_packages(json.loads(Path(str(chunk) + '.map').read_text())))
        elif '/.pnpm/' not in source and not source.startswith('../src/'):
            raise ValueError(f'Unreviewed diagram source: {source}')
    # rough.esm.js is itself prebundled without a map. Versions come from roughjs
    # 4.6.6 package-lock.json at 56a2762171b1294d643501e8d14f120db6b27bd7.
    if ('roughjs', '4.6.6') not in packages:
        raise ValueError('Review the dependency versions embedded in the new rough.js bundle')
    packages.update([('hachure-fill', '0.5.2'), ('path-data-parser', '0.1.0'),
                     ('points-on-curve', '0.2.0'), ('points-on-path', '0.2.1')])
    for name in ['mermaid', '@mermaid-js/parser', '@ungap/structured-clone', 'katex']:
        packages.add((name, manifest(name)['version']))
    return packages


def fetch(url):
    if urlparse(url).scheme != 'https' or urlparse(url).hostname != 'registry.npmjs.org':
        raise ValueError(f'Unexpected registry URL: {url}')
    with urlopen(url, timeout=35) as response:
        return response.read()


def package_notice(identity):
    name, version = identity
    metadata = json.loads(fetch(f'https://registry.npmjs.org/{quote(name, safe="")}/{version}'))
    archive = fetch(metadata['dist']['tarball'])
    digest = 'sha512-' + base64.b64encode(sha512(archive).digest()).decode()
    if digest != metadata['dist']['integrity']:
        raise ValueError(f'Integrity mismatch for {name}@{version}')
    with tarfile.open(fileobj=BytesIO(archive), mode='r:gz') as tar:
        files = {}
        for member in tar.getmembers():
            if member.isfile() and re.fullmatch(r'[^/]+/(?:licen[cs]e|copying|notice|unlicense)(?:[.-][^/]*)?', member.name, re.I):
                files[member.name] = tar.extractfile(member).read().decode('utf-8-sig').strip()
        package = json.load(tar.extractfile('package/package.json'))
    if package['name'] != name or package['version'] != version or not files:
        raise ValueError(f'Missing notice or wrong artifact for {name}@{version}')
    return dict(name=name, version=version, license=package.get('license'),
                url=metadata['dist']['tarball'], licenseText='\n\n'.join(files[k] for k in sorted(files)))


def font_licenses():
    notices = set()
    for font in sorted((MODULES / 'katex/dist/fonts').glob('*.woff2')):
        # The TTF and WOFF2 variants originate from the same named font.
        raw = font.with_suffix('.ttf').read_bytes()
        table_count, = struct.unpack_from('>H', raw, 4)
        offset = next(struct.unpack_from('>I', raw, i + 8)[0] for i in range(12, 12 + 16 * table_count, 16)
                      if raw[i:i + 4] == b'name')
        _, count, strings = struct.unpack_from('>3H', raw, offset)
        labels = set()
        for i in range(count):
            platform, _, _, key, size, at = struct.unpack_from('>6H', raw, offset + 6 + 12 * i)
            if platform in (0, 3) and key == 13:
                start = offset + strings + at
                labels.add(raw[start:start + size].decode('utf-16be'))
        if not labels or any('SIL Open Font License, Version 1.1' not in label for label in labels):
            raise ValueError(f'Review font terms: {font.name}')
        notices.update(labels)
    if not notices:
        raise ValueError('Missing KaTeX fonts')
    return '\n\n'.join(sorted(notices))


def main():
    packages = diagram_packages()
    # The native mention picker reuses the mobile pronunciation dictionary.
    packages.add(('pinyin-pro', manifest('pinyin-pro')['version']))
    # These are paths copied out of an icon set, not the entire native RN package.
    icons = [('lucide-react-native', '0.468.0'), ('simple-icons', '16.27.0')]
    with ThreadPoolExecutor(max_workers=6) as pool:
        runtime = list(pool.map(package_notice, sorted(packages)))
        artwork = list(pool.map(package_notice, icons))
    snapshot = {'assetSha256': sha256(MOBILE_ASSETS.read_text().encode()).hexdigest(),
                'packages': runtime, 'icons': artwork, 'fontNotices': font_licenses()}
    SNAPSHOT.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
