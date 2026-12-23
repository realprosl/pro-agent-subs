// Los modelos de OpenAI con tu suscripción de ChatGPT, por la vía oficial para programas de código
// abierto: https://developers.openai.com/siwc/token-sharing-open-source
//
//   llm:request, llm:event, llm:model, llm:models, llm:context    el modelo (ver docs/plugins.md)
//   llm:tool                                                      busca en internet (web_search) con OpenAI
//   command:chatgpt                                               /chatgpt: entrar, salir, cómo está
//
// Opciones de tui.conf: chatgpt_model, chatgpt_effort (low, medium, high…) y chatgpt_context.
import { rmSync } from "estatic:fs";
import { spawnSync } from "estatic:child_process";
import process from "estatic:process";
import { jsonObjectGet, jsonArrayGet, jsonArrayLength, jsonIsArray, jsonIsObject } from "estatic:json";
import { parseInt, parseFloat } from "estatic:number";
import { option, parseTranscript, record, shellQuote } from "pro-agent/common";
import { field, line } from "pro-agent/views";
import { Answer, foundBy, isResting, post, received, rest } from "pro-agent/search/http";
import { UserMessage, home, numberAt, parseObject, privateFolder, quoted, readText, textAt, userMessage, writePrivate } from "../lib/common";
import { accessToken, clearSession, discovery, email, exchange, expireNow, expired, failureOf, finishLogin, finishRefresh, folder, forgetAccount, loginUrl, refresh, revocation, setIssuer, signedIn } from "../lib/session";

let api: string = "https://api.openai.com/v1";
let model: string = "";
let effort: string = "";
let context: string = "";

@dlexport("plugin_info") function info(): string { return "chatgpt\nllm:request,llm:event,llm:model,llm:models,llm:context,llm:tool,command:chatgpt\nllm: los modelos de OpenAI con tu suscripción de ChatGPT\ncommand:chatgpt: entrar en ChatGPT, salir y ver cómo está"; }

@dlexport("plugin_configure") function configure(options: string): Result<string> {
  model = option(options, "chatgpt_model", "");
  effort = option(options, "chatgpt_effort", "");
  context = option(options, "chatgpt_context", "");
  // Para las pruebas.
  api = option(options, "chatgpt_api_url", api);
  const auth: string = option(options, "chatgpt_auth_url", "");
  if (auth.length > 0) setIssuer(auth);
  return ok("");
}

// --- Modelos: "id\tnombre\tcontexto", como los da OpenAI para esta cuenta ---

function modelRows(): string[] { return readText(folder() + "/models").split("\n").filter((row: string): boolean => row.length > 0); }
function currentModel(): string {
  if (model.length > 0) return model;
  const rows: string[] = modelRows();
  return rows.length > 0 ? rows[0].split("\t")[0] : "";
}

function saveModels(body: string): string {
  const parsed = parseObject(body);
  if (parsed.isOk() == false) return "OpenAI no ha dado la lista de modelos";
  const root: JsonValue = parsed.value();
  const list: JsonValue = jsonObjectGet(root, "models");
  if (jsonIsArray(list) == false) return "OpenAI no ha dado la lista de modelos: " + failureOf(root);
  const rows: string[] = [];
  for (let i = 0; i < jsonArrayLength(list); i++) {
    const one: JsonValue = jsonArrayGet(list, i);
    if (textAt(one, "visibility") != "list" || textAt(one, "slug").length == 0) continue;
    const size: number = numberAt(one, "context_window");
    rows.push(textAt(one, "slug") + "\t" + textAt(one, "display_name") + "\t" + (size > 0 ? numberToString(size) : ""));
  }
  if (rows.length == 0) return "tu cuenta no tiene ningún modelo disponible";
  return writePrivate(folder() + "/models", rows.join("\n") + "\n") ? "" : "no se puede escribir en " + folder();
}

function models(): string {
  if (signedIn() == false) return "\tsuscripción de ChatGPT · falta entrar: /chatgpt login";
  const rows: string[] = modelRows().map((row: string): string => row.split("\t").slice(0, 2).join("\t") + " · suscripción de ChatGPT");
  return rows.length > 0 ? rows.join("\n") : "\tsuscripción de ChatGPT · falta la lista: /chatgpt models";
}

