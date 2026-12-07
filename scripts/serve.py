#!/usr/bin/env python3
"""Static server for the ffmpeg.audio.wasm browser demos.

Use instead of `python3 -m http.server`: it sends the COOP/COEP headers that make
the pages cross-origin isolated (needed for the threaded full build), correct
MIME types for .wasm and .js, and disables caching.

    python3 scripts/serve.py [--port 8005] [--bind localhost] [--no-isolation]

--no-isolation leaves out COOP/COEP, to check that the decode demos work on a
plain static host.
"""

import argparse
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
DOCS = os.path.join(os.path.dirname(HERE), 'docs')


class DemoRequestHandler(SimpleHTTPRequestHandler):
    isolation = True

    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        '.wasm': 'application/wasm',
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.json': 'application/json',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
        '.opus': 'audio/ogg',
        '.flac': 'audio/flac',
        '.m4a': 'audio/mp4',
    }

    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        if self.isolation:
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cache-Control', 'no-store, no-cache, must-revalidate')
        super().end_headers()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--port', type=int, default=8005, help='port to listen on (default 8005)')
    parser.add_argument('--bind', default='localhost', help='address to bind to (default localhost)')
    parser.add_argument('--no-isolation', action='store_true',
                        help='do not send COOP/COEP headers (the full build demos will not work)')
    parser.add_argument('--directory', default=DOCS, help='directory to serve (default: the docs/ folder with the demos)')
    args = parser.parse_args()

    handler = type('Handler', (DemoRequestHandler,), {'isolation': not args.no_isolation})
    httpd = ThreadingHTTPServer((args.bind, args.port), partial(handler, directory=args.directory))
    mode = 'without COOP/COEP (not cross-origin isolated)' if args.no_isolation else 'with COOP/COEP (cross-origin isolated)'
    print(f'Serving {args.directory} {mode}\nListening on http://{args.bind}:{args.port}/', flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
