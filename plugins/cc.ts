// Los modelos de Claude con tu suscripción, a través de Claude Code: este plugin ejecuta el
// programa oficial (`claude -p`), en el que ya has entrado tú, y nunca ve tu clave.
//
// Claude Code trae sus propias herramientas; aquí se quitan todas y se le dan las de pro-agent
// por MCP. Así los permisos, los ganchos y los plugins son los de siempre:
//
//   1. llm:request lo arranca (o le manda lo nuevo) y lee su respuesta.
//   2. Si pide herramientas, se deja de leer: Claude Code espera, y pro-agent las ejecuta.
//   3. El siguiente llm:request deja los resultados donde los espera worker:cc, y sigue leyendo.
//
//   llm:request, llm:event, llm:model, llm:models, llm:context    el modelo (ver docs/plugins.md)
//   worker:cc                                                     un mensaje del servidor MCP
//   llm:tool                                                      busca en internet (web_search) con Claude Code
//   command:cc                                                    /cc: cómo está
//
// Opciones de tui.conf: cc_model, cc_effort, cc_context y cc_program.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "estatic:fs";
import { spawnSync } from "estatic:child_process";
import process from "estatic:process";
import JSON from "estatic:json";
import { jsonObjectGet, jsonObjectKeys, jsonArrayGet, jsonArrayLength, jsonAsBool, jsonAsString, jsonIsArray, jsonIsBool, jsonIsNull, jsonIsString } from "estatic:json";
import { parseFloat } from "estatic:number";
import { option, parseTranscript, record, shellQuote } from "pro-agent/common";
import { field, line } from "pro-agent/views";
import { foundBy } from "pro-agent/search/http";
import { UserMessage, home, numberAt, parseObject, privateFolder, quoted, textAt, userMessage } from "../lib/common";
import { readOrder, relay, startOrder } from "../lib/runner";

let model: string = "";
let effort: string = "";
let program: string = "claude";
let context: string = "200000";

@dlexport("plugin_info") function info(): string { return "cc\nllm:request,llm:event,llm:model,llm:models,llm:context,llm:tool,worker:cc,command:cc\nllm: los modelos de Claude con tu suscripción, a través de Claude Code\ncommand:cc: cómo está la sesión de Claude Code"; }

@dlexport("plugin_configure") function configure(options: string): Result<string> {
  model = option(options, "cc_model", "");
  effort = option(options, "cc_effort", "");
  program = option(options, "cc_program", program);
  context = option(options, "cc_context", context);
  return ok("");
}

const prefix: string = "mcp__pro__";

// --- El proceso y lo que sabe ---

let dir: string = "";
let made: number = 0;
let session: string = "";          // para retomarla si hay que arrancar otro proceso
let known: string[] = [];          // los registros de la conversación que ya tiene
let setup: string = "";            // modelo, prompt del sistema y herramientas con los que arrancó
let reading: boolean = false;      // la última respuesta no llegó entera
let answer: string = "";           // lo que contestó, y las llamadas que hizo
let calls: string[] = [];

function alive(): boolean { return dir.length > 0 && reading == false && existsSync(dir) && existsSync(dir + "/gone") == false; }

// Al borrar la carpeta, quien lo vigila lo cierra.
function drop(): void {
  if (dir.length > 0) rmSync(dir, { recursive: true });
  dir = "";
}

function put(name: string, text: string): boolean {
  return writeFileSync(dir + "/" + name + ".nuevo", text).isOk() && renameSync(dir + "/" + name + ".nuevo", dir + "/" + name).isOk();
}

// La conversación como la ve Claude Code: una línea de JSON con un mensaje del usuario.
function userLine(before: string, roles: string[], contents: string[]): string {
  const message: UserMessage = userMessage(roles, contents);
  let text: string = before + message.text;
  // Lo que empieza por "/" lo tomaría por una orden suya.
  if (text.startsWith("/")) text = " " + text;
  const images: string[] = message.images.map((data: string, i: number): string => "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":" + quoted(message.mimes[i]) + ",\"data\":\"" + data + "\"}}");
  return "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[" + [...images, "{\"type\":\"text\",\"text\":" + quoted(text) + "}"].join(",") + "]}}\n";
}