function contextSize(): string {
  if (context.length > 0) return context;
  for (const row of modelRows()) {
    const fields: string[] = row.split("\t");
    if (fields[0] == currentModel() && fields[2].length > 0) return fields[2];
  }
  return "128000";
}

// --- La petición ---

// OpenAI no guarda la conversación (store: false): el razonamiento vuelve cifrado, y hay que
// devolvérselo delante de la llamada a la que llevó. Solo lo entiende el modelo que lo escribió.
let sealed: Map<string, string> = new Map<string, string>();
let loose: string[] = [];          // el de la respuesta en curso, aún sin llamada
let plain: boolean = false;        // el modelo no admite los ajustes de razonamiento

function setModel(name: string): string {
  if (name.length > 0 && name != currentModel()) { model = name; sealed.clear(); plain = false; }
  return currentModel();
}

function userItem(roles: string[], contents: string[]): string {
  const message: UserMessage = userMessage(roles, contents);
  const images: string[] = message.images.map((data: string, i: number): string => "{\"type\":\"input_image\",\"image_url\":\"data:" + message.mimes[i] + ";base64," + data + "\"}");
  return "{\"type\":\"message\",\"role\":\"user\",\"content\":[" + ["{\"type\":\"input_text\",\"text\":" + quoted(message.text) + "}", ...images].join(",") + "]}";
}

function requestBody(roles: string[], contents: string[]): string {
  const input: string[] = [];
  const tools: string[] = [];
  let instructions: string = "";
  let from: number = 0;      // dónde empieza el mensaje del usuario, con lo que lleva delante
  for (let i = 0; i < roles.length; i++) {
    const role: string = roles[i];
    const content: string = contents[i];
    if (role == "image" || role == "file") continue;
    if (role == "user") input.push(userItem(roles.slice(from, i + 1), contents.slice(from, i + 1)));
    else if (role == "system") instructions = content;
    else if (role == "assistant" && content.length > 0) input.push("{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":" + quoted(content) + "}]}");
    else if (role == "call") {
      const parts: string[] = content.split("\n");
      const thought: string = sealed.get(parts[0]) ?? "";
      if (thought.length > 0) input.push(thought);
      input.push("{\"type\":\"function_call\",\"call_id\":" + quoted(parts[0]) + ",\"name\":" + quoted(parts[1]) + ",\"arguments\":" + quoted(parts.slice(2).join("\n")) + "}");
    } else if (role == "tool") {
      const eol: number = content.indexOf("\n");
      input.push("{\"type\":\"function_call_output\",\"call_id\":" + quoted(content.substring(0, eol)) + ",\"output\":" + quoted(content.substring(eol + 1)) + "}");
    } else if (role == "tools") {
      for (const def of content.split("\n")) { if (def.length > 1) tools.push("{\"type\":\"function\",\"strict\":false," + def.trim().substring(1)); }
    }
    from = i + 1;
  }
  return "{\"model\":" + quoted(currentModel()) + ",\"stream\":true,\"store\":false"
    + (instructions.length > 0 ? ",\"instructions\":" + quoted(instructions) : "")
    + (plain ? "" : ",\"include\":[\"reasoning.encrypted_content\"],\"reasoning\":{\"summary\":\"auto\"" + (effort.length > 0 ? ",\"effort\":" + quoted(effort) : "") + "}")
    + (tools.length > 0 ? ",\"tools\":[" + tools.join(",") + "]" : "")
    + ",\"input\":[" + input.join(",") + "]}";
}

// Lo que dice OpenAI de la suscripción, si lo dice (los mismos nombres que usa Codex).
const quotaHeaders: string = ["p1=primary-used-percent", "w1=primary-window-minutes", "r1=primary-reset-at", "p2=secondary-used-percent", "w2=secondary-window-minutes", "r2=secondary-reset-at"]
  .map((pair: string): string => pair.replace("=", "=%header{x-codex-") + "}").join(" ");

