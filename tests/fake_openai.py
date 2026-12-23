"""Servidor falso de auth.openai.com y api.openai.com para Sign in with ChatGPT. Rechaza lo que
la documentación dice que rechaza el de verdad."""
import base64, hashlib, json, sys, threading, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT_FILE, LOG = sys.argv[1], sys.argv[2]
BAD = ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "prompt", "prompt_cache_retention",
       "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "previous_response_id"]
codes, valid, spent, lock = {}, {"refresh": None, "access": None}, [], threading.Lock()
count = 0

def b64(data): return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def answer(self, status, body, kind="application/json", headers={}):
        raw = body if isinstance(body, bytes) else json.dumps(body, indent=1).encode()
        self.send_response(status); self.send_header("Content-Type", kind); self.send_header("Content-Length", str(len(raw)))
        for k, v in headers.items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(raw)
    def note(self, what, data):
        with open(LOG, "a") as f: f.write(json.dumps({"path": what, "body": data, "auth": self.headers.get("Authorization")}) + "\n")

    def tokens(self, client, nonce, expires=3600):
        global count
        count += 1
        valid.update(refresh="r%d" % count, access="a%d" % count)
        claims = {"iss": base, "aud": [client], "sub": "user-1", "email": "ana@example.com", "exp": 4e9, "nonce": nonce}
        out = {"access_token": valid["access"], "refresh_token": valid["refresh"], "token_type": "Bearer", "expires_in": expires,
               "scope": "chatgpt.tokens.use.direct email offline_access openid profile resource.invoke"}
        if nonce: out["id_token"] = ".".join([b64(b"{}"), b64(json.dumps(claims).encode()), "x"])
        return out

    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/.well-known/openid-configuration": return self.answer(200, {"issuer": base, "revocation_endpoint": base + "/revoke"})
        if url.path == "/api/accounts/authorize":      # como si la persona aceptara
            q = dict(urllib.parse.parse_qsl(url.query)); self.note("authorize", q)
            codes["c1"] = q
            back = {"code": "c1", "state": q["state"]}
            if q["client_id"] == "dynamic_agent_client": back["client_id"] = "oaiagent_1"
            return self.answer(302, b"", headers={"Location": q["redirect_uri"] + "?" + urllib.parse.urlencode(back)})
        if url.path == "/v1/models":
            if self.headers.get("Authorization") != "Bearer %s" % valid["access"]: return self.answer(401, {"detail": "no"})
            return self.answer(200, {"models": [{"slug": "gpt-uno", "display_name": "GPT Uno", "visibility": "list", "context_window": 50000},
                                                {"slug": "oculto", "display_name": "X", "visibility": "hide"},
                                                {"slug": "gpt-soso", "display_name": "GPT Soso", "visibility": "list"}]})
        self.answer(404, {})

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/responses": return self.respond(json.loads(raw.decode("utf-8")))
        if self.path == "/exa": self.note("/exa", json.loads(raw)); return self.answer(200, {"result": {"content": [{"type": "text", "text": "hallado por Exa"}]}})
        q = dict(urllib.parse.parse_qsl(raw.decode())); self.note(self.path, q)
        if self.path == "/revoke": return self.answer(200, b"")
        if self.path != "/api/accounts/oauth/token": return self.answer(404, {})
        with lock:
            if q["grant_type"] == "authorization_code":
                asked = codes.pop(q["code"], None)
                good = asked and q["client_id"] == "oaiagent_1" and q["redirect_uri"] == asked["redirect_uri"] and q["resource"] == asked["resource"] \
                    and b64(hashlib.sha256(q["code_verifier"].encode()).digest()) == asked["code_challenge"]
                return self.answer(200, self.tokens(q["client_id"], asked["nonce"])) if good else self.answer(400, {"error": "invalid_grant"})
            if q["refresh_token"] != valid["refresh"]: return self.answer(400, {"error": "refresh_token_reused"})
            return self.answer(200, self.tokens(q["client_id"], ""))

    def fail(self, status, code, param=None): self.answer(status, {"error": {"message": "fallo " + code, "code": code, "param": param}})

    def respond(self, r):
        self.note("responses", r)
        if self.headers.get("Authorization") != "Bearer %s" % valid["access"]: return self.answer(401, {"detail": "no"})
        if r.get("store") is not False or r.get("stream") is not True or any(k in r for k in BAD): return self.fail(400, "subscription_sharing_unsupported_capability", "store")
        if any(i.get("role") == "system" for i in r["input"]): return self.fail(400, "invalid_request", "input")
        if r["model"] == "gpt-soso" and "reasoning" in r: return self.fail(400, "unsupported_parameter", "reasoning.summary")
        if {"type": "web_search"} in r.get("tools", []):
            if "rechaza" in r["input"][0]["content"][0]["text"]: return self.fail(400, "subscription_sharing_unsupported_capability", "tools")
            note = {"annotation": {"type": "url_citation", "title": "Oficial", "url": "https://oa.example/a"}}
            ev = [("response.output_text.delta", {"delta": "Sale "}), ("response.output_text.delta", {"delta": "en «enero»"}), ("response.output_text.annotation.added", note), ("response.completed", {"response": {}})]
            return self.answer(200, "".join("event: %s\ndata: %s\n\n" % (k, json.dumps(dict(v, type=k), ensure_ascii=False)) for k, v in ev).encode(), "text/event-stream")
        waiting = []
        for i in r["input"]:
            if i["type"] == "function_call": json.loads(i["arguments"]); waiting.append(i["call_id"])
            elif i["type"] == "function_call_output":
                if i["call_id"] not in waiting: return self.fail(400, "sin_llamada")
                waiting.remove(i["call_id"])
        if waiting: return self.fail(400, "sin_respuesta")
        last = r["input"][-1]
        user = [i for i in r["input"] if i.get("role") == "user"][-1]["content"][0]["text"]
        ev = []
        if user == "limite": return self.fail(429, "subscription_sharing_usage_limit_exceeded")
        if user == "a-medias": ev = [("response.output_text.delta", {"delta": "empiezo"}), ("response.failed", {"response": {"error": {"code": "subscription_sharing_usage_limit_exceeded", "message": "x"}}})]
        elif user.startswith("busca ") and last["type"] == "message":
            args = json.dumps({"query": user[6:]})
            ev = [("response.output_item.added", {"output_index": 0, "item": {"type": "function_call", "id": "fc0", "call_id": "call_0", "name": "web_search", "arguments": ""}}),
                  ("response.function_call_arguments.delta", {"item_id": "fc0", "delta": args})]
        elif user.startswith("lee ") and last["type"] == "message":
            ev = [("response.reasoning_summary_text.delta", {"delta": "pienso"}), ("response.output_item.done", {"output_index": 0, "item": {"type": "reasoning", "id": "rs", "encrypted_content": "SECRETO"}})]
            for n, path in enumerate(user[4:].split()):
                args = json.dumps({"path": path})
                ev += [("response.output_item.added", {"output_index": n + 1, "item": {"type": "function_call", "id": "fc%d" % n, "call_id": "call_%d" % n, "name": "read", "arguments": ""}}),
                       ("response.function_call_arguments.delta", {"item_id": "fc%d" % n, "delta": args[:5]}), ("response.function_call_arguments.delta", {"item_id": "fc%d" % n, "delta": args[5:]}),
                       ("response.output_item.done", {"output_index": n + 1, "item": {"type": "function_call", "id": "fc%d" % n, "call_id": "call_%d" % n, "name": "read", "arguments": args}})]
        else:
            said = "leído: " + " ".join(i["output"].strip() for i in r["input"] if i["type"] == "function_call_output") if last["type"] == "function_call_output" else "eco: " + user
            ev = [("response.output_text.delta", {"delta": said[i:i + 4]}) for i in range(0, len(said), 4)]
        if user != "a-medias": ev.append(("response.completed", {"response": {"usage": {"input_tokens": 11, "output_tokens": 5}}}))
        body = "".join("event: %s\ndata: %s\n\n" % (k, json.dumps(dict(v, type=k), ensure_ascii=False)) for k, v in ev)
        self.answer(200, body.encode(), "text/event-stream", {"x-codex-primary-used-percent": "41.6", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "4000000000"})

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
base = "http://127.0.0.1:%d" % server.server_address[1]
with open(PORT_FILE, "w") as f: f.write(base)
server.serve_forever()