// Lo hablado antes con otro modelo, o antes de compactar o de cerrar, contado en el primer mensaje.
function told(roles: string[], contents: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < roles.length; i++) {
    const text: string = contents[i];
    if (roles[i] == "user") parts.push("[usuario]\n" + text);
    else if (roles[i] == "assistant" && text.length > 0) parts.push("[tú]\n" + text);
    else if (roles[i] == "file") parts.push("[archivo adjunto] " + text);
    else if (roles[i] == "image") parts.push("[imagen adjunta] " + text.split("\n")[0]);
    else if (roles[i] == "call") { const p: string[] = text.split("\n"); parts.push("[usaste " + p[1] + "] " + p.slice(2).join("\n")); }
    else if (roles[i] == "tool") parts.push("[resultado]\n" + text.substring(text.indexOf("\n") + 1));
  }
  return parts.length == 0 ? "" : "Lo que ya se ha hablado en esta conversación:\n<conversacion>\n" + parts.join("\n\n") + "\n</conversacion>\n\nSigue desde ahí. El mensaje de ahora:\n";
}

// Dónde empieza el mensaje del usuario que hay al final, con sus adjuntos.
function lastTurn(roles: string[]): number {
  let at: number = roles.length;
  while (at > 0 && ["user", "image", "file"].includes(roles[at - 1])) at = at - 1;
  return at;
}

function commandLine(system: string, resume: boolean): string[] {
  const out: string[] = ["env", "-u", "ANTHROPIC_API_KEY", "-u", "ANTHROPIC_AUTH_TOKEN", "-u", "CLAUDE_CODE_USE_BEDROCK", "-u", "CLAUDE_CODE_USE_VERTEX", "-u", "CLAUDE_CODE_USE_FOUNDRY",
    // Las herramientas esperan a que contestes a los permisos, y el contexto lo compacta pro-agent.
    "ENABLE_TOOL_SEARCH=false", "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0", "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0", "MAX_MCP_OUTPUT_TOKENS=100000", "DISABLE_AUTO_COMPACT=1", "PRO_AGENT_CC=" + dir,
    program, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    // Nada de lo suyo: ni herramientas, ni ajustes, ni órdenes. Sin permiso de lectura tampoco
    // mete por su cuenta los ficheros que se nombran con @: eso lo decide pro-agent.
    "--tools", "", "--setting-sources", "", "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", dir + "/mcp.json", "--allowedTools", "mcp__pro", "--disallowedTools", "Read(//**)",
    "--system-prompt-file", dir + "/system"];
  if (model.length > 0) { out.push("--model"); out.push(model); }
  if (effort.length > 0) { out.push("--effort"); out.push(effort); }
  if (resume) { for (const word of ["--resume", session, "--system-prompt-snapshot", "off"]) out.push(word); }
  return out;
}

function start(system: string, tools: string, message: string, resume: boolean): Result<string> {
  drop();
  made = made + 1;
  if (privateFolder(home("tmp")) == false) return err<string>("no se puede escribir en " + home("tmp"));
  dir = home("tmp/cc-" + numberToString(process.pid) + "-" + numberToString(made));
  rmSync(dir, { recursive: true });
  const server: string = "{\"mcpServers\":{\"pro\":{\"type\":\"stdio\",\"command\":\"/bin/sh\",\"args\":[\"-c\"," + quoted(relay) + "]}}}";
  if (privateFolder(dir) == false || mkdirSync(dir + "/results").isOk() == false || put("system", system) == false || put("tools", tools) == false || put("mcp.json", server) == false || put("message", message) == false) return err<string>("no se puede escribir en " + dir);
  if (resume == false) session = "";
  return ok("run\n" + startOrder(dir, process.pid, commandLine(system, resume)));
}

