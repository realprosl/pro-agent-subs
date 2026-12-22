// La cuenta de ChatGPT: entrar, renovar y salir, con «Sign in with ChatGPT» para programas de
// código abierto (https://developers.openai.com/siwc/token-sharing-open-source). Aquí solo se
// preparan las peticiones y se leen las respuestas; las hace el núcleo con curl.
//
// En ~/.pro-agent/chatgpt, que solo puede leer la persona:
//   host      identifica este equipo ante OpenAI; no es secreto y no cambia
//   account   client_id, sub y email: se conservan al salir, para volver a entrar en la misma
//   session   los tokens. El de renovar solo vale una vez: cada uno trae el siguiente
import { existsSync, rmSync, statSync } from "estatic:fs";
import { spawnSync } from "estatic:child_process";
import { randomBytes, sha256, toHex } from "estatic:crypto";
import { jsonArrayGet, jsonArrayLength, jsonIsArray, jsonAsString, jsonObjectGet } from "estatic:json";
import { parseFloat } from "estatic:number";
import { option } from "pro-agent/common";
import { base64Url, form, home, numberAt, parseObject, privateFolder, queryValue, readText, textAt, tokenClaims, writePrivate } from "./common";

const newClient: string = "dynamic_agent_client";
const planScope: string = "chatgpt.tokens.use.direct";
const scopes: string = "openid profile email offline_access resource.invoke " + planScope;
const resource: string = "https://api.openai.com/v1";

let issuer: string = "https://auth.openai.com";
/** Solo para las pruebas: otro servidor en vez de auth.openai.com. */
export function setIssuer(url: string): void { issuer = url; }

export function folder(): string { return home("chatgpt"); }

function hostId(): string {
  const saved: string = readText(folder() + "/host").trim();
  if (saved.length > 0) return saved;
  const h: string = toHex(randomBytes(16));
  // Un UUID de la versión 4.
  const id: string = "urn:uuid:" + h.substring(0, 8) + "-" + h.substring(8, 12) + "-4" + h.substring(13, 16) + "-a" + h.substring(17, 20) + "-" + h.substring(20, 32);
  return writePrivate(folder() + "/host", id + "\n") ? id : "";
}

function account(name: string): string { return option(readText(folder() + "/account"), name, ""); }
export function email(): string { return account("email"); }

function session(name: string): string { return option(readText(folder() + "/session"), name, ""); }
export function signedIn(): boolean { return session("access").length > 0; }
export function accessToken(): string { return session("access"); }
/** Caduca en menos de dos minutos. */
export function expired(): boolean { return parseFloat("0" + session("expires")) < Date.now() / 1000 + 120; }

// --- Entrar ---

let state: string = "";
let nonce: string = "";
let verifier: string = "";
let redirect: string = "";

function clientId(): string { const saved: string = account("client_id"); return saved.length > 0 ? saved : newClient; }

/** La dirección que hay que abrir en el navegador. */
export function loginUrl(port: number): Result<string, string> {
  if (privateFolder(folder()) == false) return err<string>("no se puede escribir en " + folder());
  const host: string = hostId();
  if (host.length == 0) return err<string>("no se puede escribir en " + folder());
  state = base64Url(randomBytes(32));
  nonce = base64Url(randomBytes(32));
  verifier = base64Url(randomBytes(48));
  redirect = "http://127.0.0.1:" + numberToString(port) + "/auth/callback";
  const client: string = clientId();
  const pairs: string[][] = [["response_type", "code"], ["client_id", client], ["redirect_uri", redirect], ["scope", scopes], ["resource", resource],
    ["state", state], ["nonce", nonce], ["code_challenge", base64Url(sha256(verifier))], ["code_challenge_method", "S256"], ["ext_agent_host_id", host]];
  if (client == newClient) pairs.push(["agent_name_hint", "pro-agent"]);
  else if (email().length > 0) pairs.push(["login_hint", email()]);
  return ok(issuer + "/api/accounts/authorize?" + form(pairs));
}

