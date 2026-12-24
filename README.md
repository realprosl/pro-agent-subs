# pro-agent-subs: usa tus suscripciones en pro-agent

Dos plugins de modelo para [pro-agent](https://github.com/realprosl/pro-agent), escritos solo en Estatic. Gastan de la
suscripción que ya pagas, sin clave de API:

| Plugin | Suscripción | Cómo |
|---|---|---|
| `chatgpt` | ChatGPT Plus o Pro | [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source), la vía oficial de OpenAI para programas de código abierto |
| `cc` | Claude Pro, Max… | ejecuta el [Claude Code](https://code.claude.com/docs) que tengas instalado, con tu sesión |

## ChatGPT

```
/plugin install realprosl/pro-agent-subs chatgpt
/chatgpt login          abre el navegador; acepta que pro-agent use tu plan
/model chatgpt          o /model, para elegir entre los modelos de tu cuenta
```

- `/chatgpt` dice cómo está; `/chatgpt models` vuelve a pedir la lista; `/chatgpt logout` sale y anula el permiso en OpenAI;
  `/chatgpt forget` olvida también la cuenta, para entrar con otra.
- Desde otro equipo (`pro-agent-server`), la página se abre en el tuyo y al acabar irá a una de `127.0.0.1` que no carga:
  copia su dirección y pégala donde escribes. También vale `/chatgpt callback <dirección>`. Si el puerto 1455 está ocupado, `/chatgpt login 1456`.
- Los tokens están en `~/.pro-agent/chatgpt`, que solo puedes leer tú. `bash` no está aislado: podría leerlos una orden que autorices.
- El límite de cuánto puede gastar pro-agent se pone en ChatGPT > Ajustes > Uso. Al llegar a él se para: nunca pasa a otro pago.

## Claude

```
claude auth login       en otra terminal, una vez (en un servidor, entrando en él con ssh y con el mismo usuario)
/plugin install realprosl/pro-agent-subs cc
/model cc               o cc/opus, cc/sonnet, cc/haiku, cc/<nombre completo>
```

- Es Claude Code sin sus herramientas ni sus ajustes: usa las de pro-agent, así que los permisos, los ganchos y las reglas
  son los de siempre. El plugin nunca ve tu sesión, y quita `ANTHROPIC_API_KEY` para que no se cobre por la API.
- `/cc` dice con qué cuenta está.
- La conversación sigue abierta en un proceso de Claude Code, que se cierra con pro-agent. `esc` lo para, y el siguiente
  mensaje le cuenta otra vez lo hablado: gasta más que seguir sin cancelar. Pasa lo mismo al compactar y con `--continue`.
- Claude Code guarda también sus propias copias de la conversación en `~/.claude/projects`.
- Es para tu uso personal. Anthropic [no permite](https://code.claude.com/docs/en/legal-and-compliance) que un programa ofrezca su
  inicio de sesión ni que use la suscripción en nombre de otras personas; por eso entras siempre en Claude Code.
- Probado con Claude Code 2.1.357.

## Buscar en internet

Con el plugin `tool_web` de pro-agent, `web_search` busca con el modelo que estés usando y gasta de la misma suscripción:

- `chatgpt`: el buscador de OpenAI. Si tu plan o el modelo no lo permiten, busca Exa.
- `cc`: otro Claude Code, solo con su `WebSearch`. Le llega lo que se busca, no la conversación.

Las páginas (`web_fetch`) las lee Exa.

## ¿Y Gemini?

Con la suscripción de Google no se puede: [no permite](https://discuss.ai.google.dev/t/191689/5) que otro agente use Antigravity CLI con una
cuenta personal, ni siquiera lanzando el programa oficial, y puede bloquear la cuenta. Con una clave de
[AI Studio](https://aistudio.google.com/app/api-keys), que se paga aparte, no hace falta plugin (sin probar aquí):

```
/models add gemini model=<modelo> url=https://generativelanguage.googleapis.com/v1beta/openai key=GEMINI_API_KEY
```

## Opciones

En el `tui.conf` de pro-agent:

```
option chatgpt_model <modelo>       # con cuál se empieza; si no, el primero de la lista
option chatgpt_effort high          # cuánto razona (low, medium, high…)
option chatgpt_context 272000       # si OpenAI no dice cuánto cabe, 128000
option cc_model opus
option cc_effort high
option cc_program /ruta/a/claude
```

Para empezar siempre con uno: `/models default chatgpt/<modelo>` o `/models default cc/opus`.

## Desarrollo

`PRO_AGENT=../pro-agent ./build.sh` compila en `build/`, y `./test.sh` prueba de punta a punta contra servidores falsos de OpenAI y
de Anthropic (este, con el Claude Code de verdad si está instalado). No se ha probado contra los servicios reales.

`plugins/` son los dos plugins y `lib/` lo que usan: `session.ts` (la cuenta de ChatGPT), `runner.ts` (el proceso de Claude Code)
y `common.ts`. Hace falta un pro-agent con el servicio `llm:tool` (el que trae `search/`).