function request(payload: string): Result<string> {
  if (spawnSync("/bin/sh", ["-c", "command -v \"$1\"", "sh", program]).status != 0) return err<string>("no está Claude Code (" + program + "): https://code.claude.com/docs");
  const parsed = parseTranscript(payload);
  if (parsed.isOk() == false) return err<string>(parsed.error());
  let system: string = "";
  let tools: string = "";
  const roles: string[] = [];
  const contents: string[] = [];
  for (let i = 0; i < parsed.value().roles.length; i++) {
    const role: string = parsed.value().roles[i];
    if (role == "system") system = parsed.value().contents[i];
    else if (role == "tools") tools = parsed.value().contents[i];
    else if (role != "reasoning") { roles.push(role); contents.push(parsed.value().contents[i]); }
  }
  const all: string[] = roles.map((role: string, i: number): string => role + "\n" + contents[i]);
  // ¿Es lo que ya sabía más su respuesta?
  let at: number = known.length;
  let same: boolean = known.length > 0 && reading == false && all.length > at && known.every((one: string, i: number): boolean => one == all[i]);
  if (same && (answer.length > 0 || calls.length > 0)) { same = all[at] == "assistant\n" + answer; at = at + 1; }
  for (const id of calls) {
    same = same && at < all.length && roles[at] == "call" && contents[at].startsWith(id + "\n");
    at = at + 1;
  }
  const results: number[] = [];
  while (same && at < all.length && roles[at] == "tool") { results.push(at); at = at + 1; }
  // Lo que queda solo puede ser del usuario.
  same = same && results.length == calls.length && lastTurn(roles) <= at && (results.length > 0 || at < all.length);
  const waiting: boolean = calls.length > 0;
  const wanted: string = model + "\n" + tools + "\n" + system;
  const message: string = at < all.length ? userLine("", roles.slice(at), contents.slice(at)) : "";
  const usable: boolean = same && alive() && (waiting || wanted == setup);
  known = all;
  answer = "";
  calls = [];
  reading = true;
  if (usable) {
    for (const i of results) {
      const eol: number = contents[i].indexOf("\n");
      if (put("results/" + contents[i].substring(0, eol), contents[i].substring(eol + 1)) == false) return err<string>("no se puede escribir en " + dir);
    }
    if (message.length > 0 && put(waiting ? "next" : "message", message) == false) return err<string>("no se puede escribir en " + dir);
    return ok("run\n" + readOrder(dir));
  }
  setup = wanted;
  if (same && waiting == false && session.length > 0) return start(system, tools, message, true);
  const from: number = lastTurn(roles);
  const now: string = from < roles.length ? userLine(told(roles.slice(0, from), contents.slice(0, from)), roles.slice(from), contents.slice(from))
    : userLine(told(roles, contents), ["user"], ["(sigue con lo que estabas haciendo)"]);
  return start(system, tools, now, false);
}

// --- La respuesta ---

let blockTool: boolean = false;    // el bloque en curso es una llamada
let blockEmpty: boolean = true;
let before: string = "";           // tokens enviados, que llegan al empezar
let quotaNames: string[] = [];
let quotaRecords: string[] = [];

