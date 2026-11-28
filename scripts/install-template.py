"""Install KS Doorbell Intercom on a Scrypted server."""

import argparse
import base64
import getpass
import hashlib
import http.client
import io
import json
import ssl
import sys
import zipfile
from urllib.parse import urlencode, urlsplit

__BUNDLE__


def management_address(value):
    address = urlsplit(value.strip() if '://' in value else 'https://' + value.strip())
    if (address.scheme != 'https' or not address.hostname or address.username is not None
            or address.path not in ('', '/') or address.query or address.fragment):
        raise ValueError('Enter the Scrypted HTTPS management address, e.g. 192.168.1.20:10443.')
    return address.hostname, address.port or 10443


class ScryptedConnection:
    def __init__(self, host, port):
        self.host = host
        self.port = port
        self.context = ssl.create_default_context()
        self.fingerprint = None

    def connect(self):
        connection = http.client.HTTPSConnection(
            self.host, self.port, context=self.context, timeout=25)
        try:
            connection.connect()
            if self.fingerprint is not None:
                certificate = connection.sock.getpeercert(binary_form=True)
                if hashlib.sha256(certificate).digest() != self.fingerprint:
                    raise ValueError('Scrypted presented a different certificate. Stopping.')
            return connection
        except BaseException:
            connection.close()
            raise

    def check_certificate(self):
        try:
            self.connect().close()
        except ssl.SSLCertVerificationError:
            # Read the certificate before sending any credentials, then pin it
            # for this run if the user recognizes the management endpoint.
            self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            self.context.check_hostname = False
            self.context.verify_mode = ssl.CERT_NONE
            connection = self.connect()
            try:
                self.fingerprint = hashlib.sha256(
                    connection.sock.getpeercert(binary_form=True)).digest()
            finally:
                connection.close()
            print('Could not verify the Scrypted certificate automatically.')
            print('SHA-256 fingerprint:', self.fingerprint.hex(':').upper())
            if input('Trust this certificate for this install? [y/N] ').strip().lower() not in ('y', 'yes'):
                raise ValueError('Certificate was not accepted.')

    def request(self, method, path, username, secret, *, body=None, content_type=None):
        credentials = base64.b64encode(f'{username}:{secret}'.encode('utf-8')).decode('ascii')
        headers = {'Authorization': 'Basic ' + credentials}
        if content_type:
            headers['Content-Type'] = content_type
        connection = self.connect()
        try:
            connection.request(method, path, body, headers)
            response = connection.getresponse()
            if not 200 <= response.status < 300:
                if response.status in (401, 403):
                    raise ValueError(f'{path} returned HTTP {response.status}. Check the Scrypted admin login.')
                raise ValueError(f'{path} returned HTTP {response.status}.')
            return response.read(1024 * 1024)
        finally:
            connection.close()


def install(connection, username, password):
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(BUNDLE))) as archive:
        metadata = archive.read('package.json')
        plugin = archive.read('plugin.zip')
    package = json.loads(metadata)
    query = '?' + urlencode({'npmPackage': package['name']})
    login = json.loads(connection.request('GET', '/login', username, password))
    token = login.get('token')
    if not isinstance(token, str) or not token:
        raise ValueError('Scrypted did not return an admin login token.')
    account = login.get('username') or username
    connection.request('POST', '/web/component/script/setup' + query, account, token,
                       body=metadata, content_type='application/json')
    connection.request('POST', '/web/component/script/deploy' + query, account, token,
                       body=plugin, content_type='application/zip')
    print(f"Installed KS Doorbell Intercom {package['version']}.")
    print('In Scrypted, open Front Door Intercom to configure doorbells and kiosks.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('address', nargs='?', help='Scrypted HTTPS address or host[:port]')
    args = parser.parse_args()
    try:
        host, port = management_address(args.address or input('Scrypted address: '))
        connection = ScryptedConnection(host, port)
        connection.check_certificate()
        username = input('Scrypted admin username: ').strip()
        if not username or ':' in username:
            raise ValueError('Enter a Scrypted admin username.')
        password = getpass.getpass('Scrypted admin password: ')
        install(connection, username, password)
    except (OSError, ValueError, EOFError, http.client.HTTPException) as error:
        print(f'Install failed: {error}', file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print('\nInstall cancelled.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