// Lo que se espera leer ahora: la renovación de la sesión o la respuesta del modelo.
let refreshing: boolean = false;
let renewed: boolean = false;      // ya se renovó por un 401
let errorBody: string = "";
let started: boolean = false;
let callItems: string[] = [];

function bodyFile(): string { return home("tmp/chatgpt-" + numberToString(process.pid) + ".json"); }

function request(payload: string): Result<string> {
  errorBody = "";
  started = false;
  callItems = [];
  loose = [];
  if (signedIn() == false) return err<string>("para usar tu suscripción de ChatGPT, entra con /chatgpt login");
  if (expired()) {
    const renew: string = refresh();
    refreshing = renew.length > 0;
    return ok(renew.length > 0 ? renew : "run\nsleep 1; echo espera:");
  }
  if (currentModel().length == 0) return err<string>("no se sabe qué modelos tienes: /chatgpt models");
  const parsed = parseTranscript(payload);
  if (parsed.isOk() == false) return err<string>(parsed.error());
  // En un fichero: curl no admite líneas de más de 10 MB en su configuración.
  if (privateFolder(home("tmp")) == false || writePrivate(bodyFile(), requestBody(parsed.value().roles, parsed.value().contents)) == false) return err<string>("no se puede escribir en " + home("tmp"));
  return ok("silent\nshow-error\nno-buffer\nconnect-timeout = 30\nmax-time = 600\nurl = \"" + api + "/responses\"\n"
    + "header = \"Authorization: Bearer " + accessToken() + "\"\nheader = \"Content-Type: application/json\"\ndata-binary = \"@" + bodyFile() + "\"\n"
    + "write-out = \"\\nquota: " + quotaHeaders + "\\nhttp: %{http_code} %header{retry-after}\\n\"\n");
}

// --- La respuesta ---

function whole(text: string): number { return Math.floor(parseFloat("0" + text)); }

function quotas(text: string): string {
  const get = (key: string): string => {
    for (const pair of text.split(" ")) { if (pair.startsWith(key + "=") && pair.includes("%") == false) return pair.substring(key.length + 1); }
    return "";
  };
  let out: string = "";
  for (const n of ["1", "2"]) {
    const minutes: number = whole(get("w" + n));
    if (get("p" + n).length == 0 || minutes == 0) continue;
    const name: string = minutes % 1440 == 0 ? numberToString(minutes / 1440) + "d" : numberToString(Math.round(minutes / 60)) + "h";
    out = out + record("quota", name + "\n" + numberToString(whole(get("p" + n))) + "\n" + numberToString(whole(get("r" + n))));
  }
  return out;
}

const usageLimit: string = "subscription_sharing_usage_limit_exceeded";

// Un error de la API con palabras para la persona.
function explain(told: string): string {
  if (told.includes(usageLimit)) return "has llegado al límite de uso de tu plan de ChatGPT, o al que le pusiste a pro-agent. Está en ChatGPT > Ajustes > Uso";
  if (told.includes("subscription_sharing_user_not_eligible")) return "OpenAI no permite usar este plan o este espacio de trabajo desde otros programas";
  if (told.includes("chatpass_v2_")) return "a pro-agent le falta permiso para usar tu plan: /chatgpt login";
  return told;
}

// Al acabar: el estado y, si fue mal, qué hacer.
function finished(text: string): string {
  const parts: string[] = text.split(" ");
  const code: number = whole(parts[0]);
  if (refreshing) {
    refreshing = false;
    const done = finishRefresh(errorBody);
    return done.isOk() ? record("again", "") : record("error", done.error());
  }
  rmSync(bodyFile());
  const status: string = record("status", numberToString(code) + " " + numberToString(parts.length > 1 ? whole(parts[1]) : 0));
  if (code < 400) { renewed = false; return status; }
  const parsed = parseObject(errorBody);
  const told: string = parsed.isOk() ? failureOf(parsed.value()) : "";
  // Saturado: lo reintenta el núcleo.
  if (code >= 500 || (code == 429 && told.includes(usageLimit) == false)) return status;
  if (code == 401 && renewed == false) { renewed = true; expireNow(); return record("again", ""); }
  renewed = false;
  if (code == 400 && plain == false && parsed.isOk()) {
    const what: string = textAt(jsonObjectGet(parsed.value(), "error"), "param");
    if (what.startsWith("reasoning") || what.startsWith("include")) { plain = true; return record("again", ""); }
  }
  return status + record("error", told.length > 0 ? explain(told) : "OpenAI respondió " + numberToString(code));
}