function delta(root: constRef<JsonValue>): string {
  const event: JsonValue = jsonObjectGet(root, "event");
  const kind: string = textAt(event, "type");
  if (kind == "message_start") {
    const usage: JsonValue = jsonObjectGet(jsonObjectGet(event, "message"), "usage");
    before = numberToString(numberAt(usage, "input_tokens") + numberAt(usage, "cache_read_input_tokens") + numberAt(usage, "cache_creation_input_tokens"));
    return "";
  }
  if (kind == "content_block_start") {
    const block: JsonValue = jsonObjectGet(event, "content_block");
    blockTool = textAt(block, "type") == "tool_use";
    blockEmpty = true;
    // Un texto detrás de otro (tras un mensaje en cola) no se pega al anterior.
    if (textAt(block, "type") == "text" && answer.length > 0) { answer = answer + "\n\n"; return record("text", "\n\n"); }
    if (blockTool == false) return "";
    calls.push(textAt(block, "id"));
    const name: string = textAt(block, "name");
    return record("call", numberToString(calls.length - 1) + "\n" + textAt(block, "id") + "\n" + (name.startsWith(prefix) ? name.substring(prefix.length) : name) + "\n");
  }
  if (kind == "content_block_delta") {
    const change: JsonValue = jsonObjectGet(event, "delta");
    const what: string = textAt(change, "type");
    if (what == "text_delta") { answer = answer + textAt(change, "text"); return record("text", textAt(change, "text")); }
    if (what == "thinking_delta") return record("reasoning", textAt(change, "thinking"));
    if (what != "input_json_delta" || textAt(change, "partial_json").length == 0) return "";
    blockEmpty = false;
    return record("call", numberToString(calls.length - 1) + "\n\n\n" + textAt(change, "partial_json"));
  }
  if (kind == "content_block_stop" && blockTool && blockEmpty) { blockTool = false; return record("call", numberToString(calls.length - 1) + "\n\n\n{}"); }
  if (kind != "message_delta") return "";
  const spent: string = record("usage", before + " " + numberToString(numberAt(jsonObjectGet(event, "usage"), "output_tokens")));
  if (textAt(jsonObjectGet(event, "delta"), "stop_reason") != "tool_use") return spent;
  reading = false;
  return spent + record("done", "");
}

function limits(root: constRef<JsonValue>): string {
  const data: JsonValue = jsonObjectGet(root, "rate_limit_info");
  const kind: string = textAt(data, "rateLimitType");
  const used: number = numberAt(data, "utilization");
  if (kind.length == 0 || used <= 0) return "";
  const name: string = kind == "five_hour" ? "5h" : kind == "seven_day" ? "7d" : kind.replace("seven_day_", "7d ");
  const text: string = name + "\n" + numberToString(Math.round(used * 100)) + "\n" + numberToString(numberAt(data, "resetsAt"));
  const at: number = quotaNames.indexOf(name);
  if (at < 0) { quotaNames.push(name); quotaRecords.push(text); } else quotaRecords[at] = text;
  return quotaRecords.map((one: string): string => record("quota", one)).join("");
}

function truth(root: constRef<JsonValue>, name: string): boolean {
  const value: JsonValue = jsonObjectGet(root, name);
  return jsonIsBool(value) && jsonAsBool(value);
}

function failure(root: constRef<JsonValue>): string {
  const list: JsonValue = jsonObjectGet(root, "errors");
  let text: string = textAt(root, "result");
  if (text.length == 0 && jsonIsArray(list)) {
    for (let i = 0; i < jsonArrayLength(list); i++) { if (jsonIsString(jsonArrayGet(list, i))) text = text + jsonAsString(jsonArrayGet(list, i)) + "\n"; }
  }
  if (text.length == 0) text = "Claude Code ha fallado: " + textAt(root, "subtype");
  const auth: boolean = text.includes("/login") || text.includes("authenticat") || text.includes("Invalid bearer token");
  return text.trim() + (auth ? "\nEntra en Claude Code con tu cuenta: ejecuta «" + program + " auth login» en otra terminal" : "");
}

function result(root: constRef<JsonValue>): string {
  const models: JsonValue = jsonObjectGet(root, "modelUsage");
  for (const name of jsonObjectKeys(models)) {
    const size: number = numberAt(jsonObjectGet(models, name), "contextWindow");
    if (size > 0) context = numberToString(size);
  }
  // Con un mensaje en cola viene otro turno detrás.
  if (existsSync(dir + "/next")) return record("seen", "");
  if (truth(root, "is_error")) {
    drop();
    known = [];
    const why: string = failure(root);
    // Con este estado el núcleo compacta la conversación y lo repite.
    return (why.toLowerCase().includes("too long") ? record("status", "413 0") : "") + record("error", why);
  }
  reading = false;
  return record("finish", textAt(root, "stop_reason") == "max_tokens" ? "length" : "stop") + record("done", "");
}