// Un fichero de configuración de curl: así ni los tokens ni los códigos salen en la lista de procesos.
function tokenRequest(pairs: string[][]): string {
  return "silent\nshow-error\nconnect-timeout = 15\nmax-time = 40\nurl = \"" + issuer + "/api/accounts/oauth/token\"\n"
    + "header = \"Content-Type: application/x-www-form-urlencoded\"\ndata = \"" + form(pairs) + "\"\nwrite-out = \"\\nhttp: %{http_code}\\n\"\n";
}

let pendingClient: string = "";

/** Con lo que ha traído el navegador, la petición que lo cambia por los tokens. */
export function exchange(query: string): Result<string, string> {
  if (state.length == 0) return err<string>("no se estaba entrando: /chatgpt login");
  if (queryValue(query, "state") != state) return err<string>("la respuesta no es de este intento; repite /chatgpt login");
  state = "";
  const problem: string = queryValue(query, "error");
  if (problem == "access_denied") return err<string>("no has dado permiso; no se ha guardado nada");
  if (problem.length > 0) return err<string>("OpenAI no ha dejado entrar: " + problem + " " + queryValue(query, "error_description"));
  const known: string = account("client_id");
  const issued: string = queryValue(query, "client_id");
  if (known.length > 0 && issued.length > 0 && issued != known) return err<string>("OpenAI ha contestado con otro registro. Para empezar de cero: /chatgpt forget");
  pendingClient = known.length > 0 ? known : issued;
  const code: string = queryValue(query, "code");
  if (pendingClient.length == 0 || code.length == 0) return err<string>("la respuesta de OpenAI llegó incompleta; repite /chatgpt login");
  return ok(tokenRequest([["grant_type", "authorization_code"], ["client_id", pendingClient], ["code", code], ["code_verifier", verifier], ["redirect_uri", redirect], ["resource", resource]]));
}

function saveSession(root: constRef<JsonValue>, refresh: string): boolean {
  const next: string = textAt(root, "refresh_token");
  const lines: string[] = ["access=" + textAt(root, "access_token"), "refresh=" + (next.length > 0 ? next : refresh),
    "expires=" + numberToString(Math.floor(Date.now() / 1000 + numberAt(root, "expires_in")))];
  return writePrivate(folder() + "/session", lines.join("\n") + "\n");
}

function audienceIs(claims: constRef<JsonValue>, client: string): boolean {
  const list: JsonValue = jsonObjectGet(claims, "aud");
  if (jsonIsArray(list) == false) return textAt(claims, "aud") == client;
  for (let i = 0; i < jsonArrayLength(list); i++) { if (jsonAsString(jsonArrayGet(list, i)) == client) return true; }
  return false;
}

/** La respuesta de `exchange`: comprueba de quién es y la guarda. Devuelve la cuenta. */
export function finishLogin(body: string): Result<string, string> {
  const parsed = parseObject(body);
  if (parsed.isOk() == false) return err<string>("OpenAI contestó algo que no se entiende");
  const root: JsonValue = parsed.value();
  if (textAt(root, "access_token").length == 0) return err<string>("OpenAI no ha dado los tokens: " + failureOf(root));
  // El token de identidad llega directo del servidor por TLS, que es quien garantiza de quién es
  // (OpenID Connect Core 3.1.3.7, punto 6); se comprueba todo lo demás.
  const claimsText = parseObject(tokenClaims(textAt(root, "id_token")));
  if (claimsText.isOk() == false) return err<string>("OpenAI no ha dicho de quién es la cuenta");
  const claims: JsonValue = claimsText.value();
  const now: number = Date.now() / 1000;
  const from: string = textAt(claims, "iss");
  if ((from != issuer && from != issuer + "/") || audienceIs(claims, pendingClient) == false || textAt(claims, "nonce") != nonce || numberAt(claims, "exp") < now) return err<string>("la identidad que ha llegado no corresponde a este intento; no se ha guardado nada");
  const who: string = textAt(claims, "sub");
  if (who.length == 0) return err<string>("OpenAI no ha dicho de quién es la cuenta");
  if (account("sub").length > 0 && account("sub") != who) return err<string>("has entrado con otra cuenta. Para cambiar: /chatgpt forget, y luego /chatgpt login");
  if (textAt(root, "scope").split(" ").includes(planScope) == false) return err<string>("has entrado, pero sin permiso para usar tu plan. Repite /chatgpt login y acepta también esa parte");
  if (writePrivate(folder() + "/account", "client_id=" + pendingClient + "\nsub=" + who + "\nemail=" + textAt(claims, "email") + "\n") == false || saveSession(root, "") == false) return err<string>("no se puede escribir en " + folder());
  verifier = "";
  return ok(textAt(claims, "email"));
}

