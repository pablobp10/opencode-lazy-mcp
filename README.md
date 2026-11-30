# opencode-lazy-mcp

Plugin de OpenCode V2 que mantiene los servidores MCP **desconectados** hasta que se solicita una de sus herramientas. Objetivo: no pagar RAM de 34 procesos MCP cuando no se usan, sin cambiar de perfil ni de agente.

## Estado

**MVP / trabajo en curso.** Repo local, aún no publicado en GitHub ni en npm. Nombre provisional.

## Cómo funciona

1. Al cargar, lista los MCP **locales** configurados y los deja con `disabled: true` mediante un único `ctx.mcp.transform` + `ctx.mcp.reload()` (OpenCode no arranca sus procesos).
2. Una sola vez, habla directamente con cada servidor por **stdio MCP** (`initialize` + `tools/list`) para guardar esquemas y configuración en `ctx.storage`. Ese proceso se cierra enseguida.
3. Registra las herramientas bajo el **mismo namespace** que el servidor real: `tools.<servidor>.<herramienta>`. Para el agente es indistinguible.
4. En cada llamada, el plugin lanza (o reutiliza) el proceso MCP, hace `tools/call` por JSON-RPC y devuelve el resultado real. Tras `idleTimeoutMs` de inactividad cierra el proceso.

No hay doble paso: la primera llamada ya devuelve el resultado. La API de plugins no expone una forma de invocar una herramienta registrada, por eso el plugin implementa un cliente MCP mínimo en `src/mcp-client.ts` (sin dependencias extra).

## Limitaciones conocidas

- Solo se gestionan servidores **`type: local`**. Los remotos (HTTP) se dejan como están.
- El catálogo se obtiene una vez; si el comando/configuración de un servidor cambia, se detecta por comparación y se recataloga.
- El cliente habla MCP sobre stdio con JSON-RPC delimitado por saltos de línea y negocia `protocolVersion: 2025-11-25`. Servidores muy antiguos podrían necesitar un ajuste.

## Instalación (cuando se publique)

```jsonc
{
  "plugins": [
    {
      "package": "opencode-lazy-mcp",
      "options": {
        "servers": ["chrome-devtools", "playwright", "github"],
        "idleTimeoutMs": 300000,
        "catalogWaitMs": 2500
      }
    }
  ]
}
```

Si `servers` se omite, se gestionan todos los MCP configurados.

## Desarrollo local

```sh
npm test        # test determinista con ctx simulado + MCP stdio real
```

Para probarlo dentro de OpenCode, añade la ruta del repo a `plugins` en el
`opencode.json` del proyecto donde trabajes. Es una configuración **por proyecto**:
si trabajas en otro directorio, el plugin no se carga allí.

```jsonc
{ "plugins": ["/ruta/a/opencode-lazy-mcp"] }
```

Requisitos: OpenCode V2 y `@opencode/plugin`.

## Publicación prevista

- GitHub: repo `opencode-lazy-mcp` (nombre definitivo por decidir).
- npm: `npm publish` con `src/index.ts` como export `.`.
- Instalación por `opencode plugin add opencode-lazy-mcp` o `github:usuario/opencode-lazy-mcp`.