function event(text: string): string {
  const parsed = parseObject(text);
  if (parsed.isOk() == false) return "";
  const root: JsonValue = parsed.value();
  const kind: string = textAt(root, "type");
  if (textAt(root, "session_id").length > 0) session = textAt(root, "session_id");
  if (kind == "gone") { drop(); return record("seen", ""); }
  let out: string = "";
  if (kind == "stream_event") out = delta(root);
  else if (kind == "rate_limit_event") out = limits(root);
  else if (kind == "result") out = result(root);
  return out.length > 0 ? out : record("seen", "");
}

// --- El servidor MCP (en otro proceso): un mensaje por la entrada, su respuesta por la salida ---

function toolList(text: string): string {
  const out: string[] = [];
  for (const def of text.split("\n")) {
    const parsed = parseObject(def.trim());
    if (parsed.isOk() == false) continue;
    out.push("{\"name\":" + quoted(textAt(parsed.value(), "name")) + ",\"description\":" + quoted(textAt(parsed.value(), "description")) + ",\"inputSchema\":" + JSON.stringify(jsonObjectGet(parsed.value(), "parameters")) + "}");
  }
  return "{\"tools\":[" + out.join(",") + "]}";
}

// Espera a que pro-agent la ejecute. Puede tardar: a lo mejor te está preguntando.
function toolResult(folder: string, id: string): string {
  const path: string = folder + "/results/" + id;
  while (existsSync(path) == false) {
    if (existsSync(folder) == false || existsSync(folder + "/gone")) return "";
    spawnSync("sleep", ["0.05"]);
  }
  const text = readFileSync(path);
  rmSync(path);
  return text.isOk() ? text.value() : "error: no se ha podido leer el resultado";
}

function serve(folder: string): string {
  const input = readFileSync("/dev/stdin");
  const parsed = parseObject(input.isOk() ? input.value().trim() : "");
  if (parsed.isOk() == false) return "";
  const id: JsonValue = jsonObjectGet(parsed.value(), "id");
  if (jsonIsNull(id)) return "";      // un aviso: no espera respuesta
  const method: string = textAt(parsed.value(), "method");
  const params: JsonValue = jsonObjectGet(parsed.value(), "params");
  let reply: string = "";
  if (method == "initialize") reply = "{\"protocolVersion\":" + quoted(textAt(params, "protocolVersion")) + ",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"pro-agent\",\"version\":\"1\"}}";
  else if (method == "ping") reply = "{}";
  else if (method == "tools/list") {
    const tools = readFileSync(folder + "/tools");
    reply = toolList(tools.isOk() ? tools.value() : "");
  } else if (method == "tools/call") {
    const call: string = textAt(jsonObjectGet(params, "_meta"), "claudecode/toolUseId");
    // El identificador da nombre a un fichero.
    if (call.length > 0 && call.includes("/") == false) reply = "{\"content\":[{\"type\":\"text\",\"text\":" + quoted(toolResult(folder, call)) + "}]}";
  }
  const head: string = "{\"jsonrpc\":\"2.0\",\"id\":" + JSON.stringify(id) + ",";
  return head + (reply.length > 0 ? "\"result\":" + reply : "\"error\":{\"code\":-32601,\"message\":\"no se admite\"}") + "}";
}

// --- Buscar en internet: otro Claude Code, solo con su buscador y sin la conversación. Con "" lo hace tool_web ---

const searcher: string = "Busca en internet con WebSearch lo que se pide y responde con los datos que encuentres, sus fechas y las direcciones de donde salen. No añadas nada que no salga en la búsqueda.";
const ended: string = "\n[fin de la búsqueda]";

