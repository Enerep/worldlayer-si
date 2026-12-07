#!/usr/bin/env python3
"""Serve only public assets, with the same headers and clean URLs used on Vercel."""
import argparse
import json
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / 'public'
RULES = json.loads((ROOT / 'vercel.json').read_text())['headers']


class PreviewHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript', '.json': 'application/json'}

    def send_head(self):
        # Clean URLs: /treks/everest-base-camp serves its index.html without a redirect.
        path = urlsplit(self.path).path
        target = PUBLIC / path.lstrip('/')
        if path != '/' and not path.endswith('/') and target.is_dir() and (target / 'index.html').exists():
            self.path = self.path.replace(path, path + '/index.html', 1)
        return super().send_head()

    def end_headers(self):
        path = urlsplit(self.path).path.replace('/index.html', '')
        headers = {}
        for rule in RULES:
            if re.fullmatch(rule['source'], path):
                headers.update({h['key']: h['value'] for h in rule['headers']})
        headers['Cache-Control'] = 'no-store'
        for key, value in headers.items():
            self.send_header(key, value)
        super().end_headers()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=4312)
    args = parser.parse_args()
    handler = partial(PreviewHandler, directory=str(PUBLIC))
    with ThreadingHTTPServer(('127.0.0.1', args.port), handler) as server:
        print(f'WorldLayer preview: http://127.0.0.1:{args.port}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