// La posición de una llamada entre las de esta respuesta.
function callIndex(item: string): number {
  const at: number = callItems.indexOf(item);
  if (at >= 0) return at;
  callItems.push(item);
  return callItems.length - 1;
}

function streamed(root: constRef<JsonValue>): string {
  const kind: string = textAt(root, "type");
  started = true;
  if (kind == "response.output_text.delta" || kind == "response.refusal.delta") return record("text", textAt(root, "delta"));
  if (kind == "response.reasoning_summary_text.delta") return record("reasoning", textAt(root, "delta"));
  if (kind == "response.reasoning_summary_text.done") return record("reasoning", "\n");
  const item: JsonValue = jsonObjectGet(root, "item");
  if (kind == "response.output_item.added" && textAt(item, "type") == "function_call") {
    const id: string = textAt(item, "call_id");
    if (loose.length > 0) { sealed.set(id, loose.join(",")); loose = []; }
    return record("call", numberToString(callIndex(textAt(item, "id"))) + "\n" + id + "\n" + textAt(item, "name") + "\n");
  }
  if (kind == "response.function_call_arguments.delta") return record("call", numberToString(callIndex(textAt(root, "item_id"))) + "\n\n\n" + textAt(root, "delta"));
  if (kind == "response.output_item.done" && textAt(item, "type") == "reasoning") {
    const secret: string = textAt(item, "encrypted_content");
    if (secret.length > 0) loose.push("{\"type\":\"reasoning\",\"summary\":[],\"encrypted_content\":" + quoted(secret) + "}");
    return "";
  }
  if (kind == "error") return record("error", explain(jsonIsObject(jsonObjectGet(root, "error")) ? failureOf(root) : textAt(root, "code") + ": " + textAt(root, "message")));
  const response: JsonValue = jsonObjectGet(root, "response");
  if (kind == "response.failed") return record("error", explain(failureOf(response)));
  if (kind != "response.completed" && kind != "response.incomplete") return "";
  const usage: JsonValue = jsonObjectGet(response, "usage");
  const reason: string = textAt(jsonObjectGet(response, "incomplete_details"), "reason");
  return record("usage", numberToString(numberAt(usage, "input_tokens")) + " " + numberToString(numberAt(usage, "output_tokens")))
    + record("finish", kind == "response.completed" ? "stop" : reason == "content_filter" ? "content_filter" : "length") + record("done", "");
}

function event(text: string): string {
  if (text.startsWith("quota:")) return quotas(text.substring(6).trim());
  if (text.startsWith("http:")) return finished(text.substring(5).trim());
  if (text.startsWith("espera:")) return record("again", "");
  if (text.startsWith("data:")) {
    const parsed = parseObject(text.substring(5).trim());
    return parsed.isOk() ? streamed(parsed.value()) : "";
  }
  // Un error llega como JSON, en una línea o en varias.
  if (started == false && errorBody.length < 100000) errorBody = errorBody + text;
  return record("seen", "");
}

// --- Buscar en internet: OpenAI busca y resume, y dice de dónde sale. Con "" lo hace tool_web ---

const searcher: string = "Busca en internet lo que se pide y responde con los datos que encuentres, sus fechas y sus direcciones. No añadas nada que no salga en la búsqueda.";

function search(query: string): string {
  if (query.trim().length == 0 || signedIn() == false || expired() || currentModel().length == 0 || isResting(currentModel())) return "";
  const order = post("busca", api + "/responses", ["Authorization: Bearer " + accessToken()],
    "{\"model\":" + quoted(currentModel()) + ",\"stream\":true,\"store\":false,\"instructions\":" + quoted(searcher) + ",\"tools\":[{\"type\":\"web_search\"}],\"tool_choice\":\"required\",\"input\":["
    + "{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":" + quoted(query) + "}]}]}", 180);
  return order.isOk() ? order.value() : "";
}

