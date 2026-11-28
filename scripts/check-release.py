"""Confirm checksums, SDK ZIP identity and the standalone install request flow."""

from base64 import b64decode
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
import json
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
package = json.loads((ROOT / 'package.json').read_bytes())
version = package['version']
dist = ROOT / 'dist'
installer = dist / f'install-ks-doorbell-intercom-{version}.py'
bundle = dist / f'ks-doorbell-intercom-{version}.zip'
checksums = ''.join(f'{sha256(path.read_bytes()).hexdigest()}  {path.name}\n'
                    for path in (installer, bundle))
assert (dist / 'SHA256SUMS').read_text() == checksums
spec = spec_from_file_location('installer', installer)
module = module_from_spec(spec)
spec.loader.exec_module(module)
with ZipFile(BytesIO(b64decode(module.BUNDLE))) as embedded, ZipFile(bundle) as archive:
    plugin = archive.read('out/plugin.zip')
    metadata = archive.read('package.json')
    assert embedded.read('plugin.zip') == plugin == (ROOT / 'out/plugin.zip').read_bytes()
    assert embedded.read('package.json') == metadata


class MockServer:
    def __init__(self):
        self.requests = []

    def request(self, method, path, username, secret, *, body=None, content_type=None):
        self.requests.append((method, path, username, secret, body, content_type))
        if path == '/login':
            return b'{"username":"test-admin","token":"test-token"}'
        return b'ok'


server = MockServer()
module.install(server, 'test-admin', 'test-password')
endpoint = '/web/component/script/'
query = '?npmPackage=front-door-intercom'
assert server.requests == [
    ('GET', '/login', 'test-admin', 'test-password', None, None),
    ('POST', endpoint + 'setup' + query, 'test-admin', 'test-token', metadata, 'application/json'),
    ('POST', endpoint + 'deploy' + query, 'test-admin', 'test-token', plugin, 'application/zip'),
]
print('Verified release assets, package identity and installer request flow.')
