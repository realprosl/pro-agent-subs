// Los guiones de shell que mantienen abierto Claude Code (`claude -p`) mientras dura la conversación.
// Todo pasa por una carpeta privada:
//
//   in, out     tuberías: los mensajes que se le mandan y lo que cuenta, una línea de JSON cada uno
//   message     lo que hay que mandarle ahora; next, lo que hay que mandarle al acabar este turno
//   results/    lo que ha dado cada herramienta, con el identificador de su llamada
//   reading     quién está leyendo su respuesta; gone, que ya no está
import { shellQuote } from "pro-agent/common";

// Vigila el proceso. Muere si se borra la carpeta, si pro-agent desaparece o si quien leía la
// respuesta se fue a medias (esc): así no sigue gastando sin que nadie lo vea.
const watch: string = `dir=$1 owner=$2; shift 2
exec 3<>"$dir/in" 4<>"$dir/out"
"$@" <&3 >&4 2>"$dir/errors" 3>&- 4>&- &
pid=$!
while kill -0 $pid 2>/dev/null && [ -d "$dir" ] && kill -0 $owner 2>/dev/null; do
  if reader=$(cat "$dir/reading" 2>/dev/null) && [ -n "$reader" ] && ! kill -0 "$reader" 2>/dev/null && [ -e "$dir/reading" ]; then break; fi
  sleep 0.3
done
kill $pid 2>/dev/null; wait $pid 2>/dev/null
[ -d "$dir" ] && { : >"$dir/gone"; printf '{"type":"gone"}\\n' >&4; }
while [ -d "$dir" ] && kill -0 $owner 2>/dev/null; do sleep 1; done
rm -rf "$dir"`;

// Lo que escribe el modelo va dentro de textos de JSON, con sus comillas escapadas: no se confunde con
// los campos que se buscan aquí.
// Manda lo que haya y enseña la respuesta hasta que acaba el turno o pide herramientas.
const read: string = `dir=$1
trap '' PIPE
echo $$ >"$dir/reading.new" && mv "$dir/reading.new" "$dir/reading"
exec 5<>"$dir/out"
[ -s "$dir/message" ] && { cat "$dir/message" >"$dir/in"; rm -f "$dir/message"; }
tools=
while IFS= read -r line <&5; do
  case $line in
    '{"type":"assistant"'*|'{"type":"user"'*) continue;;
    '{"type":"stream_event"'*)
      printf '%s\\n' "$line"
      case $line in
        *'"stop_reason":"tool_use"'*) tools=1;;
        *'"type":"message_stop"'*) [ -n "$tools" ] && break;;
      esac;;
    *'"type":"result"'*)
      printf '%s\\n' "$line"
      [ -s "$dir/next" ] || break
      mv "$dir/next" "$dir/message"; cat "$dir/message" >"$dir/in"; rm -f "$dir/message";;
    '{"type":"gone"}') printf '%s\\n' "$line"; cat "$dir/errors"; break;;
    *) printf '%s\\n' "$line";;
  esac
done
rm -f "$dir/reading"`;

// El servidor MCP: cada mensaje lo atiende un proceso del propio plugin (worker:cc).
export const relay: string = `while IFS= read -r line; do printf '%s' "$line" | eval "$PRO_AGENT_WORKER worker:cc \\"\\$PRO_AGENT_CC\\""; done`;

export function readOrder(dir: string): string { return "exec /bin/sh -c " + shellQuote(read) + " cc-read " + shellQuote(dir); }

export function startOrder(dir: string, owner: number, command: string[]): string {
  const words: string[] = [dir, numberToString(owner), ...command].map((word: string): string => shellQuote(word));
  return "mkfifo -m 600 " + shellQuote(dir + "/in") + " " + shellQuote(dir + "/out") + " || exit 1\n"
    + "set -- /bin/sh -c " + shellQuote(watch) + " cc-watch " + words.join(" ") + "\n"
    + "if command -v setsid >/dev/null 2>&1; then set -- setsid \"$@\"; fi\n"
    + "\"$@\" </dev/null >/dev/null 2>&1 &\n" + readOrder(dir);
}