function search(query: string): string {
  if (query.trim().length == 0 || privateFolder(home("tmp")) == false) return "";
  const words: string[] = ["env", "-u", "ANTHROPIC_API_KEY", "-u", "ANTHROPIC_AUTH_TOKEN", "-u", "CLAUDE_CODE_USE_BEDROCK", "-u", "CLAUDE_CODE_USE_VERTEX", "-u", "CLAUDE_CODE_USE_FOUNDRY", "ENABLE_TOOL_SEARCH=false",
    program, "-p", "--no-session-persistence", "--tools", "WebSearch", "--allowedTools", "WebSearch", "--setting-sources", "", "--disable-slash-commands", "--strict-mcp-config", "--system-prompt", searcher];
  if (model.length > 0) { words.push("--model"); words.push(model); }
  // Fuera del proyecto, para que no lea nada de él.
  return "exec\n240\ncd " + shellQuote(home("tmp")) + " && printf %s " + shellQuote("Busca: " + query) + " | " + words.map((word: string): string => shellQuote(word)).join(" ") + " 2>/dev/null && printf %s " + shellQuote(ended);
}

function found(result: string): string {
  const at: number = result.lastIndexOf(ended);
  return at <= 0 ? "" : foundBy("Claude Code", result.substring(0, at).trim());
}

// --- /cc ---

const names: string[] = ["opus\tel último Opus", "sonnet\tel último Sonnet", "haiku\tel último Haiku", "fable\tel último Fable"];

const usageText: string = "Usa Claude Code con la cuenta en la que hayas entrado allí (claude auth login).\nPara elegirlo: /model cc, /model cc/opus, /model cc/sonnet… o cc/ y el nombre completo de un modelo.";

function command(roles: string[], contents: string[]): Result<string> {
  const last: string = contents[roles.length - 1];
  if (roles[roles.length - 1] != "result") return ok("exec\n30\nenv -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN " + shellQuote(program) + " auth status 2>&1");
  const text: string = last.substring(last.indexOf("\n") + 1);
  const open: number = text.indexOf("{");
  const parsed = parseObject(open < 0 ? "" : text.substring(open).trim());
  if (parsed.isOk() == false) return err<string>("Claude Code no contesta (" + program + "): " + text.trim());
  if (truth(parsed.value(), "loggedIn") == false) return ok("done\nClaude Code: sin entrar. Ejecuta «" + program + " auth login» en otra terminal.\n" + usageText);
  const details: string[] = [textAt(parsed.value(), "email"), textAt(parsed.value(), "subscriptionType"), "modelo " + (model.length > 0 ? model : "el de Claude Code")].filter((s: string): boolean => s.length > 0);
  return ok("done\nClaude Code: " + details.join(" · ") + "\n" + usageText);
}

@dlexport("plugin_call") function call(service: string, payload: string): Result<string> {
  if (service == "llm:request") return request(payload);
  if (service == "llm:event") return ok(event(payload));
  if (service == "llm:model") { if (payload.length > 0) model = payload; return ok(model); }
  if (service == "llm:models") return ok(names.map((row: string): string => row + " · suscripción de Claude").join("\n"));
  if (service == "llm:context") return ok(context);
  if (service == "worker:cc") {
    const reply: string = serve(payload);
    if (reply.length > 0) print(reply);
    return ok("");
  }
  if (service == "llm:tool") {
    const asked = parseTranscript(payload);
    if (asked.isOk() == false || asked.value().contents[0] != "web_search") return ok("");
    const values: string[] = asked.value().contents;
    return ok(values.length > 2 ? found(values[2]) : search(field(values[1], "query")));
  }
  if (service == "command:cc") {
    const parsed = parseTranscript(payload);
    return parsed.isOk() ? command(parsed.value().roles, parsed.value().contents) : err<string>(parsed.error());
  }
  return err<string>("servicio desconocido: " + service);
}

@dlexport("plugin_view") function view(surface: string, service: string, payload: string): Result<string> {
  if (surface != "terminal") return ok("");
  return ok(payload.split("\n").map((text: string, i: number): string => line(i == 0 ? "title" : "dim", text)).join(""));
}
