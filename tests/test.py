"""Prueba de extremo a extremo: pro-agent en un pseudoterminal, contra servidores falsos.
Uso: PRO_AGENT=../pro-agent python3 -I tests/test.py   (con build/*.so y pro-agent compilados)"""
import fcntl, json, os, pty, re, select, shutil, signal, stat, struct, subprocess, sys, tempfile, termios, time, urllib.request

import atexit
here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
agent = os.path.abspath(os.environ.get("PRO_AGENT", here + "/../pro-agent"))
work, home = tempfile.mkdtemp(), tempfile.mkdtemp()
W, H = 100, 40
failures = 0

class Screen:
    def __init__(self): self.rows = [[" "] * W for _ in range(H)]; self.r = self.c = 0; self.pending = b""
    def feed(self, data):
        self.pending += data
        try: s = self.pending.decode(); self.pending = b""
        except UnicodeDecodeError: return
        cut = re.search(r"\x1b(\[[?0-9;]*)?$", s)
        if cut: self.pending = s[cut.start():].encode(); s = s[:cut.start()]
        for m in re.finditer(r"\x1b\[([?0-9;]*)([A-Za-z])|(\r)|(\n)|([^\x1b\r\n])", s):
            if m.group(2) == "H":
                p = m.group(1).split(";"); self.r = int(p[0] or 1) - 1; self.c = int(p[1]) - 1 if len(p) > 1 else 0
            elif m.group(2) == "J": self.rows = [[" "] * W for _ in range(H)]
            elif m.group(3): self.c = 0
            elif m.group(4): self.r += 1
            elif m.group(5) and self.r < H and self.c < W: self.rows[self.r][self.c] = m.group(5); self.c += 1
    def text(self): return "\n".join("".join(r).rstrip() for r in self.rows)

def check(name, ok, screen=None):
    global failures
    print(("ok   " if ok else "FALLO ") + name, flush=True)
    if not ok:
        failures += 1
        if screen: print(screen.text())

def serve(script, name):
    port, log = home + "/" + name + ".port", home + "/" + name + ".log"
    open(log, "w").close()
    p = subprocess.Popen([sys.executable, "-I", here + "/tests/" + script, port, log])
    while not (os.path.exists(port) and os.path.getsize(port)): time.sleep(0.05)
    return p, open(port).read(), log

openai, openai_url, openai_log = serve("fake_openai.py", "openai")
claude, claude_url, claude_log = serve("fake_anthropic.py", "claude")
atexit.register(lambda: [p.kill() for p in (openai, claude)])
def lines(path): return [json.loads(l) for l in open(path)]
def put(path, text):
    with open(os.path.join(work, path), "w") as f: f.write(text)

conf = home + "/test.conf"
with open(conf, "w") as f:
    for p in ["llm_openai", "tool_read", "tool_write", "tool_bash", "tool_web", "commands", "welcome", "conversation", "prompt", "ask", "choose", "status", "usage", "models", "permissions"]: f.write("plugin %s/build/lib%s.so\n" % (agent, p))
    for p in ["chatgpt", "cc"]: f.write("plugin %s/build/%s.so\n" % (here, p))
    f.write("option llm_model base-falso\noption llm_base_url http://127.0.0.1:9\noption tool_root .\noption chatgpt_api_url %s/v1\noption chatgpt_auth_url %s\noption web_url %s/exa\n" % (openai_url, openai_url, openai_url))

