"""Request handling shared by the app and whiteboard."""
from http.server import BaseHTTPRequestHandler


class LocalHandler(BaseHTTPRequestHandler):
    timeout = 60   # idle socket operations only, not the duration of a stream, upload or Sync
    sys_version = ""
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cross-Origin-Resource-Policy", "same-site")
        self.send_header("Referrer-Policy", "no-referrer")
        self.started = True
        super().end_headers()

    def handle_one_request(self):
        self.started = False
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            self.close_connection = True
            if not self.started:   # never append a second response to a live stream
                self.send(500, {"error": "Couldn't read this project. Check its files on the computer."})

    def cross_site_resource(self):
        return (self.headers.get("Sec-Fetch-Site") == "cross-site"
                and self.headers.get("Sec-Fetch-Mode") != "navigate")
