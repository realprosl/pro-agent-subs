"""Servidor falso de api.anthropic.com/v1/messages, para probar con el Claude Code de verdad."""
import json, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args): pass
    def answer(self, status, body, kind="application/json"):
        self.send_response(status); self.send_header("content-type", kind); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self): self.answer(404, b"{}")
    def do_POST(self):
        r = json.loads(self.rfile.read(int(self.headers["content-length"])) or b"{}")
        if not self.path.startswith("/v1/messages") or "count_tokens" in self.path: return self.answer(200, b'{"input_tokens":5}')
        with open(sys.argv[2], "a") as f: f.write(json.dumps({"auth": self.headers.get("Authorization"), "key": self.headers.get("x-api-key"), "body": r}) + "\n")
        turns = [m for m in r["messages"] if m["role"] != "system"]
        blocks = lambda m: m["content"] if isinstance(m["content"], list) else [{"type": "text", "text": m["content"]}]
        last = blocks(turns[-1])
        results = [b for b in last if b["type"] == "tool_result"]
        user = [b["text"] for m in turns if m["role"] == "user" for b in blocks(m) if b["type"] == "text"][-1].split("El mensaje de ahora:\n")[-1].strip()
        if any(t.get("type", "").startswith("web_search") for t in r.get("tools", [])): user = "encontrado «algo»"   # la búsqueda de Claude Code
        elif user.startswith("Busca: ") and not results:
            user = "usa " + json.dumps([["WebSearch", {"query": user[7:]}]])
        if user == "largo": return self.answer(400, b'{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 300000 tokens > 200000 maximum"}}')
        ev = [("message_start", {"message": {"id": "msg_%d" % time.time_ns(), "type": "message", "role": "assistant", "model": r["model"], "content": [], "stop_reason": None, "stop_sequence": None,
               "usage": {"input_tokens": 3, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 10, "output_tokens": 1}}})]
        stop = "end_turn"
        if user.startswith("usa ") and not results:
            stop = "tool_use"
            for n, (name, args) in enumerate(json.loads(user[4:])):
                raw = json.dumps(args)
                ev += [("content_block_start", {"index": n, "content_block": {"type": "tool_use", "id": "toolu_%d_%d" % (time.time_ns(), n), "name": name if name == "WebSearch" else "mcp__pro__" + name, "input": {}}}),
                       ("content_block_delta", {"index": n, "delta": {"type": "input_json_delta", "partial_json": raw[:4]}}), ("content_block_delta", {"index": n, "delta": {"type": "input_json_delta", "partial_json": raw[4:]}}),
                       ("content_block_stop", {"index": n})]
        else:
            said = "resultados: " + " | ".join(b["content"] if isinstance(b["content"], str) else b["content"][0]["text"] for b in results) if results else "eco: " + user
            ev += [("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}}), ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": said}}), ("content_block_stop", {"index": 0})]
        ev += [("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 7}}), ("message_stop", {})]
        frames = ["event: %s\ndata: %s\n\n" % (k, json.dumps(dict(v, type=k))) for k, v in ev]
        if user != "despacio": return self.answer(200, "".join(frames).encode(), "text/event-stream")
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        try:
            self.wfile.write("".join(frames[:3]).encode()); self.wfile.flush()
            for _ in range(200): time.sleep(0.1); self.wfile.write(b": sigo\n\n"); self.wfile.flush()
        except OSError:
            with open(sys.argv[2], "a") as f: f.write('{"cut": true}\n')
        self.close_connection = True

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as f: f.write("http://127.0.0.1:%d" % server.server_address[1])
server.serve_forever()