env = {k: v for k, v in os.environ.items() if not re.match("CLAUDE|ANTHROPIC|OPENAI", k)}
env.update(HOME=home, DEEPSEEK_API_KEY="x", TERM="xterm", ANTHROPIC_BASE_URL=claude_url, CLAUDE_CODE_OAUTH_TOKEN="token-suscripcion", ANTHROPIC_API_KEY="clave-de-pago", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
program = agent + "/build/pro-agent"

def start(*args):
    pid, fd = pty.fork()
    if pid == 0: os.chdir(work); os.execve(program, ["pro-agent", "--config", conf, *args], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", H, W, 0, 0))
    return pid, fd, Screen()
def wait(fd, s, needle, seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        if select.select([fd], [], [], 0.05)[0]:
            try: s.feed(os.read(fd, 65536))
            except OSError: break
        if (needle(s.text()) if callable(needle) else needle in s.text()):
            while time.time() < end and select.select([fd], [], [], 0.03)[0]:
                try: s.feed(os.read(fd, 65536))
                except OSError: break
            return True
    return False
def send(fd, text): os.write(fd, text.encode()); time.sleep(0.15)
def close(pid, fd):
    try: os.write(fd, b"\x03")
    except OSError: pass
    time.sleep(0.5)
    try: os.kill(pid, signal.SIGKILL)
    except OSError: pass
    os.waitpid(pid, 0); os.close(fd)
def run(*args): return subprocess.run([program, "--config", conf, *args], cwd=work, env=env, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
def mine(): return [p for p in os.listdir("/proc") if p.isdigit() and home.encode() in read_proc(p)]
def read_proc(p):
    try: return open("/proc/%s/cmdline" % p, "rb").read()
    except OSError: return b""
def left(): return [read_proc(p).replace(b"\0", b" ")[:200] for p in mine() if b"cc-" in read_proc(p)]

put("a.txt", "contenido de a\n"); put("b.txt", "contenido de b\n"); put("nota.txt", "NOTASECRETA\n")

# --- ChatGPT ---
folder = home + "/.pro-agent/chatgpt"
pid, fd, s = start(); wait(fd, s, "herramientas:")
send(fd, "/model\r"); check("/model enseña los modelos de los plugins", wait(fd, s, "falta entrar: /chatgpt login") and "cc/opus" in s.text() and "› base" in s.text(), s); send(fd, "\x1b"); time.sleep(0.3)
send(fd, "/model chatgpt\r"); wait(fd, s, "modelo: chatgpt"); send(fd, "hola\r"); check("sin entrar, dice cómo", wait(fd, s, "entra con /chatgpt login"), s)
def login():
    send(fd, "/chatgpt login\r"); wait(fd, s, "Sigue en el navegador")
    url = open(folder + "/entrar.url").read().strip()
    return url, urllib.request.urlopen(url, timeout=10).read().decode()
url, page = login()
check("entra con el navegador", "Vuelve a pro-agent" in page and wait(fd, s, "ChatGPT: ana@example.com"), s)
asked = lines(openai_log)[0]["body"]
check("se registra como programa nuevo", asked["client_id"] == "dynamic_agent_client" and asked["agent_name_hint"] == "pro-agent" and asked["ext_agent_host_id"].startswith("urn:uuid:") and "chatgpt.tokens.use.direct" in asked["scope"].split() and asked["code_challenge_method"] == "S256")
check("enseña solo los modelos de la cuenta", "chatgpt/gpt-uno" in s.text() and "oculto" not in s.text(), s)
check("los tokens solo los lee la persona", stat.S_IMODE(os.stat(folder + "/session").st_mode) == 0o600 and stat.S_IMODE(os.stat(folder).st_mode) == 0o700 and not os.path.exists(folder + "/peticion") and not os.path.exists(folder + "/entrar.url"))
send(fd, "hola ñandú\r"); check("contesta", wait(fd, s, "eco: hola ñandú"), s)
check("tokens y suscripción al pie", wait(fd, s, "↑11 ↓5") and "5h" in s.text() and "41%" in s.text().replace(" ", ""), s)
send(fd, "lee a.txt b.txt\r"); check("usa las herramientas de pro-agent", wait(fd, s, "leído: contenido de a contenido de b"), s)
body = [l for l in lines(openai_log) if l["path"] == "responses"][-1]["body"]
kinds = [i["type"] for i in body["input"]]
check("devuelve el razonamiento cifrado delante de su llamada", kinds[-5:] == ["reasoning", "function_call", "function_call", "function_call_output", "function_call_output"] and body["input"][-5]["encrypted_content"] == "SECRETO")
check("las herramientas van en el formato de Responses", body["tools"][0]["type"] == "function" and "parameters" in body["tools"][0] and body["instructions"].startswith("Eres pro-agent"))
send(fd, "busca cuándo sale\r"); check("busca con ChatGPT", wait(fd, s, "Oficial https://oa.example/a") and "[buscado con ChatGPT]" in s.text() and "Sale en «enero»" in s.text() and "https://oa.example/a" in s.text(), s)
sought = [l for l in lines(openai_log) if l["path"] == "responses" and {"type": "web_search"} in l["body"].get("tools", [])][-1]["body"]
check("y solo manda lo que se busca", len(sought["input"]) == 1 and sought["input"][0]["content"][0]["text"] == "cuándo sale" and "pro-agent" not in sought["instructions"])
send(fd, "busca rechaza\r"); check("si el plan no lo permite, busca Exa", wait(fd, s, "hallado por Exa") and wait(fd, s, lambda t: "esc cancela ·" not in t.split("╭─")[0][-120:]) and any(l["path"] == "/exa" for l in lines(openai_log)), s)
tried = len(lines(openai_log)); send(fd, "busca rechaza otra vez\r"); wait(fd, s, lambda t: t.count("hallado por Exa") >= 3); time.sleep(0.5)
check("y no insiste", not any({"type": "web_search"} in l["body"].get("tools", []) for l in lines(openai_log)[tried:] if l["path"] == "responses") and any(l["path"] == "/exa" for l in lines(openai_log)[tried:]), s)
def session(**kw):
    text = open(folder + "/session").read()
    for k, v in kw.items(): text = re.sub("(?m)^%s=.*$" % k, "%s=%s" % (k, v), text)
    open(folder + "/session", "w").write(text)
session(expires=1); send(fd, "caducada\r"); check("renueva la sesión sola", wait(fd, s, "eco: caducada") and "refresh=r2" in open(folder + "/session").read(), s)
session(access="malo"); send(fd, "rechazada\r"); check("y también si OpenAI rechaza el token", wait(fd, s, "eco: rechazada") and "refresh=r3" in open(folder + "/session").read(), s)
os.mkdir(folder + "/lock"); session(expires=1); send(fd, "otro la renueva\r"); time.sleep(1.5); check("espera si la está renovando otro", "eco: otro" not in s.text())
os.rmdir(folder + "/lock"); check("y sigue", wait(fd, s, "eco: otro la renueva"), s)
send(fd, "limite\r"); check("dice que se acabó el plan, sin reintentar", wait(fd, s, "límite de uso de tu plan"), s)
send(fd, "/model gpt-soso\r"); wait(fd, s, "modelo: gpt-soso"); send(fd, "sin razonar\r"); check("se adapta a un modelo sin razonamiento", wait(fd, s, "eco: sin razonar"), s)
send(fd, "/model chatgpt/gpt-uno\r"); wait(fd, s, "modelo: chatgpt/gpt-uno"); send(fd, "a-medias\r"); time.sleep(0.5); check("un límite a media respuesta", wait(fd, s, lambda t: t.count("límite de uso") >= 2), s)
send(fd, "/models default chatgpt/gpt-uno\r"); check("se puede empezar siempre con él", wait(fd, s, "se empieza con chatgpt/gpt-uno"), s)
r = run("-p", "desde la orden"); check("-p lo usa", r.returncode == 0 and r.stdout.strip() == "eco: desde la orden")
r = run("--models"); check("--models los enseña", "chatgpt/gpt-soso" in r.stdout and "cc/opus" in r.stdout)
session(refresh="viejo", expires=1); send(fd, "ya no\r"); check("si la sesión ya no vale, pide entrar", wait(fd, s, "ha caducado: /chatgpt login"), s)
login(); check("vuelve a entrar con el mismo registro", wait(fd, s, lambda t: t.count("ChatGPT: ana") >= 1 and os.path.exists(folder + "/session")) and [l for l in lines(openai_log) if l["path"] == "authorize"][-1]["body"]["client_id"] == "oaiagent_1", s)
send(fd, "/chatgpt logout\r"); check("sale y lo anula en OpenAI", wait(fd, s, "Has salido de ChatGPT.") and lines(openai_log)[-1]["path"] == "/revoke" and not os.path.exists(folder + "/session"), s)
close(pid, fd); os.remove(home + "/.pro-agent/models")

# --- Claude Code ---
if not shutil.which("claude"): print("--   no está claude: no se prueba cc")
else:
    def sent(): return [l for l in lines(claude_log) if "body" in l]
    def spoken(body): return [m for m in body["messages"] if m["role"] != "system"]
    pid, fd, s = start("--model", "cc/opus"); wait(fd, s, "herramientas:")
    send(fd, "/cc\r"); check("/cc dice cómo está", wait(fd, s, "Claude Code: modelo opus"), s)
    send(fd, "hola ñandú\r"); check("contesta", wait(fd, s, "eco: hola ñandú"), s)
    one = sent()[-1]
    check("con la suscripción, no con la clave de pago", one["auth"] == "Bearer token-suscripcion" and one["key"] is None)
    check("solo con las herramientas de pro-agent", sorted(t["name"] for t in one["body"]["tools"]) == ["mcp__pro__" + n for n in ("bash", "read", "web_fetch", "web_search", "write")])
    check("y su prompt", any("Eres pro-agent" in b["text"] for b in one["body"]["system"]))
    check("tokens al pie", wait(fd, s, "↑113 ↓7"), s)
    use = lambda *calls: "usa " + json.dumps(calls)
    send(fd, use(["read", {"path": "a.txt"}], ["read", {"path": "b.txt"}]) + "\r"); check("dos herramientas a la vez, cada una con lo suyo", wait(fd, s, "resultados: contenido de a") and "| contenido de b" in s.text(), s)
    before = len(sent()); send(fd, use(["web_search", {"query": "algo «ñ»"}]) + "\r"); check("busca con Claude Code", wait(fd, s, "[buscado con Claude Code]", 60), s)
    wait(fd, s, lambda t: t.count("resultados:") >= 2); asked = [l["body"] for l in sent()[before:] if "Busca: algo «ñ»" in json.dumps(l["body"], ensure_ascii=False)]
    check("aparte, solo con su buscador y sin la conversación", len(asked) >= 1 and all([t["name"] for t in b["tools"]] in (["WebSearch"], ["web_search"]) and "hola ñandú" not in json.dumps(b, ensure_ascii=False) for b in asked) and all(l["key"] is None for l in sent()[before:]))
    send(fd, use(["write", {"path": "c.txt", "content": "hola"}]) + "\r"); check("los permisos los pide pro-agent", wait(fd, s, "¿Permitir write?") and not os.path.exists(work + "/c.txt"), s)
    send(fd, "y"); check("y al darlo se ejecuta", wait(fd, s, lambda t: os.path.exists(work + "/c.txt") and t.count("resultados:") >= 2), s)
    running = len([p for p in mine() if b"stream-json" in read_proc(p) and b"cc-watch" not in read_proc(p) and b"cc-read" not in read_proc(p)])
    check("sigue siendo el mismo proceso", running == 1)
    send(fd, use(["bash", {"command": "sleep 2; echo hecho"}]) + "\r"); wait(fd, s, "¿Permitir bash?"); send(fd, "y"); send(fd, "en cola\r")
    check("un mensaje en cola se contesta después", wait(fd, s, "eco: en cola"), s)
    send(fd, "mira @nota.txt\r"); wait(fd, s, "eco: mira @nota.txt"); check("Claude Code no lee ficheros por su cuenta", "NOTASECRETA" not in open(claude_log).read())
    send(fd, "/model cc/sonnet\r"); wait(fd, s, "modelo: cc/sonnet"); send(fd, "con otro\r"); wait(fd, s, "eco: con otro"); two = sent()[-1]["body"]
    check("cambiar de modelo conserva la conversación", "sonnet" in two["model"] and len(spoken(two)) > 8 and "hola ñandú" in json.dumps(spoken(two)[0], ensure_ascii=False), s)
    send(fd, "despacio\r"); time.sleep(3); send(fd, "\x1b"); check("esc lo cancela", wait(fd, s, "cancelado"), s)
    for _ in range(40):
        if any("cut" in l for l in lines(claude_log)): break
        time.sleep(0.2)
    check("y deja de gastar", any("cut" in l for l in lines(claude_log)))
    send(fd, "tras cancelar\r"); check("sigue después, contándole lo anterior", wait(fd, s, "eco: tras cancelar") and "<conversacion>" in json.dumps(spoken(sent()[-1]["body"])) and "hola ñandú" in json.dumps(spoken(sent()[-1]["body"]), ensure_ascii=False), s)
    put("grande.txt", "relleno de sobra\n" * 600)
    for n in range(2): send(fd, use(["read", {"path": "grande.txt", "limit": 590 + n}]) + "\r"); time.sleep(3)
    send(fd, "largo\r"); check("si no cabe, compacta", wait(fd, s, "no cabe en el modelo"), s)
    time.sleep(2); close(pid, fd); time.sleep(3)
    check("al cerrar no queda nada en marcha", left() == [] and [n for n in os.listdir(home + "/.pro-agent/tmp") if n.startswith("cc-")] == [])
    r = run("-p", use(["read", {"path": "a.txt"}]), "--model", "cc"); check("-p", r.returncode == 0 and r.stdout.strip() == "resultados: contenido de a")
    env.pop("CLAUDE_CODE_OAUTH_TOKEN"); r = run("-p", "x", "--model", "cc"); check("sin entrar, dice cómo", r.returncode == 1 and "claude auth login" in r.stderr + r.stdout)
    if failures: print(r)

shutil.rmtree(work); shutil.rmtree(home, ignore_errors=True)
print("todo bien" if failures == 0 else "%d fallo(s)" % failures); sys.exit(1 if failures else 0)