function found(result: string): string {
  const got: Answer = received(result);
  if (got.known == false) return "";
  // Sin permiso o sin plan, un rato con Exa antes de volver a probar.
  if (got.status != "200") { rest(currentModel(), got); return ""; }
  let text: string = "";
  let ended: boolean = false;
  const sources: string[] = [];
  for (const row of got.body.split("\n")) {
    if (row.startsWith("data:") == false) continue;
    const parsed = parseObject(row.substring(5).trim());
    if (parsed.isOk() == false) continue;
    const root: JsonValue = parsed.value();
    const kind: string = textAt(root, "type");
    if (kind == "response.completed") ended = true;
    if (kind == "response.output_text.delta") text = text + textAt(root, "delta");
    if (kind != "response.output_text.annotation.added") continue;
    const cited: JsonValue = jsonObjectGet(root, "annotation");
    const source: string = textAt(cited, "title") + " " + textAt(cited, "url");
    if (textAt(cited, "url").length > 0 && sources.includes(source) == false) sources.push(source);
  }
  if (ended == false || text.length == 0) return "";
  return foundBy("ChatGPT", text + (sources.length > 0 ? "\n\nFuentes:\n" + sources.join("\n") : ""));
}

// --- /chatgpt ---

const usageText: string = "/chatgpt login     entrar con tu cuenta (abre el navegador)\n/chatgpt models    vuelve a pedir los modelos que tienes\n/chatgpt logout    salir\n/chatgpt forget    salir y olvidar también la cuenta\n/model chatgpt     usarlo";

let stage: string = "";

// La configuración de curl va por un fichero que se borra: nada secreto en la lista de procesos.
function curlOrder(config: string): Result<string> {
  const file: string = folder() + "/peticion";
  if (writePrivate(file, config) == false) return err<string>("no se puede escribir en " + folder());
  return ok("exec\n60\ncurl -K " + shellQuote(file) + "; code=$?; rm -f " + shellQuote(file) + "; exit $code");
}

function askModels(): Result<string> {
  stage = "models";
  return curlOrder("silent\nshow-error\nmax-time = 40\nurl = \"" + api + "/models\"\nheader = \"Authorization: Bearer " + accessToken() + "\"\n");
}

function status(): string {
  if (signedIn() == false) return "ChatGPT: sin entrar\n" + usageText;
  return "ChatGPT: " + email() + " · modelo " + (currentModel().length > 0 ? currentModel() : "sin elegir") + "\n"
    + modelRows().map((row: string): string => "  chatgpt/" + row.split("\t").slice(0, 2).join("  ") + "\n").join("") + usageText;
}

function login(text: string): Result<string> {
  const port: number = text.length > 0 ? parseInt(text) : 1455;
  if (port < 1024 || port > 65535) return err<string>("uso: /chatgpt login [puerto]");
  const url = loginUrl(port);
  if (url.isOk() == false) return err<string>(url.error());
  const file: string = folder() + "/entrar.url";
  writePrivate(file, url.value() + "\n");
  spawnSync("/bin/sh", ["-c", "{ xdg-open \"$1\" || open \"$1\"; } >/dev/null 2>&1 </dev/null &", "sh", url.value()]);
  stage = "login";
  return ok("callback\n" + numberToString(port) + "\n/auth/callback\nSigue en el navegador: entra en ChatGPT y acepta que pro-agent use tu plan.\nSi no se ha abierto, la dirección está en " + file + "\nSi el navegador está en otro equipo, pega aquí la dirección a la que te lleve: /chatgpt callback http://127.0.0.1…");
}

function returned(query: string): Result<string> {
  const order = exchange(query);
  rmSync(folder() + "/entrar.url");
  if (order.isOk() == false) return err<string>(order.error());
  stage = "tokens";
  return curlOrder(order.value());
}

