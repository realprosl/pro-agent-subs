// Lo que comparten los plugins: JSON, codificación, ficheros privados y la conversación.
import { readFileSync } from "estatic:fs";
import { spawnSync } from "estatic:child_process";
import { toBase64, fromBase64 } from "estatic:crypto";
import process from "estatic:process";
import JSON from "estatic:json";
import { jsonEscape, jsonObjectGet, jsonAsString, jsonAsNumber, jsonIsString, jsonIsNumber } from "estatic:json";

export function quoted(s: string): string { return "\"" + jsonEscape(s) + "\""; }

export function textAt(value: constRef<JsonValue>, name: string): string {
  const found: JsonValue = jsonObjectGet(value, name);
  return jsonIsString(found) ? jsonAsString(found) : "";
}
export function numberAt(value: constRef<JsonValue>, name: string): number {
  const found: JsonValue = jsonObjectGet(value, name);
  return jsonIsNumber(found) ? jsonAsNumber(found) : 0;
}

const hex: string = "0123456789ABCDEF";

export function urlEncode(text: string): string {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c: number = text.charCodeAt(i);
    const plain: boolean = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45 || c == 46 || c == 95 || c == 126;
    out.push(plain ? text.substring(i, i + 1) : "%" + hex.charAt(Math.floor(c / 16)) + hex.charAt(c % 16));
  }
  return out.join("");
}

export function urlDecode(text: string): string {
  const out: string[] = [];
  let i: number = 0;
  while (i < text.length) {
    const c: string = text.substring(i, i + 1);
    const high: number = c == "%" && i + 2 < text.length ? hex.indexOf(text.substring(i + 1, i + 2).toUpperCase()) : -1;
    const low: number = high >= 0 ? hex.indexOf(text.substring(i + 2, i + 3).toUpperCase()) : -1;
    if (low >= 0) { out.push(String.fromCharCode(high * 16 + low)); i = i + 3; continue; }
    out.push(c == "+" ? " " : c);
    i = i + 1;
  }
  return out.join("");
}

/** Pares nombre, valor -> "a=1&b=2". */
export function form(pairs: string[][]): string { return pairs.map((pair: string[]): string => pair[0] + "=" + urlEncode(pair[1])).join("&"); }

/** El valor de `name` en "a=1&b=2", o "". */
export function queryValue(query: string, name: string): string {
  for (const pair of query.split("&")) { if (pair.startsWith(name + "=")) return urlDecode(pair.substring(name.length + 1)); }
  return "";
}

export function base64Url(data: string): string { return toBase64(data).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""); }

/** Lo que afirma un JWT (su parte del medio), en JSON; "" si no lo es. No comprueba la firma. */
export function tokenClaims(token: string): string {
  const parts: string[] = token.split(".");
  if (parts.length != 3) return "";
  let body: string = parts[1].replaceAll("-", "+").replaceAll("_", "/");
  while (body.length % 4 != 0) body = body + "=";
  const plain = fromBase64(body);
  return plain.isOk() ? plain.value() : "";
}

// --- Ficheros que solo puede leer la persona ---

export function home(name: string): string { return (process.env["HOME"] ?? "") + "/.pro-agent/" + name; }

export function privateFolder(path: string): boolean {
  return spawnSync("/bin/sh", ["-c", "umask 077; mkdir -p \"$1\" && chmod 700 \"$1\"", "sh", path]).status == 0;
}

/** Escribe el fichero entero o no lo toca. */
export function writePrivate(path: string, text: string): boolean {
  return spawnSync("/bin/sh", ["-c", "umask 077; cat > \"$1.nuevo\" && mv -f \"$1.nuevo\" \"$1\"", "sh", path], { input: text }).status == 0;
}

export function readText(path: string): string {
  const read = readFileSync(path);
  return read.isOk() ? read.value() : "";
}

// --- La conversación ---

// Imágenes ya codificadas: la conversación se envía entera cada vez.
let imagePaths: string[] = [];
let imageData: string[] = [];

/** La imagen en base64, o "" si ya no está. */
export function imageBase64(path: string): string {
  const at: number = imagePaths.indexOf(path);
  if (at >= 0) return imageData[at];
  const r = spawnSync("/bin/sh", ["-c", "base64 < \"$1\" | tr -d '\\n'", "sh", path]);
  if (r.stdout.length == 0) return "";
  imagePaths.push(path);
  imageData.push(r.stdout);
  return r.stdout;
}

/** Un mensaje del usuario con lo que llevaba delante: registros image ("nombre\\nmime\\nruta") y file ("nombre\\ntexto"). */
export class UserMessage {
  text: string;
  mimes: string[];
  images: string[];
  constructor() { this.text = ""; this.mimes = []; this.images = []; }
}

export function userMessage(roles: string[], contents: string[]): UserMessage {
  const out: UserMessage = new UserMessage();
  for (let i = 0; i < roles.length; i++) {
    const eol: number = contents[i].indexOf("\n");
    if (roles[i] == "file") out.text = out.text + "<archivo nombre=" + quoted(contents[i].substring(0, eol)) + ">\n" + contents[i].substring(eol + 1) + "\n</archivo>\n\n";
    else if (roles[i] == "image") {
      const fields: string[] = contents[i].split("\n");
      const data: string = imageBase64(fields[2]);
      if (data.length == 0) { out.text = out.text + "[imagen «" + fields[0] + "» sin enviar: ya no está en el disco]\n"; continue; }
      out.mimes.push(fields[1]);
      out.images.push(data);
    } else out.text = out.text + (i > 0 && roles[i - 1] == "user" ? "\n\n" : "") + contents[i];
  }
  return out;
}

/** El JSON de una línea, si es un objeto. */
export function parseObject(line: string): Result<JsonValue, string> {
  if (line.startsWith("{") == false) return err<JsonValue>("no es un objeto");
  const parsed = JSON.parse<JsonValue>(line);
  if (parsed.isOk() == false) return err<JsonValue>("JSON no válido");
  return ok(parsed.value());
}
