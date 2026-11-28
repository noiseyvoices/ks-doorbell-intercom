"""Package the Scrypted build and standalone installer from one SDK ZIP."""

from base64 import b64encode
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from textwrap import wrap
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
PUBLIC_NAME = 'ks-doorbell-intercom'
OUT = ROOT / 'dist'


def write_zip(destination, entries):
    with ZipFile(destination, 'w') as archive:
        for name, data in entries.items():
            info = ZipInfo(name)
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, data)


def main():
    metadata = (ROOT / 'package.json').read_bytes()
    package = json.loads(metadata)
    if package['name'] != 'front-door-intercom':
        raise SystemExit('The Scrypted package name must stay front-door-intercom for upgrades.')
    version = package['version']
    source = (ROOT / 'src/discovery.ts').read_text()
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[\w.-]+)?', version) or (
        f"export const VERSION = '{version}';" not in source
    ):
        raise SystemExit('Match the Scrypted package version and the intercom version before releasing.')

    plugin = ROOT / 'out/plugin.zip'
    with ZipFile(plugin) as archive:
        if archive.testzip() or 'main.nodejs.js' not in archive.namelist():
            raise SystemExit('Build a valid out/plugin.zip before packaging the release.')
    notices = {name: (ROOT / name).read_bytes() for name in ('LICENSE', 'THIRD-PARTY-NOTICES.txt')}
    payload = {'package.json': metadata, 'out/plugin.zip': plugin.read_bytes()}
    OUT.mkdir(exist_ok=True)
    sdk_bundle = OUT / f'{PUBLIC_NAME}-{version}.zip'
    write_zip(sdk_bundle, {
        **payload, **notices, 'README.md': (ROOT / 'README.md').read_bytes(),
    })

    installer_bundle = BytesIO()
    write_zip(installer_bundle, {'package.json': metadata, 'plugin.zip': payload['out/plugin.zip']})
    encoded = wrap(b64encode(installer_bundle.getvalue()).decode('ascii'), 88)
    source_bundle = 'BUNDLE = (\n' + ''.join(f'    "{line}"\n' for line in encoded) + ')'
    template = (ROOT / 'scripts/install-template.py').read_text(encoding='utf-8')
    banner = ''.join(f'# {line}\n' for file in notices.values()
                     for line in file.decode('utf-8').splitlines() + [''])
    installer_source = banner + template.replace('__BUNDLE__', source_bundle)
    compile(installer_source, '<release installer>', 'exec')
    installer = OUT / f'install-{PUBLIC_NAME}-{version}.py'
    installer.write_text(installer_source, encoding='utf-8')
    checksums = ''.join(f'{sha256(path.read_bytes()).hexdigest()}  {path.name}\n'
                        for path in (installer, sdk_bundle))
    (OUT / 'SHA256SUMS').write_text(checksums)
    print(checksums, end='')


if __name__ == '__main__':
    main()