// Lo que ha contestado curl: "código\nsalida".
function answered(result: string): Result<string> {
  const eol: number = result.indexOf("\n");
  const code: string = result.substring(0, eol);
  const at: number = result.lastIndexOf("\nhttp:");
  const body: string = result.substring(eol + 1, at > eol ? at : result.length).trim();
  if (stage == "revoke") {
    const confirmed: boolean = body.endsWith("200");
    clearSession();
    return ok("done\n" + (confirmed ? "Has salido de ChatGPT." : "Has salido en este equipo, pero OpenAI no lo ha confirmado: quita pro-agent en ChatGPT > Ajustes, por si acaso."));
  }
  if (code != "0") return err<string>("no se ha podido hablar con OpenAI: " + body);
  if (stage == "tokens") {
    const who = finishLogin(body);
    if (who.isOk() == false) return err<string>(who.error());
    return askModels();
  }
  if (stage == "refresh") {
    const done = finishRefresh(body);
    return done.isOk() ? askModels() : err<string>(done.error());
  }
  const problem: string = saveModels(body);
  return problem.length > 0 ? err<string>(problem) : ok("done\n" + status());
}

function command(roles: string[], contents: string[]): Result<string> {
  const last: number = roles.length - 1;
  if (roles[last] == "callback") return returned(contents[last]);
  if (roles[last] == "result") return answered(contents[last]);
  const words: string[] = contents[0].split(" ").filter((word: string): boolean => word.length > 0);
  const action: string = words.length > 0 ? words[0] : "";
  if (action.length == 0) return ok("done\n" + status());
  if (action == "login") return login(words.length > 1 ? words[1] : "");
  if (action == "callback" && words.length > 1 && words[1].includes("?")) return returned(words[1].substring(words[1].indexOf("?") + 1));
  if (action == "forget") { forgetAccount(); model = ""; return ok("done\nOlvidado en este equipo. Para retirar el permiso: ChatGPT > Ajustes."); }
  if (action != "models" && action != "logout") return err<string>("uso:\n" + usageText);
  if (signedIn() == false) return err<string>("no has entrado: /chatgpt login");
  if (action == "logout") {
    stage = "revoke";
    const file: string = folder() + "/peticion";
    if (writePrivate(file, revocation()) == false) return err<string>("no se puede escribir en " + folder());
    return ok("exec\n50\nurl=$(curl -s -m 15 " + shellQuote(discovery()) + " | tr -d ' \\n' | sed -n 's/.*\"revocation_endpoint\":\"\\([^\"]*\\)\".*/\\1/p')\n"
      + "[ -n \"$url\" ] && curl -K " + shellQuote(file) + " --url \"$url\"; rm -f " + shellQuote(file));
  }
  if (expired() == false) return askModels();
  const renew: string = refresh();
  if (renew.length == 0) return err<string>("otro pro-agent está renovando la sesión; prueba en un momento");
  stage = "refresh";
  return curlOrder(renew);
}

@dlexport("plugin_call") function call(service: string, payload: string): Result<string> {
  if (service == "llm:request") return request(payload);
  if (service == "llm:event") return ok(event(payload));
  if (service == "llm:model") return ok(setModel(payload));
  if (service == "llm:models") return ok(models());
  if (service == "llm:context") return ok(contextSize());
  if (service == "llm:tool") {
    const asked = parseTranscript(payload);
    if (asked.isOk() == false || asked.value().contents[0] != "web_search") return ok("");
    const values: string[] = asked.value().contents;
    return ok(values.length > 2 ? found(values[2]) : search(field(values[1], "query")));
  }
  if (service == "command:chatgpt") {
    const parsed = parseTranscript(payload);
    return parsed.isOk() ? command(parsed.value().roles, parsed.value().contents) : err<string>(parsed.error());
  }
  return err<string>("servicio desconocido: " + service);
}

@dlexport("plugin_view") function view(surface: string, service: string, payload: string): Result<string> {
  if (surface != "terminal") return ok("");
  return ok(payload.split("\n").map((text: string, i: number): string => line(i == 0 ? "title" : "dim", text)).join(""));
}