/** El código y el texto de un error de la API o de la entrada. */
export function failureOf(root: constRef<JsonValue>): string {
  const inner: JsonValue = jsonObjectGet(root, "error");
  const code: string = textAt(root, "error").length > 0 ? textAt(root, "error") : textAt(inner, "code");
  const told: string[] = [textAt(inner, "message"), textAt(root, "error_description"), textAt(root, "detail")].filter((s: string): boolean => s.length > 0);
  return [code, ...told].filter((s: string): boolean => s.length > 0).join(": ");
}

// --- Renovar ---

function lock(): string { return folder() + "/lock"; }
// mkdirSync no avisa si la carpeta ya estaba, y aquí es lo que importa.
function takeLock(): boolean { return spawnSync("mkdir", [lock()]).status == 0; }
export function unlock(): void { rmSync(lock(), { recursive: true }); }

/** La petición para renovar; "" si la está haciendo otro pro-agent y hay que esperar. */
export function refresh(): string {
  if (takeLock() == false) {
    // Uno que se quedó a medias no bloquea para siempre.
    const since = statSync(lock());
    if (since.isOk() && Date.now() - since.value().mtimeMs < 60000) return "";
    unlock();
    if (takeLock() == false) return "";
  }
  return tokenRequest([["grant_type", "refresh_token"], ["client_id", account("client_id")], ["refresh_token", session("refresh")], ["resource", resource]]);
}

const spentCodes: string[] = ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"];

/** La respuesta de `refresh`. Solo cierra la sesión si OpenAI dice que ya no vale. */
export function finishRefresh(body: string): Result<boolean, string> {
  const parsed = parseObject(body);
  if (parsed.isOk() == false) { unlock(); return err<boolean>("no se ha podido renovar la sesión de ChatGPT; prueba otra vez"); }
  const root: JsonValue = parsed.value();
  if (textAt(root, "access_token").length > 0) {
    const saved: boolean = saveSession(root, session("refresh"));
    unlock();
    return saved ? ok(true) : err<boolean>("no se puede escribir en " + folder());
  }
  const why: string = failureOf(root);
  const over: boolean = spentCodes.some((code: string): boolean => why.startsWith(code));
  if (over) rmSync(folder() + "/session");
  unlock();
  return err<boolean>(over ? "la sesión de ChatGPT ha caducado: /chatgpt login" : "no se ha podido renovar la sesión de ChatGPT: " + why);
}

/** El access token ha sido rechazado: la próxima petición lo renueva. */
export function expireNow(): void {
  writePrivate(folder() + "/session", "access=" + session("access") + "\nrefresh=" + session("refresh") + "\nexpires=0\n");
}

// --- Salir ---

/** Configuración de curl para anular la sesión; la dirección la pone quien la ejecuta. */
export function revocation(): string {
  return "silent\nshow-error\nmax-time = 20\ndata = \"" + form([["token", session("refresh")], ["token_type_hint", "refresh_token"], ["client_id", account("client_id")]]) + "\"\noutput = \"/dev/null\"\nwrite-out = \"%{http_code}\"\n";
}
export function discovery(): string { return issuer + "/.well-known/openid-configuration"; }
export function clearSession(): void { rmSync(folder() + "/session"); }
export function forgetAccount(): void {
  for (const name of ["session", "account", "models"]) { if (existsSync(folder() + "/" + name)) rmSync(folder() + "/" + name); }
}
